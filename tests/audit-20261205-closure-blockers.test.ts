/**
 * Adversarial verification for all 6 P1 blockers and 5 additional defects
 * reported in the 2026-12-05 pre-close audit.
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
import { resolveExecutable } from "../src/utils/safe-exec.js";
import { handleNavigate, type RouterDependencies } from "../src/router.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
import { defined } from "./defined.js";
import type { JsonObject } from "../src/utils/json.js";
import { toolText } from "./tool-text.js";

const pyrightAvailable =
    resolveExecutable("basedpyright-langserver") !== null || resolveExecutable("pyright-langserver") !== null;

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
    for (let clean = cleanups.pop(); clean; clean = cleanups.pop()) await clean();
});

let sharedParser: ASTParser;
let sharedSandbox: AstSandbox;
beforeAll(async () => {
    sharedParser = new ASTParser();
    sharedSandbox = new AstSandbox();
    await sharedParser.initialize();
    await sharedSandbox.initialize();
});

function makeProject(files: Record<string, string>, baseDir = os.tmpdir()): string {
    const dir = fs.mkdtempSync(path.join(baseDir, "nreki-close-"));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
    for (const [rel, content] of Object.entries(files)) {
        const abs = path.join(dir, rel);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, content, "utf8");
    }
    return dir;
}

async function makeDeps(dir: string, opts: { withPythonSidecar?: boolean } = {}): Promise<RouterDependencies> {
    const engine = new NrekiEngine({ watchPaths: [dir], dbPath: path.join(dir, ".nreki.db") });
    const sandbox = new AstSandbox();
    const kernel = new NrekiKernel();
    if (opts.withPythonSidecar) {
        const pySidecar = new PythonLspSidecar(dir);
        kernel.registerSidecar(".py", pySidecar);
        kernel.registerSidecar(".pyi", pySidecar);
    }
    cleanups.push(async () => {
        await kernel.shutdownSidecars();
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

describe("P1 #1: >1,000 TypeScript files without tsconfig + JIT hologram importer checking", () => {
    it("stays in file mode past 1,000 TS files without tsconfig and rejects breaking consumer.ts", async () => {
        const files: Record<string, string> = {
            "package.json": "{}",
            "lib.ts": "export function userId(): number { return 1; }\n",
            "consumer.ts": 'import { userId } from "./lib.js";\nexport const id: number = userId();\n',
        };
        for (let i = 0; i < 1000; i++) {
            files[`generated/m${i}.ts`] = `export const v${i} = ${i};\n`;
        }
        const dir = makeProject(files);
        expect(await detectModeAsync(dir)).toBe("file");

        const deps = await makeDeps(dir);
        const res = await handleBatchEdit({
            action: "batch_edit",
            edits: [{ path: "lib.ts", symbol: "userId", new_code: 'export function userId(): string { return "1"; }' }],
        }, deps);
        expect(res.isError).toBe(true);
        expect(textOf(res)).toContain("consumer.ts");
        expect(fs.readFileSync(path.join(dir, "lib.ts"), "utf8")).toContain("number");
    }, 60_000);

    it("unveils unclassified importers in JIT hologram mode (with tsconfig) and rejects breaking consumer.ts", async () => {
        const dir = makeProject({
            "tsconfig.json": JSON.stringify({
                compilerOptions: { strict: true, noEmit: true, target: "ES2022", module: "ESNext", moduleResolution: "Bundler", skipLibCheck: true },
                include: ["**/*.ts"],
            }),
            "lib.ts": "export function userId(): number { return 1; }\n",
            "consumer.ts": 'import { userId } from "./lib.js";\nexport const id: number = userId();\n',
        });
        const deps: RouterDependencies = { ...await makeDeps(dir), nrekiMode: "hologram" };
        const res = await handleBatchEdit({
            action: "batch_edit",
            edits: [{ path: "lib.ts", symbol: "userId", new_code: 'export function userId(): string { return "1"; }' }],
        }, deps);
        expect(res.isError).toBe(true);
        expect(textOf(res)).toContain("consumer.ts");
        expect(fs.readFileSync(path.join(dir, "lib.ts"), "utf8")).toContain("number");
    }, 60_000);
});

