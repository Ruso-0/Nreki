import path from "node:path";
import type { HybridSearchResult } from "../database.js";
import { isSensitivePath } from "../utils/path-jail.js";
import { escapeRegExp, redactSecrets } from "../utils/imports.js";
import { codeTokenize } from "../utils/code-tokenizer.js";
import { jsonAt } from "../utils/json.js";
import { expandSpanishContextQuery } from "../utils/spanish-query.js";
import { parseRateLimits, type RateLimits } from "./voyage.js";
import { dropOldest } from "../utils/drop-oldest.js";

const WORDS = /[\p{L}_$][\p{L}\p{M}\p{N}_$]*/gu;
const WINDOW_STOPWORDS = new Set((
    "the and for with from this that into when then else where what which who how why does did has have was are " +
    "you your can could would will should not some use using get set make find show code file files data value " +
    "function const let var return true false null class import export redacted " +
    "donde cuando como cual cuales quien quienes porque para que por con las los una uno unos unas del sus sin " +
    "sobre entre hasta desde hacia antes despues durante aunque pero sino esto esta estos estas hace hacer " +
    "encuentra buscar busca muestra archivo archivos codigo funcion datos"
).split(/\s+/));
type ExcerptFocus = {
    explicit: RegExp | null;
    phrase: RegExp | null;
    termPart: RegExp | null;
    terms: Set<string>;
};

