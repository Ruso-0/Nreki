/**
 * Regression tests for the v12.1.0 search/index verification pass:
 *  - context_comment is persisted, so a restarted engine ranks like a fresh one
 *  - the BM25 index is lazy (startup does not tokenize every chunk)
 *  - a schema-upgrade wipe also clears symbol_io (ids are reused afterwards)
 *  - top_level gap chunks carry real character offsets
 *  - path boosts ignore the directories ABOVE the project root
 *  - fast_grep output is capped and summarizes the overflow per file
 *  (Voyage: tests/voyage-vector-index.test.ts)
 */

import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { NrekiEngine } from "../src/engine.js";
import { NrekiDB } from "../src/database.js";
import { handleFastGrep } from "../src/handlers/navigate.js";
import type { RouterDependencies } from "../src/router.js";

const ALPHA = [
    "/**",
    " * alpha.ts - zebracorn ledger utilities.",
    " */",
    "import fs from 'fs';",
    "",
    "export function computeTotals(items: number[]): number {",
    "    return items.reduce((a, b) => a + b, 0);",
    "}",
    "",
    "registerPlugin('GAP_CALL_MARKER');",
    "",
    "// Formats a quokkaflux report line.",
    "export function formatLine(n: number): string {",
    "    return `total=${n}`;",
    "}",
].join("\n");

describe("index persistence: fresh vs restarted engine", () => {
    let tmp: string;
    let dbPath: string;

    beforeAll(() => {
        tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-integrity-"));
        fs.mkdirSync(path.join(tmp, "src"), { recursive: true });
        fs.writeFileSync(path.join(tmp, "src", "alpha.ts"), ALPHA, "utf-8");
        fs.writeFileSync(
            path.join(tmp, "src", "beta.ts"),
            "export function unrelated(): void {\n    console.log('nothing here');\n}\n",
            "utf-8",
        );
        dbPath = path.join(tmp, ".nreki.db");
    });

    afterAll(() => {
        fs.rmSync(tmp, { recursive: true, force: true });
    });

    const fingerprint = (rs: Array<{ path: string; startLine: number }>) =>
        rs.map(r => `${path.basename(r.path)}:${r.startLine}`);

    it("ranks identically after a restart, including chunks matched only through comments", async () => {
        const e1 = new NrekiEngine({ dbPath, watchPaths: [tmp] });
        await e1.initialize();
        await e1.indexDirectory(tmp);
        const fresh = {
            header: await e1.search("zebracorn", 10),
            preceding: await e1.search("quokkaflux", 10),
        };
        e1.shutdown();

        // computeTotals contains "zebracorn" only via the file header comment,
        // formatLine contains "quokkaflux" only via its preceding // comment.
        expect(fresh.header.some(r => r.shorthand.includes("computeTotals"))).toBe(true);
        expect(fresh.preceding.some(r => r.shorthand.includes("formatLine"))).toBe(true);

        const e2 = new NrekiEngine({ dbPath, watchPaths: [tmp] });
        await e2.initialize();
        const restarted = {
            header: await e2.search("zebracorn", 10),
            preceding: await e2.search("quokkaflux", 10),
        };
        e2.shutdown();

        expect(fingerprint(restarted.header)).toEqual(fingerprint(fresh.header));
        expect(fingerprint(restarted.preceding)).toEqual(fingerprint(fresh.preceding));
    });

    it("stores real character offsets for top_level gap chunks", async () => {
        const db = new NrekiDB(dbPath, tmp);
        await db.initialize();
        const content = fs.readFileSync(path.join(tmp, "src", "alpha.ts"), "utf-8");
        // [id, path, symbol, startLine, rawCode]: path-format agnostic.
        const ids = db.exportAllChunksForCache().filter(r => r[4].includes("GAP_CALL_MARKER")).map(r => r[0]);
        const gaps = db.getChunksByIds(ids).filter(c => c.node_type === "top_level");
        db.close();
        expect(gaps.length).toBe(1);
        expect(gaps[0].start_index).toBeGreaterThan(0);
        expect(content.slice(gaps[0].start_index, gaps[0].end_index)).toBe(gaps[0].raw_code);
    });
});

