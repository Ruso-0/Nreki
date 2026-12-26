/**
 * TypeScript looks at who uses a file when the .d.ts of the file reads otherwise, and some changes do not show there. From
 * the second edit of a file on, one of them that broke another file was accepted (found 2026-12-26: with native edits in
 * 14.4.0 too, and with batch_edit from when it keeps the program between edits).
 *
 * Each case is a file, a change of it that its .d.ts does not show, and another file that `tsc` finds broken by it. All of
 * them live in one project, so that a case that counts for others shows as well.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as ts from "typescript";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { countHidden, noteFile } from "../src/kernel/backends/ts-hidden-changes.js";
import { NrekiKernel } from "../src/kernel/nreki-kernel.js";

interface Case {
    /** The file, the piece of it that changes, and what it becomes. It gives `Shop`. */
    shop: string;
    was: string;
    is: string;
    /** What the other file does with it: a number that is no longer one, or all of its text. */
    uses: string;
    ext?: "js" | "cts" | "mts";
}
const STOP = "{ throw new Error(why); }";
/** A function that is right as long as TypeScript knows that `call` does not come back. */
const ends = (call: string, more = ""): string => `import { Shop } from "./shop.js";\n${more}export function read(of?: string): string {\n    if (of === undefined) ${call};\n    return of;\n}\n`;
const BASES = 'class First { size = 1; }\nclass Second { size = "1"; }\nexport const both = (): number => [First, Second].length;\n';

