/**
 * v10.7.0 — Integration tests for handleOutline (NREKI Way features).
 *
 * Covers three parasitic signals added in v10.7.0:
 *   - Ghost Oracle: exported symbols with 0 external refs get `👻 [0 ext refs]`.
 *   - Ghost Oracle entry-file exemption: exports in index/config/test files
 *     must NOT get the ghost tag (they're referenced by the runtime, not by
 *     the import graph).
 *   - Immortal ASSERT engrams: engrams whose insight starts with "ASSERT"
 *     (case-insensitive) survive AST hash mutation. Regular engrams still
 *     invalidate on mutation.
 *
 * Pattern follows tests/bugfix-audit.test.ts + tests/nreki-integration.test.ts:
 *   temp project + real NrekiEngine, no heavy mocking. The deps object only
 *   needs `engine` because handleOutline uses nothing else.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { NrekiEngine } from "../src/engine.js";
import { handleOutline } from "../src/handlers/navigate.js";
import { handleContext } from "../src/handlers/context-pack.js";
import type { RouterDependencies } from "../src/router.js";
import { estimateTokens } from "../src/utils/token-estimator.js";
import { defined } from "./defined.js";
import { partsOf } from "./router-parts.js";

function createTempProject(files: Record<string, string>): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-outline-"));
    fs.writeFileSync(path.join(dir, "tsconfig.json"), JSON.stringify({
        compilerOptions: {
            target: "ES2022", module: "Node16", moduleResolution: "Node16",
            strict: true, esModuleInterop: true, outDir: "dist", rootDir: ".",
            skipLibCheck: true,
        },
        include: ["./**/*.ts"], exclude: ["node_modules", "dist"],
    }));
    for (const [filePath, content] of Object.entries(files)) {
        const fullPath = path.join(dir, filePath);
        const dirName = path.dirname(fullPath);
        if (!fs.existsSync(dirName)) fs.mkdirSync(dirName, { recursive: true });
        fs.writeFileSync(fullPath, content);
    }
    return dir;
}

async function bootEngine(dir: string): Promise<NrekiEngine> {
    const engine = new NrekiEngine({
        dbPath: path.join(dir, ".nreki-test.db"),
        watchPaths: [dir],
    });
    await engine.initialize();
    await engine.indexDirectory(dir);
    return engine;
}

function makeDeps(engine: NrekiEngine): RouterDependencies {
    // handleOutline only reads deps.engine — other fields are unused.
    return partsOf(engine);
}

function extractText(response: { content: Array<{ text?: string }> }): string {
    return response.content[0]?.text ?? "";
}

