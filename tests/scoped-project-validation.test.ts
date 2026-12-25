import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import ts from "typescript";
import { afterEach, expect, it, vi } from "vitest";
import { ensureHologramReady } from "../src/handlers/code/kernel-bridge.js";
import { standaloneContractError, TsCompilerWrapper } from "../src/kernel/backends/ts-compiler-wrapper.js";
import { NrekiKernel } from "../src/kernel/nreki-kernel.js";

const roots: string[] = [];
function project(files: Record<string, string>): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-scoped-"));
    roots.push(dir);
    for (const [name, content] of Object.entries(files)) {
        const file = path.join(dir, name);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, content);
    }
    return dir;
}
afterEach(() => {
    vi.restoreAllMocks();
    for (const dir of roots.splice(0)) fs.rmSync(dir, { force: true, recursive: true, maxRetries: 3 });
});

it("checks the worktree's own consumers and ignores pre-existing errors in standalone validation", async () => {
    const dir = project({
        "tsconfig.json": '{"compilerOptions":{"strict":false,"types":[]},"include":["src"]}',
        "src/price.ts": "export const price = 0;",
        "tree/.git": "gitdir: ../.git/worktrees/tree",
        "tree/tsconfig.json": '{"compilerOptions":{"strict":true,"types":[]},"include":["src"]}',
        "tree/src/price.ts": 'export function price() { return "20"; }',
        "tree/src/consumer.ts": 'import { price } from "./price"; export const amount: string = price();',
        "tree/src/old.ts": 'export const preexisting: number = "invalid";',
    });
    const file = path.join(dir, "tree", "src", "price.ts");
    const before = new Map([[file, fs.readFileSync(file, "utf8")]]);
    const check = (value: string) => standaloneContractError(dir, before,
        new Map([[file, "export function price() { return " + value + "; }"]]));
    expect(await check("null")).toMatch(/consumer\.ts.*TS2322/);
    expect(await check('"21"')).toBeNull();
    expect(fs.readFileSync(file, "utf8")).toBe(before.get(file));
});

it("checks a worktree with the config of the project too, when that one names it", async () => {
    const dir = project({
        "tsconfig.json": '{"compilerOptions":{"strict":true,"types":[]},"include":["tree"]}', "tree/.git": "gitdir: ../.git/worktrees/tree",
        "tree/tsconfig.json": '{"compilerOptions":{"noUnusedLocals":true,"types":[]}}', "tree/a.ts": "export {};\n",
    });
    const kernel = new NrekiKernel();
    kernel.boot(dir, "file");
    const answer = await kernel.interceptAtomicBatch([{ targetFile: "tree/a.ts", proposedContent: "export {};\nfunction f(x) { return x; }\n" }]);
    expect(answer.structured?.map(e => e.code).sort()).toEqual(["TS6133", "TS7006"]);
});

it("parses once, for the code before an edit and after it, what the edit leaves as it was", async () => {
    const files = {
        "package.json": '{"type":"commonjs"}',
        "tsconfig.json": '{"compilerOptions":{"strict":true,"module":"nodenext","moduleResolution":"nodenext","types":[]}}',
        "price.ts": "export const price: number = 1;",
        "client.ts": "import { price } from './price.js'; export const copy: number = price;",
    };
    const dir = project(files), at = (name: string) => path.join(dir, name);
    const programs = vi.spyOn(TsCompilerWrapper.prototype, "_injectBuilderProgram");
    const check = async (changes: Partial<typeof files>) => {
        programs.mockClear();
        const before = new Map(Object.keys(changes).map(name => [at(name), fs.readFileSync(at(name), "utf8")]));
        const error = await standaloneContractError(dir, before, new Map(Object.entries(changes).map(([name, text]) => [at(name), text])));
        const [old, now] = programs.mock.calls.map(([builder]) => builder.getProgram());
        const parsedAgain = now.getSourceFiles().filter(file => old.getSourceFile(file.fileName) !== file).map(file => path.basename(file.fileName));
        return { error, parsedAgain, format: now.getSourceFile(at("client.ts"))?.impliedNodeFormat };
    };
    expect(await check({ "price.ts": "export const price: number = 2;" }))
        .toEqual({ error: null, parsedAgain: ["price.ts"], format: ts.ModuleKind.CommonJS });
    // The same text is another module once package.json says so.
    expect(await check({ "price.ts": "export const price: number = 2;", "package.json": '{"type":"module"}' }))
        .toEqual({ error: null, parsedAgain: ["price.ts", "client.ts"], format: ts.ModuleKind.ESNext });
});

