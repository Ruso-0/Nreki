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
