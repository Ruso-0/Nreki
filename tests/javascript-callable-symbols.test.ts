import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ASTParser } from "../src/parser.js";
import { AstSandbox } from "../src/ast-sandbox.js";
import { NrekiEngine } from "../src/engine.js";
import { NrekiDB } from "../src/database.js";
import { handleOutline, handleSearch } from "../src/handlers/navigate.js";
import { handleCompress } from "../src/handlers/code/read.js";
import { handleEngram } from "../src/handlers/guard.js";
import { batchSemanticEdit, semanticEdit } from "../src/semantic-edit.js";
import type { RouterDependencies } from "../src/router.js";

const source = [
    "const req = {};",
    "const res = {};",
    "const body = {};",
    "req.get = req.header = function header(name) {",
    "    const normalizedKey = String(name).toLowerCase();",
    "    return body[normalizedKey];",
    "};",
    "defineGetter(req, 'protocol', function protocol() { return 'https'; });",
    "res.send = function send(value) { return String(value); };",
    "function sendfile() { return 'unrelated utility'; }",
    "var first = () => 1, second = function () { return 2; };",
    "View.prototype.resolve = function (file) { return file; };",
    "exports['encoded-name'] = () => 3;",
    "module.exports = function run() { return req; };",
    "runtime.register('event', function callback() { return true; });",
    "dynamic[key] = function () { return 0; };",
].join("\n") + "\n";

let root: string;
const engines: NrekiEngine[] = [];
const parser = new ASTParser();
const sandbox = new AstSandbox();

beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-js-callable-"));
    vi.stubEnv("NREKI_SEMANTIC", "off");
});

afterEach(() => {
    for (const engine of engines.splice(0)) engine.shutdown();
    fs.rmSync(root, { recursive: true, force: true });
    vi.unstubAllEnvs();
});

function fixture(file: string, contents = source): string {
    const fullPath = path.join(root, file);
    fs.writeFileSync(fullPath, contents);
    return fullPath;
}