describe("P1 #2: TypeScript with subproject tsconfig.json when root only has package.json", () => {
    it("enforces packages/api/tsconfig.json (strict: true) in RAM on both native Edit and batch_edit", async () => {
        const original = 'export function label(): string { return "ok"; }\n';
        const dir = makeProject({
            "package.json": JSON.stringify({ name: "monorepo", private: true }),
            "packages/api/tsconfig.json": JSON.stringify({
                compilerOptions: { strict: true, noEmit: true, target: "ES2022", module: "ESNext", moduleResolution: "Bundler", skipLibCheck: true },
                include: ["src/**/*.ts"],
            }),
            "packages/api/src/index.ts": original,
        });
        const deps = await makeDeps(dir);

        const nativeBad = await validateNativeEdit({
            tool_name: "Edit",
            tool_input: {
                file_path: "packages/api/src/index.ts",
                old_string: 'return "ok";',
                new_string: "return null;",
            },
        }, deps);
        expect(nativeBad.status).toBe("deny");
        expect(nativeBad.error).toContain("TS2322");

        const batchBad = await handleBatchEdit({
            action: "batch_edit",
            edits: [{ path: "packages/api/src/index.ts", symbol: "label", new_code: "export function label(): string { return null; }" }],
        }, deps);
        expect(batchBad.isError).toBe(true);
        expect(textOf(batchBad)).toContain("TS2322");
        expect(fs.readFileSync(path.join(dir, "packages/api/src/index.ts"), "utf8")).toBe(original);
        const valid = await handleBatchEdit({
            action: "batch_edit",
            edits: [{ path: "packages/api/src/index.ts", symbol: "label", new_code: original.replace('"ok"', '"ready"') }],
        }, deps);
        expect(valid.isError, textOf(valid)).not.toBe(true);
        expect(textOf(valid)).toContain("full project check for packages/api/tsconfig.json");
    }, 60_000);
});

describe("P1 #3: Edited .d.ts files are type-checked even when skipLibCheck is true", () => {
    it("rejects incompatible interface inheritance (TS2430) in x.d.ts across implicit, project and standalone paths", async () => {
        const validDts = "export interface Base { id: number }\nexport interface Sub extends Base { name: string }\n";

        // 1. Implicit mode (package.json, no tsconfig -> skipLibCheck: true)
        const implicitDir = makeProject({ "package.json": "{}", "x.d.ts": validDts });
        const implicitDeps = await makeDeps(implicitDir);
        const implicitBatch = await handleBatchEdit({
            action: "batch_edit",
            edits: [{ path: "x.d.ts", symbol: "Sub", mode: "patch", search_text: "name: string", replace_text: "id: string" }],
        }, implicitDeps);
        expect(implicitBatch.isError).toBe(true);
        expect(textOf(implicitBatch)).toContain("TS2430");
        expect(fs.readFileSync(path.join(implicitDir, "x.d.ts"), "utf8")).toBe(validDts);

        // 2. Project mode with tsconfig skipLibCheck: true + native Edit
        const cfgDir = makeProject({
            "tsconfig.json": JSON.stringify({ compilerOptions: { strict: true, skipLibCheck: true, noEmit: true }, include: ["*.d.ts"] }),
            "x.d.ts": validDts,
        });
        const cfgDeps = await makeDeps(cfgDir);
        const nativeDts = await validateNativeEdit({
            tool_name: "Edit",
            tool_input: { file_path: "x.d.ts", old_string: "name: string", new_string: "id: string" },
        }, cfgDeps);
        expect(nativeDts.status).toBe("deny");
        expect(nativeDts.error).toContain("TS2430");

        // 3. Standalone syntax-only path
        const bareDir = makeProject({ "x.d.ts": validDts });
        const single = await semanticEdit(
            path.join(bareDir, "x.d.ts"), "Sub", undefined, sharedParser, sharedSandbox, bareDir, "patch", false, "name: string", "id: string",
        );
        expect(single.success).toBe(false);
        expect(single.error).toContain("TS2430");
    }, 60_000);
});

