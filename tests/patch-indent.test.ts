/**
 * A patch whose search_text starts on a nested symbol's declaration line, with the file's own
 * indentation, shifted every replacement line but the first left by the symbol's column.
 * Tree-sitter's text of a symbol starts at its first character, so the indentation-tolerant
 * match measured no indentation on that line. TypeScript was written misindented (it still
 * compiles), and a valid Python @property was rejected as a syntax error. edit and batch_edit
 * share the cause.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ASTParser } from "../src/parser.js";
import { AstSandbox } from "../src/ast-sandbox.js";
import { batchSemanticEdit, semanticEdit } from "../src/semantic-edit.js";

const TS_BEFORE = [
    "export class Cache {",
    "    private rows = \"\";",
    "",
    "    populate(db: string): void {",
    "        this.rows = db;",
    "    }",
    "}",
    "",
].join("\n");
const TS_SEARCH = "    populate(db: string): void {\n        this.rows = db;";
const TS_REPLACE = "    /** Loads the rows. */\n    populate(db: string): void {\n        this.rows = db.trim();";
const TS_AFTER = [
    "export class Cache {",
    "    private rows = \"\";",
    "",
    "    /** Loads the rows. */",
    "    populate(db: string): void {",
    "        this.rows = db.trim();",
    "    }",
    "}",
    "",
].join("\n");

const PY_BEFORE = "class Account:\n    def balance(self):\n        return self._balance\n";
const PY_SEARCH = "    def balance(self):\n        return self._balance";
const PY_REPLACE = "    @property\n    def balance(self):\n        return self._balance";
const PY_AFTER = "class Account:\n    @property\n    def balance(self):\n        return self._balance\n";

let root: string;
let parser: ASTParser;
let sandbox: AstSandbox;

beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-patch-indent-"));
    parser = new ASTParser();
    sandbox = new AstSandbox();
    await parser.initialize();
    await sandbox.initialize();
});

afterAll(() => {
    fs.rmSync(root, { recursive: true, force: true });
});

type Apply = (file: string, symbol: string, search: string, replace: string) => Promise<{ success: boolean; error?: string }>;

const tools: Array<[string, Apply]> = [
    ["batch_edit", (file, symbol, search, replace) =>
        batchSemanticEdit([{ path: file, symbol, mode: "patch", search_text: search, replace_text: replace }], parser, sandbox, root)],
    ["edit", (file, symbol, search, replace) =>
        semanticEdit(file, symbol, undefined, parser, sandbox, root, "patch", false, search, replace)],
];

describe.each(tools)("%s: a patch starting on a nested declaration line", (tool, apply) => {
    const write = (name: string, text: string): string => {
        const file = path.join(root, tool, name);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, text);
        return file;
    };

    it("keeps the indentation of a TypeScript method", async () => {
        const file = write("cache.ts", TS_BEFORE);
        const result = await apply(file, "populate", TS_SEARCH, TS_REPLACE);
        expect(result.error).toBeUndefined();
        expect(fs.readFileSync(file, "utf8")).toBe(TS_AFTER);
    });

    it("keeps it with CRLF line endings", async () => {
        const crlf = (s: string) => s.replace(/\n/g, "\r\n");
        const file = write("cache-crlf.ts", crlf(TS_BEFORE));
        const result = await apply(file, "populate", TS_SEARCH, TS_REPLACE);
        expect(result.error).toBeUndefined();
        expect(fs.readFileSync(file, "utf8")).toBe(crlf(TS_AFTER));
    });

    it("accepts a Python @property added on the declaration line", async () => {
        const file = write("account.py", PY_BEFORE);
        const result = await apply(file, "balance", PY_SEARCH, PY_REPLACE);
        expect(result.error).toBeUndefined();
        expect(result.success).toBe(true);
        expect(fs.readFileSync(file, "utf8")).toBe(PY_AFTER);
    });

    it("still writes a declaration-line patch copied without its indentation as it was given", async () => {
        const file = write("cache-bare.ts", TS_BEFORE);
        const result = await apply(file, "populate", "populate(db: string): void {", "populate(db: string, strict = false): void {");
        expect(result.error).toBeUndefined();
        expect(fs.readFileSync(file, "utf8")).toBe(TS_BEFORE.replace("populate(db: string): void {", "populate(db: string, strict = false): void {"));
    });
});

/**
 * The same first line, copied with its line break as well. The tolerant match let that break take
 * the indentation of the next line with it, and the tool answered that the edit was done: a
 * TypeScript body moved to column 0, and a Python file could be left broken.
 */