describe("JavaScript top-level gaps", () => {
    it("retries a failed v7 JavaScript rebuild after restart and reuses unrelated chunks", async () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-js-retry-"));
        const dbPath = path.join(root, ".nreki.db");
        const js = path.join(root, "a.js");
        const ts = path.join(root, "b.ts");
        const jsCode = "function migrated() { return 42; }";
        const tsCode = "export function stable() { return 42; }";
        const legacy = new NrekiDB(dbPath, root);
        const interrupted = new NrekiEngine({ dbPath, watchPaths: [root] });
        const restarted = new NrekiEngine({ dbPath, watchPaths: [root] });
        try {
            fs.writeFileSync(js, jsCode);
            fs.writeFileSync(ts, tsCode);
            await legacy.initialize();
            legacy.upsertFile(js, legacy.hashContent(jsCode));
            const oldId = legacy.insertChunk(js, "old gap", jsCode, "top_level", 1, 1, 0, jsCode.length);
            legacy.upsertFile(ts, legacy.hashContent(tsCode));
            const stableId = legacy.insertChunk(ts, "stable", tsCode, "func", 1, 1, 0, tsCode.length, "stable");
            legacy.setMetadata("parser_schema_version", "7");
            legacy.close();

            const insert = vi.spyOn(NrekiDB.prototype, "insertChunksBatch")
                .mockImplementationOnce(() => { throw new Error("chunk write failed"); });
            try {
                await expect(interrupted.ensureIndexed()).rejects.toThrow("Index reconciliation failed");
                expect(interrupted.hasFreshIndex()).toBe(false);
                expect(insert).toHaveBeenCalledTimes(1);
            } finally {
                insert.mockRestore();
                interrupted.shutdown();
            }

            const migrated = await restarted.getChunksBySymbolExact("migrated");
            expect(migrated).toHaveLength(1);
            expect(migrated[0]).toMatchObject({ path: js, raw_code: jsCode });
            expect(migrated[0].id).not.toBe(oldId);
            expect((await restarted.getChunksBySymbolExact("stable"))[0]?.id).toBe(stableId);
        } finally {
            legacy.close();
            interrupted.shutdown();
            restarted.shutdown();
            fs.rmSync(root, { recursive: true, force: true });
        }
    });

    it("bounds JS, CJS and MJS gaps on lines and preserves CRLF, Unicode and long physical lines", async () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-js-gaps-"));
        const dbPath = path.join(root, ".nreki.db");
        const statement = (label: string, repeats: number) =>
            `registerPlugin("${label}${"🧭".repeat(repeats)}");`;
        const middle = statement("oversized-middle", 1_400);
        const content = [
            ...Array.from({ length: 4 }, (_, i) => statement(`group${i}`, 360)),
            "function keep() { return 1; }",
            statement("oversized", 1_400),
            middle,
            statement("finish", 20),
        ].join("\r\n");
        const files = ["sample.js", "common.cjs", "module.mjs", "keep.ts"]
            .map(name => path.join(root, name));
        const engine = new NrekiEngine({ dbPath, watchPaths: [root] });
        try {
            for (const file of files) fs.writeFileSync(file, content);
            expect(await engine.indexDirectory(root)).toMatchObject({ indexed: 4, errors: 0 });
            const deps = { engine } as RouterDependencies;
            const grep = async (query: string) =>
                (await handleFastGrep({ action: "fast_grep", query }, deps)).content[0].text;
            expect(await grep("group3")).toContain("Found 4 match(es)");

            // Literal mode reads the physical text (14.1): a multi-line query crosses the gaps
            // split at 2,500 characters, and a declaration, as regex:true always did.
            const matches = await grep(`🧭");\r\n${middle}\r\nregisterPlugin("finish`);
            expect(matches).toContain("Found 4 match(es) within 4 AST symbol(s)");
            for (const file of files) {
                expect(matches).toContain(`${path.basename(file)} :: <top-level> (L6) [match spans multiple lines]`);
            }
            const intoDeclaration = await grep('🧭");\r\nfunction keep()');
            expect(intoDeclaration).toContain("Found 4 match(es)");
            for (const file of files) {
                expect(intoDeclaration).toContain(`${path.basename(file)} :: <top-level> (L4) [match spans multiple lines]`);
            }
            engine.shutdown();

            const db = new NrekiDB(dbPath, root);
            await db.initialize();
            try {
                const ids = db.exportAllChunksForCache().map(([id]) => id);
                const chunks = db.getChunksByIds(ids);
                for (const file of files) {
                    const gaps = chunks.filter(chunk => chunk.path === file && chunk.node_type === "top_level")
                        .sort((a, b) => a.start_line - b.start_line);
                    const ranges = gaps.map(gap => [gap.start_line, gap.end_line]);
                    expect(ranges).toEqual(file.endsWith(".ts") ? [[1, 4], [6, 8]] : [[1, 3], [4, 4], [6, 6], [7, 7], [8, 8]]);
                    for (const gap of gaps) {
                        expect(content.slice(gap.start_index, gap.end_index)).toBe(gap.raw_code);
                        if (!file.endsWith(".ts") && gap.start_line !== 6 && gap.start_line !== 7) {
                            expect(gap.raw_code.length).toBeLessThanOrEqual(2_500);
                        }
                    }
                    expect(gaps.find(gap => gap.start_line === 6)?.raw_code).toContain("oversized");
                }
            } finally {
                db.close();
            }
        } finally {
            engine.shutdown();
            fs.rmSync(root, { recursive: true, force: true });
        }
    });

    // The indexer kept whole-line coverage and the 2,000-character gap cutoff for ".html" only:
    // an .htm page lost the text beside an id element on its line, and its uncovered markup
    // became one unbounded gap (audit 2026-12-07). The parser always read .htm as HTML.
    it("indexes an .htm page as it indexes the same .html page", async () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-htm-"));
        const dbPath = path.join(root, ".nreki.db");
        const page = "<div id=\"hero\">Hello</div> <span>side text</span>\n" +
            "<p>filler paragraph text that no id names</p>\n".repeat(150) +
            "<section id=\"end\">End</section>\n";
        fs.writeFileSync(path.join(root, "page.html"), page);
        fs.writeFileSync(path.join(root, "page.htm"), page);
        const engine = new NrekiEngine({ dbPath, watchPaths: [root] });
        try {
            expect(await engine.indexDirectory(root)).toMatchObject({ indexed: 2, errors: 0 });
            engine.shutdown();
            const db = new NrekiDB(dbPath, root);
            await db.initialize();
            try {
                const rows = (name: string) => db.exportChunksByPath(path.join(root, name)).map(row => [row[3], row[4]]);
                expect(rows("page.html").length).toBeGreaterThan(3); // id chunks and gaps cut at 2,000 characters
                expect(rows("page.htm")).toEqual(rows("page.html"));
            } finally {
                db.close();
            }
        } finally {
            engine.shutdown();
            fs.rmSync(root, { recursive: true, force: true });
        }
    });
});

