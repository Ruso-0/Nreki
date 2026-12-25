import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { AstSandbox } from "../src/ast-sandbox.js";
import { CircuitBreaker } from "../src/circuit-breaker.js";
import { NrekiEngine } from "../src/engine.js";
import { ReactEslintSidecar } from "../src/eslint-sidecar.js";
import { validateNativeEdit } from "../src/hooks/native-edit-validator.js";
import { TokenMonitor } from "../src/monitor.js";
import { ASTParser } from "../src/parser.js";
import { batchSemanticEdit, semanticEdit } from "../src/semantic-edit.js";

const parser = new ASTParser();
const sandbox = new AstSandbox();
let dir: string;
beforeAll(async () => { await Promise.all([parser.initialize(), sandbox.initialize()]); });
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-symbol-react-")); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); });
afterAll(() => { parser.shutdown(); sandbox.shutdown(); });

it("skips ESLint setup for backend useX calls, even next to React-looking comments, strings or generics", async () => {
    const lint = new ReactEslintSidecar();
    const init = vi.spyOn(lint, "initialize");
    for (const [file, code] of [
        ["server.ts", "function startServer(prod: boolean) { if (prod) return useCompression(); }"],
        ["server.ts", "import type { Ref } from 'react'; function startServer(prod: boolean) { if (prod) return useCompression<T>(); }"],
        ["server.ts", "import { type Ref } from 'react'; function startServer(prod: boolean) { if (prod) return useCompression(); }"],
        ["server.cts", "import type R = require('react'); function startServer(prod: boolean) { if (prod) return useCompression(); }"],
        ["server.js", "/* import React from 'react' */ const html = '<div />'; function server(prod) { if (prod) return useCompression(); }"],
    ]) {
        expect(await lint.validate(code, file)).toEqual([]);
    }
    expect(init).not.toHaveBeenCalled();
});

it("blocks a new hook violation across all three edit paths and accepts an unrelated edit beside a legacy one", async () => {
    const name = "App.tsx";
    const file = path.join(dir, name);
    const original = "declare function useState(n: number): number;\nexport function App(show: boolean) { return 0; }\n";
    const before = "return 0;";
    const after = "if (show) return useState(1); return 0;";
    fs.writeFileSync(file, original);
    const engine = new NrekiEngine({ watchPaths: [dir], dbPath: path.join(dir, ".nreki.db") });
    const deps = { engine, sandbox, monitor: new TokenMonitor(), circuitBreaker: new CircuitBreaker(dir) };
    const native = (old_string: string, new_string: string) => validateNativeEdit({
        tool_name: "Edit", tool_input: { file_path: file, old_string, new_string },
    }, deps);
    try {
        const single = await semanticEdit(file, "App", undefined, parser, sandbox, dir, "patch", false, before, after);
        const batch = await batchSemanticEdit([{ path: name, symbol: "App", mode: "patch",
            search_text: before, replace_text: after }], parser, sandbox, dir);
        const preflight = await native(before, after);
        for (const result of [single, batch, preflight]) expect(result.error).toContain("[REACT-rules-of-hooks]");
        expect(preflight.status).toBe("deny");
        expect(fs.readFileSync(file, "utf8")).toBe(original);
        fs.writeFileSync(file, original.replace(before, after));
        const legacy = await native(before, "return 2;");
        expect(legacy, legacy.error).toEqual({ status: "allow" });
    } finally { engine.shutdown(); }
});

it.each([
    ["a comment", '{ "dependencies": { "hono": "4" } } // the server'],
    ["a comma too many", '{ "dependencies": { "hono": "4", }, }'],
    ["a merge still to be solved", '{\n<<<<<<< HEAD\n"version": "1",\n=======\n"version": "2",\n>>>>>>> other\n"devDependencies": { "hono": "4" }\n}'],
    ["a brace too many", '{ "dependencies": { "hono": "4" } } }'],
    ["a list that is there twice", '{ "dependencies": { "react": "19" }, "dependencies": { "hono": "4" } }'],
])("does not take a Hono project for one of React when its package.json has %s", async (_, manifest) => {
    fs.writeFileSync(path.join(dir, "package.json"), manifest);
    const list = "export const List = (props) => <ul>{props.items.map(item => <li>{item}</li>)}</ul>;";
    expect(await new ReactEslintSidecar().validate(list, path.join(dir, "List.tsx"))).toEqual([]);
});

