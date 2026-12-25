/**
 * Audit 2026-12-04 M1, as the user decided it: no new explicit `any` and no
 * weakened type contract, in edit/batch_edit as in native edits, refused in RAM
 * before anything is written. Native edits were refused for both; edit and
 * batch_edit wrote them and only warned about the contract afterwards.
 * `unknown` as an input in new code stays allowed. Since 2026-12-05 there is
 * no bypass: widening an existing contract to `unknown` is refused like a
 * widening to `any`, and the refusal names no way around it (an agent copies
 * the one it is shown). TTRD judges what the edit wrote, not a library's own
 * types, and Go's `[T any]` constraint is not an injected any.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NrekiKernel } from "../src/kernel/nreki-kernel.js";
import { NrekiEngine } from "../src/engine.js";
import { handleBatchEdit } from "../src/handlers/code/edit.js";
import { processKernelResult } from "../src/handlers/code/kernel-bridge.js";
import { ASTParser } from "../src/parser.js";
import { AstSandbox } from "../src/ast-sandbox.js";
import { TokenMonitor } from "../src/monitor.js";
import { CircuitBreaker } from "../src/circuit-breaker.js";
import { batchSemanticEdit, semanticEdit } from "../src/semantic-edit.js";
import { findNewAny, findNewExplicitAny } from "../src/utils/any-guard.js";
import { detectSignatureRegression, extractRawSignatures } from "../src/kernel/ttrd.js";
import { validateNativeEdit } from "../src/hooks/native-edit-validator.js";
import type { NrekiInterceptResult } from "../src/kernel/types.js";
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
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-m1-"));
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

function kernelDeps(dir: string): RouterDependencies {
    const kernel = new NrekiKernel();
    kernel.boot(dir, "project");
    return {
        engine: {
            initialize: async () => {},
            getProjectRoot: () => dir,
            getParser: () => parser,
            expectInternalEdit: () => {},
            cancelInternalEdit: () => {},
            invalidateCachedGraph: () => {},
            logUsage: () => {},
            findDependents: async () => [],
            getDependencyGraph: async () => ({ importedBy: new Map(), inDegree: new Map(), tiers: new Map() }),
        },
        sandbox,
        kernel,
        nrekiMode: "project",
    } as unknown as RouterDependencies;
}

// ─── The guard ──────────────────────────────────────────────────────

describe("M1: the any guard shared by every edit path", () => {
    it("TypeScript: only an any type keyword the edit adds counts", () => {
        const legacy = "export function a(x: any) { return x; }\n";
        expect(findNewExplicitAny("a.ts", legacy, legacy + "export const b = 1;\n")).toBeNull();
        expect(findNewExplicitAny("a.ts", legacy, legacy + "export const c = (1 as any) + 1;\n")).toMatchObject({ line: 2 });
        expect(findNewExplicitAny("a.tsx", "", "export const Box = (p: { v: any }) => null;\n")).toMatchObject({ line: 1 });
        // Moved, not added.
        expect(findNewExplicitAny("a.ts", legacy + "export const k = 1;\n", "export const k = 1;\n" + legacy)).toBeNull();
        const benign = [
            "export const p = Promise.any([Promise.resolve(1)]);",
            "export const s = \"any\";",
            "// any value works here",
            "export const o = { any: 1 };",
            "export const z = { any: () => 1 }.any();",
        ].join("\n");
        expect(findNewExplicitAny("a.ts", "", benign)).toBeNull();
        expect(findNewExplicitAny("a.js", "", "/** @type {any} */\nexport const j = 1;\n")).toBeNull();
    });

    it("Python: a new Any counts, nested or qualified; imports, any(), strings and comments do not", async () => {
        const legacy = "from typing import Any\n\ndef old(x: Any) -> int:\n    return 1\n";
        const benign = legacy + "def new(xs: list[int]) -> bool:\n    \"\"\"Any value.\"\"\"\n    return any(xs)  # Any\n";
        expect(await findNewAny("m.py", legacy, benign, sandbox)).toBeNull();
        expect(await findNewAny("m.py", "", "from typing import Any\n", sandbox)).toBeNull();
        expect(await findNewAny("m.py", legacy, legacy + "def g() -> Any:\n    return 1\n", sandbox))
            .toMatchObject({ language: "python", line: 5 });
        expect(await findNewAny("m.py", legacy, legacy + "def h(d: dict[str, Any]) -> None:\n    return None\n", sandbox))
            .toMatchObject({ language: "python", line: 5 });
        expect(await findNewAny("m.py", "", "import typing\n\ndef k(x: typing.Any) -> None:\n    return None\n", sandbox))
            .toMatchObject({ language: "python", line: 3 });
    });
});