const CASES: Readonly<Record<string, Case>> = {
    "a private member of a type of another file with the same name": {
        shop: 'import { make } from "./first.js";\nexport class Shop { private till = make(); }\n', was: "first", is: "second", uses: 'new Shop()["till"].size' },
    "a private member by another namespace of the imports": {
        shop: 'import * as First from "./first.js";\nimport * as Second from "./second.js";\nexport class Shop { private all = [new First.Till()]; }\nexport const both = (): number => [First, Second].length;\n',
        was: "new First.Till", is: "new Second.Till", uses: 'new Shop()["all"][0]!.size' },
    "a private member by another alias": {
        shop: "namespace First { export interface Till { size: number } }\nnamespace Second { export interface Till { size: string } }\nimport All = First;\nexport class Shop { private till!: All.Till; }\nexport type Both = [First.Till, Second.Till];\n",
        was: "All = First", is: "All = Second", uses: 'new Shop()["till"].size' },
    "a private member by another import = require": {
        shop: 'import all = require("./first.cjs");\nexport class Shop { private till!: all.Till; }\n', was: "first", is: "second", uses: 'new Shop()["till"].size', ext: "cts" },
    "a private member by the other form of an import": {
        shop: 'import type { Till } from "two" with { "resolution-mode": "import" };\nexport class Shop { private till!: Till; }\n', was: '"import"', is: '"require"', uses: 'new Shop()["till"].size', ext: "mts" },
    "what a private setter takes": {
        shop: "export class Shop { private get size(): number { return 1; } private set size(to: number | string) { void to; } }\n", was: "number | string", is: "number", uses: 'import { Shop } from "./shop.js";\nnew Shop()["size"] = "1";\n' },
    "a # member that takes the type of its class": {
        shop: "export class Shop<T> { #all?: number; has(): boolean { return this.#all !== undefined; } }\n", was: "#all?: number", is: "#all?: T", uses: 'import { Shop } from "./shop.js";\nexport const shop: Shop<number> = new Shop<string>();\n' },
    "a # member without a type that takes the one of its class": {
        shop: "export class Shop<T> { #all = [] as number[]; constructor(one?: T) { void one; } count(): number { return this.#all.length; } }\n", was: "number[]", is: "T[]", uses: 'import { Shop } from "./shop.js";\nexport const shop: Shop<number> = new Shop<string>();\n' },
    "a member of a class for inside that is now private": {
        shop: "class Till { size = 1; get(): number { return this.size; } }\nexport class Shop { private till = new Till(); }\n", was: "{ size", is: "{ private size", uses: 'new Shop()["till"].size' },
    "a member of a class for inside that is now of the class": {
        shop: "class Till { size = 1; }\nexport class Shop { private till = new Till(); }\n", was: "{ size", is: "{ static size", uses: 'new Shop()["till"].size' },
    "a member of a class for inside that cannot be written now": {
        shop: "class Till { size = 1 as number; }\nexport class Shop { private till = new Till(); }\n", was: "{ size", is: "{ readonly size", uses: 'import { Shop } from "./shop.js";\nnew Shop()["till"].size = 2;\n' },
    "what a class for inside has under any name": {
        shop: "class Till { [name: string]: number }\nexport class Shop { private till = new Till(); }\n", was: "number", is: "string", uses: 'new Shop()["till"]["size"]!' },
    "the type that a class for inside takes when none is given": {
        shop: "class Till<T = number> { size!: T; }\nexport class Shop { private till!: Till; }\n", was: "T = number", is: "T = string", uses: 'new Shop()["till"].size' },
    "a class for inside that is now abstract": {
        shop: "class Till { size = 1; }\nexport class Shop { private till = Till; }\n", was: "class Till", is: "abstract class Till", uses: 'new (new Shop()["till"])().size' },
    "a class for inside that others cannot make now": {
        shop: "class Till { constructor() {} size = 1; static open(): Till { return new Till(); } }\nexport class Shop { private till = Till; }\n", was: "{ constructor", is: "{ private constructor", uses: 'new (new Shop()["till"])().size' },
    "what the constructor of a class for inside takes": {
        shop: 'const START = "1";\nclass Till { constructor(of = START) { void of; } size = 1; }\nexport class Shop { private till = Till; }\n', was: '"1"', is: "1", uses: 'new (new Shop()["till"])("2").size' },
    "a class without a name": {
        shop: "export class Shop { private till = class { size = 1; }; }\n", was: "size = 1", is: 'size = "1"', uses: 'new (new Shop()["till"])().size' },
    "a class with the name of its constant": {
        shop: "const Till = class { size = 1; };\nexport class Shop { private till = new Till(); }\n", was: "size = 1", is: 'size = "1"', uses: 'new Shop()["till"].size' },
    "a class in a member of an object": {
        shop: 'const all = { "the-till": class { size = 1; } };\nexport class Shop { private till = new all["the-till"](); }\n', was: "size = 1", is: 'size = "1"', uses: 'new Shop()["till"].size' },
    "a class of inside a function with a member that is now private": {
        shop: "export function Shop() { class Till { size = 1; } return Till; }\n", was: "{ size", is: "{ private size", uses: "new (Shop())().size" },
    "the base that a function gives to a class": {
        shop: "function mix() { return class { size = 1; }; }\nclass Till extends mix() {}\nexport class Shop { private till = new Till(); }\n", was: "size = 1", is: 'size = "1"', uses: 'new Shop()["till"].size' },
    "the base of a class in a constant": {
        shop: `${BASES}const Base = First;\nclass Till extends Base {}\nexport class Shop { private till = new Till(); }\n`, was: "Base = First", is: "Base = Second", uses: 'new Shop()["till"].size' },
    "a number of an enumeration by a constant": {
        shop: "const FIRST = 1;\nenum Size { small = FIRST, large = 5 }\nexport class Shop { private size = Size.small as Size.small; }\n", was: "FIRST = 1", is: "FIRST = 2", uses: 'import { Shop } from "./shop.js";\nexport const isSmall = new Shop()["size"] === 1;\n' },
    "the name of a member by a constant": {
        shop: 'const NAME = "size";\nclass Till { [NAME] = 1; }\nexport class Shop { private till = new Till(); }\n', was: '"size"', is: '"total"', uses: 'new Shop()["till"].size' },
    "the name of a field by one of an object": {
        shop: 'const NAMES = { one: "size" } as const;\ninterface Till { [NAMES.one]: number }\nexport class Shop { private till!: Till; }\n', was: '"size"', is: '"total"', uses: 'new Shop()["till"].size' },
    "the name of a field of a written type": {
        shop: 'const NAME = "size";\nexport class Shop { private till!: { [NAME]: number }; }\n', was: '"size"', is: '"total"', uses: 'new Shop()["till"].size' },
    "a value of a namespace that a function gives": {
        shop: "function open() { return 1; }\nnamespace All { export const size = open(); }\nexport class Shop { private size: typeof All.size = All.size; }\n", was: "return 1", is: 'return "1"', uses: 'new Shop()["size"]' },
    "a whole namespace with what a function gives": {
        shop: "function open() { return 1; }\nnamespace All { export const size = open(); }\nexport class Shop { private all = All; }\n", was: "return 1", is: 'return "1"', uses: 'new Shop()["all"].size' },
    "a class of a namespace with what a function gives": {
        shop: "function open() { return 1; }\nnamespace All { export class Till { size = open(); } }\nexport class Shop { private till = new All.Till(); }\n", was: "return 1", is: 'return "1"', uses: 'new Shop()["till"].size' },
    "a type of inside a function that goes by a value of it": {
        shop: "export function Shop() { const start = { size: 1 }; interface Till { of: typeof start } const till: Till = { of: start }; return till; }\n", was: "size: 1", is: 'size: "1"', uses: "Shop().of.size" },
    "a type of inside a function that goes by what the function takes": {
        shop: "export function Shop() { const open = (start = 1) => { interface Till { of: typeof start } return { of: start } as Till; }; return open(); }\n", was: "start = 1", is: 'start = "1"', uses: "Shop().of" },
    "a member that is added to a function": {
        shop: "function open() {}\nopen.size = 1;\nexport class Shop { private open = open; }\n", was: "size = 1", is: 'size = "1"', uses: 'new Shop()["open"].size' },
    "a member that is added to a function in brackets": {
        shop: 'function open() {}\nopen["size"] = 1;\nexport class Shop { private open = open; }\n', was: '"size"] = 1', is: '"size"] = "1"', uses: 'new Shop()["open"].size' },
    "a call that never comes back, when two classes change which one has the type written": {
        shop: `const stop = (why: string): never => ${STOP};\nexport class Till { stop = stop; }\nexport class Shop { static stop: (why: string) => never = stop; }\n`,
        was: "Till { stop = stop; }\nexport class Shop { static stop: (why: string) => never = stop; }", is: "Till { stop: (why: string) => never = stop; }\nexport class Shop { static stop = stop; }", uses: ends('Shop.stop("no")') },
    "a call that never comes back, by the name of a type": {
        shop: `import type { Stop } from "./first.js";\nexport const Shop: Stop = why => ${STOP};\n`, was: `: Stop = why => ${STOP}`, is: ` = ((why: string) => ${STOP}) as Stop`, uses: ends('Shop("no")') },
    "a call that never comes back, out of an object": {
        shop: `const all = { Shop: (why: string): never => ${STOP} };\nexport const Shop: (why: string) => never = all.Shop;\n`, was: "Shop: (why: string) => never = all.Shop", is: "{ Shop } = all", uses: ends('Shop("no")') },
    "a call that never comes back, that the constructor declares": {
        shop: `const fail = (why: string): never => ${STOP};\nexport class Shop { constructor(public stop: (why: string) => never = fail) {} }\n`, was: ": (why: string) => never = fail", is: " = fail", uses: ends('shop.stop("no")', "declare const shop: Shop;\n") },
    "a call that never comes back, under a name with quotes": {
        shop: `export class Shop { static "stop": (why: string) => never = why => ${STOP}; }\n`, was: ": (why: string) => never = why =>", is: " = (why: string): never =>", uses: ends('Shop.stop("no")') },
    "a call that never comes back, to a function without a written type": {
        shop: "declare const leave: (code: number) => never;\nexport function Shop(why: string): never { return leave(why.length); }\n", was: "(why: string): never", is: "(why: string)", uses: ends('Shop("no")') },
    "a private parameter of a constructor that shows another form": {
        shop: "export class Shop { constructor(of: string); constructor(of: string, private size = 1) { void of; } }\n", was: "size = 1", is: 'size = "1"', uses: 'new Shop("")["size"]' },
    "a private member by a constant that can hold only its text now": {
        shop: 'const START = "a";\nexport class Shop { private readonly name = START; }\n', was: 'START = "a"', is: 'START: "a" = "a"', uses: 'import { Shop } from "./shop.js";\nexport let name = new Shop()["name"];\nname = "b";\n' },
    "a constant that an enumeration of another file takes": {
        shop: "const FIRST = 1 << 1;\nexport const Shop = FIRST << 1;\n", was: "1 << 1", is: "1 << 2", uses: 'import { Shop } from "./shop.js";\nenum Size { small = Shop }\nexport const size: 4 = Size.small;\n' },
    "a namespace of another one that holds only types now": {
        shop: "export namespace Shop { export const size = 1; export namespace Till { export interface One { size: number } const all = 1; void all; } }\n", was: " const all = 1; void all;", is: "", uses: 'import { Shop } from "./shop.js";\nexport const till = Shop.Till;\n' },
    "what a function of JavaScript builds": {
        shop: "/** @constructor */\nfunction Till() { /** @type {number} */ this.size = 1; }\nexport class Shop {\n    /** @private */\n    till = new Till();\n}\n", was: "{number} */ this.size = 1", is: '{string} */ this.size = "1"', uses: 'new Shop()["till"].size', ext: "js" },
};