function excerptFocus(safeQuery: string): ExcerptFocus {
    const query = safeQuery.replace(/<redacted(?: key)?>/g, "");
    const anchors = new Set<string>();
    const quoted = /`([^`\n]{2,120})`|"([^"\n]{2,120})"|(?<!\p{L})'([^'\n]{2,120})'(?!\p{L})|“([^”\n]{2,120})”|«([^»\n]{2,120})»/gu;
    for (const [, code, double, single, curly, guillemet] of query.matchAll(quoted)) {
        anchors.add((code ?? double ?? single ?? curly ?? guillemet).trim());
    }
    for (const [word] of query.matchAll(/[\p{L}_$][\p{L}\p{N}_$]*(?:\.[\p{L}_$][\p{L}\p{N}_$]*)*/gu)) {
        if (word.length >= 3 && /[a-z][A-Z]|[._$]/.test(word)) anchors.add(word);
    }
    const exact = [...anchors].filter(Boolean).map(escapeRegExp).join("|");
    const phrase = query.trim();
    const words = codeTokenize(expandSpanishContextQuery(query).normalize("NFD").replace(/\p{M}/gu, ""));
    const terms = new Set(words.filter(word => word.length >= 3 && !/^\d+$/.test(word) && !WINDOW_STOPWORDS.has(word)));
    return {
        explicit: exact ? new RegExp("(?<![\\p{L}\\p{N}_$])(?:" + exact + ")(?![\\p{L}\\p{N}_$])", "iu") : null,
        phrase: terms.size >= 2 && phrase.length <= 160 ? new RegExp(escapeRegExp(phrase), "iu") : null,
        termPart: terms.size > 0 ? new RegExp([...terms].map(escapeRegExp).join("|"), "iu") : null,
        terms,
    };
}

function selectExcerpt(body: string, length: number, focus: ExcerptFocus): string {
    if (body.length <= length) return body;
    const lead = Math.min(300, Math.floor(length / 3));
    const exact = focus.explicit?.exec(body) ?? focus.phrase?.exec(body);
    let offset = exact?.index ?? 0;
    if (!exact && focus.termPart) {
        // Use distinct terms to favor a relevant region over repeated boilerplate.
        const hits: Array<{ at: number; term: string }> = [];
        const counts = new Map<string, number>();
        let left = 0;
        let best = 0;
        for (const match of body.matchAll(WORDS)) {
            const word = match[0].normalize("NFD").replace(/\p{M}/gu, "");
            if (!focus.termPart.test(word)) continue;
            const at = match.index;
            for (const term of codeTokenize(word)) {
                if (!focus.terms.has(term)) continue;
                hits.push({ at, term });
                counts.set(term, (counts.get(term) ?? 0) + 1);
            }
            while (left < hits.length && at - hits[left].at > length - lead - 1) {
                const term = hits[left++].term;
                const remaining = (counts.get(term) ?? 1) - 1;
                if (remaining) counts.set(term, remaining);
                else counts.delete(term);
            }
            if (counts.size <= best) continue;
            best = counts.size;
            offset = hits[left].at;
            if (best === focus.terms.size) break;
        }
    }
    const start = Math.min(Math.max(0, offset - lead), body.length - length);
    return body.slice(start, start + length);
}

const POOL = 20;
const DOCUMENT_CHARS = 1200;
const WINDOW_MS = 60_000;
type Candidate = Pick<HybridSearchResult, "id" | "path" | "raw_code" | "symbol_name">;

export interface RankedCandidate {
    id: number;
    score: number;
}

export class VoyageReranker {
    private readonly cache = new Map<string, RankedCandidate[]>();
    private pending?: { key: string; result: Promise<RankedCandidate[] | string> };
    private nextRequestAt = 0;
    private limits: RateLimits | null = null;
    private sent: Array<{ at: number; tokens: number }> = [];

    constructor(private readonly apiKey: string, private readonly model: string, private readonly root: string) {}

    /** Ordered chunk IDs. A busy or unavailable reranker leaves the fused ranking intact. */
    async rank(query: string, candidates: Candidate[], generation: number, diagnostics?: { reason?: string }): Promise<number[] | null> {
        const ranked = await this.rankScored(query, candidates, generation, diagnostics);
        return ranked ? ranked.map(item => item.id) : null;
    }

    /** Ordered chunk IDs with calibrated Voyage relevance_score in [0, 1]. */
    async rankScored(query: string, candidates: Candidate[], generation: number, diagnostics?: { reason?: string }): Promise<RankedCandidate[] | null> {
        const result = await this.rankCandidates(query, candidates, generation);
        if (typeof result !== "string") return result;
        if (diagnostics) diagnostics.reason = result;
        return null;
    }

    /** A failure reason travels with the promise so coalesced calls see the same outcome. */
    private async rankCandidates(query: string, candidates: Candidate[], generation: number): Promise<RankedCandidate[] | string> {
        const pool = candidates.slice(0, POOL).flatMap(row => {
            const rel = path.relative(this.root, row.path).split(path.sep).join("/");
            return !rel || rel === ".." || rel.startsWith("../") || path.isAbsolute(rel) || isSensitivePath(row.path)
                ? [] : [{ row, rel }];
        });
        if (pool.length <= 2) return "fewer than three eligible candidates";
        const safeQuery = redactSecrets(query).trim().slice(0, 1200);
        if (!safeQuery) return "empty query";
        const key = JSON.stringify([generation, safeQuery, pool.map(c => c.row.id)]);
        const cached = this.cache.get(key);
        if (cached) return cached;
        if (this.pending) return this.pending.key === key ? this.pending.result : "another rerank is in progress";
        if (Date.now() < this.nextRequestAt) return "waiting to retry after a previous failure";

        const focus = excerptFocus(safeQuery);
        const documents = pool.map(({ row, rel }) => {
            const header = redactSecrets([rel, row.symbol_name].filter(Boolean).join(" ")).slice(0, 220);
            const body = redactSecrets(row.raw_code);
            return header + "\n" + selectExcerpt(body, DOCUMENT_CHARS - header.length - 1, focus);
        });
        // Voyage bills each (query, document) pair in tokens (~3-4 UTF-8 bytes per code token).
        const bytes = documents.reduce((n, d) => n + Buffer.byteLength(d) + Buffer.byteLength(safeQuery), 0);
        const tokens = Math.ceil(bytes / 3);
        const now = Date.now();
        this.sent = this.sent.filter(request => now - request.at < WINDOW_MS);
        if (this.limits && (this.sent.length >= this.limits.rpm ||
            tokens + this.sent.reduce((sum, req) => sum + req.tokens, 0) > this.limits.tpm)) return "rate limit";
        this.sent.push({ at: now, tokens });

        const result = this.request(safeQuery, documents, pool.map(c => c.row.id)).then(items => {
            if (typeof items !== "string") {
                if (this.cache.size >= 128) dropOldest(this.cache);
                this.cache.set(key, items);
            }
            return items;
        }).finally(() => { this.pending = undefined; });
        this.pending = { key, result };
        return result;
    }

    private async request(query: string, documents: string[], ids: number[]): Promise<RankedCandidate[] | string> {
        try {
            const response = await fetch("https://api.voyageai.com/v1/rerank", {
                method: "POST", redirect: "error", signal: AbortSignal.timeout(1800),
                headers: { "Content-Type": "application/json", Authorization: "Bearer " + this.apiKey },
                body: JSON.stringify({ model: this.model, query, documents, top_k: documents.length, truncation: true }),
            });
            if (!response.ok) {
                if (response.status === 429) {
                    this.limits = parseRateLimits((await response.text()).slice(0, 400)) ?? this.limits;
                    const retry = response.headers.get("retry-after") ?? "";
                    const ms = /^\d+(\.\d+)?$/.test(retry) ? Number(retry) * 1000 : Date.parse(retry) - Date.now();
                    this.nextRequestAt = Date.now() + (ms > 0 ? ms : WINDOW_MS);
                } else {
                    this.nextRequestAt = Date.now() + WINDOW_MS;
                }
                return `HTTP ${response.status}`;
            }
            const data = jsonAt(await response.json(), "data");
            if (!Array.isArray(data) || data.length !== ids.length) return "invalid response";
            const seen = new Set<number>();
            const ranked: RankedCandidate[] = [];
            for (const item of data) {
                const index = jsonAt(item, "index"), score = jsonAt(item, "relevance_score");
                if (typeof index !== "number" || !Number.isInteger(index) || index < 0 || index >= ids.length ||
                    typeof score !== "number" || !Number.isFinite(score)) return "invalid response";
                const id = ids[index];
                if (seen.has(id)) return "invalid response";
                seen.add(id);
                ranked.push({ id, score });
            }
            return ranked.length === ids.length ? ranked : "invalid response";
        } catch (err) {
            this.nextRequestAt = Date.now() + WINDOW_MS;
            if (err instanceof SyntaxError) return "invalid response";
            return err instanceof Error && /^(?:Timeout|Abort)Error$/.test(err.name) ? "timeout" : "network error";
        }
    }
}
