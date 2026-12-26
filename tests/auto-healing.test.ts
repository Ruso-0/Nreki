/**
 * auto-healing.test.ts - Tests for NREKI L3.3 Self-Healing Engine.
 *
 * Validates:
 *   1. Missing import → healing injects → safe: true → disk correct
 *   2. await without async, healthy callers → healing adds async → safe: true
 *   3. await without async, callers break → cascade → micro-rollback → safe: false
 *   4. Business logic error (no CodeFix) → healing does not intervene → safe: false
 *   5. healingStats updates correctly
 *   6. Clean code → healing does not activate → safe: true without heal errorText
 */

import { describe, it, expect, afterEach, vi } from "vitest";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { NrekiKernel } from "../src/kernel/nreki-kernel.js";
import { defined } from "./defined.js";

function createTempProject(files: Record<string, string>): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-heal-"));
    fs.writeFileSync(path.join(dir, "tsconfig.json"), JSON.stringify({
        compilerOptions: {
            target: "ES2022",
            module: "Node16",
            moduleResolution: "Node16",
            strict: true,
            noEmit: true,
            skipLibCheck: true,
        },
        include: ["./**/*.ts"]
    }));
    for (const [filePath, content] of Object.entries(files)) {
        const fullPath = path.join(dir, filePath);
        fs.mkdirSync(path.dirname(fullPath), { recursive: true });
        fs.writeFileSync(fullPath, content);
    }
    return dir;
}