// ─── edit / batch_edit, before the kernel ───────────────────────────

describe("M1: edit and batch_edit refuse a new any before writing", () => {
    it("semanticEdit: `as any` is refused; a file with a legacy any stays editable", async () => {
        const original = "export function a(x: any) { return x; }\nexport function b(): number { return 2; }\n";
        const dir = project({ "a.ts": original });
        const file = path.join(dir, "a.ts");

        const blocked = await semanticEdit(file, "b", "export function b(): number { return (\"2\" as any) * 1; }", parser, sandbox, dir);
        expect(blocked.success).toBe(false);
        expect(blocked.error).toContain("explicit 'any' type is forbidden (a.ts:2:");
        expect(read(dir, "a.ts")).toBe(original);

        const ok = await semanticEdit(file, "b", "export function b(): number { return 3; }", parser, sandbox, dir);
        expect(ok.success, ok.error).toBe(true);
    });

    it("batchSemanticEdit: a new any in one file aborts the whole batch; catch (err: unknown) passes", async () => {
        const dir = project({
            "a.ts": "export function a(): number { return 1; }\n",
            "b.ts": "export function b(): string { return \"b\"; }\n",
        });
        const blocked = await batchSemanticEdit([
            { path: "a.ts", symbol: "a", new_code: "export function a(): number { return 2; }" },
            { path: "b.ts", symbol: "b", new_code: "export function b(v: any): string { return String(v); }" },
        ], parser, sandbox, dir);
        expect(blocked.success).toBe(false);
        expect(blocked.error).toContain("TRANSACTION ABORTED");
        expect(blocked.error).toContain("explicit 'any' type is forbidden (b.ts:1:");
        expect(read(dir, "a.ts")).toContain("return 1");

        const ok = await batchSemanticEdit([{
            path: "a.ts", symbol: "a",
            new_code: "export function a(): number {\n    try { return JSON.stringify({}).length; } catch (err: unknown) { return err instanceof Error ? -1 : -2; }\n}",
        }], parser, sandbox, dir);
        expect(ok.success, ok.error).toBe(true);
    });

    // The parameters of a JSDoc `function(...)` have no name: asking for it stopped every edit of the file.
    it.each(["edit", "batch_edit"])("%s: a file with a JSDoc function type stays editable, and a new one with {*} is refused", async (tool) => {
        const original = "/** @returns {function(*, *): void} */\nexport function a() { return () => {}; }\n\nexport function b() {\n    return 2;\n}\n";
        const dir = project({ "a.js": original });
        const patch = (search: string, replace: string) => tool === "edit"
            ? semanticEdit(path.join(dir, "a.js"), "b", undefined, parser, sandbox, dir, "patch", false, search, replace)
            : batchSemanticEdit([{ path: "a.js", symbol: "b", mode: "patch", search_text: search, replace_text: replace }], parser, sandbox, dir);

        const blocked = await patch("return 2;", "/** @type {function(*): void} */\n    const log = () => {};\n    return log;");
        expect(blocked.success).toBe(false);
        expect(blocked.error).toContain("a JSDoc 'any' type is forbidden (a.js:5:");
        expect(read(dir, "a.js")).toBe(original);

        const ok = await patch("return 2;", "return 3;");
        expect(ok.success, ok.error).toBe(true);
        expect(read(dir, "a.js")).toBe(original.replace("return 2;", "return 3;"));
    });

    it("batchSemanticEdit: a new Python Any is refused", async () => {
        const dir = project({ "svc.py": "def total(xs: list[int]) -> int:\n    return sum(xs)\n" });
        const blocked = await batchSemanticEdit([
            { path: "svc.py", symbol: "total", new_code: "def total(xs: list[Any]) -> int:\n    return sum(xs)" },
        ], parser, sandbox, dir);
        expect(blocked.success).toBe(false);
        expect(blocked.error).toContain("explicit 'Any' is forbidden (svc.py:1:");
        expect(read(dir, "svc.py")).toContain("list[int]");
    });
});

// ─── TTRD through the kernel ────────────────────────────────────────