const till = (size: string): string => `export class Till { size: ${size} = null!; }\nexport const make = (): Till => new Till();\nexport type Stop = (why: string) => never;\n`;
const all = Object.entries(CASES).map(([name, one], i) => {
    const ext = one.ext ?? "ts", runs = ext.replace("ts", "js"), named = (text: string): string => text.replaceAll("./shop.js", `./shop-${i}.${runs}`);
    const uses = one.uses.startsWith("import ") ? one.uses : `import { Shop } from "./shop.js";\nexport const size: number = ${one.uses};\n`;
    return { name, shop: `src/shop-${i}.${ext}`, uses: `src/uses-${i}.ts`, text: one.shop, next: one.shop.replace(one.was, one.is), usesText: named(uses) };
});

describe.each(["batches", "native edits"])("after %s, project mode sees what breaks others without showing in the .d.ts", way => {
    let root = "", broken: readonly string[] = [];
    const compilerOptions = { target: "ES2022", module: "Node16", moduleResolution: "Node16", strict: true, noEmit: true, types: [], skipLibCheck: true, allowJs: true, checkJs: true, strictPropertyInitialization: false };
    const files: Readonly<Record<string, string>> = {
        "package.json": '{"name":"x","type":"module"}', "tsconfig.json": JSON.stringify({ compilerOptions, include: ["src"] }),
        "node_modules/two/package.json": '{"name":"two","version":"1.0.0","exports":{"import":{"types":"./one.d.mts"},"require":{"types":"./one.d.cts"}}}',
        "node_modules/two/one.d.mts": "export interface Till { size: number }\n", "node_modules/two/one.d.cts": "export interface Till { size: string }\n",
        "src/both.mts": 'import type { Till } from "two" with { "resolution-mode": "import" };\nimport type { Till as Other } from "two" with { "resolution-mode": "require" };\nexport type Both = [Till, Other];\n',
        "src/first.ts": till("number"), "src/second.ts": till("string"), "src/first.cts": "export interface Till { size: number }\n", "src/second.cts": "export interface Till { size: string }\n",
        ...Object.fromEntries(all.flatMap(({ shop, text, uses, usesText }) => [[shop, text], [uses, usesText]])),
    };
    beforeAll(async () => {
        root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "nreki-hidden-")));
        for (const [name, text] of Object.entries(files)) {
            fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
            fs.writeFileSync(path.join(root, name), text);
        }
        const kernel = new NrekiKernel();
        kernel.boot(root, "project");
        // Two edits that change nothing for the others: from then on TypeScript has the .d.ts of each file to compare.
        for (const more of ["// one\n", "// one\n// two\n"]) {
            const edits = all.map(({ shop, text }) => ({ targetFile: shop, proposedContent: text + more }));
            const result = await (way === "batches" ? kernel.interceptAtomicBatch(edits) : kernel.previewAtomicBatch(edits));
            expect([result.safe, result.structured ?? []]).toEqual([true, []]);
            if (way === "batches") { await kernel.commitToDisk(); continue; }
            for (const { targetFile, proposedContent } of edits) fs.writeFileSync(path.join(root, targetFile), proposedContent);
            await kernel.notifyExternalChange(edits.map(edit => path.join(root, edit.targetFile)));
        }
        const result = await kernel.interceptAtomicBatch(all.map(({ shop, next }) => ({ targetFile: shop, proposedContent: next })));
        await kernel.rollbackAll();
        broken = (result.structured ?? []).map(error => error.file);
    }, 120_000);
    afterAll(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }));

    it.each(all)("$name", ({ shop, uses }) => {
        expect(broken.filter(file => file === shop || file === uses)).toEqual([uses]);
    });
});