it.each(["file", "hologram"] as const)("scopes diagnostics after a %s commit and validates the next edit from disk", async mode => {
    const dir = project({
        "tsconfig.json": '{"compilerOptions":{"strict":true,"skipLibCheck":true,"types":[]}}',
        "globals.d.ts": "declare const externalNumber: number;",
        "a.ts": "export const value: number = 'old error';",
        "b.ts": "import { value } from './a'; export const copy: number = value;",
    });
    const kernel = new NrekiKernel();
    await ensureHologramReady(kernel, mode, dir);
    kernel.boot(dir, mode);
    const ambientRoots = kernel.getTrackedFiles();
    const capture = vi.spyOn(TsCompilerWrapper.prototype, "captureBaseline");
    for (const [targetFile, proposedContent] of [
        ["a.ts", "export const value: number = externalNumber;"],
        ["b.ts", "import { value } from './a'; export const copy = value + 1;"],
    ]) {
        expect((await kernel.interceptAtomicBatch([{ targetFile, proposedContent }])).safe).toBe(true);
        await kernel.commitToDisk();
        expect(kernel.getStagingSize()).toBe(0);
        expect(kernel.getCurrentErrorCount()).toBe(0);
        expect(kernel.getTrackedFiles()).toBe(ambientRoots);
        expect(fs.readFileSync(path.join(dir, targetFile), "utf8")).toBe(proposedContent);
    }
    expect(capture.mock.calls.length).toBeGreaterThan(0);
    expect(capture.mock.calls.every(([files]) => files !== undefined)).toBe(true);
    const bad = await kernel.interceptAtomicBatch([{ targetFile: "b.ts", proposedContent:
        "import { value } from './a'; export const copy: string = value;" }]);
    expect(bad.errorText).toContain("TS2322");
    expect(kernel.getStagingSize()).toBe(0);
    expect(kernel.getTrackedFiles()).toBe(ambientRoots);
});

it("checks warm subproject edits against current importers, config and file membership after discarded previews", async () => {
    const dir = project({
        "package.json": "{}",
        "api/base.json": '{"compilerOptions":{"strict":true,"skipLibCheck":true,"types":[]}}',
        "api/tsconfig.json": '{"extends":"./base.json"}',
        "api/model.ts": "export const value: number = 1;",
        "api/client.ts": "import {value} from './model'; export const copy: number = value;",
    });
    const backend = new TsCompilerWrapper();
    backend.initConfig(dir);
    const check = (proposedContent: string | null) => backend.validateEnclosingSubconfigs([{ targetFile: "api/model.ts", proposedContent }]);
    expect((await check("export const value: string = 'x';")).errors).toContainEqual(expect.objectContaining({
        file: "api/client.ts", code: "TS2322",
    }));
    expect((await check("export const value: number = 2;")).errors).toEqual([]);
    expect((await check(null)).errors).toContainEqual(expect.objectContaining({ file: "api/client.ts", code: "TS2307" }));
    const nullValue = "export const value: number = null;";
    expect((await check(nullValue)).errors).toContainEqual(expect.objectContaining({ code: "TS2322" }));
    fs.writeFileSync(path.join(dir, "api/base.json"), '{"compilerOptions":{"strict":false,"skipLibCheck":true,"types":[]}}');
    expect((await check(nullValue)).errors).toEqual([]);
    fs.writeFileSync(path.join(dir, "api/client.ts"), "export const copy = 0;");
    expect((await check("export const value: string = 'x';")).errors).toEqual([]);
    fs.writeFileSync(path.join(dir, "api/new.ts"), "import {value} from './model'; export const copy: number = value;");
    expect((await check("export const value: string = 'x';")).errors).toContainEqual(expect.objectContaining({
        file: "api/new.ts", code: "TS2322",
    }));
});

it.each<[string, Record<string, string>, string, string | null]>([
    ["a private member", {
        "shop.ts": "export class Shop { private total() { return 1; } all() { return `${this.total()}`; } }",
        "uses.ts": "import { Shop } from './shop'; export const total: number = new Shop()['total']();",
    }, "shop.ts", "export class Shop { private total() { return '1'; } all() { return `${this.total()}`; } }"],
    ["a global that goes away", {
        "adds.ts": "export {}; declare global { interface Array<T> { mine(): T } }", "uses.ts": "export const mine: number = [1].mine();",
    }, "adds.ts", "export {};"],
    ["a file that has the place of another", {
        "price.ts": "export const price: number = 1;", "price/index.ts": "export const price: string = '1';",
        "passes.ts": "export { price } from './price';", "uses.ts": "import { price } from './passes'; export const paid: number = price;",
    }, "price.ts", null],
])("sees in a subproject who uses %s, once and again", async (_what, files, name, proposedContent) => {
    const dir = project({
        "package.json": "{}", "api/tsconfig.json": '{"compilerOptions":{"strict":true,"types":[],"target":"es2022","module":"esnext","moduleResolution":"bundler"}}',
        ...Object.fromEntries(Object.entries(files).map(([file, text]) => [`api/${file}`, text])),
    });
    const backend = new TsCompilerWrapper();
    backend.initConfig(dir);
    const check = async (text: string | null) => (await backend.validateEnclosingSubconfigs([{ targetFile: `api/${name}`, proposedContent: text }])).errors.map(e => e.file);
    for (let turn = 0; turn < 2; turn++) {
        expect(await check(`${files[name]} // the same for the others`)).toEqual([]);
        expect(await check(proposedContent)).toEqual(["api/uses.ts"]);
    }
});

it.each([
    ["script.py", "def calc(x: int) -> int:\n    return x", "def calc(x):\n    return x"],
    ["script.pyi", "def calc(x: int) -> int: ...", "def calc(x): ..."],
    ["script.go", "package script\nfunc Calc(x int) int { return x }", "package script\nfunc Calc(x int) {}"],
])("guards existing signatures in syntax mode for %s", async (file, before, after) => {
    const check = (content: string) => standaloneContractError(process.cwd(), new Map([[file, before]]), new Map([[file, content]]));
    expect(await check(after)).toMatch(/calc.*Lost return type/i);
    expect(await check(before)).toBeNull();
});