describe("a patch copied whole from the file is written as it was given", () => {
    const CLASS = "export class Cache {\n    populate(db: string): void {\n        this.rows = db;\n        this.count = 2;\n    }\n\n    clear(): void {\n        this.rows = \"\";\n    }\n}\n";
    const PYTHON = "class Account:\n    def balance(self, day):\n        if day:\n            return day\n        return None\n\n    def close(self):\n        return False\n";
    const cases: Array<[string, string, string, string, string, string]> = [
        ["a method's first line with its break", "a.ts", CLASS, "populate",
            "    populate(db: string): void {\n", "    populate(db: string, strict = false): void {\n"],
        ["a method's first two lines with their breaks", "a.ts", CLASS, "populate",
            "    populate(db: string): void {\n        this.rows = db;\n", "    populate(db: string): void {\n        this.rows = db.trim();\n"],
        ["another indentation for that line", "a.ts", CLASS, "populate",
            "    populate(db: string): void {", "  populate(db: string): void {"],
        ["part of its indentation", "a.ts", CLASS, "populate",
            "  populate(db: string): void {\n", "  populate(db: string, strict = false): void {\n"],
        ["a Python def with its break", "a.py", PYTHON, "balance",
            "    def balance(self, day):\n", "    def balance(self, day, strict=False):\n"],
        ["a Python def with a new first statement", "a.py", PYTHON, "balance",
            "    def balance(self, day):\n", "    def balance(self, day):\n        day = day or 1\n"],
        ["a Python def and its first block", "a.py", PYTHON, "balance",
            "    def balance(self, day):\n        if day:\n", "    def balance(self, day):\n        if day is not None:\n"],
    ];
    const routes: Array<[string, Apply]> = [...tools,
        ["batch_edit without a symbol", (file, _symbol, search, replace) =>
            batchSemanticEdit([{ path: file, symbol: "", mode: "patch", search_text: search, replace_text: replace }], parser, sandbox, root)]];

    describe.each(routes)("%s", (route, apply) => {
        it.each(cases)("%s (%s)", async (_name, base, source, symbol, search, replace) => {
            for (const eol of ["\n", "\r\n"]) {
                const inFile = (text: string) => text.replace(/\n/g, eol);
                const file = path.join(root, route.replace(/\W/g, "-") + base);
                fs.writeFileSync(file, inFile(source));
                const result = await apply(file, symbol, search, replace);
                expect(result.error).toBeUndefined();
                expect(fs.readFileSync(file, "utf8")).toBe(inFile(source.replace(search, () => replace)));
            }
        });
    });

    it("patches of one symbol that build on one another keep the indentation too", async () => {
        const file = path.join(root, "sequence.py");
        fs.writeFileSync(file, PYTHON);
        const result = await batchSemanticEdit([
            { path: file, symbol: "balance", mode: "patch", search_text: "    def balance(self, day):\n        if day:\n", replace_text: "    def balance(self, day):\n        day = day or 1\n        if day:\n" },
            { path: file, symbol: "balance", mode: "patch", search_text: "        if day:\n            return day\n", replace_text: "        if day > 1:\n            return day\n" },
        ], parser, sandbox, root);
        expect(result.error).toBeUndefined();
        expect(fs.readFileSync(file, "utf8")).toBe(PYTHON.replace("        if day:\n", "        day = day or 1\n        if day > 1:\n"));
    });
});

/**
 * A text that ends with the line break after its symbol was not found in the symbol as given, and
 * the tolerant match put the change in a line that looked like it, further up.
 */
