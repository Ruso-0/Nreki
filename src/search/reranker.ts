import path from "node:path";
import type { HybridSearchResult } from "../database.js";
import { isSensitivePath } from "../utils/path-jail.js";
import { redactSecrets } from "../utils/imports.js";
import { parseRateLimits, type RateLimits } from "./voyage.js";

const POOL = 20;
const DOCUMENT_CHARS = 1200;
const WINDOW_MS = 60_000;
type Candidate = Pick<HybridSearchResult, "id" | "path" | "raw_code" | "symbol_name">;

export class VoyageReranker {
    private readonly cache = new Map<string, number[]>();
    private pending?: { key: string; result: Promise<number[] | null> };
    private nextRequestAt = 0;
    private limits: RateLimits | null = null;
    private sent: Array<{ at: number; bytes: number }> = [];

    constructor(private readonly apiKey: string, private readonly model: string, private readonly root: string) {}

    /** Ordered chunk IDs. A busy or unavailable reranker leaves the fused ranking intact. */
    async rank(query: string, candidates: Candidate[], generation: number): Promise<number[] | null> {
        const pool = candidates.slice(0, POOL).flatMap(row => {
            const rel = path.relative(this.root, row.path).split(path.sep).join("/");
            return !rel || rel === ".." || rel.startsWith("../") || path.isAbsolute(rel) || isSensitivePath(row.path)
                ? [] : [{ row, rel }];
        });
        if (pool.length <= 2) return null;
        const safeQuery = redactSecrets(query).trim().slice(0, 1200);
        if (!safeQuery) return null;
        const key = JSON.stringify([generation, safeQuery, pool.map(c => c.row.id)]);
        const cached = this.cache.get(key);
        if (cached) return cached;
        if (this.pending) return this.pending.key === key ? this.pending.result : null;
        if (Date.now() < this.nextRequestAt) return null;

        const needle = safeQuery.toLowerCase();
        const documents = pool.map(({ row, rel }) => {
            const header = redactSecrets([rel, row.symbol_name].filter(Boolean).join(" ")).slice(0, 220);
            const body = redactSecrets(row.raw_code);
            const match = body.toLowerCase().indexOf(needle);
            const start = Math.max(0, match - 300);
            return header + "\n" + body.slice(start, start + DOCUMENT_CHARS - header.length - 1);
        });
        // Voyage bills each (query, document) pair. UTF-8 bytes bound token count conservatively.
        const bytes = documents.reduce((n, d) => n + Buffer.byteLength(d) + Buffer.byteLength(safeQuery), 0);
        const now = Date.now();
        this.sent = this.sent.filter(request => now - request.at < WINDOW_MS);
        if (this.limits && (this.sent.length >= this.limits.rpm ||
            bytes + this.sent.reduce((sum, req) => sum + req.bytes, 0) > this.limits.tpm)) return null;
        this.sent.push({ at: now, bytes });

        const result = this.request(safeQuery, documents, pool.map(c => c.row.id)).then(ids => {
            if (ids) {
                if (this.cache.size >= 128) this.cache.delete(this.cache.keys().next().value!);
                this.cache.set(key, ids);
            }
            return ids;
        }).finally(() => { this.pending = undefined; });
        this.pending = { key, result };
        return result;
    }

    private async request(query: string, documents: string[], ids: number[]): Promise<number[] | null> {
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
                return null;
            }
            const body = await response.json() as { data?: Array<{ index: number; relevance_score: number }> };
            if (!Array.isArray(body?.data) || body.data.length !== ids.length) return null;
            const order = new Set<number>();
            for (const item of body.data) {
                if (!item || !Number.isInteger(item.index) || item.index < 0 || item.index >= ids.length ||
                    !Number.isFinite(item.relevance_score)) return null;
                order.add(ids[item.index]);
            }
            return order.size === ids.length ? [...order] : null;
        } catch {
            this.nextRequestAt = Date.now() + WINDOW_MS;
            return null;
        }
    }
}
