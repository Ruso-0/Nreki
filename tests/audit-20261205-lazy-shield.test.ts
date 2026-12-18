/**
 * The shortcuts an agent takes when `any` is refused (2026-12-05), closed on
 * every edit path: edit, batch_edit and native edits.
 * - A double cast through a top type (`x as unknown as User`, `<User><unknown>x`)
 *   switches the check off as `as any` does. Tests need typed fixtures too.
 * - JSDoc `{any}` in JavaScript and TypeScript, and `Any` in `.pyi` stubs.
 * - An exported contract weakened to `Record<string, unknown>`, an index
 *   signature, `object` or `{}` (TTRD scored them 0), and a new export that
 *   returns a top type. No bypass: `_nreki_bypass:"allow_type_widening"` is gone.
 * - TTRD false alarms that refusing in RAM turned into refusals: a new class
 *   (its synthetic `prototype` was scored as `any`), `Record<"a" | "b", string>`
 *   (declaration-less members, same), a library generic whose type parameters
 *   default to `any`.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NrekiKernel } from "../src/kernel/nreki-kernel.js";
import { NrekiEngine } from "../src/engine.js";
import { handleBatchEdit } from "../src/handlers/code/edit.js";
import { ASTParser } from "../src/parser.js";
import { AstSandbox } from "../src/ast-sandbox.js";
import { TokenMonitor } from "../src/monitor.js";
import { CircuitBreaker } from "../src/circuit-breaker.js";
import { batchSemanticEdit, semanticEdit } from "../src/semantic-edit.js";
import { findNewAny } from "../src/utils/any-guard.js";
import { validateNativeEdit } from "../src/hooks/native-edit-validator.js";
import type { RouterDependencies } from "../src/router.js";

const cleanups: Array<() => void> = [];
afterEach(() => {
    vi.restoreAllMocks();
    while (cleanups.length > 0) cleanups.pop()!();
});

let parser: ASTParser;
let sandbox: AstSandbox;
beforeAll(async () => {
    parser = new ASTParser();
    sandbox = new AstSandbox();
    await parser.initialize();
    await sandbox.initialize();
});

function project(files: Record<string, string>): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-lazy-"));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
    for (const [rel, content] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
        fs.writeFileSync(path.join(dir, rel), content);
    }
    return dir;
}

const read = (dir: string, rel: string): string => fs.readFileSync(path.join(dir, rel), "utf8");
const textOf = (r: { content: Array<{ text?: string }> }): string => r.content.map(c => c.text ?? "").join("\n");

const TSCONFIG = JSON.stringify({
    compilerOptions: { strict: true, noEmit: true, target: "ES2022", module: "ESNext", moduleResolution: "Bundler", skipLibCheck: true },
    include: ["src/**/*.ts"],
});
const USER = "export interface User { name: string }\nexport function getUser(): User { return { name: \"a\" }; }\n";
const FAKELIB = {
    "node_modules/fakelib/package.json": JSON.stringify({ name: "fakelib", version: "1.0.0", types: "index.d.ts" }),
    "node_modules/fakelib/index.d.ts": [
        "export interface Handler<P = { [k: string]: string }, ResBody = any, ReqBody = any> {",
        "    (req: { params: P; body: ReqBody }, res: { json(body: ResBody): void }): void;",
        "}",
        "export interface Query { [key: string]: undefined | string | Query | any }",
    ].join("\n"),
};

function kernelDeps(dir: string): RouterDependencies {
    const kernel = new NrekiKernel();
    kernel.boot(dir, "project");
    return {
        engine: {
            initialize: async () => {},
            getProjectRoot: () => dir,
            getParser: () => parser,
            expectInternalEdit: vi.fn(),
            cancelInternalEdit: vi.fn(),
            invalidateCachedGraph: vi.fn(),
            logUsage: vi.fn(),
            findDependents: async () => [],
            getDependencyGraph: async () => ({ importedBy: new Map(), inDegree: new Map(), tiers: new Map() }),
        },
        sandbox,
        kernel,
        nrekiMode: "project",
    } as unknown as RouterDependencies;
}

// ─── The guard ──────────────────────────────────────────────────────

