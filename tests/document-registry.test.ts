/**
 * Tests for DocumentRegistry memory leak fix (Bug 2 fix).
 *
 * Validates that:
 * - Multiple intercepts on the same file don't crash
 * - mutatedFiles is cleared after commitToDisk and rollbackAll
 * - Kernel functions correctly after a commit and after a rollback
 * - The language service still answers after a file is deleted, created or taken back
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import { NrekiKernel } from "../src/kernel/nreki-kernel.js";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { randomUUID } from "crypto";
import ts from "typescript";

let tmpDir: string;
let kernel: NrekiKernel;

beforeAll(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-docreg-"));

    fs.writeFileSync(path.join(tmpDir, "tsconfig.json"), JSON.stringify({
        compilerOptions: {
            target: "ES2022",
            module: "Node16",
            moduleResolution: "Node16",
            strict: true,
            outDir: "dist",
            declaration: true,
        },
        include: ["*.ts"],
    }));

    fs.writeFileSync(
        path.join(tmpDir, "api.ts"),
        `export const value: number = 1;\n`
    );

    kernel = new NrekiKernel();
    kernel.boot(tmpDir);
});

afterAll(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("DocumentRegistry cleanup", () => {
    it("should handle many intercepts on the same file without crash", { timeout: 360_000 }, async () => {
        // Perform 20 intercepts on the same file with different content
        for (let i = 0; i < 20; i++) {
            const result = await kernel.interceptAtomicBatch([{
                targetFile: "api.ts",
                proposedContent: `export const value: number = ${i};\n`,
            }]);
            expect(result.safe).toBe(true);
            await kernel.rollbackAll();
        }

        // Kernel should still work after many intercepts
        const finalResult = await kernel.interceptAtomicBatch([{
            targetFile: "api.ts",
            proposedContent: `export const value: string = "final";\n`,
        }]);
        expect(finalResult.safe).toBe(true);
        await kernel.rollbackAll();
    });

    it("should function correctly after commitToDisk", async () => {
        const r1 = await kernel.interceptAtomicBatch([{
            targetFile: "api.ts",
            proposedContent: `export const value: number = 100;\n`,
        }]);
        expect(r1.safe).toBe(true);

        await kernel.commitToDisk();

        // After the commit, kernel should still validate correctly
        const r2 = await kernel.interceptAtomicBatch([{
            targetFile: "api.ts",
            proposedContent: `export const value: number = 200;\n`,
        }]);
        expect(r2.safe).toBe(true);
        await kernel.rollbackAll();
    });

    it("should function correctly after rollbackAll", async () => {
        const r1 = await kernel.interceptAtomicBatch([{
            targetFile: "api.ts",
            proposedContent: `export const value: number = 999;\n`,
        }]);
        expect(r1.safe).toBe(true);

        await kernel.rollbackAll();

        // After the rollback, kernel should still validate
        const r2 = await kernel.interceptAtomicBatch([{
            targetFile: "api.ts",
            proposedContent: `export const value: string = "after-rollback";\n`,
        }]);
        expect(r2.safe).toBe(true);
        await kernel.rollbackAll();
    });

    it("should still block invalid edits after several rollbacks", async () => {
        // Cycle through intercept -> rollback several times
        for (let i = 0; i < 5; i++) {
            await kernel.interceptAtomicBatch([{
                targetFile: "api.ts",
                proposedContent: `export const value: number = ${i};\n`,
            }]);
            await kernel.rollbackAll();
        }

        // Now try an invalid edit - should still be blocked
        const result = await kernel.interceptAtomicBatch([{
            targetFile: "api.ts",
            proposedContent: `export const value: number = "not a number";\n`,
        }]);
        expect(result.safe).toBe(false);
        expect(result.exitCode).toBe(2);
    });
});

/**
 * The kernel gave the registry back the documents of each edit, which the language service counts by itself: with one less
 * than it had, it failed for the rest of the session once a file was gone. Only where the whole path is in lower case, as
 * the service keeps it (most of the projects on Linux): elsewhere the kernel never found the document.
 */
