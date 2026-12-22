import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { NrekiDB } from "../src/database.js";
import { NrekiEngine } from "../src/engine.js";
import { contextForTerms } from "../src/handlers/context-terms.js";
import type { RouterDependencies } from "../src/router.js";
import { ExactChunks } from "../src/search/exact-chunks.js";
import { FastGrepRAMCache } from "../src/search/fastgrep-cache.js";
import { GrepBudget } from "../src/search/regex-texts.js";

describe("context exact prefilter agrees with SQLite", () => {
    let root: string, db: NrekiDB, cache: FastGrepRAMCache, a: string, b: string;
    const yes = () => true;
    const insert = (file: string, text: string) =>
        db.insertChunk(file, "fn", text, "function", 1, 3, 0, text.length, "foo");
    beforeEach(async () => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), "context-exact-"));
        a = path.join(root, "a.ts");
        b = path.join(root, "b.ts");
        db = new NrekiDB(path.join(root, ".nreki.db"), root);
        await db.initialize();
        insert(a, "import { Foo } from '東京';\r\nconst área = 'Ä İ K 🧭';\r\n");
        insert(b, "function FOO() { return 'ä İstanbul'; }\n");
        cache = new FastGrepRAMCache();
        cache.populateFromDatabase(db);
    });
    afterEach(() => {
        db.close();
        fs.rmSync(root, { recursive: true, force: true });
    });

    it("drops a superseded warmup and lets a lookup finish the new one across a save", async () => {
        const budget = new GrepBudget();
        const ram = new ExactChunks(cache, budget);
        const stale = ram.prewarm(db);
        db.clearChunks(a);
        insert(a, "const replacement = 42;");
        cache.populateFromDatabase(db);
        const fresh = ram.prewarm(db);
        db.save();
        const expected = db.chunksContaining("replacement", 10, yes, yes);
        const fallback = vi.spyOn(db, "chunksContaining");
        expect(ram.find(db, "replacement", 10, yes, yes)).toEqual(expected);
        await Promise.all([stale, fresh]);
        expect(ram.find(db, "replacement", 10, yes, yes)).toEqual(expected);
        expect(fallback).not.toHaveBeenCalled();
        expect(budget.usedBytes).toBeGreaterThan(0);
        ram.clear();
        expect(budget.usedBytes).toBe(0);
        const interrupted = ram.prewarm(db);
        ram.clear();
        await interrupted;
        expect(budget.usedBytes).toBe(0);
    });

    it("preserves case folding, row order, scope, matcher, ties and frequent-term cutoff", () => {
        const ram = new ExactChunks(cache, new GrepBudget());
        const fallback = vi.spyOn(db, "chunksContaining");
        for (const term of ["foo", "FOO", "ä", "Ä", "área", "İ", "k", "K", "東京", "🧭", "\r\n", "\n", "import", "missing"]) {
            for (const limit of [0, 1, 10]) {
                for (const accepts of [yes, db.chunkScope(file => file !== a)]) {
                    const matches = (code: string) => term !== "FOO" || /(?<![\p{L}\d])FOO(?![\p{L}\d])/u.test(code);
                    const expected = db.chunksContaining(term, limit, accepts, matches);
                    fallback.mockClear();
                    expect(ram.find(db, term, limit, accepts, matches)).toEqual(expected);
                    expect(fallback).not.toHaveBeenCalled();
                }
            }
        }
    });

    it("merges SQL-only hits in id order across NULs, tombstones and compaction", () => {
        const file = path.join(root, "mixed.json");
        const hidden = insert(file, "prefix\0FoO");
        const visible = insert(file, "foo\0foo");
        insert(b, "foo");
        cache.populateFromDatabase(db);
        const ram = new ExactChunks(cache, new GrepBudget());
        const fallback = vi.spyOn(db, "chunksContaining");
        const exceptions = vi.spyOn(db, "chunkMatchesById");
        const compare = (limit: number, deny?: number) => {
            const seen: number[] = [];
            const accepts = (id: number) => { seen.push(id); return id !== deny; };
            const expected = db.chunksContaining("foo", limit, accepts, yes);
            const order = seen.splice(0);
            expect(order).toContain(hidden);
            fallback.mockClear();
            expect(ram.find(db, "foo", limit, accepts, yes)).toEqual(expected);
            expect(seen).toEqual(order);
            expect(fallback).not.toHaveBeenCalled();
            expect(exceptions).toHaveBeenLastCalledWith([hidden, visible], "foo");
        };
        compare(10);
        compare(4);
        compare(4, hidden);
        db.clearChunks(a);
        cache.tombstoneByPath(a);
        compare(4);
        cache.compact();
        compare(4, visible);
        db.clearChunks(file);
        cache.tombstoneByPath(file);
        exceptions.mockClear();
        expect(ram.find(db, "foo", 10, yes, yes).total).toBe(2);
        expect(exceptions).not.toHaveBeenCalled();
        expect(fallback).not.toHaveBeenCalled();
    });

    it("matches SQL on UTF-16 bytes after a NUL, including the real context filter", async () => {
        const file = path.join(root, "utf16.json");
        // Valid UTF-16 letters whose little-endian bytes happen to spell an ASCII word.
        const value = Buffer.from("needle").toString("utf16le");
        fs.writeFileSync(file, "\uFEFF" + JSON.stringify({ value }), "utf16le");
        const id = insert(file, fs.readFileSync(file, "utf8"));
        cache.populateFromDatabase(db);
        const ram = new ExactChunks(cache, new GrepBudget());
        const expected = db.chunksContaining("needle", 10, yes, yes);
        expect(expected.rows.map(row => row.id)).toEqual([id]);
        const fallback = vi.spyOn(db, "chunksContaining");
        expect(ram.find(db, "needle", 10, yes, yes)).toEqual(expected);
        expect(fallback).not.toHaveBeenCalled();
        const engine = new NrekiEngine({ watchPaths: [root], dbPath: path.join(root, "unused.db") });
        const holding = vi.fn((text: string, limit: number, matches: (code: string) => boolean) => {
            const control = db.chunksContaining(text, limit, yes, matches);
            fallback.mockClear();
            const result = ram.find(db, text, limit, yes, matches);
            expect(result).toEqual(control);
            // Only exercise ranking's matcher, without triggering disk reconciliation.
            return { rows: [], total: result.total };
        });
        vi.spyOn(engine, "passageIndex").mockResolvedValue({ total: db.chunkCount(), files: () => [file], byWords: () => [], holding });
        try {
            await contextForTerms({ engine } as RouterDependencies, "needle", [], ["needle"], yes, () => null, "");
            expect(holding).toHaveBeenCalledOnce();
            expect(fallback).not.toHaveBeenCalled();
        } finally { engine.shutdown(); }
    });

    it("uses the full SQL scan when more than 64 bodies have NULs", () => {
        for (let i = 0; i < 65; i++) insert(a, "prefix\0foo");
        cache.populateFromDatabase(db);
        const ram = new ExactChunks(cache, new GrepBudget());
        const expected = db.chunksContaining("foo", 100, yes, yes);
        const fallback = vi.spyOn(db, "chunksContaining");
        expect(ram.find(db, "foo", 100, yes, yes)).toEqual(expected);
        expect(fallback).toHaveBeenCalledOnce();
    });

    it("revalidates after partial coverage, same-size replacement, compaction, and budget pressure", () => {
        const budget = new GrepBudget("1");
        const ram = new ExactChunks(cache, budget);
        const query = (s: string) => ram.find(db, s, 10, yes, yes).total;
        const sql = vi.spyOn(db, "chunksContaining");
        expect(query("foo")).toBe(2);
        expect(sql).not.toHaveBeenCalled();
        cache.tombstoneByPath(a);
        expect(query("foo")).toBe(2);
        expect(sql).toHaveBeenCalledOnce();
        cache.populateFromDatabase(db);
        db.clearChunks(a);
        insert(a, "export const replacement = 42");
        expect(query("replacement")).toBe(1);
        expect(sql).toHaveBeenCalledTimes(2);
        cache.tombstoneByPath(a);
        cache.appendChunks(db.exportChunksByPath(a));
        expect(query("foo")).toBe(1);
        cache.compact();
        expect(query("replacement")).toBe(1);
        expect(budget.usedBytes).toBeGreaterThan(0);
        expect(budget.reserve(budget.limitBytes)).toBe(true);
        expect(query("replacement")).toBe(1);
        expect(sql).toHaveBeenCalledTimes(3);
        expect(budget.usedBytes).toBe(budget.limitBytes);
    });

    it("shares only complete, verified bodies and rejects reused ids after an index reset", () => {
        const ram = new ExactChunks(cache, new GrepBudget());
        const sql = db.chunksContaining("foo", 10, yes, yes);
        const ids = sql.rows.map(row => row.id);
        expect(ids).toHaveLength(2);
        const before = db.searchPassages("foo", 10, yes);
        expect(before.length).toBeGreaterThan(0);
        expect(db["passageBodies"](ids)).toBeUndefined();
        expect(ram.find(db, "foo", 10, yes, yes)).toEqual(sql);
        expect(db["passageBodies"](ids)).toEqual(new Map(sql.rows.map(row => [row.id, row.raw_code])));
        expect(db.searchPassages("foo", 10, yes)).toEqual(before);
        expect(db["passageBodies"]([...ids, 999])).toBeUndefined();
        expect(db.chunksForHits(ids, 10, new Map([[ids[0], "stale"]]))).toEqual(sql);

        // The old cache still covers exactly these ids and has not changed version.
        db["wipeAllIndexedData"]();
        const body = "function foo() { return replacement; }";
        expect(insert(b, body)).toBe(ids[0]);
        expect(insert(a, body)).toBe(ids[1]);
        const hits = db.searchPassages("replacement", 10, yes);
        expect(hits.map(hit => hit.row.raw_code)).toEqual([body, body]);
        expect(db["passageBodies"](ids)).toBeUndefined();
        cache.populateFromDatabase(db);
        expect(ram.find(db, "foo", 10, yes, yes)).toEqual(db.chunksContaining("foo", 10, yes, yes));
        cache.tombstoneByPath(a);
        expect(db["passageBodies"](ids)).toBeUndefined();
        expect(db.searchPassages("replacement", 10, yes)).toEqual(hits);
    });

    it("rechecks the revision after a permission callback replaces rows during the scan", () => {
        const ram = new ExactChunks(cache, new GrepBudget());
        let replaced = false;
        const found = ram.find(db, "foo", 10, () => {
            if (!replaced) {
                replaced = true;
                db["wipeAllIndexedData"]();
                insert(b, "function foo() { return 111; }");
                insert(a, "function foo() { return 222; }");
            }
            return true;
        }, yes);
        expect(replaced).toBe(true);
        expect(found.total).toBe(2);
        expect(found).toEqual(db.chunksContaining("foo", 10, yes, yes));
    });

    it("observes edits, a rename, deletion and the merge of another engine", async () => {
        db.close();
        const file = path.join(root, "real.ts");
        const make = () => new NrekiEngine({ watchPaths: [root], dbPath: path.join(root, "shared.db") });
        const one = make();
        const lookup = async (s: string) => {
            const index = await one.passageIndex(yes);
            const result = index.holding(s, 10, yes);
            expect(result).toEqual(one["db"].chunksContaining(s, 10, yes, yes));
            return result.total;
        };
        try {
            fs.writeFileSync(file, "export const FirstValue = 1;\n");
            await one.ensureIndexed();
            one["db"].save();
            expect(await lookup("FirstValue")).toBeGreaterThan(0);
            const program = `
                import { NrekiEngine } from "./src/engine.ts";
                import fs from "node:fs";
                import path from "node:path";
                const root = process.argv[1];
                const two = new NrekiEngine({ watchPaths: [root], dbPath: path.join(root, "shared.db") });
                try {
                    await two.ensureIndexed();
                    const file = path.join(root, "real.ts");
                    fs.writeFileSync(file, "export const SecondValue = 22;\\n");
                    await two.indexFile(file);
                } finally { two.shutdown(); }
            `;
            execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", program, root], {
                cwd: new URL("../", import.meta.url), stdio: "pipe",
                env: { ...process.env, NREKI_SEMANTIC: "off", NREKI_VOYAGE_API_KEY: "", VOYAGE_API_KEY: "" },
            });
            one["db"].save();
            expect(await lookup("FirstValue")).toBe(0);
            expect(await lookup("SecondValue")).toBeGreaterThan(0);
            fs.renameSync(file, b);
            await one.indexDirectory(root);
            expect((await one.passageIndex(yes)).holding("SecondValue", 10, yes).rows[0].path).toBe(b);
            fs.unlinkSync(b);
            await one.indexDirectory(root);
            expect(await lookup("SecondValue")).toBe(0);
        } finally { one.shutdown(); }
    }, 20_000);
});
