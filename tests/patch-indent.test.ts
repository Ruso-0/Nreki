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
    const TABS = "def outer():\n\tif ready:\n\t\tfirst()\n\treturn done\n";
    const GO = "package a\n\nfunc outer() {\n\tif ready {\n\t\tfirst()\n\t}\n}\n";
    const LOOP = "def outer(items):\n    total = 0\n\n    for item in items:\n        if item:\n            first()\n    return items\n";
    const QUERY = "class Report:\n    limit = 1\n\n    def run(self):\n        sql = \"\"\"\nselect 1\n\"\"\"\n        return sql\n";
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
        ["spaces for tabs, back to a level it does not quote", "tabs.py", TABS,
            "        first()", "        first()\n    second()",
            TABS.replace("\t\tfirst()\n", "\t\tfirst()\n\tsecond()\n")],
        ["spaces for tabs, a block it does not quote", "tabs.py", TABS,
            "    if ready:\n        first()", "    if ready:\n        first()\n        if more:\n            second()",
            TABS.replace("\t\tfirst()\n", "\t\tfirst()\n\t\tif more:\n\t\t\tsecond()\n")],
        ["spaces for tabs, without the first level", "tabs.go", GO,
            "if ready {\n  first()", "if ready {\n  if more {\n    first()\n  }",
            GO.replace("\t\tfirst()\n", "\t\tif more {\n\t\t\tfirst()\n\t\t}\n")],
        ["tabs for spaces", "a.js", SOURCE,
            "\tif (ready) {\n\t\tfirst();", "\tif (ready) {\n\t\tif (more) {\n\t\t\tfirst();\n\t\t}",
            SOURCE.replace("        first();\n", "        if (more) {\n            first();\n        }\n")],
        ["two spaces for four, a level it does not quote", "a.py", LOOP,
            "      first()\n  return items", "      first()\n    second()\n  return items",
            LOOP.replace("            first()\n", "            first()\n        second()\n")],
        ["part of it", "a.py", PYTHON,
            "    second()", "    second()\n    third()",
            PYTHON.replace("        second()\n", "        second()\n        third()\n")],
        ["part of it, on a line that opens a block", "a.py", PYTHON,
            "    second()", "    if more:\n        second()",
            PYTHON.replace("        second()\n", "        if more:\n            second()\n")],
        ["part of it, with the new lines as the file has them", "a.py", PYTHON,
            "    second()", "    second()\n        third()",
            PYTHON.replace("        second()\n", "        second()\n        third()\n")],
        ["none, around a string that starts at column 0", "a.py", QUERY,
            "sql = \"\"\"\nselect 1\n\"\"\"\nreturn sql", "sql = \"\"\"\nselect 1\n\"\"\"\nlog(sql)\nreturn sql",
            QUERY.replace("        return sql", "        log(sql)\n        return sql")],
        ["none, from inside that string", "a.py", QUERY,
            "select 1\n\"\"\"\nreturn sql", "select 2\n\"\"\"\nreturn sql.strip()",
            QUERY.replace("select 1", "select 2").replace("return sql", "return sql.strip()")],
        ["none on the first line, before code at the margin", "a.js", SOURCE,
            "\nreturn done;\n}\n", "\nreturn done;\n} // outer\n",
            SOURCE.replace("done;\n}", "done;\n} // outer")],
        ["Python, none on the first line, before code at the margin", "a.py", PYTHON + "\n\ndef inner():\n    return 1\n",
            "\nreturn done\n\n\ndef inner():\n    return 1\n", "\nreturn done\n\n\nLIMIT = 1\n\n\ndef inner():\n    return 1\n",
            PYTHON + "\n\nLIMIT = 1\n\n\ndef inner():\n    return 1\n"],
        ["none on the line after a blank one", "a.py", LOOP,
            "\nfor item in items:\n        if item:\n            first()\n", "\nfor item in items:\n        if item:\n            first()\n    second()\n",
            LOOP.replace("            first()\n", "            first()\n    second()\n")],
        ["none on a def after a blank line, and a method more", "a.py", QUERY,
            "\ndef run(self):\n        sql = \"\"\"", "\ndef first(self):\n        return 1\n\n    def run(self):\n        sql = \"\"\"",
            QUERY.replace("    def run", "    def first(self):\n        return 1\n\n    def run")],
        ["none, under a new header with a comment", "a.py", "def outer():\n    first()\n    second()\n",
            "first()\nsecond()", "if more:  # both\n    first()\n    second()",
            "def outer():\n    if more:  # both\n        first()\n        second()\n"],
        ["a blank line of a string keeps its spaces", "a.py", "def outer():\n    text = \"\"\"one\n    \n    two\"\"\"\n    return text\n",
            "text = \"\"\"one\n\ntwo\"\"\"\nreturn text", "text = \"\"\"one\n\ntwo\"\"\"\nreturn text + text",
            "def outer():\n    text = \"\"\"one\n    \n    two\"\"\"\n    return text + text\n"],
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

    it("Python: a level that the file writes in two ways is not guessed", async () => {
        const file = path.join(root, "flat.py");
        fs.writeFileSync(file, PYTHON);
        const flat = (replace: string) => batchSemanticEdit([{ path: file, symbol: "", mode: "patch",
            search_text: "if ready:\nfirst()\nsecond()\nreturn done", replace_text: replace }], parser, sandbox, root);
        const guessed = await flat("if ready:\nfirst()\nsecond()\nreturn None");
        expect(guessed.success).toBe(false);
        expect(guessed.error).toContain("Copy its lines as the file has them");
        expect(fs.readFileSync(file, "utf8")).toBe(PYTHON);
        // Either the first line alone lost its indentation, and LIMIT is the file's, or all of them did, and it is outer's.
        fs.writeFileSync(file, PYTHON + "\n\ndef inner():\n    return 1\n");
        const between = await batchSemanticEdit([{ path: file, symbol: "", mode: "patch",
            search_text: "\nreturn done\n\n\ndef inner():\n", replace_text: "\nreturn done\n\n\nLIMIT = 1\n\n\ndef inner():\n" }], parser, sandbox, root);
        expect(between.error).toContain("Copy its lines as the file has them");
        fs.writeFileSync(file, PYTHON);
        // The lines it keeps need no guess.
        expect((await flat("if ready:\nsecond()\nreturn done")).error).toBeUndefined();
        expect(fs.readFileSync(file, "utf8")).toBe(PYTHON.replace("        first()\n", ""));
    });

    it("a text too long to be looked for that way is not found, and the answer does not repeat it", async () => {
        const file = path.join(root, "long.js");
        fs.writeFileSync(file, SOURCE);
        const line = "    const value = [1, 2, 3].map(x => x * 2).filter(Boolean); // $^{}()\n";
        const result = await batchSemanticEdit([{ path: file, symbol: "outer", mode: "patch", search_text: line.repeat(200_000), replace_text: "" }], parser, sandbox, root);
        expect(result.success).toBe(false);
        expect(result.error?.length).toBeLessThan(2_000);
        expect(result.error).toMatch(/not found/);
    }, 60_000);
});