describe("The language service keeps its own count of the documents", () => {
    for (const [module, moduleResolution] of [["ESNext", "bundler"], ["CommonJS", "node10"], ["NodeNext", "NodeNext"]]) {
        it(`still finds who uses a symbol after files come and go (${module})`, async () => {
            const made = fs.realpathSync.native(fs.mkdirSync(path.join(os.tmpdir(), `nreki-docreg-${randomUUID()}`), { recursive: true }) ?? "");
            const root = ts.sys.useCaseSensitiveFileNames ? made : made.toLowerCase();
            const uses = (name: string) => `import { greet } from "./api.js";\nexport const ${name} = greet("x");\n`;
            try {
                fs.writeFileSync(path.join(root, "package.json"), '{"type":"module"}');
                fs.writeFileSync(path.join(root, "tsconfig.json"), JSON.stringify({
                    compilerOptions: { target: "ES2022", module, moduleResolution, strict: true, noEmit: true, types: [] },
                    include: ["*.ts"],
                }));
                fs.writeFileSync(path.join(root, "api.ts"), "export function greet(name: string): string { return name; }\n");
                fs.writeFileSync(path.join(root, "one.ts"), uses("one"));
                fs.writeFileSync(path.join(root, "two.ts"), uses("two"));
                const server = new NrekiKernel();
                server.boot(root);
                const users = () => server.predictBlastRadius(path.join(root, "api.ts"), "greet").report.match(/^\w+\.ts(?= \()/gm) ?? [];
                expect(users().sort()).toEqual(["one.ts", "two.ts"]);

                const change = async (file: string, proposedContent: string | null, isKept: boolean) => {
                    expect((await server.interceptAtomicBatch([{ targetFile: file, proposedContent }])).safe).toBe(true);
                    await (isKept ? server.commitToDisk() : server.rollbackAll());
                };
                await change("two.ts", null, true);
                expect(users()).toEqual(["one.ts"]);
                await change("three.ts", uses("three"), true);
                expect(users().sort()).toEqual(["one.ts", "three.ts"]);
                await change("four.ts", uses("four"), false);
                expect(users().sort()).toEqual(["one.ts", "three.ts"]);
            } finally {
                fs.rmSync(root, { recursive: true, force: true });
            }
        });
    }
});

/**
 * Each text that a file has in memory gets a number, by which the language service knows that it changed. A refused edit put
 * the clock of those numbers back, so a later text could get the number of one that the service had already seen, and the
 * service went on with the old text.
 */
describe("A refused edit leaves nothing behind in the language service", () => {
    let root: string, server: NrekiKernel;
    const check = (targetFile: string, proposedContent: string) => server.interceptAtomicBatch([{ targetFile, proposedContent }]);

    beforeEach(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-docreg-"));
        fs.writeFileSync(path.join(root, "package.json"), '{"type":"module"}');
        fs.writeFileSync(path.join(root, "tsconfig.json"), JSON.stringify({
            compilerOptions: { target: "ES2022", module: "ESNext", moduleResolution: "bundler", strict: true, noEmit: true, types: [] },
            include: ["*.ts"],
        }));
        for (const name of ["alpha", "beta"]) fs.writeFileSync(path.join(root, `${name}.ts`), `export function ${name}(x: number): number { return x; }\n`);
        fs.writeFileSync(path.join(root, "user.ts"), 'import { alpha } from "./alpha";\nexport const user = alpha(1);\n');
        fs.writeFileSync(path.join(root, "other.ts"), "export const other = 1;\n");
        server = new NrekiKernel();
        server.boot(root, "project");
    });
    afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

    it("adds the import that the next edit of the same file lacks", async () => {
        // Two names to import, each added in memory, and one that no file has.
        expect((await check("user.ts", "export const a = alpha(1);\nexport const b = beta(1);\nexport const c = nobodyHasIt(1);\n")).safe).toBe(false);
        await server.rollbackAll();
        expect((await check("other.ts", "export const other = 2;\n")).safe).toBe(true);
        await server.commitToDisk();

        expect(await check("user.ts", "// what the file does now\nexport const user = beta(1);\n")).toMatchObject({ safe: true });
        await server.commitToDisk();
        expect(fs.readFileSync(path.join(root, "user.ts"), "utf-8")).toMatch(/^[^]*import \{ beta \} from ".\/beta";[^]*beta\(1\);\n$/);
    });

    it("looks for the uses of a symbol in the text that the file has, not in the refused one", async () => {
        const users = () => server.predictBlastRadius(path.join(root, "alpha.ts"), "alpha").report.match(/^\w+\.ts(?= \()/gm) ?? [];
        expect(users()).toEqual(["user.ts"]);
        expect((await check("user.ts", "export const user: number = nobodyHasIt(1);\n")).safe).toBe(false);
        expect(users()).toEqual(["user.ts"]);
    });
});