it("selects the JSX runtime from the file and its package without starting ESLint for Solid, Vue or Hono", async () => {
    const lint = new ReactEslintSidecar();
    const init = vi.spyOn(lint, "initialize");
    const file = path.join(dir, "Panel.tsx");
    const panel = "export function Panel(props) { if (props.admin) { const t = useTheme(); return <div>{t}</div>; } return null; }";
    const manifest = (dependencies: Record<string, string>) =>
        fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ dependencies }));
    for (const pkg of ["solid-js", "hono", "vue"]) {
        manifest({ [pkg]: "*" });
        expect(await lint.validate(panel, file)).toEqual([]);
    }
    manifest({ react: "*", "solid-js": "*" });
    for (const prefix of [
        "import { useTheme } from 'solid-js';", "import { useTheme } from 'hono/jsx';",
        "import { useTheme } from 'vue';", "/** @jsxImportSource solid-js */",
    ]) {
        expect(await lint.validate(prefix + "\n" + panel, file)).toEqual([]);
    }
    fs.writeFileSync(path.join(dir, "base.json"), '{"compilerOptions":{"jsxImportSource":"hono/jsx"}}');
    fs.writeFileSync(path.join(dir, "tsconfig.json"), '{"extends":"./base.json"}');
    expect(await lint.validate(panel, file)).toEqual([]);
    expect(init).not.toHaveBeenCalled();
    fs.unlinkSync(path.join(dir, "tsconfig.json"));
    for (const prefix of ["", "import type { Component } from 'solid-js';", "const text = '/** @jsxImportSource vue */';"]) {
        expect((await lint.validate(prefix + "\n" + panel, file)).some(e => e.code === "REACT-rules-of-hooks")).toBe(true);
    }
    manifest({ vue: "*" });
    expect((await lint.validate("import { useTheme } from 'react';\n" + panel, file)).some(e => e.code === "REACT-rules-of-hooks")).toBe(true);

    const hasHookViolation = async (fileName: string, prefix: string) =>
        (await lint.validate(prefix + "\n" + panel, path.join(dir, fileName))).some(e => e.code === "REACT-rules-of-hooks");
    const reactPragma = "/** @jsxImportSource react */";
    const solidPragma = "/** @jsxImportSource solid-js */";
    for (const name of ["Panel.jsx", "Panel.tsx"]) {
        expect(await hasHookViolation(name, solidPragma + "\n" + reactPragma)).toBe(true);
        expect(await hasHookViolation(name, reactPragma + "\n" + solidPragma)).toBe(false);
        expect(await hasHookViolation(name, "const { useState: useTheme } = require('react');")).toBe(true);
    }
    expect(await hasHookViolation("Panel.tsx", "import R = require('react'); const useTheme = R.useState;")).toBe(true);
    expect(await hasHookViolation("Panel.tsx", "import type R = require('react');")).toBe(false);

    fs.writeFileSync(path.join(dir, "tsconfig.json"), '{"compilerOptions":{"jsxImportSource":"react"}}');
    fs.mkdirSync(path.join(dir, "nested"));
    fs.writeFileSync(path.join(dir, "nested/jsconfig.json"), '{"compilerOptions":{"jsxImportSource":"solid-js"}}');
    for (const name of ["Panel.jsx", "Panel.tsx"]) {
        expect(await hasHookViolation(name, "import { isRef } from 'vue'; import { useTheme } from './react-theme';")).toBe(true);
        expect(await hasHookViolation("nested/" + name, "")).toBe(false);
    }
});

it("owns exported TypeScript declarations and their modifiers for replacement and deletion", async () => {
    const source = "export interface Model { id: string }\nexport type Key = string;\nexport declare const enum Role { Admin, User }\n";
    for (const ext of [".ts", ".tsx", ".cts", ".mts"]) {
        const parsed = await parser.parse("models" + ext, source);
        expect(parsed.chunks.map(c => c.rawCode)).toEqual(source.trimEnd().split("\n"));
    }
    const name = "models.ts";
    const file = path.join(dir, name);
    fs.writeFileSync(file, source);
    const edited = await semanticEdit(file, "Model", "export interface Model { id: number }", parser, sandbox, dir, "replace", true);
    expect(edited.newContent, edited.error).toBe(source.replace("id: string", "id: number"));
    const batch = await batchSemanticEdit([
        { path: name, symbol: "Model", new_code: "" },
        { path: name, symbol: "Key", new_code: "" },
        { path: name, symbol: "Role", mode: "patch", search_text: "Admin, User", replace_text: "User, Admin" },
    ], parser, sandbox, dir, true);
    expect(batch.vfs?.get(file), batch.error).toBe("export declare const enum Role { User, Admin }\n");
});

it("selects Python overloads by a unique patch anchor in modules and classes", async () => {
    const name = "svc.py";
    const file = path.join(dir, name);
    const declarations = [
        "@overload", "def parse_num(x: int) -> int: ...",
        "@overload", "def parse_num(x: str) -> str: ...",
        "def parse_num(x):", "    return x",
    ].join("\n");
    const original = "from typing import overload\n" + declarations + "\n";
    fs.writeFileSync(file, original);
    const single = await semanticEdit(file, "parse_num", undefined, parser, sandbox, dir, "patch", true, "return x", "return (x)");
    expect(single.newContent, single.error).toBe(original.replace("return x", "return (x)"));
    const ambiguous = await semanticEdit(file, "parse_num", undefined, parser, sandbox, dir, "patch", true, ": ...", ": pass");
    expect(ambiguous.error).toContain("unique");
    const withClass = original + "class Parser:\n    " + declarations.replaceAll("\n", "\n    ") + "\n";
    fs.writeFileSync(file, withClass);
    const batch = await batchSemanticEdit([{ path: name, symbol: "Parser.parse_num", mode: "patch",
        search_text: "x: int", replace_text: "x: bool" }], parser, sandbox, dir, true);
    expect(batch.vfs?.get(file), batch.error).toBe(withClass.replace(/(class Parser:[\s\S]*)x: int/, "$1x: bool"));
});
