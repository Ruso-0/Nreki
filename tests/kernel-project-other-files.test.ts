/**
 * Project mode has to see what an edit breaks in the files that it does not touch (found 2026-12-25, in 14.0.0 to 14.3.0).
 *
 * It asked TypeScript for the files that an edit affects and trusted that list. With isolatedModules or
 * verbatimModuleSyntax the list holds the edited file alone. Without them it leaves out who sees the change through a
 * file whose own .d.ts reads the same, and whoever was checked in an edit that was refused. NREKI wrote the edit and
 * said that it had checked the whole project.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { NrekiKernel } from "../src/kernel/nreki-kernel.js";
import type { NrekiInterceptResult } from "../src/kernel/types.js";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }); });

const RESULT = "export interface Result { ok: boolean }\nexport interface Other { a: number }\n";
/** Three files: one that builds a Result, one that only passes it on, and one that sees it through the second. */
const FILES: Readonly<Record<string, string>> = {
    "src/types.ts": RESULT,
    "src/builds.ts": 'import type { Result } from "./types.js";\nexport const built: Result = { ok: true };\n',
    "src/passes.ts": 'import type { Result } from "./types.js";\nexport declare function pass(): Result;\n',
    "src/reads.ts": 'import { pass } from "./passes.js";\nexport const read: boolean = pass().ok;\n',
};
const ONE_MORE_FIELD = RESULT.replace("ok: boolean", "ok: boolean; must: number");
const OPTIONAL_FIELD = RESULT.replace("ok: boolean", "ok: boolean; may?: number");
const OTHER_TYPE = RESULT.replace("ok: boolean", "ok: string");

function project(options: Readonly<Record<string, boolean>>, files = FILES): { root: string; kernel: NrekiKernel } {
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "nreki-other-files-")));
    dirs.push(root);
    const compilerOptions = { target: "ES2022", module: "Node16", moduleResolution: "Node16", strict: true, noEmit: true, types: [], skipLibCheck: true, ...options };
    const all = { ...files, "package.json": '{"name":"x","type":"module"}', "tsconfig.json": JSON.stringify({ compilerOptions, include: ["src"] }) };
    for (const [name, text] of Object.entries(all)) {
        fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
        fs.writeFileSync(path.join(root, name), text);
    }
    const kernel = new NrekiKernel();
    kernel.boot(root, "project");
    return { root, kernel };
}

/** "file code" of each error, in order. */
const errorsOf = (result: NrekiInterceptResult): string[] => (result.structured ?? []).map(e => `${e.file} ${e.code}`).sort();
/** Checks the text of src/types.ts and takes it back, as a refused edit does. */
async function check(kernel: NrekiKernel, proposedContent: string): Promise<NrekiInterceptResult> {
    const result = await kernel.interceptAtomicBatch([{ targetFile: "src/types.ts", proposedContent }]);
    await kernel.rollbackAll();
    return result;
}

const OPTIONS: ReadonlyArray<[string, Readonly<Record<string, boolean>>]> = [
    ["isolatedModules", { isolatedModules: true }],
    ["verbatimModuleSyntax", { verbatimModuleSyntax: true }],
    ["neither of them", {}],
];

