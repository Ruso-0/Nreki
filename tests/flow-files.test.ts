/**
 * A Flow file (`// @flow`) writes types in a .js file. In the measurement of 2026-12-23 a correct batch_edit on one was
 * refused: "TS8010 Type annotations can only be used in TypeScript files". TypeScript's opinion of such a file blocks
 * nothing now; Flow's own parsers say whether its syntax is broken.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AstSandbox } from "../src/ast-sandbox.js";
import { CircuitBreaker } from "../src/circuit-breaker.js";
import { detectMode } from "../src/detect-mode.js";
import { NrekiEngine } from "../src/engine.js";
import { handleBatchEdit, handleEdit } from "../src/handlers/code/edit.js";
import { NrekiKernel } from "../src/kernel/nreki-kernel.js";
import { TokenMonitor } from "../src/monitor.js";
import type { RouterDependencies } from "../src/router.js";

let root: string;
let engine: NrekiEngine | undefined;
const sandbox = new AstSandbox();
beforeAll(() => sandbox.initialize());
beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-flow-"));
    vi.stubEnv("NREKI_SEMANTIC", "off");
});
afterEach(() => {
    engine?.shutdown();
    engine = undefined;
    vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
});

const read = (file: string) => fs.readFileSync(path.join(root, file), "utf8");
/** The tools over a real compiler, as the server starts them for this project. */
function open(files: Record<string, string>): RouterDependencies {
    for (const [file, content] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
        fs.writeFileSync(path.join(root, file), content);
    }
    const mode = detectMode(root);
    const kernel = new NrekiKernel();
    if (mode !== "syntax") kernel.boot(root, mode);
    engine = new NrekiEngine({ dbPath: path.join(root, ".nreki.db"), watchPaths: [root] });
    return { engine, monitor: new TokenMonitor(), sandbox, circuitBreaker: new CircuitBreaker(root), kernel, nrekiMode: mode };
}
type Patch = { path: string; search_text: string; replace_text: string };
const batch = async (deps: RouterDependencies, ...edits: Patch[]) => {
    const r = await handleBatchEdit({ action: "batch_edit", edits: edits.map(e => ({ mode: "patch" as const, ...e })) }, deps);
    return { refused: r.isError === true, text: r.content.map(c => c.text ?? "").join("\n") };
};
const single = async (deps: RouterDependencies, edit: Patch) => {
    const r = await handleEdit({ action: "edit", mode: "patch", ...edit }, deps);
    return { refused: r.isError === true, text: r.content.map(c => c.text ?? "").join("\n") };
};

const FLOW = "// @flow\nimport type { Thing } from './thing';\n\nexport function first(a: number): number {\n  return a + 1;\n}\n\nexport function last(b: ?Thing): string {\n  return b ? b.name : '';\n}\n";
const THING = "// @flow\nexport type Thing = {| +name: string |};\n";
const config = (options: object) => JSON.stringify({ compilerOptions: options });
const PROJECTS: Array<[string, string, Record<string, string>]> = [
    ["a project without a TypeScript config", "src/", { "package.json": "{}" }],
    ["a jsconfig.json that checks no JS", "src/", { "package.json": "{}", "jsconfig.json": config({ checkJs: false }) }],
    ["a tsconfig.json with checkJs", "src/", { "tsconfig.json": config({ allowJs: true, checkJs: true, strict: true, noEmit: true, module: "ESNext", moduleResolution: "Bundler" }) }],
    ["a config of its own inside a bigger project", "packages/app/", { "package.json": "{}", "packages/app/tsconfig.json": config({ allowJs: true, checkJs: true, strict: true, noEmit: true, module: "ESNext", moduleResolution: "Bundler" }) }],
];

