import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ASTParser } from "../src/parser.js";
import { AstSandbox } from "../src/ast-sandbox.js";
import { batchSemanticEdit, detectSignatureChange, type BatchEditOp } from "../src/semantic-edit.js";

// The shapes are those of the batches Sonnet wrote in the A/B of 2026-12-17 that batch_edit refused
// although each search_text was unique in its file (tasks t03, t05 and t06).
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

    it("that patch goes in one batch with an edit inside a declaration it crosses, as in two calls", async () => {
        const inside: [string, string] = ["    text: string;", "    text: string;\n    lines: number;"];
        const file = write("splice.ts", INTERFACES);
        expect((await batchSemanticEdit([byText("splice.ts", ACROSS, FIELD_AND_HELPER)], parser, sandbox, dir)).error).toBeUndefined();
        expect((await batchSemanticEdit([byText("splice.ts", ...inside)], parser, sandbox, dir)).error).toBeUndefined();
        const inTwoCalls = fs.readFileSync(file, "utf8");
        expect(inTwoCalls).toBe(INTERFACES.replace(ACROSS, () => FIELD_AND_HELPER).replace(...inside));

        fs.writeFileSync(file, INTERFACES);
        const ops = [byText("splice.ts", ACROSS, FIELD_AND_HELPER), byText("splice.ts", ...inside)];
        const result = await batchSemanticEdit(ops, parser, sandbox, dir);
        expect(result.error).toBeUndefined();
        expect(ops.map(op => op.symbol)).toEqual(["<top-level>", "Result"]);
        expect(fs.readFileSync(file, "utf8")).toBe(inTwoCalls);
        // The interface whose edge the other patch rewrites keeps its own before and after.
        const key = ops[1].rawCodeKey ?? "";
        expect(result.oldRawCodes?.get(key)).toBe("export interface Result {\n    text: string;\n}");
        expect(result.newRawCodes?.get(key)).toBe("export interface Result {\n    text: string;\n    lines: number;\n}");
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

// Two batches of the runs of 2026-12-23 were refused although every text was unique and none touched
// another: one patch took the edge of a declaration and another one its inside.
describe("patches at the edge of a declaration and inside it go in one batch", () => {
    const STORE = "const limit = 1;\nexport class Store {\n    private timer: number | null = null;\n\n    saveSoon(): void {\n        this.timer = 1;\n    }\n\n    saveNow(): void {\n        this.timer = null;\n    }\n}\n\nexport function open(): Store {\n    const store = new Store();\n    return store;\n}\n";
    const RULES = "module.exports = {\n    rules: {\n        one: {\n            method(value) {\n\n                return value + 1;\n            }\n        }\n    }\n};\n";
    const PYTHON = "import os\n\n\n@cache\ndef first(a, b):\n    total = a + b\n    return total\n\n\nclass Engine:\n    limit = 3\n\n    def refresh(self, path):\n        return path\n";
    const GO = "package main\n\nvar Limit = 3\n\nfunc First(a int) int {\n\treturn a + 1\n}\n\nfunc Second(b int) int {\n\treturn b\n}\n";
    const cases: Array<[string, string, string, Array<[string, string]>]> = [
        ["a field with the header of a method, and its body", "store.ts", STORE, [
            ["    private timer: number | null = null;\n\n    saveSoon(): void {", "    private timer: number | null = null;\n    private count = 0;\n\n    saveSoon(delay = 1): void {"],
            ["this.timer = 1;", "this.timer = delay;"]]],
        ["the end of a method with the header of the next, and the body of the next", "store.ts", STORE, [
            ["this.timer = 1;\n    }\n\n    saveNow(): void {", "this.timer = 2;\n    }\n\n    saveNow(): void {\n        this.saveSoon();"],
            ["this.timer = null;\n", "this.timer = 0;\n"]]],
        ["the header of a class with the line above, and one of its methods", "store.ts", STORE, [
            ["const limit = 1;\nexport class Store {", "const limit = 2;\nexport class Store extends Object {"],
            ["this.timer = 1;", "this.timer = 9;"]]],
        ["both edges of a function, and its body", "store.ts", STORE, [
            ["}\n\nexport function open(): Store {", "}\n\nexport function open(count = 1): Store {"],
            ["const store = new Store();", "const store = count ? new Store() : new Store();"],
            ["return store;\n}\n", "return store;\n}\nexport const last = 1;\n"]]],
        ["a property with a method inside it, and the method's body", "rules.js", RULES, [
            ["        one: {\n            method(value) {\n", "        one: {\n            args: ['value'],\n            method(value) {\n"],
            ["return value + 1;", "return value + 2;"]]],
        ["Python: the decorated header with the lines above, and the body", "engine.py", PYTHON, [
            ["import os\n\n\n@cache\ndef first(a, b):", "import os\n\n\n@cache\ndef first(a, b, c=0):"],
            ["return total\n", "return total + c\n"]]],
        ["Python: an attribute with the header of a method, and its body", "engine.py", PYTHON, [
            ["    limit = 3\n\n    def refresh(self, path):", "    limit = 4\n\n    def refresh(self, path, force=False):"],
            ["        return path\n", "        return path if force else None\n"]]],
        ["Go: four patches over two functions", "main.go", GO, [
            ["var Limit = 3\n\nfunc First(a int) int {", "var Limit = 4\n\nfunc First(a, b int) int {"],
            ["return a + 1", "return a + b"],
            ["}\n\nfunc Second(b int) int {", "}\n\n// Second doubles b.\nfunc Second(b int) int {"],
            ["return b\n", "return b * 2\n"]]],
    ];
    it.each(cases)("%s (%s)", async (_name, base, source, patches) => {
        for (const eol of ["\n", "\r\n"]) {
            const inFile = (text: string) => text.replace(/\n/g, eol);
            const expected = inFile(patches.reduce((text, [search, replace]) => {
                expect(source.split(search)).toHaveLength(2);
                return text.replace(search, () => replace);
            }, source));
            // The order of the edits in the call makes no difference.
            for (const order of [patches, [...patches].reverse()]) {
                const file = write(base, inFile(source));
                const result = await batchSemanticEdit(order.map(([search, replace]) => byText(base, search, replace)), parser, sandbox, dir);
                expect(result.error).toBeUndefined();
                expect(fs.readFileSync(file, "utf8")).toBe(expected);
            }
        }
    });

    it("patches that name an outer and an inner declaration go together too", async () => {
        const file = write("store.ts", STORE);
        const result = await batchSemanticEdit([
            { path: "store.ts", symbol: "saveSoon", mode: "patch", search_text: "    saveSoon(): void {\n", replace_text: "    saveSoon(delay = 1): void {\n" },
            { path: "store.ts", symbol: "Store", mode: "patch", search_text: "null = null;\n\n", replace_text: "null = null;\n    private count = 0;\n\n" },
        ], parser, sandbox, dir);
        expect(result.error).toBeUndefined();
        expect(fs.readFileSync(file, "utf8")).toBe(STORE.replace("saveSoon()", "saveSoon(delay = 1)").replace("null = null;\n", "null = null;\n    private count = 0;\n"));
    });

    it("still refuses two patches over the same text, says how to send them and writes nothing", async () => {
        const file = write("store.ts", STORE);
        const other = write("other.ts", "export const label = 'before';\n");
        const edits = [
            byText("other.ts", "'before'", "'after'"),
            byText("store.ts", "    private timer: number | null = null;\n\n    saveSoon(): void {", "    saveSoon(delay = 1): void {"),
            byText("store.ts", "saveSoon(): void {\n        this.timer = 1;", "saveSoon(): void {\n        this.timer = 2;"),
        ];
        for (const order of [edits, [...edits].reverse()]) {
            const result = await batchSemanticEdit(order.map(edit => ({ ...edit })), parser, sandbox, dir);
            expect(result.success).toBe(false);
            expect(result.error).toMatch(/Overlapping patch.*Join them in one patch/);
            expect(fs.readFileSync(file, "utf8")).toBe(STORE);
            expect(fs.readFileSync(other, "utf8")).toBe("export const label = 'before';\n");
        }
    });

    it("refuses a patch of the blank lines above a declaration with an insertion there", async () => {
        const file = write("store.ts", STORE);
        const patches: BatchEditOp[] = [
            { path: "store.ts", symbol: "open", mode: "insert_before", new_code: "export const first = 1;" },
            { path: "store.ts", symbol: "open", mode: "patch", search_text: "\n\nexport function open(): Store {", replace_text: "\nexport function open(count = 1): Store {" },
        ];
        const result = await batchSemanticEdit(patches, parser, sandbox, dir);
        expect(result.error).toContain('a patch changes the lines above "open"');
        expect(fs.readFileSync(file, "utf8")).toBe(STORE);
    });

    it("reports the changed signature of a declaration whose edge another patch rewrites", async () => {
        write("store.ts", STORE);
        const ops = [
            byText("store.ts", "}\n\nexport function open(): Store {", "}\n\nexport function open(count: number): Store {"),
            byText("store.ts", "return store;", "return count ? store : new Store();"),
        ];
        const result = await batchSemanticEdit(ops, parser, sandbox, dir);
        expect(result.error).toBeUndefined();
        const key = ops[1].rawCodeKey ?? "";
        const [before, after] = [result.oldRawCodes?.get(key) ?? "", result.newRawCodes?.get(key) ?? ""];
        expect(before).toBe("export function open(): Store {\n    const store = new Store();\n    return store;\n}");
        expect(detectSignatureChange(before, after)).toBe(true);
    });

    // [what, file, patches as [symbol, search, replacement]]
    const PAIR = "function first() {\n    a();\n}\n\nfunction second() {\n    b();\n}\n";
    const PAIR_PY = "def first():\n    a()\n\n\ndef second():\n    b()\n";
    it.each<[string, string, string, Array<[string, string, string]>]>([
        ["both leave out the only blank line", "pair.js", PAIR, [
            ["first", "    a();\n}\n\n", "    a(1);\n}\n"], ["second", "\n\nfunction second() {", "\nfunction second() {"]]],
        ["both leave out one of two", "pair.py", PAIR_PY, [
            ["first", "    a()\n\n\n", "    a(1)\n\n"], ["second", "\n\n\ndef second():", "\n\ndef second():"]]],
    ])("refuses two neighbours that change the blank lines between them: %s", async (_name, base, source, patches) => {
        for (const order of [patches, [...patches].reverse()]) {
            const file = write(base, source);
            const result = await batchSemanticEdit(order.map(([symbol, search_text, replace_text]) =>
                ({ path: base, symbol, mode: "patch" as const, search_text, replace_text })), parser, sandbox, dir);
            expect(result.success).toBe(false);
            expect(result.error).toMatch(/Overlapping patch.*Join them in one patch/);
            expect(fs.readFileSync(file, "utf8")).toBe(source);
        }
    });

    it("two neighbours that quote those lines go together when only one changes them", async () => {
        const file = write("pair.js", PAIR);
        const result = await batchSemanticEdit([
            { path: "pair.js", symbol: "first", mode: "patch", search_text: "    a();\n}\n\n", replace_text: "    a(1);\n}\n\n" },
            { path: "pair.js", symbol: "second", mode: "patch", search_text: "\n\nfunction second() {", replace_text: "\n\n// The other one.\nfunction second(c) {" },
        ], parser, sandbox, dir);
        expect(result.error).toBeUndefined();
        expect(fs.readFileSync(file, "utf8")).toBe("function first() {\n    a(1);\n}\n\n// The other one.\nfunction second(c) {\n    b();\n}\n");
    });

    it("refuses to delete a declaration and change the blank lines above it from its neighbour", async () => {
        const file = write("pair.js", PAIR);
        const remove: BatchEditOp = { path: "pair.js", symbol: "second", mode: "replace", new_code: "" };
        const shared = await batchSemanticEdit([{ ...remove },
            { path: "pair.js", symbol: "first", mode: "patch", search_text: "    a();\n}\n\n", replace_text: "    a(1);\n}\n" }], parser, sandbox, dir);
        expect(shared.error).toMatch(/change the same lines in pair\.js\. Send them in two calls/);
        expect(fs.readFileSync(file, "utf8")).toBe(PAIR);
        // Without changing them it is no conflict.
        const apart = await batchSemanticEdit([{ ...remove },
            { path: "pair.js", symbol: "first", mode: "patch", search_text: "    a();\n}\n\n", replace_text: "    a(1);\n}\n\n" }], parser, sandbox, dir);
        expect(apart.error).toBeUndefined();
        expect(fs.readFileSync(file, "utf8")).toBe("function first() {\n    a(1);\n}\n");
    });

    it("an insertion before a class goes with a patch between its methods", async () => {
        const file = write("store.ts", STORE);
        const result = await batchSemanticEdit([
            { path: "store.ts", symbol: "Store", mode: "insert_before", new_code: "const more = 2;" },
            { path: "store.ts", symbol: "saveSoon", mode: "patch", search_text: "        this.timer = 1;\n    }\n\n", replace_text: "        this.timer = 2;\n    }\n" },
        ], parser, sandbox, dir);
        expect(result.error).toBeUndefined();
        expect(fs.readFileSync(file, "utf8")).toBe(STORE.replace("export class Store", "const more = 2;\n\nexport class Store")
            .replace("this.timer = 1;\n    }\n\n", "this.timer = 2;\n    }\n"));
    });

    it.each([
        ["with the old header in a comment", "\n\n// before: export function open(): Store {\nexport function open(count: number): Store {", true],
        ["with one line less above", "\nexport function open(count: number): Store {", true],
        ["with only a comment above", "\n\n// Opens it.\nexport function open(): Store {", false],
    ])("sees whether a header changed when the patch quotes the lines above: %s", async (_name, replace_text, changed) => {
        write("store.ts", STORE);
        const op: BatchEditOp = { path: "store.ts", symbol: "open", mode: "patch", search_text: "\n\nexport function open(): Store {", replace_text };
        const result = await batchSemanticEdit([op], parser, sandbox, dir);
        expect(result.error).toBeUndefined();
        const key = op.rawCodeKey ?? "";
        expect(detectSignatureChange(result.oldRawCodes?.get(key) ?? "", result.newRawCodes?.get(key) ?? "")).toBe(changed);
    });

    it("a header that another patch exports counts as changed", async () => {
        write("pair.js", PAIR);
        const ops = [
            byText("pair.js", "}\n\nfunction second() {", "}\n\nexport function second() {"),
            byText("pair.js", "b();", "b(1);"),
        ];
        const result = await batchSemanticEdit(ops, parser, sandbox, dir);
        expect(result.error).toBeUndefined();
        const key = ops[1].rawCodeKey ?? "";
        expect(detectSignatureChange(result.oldRawCodes?.get(key) ?? "", result.newRawCodes?.get(key) ?? "")).toBe(true);
    });
});
