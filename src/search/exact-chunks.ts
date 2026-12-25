import type { ChunkRecord, NrekiDB } from "../database.js";
import type { FastGrepRAMCache } from "./fastgrep-cache.js";
import type { GrepBudget } from "./regex-texts.js";

// SQLite lower() changes ASCII only. Do not let JS fold accents or expand U+0130.
function asciiLower(s: string): string {
    return /[^\x00-\x7f]/.test(s) ? s.replace(/[A-Z]/g, c => c.toLowerCase()) : s.toLowerCase();
}

/** Optional index over the existing fast_grep slots, scoped to one engine.
 * A single-term scan lets the caller retain its deadline between terms.
 * Do not reuse BM25 passages: imports and parts of long declarations are absent.
 */
export class ExactChunks {
    private folded: string[] | undefined;
    private nulIds: number[] = [];
    private bytes = 0;
    private generation = -1;
    private version = -1;
    private pending?: Generator<void, void, void>;

    constructor(private readonly cache: FastGrepRAMCache, private readonly budget: GrepBudget) {
        budget.dropFolded = () => this.clear();
    }

    clear(): void {
        this.pending = undefined;
        this.folded = undefined;
        this.nulIds = [];
        this.budget.release(this.bytes);
        this.bytes = 0;
        this.generation = -1;
    }

    private start(db: NrekiDB): void {
        if (this.version === this.cache.version && this.generation === db.chunkGeneration) return;
        this.clear();
        this.version = this.cache.version;
        this.generation = db.chunkGeneration;
        this.pending = this.populate(db);
    }

    async prewarm(db: NrekiDB): Promise<void> {
        this.start(db);
        const work = this.pending;
        if (!work) return;
        let until = performance.now(); // Yield after the first page even on small projects.
        while (!work.next().done) {
            if (performance.now() < until) continue;
            await new Promise<void>(resolve => setImmediate(resolve));
            if (this.pending !== work) return;
            if (this.version !== this.cache.version || this.generation !== db.chunkGeneration) {
                this.clear();
                return;
            }
            until = performance.now() + 6;
        }
        this.pending = undefined;
    }

    private prepare(db: NrekiDB): string[] | undefined {
        this.start(db);
        // A foreground lookup may arrive between pages. Finish that exact revision once.
        if (this.pending) {
            for (const _ of this.pending) { /* synchronous lookup */ }
            this.pending = undefined;
        }
        return this.folded;
    }

    private *populate(db: NrekiDB): Generator<void, void, void> {
        const cache = this.cache;
        if (!cache.size || cache.size - cache.tombstoneCount !== db.chunkCount()) return;
        let bytes = 64 + 64 * cache.size;
        for (const text of cache.rawCodes) {
            bytes += 2 * text.length;
            if (bytes > this.budget.limitBytes - this.budget.usedBytes) return;
        }
        const nulIds: number[] = [];
        if (!(yield* db.matchesChunkSlots(cache, nulIds))) return;
        if (!this.budget.reserve(bytes, "folded")) return;
        this.bytes = bytes;
        const folded: string[] = [];
        for (const text of cache.rawCodes) {
            folded.push(asciiLower(text));
            if (!(folded.length % 128)) yield;
        }
        this.nulIds = nulIds;
        this.folded = folded;
    }

    find(db: NrekiDB, text: string, limit: number, accepts: (id: number) => boolean,
        matches: (code: string) => boolean): { rows: ChunkRecord[]; total: number } {
        const folded = text && !/[\0\uD800-\uDFFF]/u.test(text) ? this.prepare(db) : undefined;
        if (!folded) return db.chunksContaining(text, limit, accepts, matches);
        const needle = asciiLower(text);
        const { chunkIds, rawCodes } = this.cache;
        const ids: number[] = [];
        // Overlay the SQL decisions in slot order so scope and matcher callbacks
        // see each candidate exactly once, including those after a NUL.
        const sql = this.nulIds.length ? db.chunkMatchesById(this.nulIds, text) : undefined;
        const bodies = new Map<number, string>();
        for (let i = 0; i < folded.length; i++) {
            const id = chunkIds[i];
            if (!(sql?.get(id) ?? folded[i].includes(needle)) || !accepts(id) || !matches(rawCodes[i])) continue;
            ids.push(id);
            if (ids.length <= limit) bodies.set(id, rawCodes[i]);
        }
        // The callbacks can invalidate a revision. Only reuse verified bodies
        // for this call, never cache rows or bypass SQL metadata and ordering.
        const current = this.folded === folded && this.version === this.cache.version && this.generation === db.chunkGeneration;
        return db.chunksForHits(ids, limit, current ? bodies : undefined);
    }
}