describe("handleOutline — v10.7.0 Ghost Oracle + Immortal Engrams", () => {
    let dir: string;
    let engine: NrekiEngine;

    afterEach(async () => {
        if (engine) await engine.shutdown();
        if (dir) {
            try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
        }
    });

    it("ghost tag appears on exported symbol with 0 external references", async () => {
        dir = createTempProject({
            "lib.ts":
                "export function usedHelper(): number { return 1; }\n" +
                "export function lonelyExport(): number { return 42; }\n",
            "consumer.ts":
                "import { usedHelper } from \"./lib.js\";\n" +
                "export function doWork(): number { return usedHelper() + 1; }\n",
        });
        engine = await bootEngine(dir);

        const response = await handleOutline({ action: "outline", path: "lib.ts" }, makeDeps(engine));
        const text = extractText(response);

        // lonelyExport appears nowhere except its own declaration file.
        expect(text).toContain("lonelyExport");
        expect(text).toMatch(/lonelyExport.*👻 \[0 ext refs\]/);

        // usedHelper IS referenced by consumer.ts — must NOT be ghost-tagged.
        expect(text).toContain("usedHelper");
        const helperLine = text.split("\n").find(l => l.includes("usedHelper")) ?? "";
        expect(helperLine).not.toContain("👻");
    });

    it("connects an explicit large C source to local excerpts when it is missing from the index", async () => {
        const pad = "/* " + "x".repeat(501_000) + " */\n";
        dir = createTempProject({ "quotes.c": pad + "int invoice_fee(int region) {\n  if (region == 23)\n    return 1789;\n  return 0;\n}\n" });
        engine = await bootEngine(dir);
        const params = { action: "context", query: "Inspect quotes.c. What does invoice_fee return for region 23?", token_budget: 300 };
        const text = extractText(await handleContext(params, makeDeps(engine)));
        expect(text).toContain("return 1789;");
        expect(text).toContain("invoice_fee L2-L5");
        expect(estimateTokens(text)).toBeLessThanOrEqual(300);
        const ambiguous = extractText(await handleContext({ ...params, query: "List the declarations in quotes.c" }, makeDeps(engine)));
        expect(ambiguous).toContain('action:"outline"');
        const forbidden = extractText(await handleContext({ ...params, query: params.query + " Do not read quotes.c." }, makeDeps(engine)));
        expect(forbidden).not.toContain("return 1789;");
        const distractors = Array.from({ length: 12 }, (_, i) => `  if (region == 23${i}) return 0; // 23`).join("\n");
        fs.writeFileSync(path.join(dir, "quotes.c"), pad + `int invoice_fee(int region) {\n${distractors}\n  if (region == 23)\n    return 1789;\n  return 0;\n}`);
        const tokenMatch = extractText(await handleContext(params, makeDeps(engine)));
        expect(tokenMatch).toContain("if (region == 23)\n    return 1789;");
        fs.writeFileSync(path.join(dir, ".gitignore"), "quotes.c\n");
        const ignored = extractText(await handleContext(params, makeDeps(engine)));
        expect(ignored).not.toContain("return 1789;");
    });

    it("pages matching C names exactly once within the requested token budget", async () => {
        const names = Array.from({ length: 220 }, (_, i) => `probe_${String(i).padStart(3, "0")}`);
        dir = createTempProject({
            "many.c": [...names, "unrelated"].map(name => `int ${name}(void) { return 1; }`).join("\n"),
        });
        engine = await bootEngine(dir);
        let offset = 0;
        const found: string[] = [];
        do {
            const text = extractText(await handleOutline({
                action: "outline", path: "many.c", query: "PROBE_", token_budget: 180, offset, limit: 20,
            }, makeDeps(engine)));
            expect(estimateTokens(text)).toBeLessThanOrEqual(180);
            expect(text).not.toContain("unrelated");
            const pageNames = text.match(/probe_\d{3}/g) ?? [];
            expect(pageNames.length).toBeGreaterThan(0);
            expect(pageNames.length).toBeLessThanOrEqual(20);
            found.push(...pageNames);
            const next = /Next: offset:(\d+)/.exec(text);
            if (!next) break;
            expect(Number(next[1])).toBe(offset + pageNames.length);
            offset = Number(next[1]);
        } while (offset < names.length);
        expect(found).toEqual(names);
    });

    it("detects an edited export between pages even with identical size and timestamp", async () => {
        const original = ["aaaa", "bbbb", "cccc"].map(name => `int ${name}(void) { return 1; }`).join("\n");
        dir = createTempProject({ "prices.c": original });
        engine = await bootEngine(dir);
        const file = path.join(dir, "prices.c");
        const stat = fs.statSync(file);
        const params = { action: "outline", path: "prices.c", include_raw: false, limit: 1 };
        const first = extractText(await handleOutline(params, makeDeps(engine)));
        const next = /Next: offset:1 revision:"([0-9a-f]+)"/.exec(first);
        expect(next).toBeTruthy();
        const continuation = { ...params, offset: 1, revision: defined(next)[1] };
        const second = extractText(await handleOutline(continuation, makeDeps(engine)));
        expect(second).toContain("bbbb L2-L2");
        fs.writeFileSync(file, original.replace("aaaa", "zzzz"));
        fs.utimesSync(file, stat.atime, stat.mtime);
        const changed = extractText(await handleOutline(continuation, makeDeps(engine)));
        expect(changed).toContain("discard previous pages");
        expect(changed).toContain("zzzz L1-L1");
        expect(changed).not.toContain("bbbb L2-L2");
        expect(changed).not.toContain(defined(next)[1]);
    });

    it("keeps a normal file's complete listing ahead of optional bodies", async () => {
        const functions = Array.from({ length: 512 }, (_, i) => `adjust_${String(i).padStart(4, "0")}`);
        const body = Array.from({ length: 10 }, (_, i) => `  if (x == ${i}) x += ${i};`).join("\n");
        dir = createTempProject({ "prices.c": [
            `int calculatePrice(int x) {\n${body}\n  return x;\n}`,
            ...functions.map(name => `int ${name}(void) { return 1; }`),
        ].join("\n") });
        engine = await bootEngine(dir);
        const text = extractText(await handleOutline({ action: "outline", path: "prices.c" }, makeDeps(engine)));
        expect(text.match(/adjust_\d{4}/g)).toEqual(functions);
        expect(text).not.toContain("Next: offset:");
        expect(text).toContain("if (x == 9)");
    });

    it("shows bodies only on the first unfiltered page and honors a smaller explicit total", async () => {
        const body = Array.from({ length: 14 }, (_, i) => `  if (x == ${i}) x += ${i};`).join("\n");
        dir = createTempProject({ "prices.c": ["calculatePrice", "computePrice"].map(name =>
            `int ${name}(int x) {\n${body}\n  return x;\n}`).join("\n") });
        engine = await bootEngine(dir);
        const params = { action: "outline", path: "prices.c" };
        for (const selection of [{ query: "Price" }, { offset: 1 }]) {
            const text = extractText(await handleOutline({ ...params, ...selection }, makeDeps(engine)));
            expect(text).toContain("computePrice");
            expect(text).not.toContain("if (x == 13)");
        }
        const limited = extractText(await handleOutline({ ...params, token_budget: 128 }, makeDeps(engine)));
        expect(estimateTokens(limited)).toBeLessThanOrEqual(128);
        expect(limited).toContain("BUDGET LIMIT");
    });

    it("lists qualified names and ranges without computing triage or reconciling notes for an inventory", async () => {
        dir = createTempProject({ "rates.ts": [
            "export class Rates {", "    calculatePrice(x: number) {",
            "        for (let i = 0; i < 10; i++) x += i * 3;", "        return x;", "    }", "}",
            "export class Other {", "    calculatePrice(y: string) { return y; }", "}",
        ].join("\n") });
        engine = await bootEngine(dir);
        const absolute = path.resolve(dir, "rates.ts");
        engine.upsertEngram(absolute, "Rates.calculatePrice", "deadbeef".repeat(8), "A previous revision.");
        const ghostLookup = vi.spyOn(engine, "searchFilesBySymbol");
        const params = { action: "outline", path: "rates.ts", include_raw: false };
        const text = extractText(await handleOutline(params, makeDeps(engine)));
        expect(text).toMatch(/^Rates\.calculatePrice L2-L5$/m);
        expect(text).toMatch(/^Other\.calculatePrice L8-L8$/m);
        expect(text).not.toMatch(/return |calculatePrice\(|Engram|ext refs/);
        expect(ghostLookup).not.toHaveBeenCalled();
        expect(engine.getEngramsForFile(absolute).has("Rates.calculatePrice")).toBe(true);
        const signatures = extractText(await handleOutline({ ...params, signatures: true }, makeDeps(engine)));
        expect(signatures).toContain("calculatePrice(x: number)");
        expect(signatures).not.toContain("return x;");
    });

    it("reports unknown totals and incomplete search results when the parser cuts off", async () => {
        dir = createTempProject({
            "capped.c": Array.from({ length: 2001 }, (_, i) => `int probe_${i}(void) { return 1; }`).join("\n"),
        });
        engine = await bootEngine(dir);
        const text = extractText(await handleOutline({
            action: "outline", path: "capped.c", query: "probe_2000",
        }, makeDeps(engine)));
        expect(text).toMatch(/2000.*parser limit.*total unknown/i);
        expect(text).toMatch(/0 matches among parsed symbols/i);
        expect(text).not.toContain("Next:");
    });

    it("ghost tag does NOT appear on exports in entry files (index / config / test)", async () => {
        dir = createTempProject({
            "index.ts":
                "export function main(): void { /* entry point */ }\n",
            "app.config.ts":
                "export const settings = { port: 3000 };\n",
            "foo.test.ts":
                "export function testHelper(): boolean { return true; }\n",
        });
        engine = await bootEngine(dir);

        for (const file of ["index.ts", "app.config.ts", "foo.test.ts"]) {
            const response = await handleOutline({ action: "outline", path: file }, makeDeps(engine));
            const text = extractText(response);
            // Even though main/settings/testHelper have 0 external refs, the
            // entry-file exemption keeps them off the ghost-list.
            expect(text).not.toContain("👻");
        }
    });

    it("immortal ASSERT engram survives AST-hash mutation", async () => {
        dir = createTempProject({
            "immortal.ts":
                "export function validate(input: string): boolean {\n" +
                "    return input.length > 0;\n" +
                "}\n",
        });
        engine = await bootEngine(dir);

        // Seed an engram with a DELIBERATELY WRONG hash — simulates a
        // post-mutation state where the code no longer matches the stored
        // hash. The ASSERT prefix makes it immortal anyway.
        const resolvedPath = path.resolve(dir, "immortal.ts");
        engine.upsertEngram(
            resolvedPath,
            "validate",
            "deadbeef".repeat(8), // 64-char fake SHA256
            "ASSERT input must never be null — caller guarantees pre-check.",
        );

        const response = await handleOutline({ action: "outline", path: "immortal.ts" }, makeDeps(engine));
        const text = extractText(response);

        // Engram line must render despite hash mismatch.
        expect(text).toContain("[Engram]: ASSERT input must never be null");
        expect(text).not.toContain("Engram invalidated");
        // And the "obsolete engram(s) deleted" summary must NOT fire for it.
        expect(text).not.toMatch(/obsolete engram\(s\) automatically deleted/);
    });

    it("regular engram DOES invalidate on AST-hash mutation", async () => {
        dir = createTempProject({
            "mortal.ts":
                "export function greet(name: string): string {\n" +
                "    return `hello, ${name}`;\n" +
                "}\n",
        });
        engine = await bootEngine(dir);

        const resolvedPath = path.resolve(dir, "mortal.ts");
        engine.upsertEngram(
            resolvedPath,
            "greet",
            "c0ffeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
            "Returns a greeting — safe to call with any utf-8 name.",
        );

        const response = await handleOutline({ action: "outline", path: "mortal.ts" }, makeDeps(engine));
        const text = extractText(response);

        // Hash mismatch + no ASSERT prefix → must invalidate.
        expect(text).toContain("Engram invalidated");
        expect(text).toMatch(/obsolete engram\(s\) automatically deleted/);
    });

    it("immortal ASSERT is case-insensitive (assert / ASSERT / AsSeRt all match)", async () => {
        dir = createTempProject({
            "ci.ts": "export function f(): number { return 1; }\n",
        });
        engine = await bootEngine(dir);

        const resolvedPath = path.resolve(dir, "ci.ts");
        engine.upsertEngram(
            resolvedPath,
            "f",
            "1234".repeat(16), // wrong hash, 64 chars
            "assert this value is always positive",
        );

        const response = await handleOutline({ action: "outline", path: "ci.ts" }, makeDeps(engine));
        const text = extractText(response);

        expect(text).toContain("[Engram]: assert this value is always positive");
        expect(text).not.toContain("Engram invalidated");
    });
});
