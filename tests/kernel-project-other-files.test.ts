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
import * as ts from "typescript";
import { afterEach, describe, expect, it } from "vitest";
import { TsCompilerWrapper } from "../src/kernel/backends/ts-compiler-wrapper.js";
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

function start(root: string, mode: "project" | "file" = "project"): NrekiKernel {
    const kernel = new NrekiKernel();
    kernel.boot(root, mode);
    return kernel;
}

type Options = Readonly<Record<string, boolean | string | readonly string[] | Readonly<Record<string, readonly string[]>>>>;

function project(options: Options, files: Readonly<Record<string, string>> = FILES): { root: string; kernel: NrekiKernel } {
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

/** Changes a comment of a file. From when TypeScript has written its .d.ts once, it goes by that it still says the same. */
async function touch(root: string, kernel: NrekiKernel, name: string): Promise<void> {
    fs.appendFileSync(path.join(root, name), "// Passes it on.\n");
    await kernel.notifyExternalChange([path.join(root, name)]);
}

const OPTIONS: ReadonlyArray<[string, Readonly<Record<string, boolean>>]> = [
    ["isolatedModules", { isolatedModules: true }],
    ["verbatimModuleSyntax", { verbatimModuleSyntax: true }],
    ["assumeChangesOnlyAffectDirectDependencies", { assumeChangesOnlyAffectDirectDependencies: true }],
    ["none of them", {}],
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
        const { root, kernel } = project(options, { ...FILES, "src/builds.ts": "export const built = 1;\n" });
        expect((await check(kernel, OPTIONAL_FIELD)).safe).toBe(true);
        expect(errorsOf(await check(kernel, OTHER_TYPE))).toEqual(["src/reads.ts TS2322"]);
        await touch(root, kernel, "src/passes.ts");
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
        expect(kernel.getBaselineErrorCount()).toBe(4);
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
    });

    /** Edits a file that nobody uses, sets the config up again as `change` says, and checks what is of the edit. */
    const UNUSED = "const unused = 1;\nexport {};\n";
    const forbidsUnused = (root: string): string => fs.readFileSync(path.join(root, "tsconfig.json"), "utf8").replace('"strict":true', '"strict":true,"noUnusedLocals":true');
    it.each<[string, (root: string, kernel: NrekiKernel) => Promise<void> | void]>([
        ["an edit of NREKI", async (root, kernel) => {
            expect((await kernel.interceptAtomicBatch([{ targetFile: "tsconfig.json", proposedContent: forbidsUnused(root) }])).safe).toBe(true);
            await kernel.commitToDisk();
        }],
        ["somebody that says nothing", root => {
            fs.writeFileSync(path.join(root, "tsconfig.json"), forbidsUnused(root));
        }],
        ["somebody while an edit is checked", async (root, kernel) => {
            await kernel.interceptAtomicBatch([{ targetFile: "src/alone.ts", proposedContent: ALONE.replace("1", "9") }]);
            fs.writeFileSync(path.join(root, "tsconfig.json"), forbidsUnused(root));
            await kernel.rollbackAll();
        }],
        ["the install of the package that it extends", root => {
            fs.writeFileSync(path.join(root, "node_modules/base/tsconfig.json"), '{"compilerOptions":{"noUnusedLocals":true}}');
        }],
    ])("goes by the options that the config has after %s", async (_who, change) => {
        for (const isGoodFirst of [true, false]) {
            const { root } = project(options, { ...FILES, "src/alone.ts": ALONE, "src/unused.ts": UNUSED, "node_modules/base/tsconfig.json": "{}" });
            const file = path.join(root, "tsconfig.json");
            fs.writeFileSync(file, `{"extends":"base/tsconfig.json",${fs.readFileSync(file, "utf8").slice(1)}`);
            const kernel = start(root);
            expect(errorsOf(await checkFile(kernel, "src/alone.ts", `${ALONE}const unused = 1;\n`))).toEqual([]);
            await change(root, kernel);
            // The error that unused.ts has now is not of these edits.
            if (isGoodFirst) await expectGoodAndBad(kernel);
            expect(errorsOf(await checkFile(kernel, "src/alone.ts", `${ALONE}const unused = 1;\n`))).toEqual(["src/alone.ts TS6133"]);
            await expectGoodAndBad(kernel);
        }
    });

    it("does not blame an edit for what changes when package.json gives another format to the files", async () => {
        const { root, kernel } = project(options, { ...FILES, "src/alone.ts": ALONE, "src/waits.ts": "export const waited = await Promise.resolve(1);\n" });
        fs.writeFileSync(path.join(root, "package.json"), '{"name":"x"}'); // and `await` out of a function is for modules only
        await expectGoodAndBad(kernel);
    });

    it.each<[string, Options, string, string, string]>([
        ["a file and a folder", {}, "src/price.ts", "src/price/index.ts", "./price"],
        ["the two folders of an alias", { paths: { "#all/*": ["./first/*", "./src/second/*"] } }, "first/price.ts", "src/second/price.ts", "#all/price"],
        ["the two files of an alias", { paths: { "#price": ["./first/price.ts", "./src/other/index.ts"] } }, "first/price.ts", "src/other/index.ts", "#price"],
        ["the two folders of any name", { paths: { "*": ["./*", "./src/types/*"] } }, "src/price.ts", "src/types/src/price.ts", "src/price"],
        ["two folders that are taken for one", { rootDirs: ["./src", "./src/made"] }, "src/price.ts", "src/made/price.ts", "./price"],
        ["two endings", { moduleSuffixes: [".web", ""] }, "src/price/index.web.ts", "src/price/index.ts", "./price"],
    ])("sees who gets one file in the place of another: %s", async (_what, extra, first, second, from) => {
        const asNumber = "export const price: number = 1;\n", asText = 'export const price: string = "1";\n';
        const { root, kernel } = project({ ...options, module: "ESNext", moduleResolution: "Bundler", ...extra }, {
            [first]: asNumber, [second]: asText,
            "src/passes.ts": `export { price } from "${from}";\n`, "src/reads.ts": 'import { price } from "./passes";\nexport const read: number = price;\n',
        });
        await touch(root, kernel, "src/passes.ts");
        for (let turn = 0; turn < 2; turn++) expect(errorsOf(await checkFile(kernel, first, null))).toEqual(["src/reads.ts TS2322"]);
        fs.rmSync(path.join(root, first));
        fs.writeFileSync(path.join(root, second), asNumber);
        await kernel.notifyExternalChange([path.join(root, first), path.join(root, second)]);
        expect(errorsOf(await checkFile(kernel, first, asText))).toEqual(["src/reads.ts TS2322"]);
        expect(errorsOf(await checkFile(kernel, first, asNumber))).toEqual([]);
    });

    it.each<[string, string, string, string, string, Options?]>([
        ["a private member", "export class Shop {\n    private total(of: string) { return of.length; }\n    all(): void { this.total(\"a\"); }\n}\n",
            "return of.length;", "return of;", 'import { Shop } from "./shop.js";\nexport const total: number = new Shop()["total"]("a");\n'],
        ["a member that a private constructor declares", "export class Shop {\n    private constructor(private of: string) {}\n    static open(): Shop { return new Shop(\"a\"); }\n    all(): string { return `${this.of}`; }\n}\n",
            "of: string)", "of: string | number)", 'import { Shop } from "./shop.js";\nexport const of: string = Shop.open()["of"];\n'],
        ["a type of inside a function", "export function shop() {\n    interface Total { count: number }\n    const total: Total = { count: 1 };\n    return total;\n}\n",
            "count: number }\n    const total: Total = { count:", "sum: number }\n    const total: Total = { sum:", 'import { shop } from "./shop.js";\nexport const total: number = shop().count;\n'],
        ["a function that never comes back", "export const shop: (why: string) => never = why => { throw new Error(why); };\n",
            "shop: (why: string) => never = why =>", "shop = (why: string): never =>", 'import { shop } from "./shop.js";\nexport function read(of?: string): string {\n    if (of === undefined) shop("no");\n    return of;\n}\n'],
        ["a function that asserts", "export const shop: (of?: string) => asserts of is string = of => {\n    if (of === undefined) throw new Error(\"no\");\n};\n",
            "shop: (of?: string) => asserts of is string = of =>", "shop = (of?: string): asserts of is string =>", 'import { shop } from "./shop.js";\nexport function read(of?: string): string {\n    shop(of);\n    return of;\n}\n'],
        ["a method that never comes back", "export class Shop { static stop: (why: string) => never = why => { throw new Error(why); }; }\n",
            "stop: (why: string) => never = why =>", "stop = (why: string): never =>", 'import { Shop } from "./shop.js";\nexport function read(of?: string): string {\n    if (of === undefined) Shop.stop("no");\n    return of;\n}\n'],
        ["the types that a private member takes", "export class Shop { private first<T extends string>(of: T): T { return of; } all(): void { this.first(\"a\"); } }\n",
            'T extends string', 'T extends "a"', 'import { Shop } from "./shop.js";\nexport const first: string = new Shop()["first"]("b");\n'],
        ["what a private member takes when nobody wrote it", "const base = 1;\nexport class Shop { private first(of = base): number { return 1; } all(): void { this.first(); } }\n",
            "base = 1", 'base = "1"', 'import { Shop } from "./shop.js";\nexport const first: number = new Shop()["first"](2);\n'],
        ["a private member that can be missing", "export class Shop { private of: string = \"a\"; all(): string { return `${this.of}`; } }\n",
            'of: string = "a"', 'of: string | undefined = "a"', 'import { Shop } from "./shop.js";\nexport const of: string = new Shop()["of"];\n'],
        ["the type of a value that a private member takes", "const START = { size: 1 };\ntype Start = typeof START;\nexport class Shop { private of: Start = START; all(): string { return `${this.of.size}`; } }\n",
            "size: 1", 'size: "1"', 'import { Shop } from "./shop.js";\nexport const size: number = new Shop()["of"].size;\n'],
        ["what a function gives to a private member", "function open() { return { size: 1 }; }\nexport class Shop { private of?: ReturnType<typeof open>; all(): void { this.of = open(); } }\n",
            "size: 1", 'size: "1"', 'import { Shop } from "./shop.js";\nexport const size: number = new Shop()["of"]?.size ?? 0;\n'],
        ["a class for inside, in a private member", "class Till { size = 1; }\nexport class Shop { private till = new Till(); all(): string { return `${this.till.size}`; } }\n",
            "size = 1", 'size = "1"', 'import { Shop } from "./shop.js";\nexport const size: number = new Shop()["till"].size;\n'],
        ["what a class for inside is of, in a private member", "class Till<T> { size?: T; }\nclass Own extends Till<number> {}\nexport class Shop { private till: Own = new Own(); all(): string { return `${this.till.size}`; } }\n",
            "Till<number>", "Till<string>", 'import { Shop } from "./shop.js";\nexport const size: number = new Shop()["till"].size ?? 0;\n'],
        ["a namespace for inside, in a private member", "namespace Tools { export interface Size { of: number } }\nexport class Shop { private size?: Tools.Size; all(): string { return `${this.size?.of}`; } }\n",
            "of: number", "of: string", 'import { Shop } from "./shop.js";\nexport const size: number = new Shop()["size"]?.of ?? 0;\n'],
        ["which type of another file a private member takes", 'import type { Till } from "./first.js";\nexport class Shop { private till?: Till; all(): string { return `${this.till?.size}`; } }\n',
            "{ Till }", "{ Other as Till }", 'import { Shop } from "./shop.js";\nexport const size: number = new Shop()["till"]?.size ?? 0;\n'],
        ["which of two files gives its type to a private member", 'import type Till from "./first.js";\nimport type { Other } from "./second.js";\nconst all: Other[] = [];\nexport class Shop { private till?: Till; all(): string { return `${this.till?.size}${all.length}`; } }\n',
            'Till from "./first.js";\nimport type { Other } from "./second.js"', 'Till from "./second.js";\nimport type { Other } from "./first.js"', 'import { Shop } from "./shop.js";\nexport const size: number = new Shop()["till"]?.size ?? 0;\n'],
        ["a method of a class of inside a function that never comes back", "export function open() { return class { stop: (why: string) => never = why => { throw new Error(why); }; }; }\n",
            "stop: (why: string) => never = why =>", "stop = (why: string): never =>", 'import type { open } from "./shop.js";\nexport function read(shop: InstanceType<ReturnType<typeof open>>, of?: string): string {\n    if (of === undefined) shop.stop("no");\n    return of;\n}\n'],
        ["a type behind another one of inside a function", "export function shop() {\n    interface Price { of?: number }\n    interface Total { price: Price }\n    const total: Total = { price: {} };\n    return total;\n}\n",
            "of?: number", "of?: string", 'import { shop } from "./shop.js";\nexport const total: number = shop().price.of ?? 0;\n'],
        ["what is only for inside", "/** @internal */\nexport const shop = 1;\n", "shop = 1", 'shop = "1"', 'import { shop } from "./shop.js";\nexport const total: number = shop;\n', { stripInternal: true }],
    ])("sees who uses %s, that the .d.ts of the file does not say", async (_what, shop, was, is, uses, more = {}) => {
        const till = (size: string): string => `export interface Till { size: ${size} }\nexport interface Other { size: string }\nexport default Till;\n`;
        const { root, kernel } = project({ ...options, ...more }, { "src/shop.ts": shop, "src/uses.ts": uses, "src/first.ts": till("number"), "src/second.ts": till("string") });
        // An edit that changes nothing for the others, written: now TypeScript has the .d.ts to compare.
        const next = `${shop}// one\n`;
        expect((await kernel.previewAtomicBatch([{ targetFile: "src/shop.ts", proposedContent: next }])).safe).toBe(true);
        fs.writeFileSync(path.join(root, "src/shop.ts"), next);
        await kernel.notifyExternalChange([path.join(root, "src/shop.ts")]);
        for (let turn = 0; turn < 2; turn++) {
            expect(new Set((await checkFile(kernel, "src/shop.ts", next.replace(was, is))).structured?.map(e => e.file))).toEqual(new Set(["src/uses.ts"]));
            expect(errorsOf(await checkFile(kernel, "src/shop.ts", `${next}// two\n`))).toEqual([]);
        }
    });

    const addsGlobal = (name: string): string => `export {};\ndeclare global { interface Array<T> { ${name}(): T } }\n`;
    it("does not make an error of its own by asking for the types of a file that is not checked yet", async () => {
        // `tsc` gives one error in each, TS2345. When the type of `seen` is asked for first, TypeScript gives another one, TS2339.
        const starts = (inside: string): string => `declare function on(call: (event: unknown) => void): void;\nexport function start(): void {\n    on(({ of }) => {\n        ${inside}\n    });\n}\n`;
        const texts = { "src/first.ts": starts("const seen = of;\n        void seen;"), "src/second.ts": starts("void class { private seen = of; };") };
        const { kernel } = project(options, texts);
        for (const [name, text] of Object.entries(texts)) {
            expect(errorsOf(await checkFile(kernel, name, `${text}// one\n`))).toEqual([]);
            expect(errorsOf(await checkFile(kernel, name, `${text}export const one: number = "a";\n`))).toEqual([`${name} TS2322`]);
        }
    });

    it("sees what a private member gives when a package is installed twice, that TypeScript takes for one", async () => {
        const lib = { "package.json": '{"name":"lib","version":"1.0.0"}', "index.d.ts": "export declare class Lib { private own; }\n" };
        const twice = ["node_modules/lib", "node_modules/other/node_modules/lib"].flatMap(at => Object.entries(lib).map(([name, text]): [string, string] => [`${at}/${name}`, text]));
        const shop = (one: string): string => `import { Lib } from "lib";\nimport { other } from "other";\nexport class Shop { private of = ${one}; all(): Lib[] { return this.of ? [other(), new Lib()] : []; } }\n`;
        const { kernel } = project(options, {
            ...Object.fromEntries(twice), "node_modules/other/package.json": '{"name":"other","version":"1.0.0"}',
            "node_modules/other/index.d.ts": 'import { Lib } from "lib";\nexport declare function other(): Lib;\n',
            "src/shop.ts": shop("1"), "src/uses.ts": 'import { Shop } from "./shop.js";\nexport const of: number = new Shop()["of"];\n',
        });
        expect(errorsOf(await checkFile(kernel, "src/shop.ts", shop("2")))).toEqual([]);
        expect(errorsOf(await checkFile(kernel, "src/shop.ts", shop('"a"')))).toEqual(["src/uses.ts TS2322"]);
        expect(errorsOf(await checkFile(kernel, "src/shop.ts", shop("3")))).toEqual([]);
    });

    it("does not take an old error for a new one after a deletion that was taken back", async () => {
        const shared = (type: string): string => `export {};\ndeclare global { interface Shared { b: ${type} } }\n`;
        const { root, kernel } = project(options, { "src/first.ts": shared("number"), "src/second.ts": shared("string"), "src/adds.ts": addsGlobal("mine"), "src/alone.ts": ALONE });
        fs.writeFileSync(path.join(root, "src/adds.ts"), addsGlobal("yours")); // unannounced: the next edit has to look at all of it again
        for (const file of ["src/first.ts", "src/adds.ts", "src/alone.ts"]) expect([file, ...errorsOf(await checkFile(kernel, file, null))]).toEqual([file]);
    });

    it("does not take a new error for an old one after a deletion that was taken back", async () => {
        const globals = "interface Shared { a: number }\ndeclare const G: Shared;\n";
        const { root, kernel } = project(options, {
            "src/globals.d.ts": globals, "src/more.d.ts": "interface Shared { a: string }\n", "src/uses.ts": "export const used: number = G.a;\n", "src/adds.ts": addsGlobal("mine"),
        });
        for (const name of ["yours", "theirs"]) {
            fs.writeFileSync(path.join(root, "src/adds.ts"), addsGlobal(name));
            expect((await checkFile(kernel, "src/globals.d.ts", null)).structured?.map(e => e.file)).toEqual(["src/uses.ts"]);
            expect(errorsOf(await checkFile(kernel, "src/globals.d.ts", globals.replace("a:", "b:")))).toEqual(["src/uses.ts TS2322"]);
            expect(errorsOf(await checkFile(kernel, "src/globals.d.ts", globals.replace("}", "; b: 1 }")))).toEqual([]);
        }
    });

    it("does not blame an edit for a file that came without notice, once others find it", async () => {
        const { root, kernel } = project(options, { "src/reads.ts": 'import { late } from "./late.js";\nexport const read: number = late;\n', "src/alone.ts": ALONE });
        fs.writeFileSync(path.join(root, "src/late.ts"), 'export const late = 1;\nexport const wrong: string = 1;\n');
        for (let turn = 0; turn < 2; turn++) {
            expect(errorsOf(await checkFile(kernel, "src/alone.ts", null))).toEqual([]);
            expect(errorsOf(await checkFile(kernel, "src/more.ts", "export const more: string = 1;\n"))).toEqual(["src/more.ts TS2322"]);
        }
    });

    it("does not blame an edit for a global that went away between two sessions", async () => {
        const uses = "export const mine: number = [1].mine();\n";
        const { root, kernel } = project(options, { ...FILES, "src/alone.ts": ALONE, "src/adds.ts": "export {};\ndeclare global { interface Array<T> { mine(): T } }\n", "src/uses.ts": uses });
        expect((await kernel.interceptAtomicBatch([{ targetFile: "src/alone.ts", proposedContent: ALONE.replace("1", "2") }])).safe).toBe(true);
        await kernel.commitToDisk();
        fs.writeFileSync(path.join(root, "src/adds.ts"), "export {};\n");
        const next = start(root);
        for (let turn = 0; turn < 2; turn++) expect(errorsOf(await checkFile(next, "src/uses.ts", `${uses}export const more = ${turn};\n`))).toEqual([]);
        expect(errorsOf(await checkFile(next, "src/uses.ts", `${uses}export const more = [1].yours();\n`))).toEqual(["src/uses.ts TS2339"]);
    });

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

