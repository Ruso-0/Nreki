/**
 * Regression tests for the 2026-12-04 read-only audit (kernel layer).
 * Each block names the audit finding it pins down.
 */
import { describe, it, expect, beforeAll, afterEach } from "vitest";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import type * as ts from "typescript";
import Parser from "web-tree-sitter";
import { fileURLToPath } from "url";
import { NrekiKernel } from "../src/kernel/nreki-kernel.js";
import { classifyAndGenerateShadow } from "../src/hologram/shadow-generator.js";
import { defined } from "./defined.js";
import type { JsonObject } from "../src/utils/json.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const tmpDirs: string[] = [];
afterEach(() => {
    for (let d = tmpDirs.pop(); d; d = tmpDirs.pop()) {
        try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* best effort */ }
    }
});

function writeTsconfig(root: string, compilerOptions: JsonObject, include: string[] = ["./**/*.ts"]): string {
    const file = path.join(root, "tsconfig.json");
    fs.writeFileSync(file, JSON.stringify({
        compilerOptions: {
            target: "ES2022", module: "commonjs", noEmit: true,
            esModuleInterop: true, skipLibCheck: true, ...compilerOptions,
        },
        include,
        exclude: ["node_modules", "dist"],
    }));
    return file;
}

function makeProject(files: Record<string, string>, compilerOptions: JsonObject, include?: string[]): string {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-a1-"));
    tmpDirs.push(root);
    for (const [rel, content] of Object.entries(files)) {
        const full = path.join(root, rel);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, content);
    }
    writeTsconfig(root, compilerOptions, include);
    return root;
}

const IMPLICIT_ANY = "export function f(x) { return x; }\n";

// ─── A1 ─────────────────────────────────────────────────────────────

describe("A1: an external tsconfig change is re-parsed, not only re-checked", () => {
    let parser: Parser;
    let tsLanguage: Parser.Language;
    beforeAll(async () => {
        await Parser.init();
        parser = new Parser();
        tsLanguage = await Parser.Language.load(path.join(__dirname, "..", "wasm", "tree-sitter-typescript.wasm"));
    });

    it("project mode: turning strict on rejects an implicit any that the old options allowed", async () => {
        const dir = makeProject({ "a.ts": "export const a = 1;\n" }, { strict: false });
        const kernel = new NrekiKernel();
        kernel.boot(dir, "project");

        await kernel.notifyExternalChange([writeTsconfig(dir, { strict: true })]);

        const r = await kernel.interceptAtomicBatch([{ targetFile: path.join(dir, "a.ts"), proposedContent: IMPLICIT_ANY }]);
        expect(r.safe).toBe(false);
        expect(r.errorText ?? "").toContain("TS7006");
    });

    it("file mode: turning strict off accepts what the old options rejected", async () => {
        const dir = makeProject({ "a.ts": "export const a = 1;\n" }, { strict: true });
        const kernel = new NrekiKernel();
        kernel.boot(dir, "file");

        await kernel.notifyExternalChange([writeTsconfig(dir, { strict: false })]);

        const r = await kernel.interceptAtomicBatch([{ targetFile: path.join(dir, "a.ts"), proposedContent: IMPLICIT_ANY }]);
        expect(r.errorText ?? "").not.toContain("TS7006");
        expect(r.safe).toBe(true);
    });

    it("project mode: a file the new include adds is checked against the edit", async () => {
        const dir = makeProject({
            "src/a.ts": "export const a: number = 1;\n",
            "extra/use.ts": "import { a } from \"../src/a\";\nexport const n: number = a;\n",
        }, { strict: true }, ["src/**/*.ts"]);
        const kernel = new NrekiKernel();
        kernel.boot(dir, "project");

        await kernel.notifyExternalChange([writeTsconfig(dir, { strict: true }, ["src/**/*.ts", "extra/**/*.ts"])]);

        const r = await kernel.interceptAtomicBatch([{
            targetFile: path.join(dir, "src", "a.ts"),
            proposedContent: "export const a: string = \"x\";\n",
        }]);
        expect(r.safe).toBe(false);
        expect(r.errorText ?? "").toContain("use.ts");
    });

    it("hologram (JIT) mode: the new options apply and the hologram overrides stay", async () => {
        const dir = makeProject({
            "types.ts": "export interface User { name: string; }\n",
            "a.ts": "import { User } from \"./types\";\nexport const u: User = { name: \"a\" };\n",
        }, { strict: false });
        const kernel = new NrekiKernel();
        kernel.setJitParser(parser, tsLanguage);
        kernel.setJitClassifier(classifyAndGenerateShadow);
        kernel.boot(dir, "hologram");

        await kernel.notifyExternalChange([writeTsconfig(dir, { strict: true })]);

        const options = kernel["compilerOptions"];
        expect(options.strict).toBe(true);
        expect(options.noEmit).toBe(false);
        expect(options.declaration).toBe(true);
        expect(options.emitDeclarationOnly).toBe(true);
        expect([...kernel["rootNames"]].every(f => /\.d\.[mc]?ts$/i.test(f))).toBe(true);

        const r = await kernel.interceptAtomicBatch([{ targetFile: path.join(dir, "a.ts"), proposedContent: IMPLICIT_ANY }]);
        expect(r.safe).toBe(false);
        expect(r.errorText ?? "").toContain("TS7006");
    });
});

