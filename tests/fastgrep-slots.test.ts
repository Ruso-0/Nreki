import { expect, it } from "vitest";
import { NrekiDB, type FastGrepCacheRow } from "../src/database.js";
import { FastGrepRAMCache } from "../src/search/fastgrep-cache.js";
import { defined } from "./defined.js";

it("invalidates one path without scanning unrelated slots after each append", () => {
    const cache = new FastGrepRAMCache();
    cache.appendChunks(Array.from({ length: 4096 }, (_, i): FastGrepCacheRow => [i + 1, `file${i}.ts`, "f", 1, "f()"]));
    let probes = 0;
    /** Counts every look at the rows of a column, from one on. */
    const countReads = (column: string[], from: number): void => column.slice(from).forEach((text, i) => {
        const row = { get text(): string { probes++; return text; }, set text(next: string) { text = next; } };
        Object.defineProperty(column, from + i, defined(Object.getOwnPropertyDescriptor(row, "text")));
    });
    countReads(cache.paths, 0);
    countReads(cache.rawCodes, 0);
    for (let i = 0; i < 16; i++) {
        const file = `file${i}.ts`;
        cache.tombstoneByPath(file);
        cache.tombstoneByPath(file);
        cache.appendChunks([[5000 + i, file, "g", 1, "g()"]]);
        countReads(cache.paths, 4096 + i);
        countReads(cache.rawCodes, 4096 + i);
        expect(cache.slotsByFile().get(file)).toEqual([4096 + i]);
    }
    expect(cache.tombstoneCount).toBe(16);
    expect(probes).toBeLessThanOrEqual(16 * 4);
});

it("matches a linear slot model across reload, invalidation, reindexing and compaction", () => {
    const cache = new FastGrepRAMCache();
    const rows: FastGrepCacheRow[] = [
        [1, "a.ts", "a", 1, "ab\ncd", 0, 5],
        [2, "b.ts", "b", 2, "b", 1, 2],
        [3, "a.ts", "c", 2, "cd", 3, 5],
        [4, "A.ts", "A", 1, "A", 0, 1],
        [5, "b.ts", "", 3, "", 2, 2],
    ];
    class Source extends NrekiDB {
        override exportAllChunksForCache(): FastGrepCacheRow[] { return rows; }
    }
    const db = new Source(":memory:");
    const dead: FastGrepCacheRow = [0, "", "", 0, "", 0, 0];
    let model = rows.slice();
    function check() {
        const live = new Map<string, number[]>();
        const actual = cache.paths.map((path, i) => [
            cache.chunkIds[i], path, cache.symbols[i], cache.startLines[i], cache.rawCodes[i],
            cache.startIndexes[i], cache.endIndexes[i], [...cache.lineMaps[i]],
        ]);
        expect(actual).toEqual(model.map((row, i) => {
            if (row[4]) live.set(row[1], [...(live.get(row[1]) ?? []), i]);
            return [...row, [...row[4].matchAll(/\n/g)].map(m => m.index)];
        }));
        expect([...cache.slotsByFile()]).toEqual([...live]);
        expect(cache.tombstoneCount).toBe(model.filter(row => row === dead).length);
    }
    function remove(file: string) {
        cache.tombstoneByPath(file);
        model = model.map(row => row[1] === file ? dead : row);
        check();
    }
    cache.populateFromDatabase(db);
    check();
    const ticket = cache.readTicket("b.ts");
    cache.keepText(cache.readTicket("a.ts"), "ab\ncd");
    remove("b.ts");
    remove("b.ts");
    expect(cache.keepText(ticket, "ab")).toBeNull();
    cache.appendChunks([rows[1], rows[4]]);
    model.push(rows[1], rows[4]);
    check();
    cache.compact();
    model = model.filter(row => row !== dead);
    check();
    expect(cache.textOf("a.ts")?.holders).toEqual([1, 0]);
    remove("a.ts");
    expect(cache.textOf("a.ts")).toBeUndefined();
    cache.clear();
    model = [];
    cache.appendChunks([rows[3]]);
    model.push(rows[3]);
    remove("b.ts");
    cache.populateFromDatabase(db, file => file !== "A.ts");
    model = rows.filter(row => row[1] !== "A.ts");
    remove("A.ts");
    remove("a.ts");
});