describe("M1: a weakened contract is refused in RAM (kernel, project mode)", () => {
    it("an existing contract widened to unknown is refused, bypass or not, and the refusal names no bypass", async () => {
        const dir = project({ "tsconfig.json": TSCONFIG, "src/user.ts": USER });
        const deps = kernelDeps(dir);
        const widen = { path: "src/user.ts", symbol: "getUser", new_code: "export function getUser(): unknown { return { name: \"a\" }; }" };

        for (const bypass of [undefined, "allow_type_widening"]) {
            const blocked = await handleBatchEdit({ action: "batch_edit", edits: [widen], _nreki_bypass: bypass }, deps);
            expect(blocked.isError, bypass).toBe(true);
            expect(textOf(blocked)).toContain("getUser");
            expect(textOf(blocked)).not.toContain("allow_type_widening");
            expect(textOf(blocked)).not.toContain("_nreki_bypass");
            expect(read(dir, "src/user.ts")).toBe(USER);
        }
    });

    it("an any inferred into an existing contract is refused, bypass or not", async () => {
        const dir = project({ "tsconfig.json": TSCONFIG, "src/user.ts": USER });
        const deps = kernelDeps(dir);
        const inferred = { path: "src/user.ts", symbol: "getUser", new_code: "export function getUser() { return JSON.parse(\"{}\"); }" };
        for (const bypass of [undefined, "allow_type_widening"]) {
            const r = await handleBatchEdit({ action: "batch_edit", edits: [inferred], _nreki_bypass: bypass }, deps);
            expect(r.isError, bypass).toBe(true);
            expect(textOf(r)).toContain("getUser");
            expect(read(dir, "src/user.ts")).toBe(USER);
        }
    });

    it("new code with unknown goes through: a new parser export and catch (err: unknown)", async () => {
        const dir = project({ "tsconfig.json": TSCONFIG, "src/user.ts": USER });
        const deps = kernelDeps(dir);
        const r = await handleBatchEdit({
            action: "batch_edit", edits: [{
                path: "src/user.ts", symbol: "getUser", mode: "insert_after",
                new_code: [
                    "export function parseUser(raw: unknown): User | null {",
                    "    if (typeof raw === \"object\" && raw !== null && \"name\" in raw && typeof raw.name === \"string\") return { name: raw.name };",
                    "    return null;",
                    "}",
                    "export function safeLength(text: string): number {",
                    "    try { return JSON.stringify(text).length; } catch (err: unknown) { return err instanceof Error ? -1 : -2; }",
                    "}",
                ].join("\n"),
            }],
        }, deps);
        expect(r.isError, textOf(r)).not.toBe(true);
        expect(read(dir, "src/user.ts")).toContain("parseUser(raw: unknown)");
    });

    it("a new export typed any by inference is refused", async () => {
        const dir = project({ "tsconfig.json": TSCONFIG, "src/user.ts": USER });
        const deps = kernelDeps(dir);
        const r = await handleBatchEdit({
            action: "batch_edit", edits: [{ path: "src/user.ts", symbol: "getUser", mode: "insert_after", new_code: "export const settings = JSON.parse(\"{}\");" }],
        }, deps);
        expect(r.isError).toBe(true);
        expect(textOf(r)).toContain("settings");
        expect(read(dir, "src/user.ts")).toBe(USER);
    });
});

describe("M1: TTRD judges what the edit wrote", () => {
    it("a value of a library type that holds any is not a regression; a value that is any is", async () => {
        const dir = project({
            "tsconfig.json": TSCONFIG,
            "node_modules/fakelib/package.json": JSON.stringify({ name: "fakelib", version: "1.0.0", types: "index.d.ts" }),
            "node_modules/fakelib/index.d.ts": [
                "export interface Router { use(...handlers: any[]): this; locals: Record<string, any>; }",
                "export declare function makeRouter(): Router;",
                "export declare function makeLoose(): any;",
            ].join("\n"),
            "src/app.ts": "export const seed = 1;\n",
        });
        const kernel = new NrekiKernel();
        kernel.boot(dir, "project");
        const result = await kernel.interceptAtomicBatch([{
            targetFile: path.join(dir, "src", "app.ts"),
            proposedContent: "import { makeLoose, makeRouter } from \"fakelib\";\nexport const seed = 1;\nexport const router = makeRouter();\nexport const loose = makeLoose();\n",
        }]);
        expect(result.safe, result.errorText).toBe(true);
        expect((result.regressions ?? []).map(r => r.symbol)).toEqual(["loose"]);
        await kernel.rollbackAll();
    });

    it("Go: a type parameter constrained by any is not an injected any", () => {
        expect(detectSignatureRegression("func Map(xs []int) []int", "func Map[T any](xs []T) []T", ".go").isRegression).toBe(false);
        expect(detectSignatureRegression("func Load(path string) Config", "func Load(path any) Config", ".go").isRegression).toBe(true);
        expect(detectSignatureRegression("func Keys(m map[string]int) []string", "func Keys[K comparable, V any](m map[K]V) []K", ".go").isRegression).toBe(false);
        expect(detectSignatureRegression("func Map[T any](xs []T) []T", "func Map[T any](xs []any) []any", ".go").isRegression).toBe(true);
    });

    it("Go: interface{} before ')' or a space is an injected any", () => {
        expect(detectSignatureRegression("func Put(v string) error", "func Put(v interface{}) error", ".go").isRegression).toBe(true);
        expect(detectSignatureRegression("func Put(v string) error", "func Put(v string) interface{ }", ".go").isRegression).toBe(true);
        expect(detectSignatureRegression("func Abs(v int) int", "func Abs[T interface{ ~int }](v T) T", ".go").isRegression).toBe(false);
    });

    it("Go: generic functions are extracted, so their signatures are checked", () => {
        const sigs = extractRawSignatures("func Map[T any](xs []T) []T {\n}\nfunc Sum[S ~[]E, E any](s S) E {\n}\n", ".go");
        expect(sigs.get("Map")).toBe("func Map[T any](xs []T) []T");
        expect(sigs.get("Sum")).toBe("func Sum[S ~[]E, E any](s S) E");
    });
});