describe("NrekiDB: schema upgrade wipe and path boosts", () => {
    let tmp: string;

    beforeAll(() => {
        tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-db-integrity-"));
    });

    afterAll(() => {
        fs.rmSync(tmp, { recursive: true, force: true });
    });

    it("clears symbol_io when an outdated schema forces a re-index", async () => {
        const dbPath = path.join(tmp, "upgrade.db");
        const db1 = new NrekiDB(dbPath);
        await db1.initialize();
        const id = db1.insertChunk("/p/src/a.ts", "function a()", "function a() {}", "function", 1, 1, 0, 15, "a");
        db1.insertSymbolIosBulk([{ chunkId: id, ioType: "consumes", typeName: "StaleType" }]);
        db1.setMetadata("parser_schema_version", "4");
        db1.save();
        db1.close();

        const db2 = new NrekiDB(dbPath);
        await db2.initialize();
        expect(db2.getAllTypeNames()).toEqual([]);
        expect(db2.getStats().total_chunks).toBe(0);
        db2.close();
    });

    it("computes path boosts relative to the project root", async () => {
        // A root that itself lives under a "scripts" folder used to put every
        // file in the 0.4 bucket, so src/ lost its boost.
        const root = path.join(tmp, "scripts", "proj");
        const db = new NrekiDB(path.join(tmp, "boost.db"), root);
        await db.initialize();
        const body = "export function handler() { return 'flamingo'; }";
        db.insertChunk(path.join(root, "src", "one.ts"), "function handler()", body, "function", 1, 1, 0, body.length, "handler");
        db.insertChunk(path.join(root, "tests", "two.ts"), "function handler()", body, "function", 1, 1, 0, body.length, "handler");
        const res = db.searchKeywordOnly("flamingo", 5);
        db.close();
        expect(res).toHaveLength(2);
        expect(path.basename(res[0].path)).toBe("one.ts");
        expect(res[0].rrf_score / res[1].rrf_score).toBeGreaterThan(2);
    });

    it("indexes only project-relative path terms on insertion and after restart", async () => {
        const root = path.join(tmp, "hostprefix", "nreki-clinic-4HHaDe");
        const dbPath = path.join(tmp, "lexical-paths.db");
        const manifest = path.join(root, "manifest.json");
        const nested = path.join(root, "billing", "handler.ts");
        const checkPaths = (db: NrekiDB) => {
            expect(db.searchKeywordOnly("Corrige el redondeo de facturas")).toEqual([]);
            expect(db.searchKeywordOnly("hostprefix")).toEqual([]);
            expect(db.searchKeywordOnly("manifest").map(hit => hit.path)).toEqual([manifest]);
            expect(db.searchKeywordOnly("billing").map(hit => hit.path)).toEqual([nested]);
        };
        const fresh = new NrekiDB(dbPath, root);
        await fresh.initialize();
        try {
            fresh.searchKeywordOnly("manifest"); // Load the index before the incremental inserts.
            fresh.insertChunk(manifest, "{}", "{}", "top_level", 1, 1);
            fresh.insertChunk(nested, "handle()", "function handle() {}", "function", 1, 1);
            checkPaths(fresh);
        } finally { fresh.close(); }

        const reopened = new NrekiDB(dbPath, root);
        await reopened.initialize();
        try { checkPaths(reopened); } finally { reopened.close(); }
    });

    it("builds the BM25 index lazily from the stored rows", async () => {
        const dbPath = path.join(tmp, "lazy.db");
        const db1 = new NrekiDB(dbPath, tmp);
        await db1.initialize();
        db1.insertChunk(path.join(tmp, "src", "c.ts"), "function c()", "function c() {}", "function", 1, 1, 0, 15, "c", "pelican notes");
        db1.save();
        db1.close();

        const db2 = new NrekiDB(dbPath, tmp);
        await db2.initialize();
        // Deleting and inserting before the first search must not corrupt the deferred build.
        db2.clearChunks(path.join(tmp, "src", "c.ts"));
        db2.insertChunk(path.join(tmp, "src", "d.ts"), "function d()", "function d() {}", "function", 1, 1, 0, 15, "d", "pelican again");
        const res = db2.searchKeywordOnly("pelican", 5);
        db2.close();
        expect(res.map(r => path.basename(r.path))).toEqual(["d.ts"]);
    });
});

