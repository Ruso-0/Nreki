/** Projects written for TypeScript 6 or 7, checked by the TypeScript 5 inside NREKI. */
import { afterEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as ts from "typescript";
import { NrekiKernel } from "../src/kernel/nreki-kernel.js";
import { createProjectHost, readProjectConfig } from "../src/kernel/project-config.js";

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

/** An installed TypeScript with the libraries of version 5, not marked as such, and those that only the new ones have. */
function install(root: string, version: string, inside = "node_modules/typescript/lib"): void {
    const from = path.dirname(ts.sys.getExecutingFilePath()), to = path.join(root, inside);
    fs.mkdirSync(to, { recursive: true });
    for (const name of fs.readdirSync(from)) {
        if (/^lib\..*d\.ts$/.test(name)) fs.writeFileSync(path.join(to, name), fs.readFileSync(path.join(from, name), "utf8").replace(/^\/\/\/ <reference no-default-lib="true"\/>/m, ""));
    }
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
    const answer = await kernel.interceptAtomicBatch([{ targetFile: path.join(root, "src/a.ts"), proposedContent: text }]);
    await kernel.rollbackAll();
    return { safe: answer.safe, codes: (answer.structured ?? []).map(e => e.code) };
}

const options = (root: string): ts.CompilerOptions => readProjectConfig(path.join(root, "tsconfig.json"), root).options;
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

    it("respects strict: false", async () => {
        const root = project({ "package.json": SEVEN, "tsconfig.json": config({ target: "es2022", strict: false }) });
        expect((await accepts(root, "export const s: string = null;\n")).safe).toBe(true);
        // Not for this: every file of these versions is in strict mode.
        expect((await accepts(root, "var arguments = 1;\n")).codes).toEqual(["TS1100"]);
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

describe("the libraries of a project of TypeScript 6 or 7", () => {
    it.each([["ES6", "lib.es2015.d.ts"], ["es7", "lib.es2016.d.ts"], ["esnext.regexp", "lib.es2024.regexp.d.ts"]])("%s is in %s", (name, library) => {
        const root = project({ "tsconfig.json": config({ lib: [name] }) });
        install(root, "7.1.2");
        write(root, { "node_modules/typescript/lib/lib.es2025.regexp.d.ts": "interface RegExpConstructor { escape(text: string): string; }\n" });
        fs.rmSync(path.join(root, "node_modules/typescript/lib/lib.esnext.regexp.d.ts"), { force: true });
        const found = names(options(root));
        expect(found).toContain(library);
        expect(found.filter(file => /dom|es2025/.test(file))).toEqual([]);
    });

    it("does not bring in the browser with es6", async () => {
        const root = project({ "tsconfig.json": config({ lib: ["es6"] }) });
        install(root, "7.1.2");
        expect((await accepts(root, MAP)).safe).toBe(true);
        expect((await accepts(root, "export const t = document.title;\n")).codes).toEqual(["TS2584"]);
    });

    it("are not touched by the mapRoot or the charset of the project", async () => {
        const root = project({
            "base.json": config({ target: "es2026", lib: ["es2026"], mapRoot: "./other" }),
            "tsconfig.json": config({ charset: "utf8", sourceMap: true, mapRoot: "./maps" }, { extends: "./base.json" }),
        });
        install(root, "7.1.2");
        expect(names(options(root))).toContain("lib.es2026.collection.d.ts");
        expect(names(options(root))).not.toContain("lib.dom.d.ts");
        expect((await accepts(root, NEW_METHOD)).safe).toBe(true);
        const maps = { noEmit: false, outDir: "out", sourceMap: true, mapRoot: "maps", charset: "utf8" };
        const other = project({ "package.json": SEVEN, "base.json": config(maps), "tsconfig.json": config({ target: "es2022" }, { extends: "./base.json" }) });
        expect((await accepts(other, MAP)).safe).toBe(true);
        write(other, { "tsconfig.json": config({ ...maps, lib: ["es2022"] }) });
        expect((await accepts(other, MAP)).safe).toBe(true);
        expect(names(options(other))).toContain("lib.es2022.d.ts");
        expect(names(options(other))).not.toContain("lib.dom.d.ts");
    });

    it("are the default ones when its TypeScript does not know the target", async () => {
        const root = project({ "tsconfig.json": config({ target: "es2026" }) });
        install(root, "6.0.3");
        fs.rmSync(path.join(root, "node_modules/typescript/lib/lib.es2026.full.d.ts"));
        expect(names(options(root))).toContain("lib.es2025.full.d.ts");
        expect((await accepts(root, MAP)).safe).toBe(true);
    });

    it.each(["dom", "webworker"])("%s has its iterables inside, also when TypeScript is not installed", async library => {
        const root = project({ "package.json": SEVEN, "tsconfig.json": config({ lib: ["es2025", library] }) });
        expect((await accepts(root, "export const keys = (headers: Headers): string[] => [...headers.keys()];\n")).codes).toEqual([]);
    });

    it("are not checked like files of the project", () => {
        const root = project({ "tsconfig.json": config({ target: "es2026" }) });
        install(root, "7.1.2");
        write(root, { "node_modules/typescript/lib/lib.es2026.collection.d.ts": "interface Map<K, V> { getOrInsert(key: K, value: V): Nothing; }\n" });
        const found = options(root), program = ts.createProgram([path.join(root, "src/a.ts")], found, createProjectHost(found, ts.sys));
        expect(program.getSemanticDiagnostics()).toEqual([]);
        expect(program.getSourceFiles().filter(file => program.isSourceFileDefaultLibrary(file)).length).toBe(found.lib?.length);
    });

    it.each(["file", "project"] as const)("follow the project when it changes its TypeScript, in %s mode", async mode => {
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
        // Back to TypeScript 5, as when changing the branch, and to 7 again.
        fs.rmSync(path.join(root, "node_modules/typescript"), { recursive: true });
        await setTarget("es2022");
        expect((await accepts(root, MAP, kernel)).codes).toEqual([]);
        expect((await accepts(root, NEW_METHOD, kernel)).codes).toEqual(["TS2339"]);
        install(root, "7.1.2");
        await setTarget("es2026");
        expect((await accepts(root, NEW_METHOD, kernel)).codes).toEqual([]);
    });

    it("are the ones that a file asks for, also when they moved or TypeScript 5 has none with that name", async () => {
        const lib = "node_modules/typescript/lib", asks = (name: string): string => `/// <reference lib="${name}" />\n${NEW_METHOD}`;
        const root = project({ "tsconfig.json": config({ lib: ["es2024"], types: ["one"] }), "node_modules/@types/one/package.json": '{"name":"@types/one","version":"1.0.0"}' });
        install(root, "7.1.2");
        fs.rmSync(path.join(root, lib, "lib.esnext.collection.d.ts"));
        write(root, { [`${lib}/lib.esnext.d.ts`]: '/// <reference lib="es2026" />\n', "node_modules/@types/one/index.d.ts": "declare const one: 1;\n" });
        expect((await accepts(root, NEW_METHOD)).codes).toEqual(["TS2339"]);
        for (const name of ["esnext.collection", "es2026.collection", "es2026", "esnext", "ESNext"]) {
            expect([name, (await accepts(root, asks(name))).codes]).toEqual([name, []]);
            expect([name, (await accepts(root, asks(name).replace("n: number", "n: string"))).codes]).toEqual([name, ["TS2322"]]);
        }
        expect((await accepts(root, asks("es2026.nothing"))).codes).toEqual(["TS2726", "TS2339"]);
        // One that the config brings in too, and then not.
        for (const lib of ["es2026", "es2024"]) {
            write(root, { "tsconfig.json": config({ lib: [lib], types: ["one"] }) });
            expect([lib, (await accepts(root, asks("es2026.collection") + MAP.replace("const m", "const other").replace("m.size", "other.size"))).codes]).toEqual([lib, []]);
        }
        // Asked for by a package of types, as those of Node do.
        write(root, { "node_modules/@types/one/index.d.ts": '/// <reference lib="esnext.collection" />\ndeclare const one: Map<string, 1>;\n' });
        expect((await accepts(root, "export const n: number = one.getOrInsert(\"a\", 1);\n")).codes).toEqual([]);
        expect((await accepts(root, "export const n: string = one.getOrInsert(\"a\", 1);\n")).codes).toEqual(["TS2322"]);
    }, 60_000);

    it("can be of a package of the project with libReplacement", async () => {
        const root = path.join(project({}), "app.v1"); // pnpm has the version in the name of the folder
        write(root, {
            "package.json": SEVEN, "tsconfig.json": config({ lib: ["es2024", "dom"], libReplacement: true }), "src/a.ts": "export const a = 1;\n",
            "node_modules/@typescript/lib-dom/index.d.ts": "declare const page: { mine: 1 };\n",
            "node_modules/@typescript/lib-dom/package.json": '{"name":"@typescript/lib-dom","version":"1.0.0"}',
        });
        install(root, "7.1.2");
        expect((await accepts(root, "export const p: number = page.mine;\nexport const m = new Map<string, number>();\n")).codes).toEqual([]);
        expect((await accepts(root, "export const p = document.title;\n")).codes).toEqual(["TS2584"]);
        expect(options(root).libReplacement).toBe(false); // it is done: TypeScript 5 would look for them again
        write(root, { "tsconfig.json": config({ lib: ["dom", "es2024"], libReplacement: true }) });
        expect((await accepts(root, `/// <reference lib="es2026.collection" />\n${NEW_METHOD}export const p: number = page.mine;\n`)).codes).toEqual([]);
        write(root, { "tsconfig.json": config({ lib: ["es2024", "dom"] }) });
        expect((await accepts(root, "export const p = page.mine;\nexport const t = document.title;\n")).codes).toEqual(["TS2304"]);
    }, 60_000);

    it("are found when the package of the platform is further up", () => {
        const root = project({ "packages/a/tsconfig.json": config({ target: "es2026" }) });
        install(root, "7.1.2", "node_modules/@typescript/typescript-win32-x64/lib");
        fs.renameSync(path.join(root, "node_modules/typescript"), path.join(root, "moved"));
        write(root, { "packages/a/node_modules/typescript/package.json": fs.readFileSync(path.join(root, "moved/package.json"), "utf8") });
        expect(names(options(path.join(root, "packages/a")))).toContain("lib.es2026.collection.d.ts");
    });

    it("are looked for again when the project installs another TypeScript, though nobody says so", async () => {
        const root = project({ "package.json": SEVEN, "tsconfig.json": config({}), "node_modules/other/index.d.ts": "export {};\n" });
        install(root, "5.9.3");
        const kernel = start(root), LOOSE = "export {};\nfunction f(x) { return x; }\n";
        const uninstall = (): void => fs.rmSync(path.join(root, "node_modules/typescript"), { recursive: true });
        expect((await accepts(root, LOOSE, kernel)).codes).toEqual([]);
        install(root, "7.1.2");
        expect((await accepts(root, LOOSE, kernel)).codes).toEqual(["TS7006"]);
        expect((await accepts(root, NEW_METHOD, kernel)).codes).toEqual([]);
        uninstall(); // npm ci
        expect((await accepts(root, MAP, kernel)).codes).toEqual([]);
        install(root, "7.1.2", "node_modules/@typescript/typescript-win32-x64/lib");
        expect((await accepts(root, NEW_METHOD, kernel)).codes).toEqual([]);
        expect((await accepts(root, NEW_METHOD.replace("n: number", "n: string"), kernel)).codes).toEqual(["TS2322"]);
    }, 60_000);

    it("are all there after an install that NREKI saw halfway", () => {
        const root = project({ "tsconfig.json": config({ target: "es2025" }) }), core = "node_modules/typescript/lib/lib.es2015.core.d.ts";
        install(root, "6.0.3");
        const text = fs.readFileSync(path.join(root, core), "utf8");
        fs.rmSync(path.join(root, core));
        expect(names(options(root))).not.toContain("lib.es2015.core.d.ts");
        write(root, { [core]: text });
        expect(names(options(root))).toContain("lib.es2015.core.d.ts");
    });

    it("are read again when only the last part of its version changes", () => {
        const root = project({ "tsconfig.json": config({ lib: ["es2026"] }) });
        install(root, "7.2.0-dev.1");
        expect(names(options(root))).not.toContain("lib.es2026.more.d.ts");
        write(root, {
            "node_modules/typescript/package.json": '{"name":"typescript","version":"7.2.0-dev.2"}', "node_modules/typescript/lib/lib.es2026.more.d.ts": "interface More {}\n",
            "node_modules/typescript/lib/lib.es2026.d.ts": '/// <reference lib="es2025" />\n/// <reference lib="es2026.more" />\n',
        });
        expect(names(options(root))).toContain("lib.es2026.more.d.ts");
    });
});

describe("the settings of a project of TypeScript 6 or 7", () => {
    it("keeps the strict mode of JavaScript with strict: false", () => {
        const root = project({ "package.json": SEVEN, "tsconfig.json": config({ strict: false }) });
        expect(options(root).alwaysStrict).toBe(true);
        expect(options(project({ "package.json": SEVEN, "tsconfig.json": config({ alwaysStrict: false }) })).alwaysStrict).toBe(false);
    });

    it("does not take an option that came after TypeScript 5 for a mistake", () => {
        const codes = (root: string): number[] => readProjectConfig(path.join(root, "tsconfig.json"), root).errors.map(e => e.code);
        expect(codes(project({ "package.json": SEVEN, "tsconfig.json": config({ stableTypeOrdering: true }) }))).toEqual([]);
        expect(codes(project({ "package.json": SEVEN, "tsconfig.json": config({ strict: "yes" }) }))).toEqual([5024]);
        expect(codes(project({ "tsconfig.json": config({ stableTypeOrdering: true }) }))).toEqual([5023]);
    });

    it("says when the file is not there or its JSON has a mistake, and goes on", () => {
        const root = project({ "package.json": SEVEN, "tsconfig.json": '{ "compilerOptions": { "target": "es2026", "lib": ["es2026"' });
        expect(readProjectConfig(path.join(root, "tsconfig.json"), root).error).toBeDefined();
        expect(readProjectConfig(path.join(root, "nothing.json"), root).error).toBeDefined();
    });
});

describe("a JSON file with a mistake", () => {
    const CONFLICT = '{\n<<<<<<< HEAD\n"name":"x"\n=======\n', WRONG = "export const a: string = 1;\n";

    it.each(["package.json", "../package.json", "node_modules/typescript/package.json"])("%s does not stop the check", async name => {
        const root = path.join(project({}), "inside");
        write(root, { "tsconfig.json": config({ strict: true }), "src/a.ts": "export const a = 1;\n", [name]: CONFLICT });
        expect((await accepts(root, WRONG)).codes).toEqual(["TS2322"]);
    });

    it("a tsconfig being written does not stop the check either", async () => {
        const root = project({ "tsconfig.json": '{ "compilerOptions": { "strict": true, "noEmit": true,' });
        expect((await accepts(root, WRONG)).codes).toEqual(["TS2322"]);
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

    it.each([
        ["^7.1.2", "5.9.3", true, false], ["^5.9.3", "7.1.2", undefined, false], ["^7.1.2", "7.0.2", true, true], [">=5", "7.1.2", true, true], ["^5 || ^6", "6.0.3", true, true],
        ["npm:typescript@^7.1.2", "5.9.3", true, false], ["6 - 7", "7.1.2", true, true], ["~6.0", "7.1.2", true, false],
    ])("asks for %s with a %s further up", (range, above, strict, isUsed) => {
        const outside = project({ "inside/package.json": JSON.stringify({ devDependencies: { typescript: range } }), "inside/tsconfig.json": config({}) });
        install(outside, above);
        const found = options(path.join(outside, "inside"));
        expect(found.strict).toBe(strict);
        expect(found.lib?.some(file => file.includes(path.basename(outside))) ?? false).toBe(isUsed);
    });

    it("the one it works with counts when nothing else says it", () => {
        const peer = (range: string): string => JSON.stringify({ peerDependencies: { typescript: range } });
        expect(options(project({ "package.json": peer("^7.0.0"), "tsconfig.json": config({}) })).strict).toBe(true);
        const outside = project({ "inside/package.json": peer("^5.0.0"), "inside/tsconfig.json": config({}) });
        install(outside, "7.1.2");
        expect(options(path.join(outside, "inside")).strict).toBe(true);
    });

    it.each(["^5.9.3", "latest", "catalog:"])("nothing changes with %s", range => {
        const root = project({ "package.json": JSON.stringify({ devDependencies: { typescript: range } }), "tsconfig.json": config({ target: "es2022", lib: ["es2022"] }) });
        const plain = ts.getParsedCommandLineOfConfigFile(path.join(root, "tsconfig.json"), {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic: () => undefined });
        expect(options(root)).toEqual(plain?.options);
    });
});
