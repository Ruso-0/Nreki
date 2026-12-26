/**
 * Cross-system harmony seams (2026-12-05):
 * 1. TypeScript files in projects that have a manifest (`package.json`, `pyproject.toml`,
 *    `go.mod`) and NO `tsconfig.json`/`jsconfig.json`:
 *    - `detectModeAsync()` activates the kernel in `"file"` mode (`implicitJsMode = true`).
 *    - `getSemanticCoverage()` reports `outsideProgram: false` + `unconfiguredTs: true`
 *      so native `Edit`/`Write` runs RAM validation instead of falsely claiming an active
 *      tsconfig excluded the file.
 *    - When a TypeScript file enters `rootNames`, ambient `@types/*` packages load just as
 *      `standaloneContractError` loads them, while pure JS/Python/Go workspaces keep `types: []`.
 *    - The validation banner reports `no tsconfig.json` and never claims `tsc` is redundant.
 * 2. Python `.pyi` type stubs across indexing, navigation, dependency graph, orphan oracle,
 *    syntactic TTRD, standalone contract checking, and `PythonLspSidecar.companionFiles`.
 */
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { detectModeAsync } from "../src/detect-mode.js";
import { NrekiEngine } from "../src/engine.js";
import { ASTParser } from "../src/parser.js";
import { AstSandbox } from "../src/ast-sandbox.js";
import { NrekiKernel } from "../src/kernel/nreki-kernel.js";
import { PythonLspSidecar } from "../src/kernel/backends/python-sidecar.js";
import { TokenMonitor } from "../src/monitor.js";
import { CircuitBreaker } from "../src/circuit-breaker.js";
import { handleBatchEdit } from "../src/handlers/code/edit.js";
import { handleOrphanOracle } from "../src/handlers/navigate.js";
import { validateNativeEdit } from "../src/hooks/native-edit-validator.js";
import { semanticEdit } from "../src/semantic-edit.js";
import { findDefinition } from "../src/ast-navigator.js";
import type { RouterDependencies } from "../src/router.js";
import { defined } from "./defined.js";
import { editingParts } from "./router-parts.js";

const cleanups: Array<() => void> = [];
afterEach(() => {
    for (let clean = cleanups.pop(); clean; clean = cleanups.pop()) clean();
});

let sharedParser: ASTParser;
let sharedSandbox: AstSandbox;
beforeAll(async () => {
    sharedParser = new ASTParser();
    sharedSandbox = new AstSandbox();
    await sharedParser.initialize();
    await sharedSandbox.initialize();
});

function makeProject(files: Record<string, string>): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-harmony-"));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
    for (const [rel, content] of Object.entries(files)) {
        const abs = path.join(dir, rel);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, content, "utf8");
    }
    return dir;
}

async function makeDeps(dir: string): Promise<RouterDependencies> {
    const engine = new NrekiEngine({ watchPaths: [dir], dbPath: path.join(dir, ".nreki.db") });
    const sandbox = new AstSandbox();
    const kernel = new NrekiKernel();
    cleanups.push(() => {
        engine.shutdown();
        sandbox.shutdown();
    });
    return {
        engine,
        sandbox,
        kernel,
        nrekiMode: await detectModeAsync(dir),
        monitor: new TokenMonitor(),
        circuitBreaker: new CircuitBreaker(dir),
    };
}

const textOf = (r: { content: Array<{ text?: string }> }): string =>
    r.content.map(c => c.text ?? "").join("\n");