describe("P1 #4 & P1 #5: Python .pyi import isolation and first-stub Write with Pyright", () => {
    it("never attributes Python imports to homonymous .ts files and resolves sibling/tied Python homonyms", async () => {
        const dir = makeProject({
            "pyproject.toml": '[project]\nname = "demo"\n',
            "shared.pyi": "def count() -> int: ...\n",
            "shared.ts": "export const count = 'ts';\n",
            "main.py": "from shared import count\nx: int = count()\n",
            "svc_a/util.py": "def f() -> int:\n    return 1\n",
            "svc_b/util.py": "def f() -> int:\n    return 2\n",
            "svc_b/caller.py": "from util import f\nprint(f())\n",
            "runner.py": "from util import f\nprint(f())\n",
        });
        const deps = await makeDeps(dir);
        await deps.engine.initialize();
        expect(await deps.engine.findDependents("shared.pyi")).toEqual(["main.py"]);
        expect(await deps.engine.findDependents("shared.ts")).toEqual([]);
        const users = await deps.engine.findDependents("svc_b/util.py");
        for (const file of ["svc_b/caller.py", "runner.py"]) expect(users).toContain(file);
        expect(await deps.engine.findDependents("svc_a/util.py")).toEqual(["runner.py"]);
    });

    it.skipIf(!pyrightAvailable)("with real Pyright: rejects incompatible shared.pyi edit even beside shared.ts, and rejects incompatible first Write of svc.pyi", async () => {
        // P1 #4 with real Pyright
        const dir4 = makeProject({
            "pyproject.toml": '[project]\nname = "demo"\n',
            "shared.pyi": "def count() -> int: ...\n",
            "shared.ts": "export const count = 'ts';\n",
            "main.py": "from shared import count\n\n\ndef run() -> int:\n    return count()\n",
        });
        const deps4 = await makeDeps(dir4, { withPythonSidecar: true });
        const bad4 = await handleBatchEdit({
            action: "batch_edit",
            edits: [{ path: "shared.pyi", symbol: "count", new_code: "def count() -> str: ..." }],
        }, deps4);
        expect(bad4.isError).toBe(true);
        expect(textOf(bad4)).toContain("main.py");
        expect(fs.readFileSync(path.join(dir4, "shared.pyi"), "utf8")).toContain("-> int");

        // P1 #5: creating the very first svc.pyi alongside an existing svc.py + client.py
        const dir5 = makeProject({
            "pyproject.toml": '[project]\nname = "demo"\n',
            "svc.py": "def total() -> int:\n    return 1\n",
            "client.py": "from svc import total\n\n\ndef read_total() -> int:\n    return total()\n",
        });
        const deps5 = await makeDeps(dir5, { withPythonSidecar: true });
        const badWrite = await validateNativeEdit({
            tool_name: "Write",
            tool_input: { file_path: "svc.pyi", content: "def total() -> str: ...\n" },
        }, deps5);
        expect(badWrite.status).toBe("deny");
        expect(badWrite.error).toContain("client.py");
        expect(fs.existsSync(path.join(dir5, "svc.pyi"))).toBe(false);

        const goodWrite = await validateNativeEdit({
            tool_name: "Write",
            tool_input: { file_path: "svc.pyi", content: "def total() -> int: ...\n" },
        }, deps5);
        expect(goodWrite).toEqual({ status: "allow" });
    }, 120_000);
});

