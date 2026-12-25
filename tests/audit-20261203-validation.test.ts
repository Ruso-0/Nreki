/**
 * Audit 2026-12-03 F6: the [Validated] footer said "Re-running tsc is redundant"
 * while a consumer that imports the edited file through an alias only a
 * secondary tsconfig defines no longer compiled. The other tsconfigs of the
 * project are now searched with their own options, and named.
 */
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NrekiKernel } from "../src/kernel/nreki-kernel.js";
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

function project(files: Record<string, string>): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-a1203-f6-"));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
    for (const [rel, content] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
        fs.writeFileSync(path.join(dir, rel), content);
    }
    return dir;
}

const MAIN_CONFIG = {
    compilerOptions: { strict: true, noEmit: true, target: "ES2022", module: "ESNext", moduleResolution: "Bundler", skipLibCheck: true },
    include: ["src/**/*.ts"],
};
const MAIN = JSON.stringify(MAIN_CONFIG);
/** Tests compile under their own config, with an alias the main one does not have. */
const TESTS_WITH_ALIAS = JSON.stringify({
    extends: "./tsconfig.json",
    compilerOptions: { baseUrl: ".", paths: { "@lib/*": ["src/*"] } },
    include: ["tests/**/*.ts"],
});
const CALC = "export function calc(x: number): number {\n    return x * 2;\n}\n";
const TO_STRING = { path: "src/calc.ts", symbol: "calc", new_code: "export function calc(x: number): string {\n    return String(x * 2);\n}" };
const REDUNDANT = "Re-running tsc is redundant";

/** Deps whose import graph knows nothing (as for an alias it cannot resolve). */
function deps(dir: string, mode: "project" | "file"): RouterDependencies {
    const kernel = new NrekiKernel();
    kernel.boot(dir, mode);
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
        nrekiMode: mode,
    } as unknown as RouterDependencies;
}

const textOf = (r: { content: Array<{ text?: string }> }) => r.content.map(c => c.text ?? "").join("\n");

describe("F6: the footer accounts for the project's other tsconfigs", () => {
    for (const mode of ["project", "file"] as const) {
        it(`${mode} mode: a consumer through tsconfig.test.json's alias keeps the footer from calling tsc redundant`, async () => {
            const dir = project({
                "tsconfig.json": MAIN,
                "tsconfig.test.json": TESTS_WITH_ALIAS,
                "src/calc.ts": CALC,
                "tests/calc.test.ts": "import { calc } from \"@lib/calc\";\nexport const t: number = calc(1);\n",
            });

            const res = await handleBatchEdit({ action: "batch_edit", edits: [TO_STRING] }, deps(dir, mode));

            const text = textOf(res);
            expect(res.isError, text).not.toBe(true);
            expect(text).not.toContain(REDUNDANT);
            expect(text).toContain("1 importer(s) outside the tsconfig program");
            expect(text).toContain("tsconfig.test.json");
        });
    }

    it("a test config that compiles the source under stricter options is named too", async () => {
        const dir = project({
            "tsconfig.json": JSON.stringify({ ...MAIN_CONFIG, compilerOptions: { ...MAIN_CONFIG.compilerOptions, strict: false } }),
            "tsconfig.strict.json": JSON.stringify({ extends: "./tsconfig.json", compilerOptions: { strict: true }, include: ["src/**/*.ts"] }),
            "src/calc.ts": CALC,
        });

        const text = textOf(await handleBatchEdit({ action: "batch_edit", edits: [TO_STRING] }, deps(dir, "project")));

        expect(text).not.toContain(REDUNDANT);
        expect(text).toContain("tsconfig.strict.json");
    });

    it("no regression: a build config with the same checking options, and no consumer, keep the claim", async () => {
        const dir = project({
            "tsconfig.json": MAIN,
            "tsconfig.build.json": JSON.stringify({ extends: "./tsconfig.json", compilerOptions: { outDir: "dist", declaration: true }, exclude: ["tests"] }),
            "tsconfig.test.json": TESTS_WITH_ALIAS,
            "src/calc.ts": CALC,
            "tests/other.test.ts": "import { other } from \"@lib/other\";\nexport const o: number = other;\n",
            "src/other.ts": "export const other = 1;\n",
        });

        const text = textOf(await handleBatchEdit({ action: "batch_edit", edits: [TO_STRING] }, deps(dir, "project")));

        expect(text).toContain(REDUNDANT);
        expect(text).toContain("under tsconfig.json");
    });
});
