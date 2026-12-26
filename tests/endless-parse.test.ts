/**
 * tree-sitter 0.24 never comes back from some JavaScript and TypeScript that stops in the middle of a `catch`, and the
 * server has a single thread. Whoever reads such a text gets an answer in seconds, and it says that the text was not
 * read to its end.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import Parser from "web-tree-sitter";
import { AstSandbox } from "../src/ast-sandbox.js";
import { CircuitBreaker } from "../src/circuit-breaker.js";
import { NrekiEngine } from "../src/engine.js";
import { classifyAndGenerateShadow } from "../src/hologram/shadow-generator.js";
import { TokenMonitor } from "../src/monitor.js";
import { handleCode, handleNavigate, type RouterDependencies } from "../src/router.js";
import { safeParse, UNFINISHED } from "../src/utils/safe-parse.js";

const WHOLE = `import { total } from "./total";
export function load() {
  try {
    return total(1);
  } catch {
    return { ok: false };
  }
}
`;
/** The same function while it is being written. The parser goes round for ever at its end. */
const HALF = WHOLE.slice(0, WHOLE.indexOf("ok: false")) + ": h,\n";
const HALF_LINE = 6;

describe("a text that the parser never finishes", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-endless-"));
    const engine = new NrekiEngine({ watchPaths: [root], dbPath: path.join(root, ".nreki.db") });
    const sandbox = new AstSandbox();
    const deps: RouterDependencies = { engine, sandbox, monitor: new TokenMonitor(), circuitBreaker: new CircuitBreaker(root) };
    const onDisk = (name: string) => fs.readFileSync(path.join(root, name), "utf8");
    let parser: Parser, language: Parser.Language;

    beforeAll(async () => {
        fs.writeFileSync(path.join(root, "total.ts"), "export function total(n: number): number {\n  return n * 2;\n}\n");
        fs.writeFileSync(path.join(root, "whole.ts"), WHOLE);
        fs.writeFileSync(path.join(root, "half.ts"), HALF);
        await engine.ensureIndexed();
        parser = new Parser();
        language = await Parser.Language.load(fileURLToPath(new URL("../wasm/tree-sitter-typescript.wasm", import.meta.url)));
        parser.setLanguage(language);
    });
    afterAll(() => {
        engine.shutdown();
        sandbox.shutdown();
        parser.delete();
        fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
    });

    it("is left after a few seconds, only once, and the parser reads the next one", () => {
        expect(safeParse(parser, HALF, () => "read")).toBeNull();
        const start = performance.now();
        expect(safeParse(parser, HALF, () => "read")).toBeNull();
        expect(performance.now() - start).toBeLessThan(500);
        expect(safeParse(parser, WHOLE, tree => tree.rootNode.hasError)).toBe(false);
    });

    it.each(["typescript", "tsx", "javascript"])("has its error told by TypeScript in %s", async language => {
        // A clock that runs: each look at it is a quarter of a second later.
        let now = performance.now();
        const clock = vi.spyOn(performance, "now").mockImplementation(() => now += 250);
        try {
            const { valid, errors } = await sandbox.validateCode(HALF, language, WHOLE);
            expect(valid).toBe(false);
            expect(errors[0]).toMatchObject({ line: HALF_LINE, context: "    return { : h," });
        } finally {
            clock.mockRestore();
        }
    });

    it("is refused as an edit, and nothing is written", async () => {
        const edit = { path: "whole.ts", mode: "patch" as const, search_text: "ok: false };\n  }\n}\n", replace_text: ": h,\n" };
        const { isError, content } = await handleCode("batch_edit", { action: "batch_edit", edits: [edit] }, deps);
        expect(content[0].text).toContain("syntax error in whole.ts");
        expect(isError).toBe(true);
        expect(onDisk("whole.ts")).toBe(WHOLE);
    });

    it("is in the index as text, beside the other files", async () => {
        const found = await handleNavigate("fast_grep", { action: "fast_grep", query: "total(1)" }, deps);
        expect(found.content[0].text).toContain("half.ts");
        expect(found.content[0].text).toContain("whole.ts");
    });

    it("has an outline that says so", async () => {
        const { content } = await handleNavigate("outline", { action: "outline", path: "half.ts" }, deps);
        expect(content[0].text).toContain(UNFINISHED);
    });

    it("is not left out of the uses of a symbol", async () => {
        const { content } = await handleNavigate("prepare_refactor", { action: "prepare_refactor", symbol: "total", path: "total.ts" }, deps);
        expect(content[0].text).toMatch(/half\.ts:L1 .*did not get to the end/);
        expect(content[0].text).toMatch(/whole\.ts:L4/);
    });

    it("has no declarations made of it", () => {
        expect(classifyAndGenerateShadow("half.ts", HALF, parser, language)).toMatchObject({ prunable: false, shadow: null });
    });

    it("can be repaired: by its text, since its symbols are unknown", async () => {
        const edit = (symbol?: string) => handleCode("batch_edit", {
            action: "batch_edit", edits: [{ path: "half.ts", symbol, mode: "patch", search_text: ": h,\n", replace_text: "ok: false };\n  }\n}\n" }],
        }, deps);
        expect((await edit("load")).content[0].text).toContain("without symbol");
        expect(onDisk("half.ts")).toBe(HALF);
        const { isError, content } = await edit();
        expect(isError, content[0].text).toBeFalsy();
        expect(onDisk("half.ts")).toBe(WHOLE);
    });
});