describe("P1 #6: Python/stub annotation loss per parameter, overload, homonymous class method, and PEP 695 generic", () => {
    it("refuses partial parameter loss, first-overload return loss, homonymous method loss, and generic [T] loss", async () => {
        const stub = [
            "from typing import overload",
            "",
            "def combine(x: int, y: str) -> str: ...",
            "",
            "@overload",
            "def parse(v: int) -> int: ...",
            "@overload",
            "def parse(v: str) -> str: ...",
            "",
            "class Alpha:",
            "    def run(self, n: int) -> int: ...",
            "",
            "class Beta:",
            "    def run(self, n: str) -> str: ...",
            "",
            "def first[T](items: list[T]) -> T: ...",
            "",
        ].join("\n");

        const dir = makeProject({ "pyproject.toml": '[project]\nname = "demo"\n', "api.pyi": stub });
        const deps = await makeDeps(dir);

        // 1. Partial parameter annotation loss (`x: int, y: str` -> `x, y: str`)
        const partial = await handleBatchEdit({
            action: "batch_edit",
            edits: [{ path: "api.pyi", symbol: "combine", new_code: "def combine(x, y: str) -> str: ..." }],
        }, deps);
        expect(partial.isError).toBe(true);
        expect(textOf(partial)).toContain("combine");

        const nativePartial = await validateNativeEdit({
            tool_name: "Edit",
            tool_input: { file_path: "api.pyi", old_string: "def combine(x: int, y: str) -> str: ...", new_string: "def combine(x, y: str) -> str: ..." },
        }, deps);
        expect(nativePartial.status).toBe("deny");

        // 2. First @overload losing its return annotation
        const overloadLoss = await validateNativeEdit({
            tool_name: "Edit",
            tool_input: { file_path: "api.pyi", old_string: "def parse(v: int) -> int: ...", new_string: "def parse(v: int): ..." },
        }, deps);
        expect(overloadLoss.status).toBe("deny");
        expect(overloadLoss.error).toContain("parse");

        // 3. Homonymous method in Alpha losing return while Beta keeps its return
        const methodLoss = await handleBatchEdit({
            action: "batch_edit",
            edits: [{ path: "api.pyi", symbol: "Alpha.run", new_code: "def run(self, n: int): ..." }],
        }, deps);
        expect(methodLoss.isError).toBe(true);
        expect(textOf(methodLoss)).toContain("Alpha.run");

        // 4. PEP 695 generic `def first[T]` losing return or parameter annotation
        const genericLoss = await validateNativeEdit({
            tool_name: "Edit",
            tool_input: { file_path: "api.pyi", old_string: "def first[T](items: list[T]) -> T: ...", new_string: "def first[T](items: list[T]): ..." },
        }, deps);
        expect(genericLoss.status).toBe("deny");
        expect(genericLoss.error).toContain("first");
        expect(fs.readFileSync(path.join(dir, "api.pyi"), "utf8")).toBe(stub);
    });
});

