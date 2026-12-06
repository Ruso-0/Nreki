import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import { AstSandbox } from "../src/ast-sandbox.js";
import { detectFileSignatureRegressions } from "../src/kernel/ttrd.js";
import { ASTParser } from "../src/parser.js";
import { batchSemanticEdit, semanticEdit } from "../src/semantic-edit.js";

const parser = new ASTParser();
const sandbox = new AstSandbox();
let dir: string;
beforeAll(async () => { await Promise.all([parser.initialize(), sandbox.initialize()]); });
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-symbol-ranges-")); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });
afterAll(() => { parser.shutdown(); sandbox.shutdown(); });

it("owns the complete abstract class and resolves its qualified concrete method", async () => {
    const declaration = 'export abstract class BaseWorker { abstract run(): Promise<void>; status(): string { return "idle"; } }';
    const other = 'class Other { status(): string { return "idle"; } }';
    const source = [declaration, other, ""].join("\n");
    for (const ext of [".ts", ".tsx", ".mts", ".cts"]) {
        const { chunks } = await parser.parse("base" + ext, source);
        expect(chunks.filter(c => c.symbolName === "BaseWorker").map(c => c.rawCode)).toEqual([declaration]);
    }
    const file = path.join(dir, "base.ts");
    fs.writeFileSync(file, source);
    const changed = await semanticEdit(file, "BaseWorker.status", undefined, parser, sandbox, dir, "patch", true,
        '"idle"', '"ready"');
    expect(changed.newContent, changed.error).toBe(source.replace('"idle"', '"ready"'));
    const replaced = await batchSemanticEdit([{ path: "base.ts", symbol: "BaseWorker",
        new_code: declaration.replace("Promise<void>", "void") }], parser, sandbox, dir, true);
    expect(replaced.vfs?.get(file), replaced.error).toBe(source.replace("Promise<void>", "void"));
});

it.each([".py", ".pyi"])("edits complete decorated overloads and respects their source order in %s", async ext => {
    const name = "svc" + ext;
    const file = path.join(dir, name);
    const first = "@typing.overload\ndef parse_num(x: int) -> int: ...";
    const second = "@typing.overload\ndef parse_num(x: str) -> str: ...";
    const added = "@typing.overload\ndef parse_num(x: bytes) -> bytes: ...";
    const implementation = ext === ".py" ? "def parse_num(x):\n    return x\n" : "";
    const source = "import typing\n" + first + "\n# another variant\n" + second + "\n" + implementation;
    fs.writeFileSync(file, source);
    const { chunks } = await parser.parse(file, source);
    expect(chunks.filter(c => c.symbolName === "parse_num").slice(0, 2).map(c => [c.startLine, c.rawCode]))
        .toEqual([[2, first], [5, second]]);
    const inserted = await batchSemanticEdit([{ path: name, symbol: "parse_num", mode: "insert_before", new_code: added }],
        parser, sandbox, dir, true);
    expect(inserted.vfs?.get(file), inserted.error).toBe(source.replace(first, added + "\n\n" + first));
    const removed = await semanticEdit(file, "parse_num", "", parser, sandbox, dir, "replace", true, "x: str");
    expect(removed.newContent, removed.error).toBe(source.replace(second + "\n", ""));
    const defOnly = second.split("\n")[1];
    const singlePatch = await semanticEdit(file, "parse_num", undefined, parser, sandbox, dir, "patch", true, defOnly, "");
    const batchPatch = await batchSemanticEdit([{ path: name, symbol: "parse_num", mode: "patch",
        search_text: defOnly, replace_text: "" }], parser, sandbox, dir, true);
    expect(singlePatch.newContent, singlePatch.error).toBe(source.replace(second, ""));
    expect(batchPatch.vfs?.get(file), batchPatch.error).toBe(source.replace(second, ""));
    const ambiguous = await batchSemanticEdit([{ path: name, symbol: "parse_num", new_code: "", search_text: "->" }],
        parser, sandbox, dir, true);
    expect(ambiguous.error).toContain("unique");
    const removedContent = source.replace(second + "\n", "");
    expect(detectFileSignatureRegressions(source, removedContent, ext)).toEqual([]);
    expect(detectFileSignatureRegressions(source, removedContent.replace(") -> int:", "):"), ext)[0]?.reason)
        .toMatch(/return type/);
    expect(fs.readFileSync(file, "utf8")).toBe(source);
});

it("keeps overloads from different scopes ambiguous and inserts at a qualified method's indent", async () => {
    const name = "methods.py";
    const file = path.join(dir, name);
    const methods = "    @overload\n    def parse(self, x: int) -> int: ...\n" +
        "    @overload\n    def parse(self, x: str) -> str: ...\n";
    const source = "from typing import overload\nclass A:\n" + methods + "class B:\n" + methods;
    fs.writeFileSync(file, source);
    const added = "@overload\ndef parse(self, x: bytes) -> bytes: ...";
    const ambiguous = await semanticEdit(file, "parse", added, parser, sandbox, dir, "insert_before", true);
    expect(ambiguous.error).toContain("Multiple symbols");
    const inserted = await semanticEdit(file, "B.parse", added, parser, sandbox, dir, "insert_before", true);
    expect(inserted.newContent, inserted.error).toBe(source.replace("class B:\n",
        "class B:\n    @overload\n    def parse(self, x: bytes) -> bytes: ...\n\n"));
    const removed = await batchSemanticEdit([{ path: name, symbol: "B.parse", new_code: "", search_text: "x: int" }],
        parser, sandbox, dir, true);
    expect(removed.vfs?.get(file), removed.error).toBe(source.replace("class B:\n" + methods,
        "class B:\n    @overload\n    def parse(self, x: str) -> str: ...\n"));
});

it("keeps stacked and multiline decorators when replacing just the def, and removes them on deletion", async () => {
    const name = "jobs.py";
    const file = path.join(dir, name);
    const prefix = '    @register(\r\n        "texto",\r\n    )\r\n    @classmethod\r\n';
    const declaration = "    def status(cls):\r\n        return 1\r\n";
    const source = "class Jobs:\r\n" + prefix + declaration + "    flag = 1\r\n";
    fs.writeFileSync(file, source);
    const bare = await semanticEdit(file, "Jobs.status", "def status(cls):\n    return 2",
        parser, sandbox, dir, "replace", true);
    expect(bare.newContent, bare.error).toBe(source.replace("return 1", "return 2"));
    const explicit = await batchSemanticEdit([{ path: name, symbol: "Jobs.status",
        new_code: "@staticmethod\ndef status():\n    return 2" }], parser, sandbox, dir, true);
    expect(explicit.vfs?.get(file), explicit.error).toBe(source.replace(prefix + declaration,
        "    @staticmethod\r\n    def status():\r\n        return 2\r\n"));
    const removed = await semanticEdit(file, "Jobs.status", "", parser, sandbox, dir, "replace", true);
    expect(removed.newContent, removed.error).toBe(source.replace(prefix + declaration, ""));
    const stale = await batchSemanticEdit([{ path: name, symbol: "Jobs.status", new_code: "", search_text: "x: int" }],
        parser, sandbox, dir, true);
    expect(stale.error).toContain("search_text");
});
