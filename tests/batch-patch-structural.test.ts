import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ASTParser } from "../src/parser.js";
import { AstSandbox } from "../src/ast-sandbox.js";
import { batchSemanticEdit, type BatchEditOp } from "../src/semantic-edit.js";

// The shapes are those of the batches Sonnet wrote in the A/B of 2026-12-17 that batch_edit refused
// although each search_text was unique in its file (t03, t05 and t06 of D:\ab-mediciones\completa-20261217).
const parser = new ASTParser();
const sandbox = new AstSandbox();
let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-structural-")); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

const byText = (file: string, search: string, replace: string): BatchEditOp =>
    ({ path: file, symbol: "", mode: "patch", search_text: search, replace_text: replace });
function write(name: string, content: string): string {
    const file = path.join(dir, name);
    fs.writeFileSync(file, content);
    return file;
}

describe("a unique patch over whole declarations edits what holds it", () => {
    it("two neighbouring methods and the text around them edit their class (t03)", async () => {
        const source = [
            "export class Store {",
            "    private timer: number | null = null;",
            "",
            "    saveSoon(): void {",
            "        this.timer = 1;",
            "    }",
            "",
            "    saveNow(): void {",
            "        this.timer = null;",
            "    }",
            "}",
            "",
        ].join("\n");
        const file = write("store.ts", source);
        const search = "    saveSoon(): void {\n        this.timer = 1;\n    }\n\n    saveNow(): void {\n        this.timer = null;\n    }\n";
        const replace = "    saveSoon(delay = 50): void {\n        this.timer = delay;\n    }\n";
        const ops = [byText("store.ts", search, replace)];
        const result = await batchSemanticEdit(ops, parser, sandbox, dir);
        expect(result.error).toBeUndefined();
        expect(ops[0].symbol).toBe("Store");
        expect(ops[0].encloses).toBe(true);
        expect(fs.readFileSync(file, "utf8")).toBe(source.replace(search, () => replace));
    });

    it("a method's comment and header together edit its class (t06, the doc and signature of a method)", async () => {
        const source = [
            "export class Kernel {",
            "    /** Coverage of one file. */",
            "    coverage(file: string): number {",
            "        return file.length;",
            "    }",
            "}",
            "",
        ].join("\n");
        const file = write("kernel.ts", source);
        const search = "    /** Coverage of one file. */\n    coverage(file: string): number {";
        const replace = "    /**\n     * Coverage of one file.\n     * `strict` counts files outside the program as uncovered.\n     */\n    coverage(file: string, strict = false): number {";
        const ops = [byText("kernel.ts", search, replace)];
        const result = await batchSemanticEdit(ops, parser, sandbox, dir);
        expect(result.error).toBeUndefined();
        expect(ops[0].symbol).toBe("Kernel");
        expect(ops[0].encloses).toBe(true);
        expect(fs.readFileSync(file, "utf8")).toBe(source.replace(search, () => replace));
    });

    it("a function's comment and header together are a file-scope patch (t06, matchPatch)", async () => {
        const source = "/** Locate a patch. */\nexport function matchPatch(text: string,\n    eol: string): number {\n    return text.length + eol.length;\n}\n";
        const file = write("patch.ts", source);
        const search = "/** Locate a patch. */\nexport function matchPatch(text: string,\n    eol: string): number {";
        const replace = "/**\n * Locate a patch.\n * `lead` is the indentation before the symbol.\n */\nexport function matchPatch(text: string,\n    eol: string, lead = \"\"): number {";
        const ops = [byText("patch.ts", search, replace)];
        const result = await batchSemanticEdit(ops, parser, sandbox, dir);
        expect(result.error).toBeUndefined();
        expect(ops[0].symbol).toBe("<top-level>");
        expect(fs.readFileSync(file, "utf8")).toBe(source.replace(search, () => replace));
    });

    const INTERFACES = "export interface Target {\n    start: number;\n}\n\nexport interface Result {\n    text: string;\n}\n";
    const ACROSS = "    start: number;\n}\n\nexport interface Result {";
    const FIELD_AND_HELPER = "    start: number;\n    /** Indentation before the symbol. */\n    lead?: string;\n}\n\n" +
        "/** The spaces before `index` on its line. */\nfunction indentBefore(text: string, index: number): string {\n" +
        "    return text.slice(text.lastIndexOf(\"\\n\", index - 1) + 1, index);\n}\n\nexport interface Result {";

    it("the end of one interface and the start of the next take a field and a helper between them (t06, SpliceTarget)", async () => {
        const file = write("splice.ts", INTERFACES);
        const ops = [byText("splice.ts", ACROSS, FIELD_AND_HELPER)];
        const result = await batchSemanticEdit(ops, parser, sandbox, dir);
        expect(result.error).toBeUndefined();
        expect(ops[0].symbol).toBe("<top-level>");
        expect(fs.readFileSync(file, "utf8")).toBe(INTERFACES.replace(ACROSS, () => FIELD_AND_HELPER));
    });

    it("still refuses that patch in one batch with an edit inside a declaration it crosses, and writes nothing", async () => {
        const file = write("splice.ts", INTERFACES);
        const result = await batchSemanticEdit([
            byText("splice.ts", ACROSS, FIELD_AND_HELPER),
            byText("splice.ts", "    text: string;", "    text: string;\n    lines: number;"),
        ], parser, sandbox, dir);
        expect(result.success).toBe(false);
        expect(result.error).toContain('A file-scope patch reaches into "Result"');
        expect(result.error).toContain("Send them in two calls.");
        expect(fs.readFileSync(file, "utf8")).toBe(INTERFACES);
        // As two calls, both apply.
        expect((await batchSemanticEdit([byText("splice.ts", ACROSS, FIELD_AND_HELPER)], parser, sandbox, dir)).error).toBeUndefined();
        expect((await batchSemanticEdit([byText("splice.ts", "    text: string;", "    text: string;\n    lines: number;")], parser, sandbox, dir)).error).toBeUndefined();
        expect(fs.readFileSync(file, "utf8")).toBe(INTERFACES.replace(ACROSS, () => FIELD_AND_HELPER).replace("    text: string;", "    text: string;\n    lines: number;"));
    });

    it("a Python method held whole with the next header edits the class and keeps its indentation (t05)", async () => {
        const source = "class Engine:\n    def refresh(self, path):\n        return path\n\n    def stale(self, path):\n        return False\n";
        const file = write("engine.py", source);
        const search = "    def refresh(self, path):\n        return path\n\n    def stale(self, path):";
        const replace = "    def refresh(self, path, force=False):\n        return path.strip() if force else path\n\n    def stale(self, path):";
        const ops = [byText("engine.py", search, replace)];
        const result = await batchSemanticEdit(ops, parser, sandbox, dir);
        expect(result.error).toBeUndefined();
        expect(ops[0].symbol).toBe("Engine");
        expect(ops[0].encloses).toBe(true);
        expect(fs.readFileSync(file, "utf8")).toBe(source.replace(search, () => replace));
    });

    it("text inside one declaration still edits that declaration alone, without the flag", async () => {
        const source = "export class Kernel {\n    coverage(file: string): number {\n        return file.length;\n    }\n}\n";
        write("kernel.ts", source);
        const ops = [byText("kernel.ts", "return file.length;", "return file.length + 1;")];
        const result = await batchSemanticEdit(ops, parser, sandbox, dir);
        expect(result.error).toBeUndefined();
        expect(ops[0].symbol).toBe("Kernel.coverage");
        expect(ops[0].encloses).toBeUndefined();
    });
});