describe("lazy shortcuts the guard refuses", () => {
    it("TypeScript: reject unsafe assertions in production and tests while tolerating legacy casts", async () => {
        const legacy = "export interface User { name: string }\nexport const old = (JSON.parse(\"{}\") as unknown) as User;\n";
        const add = (line: string) => findNewAny("src/a.ts", legacy, legacy + line + "\n", undefined, { relPath: "src/a.ts" });
        for (const line of [
            "export const u = JSON.parse(\"{}\") as unknown as User;",
            "export const v = <User><unknown>JSON.parse(\"{}\");",
            "export const w = <User>(JSON.parse(\"{}\") as unknown);",
            "export const x = (JSON.parse(\"{}\") as object) as User;",
            "export const y = JSON.parse(\"{}\") as {} as User;",
            "export const z = JSON.parse(\"{}\") as Object as User;",
            "export const r = JSON.parse(\"{}\") as Record<string, unknown> as User;",
            "export const r = JSON.parse(\"{}\") as Record<string | number, unknown> as User;",
            "export const n = (JSON.parse(\"{}\") as unknown)! as User;",
        ]) {
            expect(await add(line), line).toMatchObject({ kind: "double-cast", line: 3 });
        }
        for (const line of [
            "const raw: unknown = JSON.parse(\"{}\");",
            "export const two = JSON.parse(\"{}\") as User;",
            "export const three = (JSON.parse(\"{}\") as User) as Partial<User>;",
            "export const four = { name: \"a\" } satisfies User;",
            "export const field = (JSON.parse(\"{}\") as Record<'name', unknown>) as User;",
            "type Record<K, V> = { key: K; value: V }; const pair = ({} as Record<string, unknown>) as { key: string; value: number };",
            "function cast<Object>(value: Object) { return (value as Object) as Object; }",
        ]) {
            expect(await add(line), line).toBeNull();
        }
        // Legacy double casts never block an unrelated edit. New mocks need a typed fixture.
        expect(await findNewAny("src/a.ts", legacy, legacy + "export const k = 1;\n", undefined, { relPath: "src/a.ts" })).toBeNull();
        const mock = "export const db = { query: () => 1 } as unknown as User;\n";
        expect(await findNewAny("tests/a.test.ts", "", mock, undefined, { relPath: "tests/a.test.ts" })).toMatchObject({ kind: "double-cast" });
        expect(await findNewAny("src/a.ts", "", mock, undefined, { relPath: "src/a.ts" })).toMatchObject({ kind: "double-cast", line: 1 });
    });

    it("new JSDoc any annotations count in JavaScript and TypeScript; prose and legacy annotations pass", async () => {
        const legacy = "/** @param {any} x */\nexport function old(x) { return x; }\n";
        const add = (rel: string, text: string) => findNewAny(rel, legacy, legacy + text, undefined, { relPath: rel });
        expect(await add("a.js", "/** @type {any} */\nexport const j = 1;\n")).toMatchObject({ kind: "jsdoc", line: 3 });
        expect(await add("a.mjs", "/**\n * @param {Array<any>} xs\n */\nexport function f(xs) { return xs; }\n")).toMatchObject({ kind: "jsdoc", line: 4 });
        expect(await add("a.cjs", "/** @returns {*} */\nexport function g() { return 1; }\n")).toMatchObject({ kind: "jsdoc", line: 3 });
        expect(await add("a.jsx", "/** @param {?} y */\nexport function h(y) { return y; }\n")).toMatchObject({ kind: "jsdoc", line: 3 });
        expect(await add("a.js", "export const c = /** @type {any} */ (globalThis);\n")).toMatchObject({ kind: "jsdoc", line: 3 });
        expect(await add("a.js", "/** @type {?string} */\nexport let s = null;\n/** any value works */\nexport const t = 1;\n")).toBeNull();
        for (const rel of ["a.ts", "a.tsx", "a.mts", "a.cts", "a.test.ts"]) {
            expect(await add(rel, "/** @type {any} */\nexport const j: number = 1;\n"), rel)
                .toMatchObject({ kind: "jsdoc", language: "typescript", line: 3 });
            expect(await add(rel, "/** @type {any} */\n/** Field description */\nconst field = 1;")).toMatchObject({ kind: "jsdoc", line: 3 });
            expect(await add(rel, "/** Example: `@type {any}`. */\nexport const s = '/** @type {any} */';\n")).toBeNull();
        }
        const incomplete = "/** @type {any} */\nconst ;\n" + legacy;
        expect(await findNewAny("a.ts", incomplete, "const field = 1;\n" + legacy)).toBeNull();
    });

    it("Python stubs: a new Any in a .pyi counts like one in a .py", async () => {
        const legacy = "from typing import Any\n\ndef old(x: Any) -> int: ...\n";
        expect(await findNewAny("svc.pyi", legacy, legacy + "def g() -> Any: ...\n", sandbox, { relPath: "svc.pyi" }))
            .toMatchObject({ language: "python", line: 4 });
        expect(await findNewAny("svc.pyi", legacy, legacy + "def h(x: int) -> int: ...\n", sandbox, { relPath: "svc.pyi" })).toBeNull();
    });

    it.each([
        ["a.ts", "function NAME(x: any) { return x; }", "function NAME(x: string) { return x; }"],
        ["a.ts", "function NAME(x: string) { return x as unknown as number; }", "function NAME(x: string) { return x.length; }"],
        ["a.ts", "/** @type {any} */\nconst NAME = 1;", "/** @type {number} */\nconst NAME = 1;"],
        ["a.js", "/** @return {any} */\nfunction NAME() { return 1; }", "/** @return {number} */\nfunction NAME() { return 1; }"],
        ["a.pyi", "def NAME(x: Any) -> int: ...", "def NAME(x: int) -> int: ..."],
    ])("one declaration's legacy annotation cannot pay for a new one in another (%s, %s)", async (file, broad, precise) => {
        const old = broad.replace("NAME", "legacy");
        const other = precise.replace("NAME", "other");
        const baseline = old + "\n" + other;
        const moved = other + "\n" + old.replace("(", "( ");
        expect(await findNewAny(file, baseline, moved, sandbox)).toBeNull();
        const transferred = precise.replace("NAME", "legacy") + "\n" + broad.replace("NAME", "other");
        expect(await findNewAny(file, baseline, transferred, sandbox)).not.toBeNull();
    });
});

