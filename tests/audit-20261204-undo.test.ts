/**
 * Audit 2026-12-04 A2: undo restored the backup blindly and wiped whatever an
 * IDE save, a native edit or another tool wrote after NREKI's last edit. Undo
 * now refuses when the file no longer holds what that edit left there, unless
 * the caller passes force:true. A backup without a record (written by an older
 * NREKI) restores as before.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NrekiKernel } from "../src/kernel/nreki-kernel.js";
import { handleBatchEdit } from "../src/handlers/code/edit.js";
import { handleUndo } from "../src/handlers/code/utils.js";
import { ASTParser } from "../src/parser.js";
import { AstSandbox } from "../src/ast-sandbox.js";
import { semanticEdit, batchSemanticEdit } from "../src/semantic-edit.js";
import { getBackupPath, restoreBackupWithContent, saveBackup, snapshotBackups } from "../src/undo.js";
import type { RouterDependencies } from "../src/router.js";

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length > 0) cleanups.pop()!(); });

let parser: ASTParser;
let sandbox: AstSandbox;
beforeAll(async () => {
    parser = new ASTParser();
    sandbox = new AstSandbox();
    await parser.initialize();
    await sandbox.initialize();
});

function project(files: Record<string, string>): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-a2-undo-"));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
    for (const [rel, content] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
        fs.writeFileSync(path.join(dir, rel), content);
    }
    return dir;
}

const TSCONFIG = JSON.stringify({
    compilerOptions: { strict: true, noEmit: true, target: "ES2022", module: "ESNext", moduleResolution: "Bundler", skipLibCheck: true },
    include: ["src/**/*.ts"],
});
// CRLF: the record must hash the bytes on disk, not the text NREKI staged.
const CALC = "export function calc(x: number): number {\r\n    return x * 2;\r\n}\r\n";
const EDIT = { path: "src/calc.ts", symbol: "calc", new_code: "export function calc(x: number): number {\n    return x * 3;\n}" };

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

const textOf = (r: { content: Array<{ text?: string }> }) => r.content.map(c => c.text ?? "").join("\n");

describe("A2: undo never wipes a change made after NREKI's last edit", () => {
    it("kernel path: an untouched file is restored byte for byte (CRLF kept)", async () => {
        const dir = project({ "tsconfig.json": TSCONFIG, "src/calc.ts": CALC });
        const deps = kernelDeps(dir);
        const file = path.join(dir, "src", "calc.ts");

        const edit = await handleBatchEdit({ action: "batch_edit", edits: [EDIT] }, deps);
        expect(edit.isError, textOf(edit)).not.toBe(true);
        expect(fs.readFileSync(file, "utf8")).toContain("x * 3");

        const undo = await handleUndo({ action: "undo", path: "src/calc.ts" }, deps);
        expect(undo.isError, textOf(undo)).not.toBe(true);
        expect(fs.readFileSync(file, "utf8")).toBe(CALC);
    });

    it("kernel path: a later IDE save blocks undo; force:true restores anyway", async () => {
        const dir = project({ "tsconfig.json": TSCONFIG, "src/calc.ts": CALC });
        const deps = kernelDeps(dir);
        const file = path.join(dir, "src", "calc.ts");

        const edit = await handleBatchEdit({ action: "batch_edit", edits: [EDIT] }, deps);
        expect(edit.isError, textOf(edit)).not.toBe(true);
        fs.appendFileSync(file, "export const savedInIde = 1;\r\n");

        const blocked = await handleUndo({ action: "undo", path: "src/calc.ts" }, deps);
        expect(blocked.isError).toBe(true);
        expect(textOf(blocked)).toContain("changed after the last nreki_code edit");
        expect(textOf(blocked)).toContain("force:true");
        expect(fs.readFileSync(file, "utf8")).toContain("savedInIde");
        expect(fs.existsSync(getBackupPath(dir, file))).toBe(true);

        const forced = await handleUndo({ action: "undo", path: "src/calc.ts", force: true }, deps);
        expect(forced.isError, textOf(forced)).not.toBe(true);
        expect(fs.readFileSync(file, "utf8")).toBe(CALC);
    });

    it("direct path (semanticEdit, no kernel): a later write blocks restore unless forced", async () => {
        const dir = project({ "a.ts": "export function a() { return 1; }\n" });
        const f = path.join(dir, "a.ts");
        const res = await semanticEdit(f, "a", "export function a() { return 2; }", parser, sandbox, dir);
        expect(res.success, res.error).toBe(true);

        fs.writeFileSync(f, "export function a() { return 2; }\n// formatter ran\n");
        expect(() => restoreBackupWithContent(dir, f)).toThrow(/changed after the last nreki_code edit/);
        expect(fs.readFileSync(f, "utf8")).toContain("formatter ran");

        expect(restoreBackupWithContent(dir, f, { force: true }).content).toBe("export function a() { return 1; }\n");
        expect(fs.readFileSync(f, "utf8")).toBe("export function a() { return 1; }\n");
    });

    it("direct batch path: a file deleted after the edit is not brought back unless forced", async () => {
        const dir = project({ "a.ts": "export function a() { return 1; }\n" });
        const f = path.join(dir, "a.ts");
        const res = await batchSemanticEdit([{ path: "a.ts", symbol: "a", new_code: "export function a() { return 2; }" }], parser, sandbox, dir);
        expect(res.success, res.error).toBe(true);

        fs.rmSync(f);
        expect(() => restoreBackupWithContent(dir, f)).toThrow(/changed after the last nreki_code edit/);
        expect(fs.existsSync(f)).toBe(false);
        restoreBackupWithContent(dir, f, { force: true });
        expect(fs.readFileSync(f, "utf8")).toBe("export function a() { return 1; }\n");
    });

    it("an aborted commit puts the previous record back with the previous backup", async () => {
        const dir = project({ "a.ts": "export function a() { return 1; }\n" });
        const f = path.join(dir, "a.ts");
        const res = await semanticEdit(f, "a", "export function a() { return 2; }", parser, sandbox, dir);
        expect(res.success, res.error).toBe(true);

        // The next edit starts (backup of the current state) and its commit aborts.
        const previous = snapshotBackups(dir, [f]);
        saveBackup(dir, f);
        previous.restore();

        fs.writeFileSync(f, "export function a() { return 2; } // IDE\n");
        expect(() => restoreBackupWithContent(dir, f)).toThrow(/changed after the last nreki_code edit/);
    });
});