describe("NREKI L3.3 Auto-Healing", () => {
    let dir: string;
    let kernel: NrekiKernel;

    afterEach(() => {
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    });

    it("1. Missing import → Healing injects → safe: true → disk correct", async () => {
        dir = createTempProject({
            "types.ts": "export interface UserConfig { id: string; }",
            "app.ts": "export function processUser(c: any) { return c.id; }"
        });
        kernel = new NrekiKernel();
        kernel.boot(dir);

        const result = await kernel.interceptAtomicBatch([{
            targetFile: "app.ts",
            proposedContent: 'export function processUser(c: UserConfig) { return c.id; }'
        }]);

        expect(result.safe).toBe(true);
        expect(result.errorText).toContain("AUTO-HEAL");
        expect(result.errorText).toContain("IMPORTANT: NREKI applied");

        await kernel.commitToDisk();
        const diskContent = fs.readFileSync(path.join(dir, "app.ts"), "utf-8");
        expect(diskContent).toContain("import");
        expect(diskContent).toContain("UserConfig");
    });

    it("1b. Two missing imports in one edit → both are added; with an error of another kind → that one is told", async () => {
        dir = createTempProject({
            "types.ts": "export interface UserConfig { id: string; }", "names.ts": "export const nameOf = (id: string): string => id;", "app.ts": "export {};\n",
        });
        kernel = new NrekiKernel();
        kernel.boot(dir);
        const both = "export function processUser(c: UserConfig): string {\n    return nameOf(c.id);\n}\n";

        const wrong = await kernel.interceptAtomicBatch([{ targetFile: "app.ts", proposedContent: `${both}export const count: number = "a";\n` }]);
        expect(wrong.safe).toBe(false);
        expect(wrong.structured?.map(e => e.code)).toContain("TS2322");
        await kernel.rollbackAll();

        const result = await kernel.interceptAtomicBatch([{ targetFile: "app.ts", proposedContent: both }]);
        expect(result.safe).toBe(true);
        await kernel.commitToDisk();
        const written = fs.readFileSync(path.join(dir, "app.ts"), "utf-8");
        expect(written).toMatch(/import .*UserConfig.* from "\.\/types"/);
        expect(written).toMatch(/import .*nameOf.* from "\.\/names"/);
        expect(written).toContain(both);
    });

    it("1c. TypeScript fails while it looks for a fix → the errors of the edit are told, and the kernel does not restart", async () => {
        dir = createTempProject({ "app.ts": "export {};\n" });
        kernel = new NrekiKernel();
        kernel.boot(dir);
        const restart = vi.spyOn(kernel["tsBackend"], "purgeCache");

        const result = await kernel.interceptAtomicBatch([{
            targetFile: "app.ts", proposedContent: "export const run = (one: ((a: number) => void) | ((a: string) => void)): void => one(1, 2);\n",
        }]);
        expect(result.structured?.map(e => e.code)).toEqual(["TS2554"]);
        expect(restart).not.toHaveBeenCalled();
    });

    // For an unknown function, TypeScript 5.9 also looks for a way to declare it, and fails on these two.
    it.each([
        ["the type of its argument", "declare function textOf(x: { content: Array<{ text?: string }> }): string;\nexport const text = async () => textOf(await load(1));\n"],
        ["a comment, in code without semicolons", "const a = 1\nconst b = 2\nexport const sum = save({\n  a, // one\n  b,\n})\n"],
    ])("1d. Another fix of the same error fails on %s → the missing import is added all the same", async (_place, code) => {
        dir = createTempProject({
            "load.ts": "export const load = async (id: number) => ({ content: [{ text: String(id) }] });\n",
            "save.ts": "export const save = (values: { a: number; b: number }): number => values.a + values.b;\n",
            "app.ts": "export {};\n",
        });
        kernel = new NrekiKernel();
        kernel.boot(dir);

        const result = await kernel.interceptAtomicBatch([{ targetFile: "app.ts", proposedContent: code }]);
        expect(result.structured ?? []).toEqual([]);
        expect(result.safe).toBe(true);
        await kernel.commitToDisk();
        const written = fs.readFileSync(path.join(dir, "app.ts"), "utf-8");
        expect(written).toMatch(/^import { (load|save) } from "\.\/\1"/);
        expect(written).toContain(code);
    });

    it("1e. The kernel itself fails while a fix is looked for → that is told, and the next edit starts again", async () => {
        dir = createTempProject({ "names.ts": "export const nameOf = (id: string): string => id;\n", "app.ts": "export {};\n" });
        kernel = new NrekiKernel();
        kernel.boot(dir);
        const edit = { targetFile: "app.ts", proposedContent: 'export const first = nameOf("a");\n' };
        const backend = kernel["tsBackend"], files = backend["vfsAdapter"], restart = vi.spyOn(backend, "purgeCache");
        if (!files) throw new Error("The kernel did not start");

        const broken = vi.spyOn(files, "getScriptSnapshot").mockImplementation(() => { throw new Error("no texts"); });
        await expect(kernel.interceptAtomicBatch([edit])).rejects.toThrow("no texts");
        expect(restart).toHaveBeenCalledWith(true);
        broken.mockRestore();
        await kernel.rollbackAll();
        expect((await kernel.interceptAtomicBatch([edit])).safe).toBe(true);
    });

    it("1f. A fix fails on an old text, that the language service did not let go → that is told too", async () => {
        dir = createTempProject({ "app.ts": "export {};\n" });
        kernel = new NrekiKernel();
        kernel.boot(dir);
        const service = kernel["tsBackend"].tsLanguageService, files = kernel["tsBackend"]["vfsAdapter"];
        if (!service || !files) throw new Error("The kernel did not start");
        vi.spyOn(files, "getScriptVersion").mockReturnValue("1");
        vi.spyOn(service, "getCodeFixesAtPosition").mockImplementation(() => { throw new Error("no such place"); });
        const edit = (text: string) => kernel.interceptAtomicBatch([{ targetFile: "app.ts", proposedContent: `export const size: number = "${text}";\n` }]);

        expect((await edit("read by the service")).structured?.map(e => e.code)).toEqual(["TS2322"]);
        await expect(edit("not read")).rejects.toThrow("no such place");
    });

    it("1g. An edit breaks a file that the language service knows by the path of a link → its errors are told", async () => {
        dir = fs.realpathSync.native(createTempProject({
            "tsconfig.json": JSON.stringify({ compilerOptions: { module: "ESNext", moduleResolution: "bundler", strict: true, noEmit: true, types: [] }, include: ["apps/*.ts"] }),
            "apps/main.ts": 'export { first } from "names";\n',
            "packages/names/package.json": '{ "name": "names", "types": "index.ts" }',
            "packages/names/index.ts": 'import { nameOf } from "./name";\nexport const first = nameOf("a");\n',
            "packages/names/name.ts": "export const nameOf = (id: string): string => id;\n",
        }));
        fs.mkdirSync(path.join(dir, "node_modules"));
        fs.symlinkSync(path.join(dir, "packages", "names"), path.join(dir, "node_modules", "names"), "junction");
        kernel = new NrekiKernel();
        kernel.boot(dir);

        const result = await kernel.interceptAtomicBatch([{
            targetFile: "packages/names/name.ts", proposedContent: "export const nameOf = (id: number): string => String(id);\n",
        }]);
        expect(result.structured?.map(e => `${e.file} ${e.code}`)).toEqual(["packages/names/index.ts TS2345"]);
    });

    it("2. await without async → Healthy callers → safe: true", async () => {
        dir = createTempProject({
            "api.ts": "export async function fetchUser(): Promise<number> { return 1; }",
            "app.ts": 'import { fetchUser } from "./api.js";\nexport async function run() { return fetchUser(); }'
        });
        kernel = new NrekiKernel();
        kernel.boot(dir);

        // The LLM adds await but forgets that run() is already async - shouldn't change anything.
        // The interesting case: the LLM writes await in a NON-async function.
        const result = await kernel.interceptAtomicBatch([{
            targetFile: "app.ts",
            proposedContent: 'import { fetchUser } from "./api.js";\nexport function run() { return await fetchUser(); }'
        }]);

        // If healing manages to add async without breaking anything, pass
        if (result.safe) {
            expect(result.errorText).toContain("AUTO-HEAL");
            await kernel.commitToDisk();
            const diskContent = fs.readFileSync(path.join(dir, "app.ts"), "utf-8");
            expect(diskContent).toContain("async");
        } else {
            // A-20: If healing failed, verify clear error output (don't pass silently)
            expect(result.structured).toBeDefined();
            expect(defined(result.structured).length).toBeGreaterThan(0);
        }
    });

    it("3. await without async → Callers break → Cascade → safe: false", async () => {
        dir = createTempProject({
            "api.ts": "export async function fetchUser(): Promise<number> { return 1; }",
            "app.ts": 'import { fetchUser } from "./api.js";\nexport function run(): number { return 1; }',
            "caller.ts": 'import { run } from "./app.js";\nexport function main(): number { const x: number = run(); return x; }'
        });
        kernel = new NrekiKernel();
        kernel.boot(dir);

        const result = await kernel.interceptAtomicBatch([{
            targetFile: "app.ts",
            proposedContent: 'import { fetchUser } from "./api.js";\nexport function run(): number { return await fetchUser(); }'
        }]);

        // Injecting async into run() would make it return Promise<number>,
        // breaking caller.ts which expects number.
        // The Strict Entropy Reduction Invariant must abort the heal.
        expect(result.safe).toBe(false);
        expect(result.structured).toBeDefined();
        expect(defined(result.structured).length).toBeGreaterThan(0);
    });

    it("4. Business logic error (no CodeFix) → safe: false", async () => {
        dir = createTempProject({
            "app.ts": 'export function calc(id: number) { return id * 100; }'
        });
        kernel = new NrekiKernel();
        kernel.boot(dir);

        // The LLM changes number to string - that breaks `id * 100`
        const result = await kernel.interceptAtomicBatch([{
            targetFile: "app.ts",
            proposedContent: 'export function calc(id: string) { return id * 100; }'
        }]);

        // No safe CodeFix for this - it's a business logic decision
        expect(result.safe).toBe(false);
    });

    it("5. healingStats updates correctly", async () => {
        dir = createTempProject({
            "types.ts": "export interface Config { name: string; }",
            "app.ts": "export const x = 1;"
        });
        kernel = new NrekiKernel();
        kernel.boot(dir);

        const before = { ...kernel.healingStats };

        const result = await kernel.interceptAtomicBatch([{
            targetFile: "app.ts",
            proposedContent: 'export function test(c: Config) { return c.name; }'
        }]);

        // A-21: Verify that healing was actually attempted (not silently skipped)
        const totalBefore = before.applied + before.failed;
        const totalAfter = kernel.healingStats.applied + kernel.healingStats.failed;
        expect(totalAfter).toBeGreaterThan(totalBefore);

        if (result.safe && result.errorText?.includes("AUTO-HEAL")) {
            expect(kernel.healingStats.applied).toBe(before.applied + 1);
        } else {
            expect(kernel.healingStats.failed).toBe(before.failed + 1);
        }
    });

    it("6. Clean code → healing does not activate → safe: true without heal errorText", async () => {
        dir = createTempProject({
            "app.ts": "export const x = 1;"
        });
        kernel = new NrekiKernel();
        kernel.boot(dir);

        const result = await kernel.interceptAtomicBatch([{
            targetFile: "app.ts",
            proposedContent: "export const x = 42;"
        }]);

        expect(result.safe).toBe(true);
        expect(result.errorText).toBeUndefined();
    });
});