it.each(["file", "project"] as const)("finds the data that a file waits for when it comes, in %s mode", async mode => {
    const waits = 'import late from "./late.json";\nexport const waited: number = late.n;\n', data = '{"n":"a"}';
    const { root } = project({ resolveJsonModule: true, module: "esnext", moduleResolution: "bundler" }, { "src/waits.ts": waits });
    const kernel = start(root, mode), errorsWith = async (targetFile: string, proposedContent: string): Promise<string[]> => {
        const result = await kernel.interceptAtomicBatch([{ targetFile, proposedContent }], ["src/waits.ts"]);
        await kernel.rollbackAll();
        return errorsOf(result);
    };
    expect(await errorsWith("src/late.json", data)).toEqual(["src/waits.ts TS2322"]);
    expect(await errorsWith("src/late.json", '{"n":1}')).toEqual([]);
    // Written by another: its error is not of the next edit.
    fs.writeFileSync(path.join(root, "src/late.json"), data);
    await kernel.notifyExternalChange([path.join(root, "src/late.json")]);
    expect(await errorsWith("src/waits.ts", `${waits}// The same.\n`)).toEqual([]);
    expect(await errorsWith("src/waits.ts", `${waits}export const more: number = late.n;\n`)).toEqual(["src/waits.ts TS2322"]);
});