// ─── M3 ─────────────────────────────────────────────────────────────

type Check = (sf?: ts.SourceFile, token?: ts.CancellationToken) => readonly ts.Diagnostic[];
/** TypeScript publishes getSemanticDiagnostics(); its builder asks the program for this one, that its types leave out. */
const hasBuilderCheck = (program: ts.Program): program is ts.Program & { getBindAndCheckDiagnostics: Check } =>
    "getBindAndCheckDiagnostics" in program && typeof program.getBindAndCheckDiagnostics === "function";

/** The project files whose semantic diagnostics the kernel computes while `run` runs. */
async function filesChecked(kernel: NrekiKernel, run: () => Promise<void>): Promise<string[]> {
    const backend = kernel["tsBackend"];
    const checked = new Set<string>();
    const original = backend.updateProgram.bind(backend);
    backend.updateProgram = () => {
        original();
        const program = defined(backend["builderProgram"]).getProgram();
        const noted = (check: Check): Check => (sf, token) => {
            if (sf && !sf.isDeclarationFile) checked.add(path.basename(sf.fileName));
            return check(sf, token);
        };
        if (!hasBuilderCheck(program)) throw new Error("This TypeScript checks a file through another method");
        program.getBindAndCheckDiagnostics = noted(program.getBindAndCheckDiagnostics.bind(program));
        const semantic = program.getSemanticDiagnostics.bind(program);
        program.getSemanticDiagnostics = (sf, token) => { if (sf && !sf.isDeclarationFile) checked.add(path.basename(sf.fileName)); return semantic(sf, token); };
    };
    try { await run(); } finally { backend.updateProgram = original; }
    return [...checked].sort();
}

// Since 2026-12-17 the baseline is taken when the next edit needs it, not on the change: after every native Edit it
// held the server 1 s on a 390-file project. That edit re-checks only the files the change affects.
describe("M3: an outside change re-checks the files it affects, not the whole project", () => {
    it("project mode: a body changed outside NREKI re-checks that file only", async () => {
        const files: Record<string, string> = { "a.ts": "export function a(): number { return 1; }\n" };
        for (let i = 0; i < 20; i++) files[`m${i}.ts`] = `export const m${i}: number = ${i};\n`;
        const dir = makeProject(files, { strict: true });
        const kernel = new NrekiKernel();
        kernel.boot(dir, "project");
        const a = path.join(dir, "a.ts");
        fs.writeFileSync(a, "export function a(): number { return 2; }\n");

        expect(await filesChecked(kernel, () => kernel.notifyExternalChange([a]))).toEqual([]);
        expect(await filesChecked(kernel, async () => {
            await kernel.interceptAtomicBatch([{ targetFile: a, proposedContent: "export function a(): number { return 3; }\n" }]);
            await kernel.rollbackAll();
        })).toEqual(["a.ts"]);
    });

    it("project mode: an importer the change broke is a pre-existing error, not the next edit's", async () => {
        const dir = makeProject({
            "a.ts": "export const a: number = 1;\n",
            "b.ts": "import { a } from \"./a\";\nexport const n: number = a;\n",
            "c.ts": "export const c = 1;\n",
        }, { strict: true });
        const kernel = new NrekiKernel();
        kernel.boot(dir, "project");
        const a = path.join(dir, "a.ts");
        fs.writeFileSync(a, "export const a: string = \"x\";\n");
        expect(await filesChecked(kernel, () => kernel.notifyExternalChange([a]))).toEqual([]);

        let r: { safe: boolean; errorText?: string } = { safe: false };
        expect(await filesChecked(kernel, async () => {
            r = await kernel.interceptAtomicBatch([{ targetFile: path.join(dir, "c.ts"), proposedContent: "export const c = 2;\n" }]);
        })).toEqual(["a.ts", "b.ts", "c.ts"]);
        expect(r.errorText ?? "").not.toContain("b.ts");
        expect(r.safe).toBe(true);
    });
});