describe("what changes nothing for the others does not count", () => {
    const options: ts.CompilerOptions = { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, strict: true, declaration: true, types: [] };
    /** What TypeScript compares to know whether it has to look at who uses the file. */
    function compared(text: string): string {
        const host = ts.createCompilerHost(options), read = host.getSourceFile.bind(host);
        host.getSourceFile = (name, how, ...rest) => name === "shop.ts" ? ts.createSourceFile(name, text, how, true) : read(name, how, ...rest);
        host.createHash = said => said;
        countHidden(host);
        const program = ts.createProgram(["shop.ts"], options, host), said: string[] = [];
        noteFile(program, host);
        program.emit(program.getSourceFile("shop.ts"), (_name, dts) => { said.push(host.createHash?.(dts) ?? ""); }, undefined, true);
        expect(said).toHaveLength(1);
        return said.join();
    }
    const SHOP = `import { join } from "node:path";
import { sep } from "node:path";
const START = 1;
class Till { constructor(readonly of: number) { this.count(); } get size() { return this.of; } count() { return 1; } }
function open(of = START) { return new Till(of); }
export class Shop {
    #seen = 0;
    private till = open();
    private opens?: typeof open;
    private total = 0;
    private readonly all: string[] = [];
    private first(of: string): string { return join(of, "a"); }
    private get last() { return this.all.at(-1); }
    get size() { return this.till.size + this.total; }
    set size(to) { this.total = to; }
}
export const make = () => { const one = 1; return new Shop(); };
export function close(of: Shop) { return of.size; }
const all = { one: 1, two: 2 };
export const one = all.one;
export let last = 1 + 1;
`;

    it.each<[string, string, string]>([
        ["the body of a function", "const one = 1; return new Shop()", "const two = 2; return new Shop()"],
        ["the body of a function for inside that gives the same", "return new Till(of)", "const till = new Till(of + 1); return till"],
        ["the body of a private method", 'return join(of, "a")', 'return join("a", of)'],
        ["the body of a private getter that gives the same", "return this.all.at(-1)", "return this.all.at(-2)"],
        ["the body of a method of a class for inside that gives the same", "return 1; } }", "return 2; } }"],
        ["the body of the constructor of a class for inside", "{ this.count(); }", "{ this.count(); this.count(); }"],
        ["the value of a private member of the same type", "total = 0", "total = 7"],
        ["the type of a # member when the class takes none", "#seen = 0", '#seen = "0"'],
        ["the value of a private member with its type written", "string[] = []", 'string[] = ["a"]'],
        ["the written type of a function that gives the same", "close(of: Shop)", "close(of: Shop): number"],
        ["a function for inside that no type names", "export class Shop", "function count(of: string) { return of.length; }\nexport class Shop"],
        ["an import that no type names", 'import { sep } from "node:path";', 'import { sep, posix } from "node:path";'],
        ["the rest of the object that a constant comes from", "two: 2", 'two: "2"'],
        ["the value of a variable", "1 + 1", "1 + 2"], // an enumeration only takes constants
    ])("%s", (_name, was, is) => {
        expect(SHOP.split(was)).toHaveLength(2);
        expect(compared(SHOP.replace(was, is))).toBe(compared(SHOP));
    });

    it.each<[string, string, string]>([
        ["what a method of a class for inside gives", "return 1; } }", 'return "1"; } }'],
        ["a constant enumeration that is only declared", "export const enum Size", "export declare const enum Size"], // TS2748 with isolatedModules
        ["one of a namespace that is only declared", "export namespace All", "export declare namespace All"],
        ["the number of a constant", "-(1)", "-(2)"], ["the text of a constant", "}cm", "}km"], ["a constant by another one", 'Size["small"] + 1', 'Size["small"] + 2'],
    ])("and this does: %s", (_name, was, is) => {
        const text = `${SHOP}export const enum Size { small = 1 }\nexport namespace All { export const enum Length { short = 1 } }
export const below = -(1), unit = \`\${START}cm\` + ".", next = Size["small"] + 1;\n`;
        expect(text.split(was)).toHaveLength(2);
        expect(compared(text.replace(was, is))).not.toBe(compared(text));
    });
});