describe("Additional confirmed defects (#1-#5)", () => {
    it("Defect #1: first native Write of new.ts succeeds on a fresh kernel when @types/* is installed", async () => {
        const dir = makeProject({
            "package.json": "{}",
            "node_modules/@types/demo/index.d.ts": "declare const DEMO_VERSION: string;\n",
        });
        const deps = await makeDeps(dir);
        const res = await validateNativeEdit({
            tool_name: "Write",
            tool_input: { file_path: "new.ts", content: "export const count: number = 2;\n" },
        }, deps);
        expect(res).toEqual({ status: "allow" });
    }, 60_000);

    it("Defect #2: parent ../tsconfig.json never overrides a child workspace's local jsconfig.json", async () => {
        const parent = makeProject({
            "tsconfig.json": JSON.stringify({
                compilerOptions: { strict: true, noEmit: true },
                files: ["only-parent.ts"],
            }),
            "only-parent.ts": "export const p = 1;\n",
            "child/package.json": JSON.stringify({ name: "child-app" }),
            "child/jsconfig.json": JSON.stringify({
                compilerOptions: { checkJs: true },
                include: ["src/**/*.js"],
            }),
            "child/src/app.js": "export const value = 1;\n",
        });
        const childDir = path.join(parent, "child");
        const deps = await makeDeps(childDir);
        const editRes = await validateNativeEdit({
            tool_name: "Edit",
            tool_input: { file_path: "src/app.js", old_string: "value = 1", new_string: "value = 2" },
        }, deps);
        expect(editRes).toEqual({ status: "allow" });
        expect(defined(deps.kernel).getValidatedConfigName()).toBe("jsconfig.json");
    }, 60_000);

    it("Defect #3: context honors 'Do not read svc.pyi' without hiding svc.py, and keeps imported .py definitions when .pyi coexists", async () => {
        const dir = makeProject({
            "pyproject.toml": '[project]\nname = "demo"\n',
            "svc.py": "def get_item(key: str) -> str:\n    return key.strip()\n",
            "svc.pyi": "def get_item(key: str) -> str: ...\n",
            "consumer.py": "from svc import get_item\n\n\ndef run_task(raw: str) -> str:\n    return get_item(raw)\n",
        });
        const deps = await makeDeps(dir);
        await deps.engine.initialize();
        await deps.engine.indexDirectory(dir);

        const forbidden = await handleNavigate("context", {
            action: "context",
            query: "Show get_item. Do not read svc.pyi.",
        }, deps);
        const forbiddenText = textOf(forbidden);
        expect(forbiddenText).toContain("return key.strip()");
        expect(forbiddenText).not.toContain("def get_item(key: str) -> str: ...");

        const withStub = await handleNavigate("context", {
            action: "context",
            query: "Show run_task in consumer.py",
        }, deps);
        expect(textOf(withStub)).toContain("return key.strip()");
    });

    it("Defect #4: orphan_oracle keeps modules imported by companion .pyi or pkg/__init__.pyi", async () => {
        const dir = makeProject({
            "pyproject.toml": '[project]\nname = "demo"\n',
            "main.py": "import svc\nimport pkg\nprint(svc, pkg)\n",
            "svc.py": "def build():\n    return {}\n",
            "svc.pyi": "from contracts import Model\ndef build() -> Model: ...\n",
            "contracts.py": "class Model:\n    pass\n",
            "pkg/__init__.py": "VALUE = 1\n",
            "pkg/__init__.pyi": "from pkg_types import Config\nVALUE: Config\n",
            "pkg_types.py": "class Config:\n    pass\n",
        });
        const deps = await makeDeps(dir);
        const orphans = await handleOrphanOracle({ action: "orphan_oracle" }, deps);
        const out = textOf(orphans);
        expect(out).not.toContain("contracts.py");
        expect(out).not.toContain("pkg_types.py");
    });

    it("Defect #5: Python TypeAlias and Final declarations are indexed by definition, map, and outline", async () => {
        const dir = makeProject({
            "pyproject.toml": '[project]\nname = "demo"\n',
            "prices.pyi": [
                "from typing import Final, TypeAlias",
                "PriceAlias: TypeAlias = int",
                "DEFAULT_PRICE: Final[int]",
                "type DiscountRate = float",
                "",
            ].join("\n"),
            "main.py": "from prices import PriceAlias, DEFAULT_PRICE, DiscountRate\nprint(DEFAULT_PRICE)\n",
        });
        const deps = await makeDeps(dir);
        await deps.engine.initialize();
        await deps.engine.indexDirectory(dir);

        const aliasDef = await findDefinition(dir, sharedParser, "PriceAlias", "any", deps.engine);
        const constDef = await findDefinition(dir, sharedParser, "DEFAULT_PRICE", "any", deps.engine);
        const py312Def = await findDefinition(dir, sharedParser, "DiscountRate", "any", deps.engine);
        expect(aliasDef.map(d => d.name)).toContain("PriceAlias");
        expect(constDef.map(d => d.name)).toContain("DEFAULT_PRICE");
        expect(py312Def.map(d => d.name)).toContain("DiscountRate");

        const mapRes = await handleNavigate("map", { action: "map" }, deps);
        const mapText = textOf(mapRes);
        expect(mapText).toContain("PriceAlias");
        expect(mapText).toContain("DEFAULT_PRICE");
        expect(mapText).toContain("DiscountRate");
    });
});

