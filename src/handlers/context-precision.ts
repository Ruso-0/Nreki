/** Optional local evidence for context with terms. No extra index or graph lookups. */
import path from "node:path";
import type { FastGrepRAMCache } from "../search/fastgrep-cache.js";
import { expandSpanishContextQuery } from "../utils/spanish-query.js";
import type { Excerpt } from "./context-terms.js";

type Cache = Pick<FastGrepRAMCache, "slotsByFile" | "rawCodes" | "symbols">;
type Weights = Map<string, number>;
interface FileEvidence {
    rel: string;
    rows: Set<number>;
    hits: Weights;
    slots?: number[];
    pathMatch: number;
}

const TEST = /(?:^|\/)(?:tests?|testdata|__tests__|fixtures|spec|e2e)\/|(?:^|\/)test_|[._-](?:test|spec|tests)\.|Test(?:s)?\.(?:java|kt|cs)$/;
const TEST_INTENT = /\b(?:tests?|testing|specs?|fixtures?|pruebas?|jest|pytest)\b/i;
const DOCS = /\.(?:mdx?|markdown|txt|rst|adoc)$/i;
const VENDORED = /(?:^|\/)(?:vendor|third[-_]party|i18n|locales)\//i;
const TOOLS = /(?:^|\/)(?:tools|examples|benchmarks|conformance)\//i;
const flat = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

function pathMatch(rel: string, terms: string[]): number {
    const stem = flat(path.posix.parse(rel).name);
    if (terms.includes(stem)) return 0.24;
    const normalized = flat(rel);
    return terms.some(term => normalized.includes(term)) ? 0.15 : 0;
}