// The spaces before the deleted line were left there, in front of the next line: Python code with a line at a level
// of its own was written, and the answer was that the edit was done.
describe("deleting whole lines leaves nothing of theirs", () => {
    const TS = "export class Cache {\n    rows = \"\";\n\n    populate(db: string): void {\n        this.rows = db;\n        this.count = 2;\n    }\n\n    clear(): void {\n        this.rows = \"\";\n    }\n}\n";
    const PYTHON = "class Account:\n    limit = 1\n\n    @property\n    def balance(self):\n        print(self)\n        return 1\n\n    def close(self):\n        return False\n";
    const METHOD = "    @property\n    def balance(self):\n        print(self)\n        return 1\n\n";
    // [what, file, source, symbol, search, what goes away]
    const cases: Array<[string, string, string, string, string, string]> = [
        ["a line copied without its indentation", "a.py", PYTHON, "balance", "print(self)\n", "        print(self)\n"],
        ["a line copied with part of it", "a.py", PYTHON, "balance", "    print(self)\n", "        print(self)\n"],
        ["a decorated method with the blank line after it", "a.py", PYTHON, "balance", "    def balance(self):\n        print(self)\n        return 1\n\n", METHOD],
        ["the same without its first indentation", "a.py", PYTHON, "balance", "def balance(self):\n        print(self)\n        return 1\n\n", METHOD],
        ["the same with its decorator", "a.py", PYTHON, "balance", "@property\n    def balance(self):\n        print(self)\n        return 1\n\n", METHOD],
        ["two lines of a method", "a.ts", TS, "populate", "this.rows = db;\n        this.count = 2;\n", "        this.rows = db;\n        this.count = 2;\n"],
        ["a method with the blank line after it", "a.ts", TS, "populate", "populate(db: string): void {\n        this.rows = db;\n        this.count = 2;\n    }\n\n", "    populate(db: string): void {\n        this.rows = db;\n        this.count = 2;\n    }\n\n"],
    ];
    const routes: Array<[string, Apply]> = [...tools,
        ["batch_edit without a symbol", (file, _symbol, search, replace) =>
            batchSemanticEdit([{ path: file, symbol: "", mode: "patch", search_text: search, replace_text: replace }], parser, sandbox, root)]];
    describe.each(routes)("%s", (route, apply) => {
        it.each(cases)("%s (%s)", async (_name, base, source, symbol, search, gone) => {
            for (const eol of ["\n", "\r\n"]) {
                const inFile = (text: string) => text.replace(/\n/g, eol);
                expect(source.split(gone)).toHaveLength(2);
                const file = path.join(root, "gone-" + route.replace(/\W/g, "-") + base);
                fs.writeFileSync(file, inFile(source));
                const result = await apply(file, symbol, search, "");
                expect(result.error).toBeUndefined();
                expect(fs.readFileSync(file, "utf8")).toBe(inFile(source.replace(gone, "")));
            }
        });
    });
});