it.each(["file", "project"] as const)("looks for the imports again when a package.json changes, in %s mode", async mode => {
    const manifest = (exports: Readonly<Record<string, string>>): string => JSON.stringify({ name: "b", type: "module", exports });
    const all = manifest({ "./one": "./one.ts", "./two": "./two.ts" }), less = manifest({ "./one": "./one.ts" });
    const reads = 'import { two } from "b/two";\nexport const read: number = two;\n';
    const { root } = project({}, { "src/reads.ts": reads, "b/package.json": all, "b/one.ts": "export const one = 1;\n", "b/two.ts": "export const two = 2;\n" });
    fs.mkdirSync(path.join(root, "node_modules"));
    fs.symlinkSync(path.join(root, "b"), path.join(root, "node_modules/b"), "junction");
    const kernel = start(root, mode), errorsWith = async (targetFile: string, proposedContent: string): Promise<string[]> => {
        const result = await kernel.interceptAtomicBatch([{ targetFile, proposedContent }], ["src/reads.ts"]);
        await kernel.rollbackAll();
        return errorsOf(result);
    };
    expect(await errorsWith("b/package.json", less)).toEqual(["src/reads.ts TS2307"]);
    expect(await errorsWith("src/reads.ts", `${reads}// The same.\n`)).toEqual([]);
    // Written by another: its error is not of the next edit.
    fs.writeFileSync(path.join(root, "b/package.json"), less);
    await kernel.notifyExternalChange([path.join(root, "b/package.json")]);
    expect(await errorsWith("src/reads.ts", `${reads}// The same.\n`)).toEqual([]);
    expect(await errorsWith("src/reads.ts", reads.replace("b/two", "b/one"))).toEqual(["src/reads.ts TS2305"]);
    expect(await errorsWith("b/package.json", all)).toEqual([]);
});