describe("Seam 1: TypeScript in manifest projects without tsconfig.json", () => {
    it("allows valid native and batch edits with @types/*, checks importers and contracts, and keeps banner honest", async () => {
        const appOriginal = [
            "export interface User { id: number }",
            "export const seed: number = 1;",
            "export function getUser(): User { return { id: seed }; }",
            "export function getMeta(): { ok: boolean } { return { ok: true }; }",
            "",
        ].join("\n");
        const dir = makeProject({
            "package.json": JSON.stringify({ name: "strip-types-app", type: "module" }),
            "node_modules/@types/runtime/index.d.ts": "declare function readUser(): { id: number };\n",
            "app.ts": appOriginal,
            "consumer.ts": 'import { getUser } from "./app.js";\nexport const currentId: number = getUser().id;\n',
        });

        const deps = await makeDeps(dir);
        expect(deps.nrekiMode).toBe("file");

        // Native Edit on an existing TS file without tsconfig.json runs RAM validation instead of refusing.
        const nativeOk = await validateNativeEdit({
            tool_name: "Edit",
            tool_input: { file_path: "app.ts", old_string: "seed: number = 1", new_string: "seed: number = 2" },
        }, deps);
        expect(nativeOk).toEqual({ status: "allow" });
        expect(defined(deps.kernel).getSemanticCoverage(path.join(dir, "app.ts"))).toMatchObject({
            backend: "typescript",
            outsideProgram: false,
            unconfiguredTs: true,
        });

        // Native Edit breaking a direct importer is caught by cross-file TS checking.
        const nativeBreakImporter = await validateNativeEdit({
            tool_name: "Edit",
            tool_input: {
                file_path: "app.ts",
                old_string: "getUser(): User",
                new_string: "getUser(): Record<string, unknown>",
            },
        }, deps);
        expect(nativeBreakImporter.status).toBe("deny");
        expect(nativeBreakImporter.error).toContain("consumer.ts");

        // Native Edit weakening an unimported export's contract (still compiles) is caught by TTRD.
        const nativeWeak = await validateNativeEdit({
            tool_name: "Edit",
            tool_input: {
                file_path: "app.ts",
                old_string: "getMeta(): { ok: boolean }",
                new_string: "getMeta(): Record<string, unknown>",
            },
        }, deps);
        expect(nativeWeak.status).toBe("deny");
        expect(nativeWeak.error).toContain("getMeta");

        // Batch edit resolves ambient @types/* (`readUser`) even after kernel booted with empty roots.
        const batchOk = await handleBatchEdit({
            action: "batch_edit",
            edits: [{
                path: "app.ts",
                symbol: "getUser",
                mode: "insert_after",
                new_code: "export function lookup() { return readUser(); }",
            }],
        }, deps);
        expect(batchOk.isError, textOf(batchOk)).not.toBe(true);
        expect(textOf(batchOk)).toContain("no tsconfig.json");
        expect(textOf(batchOk)).not.toContain("Re-running tsc is redundant");
        expect(fs.readFileSync(path.join(dir, "app.ts"), "utf8")).toContain("export function lookup()");

        // Breaking a direct importer (`consumer.ts` expects `id: number`) is caught in RAM.
        const breakConsumer = await handleBatchEdit({
            action: "batch_edit",
            edits: [
                { path: "app.ts", symbol: "User", mode: "patch", search_text: "id: number", replace_text: "label: string" },
                { path: "app.ts", symbol: "getUser", mode: "patch", search_text: "id: seed", replace_text: 'label: "x"' },
            ],
        }, deps);
        expect(breakConsumer.isError).toBe(true);
        expect(textOf(breakConsumer)).toContain("consumer.ts");
        expect(fs.readFileSync(path.join(dir, "app.ts"), "utf8")).toContain("id: number");
    }, 60_000);

    it("keeps compilerOptions.types empty when only plain JavaScript files are checked", async () => {
        const dir = makeProject({
            "package.json": "{}",
            "entry.js": "export const count = 1;\n",
        });
        const kernel = new NrekiKernel();
        kernel.boot(dir, "file");
        const preview = await kernel.previewAtomicBatch([{
            targetFile: path.join(dir, "entry.js"),
            proposedContent: "export const count = 2;\n",
            baseContent: "export const count = 1;\n",
        }]);
        expect(preview.safe, preview.errorText).toBe(true);
        expect(kernel.getProgram()?.getCompilerOptions().types).toEqual([]);
    });
});

