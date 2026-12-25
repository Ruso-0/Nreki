/** Projects written for TypeScript 6 or 7, checked by the TypeScript 5 inside NREKI. */
import { afterEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as ts from "typescript";
import { NrekiKernel } from "../src/kernel/nreki-kernel.js";
import { readProjectConfig } from "../src/kernel/project-config.js";

const folders: string[] = [];
afterEach(() => { for (const folder of folders.splice(0)) fs.rmSync(folder, { recursive: true, force: true, maxRetries: 5 }); });

function write(root: string, files: Record<string, string>): void {
    for (const [name, text] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
        fs.writeFileSync(path.join(root, name), text);
    }
}

function project(files: Record<string, string>): string {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-ts67-"));
    folders.push(root);
    write(root, { "package.json": '{"name":"x","type":"module"}', "src/a.ts": "export const a = 1;\n", ...files });
    return root;
}

const config = (options: Record<string, string | boolean | string[]>, extra: Record<string, string | string[]> = {}): string =>
    JSON.stringify({ compilerOptions: { noEmit: true, ...options }, include: ["src"], ...extra });

/** An installed TypeScript with the libraries of version 5 and two that only the new ones have. */
function install(root: string, version: string, inside = "node_modules/typescript/lib"): void {
    const from = path.dirname(ts.sys.getExecutingFilePath()), to = path.join(root, inside);
    fs.mkdirSync(to, { recursive: true });
    for (const name of fs.readdirSync(from)) if (/^lib\..*d\.ts$/.test(name)) fs.copyFileSync(path.join(from, name), path.join(to, name));
    write(root, {
        "node_modules/typescript/package.json": JSON.stringify({ name: "typescript", version }),
        [`${inside}/lib.es2025.d.ts`]: '/// <reference lib="es2024" />\n',
        [`${inside}/lib.es2025.full.d.ts`]: '/// <reference lib="es2025" />\n/// <reference lib="dom" />\n',
        [`${inside}/lib.es2026.d.ts`]: '/// <reference lib="es2025" />\n/// <reference lib="es2026.collection" />\n',
        [`${inside}/lib.es2026.collection.d.ts`]: "interface Map<K, V> { getOrInsert(key: K, value: V): V; }\n",
        [`${inside}/lib.es2026.full.d.ts`]: '/// <reference lib="es2026" />\n/// <reference lib="dom" />\n',
    });
}

function start(root: string, mode: "file" | "project" = "file"): NrekiKernel {
    const kernel = new NrekiKernel();
    kernel.boot(root, mode);
    return kernel;
}

async function accepts(root: string, text: string, kernel = start(root)): Promise<{ safe: boolean; codes: string[] }> {
    const answer = await kernel.interceptAtomicBatch([{ targetFile: path.join(root, "src", "a.ts"), proposedContent: text }]);
    await kernel.rollbackAll();
    return { safe: answer.safe, codes: (answer.structured ?? []).map(e => e.code) };
}

const options = (root: string): ts.CompilerOptions => readProjectConfig(path.join(root, "tsconfig.json"), root).parsed.options;
const names = (found: ts.CompilerOptions): string[] => (found.lib ?? []).map(file => path.basename(file));

const MAP = 'export const m = new Map<string, number>();\nexport const p = async (): Promise<number> => m.size;\n';
const NEW_METHOD = 'export const m = new Map<string, number>();\nexport const n: number = m.getOrInsert("a", 1);\n';
const SEVEN = '{"name":"x","type":"module","devDependencies":{"typescript":"^7.1.2"}}';

describe("a project of TypeScript 7", () => {
    it("knows target es2026 and its libraries", async () => {
        const root = project({ "tsconfig.json": config({ target: "es2026", module: "esnext" }) });
        install(root, "7.1.2", "node_modules/@typescript/typescript-win32-x64/lib");
        expect((await accepts(root, MAP)).safe).toBe(true);
        expect((await accepts(root, NEW_METHOD)).safe).toBe(true);
        expect((await accepts(root, NEW_METHOD.replace("n: number", "n: string"))).codes).toEqual(["TS2322"]);
    });

    it("knows target es2026 when TypeScript is not installed", async () => {
        const root = project({ "package.json": SEVEN, "tsconfig.json": config({ target: "es2026", module: "esnext" }) });
        expect((await accepts(root, MAP)).safe).toBe(true);
    });

    it("checks with strict when the config does not say", async () => {
        const root = project({ "package.json": SEVEN, "tsconfig.json": config({ target: "es2022" }) });
        expect((await accepts(root, "export function f(x) { return x; }\n")).codes).toEqual(["TS7006"]);
        expect((await accepts(root, "export const s: string = null;\n")).codes).toEqual(["TS2322"]);
    });

    it("finds a part of esnext in the edition that adopted it", () => {
        const root = project({ "tsconfig.json": config({ lib: ["es2024", "esnext.collection"] }) });
        install(root, "7.1.2");
        fs.rmSync(path.join(root, "node_modules/typescript/lib/lib.esnext.collection.d.ts"));
        expect(names(options(root))).toContain("lib.es2026.collection.d.ts");
    });

    it.each([["es6", "lib.es2015.d.ts"], ["es7", "lib.es2016.d.ts"], ["esnext.regexp", "lib.es2024.regexp.d.ts"]])("knows that the library %s is in %s", (name, library) => {
        const root = project({ "tsconfig.json": config({ lib: [name] }) });
        install(root, "7.1.2");
        write(root, { "node_modules/typescript/lib/lib.es2025.regexp.d.ts": "interface RegExpConstructor { escape(text: string): string; }\n" });
        fs.rmSync(path.join(root, "node_modules/typescript/lib/lib.esnext.regexp.d.ts"), { force: true });
        const found = names(options(root));
        expect(found).toContain(library);
        expect(found.filter(file => /dom|es2025/.test(file))).toEqual([]);
    });

    it.each(["dom", "webworker"])("%s has its iterables inside, also when TypeScript is not installed", async library => {
        const root = project({ "package.json": SEVEN, "tsconfig.json": config({ lib: ["es2025", library] }) });
        expect((await accepts(root, "export const keys = (headers: Headers): string[] => [...headers.keys()];\n")).codes).toEqual([]);
    });

    it("does not take the project's mapRoot for a list of libraries", async () => {
        const maps = { noEmit: false, outDir: "out", sourceMap: true, mapRoot: "maps", charset: "utf8" };
        const root = project({ "package.json": SEVEN, "base.json": config(maps), "tsconfig.json": config({ target: "es2022" }, { extends: "./base.json" }) });
        expect((await accepts(root, MAP)).safe).toBe(true);
        write(root, { "tsconfig.json": config({ ...maps, lib: ["es2022"] }) });
        expect((await accepts(root, MAP)).safe).toBe(true);
        expect(names(options(root))).toContain("lib.es2022.d.ts");
        expect(names(options(root))).not.toContain("lib.dom.d.ts");
    });

    it("respects strict: false", async () => {
        const root = project({ "package.json": SEVEN, "tsconfig.json": config({ target: "es2022", strict: false }) });
        expect((await accepts(root, "export const s: string = null;\n")).safe).toBe(true);
        // Not for this: every file of these versions is in strict mode.
        expect((await accepts(root, "var arguments = 1;\n")).codes).toEqual(["TS1100"]);
    });

    it.each(["file", "project"] as const)("follows the project when it changes its TypeScript, in %s mode", async mode => {
        const types = { "node_modules/@types/one/index.d.ts": '/// <reference lib="es2020" />\ndeclare const one: 1;\n', "node_modules/@types/one/package.json": '{"name":"@types/one","version":"1.0.0"}' };
        const forTarget = (target: string): string => config({ target, module: "esnext", moduleResolution: "bundler", types: ["one"] });
        const root = project({ "tsconfig.json": forTarget("es2025"), "src/b.ts": "export const b = 1;\n", ...types });
        install(root, "7.0.2");
        const kernel = start(root, mode);
        const setTarget = async (target: string): Promise<void> => {
            write(root, { "tsconfig.json": forTarget(target) });
            await kernel.notifyExternalChange([path.join(root, "tsconfig.json")]);
        };
        expect((await accepts(root, NEW_METHOD, kernel)).codes).toEqual(["TS2339"]);
        install(root, "7.1.2");
        await setTarget("es2026");
        expect((await accepts(root, NEW_METHOD, kernel)).codes).toEqual([]);
        expect((await accepts(root, NEW_METHOD.replace("n: number", "n: string"), kernel)).codes).toEqual(["TS2322"]);
        // Nobody says when the package changes: its folder is not watched.
        write(root, { "node_modules/typescript/lib/lib.es2026.collection.d.ts": "interface Map<K, V> { getOrInsert(key: K, value: V): string; }\n" });
        expect((await accepts(root, "export const a = 2;\n", kernel)).codes).toEqual([]);
        expect((await accepts(root, NEW_METHOD, kernel)).codes).toEqual(["TS2322"]);
        // Back to TypeScript 5, as when changing the branch.
        fs.rmSync(path.join(root, "node_modules/typescript"), { recursive: true });
        await setTarget("es2022");
        expect((await accepts(root, MAP, kernel)).codes).toEqual([]);
        expect((await accepts(root, NEW_METHOD, kernel)).codes).toEqual(["TS2339"]);
    });

    it("takes target and lib from the config it extends, and the nearest one wins", () => {
        const root = project({
            "base.json": config({ target: "es2026", lib: ["es2026"] }), "middle.json": config({ target: "es2022" }, { extends: "./base.json" }),
            "tsconfig.json": config({}, { extends: "./middle.json" }),
        });
        install(root, "7.1.2");
        const found = options(root);
        expect(found.target).toBe(ts.ScriptTarget.ES2022);
        expect(names(found)).toContain("lib.es2026.collection.d.ts");
        expect(names(found)).not.toContain("lib.dom.d.ts");
        expect([found.charset, found.mapRoot]).toEqual([undefined, undefined]);
    });

    it("brings in no @types package by itself, and all of them with \"*\"", () => {
        const types = { "node_modules/@types/one/index.d.ts": "declare const one: 1;\n", "node_modules/@types/one/package.json": '{"name":"@types/one","version":"1.0.0"}' };
        const none = project({ "package.json": SEVEN, "tsconfig.json": config({}), ...types });
        expect(options(none).types).toEqual([]);
        const all = project({ "package.json": SEVEN, "tsconfig.json": config({ types: ["*", "./mine"] }), ...types });
        expect(options(all).types).toEqual(["one", "./mine"]);
    });
});

describe("which TypeScript the project uses", () => {
    it.each([["6.0.3", "lib.es2025.d.ts"], ["7.0.2", "lib.es2025.d.ts"], ["7.1.2", "lib.es2026.d.ts"]])("%s has its own default target", (version, library) => {
        const root = project({ "tsconfig.json": config({}) });
        install(root, version);
        expect(names(options(root))).toContain(library);
        expect(names(options(root)).includes("lib.es2026.d.ts")).toBe(library === "lib.es2026.d.ts");
        expect(options(root).module).toBe(ts.ModuleKind.ES2022);
    });

    it("the installed one counts more than the one asked for", () => {
        const root = project({ "package.json": SEVEN, "tsconfig.json": config({}) });
        install(root, "5.9.3");
        expect(options(root).strict).toBeUndefined();
    });

    it.each(["^5.9.3", "latest", "catalog:"])("nothing changes with %s", range => {
        const root = project({ "package.json": JSON.stringify({ devDependencies: { typescript: range } }), "tsconfig.json": config({ target: "es2022", lib: ["es2022"] }) });
        const plain = ts.getParsedCommandLineOfConfigFile(path.join(root, "tsconfig.json"), {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic: () => undefined });
        expect(options(root)).toEqual(plain?.options);
    });
});
