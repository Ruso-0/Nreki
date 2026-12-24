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
        const guessed = await flat("if ready:\nfirst()\nsecond()\nthird()\nreturn done");
        expect(guessed.success).toBe(false);
        expect(guessed.error).toContain("Copy its lines as the file has them");
        expect(fs.readFileSync(file, "utf8")).toBe(PYTHON);
        // One that takes the place of another goes where that one was.
        expect((await flat("if ready:\nfirst()\nsecond()\nreturn None")).error).toBeUndefined();
        expect(fs.readFileSync(file, "utf8")).toBe(PYTHON.replace("return done", "return None"));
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

// Until 2026-12-24 the answer to these was that the edit was done, with lines in a block that is not theirs.
describe("a patch whose two texts do not say in one way only how it writes the file's levels", () => {
    const LOAD = "def load(path):\n    if path:\n        check(path)\n        log(path)\n    return open(path)\n";
    const ENV = "class A:\n    def env(self):\n        if not self._env:\n            self.reset()\n        assert self._env\n        return self._env\n";
    const TAIL = "class A:\n    def f(self):\n        return 1\n\n\ndef inner():\n    pass\n";
    const SUM = "class A:\n    def f(self):\n        a = 1\n        b = 2\n        return a + b\n";
    const SUM_JS = "class A {\n    f() {\n        const a = 1;\n        const b = 2;\n        return a + b;\n    }\n}\n";
    const TABS = "class A:\n\tdef f(self):\n\t\treturn 1\n\n\ndef top():\n\treturn 0\n";
    const ROWS = "def f(rows):\n\tfor r in rows:\n\t\tuse(r)\n\n\ndef g():\n\treturn 0\n";
    const TWO = "def f(a):\n  if a:\n    x()\n\n\ndef g():\n  return 0\n";
    const DEEP = "def f(a):\n\tif a:\n\t\tif b:\n\t\t\tif c:\n\t\t\t\tx()\n\n\ndef g():\n\treturn 0\n";
    const IF = "class A:\n    def f(self, x):\n        if x:\n            x = g(x)\n        return x\n";
    const IF_LOGS = IF.replace("x = g(x)\n", "x = g(x)\n            log(x)\n");
    const IF_JS = "class A {\n    f(x) {\n        if (x) {\n            x = g(x);\n        }\n        return x;\n    }\n}\n";
    const IF_JS_LOGS = IF_JS.replace("x = g(x);\n", "x = g(x);\n            log(x);\n");
    // A lone mark of a text of several lines, in one of one line above.
    const DOC = "def is_doc(line):\n    return line.startswith('\"\"\"')\n\n\n" + SUM;
    const FENCE = "const FENCE = \"```\";\n\n" + SUM_JS;
    const HEADER = "class A:\n    def f(self,\n              limit=1):\n        return limit\n";
    const COLOR = "def f():\n    css = \"p { color: #222; }\"\n    return css\n";
    const GO = "package a\n\nfunc f() {\n\tq := 1\n\trun(q)\n}\n";
    const RUST = "impl<'a> A<'a> {\n    fn f(&'a self) {\n        let a = 1;\n        run(a);\n    }\n}\n";
    const CPP = "struct A {\n    void f() {\n        auto a = 1;\n        run(a);\n    }\n};\n";
    const KOTLIN = "class A {\n    val path = \"\"\"C:\\\"\"\"\n\n    fun f() {\n        val a = 1\n        run(a)\n    }\n}\n";
    const SWITCH = "class A {\n    f(x) {\n        switch (x) {\n            case 1:\n                return 1;\n            default:\n                return 0;\n        }\n    }\n}\n";
    const LIST = "export function List() {\n  return (\n    <div>\n      <Field>\n      </Field>\n\n      {/* The rows. */}\n    </div>\n  );\n}\n";
    // [what, file, source, symbol, search, replacement, result]
    const cases: Array<[string, string, string, string, string, string, string]> = [
        ["all dedented, and the first line goes out of its block", "a.py", LOAD, "load",
            "    log(path)\nreturn open(path)\n", "log(path)\nreturn open(path)\n", LOAD.replace("        log(path)", "    log(path)")],
        ["search_text lost part of it and replace_text all", "a.py", ENV, "env",
            "    assert self._env\n    return self._env\n", "assert self._env is not None\nreturn self._env\n",
            ENV.replace("assert self._env\n", "assert self._env is not None\n")],
        ["part of the first line's, before code at the margin", "a.py", TAIL, "",
            "    return 1\n\n\ndef inner():", "    x = 1\n    y = 2\n    return x\n\n\ndef inner():",
            TAIL.replace("return 1", "x = 1\n        y = 2\n        return x")],
        ["part of the first line's, and at the end of the next line's", "a.py", SUM, "f",
            "    b = 2\n    ", "    b = 2\n    c = 3\n    ", SUM.replace("b = 2\n", "b = 2\n        c = 3\n")],
        ["the same in JavaScript", "a.js", SUM_JS, "f",
            "    const b = 2;\n    ", "    const b = 2;\n    const c = 3;\n    ", SUM_JS.replace("b = 2;\n", "b = 2;\n        const c = 3;\n")],
        ["eight spaces for a tab", "tabs.py", TABS, "f",
            "                return 1", "                return 1\n\n        def g(self):\n                return 2",
            TABS.replace("\t\treturn 1", "\t\treturn 1\n\n\tdef g(self):\n\t\treturn 2")],
        ["eight spaces for a tab, back to a level it does not quote", "tabs.py", ROWS, "f",
            "                use(r)", "                use(r)\n        done()", ROWS.replace("\t\tuse(r)", "\t\tuse(r)\n\tdone()")],
        ["a tab for two spaces", "two.py", TWO, "f", "\t\tx()", "\t\tx()\n\ty()", TWO.replace("    x()", "    x()\n  y()")],
        ["two spaces for a tab, two levels back", "tabs.py", DEEP, "f",
            "        x()", "        x()\n    y()", DEEP.replace("\t\t\t\tx()", "\t\t\t\tx()\n\t\ty()")],
        ["none in search_text, the file's in replace_text", "a.py", IF, "f",
            "x = g(x)\nreturn x", "            x = g(x)\n            log(x)\n        return x", IF_LOGS],
        ["part of it in search_text, the file's in replace_text", "a.py", IF, "f",
            "    x = g(x)\nreturn x", "            x = g(x)\n            log(x)\n        return x", IF_LOGS],
        ["a whole block dedented in search_text, the file's in replace_text", "a.py", IF, "f",
            "if x:\n    x = g(x)\nreturn x", "        if x:\n            x = g(x)\n            log(x)\n        return x", IF_LOGS],
        ["part of it after a line break, the file's in replace_text", "a.py", IF, "f",
            "\n    return x\n", "\n        log(x)\n        return x\n", IF.replace("        return x", "        log(x)\n        return x")],
        ["part of it, the file's in replace_text", "a.py", IF, "f",
            "    return x", "        log(x)\n        return x", IF.replace("        return x", "        log(x)\n        return x")],
        ["none in search_text, the file's in replace_text, in JavaScript", "a.js", IF_JS, "f",
            "x = g(x);\n}\nreturn x;", "            x = g(x);\n            log(x);\n        }\n        return x;", IF_JS_LOGS],
        ["a whole block dedented in search_text, the file's in replace_text, in JavaScript", "a.js", IF_JS, "f",
            "if (x) {\n    x = g(x);\n}", "        if (x) {\n            x = g(x);\n            log(x);\n        }", IF_JS_LOGS],
        ["a lone mark of a text above, part of the first line's", "a.py", DOC, "f",
            "    b = 2", "    b = 2\n        c = 3", DOC.replace("b = 2\n", "b = 2\n        c = 3\n")],
        ["a lone mark of a text above, the file's but for the first line", "a.py", DOC, "f",
            "b = 2\nreturn a + b", "b = 2\n        c = 3\n        return a + b", DOC.replace("b = 2\n", "b = 2\n        c = 3\n")],
        ["a lone mark of a template above", "a.js", FENCE, "f",
            "const b = 2;\nreturn a + b;", "const b = 2;\n        const c = 3;\n        return a + b;",
            FENCE.replace("b = 2;\n", "b = 2;\n        const c = 3;\n")],
        ["none, a line before the one it quotes", "a.py", IF, "f",
            "return x", "log(x)\nreturn x", IF.replace("        return x", "        log(x)\n        return x")],
        ["none, a function at the margin after the line it quotes", "a.py", IF, "",
            "return x", "return x\n\n\ndef top():\n    return 1", IF + "\n\ndef top():\n    return 1\n"],
        ["none, under the end of a header of several lines", "a.py", HEADER, "f",
            "      limit=1):\nreturn limit", "      limit=1):\nlog(limit)\nreturn limit", HEADER.replace("        return limit", "        log(limit)\n        return limit")],
        ["none, under a text that looks like a header", "a.py", COLOR, "f",
            "css = \"p { color: #222; }\"\nreturn css", "css = \"p { color: #222; }\"\nlog(css)\nreturn css", COLOR.replace("    return css", "    log(css)\n    return css")],
        ["none, a line before the one it quotes, in JavaScript", "a.js", SUM_JS, "f",
            "return a + b;", "log(a);\nreturn a + b;", SUM_JS.replace("        return", "        log(a);\n        return")],
        ["none, a new block around the line it quotes, in JavaScript", "a.js", SUM_JS, "f",
            "return a + b;", "if (a) {\n    return a + b;\n}", SUM_JS.replace("        return a + b;", "        if (a) {\n            return a + b;\n        }")],
        ["none, a new block around the line it quotes, in Go", "a.go", GO, "f",
            "run(q)", "if q > 0 {\n\trun(q)\n}", GO.replace("\trun(q)", "\tif q > 0 {\n\t\trun(q)\n\t}")],
        ["none, in CSS", "a.css", ".a {\n  color: red;\n}\n", "", "color: red;", "color: red;\nmargin: 0;", ".a {\n  color: red;\n  margin: 0;\n}\n"],
        ["none, in JSON", "a.json", "{\n  \"a\": {\n    \"b\": 1\n  }\n}\n", "", "\"b\": 1", "\"b\": 1,\n\"c\": 2", "{\n  \"a\": {\n    \"b\": 1,\n    \"c\": 2\n  }\n}\n"],
        ["none, in HTML", "a.html", "<div>\n  <p>one</p>\n</div>\n", "", "<p>one</p>", "<p>one</p>\n<p>two</p>", "<div>\n  <p>one</p>\n  <p>two</p>\n</div>\n"],
        ["none on the first line, a case under another", "a.js", SWITCH, "f",
            "case 1:\n                return 1;", "case 1:\n            case 2:\n                return 1;", SWITCH.replace("            case 1:\n", "            case 1:\n            case 2:\n")],
        ["none, around a template, which stays as given", "a.js", SUM_JS, "f",
            "const a = 1;", "const a = `\nselect 1\n  from t\n`;\nlog(a);", SUM_JS.replace("a = 1;", "a = `\nselect 1\n  from t\n`;\n        log(a);")],
        ["part of the first line's, around a template, which stays as given", "a.js", SUM_JS, "f",
            "    const a = 1;", "    const a = `\nselect 1\n  \n  from t\n`;\n    log(a);", SUM_JS.replace("a = 1;", "a = `\nselect 1\n  \n  from t\n`;\n        log(a);")],
        ["none, around a Rust text, which stays as given", "a.rs", RUST, "f",
            "let a = 1;", "let a = \"\nselect *\n  from t\n\";\nlog(a);", RUST.replace("a = 1;", "a = \"\nselect *\n  from t\n\";\n        log(a);")],
        ["none, around a raw Rust text, which stays as given", "a.rs", RUST, "f",
            "let a = 1;", "let a = r#\"\n{\n  \"a\": 1\n}\n\"#;\nlog(a);", RUST.replace("a = 1;", "a = r#\"\n{\n  \"a\": 1\n}\n\"#;\n        log(a);")],
        ["none, around a raw C++ text, which stays as given", "a.cpp", CPP, "f",
            "auto a = 1;", "auto a = R\"sql(\nselect \"b\"\n  from t\n)sql\";\nlog(a);", CPP.replace("a = 1;", "a = R\"sql(\nselect \"b\"\n  from t\n)sql\";\n        log(a);")],
        ["none, around a Go text, which stays as given", "a.go", GO, "f",
            "q := 1", "q := `\nselect 1\n  from t\n`\nlog(q)", GO.replace("q := 1", "q := `\nselect 1\n  from t\n`\n\tlog(q)")],
        ["none, under a Go text that ends in a backslash", "a.go", "package a\n\nconst sep = `\n\\`\n" + GO.slice(9), "f",
            "run(q)", "if q > 0 {\n\trun(q)\n}", "package a\n\nconst sep = `\n\\`\n" + GO.slice(9).replace("\trun(q)", "\tif q > 0 {\n\t\trun(q)\n\t}")],
        ["none, under a Kotlin text that ends in a backslash", "a.kt", KOTLIN, "f",
            "run(a)", "log(a)\nrun(a)", KOTLIN.replace("        run(a)", "        log(a)\n        run(a)")],
        ["none, around a <pre>, which stays as given", "a.html", "<div>\n    <section>\n        <p>one</p>\n    </section>\n</div>\n", "",
            "<p>one</p>", "<pre>\nline 1\n  line 2\n</pre>\n<p>two</p>", "<div>\n    <section>\n        <pre>\nline 1\n  line 2\n</pre>\n        <p>two</p>\n    </section>\n</div>\n"],
        ["none on the first line, under a comment of JSX", "a.jsx", LIST, "List",
            "\n{/* The rows. */}\n", "\n{/* The rows. */}\n      <Rows />\n", LIST.replace("The rows. */}\n", "The rows. */}\n      <Rows />\n")],
        ["tabs for spaces, none on the first line", "a.js", SUM_JS, "A",
            "return a + b;\n    }\n}", "return a + b;\n    }\n\n\tg() {\n\t\treturn 0;\n\t}\n}", SUM_JS.replace("b;\n    }\n", "b;\n    }\n\n    g() {\n        return 0;\n    }\n")],
        ["tabs of four for spaces, and two spaces left over", "a.jsx", LIST, "List",
            "\n\t  <Field>\n", "\n\t  <Field>\n\t\t<Input />\n", LIST.replace("<Field>\n", "<Field>\n        <Input />\n")],
    ];
    const routes: Array<[string, Apply]> = [...tools,
        ["batch_edit without a symbol", (file, _symbol, search, replace) =>
            batchSemanticEdit([{ path: file, symbol: "", mode: "patch", search_text: search, replace_text: replace }], parser, sandbox, root)]];
    describe.each(routes)("%s", (route, apply) => {
        it.each(cases.filter(([, , , symbol]) => symbol !== "" || route.endsWith("symbol")))("%s (%s)", async (_name, base, source, symbol, search, replace, expected) => {
            expect(expected).not.toBe(source);
            for (const eol of ["\n", "\r\n"]) {
                const inFile = (text: string) => text.replace(/\n/g, eol);
                const file = path.join(root, "levels-" + route.replace(/\W/g, "-") + base);
                fs.writeFileSync(file, inFile(source));
                const result = await apply(file, symbol, search, replace);
                expect(result.error).toBeUndefined();
                expect(fs.readFileSync(file, "utf8")).toBe(inFile(expected));
            }
        });

        // [what, source, symbol, search, replacement]
        const doubts: Array<[string, string, string, string, string]> = [
            ["a line in the place of two of different levels", LOAD, "load", "    log(path)\nreturn open(path)", "return open(path, 'rb')"],
            ["one new line where search_text lost part of its indentation and replace_text all", "class A:\n    def f(self):\n        foo()\n", "f",
                "    foo()", "foo(1)\nbar()"],
        ];
        it.each(doubts)("Python: %s is a doubt, and nothing is written", async (_name, source, symbol, search, replace) => {
            const file = path.join(root, "doubt-" + route.replace(/\W/g, "-") + "a.py");
            fs.writeFileSync(file, source);
            const result = await apply(file, symbol, search, replace);
            expect(result.success).toBe(false);
            expect(result.error).toContain("Copy its lines as the file has them");
            expect(fs.readFileSync(file, "utf8")).toBe(source);
        });

        // Each left the file broken as it reads, and was made to fit with lines that both texts write alike in another block.
        const mistakes: Array<[string, string, string, string, string]> = [
            ["a block left without its only line",
                "class A:\n    def e(self):\n        return 0\n\n    # Whether it takes x.\n    def f(self, x):\n        y = g(x)\n        if y:\n            return False\n        return True\n\n    def h(self):\n        return 1\n", "A",
                "# Whether it takes x.\ndef f(self, x):\n    y = g(x)\n    if y:\n        return False", "# Whether it takes x.\ndef f(self, x):\n    y = g(x)\n    if y:"],
            ["a block left without its header", "def f(x):\n    if x:\n        x = g(x)\n\n    return x\n", "f",
                "\nif x:\n    x = g(x)\n\nreturn x", "\n    x = g(x)\n\nreturn x"],
        ];
        it.each(mistakes)("Python: %s is a syntax error, and nothing is written", async (_name, source, symbol, search, replace) => {
            const file = path.join(root, "mistake-" + route.replace(/\W/g, "-") + "a.py");
            fs.writeFileSync(file, source);
            const result = await apply(file, symbol, search, replace);
            expect(result.success).toBe(false);
            expect(result.error).toMatch(/syntax|indent/i);
            expect(fs.readFileSync(file, "utf8")).toBe(source);
        });

        it.each([["a.js", SUM_JS, "const a = 1;\nconst b = 2;"], ["a.py", SUM, "      a = 1\n      b = 2"], ["b.py", LOAD, "    log(path)\nreturn open(path)"]])(
            "two texts that are the same change nothing (%s)", async (base, source, text) => {
                const file = path.join(root, "same-" + route.replace(/\W/g, "-") + base);
                fs.writeFileSync(file, source);
                await apply(file, source === LOAD ? "load" : "f", text, text);
                expect(fs.readFileSync(file, "utf8")).toBe(source);
            });

        it("a line with part of an indentation is not taken for the end of a deeper one", async () => {
            const source = "def f(x):\n    if x:\n        if g(x):\n            return x\n    return x\n";
            const file = path.join(root, "deeper-" + route.replace(/\W/g, "-") + "a.py");
            fs.writeFileSync(file, source);
            const result = await apply(file, "f", "      return x", "      return x + 1");
            expect(result.success).toBe(false);
            expect(result.error).toMatch(/ambiguous/);
            expect(fs.readFileSync(file, "utf8")).toBe(source);
        });
    });

    it("a text that fits in no way is written as given: another patch brings its block", async () => {
        const source = "def f(a):\n    x = 1\n    y = 2\n    z = 3\n    return a\n";
        const file = path.join(root, "block-by-another.py");
        fs.writeFileSync(file, source);
        const patch = (search_text: string, replace_text: string) => ({ path: file, symbol: "", mode: "patch" as const, search_text, replace_text });
        const result = await batchSemanticEdit([
            patch("    x = 1\n", "    if a:\n        x = 1\n"),
            patch("y = 2\n    z = 3", "    y = 2\n        z = 3"),
        ], parser, sandbox, root);
        expect(result.error).toBeUndefined();
        expect(fs.readFileSync(file, "utf8")).toBe("def f(a):\n    if a:\n        x = 1\n        y = 2\n        z = 3\n    return a\n");
    });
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