describe("Seam 2: Python .pyi stubs across navigation, graph, sidecar and TTRD", () => {
    it("indexes .pyi for fastGrep and findDefinition, preserves .py import priority, forwards stub dependents, and skips stubs in orphan_oracle", async () => {
        const dir = makeProject({
            "pyproject.toml": '[project]\nname = "demo"\n',
            "svc.py": "def total(xs):\n    return sum(xs)\n",
            "svc.pyi": "def total(xs: list[int]) -> int: ...\n",
            "native_ext.pyi": "def fast_hash(payload: bytes) -> str: ...\n",
            "main.py": "from svc import total\nfrom native_ext import fast_hash\n\nprint(total([1, 2]), fast_hash(b'x'))\n",
        });

        const deps = await makeDeps(dir);
        await deps.engine.initialize();
        await deps.engine.indexDirectory(dir);

        // fastGrep and AST findDefinition both see .pyi symbols.
        const grepStub = await deps.engine.fastGrep("fast_hash");
        expect(grepStub.map(h => path.basename(h.path))).toContain("native_ext.pyi");

        const defs = await findDefinition(dir, sharedParser, "fast_hash", "function", deps.engine);
        expect(defs.map(d => path.basename(d.filePath))).toContain("native_ext.pyi");

        // Companion .pyi never overwrites .py in import resolution, yet findDependents("svc.pyi") inherits main.py.
        expect(await deps.engine.findDependents("svc.py")).toEqual(["main.py"]);
        expect(await deps.engine.findDependents("svc.pyi")).toEqual(["main.py"]);
        expect(await deps.engine.findDependents("native_ext.pyi")).toEqual(["main.py"]);

        // Companion .py <-> .pyi pairing in PythonLspSidecar.
        const sidecar = new PythonLspSidecar(dir);
        expect(sidecar.companionFiles(path.join(dir, "svc.pyi"))).toEqual([
            path.join(dir, "svc.py").replace(/\\/g, "/"),
        ]);
        expect(sidecar.companionFiles(path.join(dir, "svc.py"))).toEqual([
            path.join(dir, "svc.pyi").replace(/\\/g, "/"),
        ]);
        expect(sidecar.companionFiles(path.join(dir, "native_ext.pyi"))).toEqual([]);

        // orphan_oracle never flags .pyi stubs as dead code, even unreferenced ones.
        fs.writeFileSync(path.join(dir, "extra_types.pyi"), "def helper(x: int) -> int: ...\n", "utf8");
        deps.engine.invalidateCachedGraph();
        const orphans = await handleOrphanOracle({ action: "orphan_oracle" }, deps);
        expect(textOf(orphans)).not.toContain(".pyi");
    });

    it("refuses stripping parameter or return annotations from .pyi stubs on batch, standalone and native paths", async () => {
        const stub = "def total(xs: list[int]) -> int: ...\n";
        const pyDir = makeProject({
            "pyproject.toml": '[project]\nname = "demo"\n',
            "svc.pyi": stub,
        });
        const deps = await makeDeps(pyDir);

        // Kernel path (handleBatchEdit): stripping return annotation `-> int` is refused.
        const lostReturn = await handleBatchEdit({
            action: "batch_edit",
            edits: [{ path: "svc.pyi", symbol: "total", new_code: "def total(xs: list[int]): ..." }],
        }, deps);
        expect(lostReturn.isError).toBe(true);
        expect(textOf(lostReturn)).toContain("total");
        expect(fs.readFileSync(path.join(pyDir, "svc.pyi"), "utf8")).toBe(stub);

        // Kernel path: stripping parameter annotation `xs: list[int]` -> `xs` is refused.
        const lostParams = await handleBatchEdit({
            action: "batch_edit",
            edits: [{ path: "svc.pyi", symbol: "total", new_code: "def total(xs) -> int: ..." }],
        }, deps);
        expect(lostParams.isError).toBe(true);
        expect(fs.readFileSync(path.join(pyDir, "svc.pyi"), "utf8")).toBe(stub);

        // Concrete type update in .pyi still succeeds.
        const concrete = await handleBatchEdit({
            action: "batch_edit",
            edits: [{ path: "svc.pyi", symbol: "total", new_code: "def total(xs: tuple[int, ...]) -> int: ..." }],
        }, deps);
        expect(concrete.isError, textOf(concrete)).not.toBe(true);

        // Standalone path (no pyproject.toml / no kernel): semanticEdit and validateNativeEdit also refuse.
        const bareDir = makeProject({ "svc.pyi": stub });
        const single = await semanticEdit(
            path.join(bareDir, "svc.pyi"),
            "total",
            "def total(xs: list[int]): ...",
            sharedParser,
            sharedSandbox,
            bareDir,
        );
        expect(single.success).toBe(false);
        expect(single.error).toContain("total");
        expect(fs.readFileSync(path.join(bareDir, "svc.pyi"), "utf8")).toBe(stub);

        const bareDeps = editingParts(bareDir, { parser: sharedParser, sandbox: sharedSandbox }, {}, { nrekiMode: "syntax" });
        const nativeStrip = await validateNativeEdit({
            tool_name: "Edit",
            tool_input: { file_path: "svc.pyi", old_string: " -> int", new_string: "" },
        }, bareDeps);
        expect(nativeStrip.status).toBe("deny");
        expect(nativeStrip.error).toContain("total");
    });
});