describe("fast_grep output cap", () => {
    function deps(hits: Array<{ path: string; raw_code: string; start_line: number; symbol_name: string }>): RouterDependencies {
        return {
            engine: {
                initialize: async () => {},
                getProjectRoot: () => path.resolve("/repo"),
                hasIndexedFiles: () => true,
                indexDirectory: async () => ({ indexed: 0, skipped: 0, errors: 0 }),
                fastGrep: async (q: string, limit: number) => hits.filter(h => h.raw_code.includes(q)).slice(0, limit),
            },
        } as unknown as RouterDependencies;
    }
    // Distinct per file: a line repeated across files is printed once (see field-report-20261130).
    const manyLines = (n: number, tag: string) => Array.from({ length: n }, (_, i) => `const ${tag}${i} = ${i};`).join("\n");
    const hits = [
        { path: path.resolve("/repo/tests/a.test.ts"), raw_code: manyLines(100, "a"), start_line: 1, symbol_name: "t" },
        { path: path.resolve("/repo/src/b.ts"), raw_code: manyLines(100, "b"), start_line: 1, symbol_name: "b" },
        { path: path.resolve("/repo/src/c.ts"), raw_code: manyLines(100, "c"), start_line: 1, symbol_name: "c" },
    ];
    const hitLines = (text: string) => text.split("\n").filter(l => / :: /.test(l));

    it("prints at most 120 lines, production code first, and summarizes the rest per file", async () => {
        const text = (await handleFastGrep({ action: "fast_grep", query: "const " }, deps(hits))).content[0].text ?? "";
        const shown = hitLines(text);
        expect(text).toContain("Found 300 match(es)");
        expect(shown).toHaveLength(120);
        expect(shown[0].startsWith("src/b.ts")).toBe(true);
        expect(shown.some(l => l.startsWith("tests/"))).toBe(false);
        expect(text).toContain("180 more match(es) in: src/c.ts (80), tests/a.test.ts (100)");
    });

    it("an explicit limit raises the line cap", async () => {
        const text = (await handleFastGrep({ action: "fast_grep", query: "const ", limit: 500 }, deps(hits))).content[0].text ?? "";
        expect(hitLines(text)).toHaveLength(300);
        expect(text).not.toContain("Output capped");
    });
});
