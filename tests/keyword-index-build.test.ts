import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { NrekiDB } from "../src/database.js";
import { KeywordIndex } from "../src/search/keyword-index.js";

// The BM25 index is built in the background on the first search after a load. Each step of
// the build (the work between two yields) is bounded by time, not by a count of chunks.

const cleanups: Array<() => void> = [];
afterEach(() => {
    for (const cleanup of cleanups.splice(0).reverse()) cleanup();
    vi.restoreAllMocks();
});

/** An index of `count` chunks saved to disk; `open` loads it with its keyword index not built yet. */
const savedIndex = async (count: number) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-keyword-slices-"));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const dbPath = path.join(dir, ".nreki.db");
    const writer = new NrekiDB(dbPath, dir);
    await writer.initialize();
    for (let i = 0; i < count; i++) {
        const code = `export function settleInvoice${i}(total: number): number { return total + ${i}; }`;
        writer.insertChunk(path.join(dir, `invoice${i}.ts`), `settleInvoice${i}`, code, "function", 1, 1, 0, code.length, `settleInvoice${i}`);
    }
    writer.save();
    writer.close();
    return async () => {
        const db = new NrekiDB(dbPath, dir);
        await db.initialize();
        cleanups.push(() => db.close());
        return db;
    };
};

it("the keyword index build yields after a slice of work, not after a fixed count of chunks", async () => {
    const db = await (await savedIndex(200))();
    const insert = KeywordIndex.prototype.insert;
    let indexed = 0;
    vi.spyOn(KeywordIndex.prototype, "insert").mockImplementation(function (this: KeywordIndex, rowid: number, text: string) {
        const until = performance.now() + 2; // a chunk that takes 2 ms to index
        while (performance.now() < until) { /* busy */ }
        indexed++;
        insert.call(this, rowid, text);
    });
    // The build yields through setImmediate; a sampler queued the same way, ahead of the
    // build's first yield, runs once between each two of its steps.
    const perStep: number[] = [];
    let seen = 0, building = true;
    const sample = () => {
        perStep.push(indexed - seen);
        seen = indexed;
        if (building) setImmediate(sample);
    };
    setImmediate(sample);
    const build = db.prepareKeywordIndex();
    await build;
    building = false;
    expect(indexed).toBe(200);
    // Pages of 64 held the thread for 64 chunks (128 ms here); a step now stops at ~12 ms of work.
    expect(Math.max(...perStep)).toBeLessThanOrEqual(8);
});

it("the sliced build answers exactly as the synchronous build", async () => {
    const open = await savedIndex(300);
    const ranked = (db: NrekiDB, query: string) => db.searchKeywordOnly(query, 20).map(r => [r.path, r.id, r.rrf_score]);
    const queries = ["settleInvoice42", "invoice total", "settle", "settleInvoice199 number"];
    const sliced = await open();
    await sliced.prepareKeywordIndex();
    const expected = queries.map(query => ranked(sliced, query));
    sliced.close();
    const synchronous = await open(); // its first search builds the whole index in one go
    queries.forEach((query, i) => {
        expect(expected[i].length, query).toBeGreaterThan(0);
        expect(ranked(synchronous, query), query).toEqual(expected[i]);
    });
});