describe("JavaScript callable bindings", () => {
    it.each([".js", ".cjs", ".mjs"])("extracts %s functions once per shared body and excludes ordinary callbacks", async ext => {
        const { chunks } = await parser.parse("request" + ext, source);
        expect(chunks.map(c => c.symbolName)).toEqual([
            "req", "res", "body", "req.get", "req.protocol", "res.send", "sendfile",
            "first", "second", "View.prototype.resolve", 'exports["encoded-name"]', "module.exports",
        ]);
        const chain = chunks.find(c => c.symbolName === "req.get")!;
        expect(chain.aliases).toEqual(["get", "req.header", "header"]);
        expect(chain).toMatchObject({ nodeType: "func", startLine: 4, endLine: 7 });
        expect(source.slice(chain.startIndex, chain.endIndex)).toBe(chain.rawCode);
        expect(chunks.find(c => c.symbolName === "req.protocol")?.rawCode).toMatch(/^defineGetter\(/);
        expect(chunks.find(c => c.symbolName === "second")?.rawCode).toBe("second = function () { return 2; }");
    });

    it("keeps a documented binding and its neighboring statement searchable", async () => {
        const docs = "/** Compare the client's conditional validators. */";
        const declaration = "api.match = () => true;";
        const contents = [docs, "", declaration + " bootNeighbor();"].join("\r\n");
        const file = fixture("api.cjs", contents);
        const engine = new NrekiEngine({ dbPath: path.join(root, "index.db"), watchPaths: [root] });
        engines.push(engine);
        await engine.ensureIndexed();
        const [hit] = await engine.getChunksBySymbolExact("api.match");
        expect(hit.raw_code).toBe(contents.slice(0, contents.indexOf(" bootNeighbor")));
        expect(hit.shorthand).toContain("api.match");
        expect(await engine.fastGrep("bootNeighbor", 10)).toHaveLength(1);
        const parsed = await parser.parse(file, contents);
        expect(parsed.chunks.find(c => c.symbolName === "api.match")?.rawCode).toBe(declaration);
    });

    it("leaves TypeScript and JSX capture rules as they were", async () => {
        for (const ext of [".ts", ".tsx", ".jsx"]) {
            const { chunks } = await parser.parse("request" + ext, source);
            expect(chunks.map(c => c.symbolName)).toEqual(["req", "res", "body", "sendfile"]);
        }
    });

    it("ranks the exact Express method ahead of longer names even with a one-result limit", async () => {
        fixture("response.js", [
            "res.sendFile = function sendFile() { return res.send('file'); };",
            "res.sendStatus = function sendStatus() { return res.send('status'); };",
            "res.send = function send(body) { return String(body); };",
        ].join("\n"));
        const engine = new NrekiEngine({ dbPath: path.join(root, ".nreki.db"), watchPaths: [root] });
        engines.push(engine);
        await engine.ensureIndexed();
        const [result] = await engine.search("res.send", 1);
        expect(result.symbolName).toBe("res.send");
        expect(result.rawCode).toContain("return String(body)");
    });

    it("uses the exact method in search, outline and each focused read of a cached parse", async () => {
        const filePath = fixture("request.cjs");
        const engine = new NrekiEngine({ dbPath: path.join(root, ".nreki.db"), watchPaths: [root] });
        engines.push(engine);
        const deps = { engine } as RouterDependencies;
        await engine.ensureIndexed();
        const exact = await engine.getChunksBySymbolExact("req.header");
        expect(exact).toHaveLength(1);
        expect(exact[0]).toMatchObject({ symbol_name: "req.get", start_line: 4, end_line: 7 });
        const search = await handleSearch({ action: "search", query: "req.header", limit: 1, include_raw: true }, deps);
        expect(search.content[0].text).toContain("return body[normalizedKey];");
        const outline = await handleOutline({ action: "outline", path: filePath, signatures: true }, deps);
        expect(outline.content[0].text).toContain("req.get");
        expect(outline.content[0].text).toContain("req.protocol");
        for (const [focus, marker, unexpected] of [
            ["req.header", "return body[normalizedKey];", "unrelated utility"],
            ["res.send", "return String(value);", "unrelated utility"],
        ]) {
            const compressed = await handleCompress({ action: "compress", path: filePath, focus }, deps);
            expect(compressed.isError).not.toBe(true);
            expect(compressed.content[0].text).toContain(marker);
            expect(compressed.content[0].text).not.toContain(unexpected);
        }
        const missing = await handleCompress({ action: "compress", path: filePath, focus: "other.send" }, deps);
        expect(missing.isError).toBe(true);
        expect(missing.content[0].text).toContain('Symbol "other.send" not found');
    });

    it("anchors an alias returned by navigation to its canonical CommonJS binding", async () => {
        const file = fixture("request.cjs");
        const engine = new NrekiEngine({ dbPath: path.join(root, ".nreki.db"), watchPaths: [root] });
        engines.push(engine);
        const deps = { engine } as RouterDependencies;
        await engine.ensureIndexed();
        const rule = "ASSERT Match case-insensitive HTTP header names.";
        const anchored = await handleEngram({ action: "engram", path: file, symbol: "req.header", text: rule }, deps);
        expect(anchored.isError).not.toBe(true);
        expect([...engine.getEngramsForFile(file).keys()]).toEqual(["req.get"]);
        for (const focus of ["req.header", "req.get"]) {
            const result = await handleCompress({ action: "compress", path: file, focus }, deps);
            expect(result.content[0].text.split(rule)).toHaveLength(2);
        }
        const result = await handleSearch({ action: "search", query: "req.header", limit: 1 }, deps);
        expect(result.content[0].text.split(rule)).toHaveLength(2);
    });

    it("persists an alias to one row and removes it with the originating file", async () => {
        const file = fixture("request.js");
        const dbPath = path.join(root, ".nreki.db");
        const engine = new NrekiEngine({ dbPath, watchPaths: [root] });
        await engine.ensureIndexed();
        const original = (await engine.getChunksBySymbolExact("req.get"))[0];
        engine.shutdown();

        const db = new NrekiDB(dbPath, root);
        await db.initialize();
        try {
            expect(db.getChunksBySymbolExact("req.header").map(c => c.id)).toEqual([original.id]);
            expect(db.getChunksBySymbolExact("REQ.HEADER", false).map(c => c.id)).toEqual([original.id]);
            db.clearChunks(file);
            expect(db.getChunksBySymbolExact("req.header")).toEqual([]);
            expect(db.getChunksBySymbolExact("req.get")).toEqual([]);
        } finally {
            db.close();
        }
    });

    it("rolls back aliases together with their chunk when a batch fails", async () => {
        const db = new NrekiDB(path.join(root, ".nreki.db"), root);
        await db.initialize();
        try {
            expect(() => db.insertChunksBatch([{
                path: path.join(root, "request.js"), shorthand: "req.get", rawCode: source,
                nodeType: "func", startLine: 4, endLine: 7, symbolName: "req.get",
                aliases: ["req.header", "req.header"],
            }])).toThrow(/UNIQUE constraint/);
            expect(db.getChunksBySymbolExact("req.get")).toEqual([]);
            expect(db.getChunksBySymbolExact("req.header")).toEqual([]);
        } finally {
            db.close();
        }
    });

    it("patches the shared callable through either alias and rejects changing its binding", async () => {
        const file = fixture("request.js");
        const single = await semanticEdit(file, "req.header", undefined, parser, sandbox, root, "patch", false,
            "body[normalizedKey]", "body[normalizedKey] ?? null");
        expect(single.success, single.error).toBe(true);
        const batch = await batchSemanticEdit([{
            path: "request.js", symbol: "req.get", mode: "patch", search_text: "?? null", replace_text: '?? "missing"',
        }, {
            path: "request.js", symbol: "second", mode: "patch", search_text: "return 2;", replace_text: "return 4;",
        }], parser, sandbox, root);
        expect(batch.success, batch.error).toBe(true);
        const snapshot = fs.readFileSync(file, "utf8");
        expect(snapshot).toContain("req.get = req.header = function header");
        expect(snapshot).toContain('?? "missing"');
        expect(snapshot).toContain("var first = () => 1, second = function () { return 4; };");
        const rejected = await batchSemanticEdit([{
            path: "request.js", symbol: "header", mode: "patch", search_text: "req.header =", replace_text: "req.other =",
        }], parser, sandbox, root);
        expect(rejected.error).toContain("overlaps a shared binding");
        const deletion = await semanticEdit(file, "req.header", "", parser, sandbox, root);
        expect(deletion.error).toContain("shares an assignment");
        expect(fs.readFileSync(file, "utf8")).toBe(snapshot);
    });

    it("rejects ambiguous bare aliases instead of patching the first receiver", async () => {
        const src = "left.send = () => 1;\nright.send = () => 1;\n";
        const file = fixture("request.js", src);
        const single = await semanticEdit(file, "send", undefined, parser, sandbox, root, "patch", false, "=> 1", "=> 2");
        expect(single.error).toContain('Multiple symbols named "send"');
        const batch = await batchSemanticEdit([{
            path: "request.js", symbol: "send", mode: "patch", search_text: "=> 1", replace_text: "=> 2",
        }], parser, sandbox, root);
        expect(batch.error).toContain("Ambiguous batch edit");
        expect(fs.readFileSync(file, "utf8")).toBe(src);
    });
});