describe("M1: processKernelResult refuses a TTRD warning before the commit", () => {
    it("a Python/Go signature weakened in the kernel's check is not written", async () => {
        const dir = project({ "svc.py": "def total(xs: list[int]) -> int:\n    return sum(xs)\n" });
        const kernel = {
            rollbackAll: vi.fn(async () => undefined),
            commitToDisk: vi.fn(async () => undefined),
            resolvePosixPath: (f: string) => f,
            getStagedWrites: () => [],
        };
        const deps = { kernel, engine: { getProjectRoot: () => dir } } as unknown as RouterDependencies;
        const result: NrekiInterceptResult = {
            safe: true, exitCode: 0,
            warnings: ["[⚠️ TTRD WARNING] Type degradation detected in svc.py::total().\n  Reason: Injected toxic untyped 'Any'\n  Old: `def total(xs: list[int]) -> int:`\n  New: `def total(xs: list[Any]) -> int:`"],
        };
        const r = await processKernelResult(result, [path.join(dir, "svc.py")], deps, "## Batch Edit: BLOCKED BY NREKI (Layer 2)\n\n");
        expect(r.committed).toBe(false);
        expect(kernel.commitToDisk).not.toHaveBeenCalled();
        expect(kernel.rollbackAll).toHaveBeenCalled();
        expect(textOf(r.response!)).toContain("TTRD WARNING");
    });
});

// ─── Native edits ───────────────────────────────────────────────────

describe("M1: native edits follow the same rules", () => {
    function nativeFixture(): { root: string; deps: RouterDependencies } {
        const root = project({
            "tsconfig.json": JSON.stringify({ compilerOptions: { strict: true, skipLibCheck: true, target: "ES2022" }, include: ["*.ts"] }),
            "a.ts": "export const count: number = 1;\n",
        });
        const engine = new NrekiEngine({ watchPaths: [root], dbPath: path.join(root, ".nreki.db") });
        const nativeSandbox = new AstSandbox();
        cleanups.push(() => { engine.shutdown(); nativeSandbox.shutdown(); });
        const deps = {
            engine, sandbox: nativeSandbox, kernel: new NrekiKernel(), nrekiMode: "project",
            monitor: new TokenMonitor(), circuitBreaker: new CircuitBreaker(root),
        } as unknown as RouterDependencies;
        return { root, deps };
    }
    const nativeEdit = (oldText: string, newText: string) => ({ tool_name: "Edit", tool_input: { file_path: "a.ts", old_string: oldText, new_string: newText } });

    it("a new export taking unknown is allowed; widening an existing contract to unknown is refused and names no bypass", async () => {
        const { deps } = nativeFixture();
        const added = await validateNativeEdit(nativeEdit(
            "export const count: number = 1;\n",
            "export const count: number = 1;\nexport function parseCount(raw: unknown): number { return typeof raw === \"number\" ? raw : 0; }\n",
        ), deps);
        expect(added).toEqual({ status: "allow" });

        const widened = await validateNativeEdit(nativeEdit("export const count: number = 1;", "export const count: unknown = 1;"), deps);
        expect(widened.status).toBe("deny");
        expect(widened.error).toContain("count");
        expect(widened.error).not.toContain("allow_type_widening");
    }, 60_000);

    it("a new Python Any is refused natively too", async () => {
        const root = project({ "svc.py": "def total(xs: list[int]) -> int:\n    return sum(xs)\n" });
        const deps = { engine: { getProjectRoot: () => root }, sandbox } as unknown as RouterDependencies;
        const r = await validateNativeEdit({
            tool_name: "Edit", tool_input: { file_path: "svc.py", old_string: "list[int]", new_string: "list[Any]" },
        }, deps);
        expect(r.status).toBe("deny");
        expect(r.error).toContain("explicit 'Any' is forbidden (svc.py:1:");
    });
});
