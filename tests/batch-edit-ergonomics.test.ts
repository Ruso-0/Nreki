/**
 * batch_edit rejections that cost a turn although the edit was clear (34 sessions measured on
 * 2026-12-06: 15 of 28 real rejections came from naming and structure rules, none from a type
 * or syntax error). The text decides: a patch's unique search_text says which declaration it
 * edits, so `symbol` may be left out, and `<top-level>` text inside a declaration edits that
 * declaration (with its signature checks) instead of being refused. A file-scope patch and a
 * named insert or replace far apart in one file go in one call. Payload caps follow the mode.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ASTParser } from "../src/parser.js";
import { AstSandbox } from "../src/ast-sandbox.js";
import { NrekiEngine } from "../src/engine.js";
import { handleBatchEdit, handleEdit } from "../src/handlers/code/edit.js";
import { batchSemanticEdit, type BatchEditOp } from "../src/semantic-edit.js";
import type { RouterDependencies } from "../src/router.js";

const CACHE = [
    "import { join } from \"node:path\";",
    "",
    "export class Cache {",
    "    load(dir: string): string {",
    "        return join(dir, \"rows\");",
    "    }",
    "",
    "    save(dir: string): string {",
    "        return join(dir, \"saved\");",
    "    }",
    "}",
    "",
    "export function first(): number {",
    "    return 1;",
    "}",
    "",
    "export function second(): number {",
    "    return 2;",
    "}",
    "",
].join("\n");

let root: string;
let parser: ASTParser;
let sandbox: AstSandbox;
let counter = 0;

beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-batch-ergonomics-"));
    parser = new ASTParser();
    sandbox = new AstSandbox();
    await parser.initialize();
    await sandbox.initialize();
});

afterAll(() => {
    fs.rmSync(root, { recursive: true, force: true });
});

const write = (text: string, ext = ".ts"): string => {
    const file = path.join(root, `case-${++counter}${ext}`);
    fs.writeFileSync(file, text);
    return file;
};
const run = (ops: BatchEditOp[]) => batchSemanticEdit(ops, parser, sandbox, root);
const lines = (n: number, indent: string, prefix: string) =>
    Array.from({ length: n }, (_, i) => `${indent}const ${prefix}${i} = ${i};`).join("\n");

describe("batch_edit: the patch text decides the target", () => {
    it("edits the innermost declaration holding a unique search_text when no symbol is given", async () => {
        const file = write(CACHE);
        const ops: BatchEditOp[] = [{ path: file, symbol: "", mode: "patch", search_text: "join(dir, \"saved\")", replace_text: "join(dir, \"stored\")" }];
        const result = await run(ops);
        expect(result.error).toBeUndefined();
        expect(fs.readFileSync(file, "utf8")).toBe(CACHE.replace("join(dir, \"saved\")", "join(dir, \"stored\")"));
        expect(ops[0].symbol).toBe("Cache.save");
    });

    it("patches the file scope when the text lies outside every declaration", async () => {
        const file = write(CACHE);
        const ops: BatchEditOp[] = [{ path: file, symbol: "", mode: "patch", search_text: "import { join } from \"node:path\";", replace_text: "import { join, sep } from \"node:path\";" }];
        const result = await run(ops);
        expect(result.error).toBeUndefined();
        expect(fs.readFileSync(file, "utf8")).toContain("import { join, sep } from \"node:path\";");
        expect(ops[0].symbol).toBe("<top-level>");
    });

    it("attributes an indented method header to its method and keeps its indentation", async () => {
        const file = write(CACHE);
        const header = "    save(dir: string): string {";
        const replacement = "    persist(dir: string): string {";
        const ops: BatchEditOp[] = [{ path: file, symbol: "", mode: "patch", search_text: header, replace_text: replacement }];
        const result = await run(ops);
        expect(result.error).toBeUndefined();
        expect(ops[0].symbol).toBe("Cache.save");
        expect(fs.readFileSync(file, "utf8")).toBe(CACHE.replace(header, replacement));
    });

    it("edits the class that holds a patch crossing two of its methods, and counts it as a signature change", async () => {
        const file = write(CACHE);
        const anchor = 'return join(dir, "rows");\n    }\n\n    save(dir: string)';
        const replacement = 'return join(dir, "rows");\n    }\n\n    persist(dir: string)';
        const ops: BatchEditOp[] = [{ path: file, symbol: "", mode: "patch", search_text: anchor, replace_text: replacement }];
        const result = await run(ops);
        expect(result.error).toBeUndefined();
        expect(ops[0].symbol).toBe("Cache");
        expect(ops[0].encloses).toBe(true);
        expect(fs.readFileSync(file, "utf8")).toBe(CACHE.replace(anchor, replacement));
    });

    it("turns a <top-level> patch inside a declaration into a patch of that declaration", async () => {
        const file = write(CACHE);
        const ops: BatchEditOp[] = [{ path: file, symbol: "<top-level>", mode: "patch", search_text: "return 2;", replace_text: "return 3;" }];
        const result = await run(ops);
        expect(result.error).toBeUndefined();
        expect(fs.readFileSync(file, "utf8")).toContain("    return 3;");
        expect(ops[0].symbol).toBe("second");
    });

    it("patches the file scope when a symbol-less text crosses two top-level declarations", async () => {
        const file = write(CACHE);
        const search = "    return 1;\n}\n\nexport function second";
        const replace = "    return 1;\n}\n\nexport function later";
        const ops: BatchEditOp[] = [{ path: file, symbol: "", mode: "patch", search_text: search, replace_text: replace }];
        const result = await run(ops);
        // A file-scope patch counts as a signature change: edit.ts checks the importers, as for a renamed export.
        expect(result.error).toBeUndefined();
        expect(ops[0].symbol).toBe("<top-level>");
        expect(fs.readFileSync(file, "utf8")).toBe(CACHE.replace(search, replace));
    });

    it("refuses a symbol-less patch whose text is not unique in the file", async () => {
        const file = write(CACHE);
        const result = await run([{ path: file, symbol: "", mode: "patch", search_text: "return join(dir,", replace_text: "return join(dir ," }]);
        expect(result.success).toBe(false);
        expect(result.error).toMatch(/ambiguous/i);
    });

    it("picks among same-named methods the one whose body holds the search_text", async () => {
        const text = [
            "export class Alpha {",
            "    run(): number {",
            "        return 1;",
            "    }",
            "}",
            "",
            "export class Beta {",
            "    run(): number {",
            "        return 2;",
            "    }",
            "}",
            "",
        ].join("\n");
        const file = write(text);
        const result = await run([{ path: file, symbol: "run", mode: "patch", search_text: "return 2;", replace_text: "return 20;" }]);
        expect(result.error).toBeUndefined();
        expect(fs.readFileSync(file, "utf8")).toBe(text.replace("return 2;", "return 20;"));
    });
});

describe("batch_edit: a file-scope patch with a named insert or replace", () => {
    it("terminates when a declaration's preceding blank lines start at the first LF", () => {
        const source = "\n// first declaration\nexport function first() { return 1; }\n\n// footer\n";
        const file = write(source);
        // The regression blocked the event loop. A child timeout stays effective even then.
        const program = `
            import path from "node:path";
            import { ASTParser } from "./src/parser.ts";
            import { AstSandbox } from "./src/ast-sandbox.ts";
            import { batchSemanticEdit } from "./src/semantic-edit.ts";
            const file = process.argv[1];
            const parser = new ASTParser();
            const sandbox = new AstSandbox();
            await parser.initialize();
            await sandbox.initialize();
            const result = await batchSemanticEdit([
                { path: file, symbol: "first", mode: "replace", new_code: "export function first() { return 2; }" },
                { path: file, symbol: "", mode: "patch", search_text: "// footer", replace_text: "// end" },
            ], parser, sandbox, path.dirname(file));
            if (!result.success) throw new Error(result.error);
        `;
        execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", program, file], {
            cwd: new URL("../", import.meta.url), timeout: 20_000, windowsHide: true, stdio: "pipe",
        });
        expect(fs.readFileSync(file, "utf8")).toBe(source.replace("return 1", "return 2").replace("// footer", "// end"));
    }, 25_000);

    it("applies both in one call when they are far apart", async () => {
        const file = write(CACHE);
        const result = await run([
            { path: file, symbol: "<top-level>", mode: "patch", search_text: "import { join } from \"node:path\";", replace_text: "import { join, sep } from \"node:path\";" },
            { path: file, symbol: "second", mode: "insert_after", new_code: "export function third(): string {\n    return sep;\n}" },
        ]);
        expect(result.error).toBeUndefined();
        const after = fs.readFileSync(file, "utf8");
        expect(after).toContain("import { join, sep } from \"node:path\";");
        expect(after).toContain("export function third(): string {\n    return sep;\n}");
    });

    it("refuses them when the named edit reaches the lines the file-scope patch changes", async () => {
        const text = "import { join } from \"node:path\";\n// helpers below\nexport function first(): string {\n    return join(\"a\", \"b\");\n}\n";
        const file = write(text);
        const result = await run([
            { path: file, symbol: "<top-level>", mode: "patch", search_text: "// helpers below", replace_text: "// helper below" },
            { path: file, symbol: "first", mode: "replace", new_code: "" },
        ]);
        expect(result.success).toBe(false);
        expect(result.error).toMatch(/first/);
        expect(fs.readFileSync(file, "utf8")).toBe(text);
    });
});

describe("batch_edit: payload caps follow the mode", () => {
    it("replaces a 90-line function with a 95-line one", async () => {
        const file = write(`export function big(): number {\n${lines(88, "    ", "a")}\n    return a0;\n}\n`);
        const result = await run([{ path: file, symbol: "big", mode: "replace", new_code: `export function big(): number {\n${lines(93, "    ", "b")}\n    return b0;\n}` }]);
        expect(result.error).toBeUndefined();
        expect(fs.readFileSync(file, "utf8")).toContain("const b92 = 92;");
    });

    it("inserts a 150-line function", async () => {
        const file = write(CACHE);
        const result = await run([{ path: file, symbol: "second", mode: "insert_after", new_code: `export function moved(): number {\n${lines(148, "    ", "m")}\n    return m0;\n}` }]);
        expect(result.error).toBeUndefined();
        expect(fs.readFileSync(file, "utf8")).toContain("const m147 = 147;");
    });

    it("still refuses a 90-line patch replacement", async () => {
        const file = write(CACHE);
        const result = await run([{ path: file, symbol: "first", mode: "patch", search_text: "return 1;", replace_text: `${lines(89, "", "p")}\nreturn 1;` }]);
        expect(result.success).toBe(false);
        expect(result.error).toMatch(/limit: 80L/);
    });
});

describe("batch_edit handler", () => {
    it("accepts a patch without symbol and still asks for one in the other modes", async () => {
        const project = fs.mkdtempSync(path.join(root, "handler-"));
        const file = path.join(project, "cache.ts");
        fs.writeFileSync(file, CACHE);
        const engine = new NrekiEngine({ dbPath: path.join(project, ".nreki.db"), watchPaths: [project] });
        try {
            const deps = { engine, sandbox } as RouterDependencies;
            const missing = await handleBatchEdit({ action: "batch_edit", edits: [{ path: "cache.ts", new_code: "export function first(): number {\n    return 10;\n}" }] }, deps);
            expect(missing.isError).toBe(true);
            expect(missing.content[0].text).toContain("symbol");
            const patched = await handleBatchEdit({ action: "batch_edit", edits: [{ path: "cache.ts", mode: "patch", search_text: "return 1;", replace_text: "return 10;" }] }, deps);
            expect(patched.isError).not.toBe(true);
            expect(fs.readFileSync(file, "utf8")).toContain("    return 10;");
            // The single edit action finds its target the same way.
            const single = await handleEdit({ action: "edit", path: "cache.ts", mode: "patch", search_text: "return 2;", replace_text: "return 20;" }, deps);
            expect(single.isError).not.toBe(true);
            expect(fs.readFileSync(file, "utf8")).toContain("    return 20;");
        } finally {
            engine.shutdown();
        }
    });
});