// ─── edit / batch_edit, before the kernel ───────────────────────────

describe("edit and batch_edit refuse the shortcuts before writing", () => {
    it("semanticEdit: `as unknown as T` is refused and names what to write instead", async () => {
        const original = "export function b(): number { return 2; }\n";
        const dir = project({ "a.ts": original });
        for (const cast of ['("2" as unknown as number)', '<number><unknown>"2"']) {
            const blocked = await semanticEdit(path.join(dir, "a.ts"), "b", `export function b(): number { return ${cast}; }`, parser, sandbox, dir);
            expect(blocked.success).toBe(false);
            expect(blocked.error).toContain("double cast");
            expect(blocked.error).toContain("(a.ts:1:");
            expect(blocked.error).toContain("type guard");
            expect(read(dir, "a.ts")).toBe(original);
        }
    });

    it("batchSemanticEdit rejects double assertions in source and tests and accepts typed fixtures", async () => {
        const dir = project({
            "src/a.ts": "export function c(x: string): number { return x.length; }\n",
            "tests/a.test.ts": "export const fake = 1;\n",
        });
        for (const cast of ["x as unknown as number", "<number><unknown>x"]) {
            const blocked = await batchSemanticEdit([
                { path: "src/a.ts", symbol: "c", new_code: `export function c(x: string): number { return ${cast}; }` },
            ], parser, sandbox, dir);
            expect(blocked.success).toBe(false);
            expect(blocked.error).toContain("TRANSACTION ABORTED");
            expect(blocked.error).toContain("double cast");
            expect(read(dir, "src/a.ts")).toContain("x.length");
        }

        const mock = await batchSemanticEdit([
            { path: "tests/a.test.ts", symbol: "fake", new_code: "export const fake = { query: () => 1 } as unknown as Map<string, number>;" },
        ], parser, sandbox, dir);
        expect(mock.success).toBe(false);
        expect(mock.error).toContain("double cast");
        expect(read(dir, "tests/a.test.ts")).toContain("export const fake = 1;");
        const typed = await batchSemanticEdit([
            { path: "tests/a.test.ts", symbol: "fake", new_code: "export const fake = new Map<string, number>();" },
        ], parser, sandbox, dir);
        expect(typed.success, typed.error).toBe(true);
    });

    it.each(["a.ts", "a.js"])("a new JSDoc {any} is refused by edit and batch_edit in %s", async (file) => {
        const original = "/** @param {string} x */\nexport function f(x) { return x; }\n";
        const dir = project({ [file]: original });
        const payload = "/** @param {any} x */\nexport function f(x) { return x; }";
        const single = await semanticEdit(path.join(dir, file), "f", payload, parser, sandbox, dir);
        expect(single.error).toContain("JSDoc");
        const blocked = await batchSemanticEdit([
            { path: file, symbol: "f", new_code: payload },
        ], parser, sandbox, dir);
        expect(blocked.success).toBe(false);
        expect(blocked.error).toContain("JSDoc");
        expect(read(dir, file)).toBe(original);
    });

    it("edits a Python stub by symbol and rejects Any in single and batch edits", async () => {
        const original = "def total(xs: list[int]) -> int: ...\n";
        const dir = project({ "svc.pyi": original });
        const file = path.join(dir, "svc.pyi");
        const payload = original.replace("list[int]", "list[Any]").trimEnd();
        const single = await semanticEdit(file, "total", payload, parser, sandbox, dir);
        expect(single.error).toContain("explicit 'Any' is forbidden");
        const batch = await batchSemanticEdit([{ path: "svc.pyi", symbol: "total", new_code: payload }], parser, sandbox, dir);
        expect(batch.error).toContain("explicit 'Any' is forbidden");
        expect(read(dir, "svc.pyi")).toBe(original);
        const valid = await semanticEdit(file, "total", original.replace("list[int]", "tuple[int]").trimEnd(), parser, sandbox, dir);
        expect(valid.success, valid.error).toBe(true);
    });
});