describe("a patch of a named symbol applies where its text is", () => {
    const GO = "package tags\n\nfunc contains(all []string, one string) bool {\n\tif len(all) == 0 {\n\t\treturn false\n\t}\n\tfor _, name := range all {\n\t\tif name == one {\n\t\t\treturn true\n\t\t}\n\t}\n\treturn false\n}\n\nfunc last() int {\n\treturn 1\n}\n";
    const VIEWS = "class First {\n    render(props) {\n        return 1;\n    }\n\n    close() {\n        return 0;\n    }\n}\n\nclass Second {\n    render(props) {\n        return 2;\n    }\n}\n";
    const OBJECT = "module.exports = {\n    one(value) {\n        if (value) {\n            return 1;\n        }\n        return 2;\n    },\n    two() {\n        return 3;\n    },\n};\n";
    const cases: Array<[string, string, string, string, string, string]> = [
        ["the end of a function with its line break", "tags.go", GO, "contains", "return false\n}\n", "return name == \"\"\n}\n"],
        ["the end of a function with the blank line below", "tags.go", GO, "contains", "return false\n}\n\n", "return false\n}\n"],
        ["a whole method with its line break", "views.js", VIEWS, "First.close", "    close() {\n        return 0;\n    }\n", ""],
        ["the blank line above a method", "views.js", VIEWS, "First.close", "\n    close() {", "\n    // Nothing to close.\n    close() {"],
        ["the end of an object's member with its comma", "object.js", OBJECT, "one", "        return 2;\n    },\n", "        return 4;\n    },\n"],
    ];
    describe.each(tools)("%s", (tool, apply) => {
        const inTool = (name: string) => path.join(root, tool, "named-" + name);

        it.each(cases)("%s (%s)", async (_name, base, source, symbol, search, replace) => {
            for (const eol of ["\n", "\r\n"]) {
                const inFile = (text: string) => text.replace(/\n/g, eol);
                expect(source.split(search)).toHaveLength(2);
                fs.writeFileSync(inTool(base), inFile(source));
                const result = await apply(inTool(base), symbol, search, replace);
                expect(result.error).toBeUndefined();
                expect(fs.readFileSync(inTool(base), "utf8")).toBe(inFile(source.replace(search, () => replace)));
            }
        });

        it("text that goes on into other code is refused with the way out, and nothing is written", async () => {
            const file = inTool("views.js");
            fs.writeFileSync(file, VIEWS);
            // It also matches, with another indentation, inside close().
            const result = await apply(file, "First.close", "    }\n}\n", "    }\n    open() {}\n}\n");
            expect(result.success).toBe(false);
            expect(result.error).toContain('part of search_text lies outside "close". Leave the symbol out');
            expect(fs.readFileSync(file, "utf8")).toBe(VIEWS);
        });
    });

    it("the first line of a method, copied whole, tells two methods of the same name apart", async () => {
        const file = path.join(root, "views-twice.js");
        const source = VIEWS.replace("class Second {\n    render(props) {", "class Second {\n    render(props, context) {");
        fs.writeFileSync(file, source);
        const result = await batchSemanticEdit([{ path: file, symbol: "render", mode: "patch",
            search_text: "    render(props, context) {\n", replace_text: "    render(props, context, ref) {\n" }], parser, sandbox, root);
        expect(result.error).toBeUndefined();
        expect(fs.readFileSync(file, "utf8")).toBe(source.replace("props, context", "props, context, ref"));
    });
});

describe("a patch copied with another indentation takes the file's", () => {
    const SOURCE = "function outer() {\n    if (ready) {\n        first();\n        second();\n    }\n    return done;\n}\n";
    const PYTHON = "def outer():\n    if ready:\n        first()\n        second()\n    return done\n";
    // [what differs, file, source, search, replacement, result]
    const cases: Array<[string, string, string, string, string, string]> = [
        ["without any, ending in a line break", "a.js", SOURCE,
            "if (ready) {\n    first();\n", "if (ready) {\n    zero();\n    first();\n",
            SOURCE.replace("        first();", "        zero();\n        first();")],
        ["without any, starting with a line break", "a.js", SOURCE,
            "\nif (ready) {\n    first();", "\nif (ready) {\n    zero();\n    first();",
            SOURCE.replace("        first();", "        zero();\n        first();")],
        ["without any, a deeper first line", "a.js", SOURCE,
            "    second();\n}", "    second();\n    third();\n}",
            SOURCE.replace("        second();", "        second();\n        third();")],
        ["too much of it", "a.js", SOURCE,
            "      if (ready) {\n          first();\n          second();\n      }", "      if (ready && !stopped) {\n          first();\n      }",
            SOURCE.replace("if (ready) {", "if (ready && !stopped) {").replace("        second();\n", "")],
        ["from the middle of a line", "a.js", SOURCE,
            "(ready) {\n    first();\n    second();", "(ready) {\n    second();\n    first();",
            SOURCE.replace("        first();\n        second();", "        second();\n        first();")],
        ["deleting whole lines", "a.js", SOURCE,
            "if (ready) {\n    first();\n    second();\n}\n", "",
            SOURCE.replace("    if (ready) {\n        first();\n        second();\n    }\n", "")],
        ["Python, ending in a line break", "a.py", PYTHON,
            "if ready:\n    first()\n", "if ready:\n    zero()\n    first()\n",
            PYTHON.replace("        first()", "        zero()\n        first()")],
        ["Python, starting with a line break", "a.py", PYTHON,
            "\nif ready:\n    first()", "\nif ready:\n    zero()\n    first()",
            PYTHON.replace("        first()", "        zero()\n        first()")],
        ["Python, a line of its own level put in a block", "a.py", PYTHON,
            "first()\nsecond()", "if more:\n    first()\nsecond()",
            PYTHON.replace("        first()\n", "        if more:\n            first()\n")],
    ];
    it.each(cases)("%s (%s)", async (_name, base, source, search, replace, expected) => {
        for (const eol of ["\n", "\r\n"]) {
            const inFile = (text: string) => text.replace(/\n/g, eol);
            const file = path.join(root, "tolerant-" + base);
            fs.writeFileSync(file, inFile(source));
            const result = await batchSemanticEdit([{ path: file, symbol: "", mode: "patch", search_text: search, replace_text: replace }], parser, sandbox, root);
            expect(result.error).toBeUndefined();
            expect(fs.readFileSync(file, "utf8")).toBe(inFile(expected));
        }
    });
});