function uninformative(e: Excerpt): boolean {
    const lines = e.code.slice(0, 4096).split("\n");
    let comments = 0, count = 0, imports = 0, block = false;
    for (const row of lines) {
        const s = row.trim();
        if (!s) continue;
        count++;
        if (block || s.startsWith("/*")) {
            block = !s.includes("*/");
            if (block || s.endsWith("*/")) { comments++; continue; }
        }
        if (/^(?:\/\/|\*(?:\s|\/)|#(?:\s|$)|--\s|<!--)/.test(s)) comments++;
        else if (/^(?:package\s|import\s|from\s+\S+\s+import\s|#include\b|use\s|["'][\w./-]+["']|^\)$)/.test(s)) imports++;
    }
    return count > 0 && (comments >= count * 0.72 || imports + comments === count);
}

function prior(e: Excerpt, task: string, named: boolean): number {
    if (named || e.anchor) return 1;
    if (VENDORED.test(e.rel) && !/\b(?:vendor|locale[s]?|i18n|translations?|traducci[oó]n|traducir)\b/i.test(task)) return 0.28;
    if ((TEST.test(e.rel) || /(?:^|[.:])tests?(?:\.|::)|^vmod_debug_/.test(e.name)) &&
        !TEST_INTENT.test(task)) return 0.34;
    if ((DOCS.test(e.rel) || /(?:^|\/)docs\//i.test(e.rel)) &&
        !/\b(?:docs?|documentation|documentaci[oó]n|readme)\b/i.test(task)) return 0.28;
    if (uninformative(e) && !/\b(?:imports?|comentarios?|comments?)\b/i.test(task)) return 0.38;
    if (TOOLS.test(e.rel) && !/\b(?:tools?|ejemplos?|examples?|benchmarks?)\b/i.test(task)) return 0.62;
    if (/\.(?:h|hpp)$/i.test(e.rel) && e.row.node_type === "top_level" && !/\b(?:header|cabecera)\b/i.test(task)) return 0.58;
    return 1;
}

function collect(into: Weights, source?: Weights): void {
    if (source) for (const [key, weight] of source) into.set(key, Math.max(weight, into.get(key) ?? 0));
}

function discount(terms: string[], task: string): Weights {
    const query = expandSpanishContextQuery(task).toLowerCase();
    const anchored = (term: string) => query.includes(term.toLowerCase());
    const hasAnchor = terms.some(anchored);
    return new Map(terms.map(term => [term, hasAnchor && !anchored(term) &&
        !/[a-z][A-Z]|[_./\\]|^[A-Z][A-Z0-9]+$/.test(term) ? 0.52 : 1]));
}

/** Small symbols share all their terms. In a long one only adjacent passages count. */
export function prioritize(ranked: Excerpt[], task: string, names: Set<string>, terms: string[], cache?: Cache): void {
    const factors = discount(terms, task);
    const stems = terms.map(flat).filter(t => t.length >= 3);
    const files = new Map<string, FileEvidence>();
    const symbols = new Map<number, Map<number, Weights>>();
    const slots = cache?.slotsByFile();
    for (const e of ranked) {
        let file = files.get(e.file);
        if (!file) {
            file = { rows: new Set(), hits: new Map(), slots: slots?.get(e.file),
                rel: e.rel, pathMatch: pathMatch(e.rel, stems) };
            files.set(e.file, file);
        }
        file.rows.add(e.row.id);
        if (!e.hits?.size) continue;
        collect(file.hits, e.hits);
        let parts = symbols.get(e.row.id);
        if (!parts) symbols.set(e.row.id, parts = new Map());
        const part = e.row.end_line - e.row.start_line < 220 ? 0 : e.passage ?? 0;
        let hits = parts.get(part);
        if (!hits) parts.set(part, hits = new Map());
        collect(hits, e.hits);
    }
    for (const e of ranked) {
        const file = files.get(e.file);
        if (!file) continue; // every one has it: the loop above made it
        const parts = symbols.get(e.row.id), part = e.passage ?? 0;
        const small = e.row.end_line - e.row.start_line < 220;
        const count = file.slots?.length || file.rows.size;
        const attenuation = e.exact > 0 || e.words >= 0.45 ? 0.34 / Math.log2(2 + count / 30) : 0;
        let evidence = 0, local = 0;
        for (const [term, weight] of file.hits) {
            const here = e.hits?.has(term);
            const close = here || (small ? parts?.get(0)?.has(term) :
                parts?.get(part - 1)?.has(term) || parts?.get(part + 1)?.has(term));
            if (close) local++;
            evidence += weight * (factors.get(term) ?? 1) * (here ? 1 : close ? 0.75 : attenuation);
        }
        // No extra discount for TS types or scripts. The database has already
        // applied its path prior to the lexical term of the score.
        const weak = !file.hits.size && !file.pathMatch && terms.length > 1;
        const lexical = e.words * (weak ? 0.6 : 1);
        const bonus = Math.min(0.15, Math.max(0, local - 1) * 0.075);
        const exact = Math.min(1.15, evidence + bonus);
        e.score = prior(e, task, names.has(e.file)) *
            (lexical + (exact + file.pathMatch) * (e.pathWeight ?? 1)) + (names.has(e.file) ? 0.45 : 0);
    }
    const order = (a: Excerpt, b: Excerpt) => Number(!!b.anchor) - Number(!!a.anchor) || b.score - a.score;
    ranked.sort(order);
    const bonuses = new Map<Excerpt, number>();
    importers(ranked, task, terms, bonuses);
    bridges(ranked, files, bonuses, cache);
    if (bonuses.size) {
        for (const [e, gain] of bonuses) e.score += gain;
        ranked.sort(order);
    }
}

/** Only consider requested module names, a direct import AND an actual receiver use.
 * Exact hits are still available beyond the 160 BM25 results. No recursive promotion.
 */
function importers(ranked: Excerpt[], task: string, terms: string[], bonuses: Map<Excerpt, number>): void {
    const wanted = new Set(task.toLowerCase().match(/[a-z_]\w*/g));
    const stems = [...new Set(terms.map(t => t.toLowerCase()).filter(t => t.length >= 4 && wanted.has(t)))];
    if (!stems.length) return;
    const top = ranked[0]?.score;
    if (!top) return;
    for (const stem of stems) {
        const modules = new Set<string>(), callers = new Set<string>();
        const uses: Array<{ hit: Excerpt; dispatch: boolean }> = [];
        // 'stem' comes from the identifier set, never arbitrary user regex syntax.
        const use = new RegExp("\\b" + stem + "\\s*\\.\\s*(\\w+)\\s*\\(", "gi");
        const imported = new RegExp('(?:^|\\n)\\s*(?:import\\s+)?(?:\\w+\\s+)?"[^"\\r\\n]*/' + stem + '"', "i");
        for (const e of ranked) {
            if (!e.rel.endsWith(".go")) continue;
            if (path.posix.parse(e.rel).name.toLowerCase() === stem) modules.add(e.file);
            const body = e.code.slice(0, 8192);
            if (imported.test(body)) callers.add(e.file);
            if (callers.size > 3 || modules.size > 1) break;
            if (TEST.test(e.rel)) continue;
            let found = false, forwards = false;
            for (const call of body.matchAll(use)) {
                found = true;
                if (/^(?:update|handle|process)/i.test(call[1])) { forwards = true; break; }
            }
            if (!found || uninformative(e)) continue;
            const handler = /(?:^|\.)(?:update|handle|process)\w*$/i.test(e.name);
            uses.push({ hit: e, dispatch: handler && forwards });
        }
        if (modules.size !== 1 || !callers.size || callers.size > 3) continue;
        for (const { hit, dispatch } of uses) {
            if (!callers.has(hit.file) || modules.has(hit.file)) continue;
            const gain = top * (dispatch ? 1 : 0.35) / callers.size;
            bonuses.set(hit, Math.max(bonuses.get(hit) ?? 0, gain));
        }
    }
}

interface Calls {
    declared: Set<string>;
    called: Set<string>;
}

/** A bounded lexical approximation for C sources. Only inspect slots of files
 * admitted by this query. Incomplete evidence never creates an additional path.
 */
function callsOf(slots: FileEvidence["slots"], cache: Cache): Calls {
    const declared = new Set<string>(), called = new Set<string>();
    let remaining = 128_000;
    for (const slot of slots ?? []) {
        const name = cache.symbols[slot], code = cache.rawCodes[slot];
        if (!name || !/^[A-Za-z_]\w{3,}$/.test(name)) continue;
        if (remaining <= 0) break;
        const text = code.slice(0, remaining);
        remaining -= text.length;
        const start = text.indexOf("{");
        if (start < 0 || !text.slice(0, start).includes(name)) continue;
        declared.add(name);
        const body = text.slice(start + 1).replace(/\/\*[\s\S]*?(?:\*\/|$)|\/\/[^\n]*|"(?:[^"\\\n]|\\.)*"/g, " ");
        for (const match of body.matchAll(/\b([a-zA-Z_]\w{3,})\s*\(/g)) {
            if (match[1] !== name) called.add(match[1]);
        }
    }
    return { declared, called };
}

function invokes(from: Calls, to: Calls): boolean {
    for (const call of from.called) if (to.declared.has(call)) return true;
    return false;
}

function bridges(ranked: Excerpt[], files: Map<string, FileEvidence>, bonuses: Map<Excerpt, number>, cache?: Cache): void {
    const best = ranked[0];
    if (!cache || !best?.score || best.anchor || !best.rel.endsWith(".c")) return;
    const candidates = new Map<string, Excerpt>();
    for (const e of ranked) {
        if (e.score < best.score * 0.55 || candidates.size >= 16) break;
        if (e.rel.endsWith(".c") && !TEST.test(e.rel) && !candidates.has(e.file)) candidates.set(e.file, e);
    }
    if (candidates.size < 3) return;
    const [first, second, ...others] = [...candidates.values()];
    const edges = (e: Excerpt) => callsOf(files.get(e.file)?.slots, cache);
    const a = edges(first), b = edges(second);
    for (const e of others) {
        const target = edges(e);
        if ((invokes(a, target) && invokes(target, b)) || (invokes(b, target) && invokes(target, a))) {
            bonuses.set(e, Math.max(bonuses.get(e) ?? 0, best.score * 0.5));
        }
    }
}
