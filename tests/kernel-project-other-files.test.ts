/**
 * Project mode has to see what an edit breaks in the files that it does not touch (found 2026-12-25, in 14.0.0 to 14.3.0).
 *
 * It asked TypeScript for the files that an edit affects and trusted that list. With isolatedModules or
 * verbatimModuleSyntax the list holds the edited file alone. Without them it leaves out who sees the change through a
 * file whose own .d.ts reads the same, and whoever was checked in an edit that was refused. NREKI wrote the edit and
 * said that it had checked the whole project.
 *
 * Once it looks at every file, an error that is not of the edit refuses all the edits that come after. So what it
 * remembers of the other files has to be right: after a refused edit, and when something else changes unannounced.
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

function start(root: string): NrekiKernel {
    const kernel = new NrekiKernel();
    kernel.boot(root, "project");
    return kernel;
}

function project(options: Readonly<Record<string, boolean>>, files = FILES): { root: string; kernel: NrekiKernel } {
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "nreki-other-files-")));
    dirs.push(root);
    const compilerOptions = { target: "ES2022", module: "Node16", moduleResolution: "Node16", strict: true, noEmit: true, types: [], skipLibCheck: true, ...options };
    const all = { ...files, "package.json": '{"name":"x","type":"module"}', "tsconfig.json": JSON.stringify({ compilerOptions, include: ["src"] }) };
    for (const [name, text] of Object.entries(all)) {
        fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
        fs.writeFileSync(path.join(root, name), text);
    }
    return { root, kernel: start(root) };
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

    /** Checks one file, null to delete it, and takes it back. */
    const checkFile = async (kernel: NrekiKernel, targetFile: string, proposedContent: string | null): Promise<NrekiInterceptResult> => {
        const result = await kernel.interceptAtomicBatch([{ targetFile, proposedContent }]);
        await kernel.rollbackAll();
        return result;
    };
    const ALONE = "export const alone = 1;\n";
    /** `types.ts` gets a field from `adds.ts`, and `reads.ts` uses it, but only imports `passes.ts`. */
    const ADDS = 'import "./types.js";\ndeclare module "./types.js" { interface Result { extra: string } }\n';
    const ADDED = {
        ...FILES, "src/adds.ts": ADDS, "src/alone.ts": ALONE, "src/builds.ts": "export const built = 1;\n",
        "src/reads.ts": 'import { pass } from "./passes.js";\nexport const read: string = pass().extra;\n',
    };

    it.each([["is emptied", "export {};\n"], ["is deleted", null]])("sees who used what a file added to a module, once it %s", async (_what, text) => {
        const { kernel } = project(options, ADDED);
        for (let turn = 0; turn < 2; turn++) expect(errorsOf(await checkFile(kernel, "src/adds.ts", text))).toEqual(["src/reads.ts TS2339"]);
        expect(errorsOf(await checkFile(kernel, "src/alone.ts", ALONE + ALONE.replace("alone", "other")))).toEqual([]);
    });

    it("sees who used the globals of a file, once it declares none", async () => {
        const { kernel } = project(options, { ...FILES, "src/adds.ts": "export {};\ndeclare global { interface Array<T> { mine(): T } }\n", "src/uses.ts": "export const mine: number = [1].mine();\n" });
        expect(errorsOf(await checkFile(kernel, "src/adds.ts", "export {};\n"))).toEqual(["src/uses.ts TS2339"]);
    });

    it("does not keep the errors of a refused edit that adds to a module", async () => {
        const { kernel } = project(options, {
            ...FILES, "src/alone.ts": ALONE, "src/builds.ts": "export const built = 1;\n",
            "src/passes.ts": 'import type { Result } from "./types.js";\nexport declare function take(result: Result): void;\n',
            "src/reads.ts": 'import { take } from "./passes.js";\ntake({ ok: true });\n',
        });
        expect(errorsOf(await checkFile(kernel, "src/adds.ts", ADDS))).toEqual(["src/reads.ts TS2345"]);
        expect(errorsOf(await checkFile(kernel, "src/alone.ts", ALONE.replace("1", "2")))).toEqual([]);
    });

    it("does not keep the errors that a refused new file gave to the ones that waited for it", async () => {
        const waits = { "src/passes.ts": 'export { late } from "./late.js";\n', "src/reads.ts": 'import { late } from "./passes.js";\nexport const read: number = late;\n', "src/alone.ts": ALONE };
        const { kernel } = project(options, waits);
        expect(errorsOf(await checkFile(kernel, "src/late.ts", 'export const late = "a";\n'))).toEqual(["src/reads.ts TS2322"]);
        expect(errorsOf(await checkFile(kernel, "src/alone.ts", ALONE.replace("1", "2")))).toEqual([]);
        expect(errorsOf(await checkFile(kernel, "src/late.ts", "export const late = 1;\n"))).toEqual([]);
    });

    it.each(["as it was checked", "in another way", "not at all"])("goes on well after the check of a native edit that is then written %s", async how => {
        const waits = { "src/passes.ts": 'export { late } from "./late.js";\n', "src/reads.ts": 'import { late } from "./passes.js";\nexport const read = late(text => text.length);\n' };
        const { root, kernel } = project(options, waits), late = "export const late = (measure: (text: string) => number): number => measure('a');\n";
        const isThere = how !== "not at all"; // until that file is, `text` has no type
        expect((await kernel.previewAtomicBatch([{ targetFile: path.join(root, "src/late.ts"), proposedContent: late }])).safe).toBe(true);
        if (isThere) fs.writeFileSync(path.join(root, "src/late.ts"), how === "in another way" ? late.replace("text: string", "text: boolean") : late);
        await kernel.notifyExternalChange([path.join(root, "src/late.ts")]);
        expect(errorsOf(await checkFile(kernel, "src/passes.ts", `${waits["src/passes.ts"]}export const more = 1;\n`))).toEqual([]);
        expect(errorsOf(await checkFile(kernel, "src/more.ts", 'import { read } from "./reads.js";\nexport const more: string = read;\n'))).toEqual(isThere ? ["src/more.ts TS2322"] : []);
        expect(errorsOf(await checkFile(kernel, "src/passes.ts", "export {};\n"))).toEqual(["src/reads.ts TS2305", ...(isThere ? ["src/reads.ts TS7006"] : [])]);
    });

    /** The first time and the ones after it: before, only the first good edit was refused. */
    const expectGoodAndBad = async (kernel: NrekiKernel): Promise<void> => {
        for (let turn = 0; turn < 3; turn++) expect(errorsOf(await checkFile(kernel, "src/alone.ts", ALONE.replace("1", String(turn + 2))))).toEqual([]);
        expect(errorsOf(await checkFile(kernel, "src/alone.ts", ALONE.replace("alone", "alone: string")))).toEqual(["src/alone.ts TS2322"]);
    };

    it("does not blame an edit for a package that changed, came or went in node_modules", async () => {
        const uses = { "src/alone.ts": ALONE, "src/uses.ts": 'import type { Config } from "pkg";\nexport const config: Config = { name: "a" };\n' };
        const manifest = '{"name":"pkg","version":"1.0.0","types":"index.d.ts"}';
        const { root, kernel } = project(options, { ...uses, "node_modules/pkg/package.json": manifest, "node_modules/pkg/index.d.ts": "export interface Config { name: string }\n" });
        const folder = path.join(root, "node_modules/pkg");
        fs.writeFileSync(path.join(folder, "index.d.ts"), "export interface Config { name: string; must: 1 }\n");
        await expectGoodAndBad(kernel);
        fs.rmSync(folder, { recursive: true });
        await expectGoodAndBad(kernel);
        fs.mkdirSync(folder);
        fs.writeFileSync(path.join(folder, "package.json"), manifest);
        fs.writeFileSync(path.join(folder, "index.d.ts"), "export interface Config { name: number }\n");
        await expectGoodAndBad(kernel);
    });

    it("does not blame an edit for a file that changed a moment ago", async () => {
        const { root, kernel } = project(options, { ...FILES, "src/alone.ts": ALONE });
        fs.writeFileSync(path.join(root, "src/types.ts"), OTHER_TYPE);
        await expectGoodAndBad(kernel);
        // The one it edits, too.
        const broken = `${ALONE}export const broken: number = "a";\n`;
        fs.writeFileSync(path.join(root, "src/alone.ts"), broken);
        expect(errorsOf(await checkFile(kernel, "src/alone.ts", `${broken}export const more = 1;\n`))).toEqual([]);
        expect(errorsOf(await checkFile(kernel, "src/alone.ts", `${broken}export const more: string = 1;\n`))).toEqual(["src/alone.ts TS2322"]);
    });

    it.each([["nothing", undefined], ["a good edit", "export const alone = 2;\n"], ["a refused one", 'export const alone: number = "";\n']])(
        "notes the errors that a file brings when it comes back and nobody says so, with %s in between", async (_between, other) => {
        const { root } = project(options, { ...FILES, "src/alone.ts": "export const alone = 1;\n", "src/types.ts": OTHER_TYPE });
        fs.rmSync(path.join(root, "src/types.ts"));
        const kernel = start(root);
        fs.writeFileSync(path.join(root, "src/types.ts"), OTHER_TYPE); // git checkout
        const said = async (targetFile: string, proposedContent: string | null): Promise<string[] | "yes"> => {
            const result = await kernel.interceptAtomicBatch([{ targetFile, proposedContent }]);
            await kernel.rollbackAll();
            return result.safe ? "yes" : errorsOf(result);
        };
        if (other !== undefined) await said("src/alone.ts", other);
        // It breaks builds.ts and reads.ts as it is: that is not of the edit.
        for (let time = 0; time < 2; time++) expect(await said("src/types.ts", `${OTHER_TYPE}export const more = 1;\n`)).toBe("yes");
        expect(await said("src/types.ts", null)).toEqual(["src/builds.ts TS2307", "src/passes.ts TS2307"]);
    }, 60_000);

    it("does not trust the errors that another session saved to refuse an edit", async () => {
        const { root, kernel } = project(options, ADDED);
        await kernel.interceptAtomicBatch([{ targetFile: "src/alone.ts", proposedContent: ALONE.replace("1", "2") }]);
        await kernel.commitToDisk();
        expect(fs.existsSync(path.join(root, ".nreki/cache.tsbuildinfo"))).toBe(true);
        // Between the two, `reads.ts` loses the field that it uses, and TypeScript does not find it out.
        fs.rmSync(path.join(root, "src/adds.ts"));
        const next = start(root);
        const good = await next.interceptAtomicBatch([{ targetFile: "src/types.ts", proposedContent: OPTIONAL_FIELD }]);
        expect(errorsOf(good)).toEqual([]);
    });
});