/** `texts`: what each file says now, over what the disk has. */
function backendOf(root: string, texts: ReadonlyMap<string, string> = new Map()): TsCompilerWrapper {
    const backend = new TsCompilerWrapper(), textOf = (name: string): string | undefined => texts.get(path.basename(name)) ?? ts.sys.readFile(name);
    backend.initConfig(root);
    backend.createCompilerInfra(root, {
        readFile: textOf, fileExists: name => ts.sys.fileExists(name), directoryExists: name => ts.sys.directoryExists(name),
        getModifiedTime: () => new Date(0), getScriptVersion: () => "1", getScriptSnapshot: () => undefined,
    });
    backend.updateProgram();
    return backend;
}

it("checks only the edited file again while nobody else can see what changed", () => {
    const shop = [
        "class Till { private count = 1; all(): number { return this.count; } }", "interface Total { sum: number }", "const rate = 1;",
        "export class Shop { private total(): Total { return { sum: rate + new Till().all() }; } sum(): number { return this.total().sum; } }",
        "export const stop: () => never = () => { throw new Error(); };",
    ];
    const { root } = project({}, { "src/shop.ts": shop.join("\n"), "src/uses.ts": 'import { Shop } from "./shop.js";\nexport const sum: number = new Shop()["total"]().sum;\n' });
    const texts = new Map<string, string>(), backend = backendOf(root, texts);
    const checked = (...lines: readonly string[]): string[] => {
        texts.set("shop.ts", lines.join("\n"));
        backend.updateProgram();
        const names: string[] = [];
        for (let next = backend.tsBuilder?.getSemanticDiagnosticsOfNextAffectedFile(); next; next = backend.tsBuilder?.getSemanticDiagnosticsOfNextAffectedFile()) {
            if ("fileName" in next.affected) names.push(path.basename(next.affected.fileName));
        }
        return names.sort();
    };
    checked(...shop); // the first time, all of them
    checked(...shop, "// one"); // and the first change of a file, with the ones that use it
    expect(checked(...shop, "const mine = 1, own = () => mine; interface Mine { a: 1 } class Own { private a = mine; }")).toEqual(["shop.ts"]);
    expect(checked(...shop, "function inner() { const sum = 1; return sum; }")).toEqual(["shop.ts"]);
    expect(checked(shop[0].replace("count = 1", "count: number | undefined = 1"), ...shop.slice(1))).toEqual(["shop.ts"]);
    // The type of a private member of what it exports, that a test reaches with brackets.
    expect(checked(shop[0], "interface Total { sum: number; tax?: 1 }", ...shop.slice(2))).toEqual(["shop.ts", "uses.ts"]);
});

it("keeps what a build knows each time that it goes back to it", () => {
    const backend = backendOf(project({}).root);
    const build = backend.tsBuilder;
    while (build?.getSemanticDiagnosticsOfNextAffectedFile()) { /* the first time, all of them */ }
    // Every 100 edits it starts a build from nothing. One that goes back is not an edit.
    for (let time = 0; time < 150; time++) {
        backend.updateProgram(build);
        expect([time, backend.tsBuilder?.getSemanticDiagnosticsOfNextAffectedFile()]).toEqual([time, undefined]);
    }
});