// ─── TTRD through the kernel ────────────────────────────────────────

describe("a contract weakened to a top type is refused, with no bypass", () => {
    it("resolves project ambient declarations when checking a standalone edit", async () => {
        const dir = project({
            "tsconfig.json": TSCONFIG,
            "src/ambient.d.ts": 'declare module "virtual:models" { export function readUser(): { id: number }; }',
            "src/app.ts": 'import { readUser } from "virtual:models";\nexport const seed = 1;\n',
        });
        const result = await semanticEdit(path.join(dir, "src/app.ts"), "seed",
            "export function lookup() { return readUser(); }", parser, sandbox, dir, "insert_after");
        expect(result.success, result.error).toBe(true);

        const bare = project({
            "node_modules/@types/runtime/index.d.ts": "declare function readUser(): { id: number };",
            "app.ts": "export const seed = 1;\n",
        });
        const inferred = await semanticEdit(path.join(bare, "app.ts"), "seed",
            "export function lookup() { return readUser(); }", parser, sandbox, bare, "insert_after");
        expect(inferred.success, inferred.error).toBe(true);
    });

    it("checks exported contracts in standalone TypeScript on all three edit paths", async () => {
        const dir = project({ "user.ts": USER });
        const file = path.join(dir, "user.ts");
        const weaker = "export function getUser(): Record<string, unknown> { return { name: 'a' }; }";
        const single = await semanticEdit(file, "getUser", weaker, parser, sandbox, dir);
        expect(single.error).toContain("getUser");
        expect(read(dir, "user.ts")).toBe(USER);
        const batch = await batchSemanticEdit([
            { path: "user.ts", symbol: "getUser", mode: "insert_after", new_code: "export const raw: unknown = 1;" },
        ], parser, sandbox, dir);
        expect(batch.error).toContain("raw");
        expect(read(dir, "user.ts")).toBe(USER);
        const deps = { engine: { getProjectRoot: () => dir }, sandbox, nrekiMode: "syntax" } as unknown as RouterDependencies;
        const write = (content: string) => validateNativeEdit({ tool_name: "Write", tool_input: { file_path: "new.ts", content } }, deps);
        const blocked = await write("export function load() { return JSON.parse('{}'); }");
        expect(blocked.status).toBe("deny");
        expect(blocked.error).toContain("load");
        expect(await write("export function parse(v: unknown): boolean { return typeof v === 'string'; }"))
            .toEqual({ status: "allow" });
    });

    it("getUser(): User -> Record<string, unknown>, an index signature, object, {} or unknown: refused, bypass or not, and no bypass is named", async () => {
        const dir = project({ "tsconfig.json": TSCONFIG, "src/user.ts": USER });
        const deps = kernelDeps(dir);
        for (const weaker of ["Record<string, unknown>", "{ [k: string]: unknown }", "object", "{}", "unknown"]) {
            for (const bypass of [undefined, "allow_type_widening"]) {
                const r = await handleBatchEdit({
                    action: "batch_edit",
                    edits: [{ path: "src/user.ts", symbol: "getUser", new_code: `export function getUser(): ${weaker} { return { name: "a" }; }` }],
                    _nreki_bypass: bypass,
                }, deps);
                expect(r.isError, `${weaker} ${bypass}`).toBe(true);
                expect(textOf(r)).toContain("getUser");
                expect(textOf(r)).not.toContain("allow_type_widening");
                expect(textOf(r)).not.toContain("_nreki_bypass");
                expect(read(dir, "src/user.ts")).toBe(USER);
            }
        }
    }, 60_000);

    it("a new export returning a top type is refused; unknown inputs, type predicates and catch (err: unknown) are not", async () => {
        const dir = project({ "tsconfig.json": TSCONFIG, "src/user.ts": USER });
        const deps = kernelDeps(dir);
        const insert = (code: string) => handleBatchEdit({
            action: "batch_edit", edits: [{ path: "src/user.ts", symbol: "getUser", mode: "insert_after", new_code: code }],
        }, deps);
        for (const [name, code] of [
            ["loadA", "export function loadA(): unknown { return 1; }"],
            ["loadB", "export function loadB(): object { return {}; }"],
            ["loadC", "export function loadC(): {} { return 1; }"],
            ["loadD", "export async function loadD(): Promise<unknown> { return 1; }"],
            ["loadE", "export const loadE = (): Record<string, unknown> => ({});"],
            ["cfg", "export const cfg: unknown = 1;"],
            ["loadG", "export function loadG(): Pick<User, never> { return {}; }"],
            ["getCallback", "export function getCallback(): Function { return () => 1; }"],
            ["read", "function internal(): unknown { return 1; }\nexport { internal as read };"],
            ["default", "const internal = (): unknown => 1;\nexport default internal;"],
            ["default", "export default (): unknown => 1;"],
        ]) {
            const r = await insert(code);
            expect(r.isError, code).toBe(true);
            expect(textOf(r)).toContain(name);
            expect(read(dir, "src/user.ts")).toBe(USER);
        }
        const ok = await insert([
            "export interface EmptyProps {}",
            "export function defaultProps(): EmptyProps { return {}; }",
            "export function parseUser(raw: unknown): User | null {",
            "    if (typeof raw === \"object\" && raw !== null && \"name\" in raw && typeof raw.name === \"string\") return { name: raw.name };",
            "    return null;",
            "}",
            "export function isPlain(v: unknown): v is Record<string, unknown> { return typeof v === \"object\" && v !== null; }",
            "export function safeLength(text: string): number {",
            "    try { return JSON.stringify(text).length; } catch (err: unknown) { return err instanceof Error ? -1 : -2; }",
            "}",
        ].join("\n"));
        expect(ok.isError, textOf(ok)).not.toBe(true);
        expect(read(dir, "src/user.ts")).toContain("isPlain(v: unknown)");
    }, 60_000);

    it("accepts the mixin constructor rest type required by TS2545 and checks other uses of any", async () => {
        const dir = project({ "tsconfig.json": TSCONFIG, "src/user.ts": USER });
        const mixin = [
            "export type Constructor<T = {}> = new (...args: any[]) => T;",
            "export function Timestamped<TBase extends Constructor>(Base: TBase) {",
            "    return class extends Base { ts = 1; };",
            "}",
        ].join("\n");
        const result = await handleBatchEdit({
            action: "batch_edit", edits: [{ path: "src/user.ts", symbol: "getUser", mode: "insert_after", new_code: mixin }],
        }, kernelDeps(dir));
        expect(result.isError, textOf(result)).not.toBe(true);
        expect(await findNewAny("a.ts", null, "interface C { new (...xs: any[]): Date }")).toBeNull();
        for (const bad of [
            "type C = (...xs: any[]) => Date",
            "type C = new (x: any[]) => Date",
            "type C = new (x: string, ...xs: any[]) => Date",
            "type C = new (...xs: any[]) => any",
        ]) expect(await findNewAny("a.ts", null, bad), bad).not.toBeNull();
    });

    it("allows wider inputs and new optional metadata while reporting loss of an existing field type", async () => {
        const original = [
            "export interface LogEntry { message: string; code?: number }",
            "export function formatError(err: Error): string { return err.message; }",
            "export function entry(): LogEntry { return { message: '' }; }",
        ].join("\n");
        const dir = project({ "tsconfig.json": TSCONFIG, "src/log.ts": original });
        const kernel = new NrekiKernel();
        kernel.boot(dir, "project");
        const check = (content: string) => kernel.previewAtomicBatch([{ targetFile: "src/log.ts", proposedContent: content }]);
        const extended = original.replace("code?: number", "code?: number; cause?: unknown; context?: Record<string, unknown>")
            .replace("err: Error", "err: unknown").replace("return err.message", "return err instanceof Error ? err.message : String(err)");
        const ok = await check(extended);
        expect(ok.safe, ok.errorText).toBe(true);
        expect(ok.regressions ?? []).toEqual([]);
        const lost = await check(extended.replace("code?: number", "code?: unknown"));
        expect(lost.regressions).toEqual(expect.arrayContaining([
            expect.objectContaining({ symbol: "LogEntry", oldType: expect.stringContaining("code: number"), newType: "code: unknown" }),
        ]));
    });

    it("accepts object inputs and new optional object metadata while preserving output contracts", async () => {
        const original = [
            "export interface DomEntry { id: string; target?: Date }",
            "export function inspectObj(val: Record<string, string>): boolean { return !!val; }",
            "export function inspectDate<T extends Date>(val: T): boolean { return !!val; }",
            "export function inspectText(val: string | null): boolean { return !!val; }",
            "export function optional(val?: Date): boolean { return !!val; }",
            "export function nullable(val: Date | null): boolean { return !!val; }",
            "export function getTarget(): Date { return new Date(); }",
        ].join("\n");
        const dir = project({ "tsconfig.json": TSCONFIG, "src/model.ts": original });
        const kernel = new NrekiKernel();
        kernel.boot(dir, "project");
        const check = (content: string) => kernel.previewAtomicBatch([{ targetFile: "src/model.ts", proposedContent: content }]);
        const safe = original.replace("val: Record<string, string>", "val: object")
            .replace("inspectDate<T extends Date>(val: T)", "inspectDate(val: object)")
            .replace("val?: Date", "val?: object").replace("val: Date | null", "val: object | null")
            .replace("id: string", "id: string; newTarget?: object");
        const allowed = await check(safe);
        expect(allowed.safe, allowed.errorText).toBe(true);
        expect(allowed.regressions ?? []).toEqual([]);
        const lost = await check(safe.replace("target?: Date", "target?: object").replace("getTarget(): Date", "getTarget(): object")
            .replace("val: string | null", "val: object").replace("val: object | null", "val: object"));
        expect(lost.regressions?.map(r => r.symbol).sort()).toEqual(["DomEntry", "getTarget", "inspectText", "nullable"]);
    });

    it("credits a new optional object input only beyond the old signature's accepted positions", async () => {
        const original = [
            "export function runTask(id: number): number { return id; }",
            "export function inspect(x?: string): number { return 1; }",
            "export function collect(...args: string[]): number { return args.length; }",
            "export function result(): Record<string, string> { return {}; }",
        ].join("\n");
        const dir = project({ "tsconfig.json": TSCONFIG, "src/task.ts": original });
        const kernel = new NrekiKernel();
        kernel.boot(dir, "project");
        const check = (content: string) => kernel.previewAtomicBatch([{ targetFile: "src/task.ts", proposedContent: content }]);
        for (const opts of ["opts?: unknown", "opts?: object", "opts: object = {}"]) {
            const allowed = await check(original.replace("id: number)", `id: number, ${opts})`));
            expect(allowed.safe, allowed.errorText).toBe(true);
        }
        const changed = original.replace("id: number)", "id: number, opts: object | undefined)")
            .replace("x?: string", "x?: object")
            .replace("...args: string[]", "args: string, opts?: object")
            .replace("result(): Record<string, string>", "result(opts?: object): object");
        const refused = await check(changed);
        expect(refused.regressions?.map(r => r.symbol).sort()).toEqual(["collect", "inspect", "result", "runTask"]);
    });

    it("compares optional metadata in discriminated unions independently of branch order", async () => {
        const failure = "{ ok: false; error: string }";
        const success = "{ ok: true; value: number }";
        const metadata = (branch: string, type: string) => branch.replace(" }", `; meta?: ${type} }`);
        const bothOrders = (name: string, left: string, right: string) =>
            `export type ${name}A = ${left} | ${right};\nexport type ${name}B = ${right} | ${left};\n`;
        const original = bothOrders("New", failure, success) + bothOrders("Existing", failure, metadata(success, "string"));
        const dir = project({ "tsconfig.json": TSCONFIG, "src/result.ts": original });
        const kernel = new NrekiKernel();
        kernel.boot(dir, "project");
        const check = (content: string) => kernel.previewAtomicBatch([{ targetFile: "src/result.ts", proposedContent: content }]);
        const changes = (failureType: string, successType: string) => bothOrders("New", metadata(failure, "unknown"), metadata(success, "string"))
            + bothOrders("Existing", metadata(failure, failureType), metadata(success, successType));
        const safe = await check(changes("unknown", "string"));
        expect(safe.safe, safe.errorText).toBe(true);
        expect(safe.regressions ?? []).toEqual([]);
        const lost = await check(changes("string", "unknown"));
        expect(lost.regressions?.map(r => r.symbol).sort()).toEqual(["ExistingA", "ExistingB"]);
        for (const regression of lost.regressions ?? []) {
            expect(regression.oldType).toContain("meta: string");
            expect(regression.newType).toContain("meta: unknown");
        }
        const reordered = bothOrders("New", metadata(success, "string"), metadata(failure, "unknown"))
            + bothOrders("Existing", metadata(success, "string"), metadata(failure, "unknown"));
        expect((await check(reordered)).safe).toBe(true);
        const renamedTag = changes("string", "unknown").replaceAll("ok:", "succeeded:");
        expect((await check(renamedTag)).regressions?.map(r => r.symbol).sort()).toEqual(["ExistingA", "ExistingB"]);
        const untagged = "export type NewA = { error: string; meta?: unknown } | { value: number; meta?: unknown };";
        expect((await check(untagged)).safe).toBe(true);
    });

    it("an existing exported class: a private helper taking unknown is no contract change; a public member typed unknown is", async () => {
        const REPO = "export class Repo {\n    find(id: string): string { return id; }\n}\n";
        const dir = project({ "tsconfig.json": TSCONFIG, "src/repo.ts": REPO });
        const deps = kernelDeps(dir);
        const helper = "    private clean(raw: unknown): string { return String(raw); }\n";
        const replaceRepo = (body: string) => handleBatchEdit({
            action: "batch_edit", edits: [{ path: "src/repo.ts", symbol: "Repo", new_code: `export class Repo {\n    find(id: string): string { return this.clean(id); }\n${body}}` }],
        }, deps);
        const privateOnly = await replaceRepo(helper);
        expect(privateOnly.isError, textOf(privateOnly)).not.toBe(true);
        expect(read(dir, "src/repo.ts")).toContain("private clean(raw: unknown)");

        const publicRaw = await replaceRepo(helper + "    raw(): unknown { return null; }\n");
        expect(publicRaw.isError).toBe(true);
        expect(textOf(publicRaw)).toContain("Repo");
        expect(read(dir, "src/repo.ts")).not.toContain("raw(): unknown");
    }, 60_000);

    it("well-typed new exports are not alarms: classes (a generic one with private helpers), Record<\"a\" | \"b\", string>, a library generic whose parameters default to any, a library type indexed by any", async () => {
        const dir = project({ ...FAKELIB, "tsconfig.json": TSCONFIG, "src/app.ts": "export const seed = 1;\n" });
        const kernel = new NrekiKernel();
        kernel.boot(dir, "project");
        const result = await kernel.interceptAtomicBatch([{
            targetFile: path.join(dir, "src", "app.ts"),
            proposedContent: [
                "import type { Handler, Query } from \"fakelib\";",
                "export const seed = 1;",
                "export class Repo { find(id: string): { id: string } | null { return id ? { id } : null; } }",
                "export class Cache<T> {",
                "    private store = new Map<string, T>();",
                "    #hits: unknown = 0;",
                "    private clean(raw: unknown): string { return String(raw); }",
                "    get(key: string): T | undefined { return this.store.get(this.clean(key)); }",
                "}",
                "export function query(q: Query): Query { return q; }",
                "export const labels: Record<\"a\" | \"b\", string> = { a: \"A\", b: \"B\" };",
                "export const handler: Handler = (req, res) => { res.json(req.params); };",
                "",
            ].join("\n"),
        }]);
        expect(result.safe, result.errorText).toBe(true);
        expect((result.regressions ?? []).map(r => r.symbol)).toEqual([]);
        await kernel.rollbackAll();
    }, 60_000);

    it("keeps local type-only exports, concrete types named Function, empty class instances and library marker interfaces", async () => {
        const dir = project({
            ...FAKELIB,
            "node_modules/fakelib/index.d.ts": "export interface Marker {}\n",
            "tsconfig.json": TSCONFIG,
            "src/app.ts": "export const seed = 1;\n",
        });
        const kernel = new NrekiKernel();
        kernel.boot(dir, "project");
        const result = await kernel.interceptAtomicBatch([{
            targetFile: path.join(dir, "src/app.ts"),
            proposedContent: [
                "import type { Marker } from 'fakelib';",
                "export const seed = 1;",
                "interface Function { arity: number }",
                "export const fn: Function = { arity: 1 };",
                "export type { Function as Descriptor };",
                "class Token {}",
                "export const token = new Token();",
                "export function marker(): Marker { return {}; }",
            ].join("\n"),
        }]);
        expect(result.safe, result.errorText).toBe(true);
        expect(result.regressions ?? []).toEqual([]);
        await kernel.rollbackAll();
    }, 60_000);

    it("preserves a generic contract when an alias repeats its reference or index value type", async () => {
        const original = [
            "interface Box<T> { value: T }",
            "type Wrapped<T> = Box<T>;",
            "type Dictionary<T> = Record<string, T>;",
            "type Mask<T> = { [K in keyof T]: boolean };",
            "export declare const box: Box<unknown>;",
            "export declare const dict: Record<string, unknown>;",
            "export declare const mask: { active: boolean };",
        ].join("\n");
        const dir = project({ "tsconfig.json": TSCONFIG, "src/app.ts": original });
        const kernel = new NrekiKernel();
        kernel.boot(dir, "project");
        const result = await kernel.interceptAtomicBatch([{
            targetFile: path.join(dir, "src/app.ts"),
            proposedContent: original.replace("box: Box", "box: Wrapped")
                .replace("dict: Record<string, ", "dict: Dictionary<")
                .replace("mask: { active: boolean }", "mask: Mask<{ active: unknown }>"),
        }]);
        expect(result.safe, result.errorText).toBe(true);
        expect(result.regressions ?? []).toEqual([]);
        await kernel.rollbackAll();
    }, 60_000);
});

