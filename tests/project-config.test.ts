/** Projects written for TypeScript 6 or 7, checked by the TypeScript 5 inside NREKI. */
import { afterEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as ts from "typescript";
import { standaloneContractError } from "../src/kernel/backends/ts-compiler-wrapper.js";
import { NrekiKernel } from "../src/kernel/nreki-kernel.js";
import { createProjectHost, ProjectConfigs, readProjectConfig } from "../src/kernel/project-config.js";

const folders: string[] = [];
/** The kernels of `saysOf`, by mode and folder, until a file is written: each one reads the libraries of TypeScript. */
const started = new Map<string, NrekiKernel>();
afterEach(() => {
    started.clear();
    for (const folder of folders.splice(0)) fs.rmSync(folder, { recursive: true, force: true, maxRetries: 5 });
});

function write(root: string, files: Record<string, string>): void {
    started.clear();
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

async function accepts(root: string, text: string, kernel = start(root), file = "src/a.ts"): Promise<{ safe: boolean; codes: string[] }> {
    const answer = await kernel.interceptAtomicBatch([{ targetFile: path.join(root, file), proposedContent: text }]);
    await kernel.rollbackAll();
    return { safe: answer.safe, codes: (answer.structured ?? []).map(e => e.code) };
}

/** What it says of the text of any file, in both modes. */
async function saysOf(root: string, file: string, proposedContent: string, usedBy: string[] = [], modes: ("file" | "project")[] = ["file", "project"]): Promise<string[][]> {
    const said: string[][] = [];
    for (const mode of modes) {
        const key = `${mode} ${root}`, kernel = started.get(key) ?? start(root, mode);
        started.set(key, kernel);
        const answer = await kernel.interceptAtomicBatch([{ targetFile: file, proposedContent }], usedBy);
        await kernel.rollbackAll();
        said.push([...(answer.structured ?? []).map(e => e.code), ...(answer.regressions ?? []).map(r => `${r.symbol}: ${r.newType}`)]);
    }
    return said;
}

const options = (root: string): ts.CompilerOptions => readProjectConfig(path.join(root, "tsconfig.json"), root).options;
/** The config that has a file, or the nearest one when none selects it. */
function ownerOf(file: string, root: string, configs = new ProjectConfigs()): string | undefined {
    const found = configs.configOf(file, root, () => false);
    return found && (found.governs ? "" : "none: ") + path.relative(root, found.file).replaceAll("\\", "/");
}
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

describe("a file that is not of the config of the project", () => {
    // A package of types, that TypeScript 6 and 7 only bring in for a config that asks for it.
    const TYPES = { "node_modules/@types/one/index.d.ts": "declare const one: 1;\n", "node_modules/@types/one/package.json": '{"name":"@types/one","version":"1.0.0"}' };
    const LOOSE = "export {};\nfunction f(x) { return x; }\n";
    const both = (...codes: string[]): string[][] => [codes, codes];

    it.each([["points to the others", { files: [], references: [{ path: "./packages/a" }] }], ["says nothing", {}], ["names others", { include: ["src"] }]])(
        "goes by the one of its package when the one of the root %s", async (_what, rootConfig) => {
            const root = project({
                "package.json": SEVEN, "tsconfig.json": JSON.stringify(rootConfig), "packages/a/tsconfig.json": config({ types: ["one"], strict: false }),
                "packages/a/src/b.ts": "export const b = 1;\n", ...TYPES,
            });
            expect(await saysOf(root, "packages/a/src/b.ts", "export const b: number = one;\n")).toEqual(both());
            expect(await saysOf(root, "packages/a/src/b.ts", "export const b = one;\nexport const more = [one];\n")).toEqual(both());
            expect(await saysOf(root, "packages/a/src/b.ts", LOOSE)).toEqual(both());
            expect(await saysOf(root, "packages/a/src/b.ts", "export const b: string = one;\n")).toEqual(both("TS2322"));
            expect(await saysOf(root, "packages/a/src/b.ts", "export const b = two;\n")).toEqual(both("TS2304"));
            // Once the file has it. The one of the root knows nothing of `one`.
            write(root, { "packages/a/src/b.ts": "export const b = one;\n" });
            expect(await saysOf(root, "packages/a/src/b.ts", "export const b: string = one;\n")).toEqual(both("TS2322"));
            expect(await saysOf(root, "packages/a/src/b.ts", "export const b: unknown = one;\n")).toEqual(both("b: unknown"));
            write(root, { "packages/a/tsconfig.json": config({ types: ["one"] }) });
            expect(await saysOf(root, "packages/a/src/b.ts", LOOSE + LOOSE.replace("f(", "g("))).toEqual(both("TS7006", "TS7006"));
            write(root, { "packages/a/tsconfig.json": config({ noUnusedLocals: true }), "packages/a/src/b.ts": "export {};\n" });
            expect(await saysOf(root, "packages/a/src/b.ts", "export {};\nconst b = 1;\n")).toEqual(both("TS6133"));
        });

    // Not to know `one` would hide the mistakes with all that comes from it. A file that the project does not have is only checked in file mode.
    it.each<[string, { compilerOptions?: { noEmit: boolean }; include?: string[] }, string[]]>([
        ["says nothing", {}, ["TS2365"]], ["says nothing of types", { compilerOptions: { noEmit: true } }, ["TS2365"]],
        ["names it", { include: ["packages"] }, ["TS2365"]], ["names others", { include: ["src"] }, []],
    ])("sees what is wrong with what another file gets from a package of types, when the root %s", async (_what, rootConfig, inProject) => {
        const root = project({
            "package.json": SEVEN, "tsconfig.json": JSON.stringify(rootConfig), "packages/a/tsconfig.json": config({ types: ["one"] }), ...TYPES,
            "packages/a/src/port.ts": "export const port = one;\n", "packages/a/src/b.ts": "export const b = 1;\n",
            "packages/a/src/uses.ts": 'import { port } from "./port.js";\nexport const used: number = port + one;\n',
        });
        const gets = 'import { port } from "./port.js";\nexport const b: number = port;\n';
        expect(await saysOf(root, "packages/a/src/b.ts", gets)).toEqual(both());
        expect(await saysOf(root, "packages/a/src/b.ts", gets.replace("number", "string"))).toEqual(both("TS2322"));
        expect(await saysOf(root, "packages/a/src/port.ts", "export const port = [one];\n", ["packages/a/src/uses.ts"])).toEqual([["TS2365"], inProject]);
    });

    it.each([["no TypeScript", {}], ["TypeScript 5", { typescript: "^5.9.3" }]])("goes by the one of its package, of TypeScript 7, when the root has %s", async (_what, devDependencies) => {
        const FIVE = '{"name":"x","type":"module","devDependencies":{"typescript":"^5.9.3"}}', text = "export const b = 1;\n";
        const root = project({
            "package.json": JSON.stringify({ name: "x", type: "module", devDependencies }), "packages/a/package.json": SEVEN, "packages/b/package.json": FIVE, ...TYPES,
            "packages/a/tsconfig.json": config({ types: ["one"] }), "packages/a/src/b.ts": text, "packages/a/src/uses.ts": 'import { b } from "./b.js";\nexport const n: number = b;\n',
            "packages/b/tsconfig.json": config({}), "packages/b/src/b.ts": text,
        });
        for (const rootConfig of [{}, { files: [], references: [{ path: "./packages/a" }] }]) {
            write(root, { "tsconfig.json": JSON.stringify(rootConfig) });
            expect(await saysOf(root, "packages/a/src/b.ts", text + LOOSE)).toEqual(both("TS7006"));
            expect(await saysOf(root, "packages/a/src/b.ts", "export const b: number = one;\n")).toEqual(both());
            expect((await saysOf(root, "packages/a/src/b.ts", "export const b: number | null = null;\n", ["packages/a/src/uses.ts"]))[0]).toEqual(["TS2322"]);
            // The one of a package of TypeScript 5 is only asked about the errors that the one of the root gives.
            expect(await saysOf(root, "packages/b/src/b.ts", text + LOOSE)).toEqual(both());
        }
    });

    it("cannot use the types that only another package asks for", async () => {
        const root = project({
            "package.json": SEVEN, "tsconfig.json": "{}", "packages/a/tsconfig.json": config({ types: ["one"] }), "packages/a/src/b.ts": "export {};\n",
            "packages/b/tsconfig.json": config({}), "packages/b/src/b.ts": "export {};\n", ...TYPES,
            "node_modules/@types/one/index.d.ts": '/// <reference path="./more.d.ts" />\ndeclare const one: 1;\ndeclare module "two" { export const two: 2; }\ninterface Array<T> { mine(): T }\n',
            "node_modules/@types/one/more.d.ts": "export {};\ndeclare global { const three: 3; }\n",
        });
        const uses: [string, string][] = [
            ["export const n: number = one;\n", "TS2304"], ['import { two } from "two";\nexport const n: number = two;\n', "TS2307"],
            ["export const n: number = [1].mine();\n", "TS2339"], ["export const n: number = three;\n", "TS2304"],
        ];
        for (const [text, code] of uses) {
            expect(await saysOf(root, "packages/a/src/b.ts", text)).toEqual(both());
            expect(await saysOf(root, "packages/b/src/b.ts", text)).toEqual(both(code));
            expect(await saysOf(root, "src/a.ts", text)).toEqual(both(code));
        }
    });

    it("goes by the one of the root too when both name it", async () => {
        const root = project({
            "package.json": SEVEN, "tsconfig.json": config({ noUnusedLocals: true }, { include: ["packages"] }), ...TYPES,
            "packages/a/tsconfig.json": config({ types: ["one"], strict: false }), "packages/a/src/b.ts": "export {};\n",
        });
        expect(await saysOf(root, "packages/a/src/b.ts", "export const b: number = one;\n")).toEqual(both());
        expect(await saysOf(root, "packages/a/src/b.ts", "export {};\nconst b = 1;\n")).toEqual(both("TS6133"));
        expect(await saysOf(root, "packages/a/src/b.ts", "export const b: string = 1;\n")).toEqual(both("TS2322"));
        write(root, { "packages/a/src/b.ts": "export const b = 1;\n" });
        expect(await saysOf(root, "packages/a/src/b.ts", "export const b: unknown = 1;\n")).toEqual(both("b: unknown"));
    });

    it("goes by it once and again when the root has no files", async () => {
        const root = project({
            "package.json": SEVEN, "tsconfig.json": '{"files":[],"references":[{"path":"./packages/a"}]}', "packages/a/tsconfig.json": config({ types: ["one"] }),
            "packages/a/src/b.ts": "export const b = 1;\n", ...TYPES,
        });
        for (const mode of ["file", "project"] as const) {
            const kernel = start(root, mode);
            for (let turn = 0; turn < 3; turn++) {
                expect((await accepts(root, `export const b: string = one;\n// ${turn}\n`, kernel, "packages/a/src/b.ts")).codes).toEqual(["TS2322"]);
                expect((await accepts(root, `export const b: number = one;\n// ${turn}\n`, kernel, "packages/a/src/b.ts")).codes).toEqual([]);
            }
        }
    });

    it("sees there what an installed package has now", async () => {
        const root = project({ "package.json": SEVEN, "tsconfig.json": "{}", "packages/a/tsconfig.json": config({ types: ["one"] }), "packages/a/src/b.ts": "export {};\n", ...TYPES });
        const text = "export const b: number = one;\n", kernel = start(root);
        expect((await accepts(root, text, kernel, "packages/a/src/b.ts")).codes).toEqual([]);
        fs.writeFileSync(path.join(root, "node_modules/@types/one/index.d.ts"), 'declare const one: "1";\n');
        expect((await accepts(root, text, kernel, "packages/a/src/b.ts")).codes).toEqual(["TS2322"]);
    });

    it("goes by the other config of its folder that names it", async () => {
        const root = project({
            "package.json": SEVEN, "tsconfig.json": config({}), "tsconfig.eslint.json": config({ types: [] }, { include: ["src", "tests"] }),
            "tsconfig.test.json": config({ types: ["one"] }, { include: ["tests"] }), "tests/a.test.ts": "export {};\n", ...TYPES,
        });
        expect(await saysOf(root, "tests/a.test.ts", "export const t: number = one;\n")).toEqual(both());
        expect(await saysOf(root, "tests/a.test.ts", LOOSE)).toEqual(both("TS7006"));
        expect(await saysOf(root, "src/a.ts", "export const t: number = one;\n")).toEqual(both("TS2304"));
    });

    it("is only held to what the config writes when it is of none", async () => {
        const files = { "package.json": SEVEN, "scripts/build.ts": "export {};\n", ...TYPES }, text = `export const t: number = one;\n${LOOSE}`;
        expect(await saysOf(project({ ...files, "tsconfig.json": config({}) }), "scripts/build.ts", text)).toEqual(both());
        expect(await saysOf(project({ ...files, "tsconfig.json": config({}) }), "src/a.ts", text)).toEqual(both("TS2304", "TS7006"));
        expect(await saysOf(project({ ...files, "tsconfig.json": config({ types: [], strict: true }) }), "scripts/build.ts", text)).toEqual(both("TS7006"));
        // The one of the project does not know of `one`, and what comes from it can be anything.
        const hidden = project({ ...files, "tsconfig.json": config({}), "scripts/build.ts": "const n = one;\nexport const t: number = n;\n" });
        expect(await saysOf(hidden, "scripts/build.ts", "const n = one;\nexport const t: string = n;\n")).toEqual(both("TS2322"));
        // In the same edit as one of the project, that is held to all.
        const mixed = project({ ...files, "tsconfig.json": config({}, { include: ["src", "packages"] }), "packages/a/tsconfig.json": config({}), "packages/a/src/b.ts": "export {};\n" });
        for (const mode of ["file", "project"] as const) {
            const answer = await start(mixed, mode).interceptAtomicBatch(["scripts/build.ts", "src/a.ts"].map(targetFile => ({ targetFile, proposedContent: text })));
            expect((answer.structured ?? []).map(e => `${e.file} ${e.code}`)).toEqual(["src/a.ts TS2304", "src/a.ts TS7006"]);
        }
        // One that is not edited.
        const used = project({ ...files, "tsconfig.json": config({}), "scripts/build.ts": `import { a } from "../src/a.js";\nexport const n: number = a;\n${LOOSE}` });
        expect((await saysOf(used, "src/a.ts", 'export const a = "";\n', ["scripts/build.ts"]))[0]).toEqual(["TS2322"]);
    });

    it("can use any type that is installed, and be where it is, when it is of none", async () => {
        const root = project({
            "tsconfig.json": config({ types: [], rootDir: "src", composite: true, noEmit: false, outDir: "dist", target: "es2022", module: "esnext", moduleResolution: "bundler" }), ...TYPES,
            "tests/helper.ts": "export const helper = 1;\n", "tests/a.test.ts": "export {};\n",
        });
        for (const devDependencies of [{ typescript: "^7.1.2" }, {}]) {
            write(root, { "package.json": JSON.stringify({ name: "x", type: "module", devDependencies }) });
            const text = 'import { helper } from "./helper.js";\nexport const t: number = helper + one;\n';
            expect(await saysOf(root, "tests/a.test.ts", text)).toEqual(both());
            expect(await saysOf(root, "tests/a.test.ts", text.replace("number", "string"))).toEqual(both("TS2322"));
            expect(await saysOf(root, "src/a.ts", "export const a = one;\n")).toEqual(both("TS2304"));
        }
    });

    it("goes by the config whose files import it, and by none when they leave it", async () => {
        const root = project({
            "tsconfig.json": '{"files":[],"references":[{"path":"./tsconfig.app.json"},{"path":"./tsconfig.tool.json"}]}', "src/main.ts": 'import "./part.js";\n',
            "tsconfig.app.json": config({ types: [], noUnusedLocals: true }, { include: ["src/main.ts"] }), "tsconfig.tool.json": config({ types: ["one"] }, { include: ["tools"] }),
            "src/part.ts": 'export * from "./deep.js";\n', "src/deep.ts": "export const deep = 1;\n", "tools/t.ts": "export {};\n", "package.json": SEVEN, ...TYPES,
        });
        expect(await saysOf(root, "src/deep.ts", "const unused = 1;\nexport const deep = 1;\n")).toEqual(both("TS6133"));
        expect(await saysOf(root, "src/deep.ts", "export const deep: number = one;\n")).toEqual(both("TS2304"));
        write(root, { "src/part.ts": "export {};\n" });
        expect(await saysOf(root, "src/deep.ts", "export const deep: number = one;\n")).toEqual(both());
        // In the edit that takes the import out, it is still of the one that had it.
        write(root, { "src/part.ts": 'export * from "./deep.js";\n' });
        for (const mode of ["file", "project"] as const) {
            const edits = [["src/part.ts", "export {};\n"], ["src/deep.ts", "export const deep: number = one;\n"]].map(([targetFile, proposedContent]) => ({ targetFile, proposedContent }));
            expect((await start(root, mode).interceptAtomicBatch(edits)).safe).toBe(true);
        }
    });

    it.each(["file", "project"] as const)("goes by the config of the project from the edit that imports it to the one that leaves it, on one kernel (%s mode)", async mode => {
        const root = project({ "tsconfig.json": config({}, { include: ["src"] }), "src/main.ts": "export {};\n", "tools/deep.ts": "export const deep = 1;\n", "package.json": SEVEN, ...TYPES });
        const kernel = start(root, mode), codes = async (targetFile: string, proposedContent: string): Promise<string[]> => {
            const { safe, structured = [] } = await kernel.interceptAtomicBatch([{ targetFile, proposedContent }]);
            await (safe && targetFile === "src/main.ts" ? kernel.commitToDisk() : kernel.rollbackAll());
            return structured.map(e => e.code);
        };
        const usesType = "export const deep: number = one;\n"; // of a package that TypeScript 7 only reads when a config asks for it
        expect(await codes("tools/deep.ts", usesType)).toEqual([]);
        expect(await codes("src/main.ts", 'import "../tools/deep.js";\n')).toEqual([]);
        expect(await codes("tools/deep.ts", usesType)).toEqual(["TS2304"]);
        expect(await codes("src/main.ts", "export {};\n")).toEqual([]);
        expect(await codes("tools/deep.ts", usesType)).toEqual([]);
    });

    it.each(["^7.1.2", "^5.9.3"])("reads the sources of a referenced project without holding them to where its own files are, with TypeScript %s", async version => {
        const own = { rootDir: "src", composite: true, outDir: "dist", strict: true, module: "esnext", moduleResolution: "bundler" };
        const root = project({
            "package.json": JSON.stringify({ name: "x", type: "module", devDependencies: { typescript: version } }), ...TYPES,
            "tsconfig.json": JSON.stringify({
                compilerOptions: { ...own, types: [], paths: { "@x/*": ["./packages/*/src/index.ts"] } }, include: ["src"], references: [{ path: "packages/b" }],
            }),
            ...Object.fromEntries(["b", "c"].flatMap(name => [
                [`packages/${name}/tsconfig.json`, JSON.stringify({ compilerOptions: { ...own, types: ["one"] }, include: ["src"] })],
                [`packages/${name}/src/index.ts`, `export const ${name}: number = one;\n`],
            ])),
        });
        const text = 'import { b } from "@x/b";\nexport const a: number = b;\n';
        expect(await saysOf(root, "src/a.ts", text)).toEqual(both());
        for (const said of await saysOf(root, "src/a.ts", text.replace("number", "string"))) expect(said).toContain("TS2322");
        for (const said of await saysOf(root, "src/a.ts", text.replace("{ b }", "{ c }").replace("x/b", "x/c").replace("= b", "= c"))) {
            expect(["TS6059", "TS6307"].filter(code => !said.includes(code))).toEqual([]);
        }
        // Nor does the config of a package.
        write(root, {
            "tsconfig.json": '{"files":[],"references":[{"path":"packages/a"}]}', "packages/a/src/a.ts": "export {};\n",
            "packages/a/tsconfig.json": JSON.stringify({ compilerOptions: { ...own, types: [], paths: { "@x/*": ["../*/src/index.ts"] } }, include: ["src"], references: [{ path: "../b" }] }),
        });
        expect(await saysOf(root, "packages/a/src/a.ts", text)).toEqual(both());
        for (const said of await saysOf(root, "packages/a/src/a.ts", text.replace("number", "string"))) expect(said).toContain("TS2322");
    });

    it("is looked at with the others of its config once that one is asked, in TypeScript 5", async () => {
        const root = project({
            "package.json": SEVEN.replace("^7.1.2", "^5.9.3"), "tsconfig.json": "{}", ...TYPES,
            "packages/a/tsconfig.json": '{"compilerOptions":{"module":"esnext","moduleResolution":"bundler","noUnusedLocals":true,"paths":{"@/*":["./src/*"]}}}',
            "packages/a/src/a.ts": "export {};\n", "packages/a/src/b.ts": "export const b = 1;\n", "packages/a/src/c.ts": "export {};\n",
        });
        const answer = await start(root).interceptAtomicBatch([
            { targetFile: "packages/a/src/a.ts", proposedContent: 'import { b } from "@/b.js";\nexport const a: number = b;\n' },
            { targetFile: "packages/a/src/c.ts", proposedContent: "export {};\nconst unused = 1;\n" },
        ]);
        expect((answer.structured ?? []).map(e => `${e.file} ${e.code}`)).toEqual(["packages/a/src/c.ts TS6133"]);
    });

    it.each(["^7.1.2", "^5.9.3"])("is not given an import that its config forbids, with TypeScript %s", async version => {
        const options = { noEmit: true, strict: true, module: "esnext", moduleResolution: "bundler", target: "es2022" };
        const root = project({
            "package.json": JSON.stringify({ name: "x", type: "module", devDependencies: { typescript: version } }), "tsconfig.json": JSON.stringify({ compilerOptions: options }),
            "packages/a/src/helper.ts": "export const helper = (x: number): number => x;\n", "packages/a/src/b.ts": "export {};\n",
        });
        const heal = async (own: Record<string, string>): Promise<string[]> => {
            write(root, { "packages/a/tsconfig.json": config({ ...options, ...own }) });
            const kernel = start(root), text = "export const b: number = helper(1);\n";
            expect((await kernel.interceptAtomicBatch([{ targetFile: "packages/a/src/b.ts", proposedContent: text.replace("helper", "") }])).safe).toBe(true);
            const answer = await kernel.interceptAtomicBatch([{ targetFile: "packages/a/src/b.ts", proposedContent: text }]);
            return answer.safe ? ["healed"] : (answer.structured ?? []).map(e => e.code);
        };
        expect(await heal({})).toEqual(["healed"]);
        expect(await heal({ module: "nodenext", moduleResolution: "nodenext" })).toEqual(["TS2304"]); // it asks for the extension
    });

    it("tells of the type that it weakens after its config was asked about another file", async () => {
        const root = project({ "package.json": SEVEN, "tsconfig.json": config({}), "scripts/a.ts": "export {};\n", "scripts/b.ts": 'export const b: string = "b";\n', ...TYPES });
        const edits = [["scripts/a.ts", "export const a = one;\n"], ["scripts/b.ts", 'export const b: unknown = "b";\n']].map(([targetFile, proposedContent]) => ({ targetFile, proposedContent }));
        for (const mode of ["file", "project"] as const) for (const batch of [edits, [...edits].reverse()]) {
            expect((await start(root, mode).interceptAtomicBatch(batch)).regressions?.map(r => `${r.symbol}: ${r.newType}`)).toEqual(["b: unknown"]);
        }
    });

    it("sees what a new file declares for all, when it is of its config", async () => {
        const root = project({
            "package.json": SEVEN, "tsconfig.json": "{}", "packages/a/tsconfig.json": config({}), "packages/b/tsconfig.json": config({}), ...TYPES,
            "packages/a/src/b.ts": "export {};\n", "packages/b/src/b.ts": "export {};\n",
        });
        const EVERY = "declare const EVERY: number;\n";
        const saysWith = async (declares: string, uses: string, text: string): Promise<string[][]> => {
            const said: string[][] = [];
            for (const mode of ["file", "project"] as const) {
                const answer = await start(root, mode).interceptAtomicBatch([{ targetFile: declares, proposedContent: EVERY }, { targetFile: uses, proposedContent: text }]);
                said.push((answer.structured ?? []).map(e => `${e.file} ${e.code}`));
            }
            return said;
        };
        const uses = "export const n: number = EVERY;\n";
        expect(await saysWith("packages/a/src/every.d.ts", "packages/a/src/b.ts", uses)).toEqual(both());
        expect(await saysWith("packages/a/src/every.d.ts", "packages/b/src/b.ts", uses)).toEqual(both("packages/b/src/b.ts TS2304"));
        // This one is only asked for `one`, and the new file has no reason to be.
        expect(await saysWith("src/every.d.ts", "src/a.ts", "export const n: number[] = [EVERY, one];\n")).toEqual(both("src/a.ts TS2304"));
    });

    // In project mode, who imports the file goes by the one of the root: the footer names the configs that ask for more.
    it.each([
        // It does not know of `one`, and what comes from it can be anything.
        ["behind an error that only the root has", { types: [] }, "export const n: number = [one, b][0];\n", 'export const b = "a";\n'],
        ["that the root allows", { strict: false }, "export const n: number = b;\n", "export const b: number | undefined = undefined;\n"],
    ])("sees what is wrong in who imports the file, %s", async (_what, compilerOptions, uses, text) => {
        const root = project({
            "package.json": SEVEN, "tsconfig.json": JSON.stringify({ compilerOptions }), "packages/a/tsconfig.json": config({ types: ["one"] }), ...TYPES,
            "packages/a/src/b.ts": "export const b = 1;\n", "packages/a/src/uses.ts": `import { b } from "./b.js";\n${uses}`,
        });
        const [inFile] = await saysOf(root, "packages/a/src/b.ts", text, ["packages/a/src/uses.ts"]);
        expect(inFile).toEqual(["TS2322"]);
    });

    it("only looks at the exported types of what is edited", async () => {
        const root = project({
            "package.json": SEVEN, "tsconfig.json": '{"files":[],"references":[{"path":"./packages/a"}]}', "packages/a/tsconfig.json": config({}),
            "packages/a/src/b.ts": "export const b = 1;\n", "packages/a/src/uses.ts": 'import { b } from "./b.js";\nexport const passes = b;\n',
        });
        expect(await saysOf(root, "packages/a/src/b.ts", "export const b: unknown = 1;\n", ["packages/a/src/uses.ts"])).toEqual(both("b: unknown"));
    });

    it("goes by the one of the root when that one names it", async () => {
        const files = { "packages/a/tsconfig.json": config({ strict: false }), "packages/a/src/b.ts": "export const b = 1;\n" };
        const named = project({ "tsconfig.json": config({ strict: true }, { include: ["packages/*/src"] }), ...files });
        expect(await saysOf(named, "packages/a/src/b.ts", LOOSE)).toEqual(both("TS7006"));
        const unnamed = project({ "tsconfig.json": '{ "compilerOptions": { "strict": true, "noEmit": true } }', ...files });
        expect(await saysOf(unnamed, "packages/a/src/b.ts", LOOSE)).toEqual(both());
        const seven = project({ ...files, "package.json": SEVEN, "tsconfig.json": config({ types: [] }, { include: ["packages"] }), "packages/a/tsconfig.json": config({ types: ["one"] }), ...TYPES });
        expect(await saysOf(seven, "packages/a/src/b.ts", "export const b: number = one;\n")).toEqual(both("TS2304"));
    });

    it("sees there what the edit does to the files with it", async () => {
        const root = project({
            "package.json": SEVEN, "tsconfig.json": "{}", "packages/a/tsconfig.json": config({ types: ["one"] }), ...TYPES,
            "packages/a/src/b.ts": "export const b: number = one;\n", "packages/a/src/c.ts": 'import { b } from "./b.js";\nexport const c: number = b;\nexport const o = one;\n',
        });
        const kernel = start(root, "project"), said = async (...edits: [string, string | null][]): Promise<string[]> => {
            const answer = await kernel.interceptAtomicBatch(edits.map(([name, proposedContent]) => ({ targetFile: `packages/a/src/${name}`, proposedContent })));
            await kernel.rollbackAll();
            return (answer.structured ?? []).map(e => `${path.posix.basename(e.file)} ${e.code}`);
        };
        expect(await said(["b.ts", "export const b: string = `${one}`;\n"])).toEqual(["c.ts TS2322"]);
        expect(await said(["b.ts", null])).toEqual(["c.ts TS2307"]);
        // A new file, and one that takes the place of another.
        expect(await said(["d.ts", "export const d: number = one;\n"], ["c.ts", 'import { d } from "./d.js";\nexport const c: 1 = one;\nexport const o: number = d;\n'])).toEqual([]);
        expect(await said(["b.ts", null], ["b/index.ts", "export const b: number = one;\n"], ["c.ts", 'import { b } from "./b/index.js";\nexport const c: number = b + one;\n'])).toEqual([]);
        write(root, { "packages/a/tsconfig.json": config({ types: ["one"], allowJs: true }), "tsconfig.json": '{"compilerOptions":{"noEmit":true,"allowJs":true}}' });
        write(root, { "packages/a/src/waits.ts": 'import { late } from "./late.js";\nexport const waited: number = late;\nexport const w = one;\n' });
        await kernel.notifyExternalChange(["tsconfig.json", "packages/a/src/waits.ts"].map(name => path.join(root, name)));
        expect(await said(["late.js", 'export const late = "a";\n'])).toEqual(["waits.ts TS2322"]);
        expect(await said(["late.js", "export const late = 1;\n"])).toEqual([]);
    });

    it("sees in another package the file that takes the place of the one it had", async () => {
        const root = project({
            "package.json": SEVEN, "tsconfig.json": "{}", "packages/a/tsconfig.json": config({}), "packages/b/tsconfig.json": config({}), "packages/b/src/late/index.ts": "export const late = 1;\n",
            "packages/a/src/waits.ts": 'import { late } from "../../b/src/late";\nexport const waited: number = late;\n',
        });
        expect(await saysOf(root, "packages/b/src/late.ts", 'export const late = "a";\n', ["packages/a/src/waits.ts"])).toEqual(both("TS2322"));
    });

    it.each<[string, Record<string, string>, string, string, string[]]>([
        ["an error that was there", { "b.ts": "export const b: string = 1;\n" }, "b.ts", "export const b: string = 1;\nexport const more = one;\n", []],
        ["what another file declares for all", { "globals.d.ts": "declare const EVERY: number;\n" }, "b.ts", "export const b: number = one + EVERY;\n", []],
        ["a type that a file of declarations does not have", { "t.d.ts": "export interface T { a: number }\n" }, "t.d.ts", "export interface T { a: Nothing }\n", ["TS2304"]],
        ["an import that is missing", { "c.ts": "export const c = 1;\n", "b.ts": "export const b: number = 1;\n" }, "b.ts", "export const b = one + c;\nexport const more = [one];\n", []],
        ["that and an exported type that says less", { "c.ts": "export const c = 1;\n", "b.ts": "export const b = one;\n" }, "b.ts", "export const b: unknown = one + c;\n", ["b: unknown"]],
    ])("goes by it with %s", async (_what, files, file, text, codes) => {
        const root = project({
            "package.json": SEVEN, "packages/a/tsconfig.json": config({ types: ["one"], skipLibCheck: true }), ...TYPES,
            "packages/a/src/b.ts": "export const b = 1;\n", ...Object.fromEntries(Object.entries(files).map(([name, said]) => [`packages/a/src/${name}`, said])),
        });
        for (const compilerOptions of [{}, { types: [] }]) {
            write(root, { "tsconfig.json": JSON.stringify({ compilerOptions }) });
            expect(await saysOf(root, `packages/a/src/${file}`, text)).toEqual(both(...codes));
        }
    });

    it("goes by it before its packages are installed", async () => {
        const root = project({
            "package.json": SEVEN, "tsconfig.json": "{}", "packages/a/tsconfig.json": config({}), "packages/a/package.json": '{"dependencies":{"server":"^1.0.0"}}',
            "packages/a/src/b.ts": "export const b = 1;\n",
        });
        const asks = 'import { app } from "server";\napp.get(request => request.url);\n';
        expect(await saysOf(root, "packages/a/src/b.ts", asks)).toEqual(both());
        expect(await saysOf(root, "packages/a/src/b.ts", asks + LOOSE)).toEqual(both("TS7006"));
    });

    it("is of the nearest config that selects it, inside the project", () => {
        const outside = project({
            "tsconfig.json": "{}", "inside/tsconfig.json": config({}), "inside/tsconfig.base.json": JSON.stringify({ compilerOptions: { strict: true } }),
            "inside/packages/a/tsconfig.json": config({}, { exclude: ["src/made"] }), "inside/packages/a/tsconfig.lib.json": config({}, { include: ["lib"] }),
            "inside/packages/b/tsconfig.lib.json": config({}, { include: ["lib"] }),
        });
        const root = path.join(outside, "inside");
        const said = (file: string): string | undefined => ownerOf(path.join(root, file), root);
        expect(["src/a.ts", "packages/a/src/b.ts", "packages/a/lib/b.ts"].map(said)).toEqual(["tsconfig.json", "packages/a/tsconfig.json", "packages/a/tsconfig.lib.json"]);
        expect(["scripts/a.ts", "packages/a/src/made/b.ts", "packages/a/b.ts"].map(said)).toEqual(["none: tsconfig.json", "none: packages/a/tsconfig.json", "none: packages/a/tsconfig.json"]);
        expect(["packages/b/lib/b.ts", "packages/b/b.ts"].map(said)).toEqual(["packages/b/tsconfig.lib.json", "none: tsconfig.json"]);
    });

    it("goes by a config that the one of the root sends to, in any folder", async () => {
        const root = project({
            "tsconfig.json": '{"files":[],"references":[{"path":"./.made/tsconfig.app.json"},{"path":"./.made/server"},{"path":"./.made/more"},{"path":"./not/there"},{"path":1},"./other",{}]}',
            ".made/more/tsconfig.json": '{"files":[],"references":[{"path":"./tsconfig.deep.json"}]}', ".made/more/tsconfig.deep.json": config({}, { include: ["../../deep"] }),
            "tools/tsconfig.json": '{"references":[{"path":"./tsconfig.lib.json"}]}', "tools/tsconfig.lib.json": config({}, { include: ["lib"] }),
            ".made/tsconfig.app.json": config({ types: ["one"] }, { include: ["./all.d.ts", "../app/**/*"] }), ".made/all.d.ts": "declare const made: 1;\n",
            ".made/server/tsconfig.json": config({}, { include: ["../../server"] }), "app/b.ts": "export {};\n", "server/b.ts": "export {};\n", ...TYPES,
        });
        const said = (file: string): string | undefined => ownerOf(path.join(root, file), root);
        expect(["app/b.ts", "app/not/yet.ts", "server/b.ts", "src/a.ts"].map(said)).toEqual([".made/tsconfig.app.json", ".made/tsconfig.app.json", ".made/server/tsconfig.json", "none: tsconfig.json"]);
        expect(["deep/a.ts", "tools/a.ts", "tools/lib/a.ts"].map(said)).toEqual([".made/more/tsconfig.deep.json", "tools/tsconfig.json", "tools/tsconfig.lib.json"]);
        write(root, { "tsconfig.more.json": '{"files":[],"references":1}', "app/tsconfig.json": '{"files":[],"references":1}' });
        expect(said("app/b.ts")).toBe(".made/tsconfig.app.json");
        for (const manifest of [SEVEN, SEVEN.replace("^7.1.2", "^5.9.3")]) {
            write(root, { "package.json": manifest });
            expect(await saysOf(root, "app/b.ts", "export const b: number = made + one;\n")).toEqual(both());
            expect(await saysOf(root, "app/b.ts", "export const b: string = made;\n")).toEqual(both("TS2322"));
            expect(await saysOf(root, "server/b.ts", "export const b: number = made;\n")).toEqual(both("TS2304"));
        }
    });

    it("goes by it for who uses the edited file too, when the config is in another folder", async () => {
        const root = project({
            "package.json": SEVEN, "tsconfig.json": '{"files":[],"references":[{"path":"./.made/tsconfig.app.json"}]}',
            ".made/tsconfig.app.json": config({ noUncheckedIndexedAccess: true }, { include: ["../app"] }),
            "app/port.ts": "export const port = { a: 1 };\n", "app/uses.ts": 'import { port } from "./port.js";\nexport const used: number = port.a;\n',
        });
        const ofPort = (text: string): Promise<string[][]> => saysOf(root, "app/port.ts", text, ["app/uses.ts"], ["file"]);
        expect(await ofPort("export const port: Record<string, number> = { a: 1 };\n")).toEqual([["TS2322"]]);
        expect(await ofPort("export const port: { [key: string]: number; a: number } = { a: 1 };\n")).toEqual([[]]);
    });

    it.each([["b", "../../a/src/port.js"], ["a/inside", "../../src/port.js"]])("is not asked about who imports from packages/%s while the one of the root finds nothing there", async (folder, port) => {
        const root = project({
            "package.json": SEVEN, "tsconfig.json": "{}", "packages/a/tsconfig.json": config({}), "packages/a/src/port.ts": "export const port = { a: 1 };\n",
            [`packages/${folder}/tsconfig.json`]: config({ noUncheckedIndexedAccess: true }), [`packages/${folder}/src/uses.ts`]: `import { port } from "${port}";\nexport const used: number = port.a;\n`,
        });
        const ofPort = (text: string): Promise<string[][]> => saysOf(root, "packages/a/src/port.ts", text, [`packages/${folder}/src/uses.ts`], ["file"]);
        // It would take a program for each package that uses the file.
        expect(await ofPort("export const port: Record<string, number> = { a: 1 };\n")).toEqual([[]]);
        expect(await ofPort('export const port = { a: "1" };\n')).toEqual([["TS2322"]]);
    });

    it.each<[string, Record<string, string>]>([["with a config at the root", { "tsconfig.json": JSON.stringify({ files: [], references: [{ path: "./packages/a" }] }) }], ["without one", {}]])(
        "goes by its config when the edit gives it another name, in a project %s", async (_what, files) => {
            const root = project({ "package.json": '{"devDependencies":{"typescript":"^7.1.2"}}', ...files, "packages/a/tsconfig.json": config({ jsx: "preserve" }), "packages/a/src/view.ts": "export const view = 1;\n" });
            const kernel = start(root), renamed = async (text: string): Promise<string[]> => {
                const answer = await kernel.interceptAtomicBatch([{ targetFile: "packages/a/src/view.ts", proposedContent: null }, { targetFile: "packages/a/src/view.tsx", proposedContent: text }]);
                await kernel.rollbackAll();
                return (answer.structured ?? []).map(e => `${e.file} ${e.code}`);
            };
            expect(await renamed("export const view = 2;\n")).toEqual([]);
            // Of `view.ts` and `view.tsx` TypeScript takes the first one, and the disk still has it.
            expect(await renamed("export function view(x) { return x; }\n")).toEqual(["packages/a/src/view.tsx TS7006"]);
        });

    it("is selected as TypeScript does, there or not yet", () => {
        const files = [
            "src/a.ts", "src/b.tsx", "src/c.js", "src/d.d.ts", "src/a.test.ts", "src/data.json", "src/made/e.ts", "src/.hidden/f.ts", "src/deep/er/g.mts",
            "h.ts", "out/i.ts", "node_modules/pkg/j.ts", "bower_components/k.ts", "../shared/l.ts", "src/lib.min.js", "src/__tests__/m.ts", "src/__tests__/deep/n.ts",
            "src/(group)/o.ts", "src/both.js", "src/both.d.ts",
        ];
        const root = path.join(project({}), "inside"), at = (name: string): string => path.join(root, name), file = at("tsconfig.json");
        const options = (compilerOptions: Record<string, string | boolean>, extra: Record<string, string[]> = {}): string => JSON.stringify({ compilerOptions, ...extra });
        const configs = [
            "{}", ...[["src"], ["src/"], ["./src"], ["src/**/*"], ["src/*"], ["src/*.ts"], ["src/?.ts"], ["**/*.test.ts"], ["../shared", "src/made"], ["src/a.ts"], ["."], ["**/deep/**/*"], ["src/data.json", "src/*.json"], ["node_modules/pkg"], ["node_modules/**/*", "h.ts"]]
                .map(include => JSON.stringify({ include })),
            ...[["src/made"], ["src/made/"], ["**/*.test.ts"], ["./src/deep", "**/made"], ["src/*/e.ts"], [], ["src/**/__tests__/*"], ["**/deep/*"], ["src/*"], ["src/d*"], ["src/(group)/**"]].map(exclude => JSON.stringify({ include: ["src"], exclude })),
            ...[["src/*.js"], ["src/lib.*"], ["src/*.min.js"], ["src"], ["src/(group)"]].map(include => options({ allowJs: true }, { include })),
            '{"files":["src/a.ts","src/not.ts"]}', '{"files":["src/made/e.ts"],"include":["src/*"]}', options({ allowJs: true }), options({ outDir: "out" }), options({ outDir: "out", declarationDir: "src/made" }),
            options({ resolveJsonModule: true }, { include: ["src", "src/*.json"] }), "{ not json",
        ];
        const answers = (): string[] => configs.map(text => {
            write(root, { "tsconfig.json": text });
            return `${text}: ${files.filter(name => new ProjectConfigs().selects(file, at(name))).join(" ")}`;
        });
        write(root, Object.fromEntries(files.map(name => [name, name.endsWith("json") ? "{}" : "export {};\n"])));
        const expected = configs.map(text => {
            write(root, { "tsconfig.json": text });
            const { fileNames, error } = readProjectConfig(file, root), found = new Set(error ? [] : fileNames.map(name => path.resolve(name)));
            return `${text}: ${files.filter(name => found.has(at(name))).join(" ")}`;
        });
        expect(answers()).toEqual(expected);
        for (const name of files) fs.rmSync(at(name));
        expect(answers()).toEqual(expected);
    });

    it("is read once for all the files of an edit, and again for the next one", () => {
        const root = project({ "tsconfig.json": '{"extends":"./base.json","files":[],"references":[{"path":"./tsconfig.app.json"}]}', "base.json": "{}", "tsconfig.app.json": config({}) });
        const configs = new ProjectConfigs(), read = vi.spyOn(ts.sys, "readFile");
        const said = (): (string | undefined)[] => ["src/a.ts", "src/b.ts", "src/deep/c.ts", "lib/d.ts"].map(file => ownerOf(path.join(root, file), root, configs));
        const times = (): number[] => ["tsconfig.json", "base.json", "tsconfig.app.json"].map(name => read.mock.calls.filter(([file]) => path.resolve(file) === path.join(root, name)).length);
        try {
            const first = ["tsconfig.app.json", "tsconfig.app.json", "tsconfig.app.json", "none: tsconfig.json"];
            expect([said(), times()]).toEqual([first, [1, 1, 1]]);
            configs.readAgain();
            expect([said(), times()]).toEqual([first, [2, 2, 2]]);
            write(root, { "tsconfig.app.json": config({}, { include: ["lib"] }) });
            expect(said()).toEqual(first);
            configs.readAgain();
            expect(said()).toEqual(["none: tsconfig.json", "none: tsconfig.json", "none: tsconfig.json", "tsconfig.app.json"]);
        } finally {
            read.mockRestore();
        }
    });
});

describe.each(["^7.1.2", "^5.9.3"])("a project of TypeScript %s without a tsconfig at the root", version => {
    /** What it says of the text of a file. Such a project is always checked in file mode. */
    const says = async (root: string, file: string, text: string, usedBy: string[] = []): Promise<string[]> => (await saysOf(root, file, text, usedBy, ["file"]))[0];
    /** With pnpm, the types that a package asks for are only in its folder. */
    const typesIn = (folder: string): Record<string, string> => ({
        [`${folder}node_modules/@types/one/index.d.ts`]: "declare const one: 1;\n", [`${folder}node_modules/@types/one/package.json`]: '{"name":"@types/one","version":"1.0.0"}',
    });
    const monorepo = (files: Record<string, string>): string => project({
        "package.json": JSON.stringify({ name: "x", type: "module", devDependencies: { typescript: version } }), ...typesIn("packages/a/"),
        "tsconfig.base.json": JSON.stringify({ compilerOptions: { noEmit: true, module: "esnext", moduleResolution: "bundler", strict: true, paths: { "@x/b": ["./packages/b/src/b.ts"] } } }),
        "packages/a/tsconfig.json": config({ types: ["one"] }, { extends: "../../tsconfig.base.json" }), "packages/b/tsconfig.json": config({}, { extends: "../../tsconfig.base.json" }),
        "packages/b/src/b.ts": "export const b = 1;\n", "packages/a/src/a.ts": "export const a = 1;\n", "packages/a/src/used.ts": "export const used = (x: string): string => x;\n",
        "packages/a/src/uses.ts": 'import { used } from "./used.js";\nexport const said = used("a");\n', ...files,
    });

    it("lets each package use its types and its paths", async () => {
        const root = monorepo({}), ofA = (text: string): Promise<string[]> => says(root, "packages/a/src/a.ts", text);
        expect(await ofA("export const a: number = one;\n")).toEqual([]);
        expect(await ofA("export const a = [one];\n")).toEqual([]);
        expect(await ofA('import { b } from "@x/b";\nexport const a = b;\n')).toEqual([]);
        expect(await ofA("export const a: string = one;\n")).toEqual(["TS2322"]);
        expect(await ofA('import { b } from "@x/b";\nexport const a: string = b;\n')).toEqual(["TS2322"]);
        expect(await ofA("export function a(x) { return x; }\n")).toEqual(["TS7006"]);
        expect(await ofA("export const a: unknown = one;\n")).toEqual(["a: unknown"]);
        expect(await says(root, "packages/a/src/made.ts", 'import { b } from "@x/b";\nexport const made: number = b + one;\n')).toEqual([]);
        expect(await says(root, "packages/a/src/used.ts", "export const used = (x: number): number => x;\n")).toEqual(["TS2345"]);
        expect(await says(root, "packages/b/src/b.ts", "export const b: number = one;\n")).toEqual(["TS2304"]);
        const gone = await start(root).interceptAtomicBatch([{ targetFile: "packages/a/src/used.ts", proposedContent: null }]);
        expect((gone.structured ?? []).map(e => `${e.file} ${e.code}`)).toEqual(["packages/a/src/uses.ts TS2307"]);
    });

    it("goes by them too for who imports the edited file", async () => {
        const root = monorepo({
            "packages/a/src/used.ts": "export const b = 1;\nexport const used = (x: string): string => x;\n", "packages/a/src/uses.ts": 'import { b, used } from "./used.js";\nexport const said = used("a") + b;\n',
        });
        const passes = 'export * from "@x/b";\nexport const used = (x: string): string => `${x}`;\n';
        expect(await says(root, "packages/a/src/used.ts", passes, ["packages/a/src/uses.ts"])).toEqual([]);
        expect(await says(root, "packages/a/src/used.ts", passes.replace("(x: string)", "(x: number)"), ["packages/a/src/uses.ts"])).toEqual(["TS2345"]);
    });

    it("asks the package of who imports it from another one before it refuses", async () => {
        const uses = (folder: string): Record<string, string> => ({
            [`${folder}/tsconfig.json`]: config({}, { extends: "../../tsconfig.base.json" }), [`${folder}/src/main.ts`]: 'import { kept } from "../../a/src/kept.js";\nexport const given: { id: number } = kept;\n',
        });
        const root = monorepo({ ...uses("packages/c"), ...uses("packages/d"), "packages/a/src/kept.ts": "export const kept: { id: number } = { id: 1 };\n" });
        const ofKept = (text: string): Promise<string[]> => says(root, "packages/a/src/kept.ts", text, ["packages/c/src/main.ts", "packages/d/src/main.ts"]);
        // As a schema does. Without `strict`, any property can be left out.
        const text = [
            "type Out<T> = { [K in keyof T as undefined extends T[K] ? never : K]: T[K] } & { [K in keyof T as undefined extends T[K] ? K : never]?: T[K] };",
            "const read = <T>(shape: T): Out<T> => JSON.parse(JSON.stringify(shape));", "export const kept = read<{ id: number }>({ id: 1 });\n",
        ].join("\n");
        expect(await ofKept(text)).toEqual([]);
        expect(await ofKept(text.replace("{ id: number }", "{ id: string }").replace("id: 1", 'id: "1"'))).toEqual(["TS2322", "TS2322"]);
        expect(await ofKept(text.replace("read<{ id: number }>", "read<{ id?: number }>"))).toEqual(["TS2322", "TS2322"]);
        expect(await ofKept("export function kept(x) { return x; }\n")).toContain("TS7006");
    });

    it("sees what an installed package has now", async () => {
        const root = monorepo({}), kernel = start(root), text = "export const a: number = one;\n";
        const ofA = async (): Promise<string[]> => (await accepts(root, text, kernel, "packages/a/src/a.ts")).codes;
        expect(await ofA()).toEqual([]);
        fs.writeFileSync(path.join(root, "packages/a/node_modules/@types/one/index.d.ts"), 'declare const one: "1";\n');
        expect(await ofA()).toEqual(["TS2322"]);
    });

    it("does not hold another checkout inside a package to its config", async () => {
        const root = monorepo({ "packages/a/src/tree/.git": "gitdir: ../elsewhere", "packages/a/src/tree/b.ts": "export {};\n", "packages/a/src/not/b.ts": "export {};\n" });
        const text = "export {};\nfunction f(x) { return x; }\n";
        expect(await says(root, "packages/a/src/not/b.ts", text)).toEqual(["TS7006"]);
        expect(await says(root, "packages/a/src/tree/b.ts", text)).toEqual([]);
        write(root, { "packages/a/src/tree/tsconfig.json": config({ strict: true }, { include: ["*.ts"] }) });
        expect(await says(root, "packages/a/src/tree/b.ts", text)).toEqual(["TS7006"]);
    });

    it("goes by the other config of the folder that names the file", async () => {
        const root = monorepo({
            "packages/a/tsconfig.json": JSON.stringify({ extends: "../../tsconfig.base.json", files: [], references: [{ path: "./tsconfig.lib.json" }, { path: "./tsconfig.spec.json" }] }),
            "packages/a/tsconfig.lib.json": config({ types: [] }, { extends: "./tsconfig.json", exclude: ["src/**/*.spec.ts"] }),
            "packages/a/tsconfig.spec.json": config({ types: ["one"] }, { extends: "./tsconfig.json", include: ["src/**/*.spec.ts"] }), "packages/a/src/a.spec.ts": "export {};\n",
        });
        const text = 'import { b } from "@x/b";\nexport const s: number = b + one;\n';
        expect(await says(root, "packages/a/src/a.spec.ts", text)).toEqual([]);
        expect(await says(root, "packages/a/src/a.spec.ts", text.replace("number", "string"))).toEqual(["TS2322"]);
        expect(await says(root, "packages/a/src/a.ts", `export const a = 1;\n${text}`)).toEqual(["TS2304"]);
    });

    it.each(["", "packages/a/"])("does not hold a file of no config to what a package asks for, with the types in %j", async folder => {
        const root = monorepo({ "packages/a/tool.config.ts": "export {};\n" });
        fs.rmSync(path.join(root, "packages/a/node_modules"), { recursive: true });
        write(root, typesIn(folder));
        for (const asked of [config({ types: [] }), config({})]) {
            write(root, { "packages/a/tsconfig.json": asked });
            expect(await says(root, "packages/a/tool.config.ts", "export const t: number = one;\nfunction f(x) { return x; }\n")).toEqual([]);
            expect(await says(root, "packages/a/tool.config.ts", "export const t: string = one;\n")).toEqual(["TS2322"]);
        }
        // The same kernel sees what the config writes now.
        fs.writeFileSync(path.join(root, "packages/a/tsconfig.json"), config({ noUnusedLocals: true }));
        expect(await says(root, "packages/a/tool.config.ts", "export {};\nconst unused = 1;\n")).toEqual(["TS6133"]);
    });

    it("goes by the config whose files import it", async () => {
        const root = monorepo({
            "packages/a/tsconfig.json": JSON.stringify({ extends: "../../tsconfig.base.json", compilerOptions: { types: [], noUnusedLocals: true }, files: ["src/main.ts"] }),
            "packages/a/src/main.ts": 'import "./part.js";\n', "packages/a/src/part.ts": 'export * from "./deep.js";\n', "packages/a/src/deep.ts": "export const deep = 1;\n", "packages/a/src/alone.ts": "export {};\n",
        });
        expect(await says(root, "packages/a/src/deep.ts", "const unused = 1;\nexport const deep = 1;\n")).toEqual(["TS6133"]);
        expect(await says(root, "packages/a/src/deep.ts", "export const deep: number = one;\n")).toEqual(["TS2304"]);
        expect(await says(root, "packages/a/src/alone.ts", "export const alone: number = one;\n")).toEqual([]);
        // The rest of the package sees it too.
        const deep = await start(root).interceptAtomicBatch([{ targetFile: "packages/a/src/deep.ts", proposedContent: null }]);
        expect((deep.structured ?? []).map(e => `${e.file} ${e.code}`)).toEqual(["packages/a/src/part.ts TS2307"]);
    });

    it("does not hold a file of no config to where the files of its package are, nor to a language without Promise", async () => {
        const root = monorepo({
            "packages/a/tsconfig.json": JSON.stringify({ compilerOptions: { rootDir: "src", composite: true, outDir: "dist", types: ["one"] }, include: ["src"] }), "packages/a/tests/helper.ts": "export const helper = 1;\n",
            "packages/a/node_modules/tool/package.json": '{"name":"tool","version":"1.0.0","exports":{"./setup":"./made/setup.d.ts"}}', "packages/a/node_modules/tool/made/setup.d.ts": "export declare const setup: number;\n",
        });
        const text = 'import { helper } from "./helper.js";\nimport { a } from "../src/a.js";\nimport { setup } from "tool/setup";\nexport const t = async (): Promise<number> => helper + a + one + setup;\nawait t();\n';
        expect(await says(root, "packages/a/tests/a.test.ts", text)).toEqual([]);
        expect(await says(root, "packages/a/tests/a.test.ts", text.replace("<number>", "<string>"))).toEqual(["TS2322"]);
        write(root, { "packages/a/tsconfig.json": '{"files":[],"references":[{"path":"./tsconfig.lib.json"}]}', "packages/a/tsconfig.lib.json": config({ types: [] }) });
        expect(await says(root, "packages/a/tests/a.test.ts", text)).toEqual([]);
    });

    it("sees in each config of a package the new files that it selects", async () => {
        const root = monorepo({
            "packages/a/tsconfig.json": '{"files":[],"references":[{"path":"./tsconfig.lib.json"},{"path":"./tsconfig.spec.json"}]}',
            "packages/a/tsconfig.lib.json": config({ types: [] }, { extends: "../../tsconfig.base.json", exclude: ["src/**/*.spec.ts"] }),
            "packages/a/tsconfig.spec.json": config({ types: ["one"] }, { extends: "../../tsconfig.base.json", include: ["src/**/*.spec.ts", "src/**/*.d.ts"] }),
        });
        const says = async (globals: string): Promise<string[]> => ((await start(root).interceptAtomicBatch([
            { targetFile: "packages/a/src/globals.d.ts", proposedContent: globals }, { targetFile: "packages/a/src/a.ts", proposedContent: "export const a: number = VERSION.length;\n" },
            { targetFile: "packages/a/src/a.spec.ts", proposedContent: "export const s: string = VERSION + one;\n" },
        ])).structured ?? []).map(e => `${path.basename(e.file)} ${e.code}`);
        expect(await says("declare const VERSION: string;\n")).toEqual([]);
        expect(await says("declare const VERSION: number;\n")).toEqual(["a.ts TS2339", "a.spec.ts TS2322"]);
    });

    it("asks about a file of no config apart from those of the package", async () => {
        const root = monorepo({
            "packages/a/tsconfig.json": config({ types: [] }), "packages/a/tool.config.ts": "export {};\n", "packages/a/src/globals.d.ts": "declare function timer(): number;\n",
            "packages/a/node_modules/@types/one/index.d.ts": "declare const one: 1;\ndeclare function timer(): { ref(): void };\n",
        });
        // With the types that the tool can use, `timer` gives another thing, as `setTimeout` does with those of Node.
        const edits = [["packages/a/src/a.ts", "export const a: number = timer();\n"], ["packages/a/tool.config.ts", "export const t = timer().ref();\nexport const n: number = one;\n"]]
            .map(([targetFile, proposedContent]) => ({ targetFile, proposedContent }));
        for (const batch of [edits.slice(0, 1), edits.slice(1), edits, [...edits].reverse()]) expect((await start(root).interceptAtomicBatch(batch)).structured ?? []).toEqual([]);
    });

    it("reads the sources of a referenced project without checking them with it", async () => {
        const own = { rootDir: "src", composite: true, noEmit: false, outDir: "dist" };
        const packages = (references: { path: string }[]): Record<string, string> => ({
            "packages/a/tsconfig.json": JSON.stringify({ extends: "../../tsconfig.base.json", compilerOptions: { ...own, types: [] }, include: ["src"], references }),
            "packages/b/tsconfig.json": JSON.stringify({ extends: "../../tsconfig.base.json", compilerOptions: { ...own, types: ["one"] }, include: ["src"] }),
        });
        const root = monorepo({ ...packages([{ path: "../b" }]), ...typesIn(""), "packages/b/src/b.ts": "export const b: number = one;\n" }), text = 'import { b } from "@x/b";\nexport const a: number = b;\n';
        expect(await says(root, "packages/a/src/a.ts", text)).toEqual([]);
        expect(await says(root, "packages/a/src/a.ts", text.replace("number", "string"))).toEqual(["TS2322"]);
        expect(await says(root, "packages/b/src/b.ts", "export const b: string = one;\n")).toEqual(["TS2322"]);
        write(root, packages([]));
        const said = await says(root, "packages/a/src/a.ts", text);
        expect(["TS2304", "TS6059", "TS6307"].filter(code => !said.includes(code))).toEqual([]);
    });

    it("tells of a file that is not in the list of its package, new or not", async () => {
        const TOOL = "packages/a/tool.config.ts", OTHER = "const old: string = 1;\n";
        const root = monorepo({
            "packages/a/tsconfig.json": JSON.stringify({ extends: "../../tsconfig.base.json", compilerOptions: { composite: true, outDir: "dist", types: [] }, files: ["tool.config.ts"] }),
            [TOOL]: 'import { part } from "./part.js";\nexport const t = part;\n', "packages/a/part.ts": "export const part = 1;\n", "packages/a/other.ts": OTHER + "export const other = 1;\n",
        });
        const saysOfAll = async (texts: Record<string, string>): Promise<string[]> =>
            ((await start(root).interceptAtomicBatch(Object.entries(texts).map(([targetFile, proposedContent]) => ({ targetFile, proposedContent })))).structured ?? []).map(e => `${path.basename(e.file)} ${e.code}`);
        const uses = (name: string): string => `import { part } from "./part.js";\nimport { ${name} } from "./${name}.js";\nexport const t = part + ${name};\n`;
        expect(await saysOfAll({ [TOOL]: uses("fresh"), "packages/a/fresh.ts": "export const fresh = 1;\n" })).toEqual(["tool.config.ts TS6307"]);
        expect(await saysOfAll({ [TOOL]: uses("other") + "export const more = 1;\n", "packages/a/other.ts": OTHER + "export const other = 2;\n" })).toEqual(["tool.config.ts TS6307"]);
        // It is an old error of the one that was there.
        expect(await saysOfAll({ "packages/a/part.ts": "export const part = 2;\n" })).toEqual([]);
        expect(await saysOfAll({ "packages/a/part.ts": "export const part = [2];\n" })).toEqual([]);
        expect(await saysOfAll({ "packages/a/part.ts": "export const part: string = 2;\n" })).toEqual(["part.ts TS2322"]);
    });

    it("holds JavaScript to its package when that one checks it, and else to what is surely wrong", async () => {
        const root = monorepo({ "packages/a/build.mjs": "export const build = 1;\n", "packages/a/src/plain.js": "export const plain = 1;\n" });
        for (const file of ["packages/a/build.mjs", "packages/a/src/plain.js"]) {
            expect(await says(root, file, "export const made = nmae;\n")).toEqual(["TS2304"]);
            expect(await says(root, file, "/** @type {number} */\nexport const made = '';\n")).toEqual([]);
        }
        // Also when the config has the file and does not check it, beside one that it checks.
        write(root, { "packages/a/tsconfig.json": config({ allowJs: true }, { extends: "../../tsconfig.base.json" }) });
        const texts = { "packages/a/src/a.ts": "export const a = 2;\n", "packages/a/src/plain.js": "export const made = nmae;\n" };
        const answer = await start(root).interceptAtomicBatch(Object.entries(texts).map(([targetFile, proposedContent]) => ({ targetFile, proposedContent })));
        expect((answer.structured ?? []).map(e => `${e.file} ${e.code}`)).toEqual(["packages/a/src/plain.js TS2304"]);
        // Only `strict`, that the package has, forbids this.
        const text = "/** @param {string} s */\nexport function f(s) { return s.length; }\nf(undefined);\n", ofPlain = (first = ""): Promise<string[]> => says(root, "packages/a/src/plain.js", first + text);
        const isChecked = async (options: Record<string, boolean>, first?: string): Promise<boolean> => {
            write(root, { "packages/a/tsconfig.json": config(options, { extends: "../../tsconfig.base.json" }) });
            return (await ofPlain(first)).join() === "TS2345";
        };
        expect([await isChecked({ allowJs: true }), await isChecked({ allowJs: true }, "// @ts-check\n"), await isChecked({ allowJs: true }, "// @ts-nocheck: not yet\n// @ts-check\n")]).toEqual([false, true, true]);
        expect([await isChecked({ checkJs: true }), await isChecked({ checkJs: true }, "/* a note */ // @ts-nocheck\n"), await isChecked({ checkJs: true }, "// @ts-nochecked\n")]).toEqual([true, false, true]);
        expect(await isChecked({ allowJs: false, checkJs: true }, "// @ts-check\n")).toBe(false);
    });

    it("tells of what a package forbids after it adds an import", async () => {
        const root = monorepo({}), kernel = start(root), file = path.join(root, "packages/a/src/a.ts");
        const edit = (targetFile: string, proposedContent: string) => kernel.interceptAtomicBatch([{ targetFile, proposedContent }]);
        // NREKI finds what to import in the files that it has seen.
        expect((await edit("packages/a/src/used.ts", "export const used = (x: string): string => x + x;\n")).safe).toBe(true);
        await kernel.commitToDisk();
        const refused = await edit(file, 'export function a(x) { return used("a") + x; }\n');
        expect((refused.structured ?? []).map(e => e.code).sort()).toEqual(["TS2304", "TS7006"]);
        const healed = await edit(file, 'import { b } from "@x/b";\nexport const a = used("a") + b + one;\n');
        expect([healed.safe, healed.regressions]).toEqual([true, undefined]);
        await kernel.commitToDisk();
        expect(fs.readFileSync(file, "utf8")).toMatch(/import \{ used \} from "\.\/used/);
    });

    it("looks at an edit that is already on disk", async () => {
        const root = monorepo({}), kernel = start(root), file = "packages/a/src/a.ts";
        const review = async (text: string): Promise<string[]> => {
            const before = fs.readFileSync(path.join(root, file), "utf8");
            fs.writeFileSync(path.join(root, file), text);
            return ((await kernel.reviewAppliedEdits([{ targetFile: file, before }])).structured ?? []).map(e => e.code);
        };
        expect(await review("export function a(x) { return x; }\n")).toEqual(["TS7006"]);
        expect(await review('import { b } from "@x/b";\nexport const a: number = b + one;\n')).toEqual([]);
    });

    it("says the same without the kernel", async () => {
        const root = monorepo({}), file = path.join(root, "packages/a/src/a.ts"), was = "export const a: number = 1;\n";
        const errorOf = (text: string): Promise<string | null> => standaloneContractError(root, new Map([[file, was]]), new Map([[file, text]]));
        expect(await errorOf("export const a = one;\n")).toBeNull();
        expect(await errorOf('import { b } from "@x/b";\nexport const a = b;\n')).toBeNull();
        expect(await errorOf("export const a: unknown = one;\n")).toContain("weakens exported type safety");
        expect(await errorOf("export function a(x) { return x; }\n")).toContain("TS7006");
    });
});

describe.each<[string, ("file" | "project")[]]>([["with a tsconfig at the root", ["file", "project"]], ["without one", ["file"]]])("a package that is a link in node_modules, in a monorepo %s", (_what, modes) => {
    const B = "packages/b/src/index.ts", A = "packages/a/src/main.ts", STRING = 'export const b: string = "";\n';
    const uses = (type: string): string => `import { b } from "@x/b";\nexport const main: ${type} = b;\n`;
    const monorepo = (options: Record<string, boolean>): string => {
        const own = JSON.stringify({ compilerOptions: { noEmit: true, strict: true, module: "esnext", moduleResolution: "bundler", target: "es2022", types: [], ...options } });
        const root = project({
            ...(modes.includes("project") ? { "tsconfig.json": own } : {}), "packages/a/tsconfig.json": own, "packages/b/tsconfig.json": own, [A]: uses("number"),
            [B]: "export const b: number = 1;\n", "packages/b/package.json": '{"name":"@x/b","type":"module","exports":{".":"./src/index.ts"}}', "node_modules/@x/.keep": "",
        });
        fs.symlinkSync(path.join(root, "packages/b"), path.join(root, "node_modules/@x/b"), "junction");
        return root;
    };
    const says = async (root: string, texts: Record<string, string | null>, usedBy: string[] = []): Promise<string[][]> => {
        const said: string[][] = [];
        for (const mode of modes) {
            const answer = await start(root, mode).interceptAtomicBatch(Object.entries(texts).map(([targetFile, proposedContent]) => ({ targetFile, proposedContent })), usedBy);
            said.push((answer.structured ?? []).map(e => `${e.file} ${e.code}`));
        }
        return said;
    };
    const isReadWithTheEdit = async (root: string): Promise<void> => {
        expect(await says(root, { [B]: STRING, [A]: uses("string") })).toEqual(modes.map(() => []));
        expect(await says(root, { [B]: STRING, [A]: `${uses("number")}export {};\n` })).toEqual(modes.map(() => [`${A} TS2322`]));
        expect(await says(root, { [B]: STRING }, [A])).toEqual(modes.map(() => [`${A} TS2322`]));
    };

    it("is read with the edit when it keeps that name", () => isReadWithTheEdit(monorepo({ preserveSymlinks: true })));

    it("goes by the package.json of the edit, and by the files that it adds or deletes", async () => {
        const root = monorepo({}), MANIFEST = "packages/b/package.json", OTHER = "packages/b/src/other.ts";
        write(root, { [OTHER]: STRING });
        const sends = (exports: Record<string, string>): string => JSON.stringify({ name: "@x/b", type: "module", exports });
        const other = { [MANIFEST]: sends({ ".": "./src/other.ts" }) };
        expect(await says(root, { ...other, [A]: uses("string") })).toEqual(modes.map(() => []));
        expect(await says(root, { ...other, [A]: `${uses("number")}export {};\n` })).toEqual(modes.map(() => [`${A} TS2322`]));
        expect(await says(root, other, [A])).toEqual(modes.map(() => [`${A} TS2322`]));
        expect(await says(root, { [MANIFEST]: sends({}) }, [A])).toEqual(modes.map(() => [`${A} TS2307`]));
        expect(await says(root, { [B]: null }, [A])).toEqual(modes.map(() => [`${A} TS2307`]));
        write(root, { [MANIFEST]: sends({ ".": "./src/index.ts", "./*": "./src/*.ts" }) });
        expect(await says(root, { "packages/b/src/fresh.ts": "export const fresh = 1;\n", [A]: 'import { fresh } from "@x/b/fresh";\nexport const main: number = fresh;\n' })).toEqual(modes.map(() => []));
        // In the place of a file that goes, TypeScript finds another.
        write(root, { [MANIFEST]: '{"name":"@x/b","type":"module","main":"./src/index"}', "packages/b/src/index.d.ts": "export declare const b: string;\n" });
        expect(await says(root, { [B]: null, [A]: uses("string") })).toEqual(modes.map(() => []));
    });

    it("has one file for each that the edit makes, in this edit and in the next ones", async () => {
        const root = monorepo({}), BOX = "packages/b/src/box.ts", ALL = JSON.stringify({ name: "@x/b", type: "module", exports: { ".": "./src/index.ts", "./*": "./src/*.ts" } });
        const box = (type: string, value: string): string => `export const box: ${type} = ${value};\n`, use = 'import { box } from "@x/b/box";\nexport const main: number = box;\n';
        write(root, { "packages/b/package.json": ALL, [A]: use });
        for (const mode of modes) for (const isNative of [false, true]) {
            const kernel = start(root, mode), made = [{ targetFile: BOX, proposedContent: box("number", "1") }];
            const answer = isNative ? await kernel.previewAtomicBatch(made, [A]) : await kernel.interceptAtomicBatch(made, [A]);
            expect(answer.structured ?? []).toEqual([]);
            if (isNative) {
                write(root, { [BOX]: box("number", "1") });
                await kernel.notifyExternalChange([path.join(root, BOX)]);
            } else await kernel.commitToDisk();
            const next = await kernel.interceptAtomicBatch([{ targetFile: BOX, proposedContent: box("string", '""') }], [A]);
            expect((next.structured ?? []).map(e => `${e.file} ${e.code}`)).toEqual([`${A} TS2322`]);
            fs.rmSync(path.join(root, BOX));
        }
        // With a private member, the class of two files with the same text is not the same one.
        const twoWays = 'import { box } from "@x/b";\nimport { Box } from "@x/b/box";\nexport const main: Box = box;\n';
        const made = { [BOX]: "export class Box { private size = 1; }\n", [B]: 'import { Box } from "./box";\nexport const box = new Box();\n', [A]: twoWays };
        expect(await says(root, made)).toEqual(modes.map(() => []));
    });

    it("is read with the edit when the project is open through a link", async () => {
        const root = monorepo({}), link = `${root}-link`;
        fs.symlinkSync(root, link, "junction");
        try {
            await isReadWithTheEdit(link);
        } finally {
            started.clear();
            fs.unlinkSync(link);
        }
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
    });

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
    });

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
    });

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