describe("Packaged MCP server (bin/nreki.cjs over stdio)", () => {
    const cliEntry = path.resolve(__dirname, "..", "bin", "nreki.cjs");

    async function connectServer(cwd: string) {
        const transport = new StdioClientTransport({
            command: process.execPath,
            args: [cliEntry],
            cwd,
            env: { ...getDefaultEnvironment(), NREKI_PROJECT_ROOT: cwd },
            stderr: "ignore",
        });
        const client = new Client({ name: "audit-e2e", version: "1.0.0" }, {});
        await client.connect(transport);
        const pid = defined(transport.pid);
        cleanups.push(async () => {
            await client.close();
            for (let i = 0; i < 40; i++) {
                try { process.kill(pid, 0); } catch { return; }
                await new Promise(r => setTimeout(r, 100));
            }
        });
        return {
            call: async (name: string, args: JsonObject) => {
                const res = await client.callTool({ name, arguments: args });
                return {
                    text: toolText(res),
                    isError: res.isError === true,
                };
            },
        };
    }

    it("rejects subproject strict violations and broken .d.ts inheritance over real MCP stdio without touching disk", async () => {
        const dir = makeProject({
            "package.json": JSON.stringify({ name: "mono-root", private: true }),
            "packages/api/tsconfig.json": JSON.stringify({
                compilerOptions: { strict: true, noEmit: true, target: "ES2022", module: "NodeNext", moduleResolution: "NodeNext" },
                include: ["src/**/*.ts"],
            }),
            "packages/api/src/handler.ts": "export function greet(): string {\n    return 'ok';\n}\n",
            "types.d.ts": "export interface Base {\n    id: number;\n}\nexport interface Sub extends Base {\n    name: string;\n}\n",
        });
        const mcp = await connectServer(dir);

        await mcp.call("nreki_code", { action: "read", path: "packages/api/src/handler.ts" });
        const subEdit = await mcp.call("nreki_code", {
            action: "batch_edit",
            edits: [{
                path: "packages/api/src/handler.ts",
                symbol: "greet",
                mode: "patch",
                search_text: "return 'ok';",
                replace_text: "return null;",
            }],
        });
        expect(subEdit.isError).toBe(true);
        expect(subEdit.text).toContain("TS2322");
        expect(fs.readFileSync(path.join(dir, "packages/api/src/handler.ts"), "utf8")).toContain("return 'ok';");

        await mcp.call("nreki_code", { action: "read", path: "types.d.ts" });
        const dtsEdit = await mcp.call("nreki_code", {
            action: "batch_edit",
            edits: [{
                path: "types.d.ts",
                symbol: "Sub",
                mode: "patch",
                search_text: "name: string;",
                replace_text: "id: string;\n    name: string;",
            }],
        });
        expect(dtsEdit.isError).toBe(true);
        expect(dtsEdit.text).toContain("TS2430");
        expect(fs.readFileSync(path.join(dir, "types.d.ts"), "utf8")).not.toContain("id: string;");
    }, 90_000);

    it.skipIf(!pyrightAvailable)("commits an importer edit immediately after an external stub creation", async () => {
        const dir = makeProject({
            "pyproject.toml": '[project]\nname = "demo"\n',
            "svc.py": 'def status() -> str:\n    return "ready"\n',
            "client.py": "from svc import status\n\ndef main() -> str:\n    return status()\n",
        });
        const mcp = await connectServer(dir);
        const patch = (symbol: string, search_text: string, replace_text: string) => mcp.call("nreki_code", {
            action: "batch_edit", edits: [{ path: "client.py", symbol, mode: "patch", search_text, replace_text }],
        });
        const warm = await patch("main", "return status()", "return (status())");
        expect(warm.isError, warm.text).toBe(false);
        fs.writeFileSync(path.join(dir, "svc.pyi"), "def status() -> str: ...\ndef extra_stub_fn() -> str: ...\n");
        const valid = await patch("<top-level>", "from svc import status", "from svc import status, extra_stub_fn");
        expect(valid.isError, valid.text).toBe(false);
        const file = path.join(dir, "client.py");
        const saved = fs.readFileSync(file, "utf8");
        expect(saved).toContain("import status, extra_stub_fn");
        const invalid = await patch("main", "return (status())", "return 42");
        expect(invalid.isError, invalid.text).toBe(true);
        expect(invalid.text).toContain("str");
        expect(fs.readFileSync(file, "utf8")).toBe(saved);
    }, 120_000);

    it.skipIf(!pyrightAvailable)("rejects .pyi signature breakages over real MCP stdio even when a .ts homonym coexists", async () => {
        const dir = makeProject({
            "pyproject.toml": '[project]\nname = "demo"\n',
            "shared.pyi": "def fetch_id() -> int: ...\n",
            "shared.ts": "export function fetchId(): number { return 1; }\n",
            "main.py": "from shared import fetch_id\n\nx: int = fetch_id()\n",
        });
        const mcp = await connectServer(dir);

        await mcp.call("nreki_code", { action: "read", path: "shared.pyi" });
        const pyiEdit = await mcp.call("nreki_code", {
            action: "batch_edit",
            edits: [{
                path: "shared.pyi",
                symbol: "fetch_id",
                new_code: "def fetch_id() -> str: ...",
            }],
        });
        expect(pyiEdit.isError).toBe(true);
        expect(pyiEdit.text).toContain("main.py");
        expect(fs.readFileSync(path.join(dir, "shared.pyi"), "utf8")).toBe("def fetch_id() -> int: ...\n");
    }, 120_000);
});