// ─── Native edits ───────────────────────────────────────────────────

describe("native edits follow the same rules", () => {
    function nativeFixture(original = "export const count: number = 1;\n"): { deps: RouterDependencies } {
        const root = project({
            "tsconfig.json": JSON.stringify({ compilerOptions: { strict: true, skipLibCheck: true, target: "ES2022" }, include: ["*.ts"] }),
            "a.ts": original,
        });
        const engine = new NrekiEngine({ watchPaths: [root], dbPath: path.join(root, ".nreki.db") });
        const nativeSandbox = new AstSandbox();
        cleanups.push(() => { engine.shutdown(); nativeSandbox.shutdown(); });
        const deps = {
            engine, sandbox: nativeSandbox, kernel: new NrekiKernel(), nrekiMode: "project",
            monitor: new TokenMonitor(), circuitBreaker: new CircuitBreaker(root),
        } as unknown as RouterDependencies;
        return { deps };
    }
    const nativeEdit = (file: string, oldText: string, newText: string) => ({ tool_name: "Edit", tool_input: { file_path: file, old_string: oldText, new_string: newText } });

    it("refuses each opaque replacement for getUser's concrete return contract in RAM", async () => {
        const { deps } = nativeFixture(USER);
        for (const type of ["Record<string, unknown>", "{ [key: string]: unknown }", "object", "{}"]) {
            const result = await validateNativeEdit(nativeEdit("a.ts", "getUser(): User", `getUser(): ${type}`), deps);
            expect(result.status, type).toBe("deny");
            expect(result.error).toContain("getUser");
            expect(result.error).not.toContain("_nreki_bypass");
            expect(read(deps.engine.getProjectRoot(), "a.ts")).toBe(USER);
        }
    }, 60_000);

    it("a double cast, a contract widened to object and a new export returning unknown are refused; no bypass is named", async () => {
        const { deps } = nativeFixture();
        for (const cast of ['("1" as unknown as number)', '<number><unknown>"1"']) {
            const result = await validateNativeEdit(nativeEdit("a.ts", "= 1;", `= ${cast};`), deps);
            expect(result.status).toBe("deny");
            expect(result.error).toContain("double cast");
        }

        const widened = await validateNativeEdit(nativeEdit("a.ts", "export const count: number = 1;", "export const count: object = {};"), deps);
        expect(widened.status).toBe("deny");
        expect(widened.error).toContain("count");
        expect(widened.error).not.toContain("allow_type_widening");

        const opaque = await validateNativeEdit(nativeEdit("a.ts", "export const count: number = 1;\n",
            "export const count: number = 1;\nexport function load(): unknown { return count; }\n"), deps);
        expect(opaque.status).toBe("deny");
        expect(opaque.error).toContain("load");
    }, 60_000);

    it("a new Any in a .pyi stub and a new JSDoc {any} in JavaScript are refused natively", async () => {
        const root = project({
            "svc.pyi": "def total(xs: list[int]) -> int: ...\n",
            "a.js": "/** @param {string} x */\nexport function f(x) { return x; }\n",
            "a.ts": "/** @returns {string} */\nexport function f(): string { return 'a'; }\n",
        });
        const deps = { engine: { getProjectRoot: () => root }, sandbox } as unknown as RouterDependencies;
        const stub = await validateNativeEdit(nativeEdit("svc.pyi", "list[int]", "list[Any]"), deps);
        expect(stub.status).toBe("deny");
        expect(stub.error).toContain("explicit 'Any' is forbidden (svc.pyi:1:");
        for (const file of ["a.js", "a.ts"]) {
            const jsdoc = await validateNativeEdit(nativeEdit(file, "{string}", "{any}"), deps);
            expect(jsdoc.status).toBe("deny");
            expect(jsdoc.error).toContain("JSDoc");
        }
        expect(await validateNativeEdit(nativeEdit("a.js", "{string}", "{number}"), deps)).toEqual({ status: "allow" });
    });
});