describe.each(OPTIONS)("project mode checks the files that an edit does not touch, with %s", (_name, options) => {
    it("refuses an edit that breaks the file that imports it", async () => {
        const { kernel } = project(options);
        const result = await check(kernel, ONE_MORE_FIELD);
        expect(result.safe).toBe(false);
        expect(errorsOf(result)).toEqual(["src/builds.ts TS2741"]);
    });

    it("refuses it as many times as it is sent", async () => {
        const { kernel } = project(options);
        for (let turn = 0; turn < 3; turn++) {
            expect(errorsOf(await check(kernel, ONE_MORE_FIELD))).toEqual(["src/builds.ts TS2741"]);
        }
    });

    it("sees the file that gets the change through another one, also after a good edit", async () => {
        const { kernel } = project(options);
        expect((await check(kernel, OPTIONAL_FIELD)).safe).toBe(true);
        const errors = errorsOf(await check(kernel, OTHER_TYPE));
        expect(errors).toEqual(["src/builds.ts TS2322", "src/reads.ts TS2322"]);
    });

    it("sees it when the file in between has no error of its own", async () => {
        const { kernel } = project(options, { ...FILES, "src/builds.ts": "export const built = 1;\n" });
        expect((await check(kernel, OPTIONAL_FIELD)).safe).toBe(true);
        expect(errorsOf(await check(kernel, OTHER_TYPE))).toEqual(["src/reads.ts TS2322"]);
    });

    it("accepts the good edit that follows a refused one", async () => {
        const { root, kernel } = project(options);
        expect((await check(kernel, ONE_MORE_FIELD)).safe).toBe(false);
        const good = await kernel.interceptAtomicBatch([{ targetFile: "src/types.ts", proposedContent: OPTIONAL_FIELD }]);
        expect(errorsOf(good)).toEqual([]);
        expect(good.safe).toBe(true);
        await kernel.commitToDisk();
        expect(fs.readFileSync(path.join(root, "src/types.ts"), "utf8")).toBe(OPTIONAL_FIELD);
        expect((await check(kernel, OTHER_TYPE)).safe).toBe(false);
    });

    it("accepts the edit that updates the other files with it", async () => {
        const { kernel } = project(options);
        const together = await kernel.interceptAtomicBatch([
            { targetFile: "src/types.ts", proposedContent: ONE_MORE_FIELD },
            { targetFile: "src/builds.ts", proposedContent: FILES["src/builds.ts"].replace("ok: true", "ok: true, must: 1") },
        ]);
        expect(errorsOf(together)).toEqual([]);
        expect(together.safe).toBe(true);
    });

    it("does not blame an edit for the old errors of the files that it makes TypeScript check again", async () => {
        const old = 'export const old: number = "a";\nexport const same: number = "a";\n';
        const { kernel } = project(options, { ...FILES, "src/builds.ts": FILES["src/builds.ts"] + old, "src/reads.ts": FILES["src/reads.ts"] + old });
        expect(kernel.getInitialErrorCount()).toBe(4);
        for (let turn = 0; turn < 2; turn++) expect(errorsOf(await check(kernel, OPTIONAL_FIELD))).toEqual([]);
        expect(errorsOf(await check(kernel, ONE_MORE_FIELD))).toEqual(["src/builds.ts TS2741"]);
    });

    it("tells a native tool that its edit breaks another file", async () => {
        const { root, kernel } = project(options);
        for (let turn = 0; turn < 2; turn++) {
            const preview = await kernel.previewAtomicBatch([{ targetFile: path.join(root, "src/types.ts"), proposedContent: ONE_MORE_FIELD }]);
            expect(preview.safe).toBe(false);
            expect(errorsOf(preview)).toEqual(["src/builds.ts TS2741"]);
        }
    });

    it("finds it when it reviews an edit that is already on disk", async () => {
        const { root, kernel } = project(options);
        fs.writeFileSync(path.join(root, "src/types.ts"), OTHER_TYPE);
        const review = await kernel.reviewAppliedEdits([{ targetFile: "src/types.ts", before: RESULT }], [], true);
        expect(errorsOf(review)).toEqual(["src/builds.ts TS2322", "src/reads.ts TS2322"]);
    });

    it("stops at the limit of errors in other files, and goes on well after it", async () => {
        const many = Object.fromEntries(Array.from({ length: 80 }, (_, i) => [`src/user${i}.ts`, FILES["src/builds.ts"]]));
        const { kernel } = project(options, { "src/types.ts": RESULT, ...many });
        const refused = await check(kernel, ONE_MORE_FIELD);
        expect(refused.safe).toBe(false);
        expect(refused.structured?.find(e => e.code === "TS9999")?.message).toContain("Cascade exceeded threshold (70). 71 errors in non-edited files.");
        expect(refused.structured?.filter(e => e.code === "TS2741").length).toBe(71);
        expect((await check(kernel, OPTIONAL_FIELD)).safe).toBe(true);
        expect((await check(kernel, ONE_MORE_FIELD)).safe).toBe(false);
    });
});
