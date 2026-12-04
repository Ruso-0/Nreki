/**
 * Review of the 2026-12-03 working tree: the batch blast radius looked up
 * importers by `edit.path` as the agent spelled it ("./src/models.ts", an
 * absolute path), while the dependency graph is keyed by project-relative
 * POSIX paths, so a changed signature lost its importer warning. It now uses
 * the same resolution as the batch's own file list.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { handleBatchEdit } from "../src/handlers/code/edit.js";
import { ASTParser } from "../src/parser.js";
import { AstSandbox } from "../src/ast-sandbox.js";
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

function project(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-a1203-blast-"));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
    fs.mkdirSync(path.join(dir, "src"), { recursive: true });
    fs.writeFileSync(path.join(dir, "src", "models.ts"), "export function total(a: number): number {\n    return a;\n}\n");
    fs.writeFileSync(path.join(dir, "src", "use.ts"), "import { total } from \"./models.js\";\nexport const t = total(1);\n");
    return dir;
}

/** The engine side of the dependency graph: keyed by project-relative POSIX paths. */
function deps(dir: string): RouterDependencies {
    const importedBy: Record<string, string[]> = { "src/models.ts": ["src/use.ts"] };
    return {
        engine: {
            initialize: async () => {},
            getProjectRoot: () => dir,
            getParser: () => parser,
            expectInternalEdit: vi.fn(),
            cancelInternalEdit: vi.fn(),
            invalidateCachedGraph: vi.fn(),
            logUsage: vi.fn(),
            findDependents: async (rel: string) => importedBy[rel.replace(/\\/g, "/")] ?? [],
            getDependencyGraph: async () => ({ importedBy: new Map(), inDegree: new Map(), tiers: new Map() }),
        },
        sandbox,
        nrekiMode: "syntax",
    } as unknown as RouterDependencies;
}

const textOf = (r: { content: Array<{ text?: string }> }) => r.content.map(c => c.text ?? "").join("\n");

describe("batch blast radius after a signature change", () => {
    it("names the importer however the edit spells the file's path", async () => {
        for (const spell of [(_dir: string) => "src/models.ts", (_dir: string) => "./src/models.ts", (dir: string) => path.join(dir, "src", "models.ts")]) {
            const dir = project();
            const res = await handleBatchEdit({
                action: "batch_edit",
                edits: [{ path: spell(dir), symbol: "total", new_code: "export function total(a: number, b: number): number {\n    return a + b;\n}" }],
            }, deps(dir));
            expect(res.isError, textOf(res)).not.toBe(true);
            expect(textOf(res), spell(dir)).toContain("Signature changed: total");
            expect(textOf(res), spell(dir)).toContain("src/use.ts");
        }
    });
});