describe("a patch whose text an earlier one took away is not made in another place", () => {
    it("two patches of one symbol over the same lines", async () => {
        const source = "function f(a) {\n    if (!a) {\n        return null;\n    }\n    go(a);\n    return null;\n}\n";
        const file = path.join(root, "twin.js");
        fs.writeFileSync(file, source);
        const patch = (search_text: string, replace_text: string) => ({ path: file, symbol: "f", mode: "patch" as const, search_text, replace_text });
        const result = await batchSemanticEdit([
            patch("    if (!a) {\n        return null;\n    }", "    if (!a) throw new Error();"),
            patch("        return null;", "        return undefined;"),
        ], parser, sandbox, root);
        expect(result.success).toBe(false);
        expect(result.error).toMatch(/not found/);
        expect(fs.readFileSync(file, "utf8")).toBe(source);
        // One that is still in what the first one wrote is made there.
        const built = await batchSemanticEdit([
            patch("    if (!a) {\n        return null;\n    }", "    if (!a) {\n        log();\n        return null;\n    }"),
            patch("        return null;", "        return undefined;"),
        ], parser, sandbox, root);
        expect(built.error).toBeUndefined();
        expect(fs.readFileSync(file, "utf8")).toBe(source.replace("        return null;", "        log();\n        return undefined;"));
    });

    it("a declaration that an insertion on the same line has moved", async () => {
        const source = "const a = () => 1; const b = () => 2;\n";
        const file = path.join(root, "one-line.js");
        fs.writeFileSync(file, source);
        const result = await batchSemanticEdit([
            { path: file, symbol: "b", mode: "insert_before", new_code: "const z = () => 1;" },
            { path: file, symbol: "a", mode: "patch", search_text: "=> 1", replace_text: "=> 5" },
        ], parser, sandbox, root);
        expect(result.success).toBe(false);
        expect(result.error).toMatch(/Send the edits in separate/);
        expect(fs.readFileSync(file, "utf8")).toBe(source);
    });
});