describe.each(PROJECTS)("a Flow file in %s", (_, dir, setup) => {
    const project = () => open({ ...setup, [`${dir}name.js`]: FLOW, [`${dir}thing.js`]: THING });
    const file = `${dir}name.js`;
    const MIDDLE = "export function middle(c: mixed, d: Object, ...rest: Array<?string>): {| +c: string |} {\n  return { c: String(c) };\n}\n\n";

    it("takes new code with types, one edit or several", async () => {
        const deps = project();
        const several = await batch(deps,
            { path: file, search_text: "return a + 1;", replace_text: "const more: ?number = a;\n  return (more: any) + 2;" },
            { path: file, search_text: "export function last(", replace_text: MIDDLE + "export function last(" });
        expect(several.refused, several.text).toBe(false);
        const one = await single(deps, { path: file, search_text: "return b ? b.name : '';", replace_text: "const name: string = b ? b.name : '';\n  return name;" });
        expect(one.refused, one.text).toBe(false);
        expect(read(file)).toBe(FLOW.replace("return a + 1;", "const more: ?number = a;\n  return (more: any) + 2;").replace("export function last(", MIDDLE + "export function last(")
            .replace("return b ? b.name : '';", "const name: string = b ? b.name : '';\n  return name;"));
        for (const { text } of [several, one]) expect(text).not.toMatch(/JS semantics|TypeScript types on/); // it says what it did not check
    });

    it("still refuses broken syntax and says where", async () => {
        const deps = project();
        const patch = { path: file, search_text: "return a + 1;", replace_text: "return (a + 1;" };
        for (const { refused, text } of [await batch(deps, patch), await single(deps, patch)]) {
            expect(refused, text).toBe(true);
            expect(text).toMatch(/\b5\b/);
        }
        expect(read(file)).toBe(FLOW);
    });

    it("keeps judging the other files of the batch", async () => {
        const deps = open({ ...setup, [`${dir}name.js`]: FLOW, [`${dir}thing.js`]: THING, [`${dir}plain.js`]: "export function total(x) {\n  return x;\n}\n" });
        const good = { path: file, search_text: "return a + 1;", replace_text: "const b: number = a;\n  return b;" };
        const typed = await batch(deps, good, { path: `${dir}plain.js`, search_text: "return x;", replace_text: "const y: number = x;\n  return y;" });
        expect(typed.refused, typed.text).toBe(true);
        expect(typed.text).toContain("TS8010"); // types in a .js file that is not Flow's do break it
        expect(read(file)).toBe(FLOW);
    });

    it("a file that leaves Flow is compared with what it was", async () => {
        const deps = project();
        const only = await batch(deps, { path: file, search_text: "// @flow\n", replace_text: "" });
        expect(only.refused, only.text).toBe(false);
        const typo = await batch(deps, { path: file, search_text: "  return a + 1;", replace_text: "  const b: number = a;\n  return b;" });
        expect(typo.refused, typo.text).toBe(true);
    });
});

describe("the syntax of a Flow file", () => {
    const valid = async (code: string, original?: string) => (await sandbox.validateCode(`// @flow\n${code}`, "javascript", original === undefined ? undefined : `// @flow\n${original}`)).valid;

    it.each([
        "type A = {| +a: string, b?: number, ... |} | { [string]: number, ...B };\n".replace(", ... |}", " |}"),
        "export opaque type A: string = string;\nimport typeof B from './b';\nimport { type C, typeof D } from './c';\n",
        "function f<T: Object = {}>(a: T, b: ?string, ...c: Array<*>): boolean %checks { return (a: any) === b; }\n",
        "component A(b: string) { return <div>{b}</div>; }\nhook useA(b: mixed): b is string { return typeof b === 'string'; }\n",
        "enum E of string { A = 'a' }\nconst a = b as string;\ntype K = keyof typeof a;\n",
        "declare module.exports: { f(string, number): void };\n",
        // Known to only one of the two parsers.
        "@observer class A { @observable b: number = 1; static { f(); } }\n",
        "import a from './a.json' with { type: 'json' };\nexport { a as 'b-c' };\nconst b: number = await a;\n",
    ])("%s is no error", async code => {
        expect(await valid(code)).toBe(true);
    });

    it.each([
        "function f(a: number { return a; }\n", "const a: ?string = f(1;\n", "type A = {| a: string };\n", "function f(): void { } }\n", "const a = <div><span></div>;\n",
        "const a: string = b!;\n", "class A { constructor(private b: string) {} }\n", // TypeScript's own syntax: Flow does not read it
    ])("%s is one", async code => {
        expect(await valid(code)).toBe(false);
    });

    it("what the parsers did not know before the edit does not refuse it", async () => {
        const unknown = "const a: number = match (b) { 1 => 2, _ => 3 };\nconst c: string = 'c';\n";
        expect(await valid(unknown)).toBe(false);
        expect(await valid(unknown.replace("'c'", "'d'"), unknown)).toBe(true);
        expect(await valid(unknown.replace("1 => 2", "1 => 4"), unknown)).toBe(true);
    });
});
