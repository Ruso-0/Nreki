/**
 * In a fresh clone TypeScript complains of right code because it cannot see the packages: a name that Node's types declare,
 * a member that a class takes from a package, a variable that a package gave a value to. An edit must not be refused for
 * that. One that is wrong for any other reason still must, next to the same values.
 * Every change here is checked in the clone and in the same project with its packages, which says whether it is right.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import ts from "typescript";
import { TsErrorBaseline } from "../src/kernel/backends/ts-error-baseline.js";
import { MissingTypes } from "../src/kernel/backends/ts-missing-types.js";
import { ensureHologramReady } from "../src/handlers/code/kernel-bridge.js";
import { standaloneContractError } from "../src/kernel/backends/ts-compiler-wrapper.js";
import { NrekiKernel } from "../src/kernel/nreki-kernel.js";
import type { JsonObject } from "../src/utils/json.js";

type Files = Record<string, string>;
type Mode = "project" | "file" | "hologram";

const tsconfig = (options: JsonObject = {}): string => JSON.stringify({
    compilerOptions: {
        target: "ES2022", module: "Node16", moduleResolution: "Node16", strict: true, jsx: "preserve", noEmit: true, skipLibCheck: true,
        noUncheckedSideEffectImports: true, noImplicitOverride: true, noImplicitReturns: true, ...options,
    },
    include: ["src"],
});
const PROJECT: Files = {
    "package.json": JSON.stringify({ name: "app", type: "module", dependencies: { pkg: "1" }, devDependencies: { "@types/node": "1", "@types/jest": "1", "@types/jquery": "1" } }),
    "tsconfig.json": tsconfig(),
    "src/own.ts": [
        "import { Base, type Options } from \"pkg\";",
        "export interface Own { name: string; size?: number }",
        "export interface Props extends Options { title: string; other?: string }",
        "export class Stopper extends Base { go(): void {} halt(): void {} }",
        "export type Key = `local:${string}` | `sync:${string}`;",
        "export type Size = \"size-md\" | \"size-lg\";",
        "export type Path = `/things/${string}`;",
        "export type Page = `page-${string}.html`;",
        "export type Maybe<T> = T | undefined;",
        "export interface Result<T> { value: T; error?: string }",
        "export declare function takesText(text: string): void;",
        "export declare function takesNumber(n: number): void;",
        "export declare function store<K extends Key>(key: K): void;",
        "export declare function load<T>(name: string): T;",
        "export declare function retry<T>(this: void, run: () => Promise<T>): Promise<T>;",
        "export declare function put<T>(list: T[], item: T, how: unknown): T;",
        "export declare function firstOf<T>(list: T[]): T | undefined;",
        "export declare function firstOrNull<T>(list: T[]): T | null;",
        "export declare function valueOf<T>(result: Result<T>): T;",
        "export declare function joined<T>(...lists: T[][]): T[];",
        "export declare function merged<T>(lists: T[][]): T[];",
        "export declare function ownFirst<T extends Own>(list: T[], more: T[]): T;",
        "export declare function valueBy<K, V>(keys: K[], pairs: [K, V][]): V;",
        "export declare function render<T>(how: { rows: T[]; cells: { title: string; text(row: T): string }[] }): T[];",
        "export declare function once<T>(run: T): T;",
        "export declare function tagged<T>(box: { T: string; kind: \"T\"; value: T }): T;",
        "export declare function both(text: string, n: number): void;",
        "export declare function gone(value: never): never;",
        "export declare const maybe: string | undefined;",
        "export const STYLES = { md: \"a\", lg: \"b\" };",
        "export const COLORS = { md: { text: \"a\" }, lg: { text: \"b\" } };",
        "export declare function styleOf(size: keyof typeof STYLES): string;",
        "",
    ].join("\n"),
    "src/all.ts": "export * from \"pkg\";\nexport * from \"./all-again.js\";\nexport const here = 1;\n",
    "src/all-again.ts": "export * from \"./all.js\";\n",
    "src/own-again.ts": "export * from \"./own.js\";\nexport { hash } from \"pkg\";\n",
    "src/Item.ts": "export interface Box<Item> { item: Item }\nexport declare function itemOf<Item>(box: Box<Item>): Item;\n",
    "src/logo.svg": "<svg/>",
    "src/index.css": "a {}",
    "src/uses.ts": [
        "import type { Own } from \"./own.js\";",
        "export const first = macro(\"a\");",
        "export const mode = import.meta.env.MODE;",
        "setTimeout(() => {}, 100).unref();",
        "export const lost = (own: Own) => own.lost;", // wrong with the packages too
        "",
    ].join("\n"),
    "src/env.d.ts": "declare namespace NodeJS { interface ProcessEnv { KEY: string } }\ndeclare namespace jest { interface Matchers { toBeOwn(): void } }\n",
};

const PACKAGES: Files = {
    "node_modules/pkg/package.json": "{\"name\":\"pkg\",\"type\":\"module\",\"types\":\"index.d.ts\"}",
    "node_modules/pkg/index.d.ts": `
export interface Options { testID?: string; children?: string | null; onPress?(id: string, times: number): void }
export interface Thing {
    id: string; name: "md" | "lg"; area: "local" | "sync"; file: \`\${string}.html\`; words: string[]; runs: (() => void)[]; at: number; done?: (value: string) => void;
}
export type Handler = (thing: Thing) => string;
export class Base { style: string; run(): void; stop(): void }
export class Failure extends Error { constructor(message: string, status?: number); status: number }
export class Client { onmessage: (message: Thing, ...rest: string[]) => void; onmake: (a: Thing) => (b: Thing) => string }
export type Id = string;
export type Name = "md" | "lg";
export function onPair(run: (...pair: [string, number]) => void): void;
export interface Transaction { query<T>(text: string): Promise<T[]>; Batch: new <T>() => T[] }
export function transaction<T>(run: (tx: Transaction) => Promise<T>): Promise<T>;
export function hash(text: string): string;
export function on(event: string, run: (message: Thing) => void): void;
export function use(run: (a: Thing) => (b: Thing) => string): void;
export function css(text: TemplateStringsArray, ...values: ((props: Thing) => string)[]): string;
export function forwardRef(run: (props: { size?: "md" | "lg"; id: string }, ref: Thing) => string[]): Thing;
export function Reader(props: { onRead?(thing: Thing): void; children(thing: Thing): string }): string;
export function Table(props: { cells: ((thing: Thing) => string)[]; show?(thing: Thing): string }): string;
export function expect(value: unknown): { toBe(other: unknown): void };
export function beforeEach(run: () => void): void;
export const table: {
    load(key: string): Promise<Thing>; get(key: string): Promise<string | undefined>; read(): string | undefined; run(): (() => void) | undefined;
    all(): Thing[]; result(): { value: string }; list(): { value: string[] }; pairs(): [string, string][];
    tagged(): { T: string; kind: "T"; value: string }; box(): { item: string }; states(): ["known" | "unknown", string][];
    findFirst(key: string): string | undefined; findMany(): string[]; findAll(): string[]; exit(): void;
    findFirstOrThrow(key: string): string; findOrCreate(key: string): string; findOrFail(key: string): string;
    at(place: number): string | undefined; first(): string | undefined; last(): string | undefined; pop(): string | undefined; shift(): string | undefined;
    exec(text: string): string | null; match(text: string): string | null; getItem(key: string): string | null;
};
export function pick(run: (size?: "md" | "lg") => string): void;
export const items: Record<string, Thing>;
export const thing: Thing;
export const config: Thing | undefined;
`,
    "node_modules/@types/app/index.d.ts": `
declare function macro(name: string): string;
declare function $(query: string): { hide(): void };
declare function describe(name: string, run: (this: { timeout(ms: number): void }) => void): void;
declare function beforeEach(run: () => void): void;
declare function expect(value: unknown): { toBe(other: unknown): void };
interface ImportMeta { env: Record<string, string> }
declare namespace jest { function fn(): void; type Mock = () => void }
declare module "*.svg" { const url: string; export default url }
declare module "*.css" {}
declare module "*?raw" { const text: string; export default text }
declare namespace JSX {
    type Element = string;
    interface IntrinsicAttributes { key?: string }
    interface IntrinsicElements { button: { onClick?(event: { x: number }): void; children?: string } }
    interface ElementChildrenAttribute { children: {} }
}
`,
    "node_modules/@types/node/index.d.ts": `
type BufferEncoding = "utf8" | "hex";
declare namespace NodeJS {
    interface Timeout { close(): this; hasRef(): boolean; ref(): this; refresh(): this; unref(): this }
    interface Immediate { unref(): this }
}
declare function setTimeout<T extends any[]>(run: (...args: T) => void, ms?: number, ...args: T): NodeJS.Timeout;
declare function setTimeout(run: (_: void) => void, ms?: number): NodeJS.Timeout;
declare function setInterval<T extends any[]>(run: (...args: T) => void, ms?: number, ...args: T): NodeJS.Timeout;
declare function setInterval(run: (_: void) => void, ms?: number): NodeJS.Timeout;
declare function clearTimeout(timer: NodeJS.Timeout | string | number | undefined): void;
declare function clearInterval(timer: NodeJS.Timeout | string | number | undefined): void;
declare function setImmediate(run: () => void): NodeJS.Immediate;
declare function clearImmediate(timer: NodeJS.Immediate | undefined): void;
declare var process: { env: Record<string, string | undefined>; abort(): never; exit(code?: number): never; chdir(dir: string): void };
declare var Buffer: { from(text: string): { length: number } };
interface ErrorConstructor { captureStackTrace(target: object): void }
interface SymbolConstructor { readonly dispose: unique symbol }
declare module "node:events" { export class EventEmitter { emit(name: string, ...values: unknown[]): boolean; on(name: string, run: (value: string) => void): this } }
declare module "node:fs" {
    const fs: {
        readdirSync(dir: string): string[];
        readFileSync(file: string, how: "utf8"): string;
        promises: { realpath(file: string): Promise<string> };
    };
    export default fs;
}
`,
};

/** What a change does, and what it writes: where there was nothing, or over what there was. */
type Right = [what: string, is: string, was?: string];
/** The errors, too, that it is refused for in the clone. */
type Wrong = [what: string, errors: string[], is: string, was?: string];

const RIGHT: Right[] = [
    ["a name that Node's types declare", `
        const soon = setImmediate(() => {});
        clearImmediate(soon);
        export const how: BufferEncoding = "utf8";`],
    ["a name that Node's types declare, like one of the file", `const buffer = Buffer.from("a"); export const size = buffer.length;`],
    ["a type of Node, where the project adds one to its namespace", `export const start = (): NodeJS.Timeout => setTimeout(() => {}, 100);`],
    ["the names of a test runner and of jQuery", `
        beforeEach(() => { $("#a").hide(); });
        expect(1).toBe(1);`],
    ["a name of a test runner that was one of a package, or is another thing elsewhere in the file", `
        export const trim = (expect: string): string => expect.trim();
        export const size = (text: string): number => { expect(text).toBe("a"); return text.length; };
        beforeEach(() => {});
        expect(trim("a")).toBe("a");`, `
        import { beforeEach } from "pkg";
        export const trim = (expect: string): string => expect.trim();
        export const size = (text: string): number => text.length;
        beforeEach(() => {});`],
    ["what a package has in a namespace that the project adds to", `jest.fn(); export type Fn = jest.Mock;`],
    ["the this of a function given to a package", `
        describe("a", function () {
            this.timeout(100);
            describe("b", function () { [1].forEach(() => { this.timeout(100); }); });
        });
        describe("c", () => { describe("d", function () { this.timeout(100); }); });
        export class Suite { run(): void { describe("a", function () { describe("b", function () { this.timeout(100); }); }); } }`],
    ["what a package gives, in code that was there", `
        import { Base, Failure } from "pkg";
        class Mine extends Failure {}
        export class Old extends Base { size(text: string): number { this.stop(); expect(text).toBe("a"); return text.length; } }
        export const made = new Mine("a", 5), list = ["a"];`, `
        import { Base, Failure } from "pkg";
        class Mine extends Failure {}
        export class Old extends Base { size(text: string): number { return text.length; } }
        export const made = Mine, list = ["a"];`],
    ["a call with types to what a package gives", `
        import { transaction } from "pkg";
        export const first = transaction(async tx => (await tx.query<{ id: string }>("a"))[0].id);
        export const batch = transaction(async tx => new tx.Batch<string>());`],
    ["a global of a package that the project already used", `export const second = macro("b");`],
    ["a method of a timer", `
        const timer = setTimeout(() => {}, 100);
        timer.unref();
        clearTimeout(timer);
        export class Clock {
            private every?: ReturnType<typeof setInterval>;
            start(): void { this.every = setInterval(() => {}, 100); this.every.unref(); }
            stop(): void { this.every?.unref(); clearInterval(this.every); }
        }`],
    ["a method of a timer that is given a function with parameters", `
        const say = (text: string, times?: number): void => console.log(text, times);
        setTimeout(say, 100, "a", 2).unref();
        setInterval(say, 100, "a").unref();
        setTimeout((text, times) => console.log(text.repeat(times)), 100, "a", 2).unref();
        export const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms).unref());
        export const tick = (ms: number) => new Promise(resolve => setInterval(resolve, ms).unref());`],
    ["what is in a Map, a Set or a list that can be empty", `
        import { config, items, table, thing } from "pkg";
        import { maybe, render, takesNumber, takesText } from "./own.js";
        const sizes = new Map(config?.words.map(word => [word, word.length]) ?? []);
        takesNumber(sizes.get("a") ?? 0);
        for (const word of new Set(maybe ? table.findMany() : undefined)) takesText(word);
        for (const word of new Set(maybe ? table.findMany() : [thing.id])) takesText(word);
        for (const thing of Object.values(maybe ? items : {})) takesText(thing.id);
        takesText(render(maybe ? { rows: table.all(), cells: [] } : { rows: [], cells: [] })[0].id);
        declare function firstIn<T>(table: { [name: string]: T }): T;
        takesText(firstIn(maybe ? items : { a: thing }).id);`],
    ["a destructuring in an assignment, and a list that takes its type from what it is given", `
        import { config, thing } from "pkg";
        import { COLORS, takesText } from "./own.js";
        let text = "", list = [], more = [], word: string | undefined;
        ({ text } = COLORS[thing.name]);
        list = thing.words.filter(one => one !== text);
        more = config?.words ?? [];
        word = thing.id;
        takesText(word);
        export const size: number = list.length + more.length;`],
    ["what Node adds to Error and to Symbol", `
        export const failure = new Error("a"); Error.captureStackTrace(failure);
        export class Lock { [Symbol.dispose](): void {} }`],
    ["a member that a package adds to a type of TypeScript, and the project already used", `export const key = import.meta.env.KEY;`],
    ["a member that a class takes from a package", `
        import { EventEmitter } from "node:events";
        export class Watcher extends EventEmitter { run(): void { this.emit("change", 1); } }
        new Watcher().on("change", file => { file.trim(); });`],
    ["the constructor that a class takes from a package", `
        import { Failure } from "pkg";
        class Mine extends Failure {}
        export const failures = [new Mine("a"), new Mine("a", 5)];`],
    ["a name of a package, from a module that gives them all again", `
        import { hash, type Thing } from "./all-again.js";
        import * as all from "./all.js";
        export { hash as again } from "./all-again.js";
        export const id = (one: Thing): string => hash(one.id) + all.hash("a");`],
    ["a property that an interface takes from a package", `
        import type { Own, Props } from "./own.js";
        export const ids = (all: Props, some: Partial<Props>, most: Omit<Props, "title">, least: Omit<Omit<Props, "title">, "other">, both: Own & Props) =>
            [all.testID, some.testID, most.testID, least.testID, both.testID];
        export const idOf = ({ testID }: Props): Props["testID"] => testID;`],
    ["one, by an Omit that is not the one of TypeScript", `
        import type { Props } from "./own.js";
        type Omit<T> = { [Key in keyof T]: T[Key] };
        export const id = (all: Omit<Props>) => all.testID;`],
    ["an own object, where all that is asked for can be left out", `
        import type { Options } from "pkg";
        interface Shape extends Options { round?: boolean }
        const given = { testID: "a" }, Button = (props: Shape): string => String(props.round);
        export const button = <Button {...given} />, text = Button(given), shape: Shape = given;`],
    ["a property of a package in an object", `
        import { thing } from "pkg";
        import { takesText, type Own, type Props } from "./own.js";
        let text: string | undefined;
        export const card: Props = { title: "a", testID: "b", onPress: (id, times) => { id.repeat(times); } };
        export const either: Own | Props = { ["title"]: "a", testID: "b" };
        export const other: Props = { title: "a", testID: text = thing.id };
        takesText(text);`],
    ["an attribute of a package, and a key", `
        import type { Own, Props } from "./own.js";
        const Card = (props: Props): string => props.title;
        const Row = (props: Own): string => props.name;
        export const card = <Card key="a" title="b" testID="c" onPress={(id, times) => { id.repeat(times); }} />;
        export const row = <Row key="a" name="b" />;`],
    ["what is between the tags of an own component", `
        import type { Props } from "./own.js";
        const Frame = (props: { children: string }): string => props.children;
        const List = (props: { children: string[] }): string => props.children.join();
        const Card = (props: Props): JSX.Element => <button>{props.title}</button>;
        export const framed = <Frame>{"a"}</Frame>;
        export const list = <List>{"a"}{"b"}</List>;
        export const card: JSX.Element = <Card title="a" testID="b">{"c"}</Card>, empty = <Card title="a">{null}</Card>;
        const Each = (props: { children: (word: string) => string }): string => props.children("a");
        export const each = <Each>{word => word.trim()}</Each>;`],
    ["a function between the tags of a component of a package, or in what it is given", `
        import { Reader, Table } from "pkg";
        export const read = <Reader>{thing => thing.name}</Reader>;
        export const table = (isShort: boolean) => <Table cells={isShort ? [thing => thing.id] : [(thing => thing.name)]} />;
        export const other = <Table {...{ ...{ show: thing => thing.id } }} cells={[]} />;`],
    ["a function where a package says of what type it is", `
        import { Reader, type Handler, type Options } from "pkg";
        import { once } from "./own.js";
        export const handle: Handler = thing => thing.id;
        export const single: Handler = once(thing => thing.id);
        export class Own { handle: Handler = once(thing => thing.id); }
        export const press = ({ onPress = id => { id.trim(); } }: Options) => onPress;
        export const handlers: Record<string, Handler> = { first: thing => thing.id };
        export const read = <Reader onRead={thing => { thing.id.trim(); }}>{handle}</Reader>;
        export const readBy = (run?: () => void) => <Reader onRead={run ?? (thing => { thing.id.trim(); })}>{handle}</Reader>;
        export const button = <button onClick={event => { event.x.toFixed(); }} />;`],
    ["a function inside of one given to a package", `
        import { on, type Handler } from "pkg";
        import { once } from "./own.js";
        on("a", once(message => message.id));
        on("a", once(({ id, ...rest }) => id + rest.name));
        on("a", message => {
            const { words } = message, box = { words };
            box.words.forEach(word => { word.trim(); });
            (words ?? []).forEach(word => { word.trim(); });
            message.done = value => { value.trim(); };
        });
        export const listen = (run?: Handler): void => on("a", run ?? (message => message.id));`],
    ["a value that a package gives to a function", `
        import { on } from "pkg";
        import { maybe, once, takesText } from "./own.js";
        on("a", async message => {
            let text: string | undefined;
            const { id } = message, first = message.id;
            text = id; takesText(text);
            text = first; takesText(text);
            text = message.words[0]; takesText(text);
            text = message.id.trim(); takesText(text);
            text = message.name!; takesText(text);
            text = await message.id; takesText(text);
            for (const word of message.words ?? []) { text = word; takesText(text); }
        });
        on("a", message => {
            let text: string | undefined;
            text = maybe; if (text) takesText(text);
            text = message.id; takesText(text);
            once(() => { if (text) takesText(text); });
        });`],
    ["a method that takes the place of one of a package", `
        import { Base } from "pkg";
        import { Stopper } from "./own.js";
        export class Mine extends Base { override run(): void {} }
        export class Other extends Stopper { override stop(): void {} }`],
    ["a function assigned to an object of a package", `
        import { Client } from "pkg";
        const client = new Client(), other = new Client(), copy = { own: 1, ...client };
        client.onmessage = (message, ...rest) => { console.log(message.name, rest); };
        client.onmessage = copy.own ? message => { message.id.trim(); } : () => {};
        other.onmessage ??= client.onmessage || (message => { message.id.trim(); });
        other.onmessage ||= message => { message.id.trim(); };
        copy.onmessage = message => { message.id.trim(); };`],
    ["a function that gives another one", `
        import { Client, use } from "pkg";
        use(first => second => first.name + second.name);
        const client = new Client();
        client.onmake = first => second => first.name + second.name;
        client.onmake = first => { return second => first.id + second.id; };`],
    ["a function in a template of a package", "import { css } from \"pkg\";\nexport const style = css`color: ${props => props.name}`;"],
    ["a variable assigned in a try", `
        import fs from "node:fs";
        import { takesText } from "./own.js";
        let names: string[] | undefined, text: string | undefined;
        try { names = fs.readdirSync("a"); text = fs.readFileSync("a", "utf8"); } catch { names = []; text = ""; }
        for (const name of names) takesText(name + text.length);
        let first: string | undefined;
        try { first = fs.readdirSync("a")[0]; takesText(first); } finally { if (first) takesText(first); }`],
    ["a variable assigned inside of an expression", `
        import fs from "node:fs";
        const all = new Map<string, Promise<string | null>>();
        export function real(root: string): Promise<string | null> {
            let known = all.get(root);
            if (!known) all.set(root, known = fs.promises.realpath(root).catch(() => null));
            return known;
        }`],
    ["a variable assigned to what is something for sure", `
        import { config, hash, table, thing, type Thing } from "pkg";
        import { maybe, takesNumber, takesText } from "./own.js";
        let text: string | undefined, all: string[] | undefined, at: number | undefined;
        text = (config?.name ?? "a"); takesText(text);
        text = maybe ?? hash("a"); takesText(text);
        text = maybe ? hash("a") : hash("b"); takesText(text);
        text = thing.words.find(word => word === "a")!; takesText(text);
        text = config?.name!; takesText(text);
        text = table.findFirstOrThrow("a"); takesText(text);
        text = table.findOrCreate("a"); takesText(text);
        text = table.findOrFail("a"); takesText(text);
        all = table.findMany(); takesText(all.join());
        all = table.findAll(); takesText(all.join());
        at = thing.words.findIndex(word => word === "a"); takesNumber(at);
        at = thing.words.length + 1; takesNumber(at);
        const idOf = (one: Thing) => { one.words.forEach(() => { return undefined; }); return one.id; };
        text = idOf(thing); takesText(text);
        const word = [thing.id].join(), name = config?.name ?? "a", box = { get id() { return thing.id; } };
        text = word && hash(word); takesText(text);
        text = name; takesText(text);
        text = box.id; takesText(text);
        let first: string | undefined, second: string | undefined;
        first ??= hash("a"); takesText(first);
        second ||= hash("a"); takesText(second);`],
    ["a variable that the code uses, and asks about another thing with it", `
        import { hash } from "pkg";
        import { maybe, takesText } from "./own.js";
        const names: Record<string, string> | undefined = maybe ? { a: "b" } : undefined;
        let text: string | undefined;
        text = hash("a"); takesText(text);
        takesText(maybe ?? text);
        console.log(names?.[text], maybe === text);`],
    ["a package that is imported when it is needed", `
        import { takesText } from "./own.js";
        export async function run(): Promise<void> {
            let text: string | undefined;
            const { hash, on } = await import("pkg");
            text = hash("a"); takesText(text);
            on("a", message => { message.id.trim(); });
            await import("pkg").then(pkg => { pkg.on("a", message => { message.id.trim(); }); });
        }`],
    ["a variable assigned to what a promise gives", `
        import { config, table } from "pkg";
        import { takesText } from "./own.js";
        let text: string | undefined, promise: Promise<string> | undefined;
        text = await table.load("a").then(row => row.id).catch(() => ""); takesText(text);
        text = await table.load("a").then(row => row.id, () => ""); takesText(text);
        text = await table.load("a").then(row => row.id) || "a"; takesText(text);
        text = await table.load("a").then(row => row.id).catch(error => { throw new Error("a", { cause: error }); }); takesText(text);
        text = await table.load("a").then(row => row.id).catch(error => { console.log(error); process.exit(1); }); takesText(text);
        const id = await table.load("a").then(row => row.id), idOf = () => table.load("a").then(row => { return row.id; });
        text = id; takesText(text);
        text = await idOf(); takesText(text);
        const got = await table.get("a").then(one => one ?? "");
        text = got; takesText(text);
        promise = table.load("a").then(row => row.id); promise.then(takesText);
        export const other = await table.load("a").then(() => config?.name);`],
    ["a variable that was nothing, in each way that TypeScript says it", `
        import { Base, thing } from "pkg";
        import { STYLES } from "./own.js";
        let one: string | null = null, other: string | null | undefined, name: keyof typeof STYLES | undefined;
        let run: (() => void) | undefined, stop: (() => void) | null = null, go: (() => void) | null | undefined;
        one = thing.id; one.trim();
        other = thing.id; other.trim();
        name = thing.name; STYLES[name].trim();
        run = new Base().run; run();
        stop = new Base().stop; stop();
        go = new Base().run; go();
        export class Names {
            one?: string; other: string | null = null; third?: string | null;
            all(): number {
                this.one = thing.id; this.other = thing.id; this.third = thing.id;
                return this.one.length + this.other.length + this.third.length;
            }
        }`],
    ["a variable compared with a value of a package", `
        import { config, hash } from "pkg";
        import { maybe, takesText, type Own } from "./own.js";
        if (maybe === hash("a")) takesText(maybe);
        if (hash("a") == maybe) takesText(maybe);
        if (maybe !== (config?.name ?? hash("a"))) console.log(maybe); else takesText(maybe);
        if (maybe != hash("a")) console.log(maybe); else takesText(maybe);
        type Row = { kind: "one"; own: Own } | { kind: "none" };
        export const nameOf = (row: Row): string => row.kind === "one" ? row.own.name : row.kind;`],
    ["what is caught, and is of a class of a package", `
        import { Failure } from "pkg";
        export function run(go: () => void): number {
            try { go(); return 0; } catch (error) { if (error instanceof Failure) return error.status + show(error); throw error; }
        }
        declare function show(error: Error): number;
        export const statusOf = (error: Error): number => error instanceof Failure ? Number(error.status.toFixed()) : error.message.length;`],
    ["a value of a package where nothing else is left", `
        import { thing } from "pkg";
        import { gone } from "./own.js";
        export function size(): number {
            if (thing.name === "md") return 1;
            if (thing.name === "lg") return 2;
            const left: never = thing.name;
            return left ?? thing.name satisfies never;
        }
        export const place = (): string => thing.area === "local" ? "a" : thing.area === "sync" ? "b" : gone(thing.area);`],
    ["a path that ends the process", `
        import { maybe, takesText } from "./own.js";
        let text: string;
        if (maybe) text = maybe; else process.exit(1);
        takesText(text);
        export function fail(why: string): never { takesText(why); process.exit(1); }
        export function first(list: string[]): string { if (list.length > 0) return list[0]; process.exit(1); }
        export function second(list: string[]) { if (list.length > 1) return list[1]; process.exit(1); }
        export function none(): string { process.exit(1); }
        export function lost(): string { process.abort(); }`],
    ["the values of an object of a package", `
        import { items, thing } from "pkg";
        for (const { id } of Object.values(items)) id.trim();
        for (const word of new Set(thing.words)) word.trim();
        Object.entries(items).map(([name, item]) => name + item.id);
        Array.from(thing.words, word => word.trim());
        Array.from(thing.words, word => word).map(word => word.trim());
        class Box<T> { constructor(readonly list: T[]) {} first(): T { return this.list[0]; } }
        new Box(thing.words).first().trim();`],
    ["what is in a Map made with values of a package, or something else", `
        import { items, thing } from "pkg";
        import { takesNumber, type Own } from "./own.js";
        const sizes = new Map(thing.words.map(word => [word, word.length])), all = new Map(Object.entries(items));
        takesNumber((sizes.get("a") ?? 0) + 1);
        takesNumber((sizes.get("a") ?? 0) - (sizes.get("b") ?? 0));
        export const own: Own = all.get("a") ?? { name: "a" };
        for (const word of new Map([["a", thing.words]]).get("a") ?? []) word.trim();`],
    ["what an own function gives, from one that calls a package", `
        import { table } from "pkg";
        import { retry } from "./own.js";
        export async function read(): Promise<string> { const row = await retry(() => table.load("a")); return row.id; }`],
    ["what an own function gives, from a value of a package in a type of the project, or next to one of the project", `
        import { on, table, thing } from "pkg";
        import { joined, merged, render, valueBy, valueOf } from "./own.js";
        valueOf(table.result()).trim();
        joined(thing.words, thing.words).map(word => word.trim());
        joined(...table.all().map(one => one.words)).map(word => word.trim());
        merged([thing.words, thing.words]).map(word => word.trim());
        merged([...table.all().map(one => one.words)]).map(word => word.trim());
        valueBy(["a"], table.pairs()).trim();
        render({ rows: thing.words, cells: [{ title: "a", text: word => word.trim() }] }).map(word => word.trim());
        on("a", ({ words: rows }) => { render({ ...{ rows }, cells: [] }).map(word => word.trim()); });
        const [first] = valueOf(table.list()), idOf = <T extends { id: string }>(list: T[]): T => list[0], one = idOf(table.all());
        interface Short { id: string; name: string; area: string }
        interface Long extends Short { file: string; words: string[]; runs: unknown[]; at: number }
        const short: Short = one, long: Long = one;
        export const all = { first, short, long, ...valueOf({ value: thing }), ...one, name: one.name.trim() };`],
    ["what an own function gives, with the name of its type parameter in a key, a text and the path of a file", `
        import { table } from "pkg";
        import { itemOf } from "./Item.js";
        import { tagged, valueBy } from "./own.js";
        tagged(table.tagged()).trim();
        itemOf(table.box()).trim();
        const states: ("known" | "unknown")[] = ["known"];
        valueBy(states, table.states()).trim();`],
    ["what an own component is given, of a type that a package says", `
        import { thing } from "pkg";
        const List = <T,>(props: { rows: T[]; text: (row: T) => string }): string => props.rows.map(props.text).join();
        const rows = thing.words;
        export const list = <List rows={thing.words} text={word => word.trim()} />, other = <List {...{ rows }} text={word => word.trim()}></List>;`],
    ["a key made with a value of a package", `
        import { thing } from "pkg";
        import { store, type Key, type Page, type Size } from "./own.js";
        store(\`\${thing.area}:a\`);
        export const size: Size = \`size-\${thing.name}\`, page: Page = \`page-\${thing.file}\`, key: Key | number | undefined = \`\${thing.area}:a\`;`],
    ["an own table read with a value of a package", `
        import { thing } from "pkg";
        import { STYLES } from "./own.js";
        export const style = STYLES[thing.name], word: string = ["a", "b"][thing.id.length];
        export class Styles {
            #own = "a"; md = "a"; lg = "b";
            *[Symbol.iterator](): Generator<string> { yield this.#own; }
            read() { return this[thing.name]; }
        }`],
    ["a type by a key of a package, and what a package gives to a function, given again", `
        import { onPair, type Name } from "pkg";
        import { both, STYLES } from "./own.js";
        onPair((...pair) => both(...pair));
        export const styleOf = (name: Name): (typeof STYLES)[Name] => STYLES[name];`],
    ["a value by default for what a package gives", `
        import { forwardRef, pick } from "pkg";
        import { STYLES, styleOf } from "./own.js";
        export const Button = forwardRef(({ size = "md", ...rest }, ref) => [STYLES[size], size.trim(), rest.id, ref.id]);
        export const Other = forwardRef(({ size = "md" }, ref) => [styleOf(size), ref.id]);
        pick((size = "md") => STYLES[size]);`],
    ["a style sheet and an image that are there", `
        import "./index.css";
        import logo from "./logo.svg";
        import text from "./index.css?raw";
        export const source: string = logo + text;`],
    ["a declaration added to a package", `
        import type { Options } from "pkg";
        declare module "pkg" { interface Options { mine?: string } }
        export const mine = (options: Options) => options.mine;`],
];

const WRONG: Wrong[] = [
    ["a misspelled name, of Node or of the file", ["TS2304", "TS2552"], `const message = "a"; setImediate(() => { console.log(mesage); });`],
    ["a name of a test runner that the project does not have", ["TS2304"], `vi.fn();`],
    ["a name of a test runner that was a parameter", ["TS2304", "TS2304"], `
        export const trim = (wanted: string): string => expect.trim();
        export function size(wanted: string): number { return ((): number => expect.trim().length)(); }`, `
        export const trim = (expect: string): string => expect.trim();
        export function size(expect: string): number { return ((): number => expect.trim().length)(); }`],
    ["one that was a variable, or a part of one", ["TS2304", "TS2304"], `
        const box = { expect: "a" };
        export const first = (): string => { const wanted = "a"; return expect.trim() + wanted; };
        export const second = (): string => { const { expect: wanted } = box; return expect.trim() + wanted; };`, `
        const box = { expect: "a" };
        export const first = (): string => { const expect = "a"; return expect.trim(); };
        export const second = (): string => { const { expect } = box; return expect.trim(); };`],
    ["a type that is not in a namespace or a module, of the project or of Node, and one that has no values", ["TS2694", "TS2694", "TS2694", "TS2708"], `
        declare namespace Mine { type A = 1 }
        export type Others = [Mine.C, NodeJS.Timeuot, import("./own.js").Lost];
        Mine.run();`],
    ["the this of an own function, and the one of a class that another hides", ["TS2683", "TS2683", "TS2683"], `
        import { thing } from "pkg";
        export function total(): number { return this.total; }
        export class Names {
            prefix = "a";
            some = thing.words.map(function (word) { return this.prefix + word; });
            all(): string[] { return thing.words.map(function (word) { return this.prefix + word; }); }
        }`],
    ["a call with types to an any that somebody wrote", ["TS2347"], `declare const run: any; run<string>("a");`],
    ["a name that nobody declares, in a function given to a package", ["TS2304"], `
        import { on } from "pkg";
        on("a", message => { notThere(message); });`],
    ["a misspelled member of a class that takes others from a package, and a private one", ["TS2339", "TS2551"], `
        import { Base } from "pkg";
        export class Mine extends Base { private counter = 0; count(): number { return this.countr + this.counter; } }
        export class Other extends Base { go(): void { this.#gone(); } }`],
    ["a member of import.meta that nobody reads", ["TS2339"], `export const mode = import.meta.evn;`],
    ["a member that the edit takes out of such a class", ["TS2339"], `
        import { Base } from "pkg";
        export class Sum extends Base { get(): number { return this.total; } }`, `
        import { Base } from "pkg";
        export class Sum extends Base { private total = 0; get(): number { return this.total; } }`],
    ["one that the edit takes out of such an interface, also by its key", ["TS2339", "TS2339"], `
        import type { Options } from "pkg";
        interface Card extends Options { title: string }
        export const other = (card: Card): Card["other"] => card.other;`, `
        import type { Options } from "pkg";
        interface Card extends Options { title: string; other?: string }
        export const other = (card: Card): Card["other"] => card.other;`],
    ["a member that a class only says that it has, as a package asks", ["TS2339"], `
        import type { Options } from "pkg";
        export class Card implements Options { id(): unknown { return this.testID; } }`],
    ["one that the edit takes to another class", ["TS2339"], `
        import { Base } from "pkg";
        export class Sum extends Base { get(): number { return this.total; } }
        export class Other extends Base { total = 0; }`, `
        import { Base } from "pkg";
        export class Sum extends Base { total = 0; }
        export class Other extends Base { get(): number { return 1; } }`],
    ["one of the own class that it extended", ["TS2339"], `
        import { Base } from "pkg";
        export class Mine extends Base { run(): void { this.halt(); } }`, `
        import { Stopper } from "./own.js";
        export class Mine extends Stopper { run(): void { this.halt(); } }`],
    ["a field of each one, read on the class", ["TS2339"], `
        import { Base } from "pkg";
        export class Users extends Base { total = 0; static count(): number { return Users.total; } }`],
    ["the argument of a constructor that the edit takes out", ["TS2554"], `
        import { Failure } from "pkg";
        class Mine extends Failure { n = 1; }
        export const failure = new Mine(1);`, `
        import { Failure } from "pkg";
        class Mine extends Failure { constructor(readonly n: number) { super("a"); } }
        export const failure = new Mine(1);`],
    ["what a type takes from an own one, next to one of a package", ["TS2339"], `
        import type { Options } from "pkg";
        import type { Own } from "./own.js";
        type All<T, U> = { [Key in keyof T]: U };
        export const id = (one: All<Own, Options>) => one.testID;`],
    ["what an own module does not give", ["TS2305", "TS2339"], `
        import { notThere } from "./own-again.js";
        import * as own from "./own.js";
        export const some = [notThere, own.neitherIsThis];`],
    ["an own constructor, and a class that has none", ["TS2554", "TS2554", "TS2554"], `
        import { Failure } from "pkg";
        class Mine extends Failure { constructor(readonly n: number) { super("a"); } }
        class Plain {}
        export const made = [new Mine(), new Mine(1, 2), new Plain(new Mine(1))];`],
    ["a name of Bun, that the project does not have", ["TS2867"], `Bun.sleep(100);`],
    ["a method of a timer, on another number", ["TS2339"], `const timer = setTimeout(() => {}, 100); timer.unref(); [timer].length.unref();`],
    ["a member that a timer has not", ["TS2339"], `const timer = setTimeout(() => {}, 100); timer.cancel();`],
    ["a wrong argument for a timer", ["TS2345"], `const timer = setTimeout(() => {}, "100"); timer.unref();`],
    ["a wrong argument for what a timer runs, and one that is missing", ["TS2339", "TS2339", "TS2339"], `
        const say = (text: string): void => console.log(text);
        setTimeout(say, 100, "a").unref(); setTimeout(say, 100, 2).unref(); setTimeout(say, 100).unref(); setInterval(say, 100, 2).unref();`],
    ["no timer to clear", ["TS2345"], `const timer: ReturnType<typeof setTimeout> | null = null; clearTimeout(timer);`],
    ["something else, where a package gives nothing", ["TS2345", "TS2345", "TS2571"], `
        import { config, items, table } from "pkg";
        import { maybe, takesText } from "./own.js";
        declare function firstIn<T>(table: { [name: string]: T }): T;
        for (const word of new Set(maybe ? table.findMany() : [1])) takesText(word);
        takesText(new Map(config?.words.map(word => [word, word]) ?? [["a", 1]]).get("a") ?? "");
        takesText(firstIn(maybe ? items : { a: 1 }).id);`],
    ["a wrong own type next to a value of a package", ["TS2345"], `
        import { hash } from "pkg";
        import { takesNumber } from "./own.js";
        let text: string | undefined;
        text = hash("a");
        takesNumber(text);`],
    ["a wrong own value where one of a package is assigned", ["TS2345"], `
        import fs from "node:fs";
        const all = new Map<string, Promise<string>>();
        export function real(root: string): Promise<string> { let known: Promise<string>; all.set(5, known = fs.promises.realpath(root)); return known; }`],
    ["a path that assigns nothing", ["TS2345"], `
        import { hash } from "pkg";
        import { takesText } from "./own.js";
        let text: string | undefined;
        if (Math.random() > 0.5) text = hash("a");
        takesText(text);`],
    ["a value of a package that can be nothing", ["TS2345"], `
        import { config } from "pkg";
        import { takesText } from "./own.js";
        let name: string | undefined;
        name = config?.name;
        takesText(name);`],
    ["one that the code says can be nothing", Array.from({ length: 16 }, () => "TS2345"), `
        import { config, table, thing, type Id } from "pkg";
        import { takesText, type Maybe } from "./own.js";
        interface Card { id?: Id; other: Id | null; name: Id }
        class Box { get id() { return config?.id; } get other(): Id | undefined { return thing.id; } }
        declare function idOf(card: Card): Id | undefined;
        function nameOf(card?: Card) { return card?.name; }
        const box = { name: config?.name }, first = config?.name;
        export async function show(card: Card, name: Maybe<Id>, names: (Id | undefined)[], id?: Id): Promise<void> {
            let text: string | null | undefined;
            ${["id", "card.id", "card.other", "idOf(card)", "nameOf(card)", "name", "names[0]", "box.name", "first", "thing.id as Id | undefined",
                "(thing.id as Id | undefined)", "new Box().id", "new Box().other",
                "await table.load(\"a\").then(row => row.id).catch(() => null)", "await table.load(\"a\").then(() => config?.name)",
            ].map(value => `text = ${value}; takesText(text);`).join("\n            ")}
        }
        export const read = ({ name: given }: Partial<Card>): void => { let text: string | undefined; text = given; takesText(text); };`],
    ["what a promise or a function gives, or it ends without that", Array.from({ length: 9 }, () => "TS2345"), `
        import { config, table, thing, type Thing } from "pkg";
        import { takesText } from "./own.js";
        const found = table.load("a").then(row => row.id).catch(() => null), idOf = (one: Thing) => { if (one.id) return one.id; };
        let text: string | null | undefined;
        ${["await table.load(\"a\").then(row => row.id)", "await table.load(\"a\").then(row => { return row.id; })", "await found", "idOf(thing)",
            "await table.load(\"a\").then(row => row.id).catch(() => {})", "await table.load(\"a\").then(row => row.id).catch(error => { console.log(error); })",
            "await table.load(\"a\").then(row => row.id).catch(error => { if (error) return; return \"\"; })", "await table.get(\"a\").catch(() => \"\")",
            "await table.load(\"a\").then(() => config?.name).catch(() => \"\")",
        ].map(value => `text = ${value}; takesText(text);`).join("\n        ")}`],
    ["one that is made from itself", ["TS2345", "TS2345", "TS2448", "TS2448", "TS2456", "TS2456", "TS7022", "TS7022", "TS7022", "TS7023"], `
        import { hash } from "pkg";
        import { maybe, takesText } from "./own.js";
        const left = maybe ? right : hash("a"), right = maybe ? left : hash("b");
        type Same = Other; type Other = Same;
        const again = (n: number) => n > 0 ? again(n - 1) : hash("a");
        let text: string | undefined;
        text = again(1); takesText(text);
        text = left; takesText(text);
        export const show = (id: Same): void => { let other: string | undefined; other = id; takesText(other); };
        for (const word of word) { text = undefined; text = word; takesText(text); }`],
    ["one that takes the place of nothing, and can be nothing too", ["TS2345", "TS2345", "TS2345", "TS2345"], `
        import { config, hash } from "pkg";
        import { maybe, takesText } from "./own.js";
        let text: string | null | undefined;
        text = config?.name ?? null; takesText(text);
        text = config?.name || maybe; takesText(text);
        text = maybe && hash(maybe); takesText(text);
        text = maybe ? hash("a") : undefined; takesText(text);`],
    ["one that the code asks about in its place, or out of a function", ["TS2345", "TS2345", "TS2345"], `
        import { table } from "pkg";
        import { maybe, takesText } from "./own.js";
        let text: string | undefined, other: string | undefined;
        while ((text = table.read())) takesText(text);
        takesText(text);
        other = table.read(); takesText(other); if (!other) throw new Error("a");
        switch (maybe) { case "a": other = table.read(); takesText(other); if (!other) break; }`],
    ["one that the code asks about once it has used it", [...Array.from({ length: 11 }, () => "TS2345"), "TS2722"], `
        import { table } from "pkg";
        import { takesText } from "./own.js";
        ${["if (text) return;", "if (!text) return;", "if (text === null) return;", "if (undefined != text) return;", "while (text) return;", "do { return; } while ((text));",
            "takesText(text ? text : \"a\");", "takesText(text ?? \"a\");", "takesText(text || \"a\");", "text && takesText(text);", "text?.trim();"].map((asks, i) => `
        export function read${i}(): void { let text: string | null | undefined; text = table.read(); takesText(text); ${asks} }`).join("")}
        export function go(): void { let run: (() => void) | undefined; run = table.run(); run(); run?.(); }`],
    ["what a search gives", ["TS18048", ...Array.from({ length: 11 }, () => "TS2345")], `
        import { items, table, thing } from "pkg";
        import { takesText, type Own } from "./own.js";
        let found: Own | undefined, word: string | null | undefined;
        ${["at(0)", "first()", "last()", "pop()", "shift()", "exec(\"a\")", "match(\"a\")", "getItem(\"a\")"].map(call => `word = table.${call}; takesText(word);`).join("\n        ")}
        found = Object.values(items).find((item: Own) => item.name === "a");
        console.log(found.name);
        word = thing.words.find(one => one === "a"); takesText(word);
        const last = thing.words.at(-1);
        word = last; takesText(word);
        export async function read(): Promise<void> { word = await table.get("a"); takesText(word); }`],
    ["what a search in the values of a package gives, when it is null", ["TS18046", "TS2339", "TS2345", "TS2345", "TS2488", "TS2571"], `
        import { table, thing } from "pkg";
        import { firstOrNull, takesText } from "./own.js";
        export const first = firstOrNull(thing.words).trim(), second = firstOrNull(thing.words);
        export const { id } = firstOrNull(table.all());
        export const [letter] = firstOrNull(thing.words);
        declare class Box<T> { constructor(list: T[]); first(): T | null }
        takesText(firstOrNull(thing.words)); takesText(new Box(thing.words).first()); second.trim();`],
    ["what a search in the values of a package gives", ["TS18046", "TS18046", "TS2339", "TS2345", "TS2345", "TS2488", "TS2571", "TS2571", "TS2571", "TS2571"], `
        import { items, thing } from "pkg";
        import { firstOf, takesText } from "./own.js";
        export const first = new Map(Object.entries(items)).get("a").id;
        export const second = Object.values(items).find(item => item.name === "md").id;
        export const third = Object.values(items).at(0).id;
        export const fourth = firstOf(thing.words).trim();
        export const { id } = new Map(Object.entries(items)).get("b");
        export const [word] = new Map(Object.entries(items)).get("c");
        takesText(firstOf(thing.words)); takesText(new Map(thing.words.map(one => [one, one])).get("a"));
        const fifth = firstOf(thing.words), run = firstOf(thing.runs);
        fifth.trim(); run();`],
    ["what an own type parameter is for the project, next to a value of a package", ["TS2339", "TS2571"], `
        import { table, thing } from "pkg";
        import { joined, ownFirst, type Own } from "./own.js";
        export const lost = (all: Own[]) => ownFirst(all, table.all()).lost;
        export const first = (all: unknown[]) => joined(thing.words, all)[0].length;`],
    ["an answer that nobody gave a type to, or that the code says nothing of", ["TS18046", "TS2571"], `
        import { on, thing } from "pkg";
        import { firstOf } from "./own.js";
        const answer = await new Promise(resolve => on("a", resolve));
        console.log(answer.id, firstOf<unknown>(thing.words).length);`],
    ["an own object made for each value of a package, with another name in it", ["TS2322"], `
        import { thing } from "pkg";
        import type { Own } from "./own.js";
        export const all: Own[] = Array.from(thing.words, word => ({ nam: word }));`],
    ["a variable of the environment", ["TS18046", "TS2345", "TS2345", "TS2345"], `
        import { takesText } from "./own.js";
        const { KEY } = process.env, env = process.env;
        let key: string | undefined;
        key = process.env.KEY; takesText(key);
        key = env.KEY; takesText(key);
        key = KEY; takesText(key);
        export const all = Object.entries(process.env).map(([name, value]) => name + value.trim());`],
    ["a function given to an any that somebody wrote, or to a copy of one", ["TS7006", "TS7006"], `
        declare const run: any;
        const copy = { ...run };
        run(value => value);
        copy.done = value => value;`],
    ["a function given to what an own module gives", ["TS2345", "TS7006", "TS7006"], `export const all = import("./own.js").then((own, other) => [own, other]);`],
    ["a function in a list that is spread, where TypeScript expects nothing of it", ["TS7006"], `
        import { Table } from "pkg";
        export const table = <Table cells={[...[thing => thing.id]]} />;`],
    ["a function that is not given to anything", ["TS7006", "TS7006", "TS7006", "TS7006", "TS7006"], `
        import { on } from "pkg";
        export const make = () => other => other;
        export const own = { log: message => message };
        const log = message => { console.log(message); };
        on("a", log);
        on("a", () => {
            const show = message => { console.log(message); };
            function print(message) { show(message); }
            print("a");
        });`],
    ["a function in one that says any", ["TS7006"], `import { Client } from "pkg"; new Client().onmessage = (message): any => (other => other);`],
    ["an any that somebody wrote, next to a package", ["TS2345", "TS2345"], `
        import { on, thing } from "pkg";
        import { takesText } from "./own.js";
        const written: any = thing;
        on("a", (message: any) => {
            let text: string | undefined;
            text = message; takesText(text);
            text = written; takesText(text);
        });`],
    ["a member that an own type does not have, as elsewhere in the project", ["TS2339"], `
        import type { Own } from "./own.js";
        export const other = (own: Own) => own.lost;`],
    ["a property of a package, on what can be of an own type", ["TS2339"], `
        import type { Own, Props } from "./own.js";
        export const id = (one: Own | Props) => one.testID;`],
    ["a property that is not in the ones taken", ["TS2339"], `
        import type { Props } from "./own.js";
        export const other = (props: Pick<Props, "title">) => props.other;`],
    ["the property that is left out", ["TS2339", "TS2339", "TS2339", "TS2339"], `
        import type { Props } from "./own.js";
        export const title = (props: Omit<Props, "title">) => props.title;
        export const id = (props: Omit<Props, "testID">) => props.testID;
        export const both = (props: Omit<Props, "title" | "testID">) => props.testID;
        export const inner = (props: Omit<Omit<Props, "testID">, "other">) => props.testID;`],
    ["an attribute like an own one", ["TS2322"], `
        import type { Props } from "./own.js";
        const Card = (props: Props): string => props.title;
        export const card = <Card title="a" tittle="b" />;`],
    ["an own attribute of another type", ["TS2322"], `
        import type { Props } from "./own.js";
        const Card = (props: Props): string => props.title;
        export const card = <Card title={5} testID="a" />;`],
    ["a key in an object of an own type", ["TS2353"], `
        import type { Own } from "./own.js";
        export const one: Own = { name: "a", key: "b" };`],
    ["an own property that is missing, next to one of a package", ["TS2353"], `
        import type { Props } from "./own.js";
        export const card: Props = { testID: "a" };`],
    ["nothing between the tags of a component that asks for it", ["TS2741"], `
        const Frame = (props: { children: string }): string => props.children;
        export const framed = <Frame></Frame>;`],
    ["what is between the tags, of another type", ["TS2745"], `
        const Frame = (props: { children: string }): string => props.children;
        export const framed = <Frame>{5}</Frame>;`],
    ["a key that begins or ends otherwise, or is not made with a value of a package", ["TS2322", "TS2322", "TS2322", "TS2322", "TS2322", "TS2345"], `
        import { thing } from "pkg";
        import { maybe, store, type Page, type Path, type Size } from "./own.js";
        store(\`remote:\${thing.id}\`);
        export const size: Size = \`big-\${thing.name}\`;
        export const other: Size = \`size-\${thing.name}-big\`;
        export const mine: Size = \`size-\${maybe}\`;
        export const path: Path = \`/things\${thing.id}\`;
        export const page: Page = \`page-\${thing.id}.htm\`;`],
    ["an object with only what the edit takes out of a type", ["TS2559", "TS2559"], `
        import type { Options } from "pkg";
        interface Shape extends Options { flat?: boolean }
        const given = { round: true }, Button = (props: Shape): string => String(props.flat);
        export const button = <Button {...given} />, text = Button(given);`, `
        import type { Options } from "pkg";
        interface Shape extends Options { round?: boolean }
        const given = { round: true }, Button = (props: Shape): string => String(props.round);
        export const button = <Button {...given} />, text = Button(given);`],
    ["what an own table does not have, read with a value of a package", ["TS7053", "TS7053", "TS7053", "TS7053", "TS7053", "TS7053"], `
        import { thing } from "pkg";
        import { COLORS, STYLES, takesNumber } from "./own.js";
        console.log(COLORS[thing.name].text);
        export const text = COLORS[thing.name].txet;
        const color = COLORS[thing.name];
        console.log(color.txet);
        takesNumber(STYLES[thing.name]);
        export class Names { one = STYLES[thing.name]; two = COLORS[thing.name].txet; }`],
    ["an own function that does not know what it gives", ["TS18046"], `
        import { thing } from "pkg";
        import { load } from "./own.js";
        const loaded = load(thing.name);
        console.log(loaded.id);`],
    ["a wrong own type that such a function gives", ["TS2345"], `
        import { thing } from "pkg";
        import { put, takesNumber } from "./own.js";
        takesNumber(put(thing.words, "a", 0));`],
    ["what is not of the class of a package that it asks for, and what an own one does not have", ["TS2322", "TS2339", "TS2339"], `
        import { Failure } from "pkg";
        import type { Own } from "./own.js";
        export const nameOf = (value: Own | string): string => value instanceof Failure ? "a" : value;
        export const statusOf = (error: Error): string | number => error instanceof Failure ? error.message : error.status;
        export const sizeOf = (value: Own | Error): number => value instanceof Error ? value.size : 0;`],
    ["an own value where nothing else is left", ["TS2345"], `
        import { gone } from "./own.js";
        export const size = (name: "md" | "lg"): number => name === "md" ? 1 : gone(name);`],
    ["a value of a package in a list that nobody gave a type to", ["TS2345"], `
        import { thing } from "pkg";
        export const ids = [1, 2].reduce((all, n) => { all.push(thing.id + n); return all; }, []);`],
    ["what else is wrong in a call that takes a value of a package", ["TS2345"], `
        import { thing } from "pkg";
        declare function none(left: never, n: number): void;
        none(thing.name, "a");`],
    ["a list, spread", ["TS2556", "TS2556", "TS2556", "TS2556", "TS2556"], `
        import { on, thing } from "pkg";
        import { both, takesText } from "./own.js";
        const pair = ["a", 1];
        both(...pair);
        takesText(...thing.words);
        on("a", ({ words }) => both(...words));
        on("a", message => both(...message));
        export const give = (...rest: any[]): void => both(...rest);`],
    ["a type by a key that no type can have", ["TS2538"], `import type { Own } from "./own.js"; export type Value = Own[boolean];`],
    ["a path that does not end the process", ["TS2355", "TS2355"], `
        import { table } from "pkg";
        export function change(): string { process.chdir("a"); }
        export function leave(): string { table.exit(); }`],
    ["nor one with the name of the process", ["TS2355"], `
        const process = { exit(code: number): number { return code; } };
        export function leave(): string { process.exit(1); }`],
    ["a key and a text that are not the ones of a type, next to a value of a package", ["TS2322", "TS2322"], `
        import { table } from "pkg";
        import { tagged } from "./own.js";
        tagged({ T: 1, kind: "S", value: table.read() });`],
    ["an own table read with any text", ["TS7053"], `
        import { STYLES } from "./own.js";
        export const style = ({ size = "md" }) => STYLES[size];`],
    ["an override of nothing", ["TS4113"], `
        class Own { stop(): void {} }
        export class Mine extends Own { override halt(): void {} }`],
    ["an override of a method that the edit takes out", ["TS4113"], `
        import { Base } from "pkg";
        class Own extends Base { go(): void {} }
        export class Mine extends Own { override pause(): void {} }`, `
        import { Base } from "pkg";
        class Own extends Base { go(): void {} pause(): void {} }
        export class Mine extends Own { override pause(): void {} }`],
];

const roots: string[] = [];
afterAll(() => {
    for (const dir of roots.splice(0)) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
});
function project(files: Files): string {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nreki-missing-types-")));
    roots.push(dir);
    for (const [name, content] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
        fs.writeFileSync(path.join(dir, name), content);
    }
    return dir;
}

/** A file of its own for each change, all in the same project. */
const fileOf = (kind: string, at: number, is: string): string => `src/${kind}${at}.${/<\/|\/>/.test(is) ? "tsx" : "ts"}`;
const asModule = (text: string): string => /^\s*(?:import|export) /m.test(text) ? text : `${text}\nexport {};\n`;
const accepted = RIGHT.map(([what, is, was], at) => ({ what, file: fileOf("right", at, is), is: asModule(is), was }));
const refused = WRONG.map(([what, errors, is, was], at) => ({ what, errors, file: fileOf("wrong", at, is), is: asModule(is), was }));
const START: Files = {
    ...PROJECT,
    ...Object.fromEntries([...accepted, ...refused].flatMap(({ file, was }) => was === undefined ? [] : [[file, asModule(was)]])),
};

/** What NREKI says of an edit, which is undone. `null`: the file that it takes out. */
type Check = (edits: Record<string, string | null>) => Promise<{ safe: boolean; healed: boolean; errors: string[] }>;
async function open(files: Files, mode: Mode = "project"): Promise<Check> {
    const dir = project(files), kernel = new NrekiKernel();
    await ensureHologramReady(kernel, mode, dir);
    kernel.boot(dir, mode);
    return async edits => {
        const result = await kernel.interceptAtomicBatch(
            Object.entries(edits).map(([file, proposedContent]) => ({ targetFile: path.join(dir, file), proposedContent })));
        if (result.safe) await kernel.rollbackAll();
        return { safe: result.safe, healed: /AUTO-HEAL/.test(result.errorText ?? ""), errors: (result.structured ?? []).map(e => `${e.file} ${e.code}`).sort() };
    };
}
const ACCEPTED = { safe: true, healed: false, errors: [] };
const refusedFor = (...errors: string[]) => ({ safe: false, healed: false, errors });

it("keeps a diagnostic without a complete span even when its suggestion points at a missing package", () => {
    const root = project({ "package.json": PROJECT["package.json"], "index.ts": "process.exit();" });
    const options = { noLib: true, types: [] }, host = ts.createCompilerHost(options);
    const pathToSource = path.join(root, "index.ts");
    const program = ts.createProgram([pathToSource], options, host);
    const file = program.getSourceFile(pathToSource);
    if (file === undefined) throw new Error("Missing source");
    const filter = new MissingTypes(program, host, root, new TsErrorBaseline(root));
    const diag = {
        category: ts.DiagnosticCategory.Error, code: 2552, file, start: 0, length: 7,
        messageText: "Cannot find name 'process'. Did you mean 'processor'?",
        canonicalHead: { code: 2580, messageText: "Cannot find name 'process'." },
    };
    const incomplete = [{ ...diag, start: undefined }, { ...diag, length: undefined }];
    expect(filter.without([diag, ...incomplete])).toEqual(incomplete);
});

describe("a project whose packages are not installed", () => {
    let check: Check;
    beforeAll(async () => { check = await open(START); });

    it.each(accepted)("does not refuse $what", async ({ file, is }) => {
        expect(await check({ [file]: is })).toEqual(ACCEPTED);
    });
    it.each(refused)("still refuses $what", async ({ file, is, errors }) => {
        expect(await check({ [file]: is })).toEqual(refusedFor(...errors.map(code => `${file} ${code}`)));
    });
    it("does not refuse a method of a timer in a file that is not a module", async () => {
        const file = "src/script.ts", is = (method: string) => `const every = setInterval(() => {}, 100);\nevery.${method}();\n`;
        for (const method of ["close", "hasRef", "ref", "refresh", "unref"]) expect(await check({ [file]: is(method) })).toEqual(ACCEPTED);
        expect(await check({ [file]: `${is("unref")}every.toFixed().unref();\n` })).toEqual(refusedFor(`${file} TS2339`));
    });
    it("still refuses a name that a module gave itself, once the edit takes it out", async () => {
        const file = "src/new.ts", is = "import { here } from \"./all.js\";\nexport const n: number = here;\n";
        expect(await check({ [file]: is })).toEqual(ACCEPTED);
        expect(await check({ [file]: is, "src/all.ts": "export * from \"pkg\";\n" })).toEqual(refusedFor(`${file} TS2305`));
    });
    it("still refuses a member that a class took from an own one, once the edit takes the two apart", async () => {
        const file = "src/mine.ts", from = "src/old.ts";
        const own = await open({
            ...PROJECT, [from]: "import { Base } from \"pkg\";\nexport class Old extends Base { halt(): void {} }\n",
            [file]: "import { Old } from \"./old.js\";\nexport class Mine extends Old { go(): void { this.halt(); } }\n",
        });
        const is = (called: string) => ({ [from]: null, [file]: `import { Base } from "pkg";\nexport class Mine extends Base { go(): void { this.${called}(); } }\n` });
        expect(await own(is("run"))).toEqual(ACCEPTED);
        expect(await own(is("halt"))).toEqual(refusedFor(`${file} TS2339`));
    });
    it("does not take a name for one of the project when its file only gives the one of a package again", async () => {
        const from = "src/fixtures.ts", again = await open({ ...PROJECT, [from]: "import * as pkg from \"pkg\";\nexport { expect } from \"pkg\";\nexport const beforeEach = pkg.beforeEach;\n" });
        expect(await again({ "src/new.ts": "beforeEach(() => { expect(1).toBe(1); });\nexport {};\n" })).toEqual(ACCEPTED);
        const own = await open({ ...PROJECT, [from]: "export const expect = (text: string): string => text;\nexport { takesText as beforeEach } from \"./own.js\";\n" });
        for (const name of ["beforeEach", "expect"]) expect(await own({ "src/new.ts": `${name}("a");\nexport {};\n` })).toEqual({ ...ACCEPTED, healed: true });
    });
    it("does not refuse the globals of jQuery and of Bun, with their types in the tsconfig or not", async () => {
        for (const types of [undefined, ["jquery", "bun"]]) {
            const packages = JSON.stringify({ type: "module", devDependencies: { "@types/jquery": "1", "@types/bun": "1" } });
            const bun = await open({ ...PROJECT, "package.json": packages, "tsconfig.json": tsconfig({ types }), "src/uses.ts": "" });
            expect(await bun({ "src/new.ts": "$(\"#a\").hide();\nBun.sleep(100);\nexport {};\n" })).toEqual(ACCEPTED);
        }
    });
    // TypeScript checks it only when it is edited, and the second look at the other file does not.
    it("still refuses a wrong declaration file, next to a file that is right with its packages", async () => {
        const types = "src/types.d.ts", file = "src/new.ts", right = "import { hash } from \"pkg\";\nimport { takesText } from \"./own.js\";\nlet text: string | undefined;\ntext = hash(\"a\");\ntakesText(text);\n";
        const wrong = "import type { Own } from \"./own.js\";\nexport type Name = Own[\"nam\"];\nexport type Lost = Own[\"lost\"];\n";
        expect(await check({ [file]: right })).toEqual(ACCEPTED);
        expect(await check({ [file]: right, [types]: wrong })).toEqual(refusedFor(`${types} TS2339`, `${types} TS2339`));
    });
    // With `declare module "*.svg"` in a package TypeScript takes any path. It is not there, all the same.
    it("still refuses an image, a style sheet and a file of code that are not there", async () => {
        const file = "src/new.ts", is = "import \"./other.css\";\nimport logo from \"./logos.svg?raw\";\nexport const source: string = logo;\n";
        expect(await check({ [file]: is })).toEqual(refusedFor(`${file} TS2307`, `${file} TS2307`));
        expect(await check({ [file]: "import { first } from \"./uses.ts\";\nexport const again = first;\n", "src/uses.ts": null })).toEqual(refusedFor(`${file} TS2307`));
    });
});

describe("the same project with them", () => {
    let check: Check;
    beforeAll(async () => { check = await open({ ...START, ...PACKAGES, "src/lost.ts": "export const lost = notThere;\n" }); });
    const all = (changes: typeof accepted): Files => Object.fromEntries(changes.map(({ file, is }) => [file, is]));

    it("accepts every one of the right changes", async () => {
        expect(await check(all(accepted))).toEqual(ACCEPTED);
    });
    it("refuses every one of the wrong ones", async () => {
        const { safe, errors } = await check(all(refused));
        expect(safe).toBe(false);
        expect(refused.filter(({ file }) => !errors.some(error => error.startsWith(`${file} `))).map(({ what }) => what)).toEqual([]);
    });
    // Without the packages this one could be of any of them.
    it("refuses a name that nobody declares, also when the project already had it", async () => {
        const file = "src/new.ts";
        expect(await check({ [file]: "export const other = notThere;\n" })).toEqual(refusedFor(`${file} TS2304`));
    });
});

it.each(["file", "hologram"] as const)("the same, when only some files are checked (%s mode)", async mode => {
    const check = await open(START, mode);
    const said = async (what: string): Promise<boolean | undefined> => {
        const change = [...accepted, ...refused].find(one => one.what === what);
        return change && (await check({ [change.file]: change.is })).safe;
    };
    expect(await said("a name that Node's types declare")).toBe(true);
    expect(await said("a member that a class takes from a package")).toBe(true);
    expect(await said("a variable assigned in a try")).toBe(true);
    expect(await said("a member that the edit takes out of such a class")).toBe(false);
    expect(await said("an override of a method that the edit takes out")).toBe(false);
    expect(await said("a path that assigns nothing")).toBe(false);
});

it("the same, when TypeScript knows what is between the tags (react-jsx)", async () => {
    const check = await open({ ...PROJECT, "tsconfig.json": tsconfig({ jsx: "react-jsx" }) }), file = "src/new.tsx";
    const card = (attributes: string) => "import type { Options } from \"pkg\";\ninterface Props extends Options { title: string; children: string }\n"
        + `const Card = (props: Props): string => props.title;\nexport const card = <Card key="a" testID="b" ${attributes}>{"c"}</Card>;\n`;
    expect(await check({ [file]: card("title=\"d\"") })).toEqual(ACCEPTED);
    expect(await check({ [file]: card("title={5}") })).toEqual(refusedFor(`${file} TS2322`));
    expect(await check({ [file]: card("") })).toEqual(refusedFor(`${file} TS2322`));
    const row = "interface Own { name: string }\nconst Row = (props: Own): string => props.name;\nexport const row = <Row name=\"a\">{\"b\"}</Row>;\n";
    expect(await check({ [file]: row })).toEqual(refusedFor(`${file} TS2322`));
    const button = (inherits: string) => `import type { Options } from "pkg";\ninterface Own${inherits} { size?: number }\nconst Button = (props: Own): string => String(props.size);\n`
        + "export const button = <Button>{\"a\"}</Button>, other = <Button size={1}>{\"b\"}</Button>;\nexport type Id = Options[\"testID\"];\n";
    expect(await check({ [file]: button(" extends Options") })).toEqual(ACCEPTED);
    expect(await check({ [file]: button("") })).toEqual(refusedFor(`${file} TS2322`, `${file} TS2559`));
});

it("the same, in a file of JavaScript, and in a project with its own types for JSX", async () => {
    const own = "declare namespace JSX { interface IntrinsicElements { b: { children?: unknown } } interface ElementChildrenAttribute { children: {} } }\n";
    const check = await open({ ...PROJECT, "tsconfig.json": tsconfig({ allowJs: true, checkJs: true }), "src/jsx.d.ts": own }), file = "src/new.js", other = "src/new.tsx";
    expect(await check({ [file]: "import { thing } from \"pkg\";\nimport { STYLES } from \"./own.js\";\nexport const style = STYLES[thing.name].trim();\n" })).toEqual(ACCEPTED);
    expect(await check({ [file]: "/** @type {NotThere} */\nexport const own = null;\n" })).toEqual(refusedFor(`${file} TS2304`));
    const typed = (key: string) => `/** @typedef {{ a: string }} T */\nexport class A {\n    /** @type {T["${key}"]} */\n    x = "";\n}\n`;
    expect(await check({ [file]: typed("a") })).toEqual(ACCEPTED);
    expect(await check({ [file]: typed("lost") })).toEqual(refusedFor(`${file} TS2339`));
    const read = (component: string) => `import { Reader } from "pkg";\nconst Own = (props: { children: unknown }): string => String(props.children);\nexport const read = <${component}>{word => <b>{word}</b>}</${component}>, own = Own, reader = Reader;\n`;
    expect(await check({ [other]: read("Reader") })).toEqual(ACCEPTED);
    expect(await check({ [other]: read("Own") })).toEqual(refusedFor(`${other} TS7006`));
    // Its types do not say that anything can have a `key`.
    expect(await check({ [other]: "const Own = (props: { name: string }): string => props.name;\nexport const own = <Own name=\"a\" key=\"b\" />;\n" })).toEqual(refusedFor(`${other} TS2322`));
});

it("does not refuse what asks for the helpers of TypeScript, that are in a package (importHelpers)", async () => {
    const check = await open({ ...PROJECT, "tsconfig.json": tsconfig({ importHelpers: true, experimentalDecorators: true }) });
    expect(await check({ "src/new.ts": "const sealed = (made: object): void => { Object.seal(made); };\n@sealed export class Own {}\n" })).toEqual(ACCEPTED);
});

describe("what only Node has", () => {
    const file = "src/new.ts", is = "setImmediate(() => {});\nsetTimeout(() => {}, 100).unref();\nError.captureStackTrace({});\nexport {};\n";
    const errors = [`${file} TS2304`, `${file} TS2339`, `${file} TS2339`];

    it("is still refused in a project that does not have its types, or that leaves them out", async () => {
        const without = await open({ ...PROJECT, "package.json": JSON.stringify({ name: "app", type: "module", dependencies: { pkg: "1" } }), "src/uses.ts": "" });
        expect(await without({ [file]: is })).toEqual(refusedFor(...errors));
        const leftOut = await open({ ...PROJECT, "tsconfig.json": tsconfig({ types: ["jest"] }), "src/uses.ts": "" });
        expect(await leftOut({ [file]: is })).toEqual(refusedFor(...errors));
        expect(await leftOut({ [file]: "expect(1).toBe(1);\nexport {};\n" })).toEqual(ACCEPTED);
    });
    it("is not refused where the browser has it too, unless it is another thing", async () => {
        const check = await open({ ...PROJECT, "tsconfig.json": tsconfig({ lib: ["ES2022"], types: ["node"] }), "src/event.ts": "export interface Event { id: string }\n" });
        expect(await check({ [file]: "export const id = crypto.randomUUID();\nexport const answer = fetch(\"a\");\n" })).toEqual(ACCEPTED);
        for (const wrong of ["export const hash = crypto.createHash(\"a\");\n", "expect(1).toBe(1);\nexport {};\n"]) {
            expect(await check({ [file]: wrong })).toEqual(refusedFor(`${file} TS2304`));
        }
        // The project has one, and NREKI writes the import that lacks.
        expect(await check({ [file]: "export const idOf = (event: Event) => event.id;\n" })).toEqual({ ...ACCEPTED, healed: true });
    });
});

it("still refuses what a table can lack, unless a package says its keys (noUncheckedIndexedAccess)", async () => {
    const file = "src/new.ts", is = (value: string) => "import type { Id } from \"pkg\";\nimport { takesText } from \"./own.js\";\n"
        + `export function show(table: Record<string, Id>, names: Record<Id, string>, id: Id): void { let text: string | undefined; text = ${value}; takesText(text); }\n`;
    const options = { noUncheckedIndexedAccess: true, noPropertyAccessFromIndexSignature: true, allowJs: true, checkJs: true };
    const check = await open({ ...PROJECT, "tsconfig.json": tsconfig(options) });
    expect(await check({ [file]: is("id") })).toEqual(ACCEPTED);
    expect(await check({ [file]: is("table[id]") })).toEqual(refusedFor(`${file} TS2345`));
    expect(await check({ [file]: is("names[id]") })).toEqual(refusedFor(`${file} TS2345`));
    const table = (keys: string, names: string) => "import { thing, type Id, type Name } from \"pkg\";\nimport { takesText } from \"./own.js\";\n"
        + `const table: Record<${keys}, string> = ${names};\ntakesText(table[thing.name]);\n`
        + `export class Names { all: Record<${keys}, string> = ${names}; show(): void { takesText(this.all[thing.name]); } }\n`;
    expect(await check({ [file]: table("Name", "{ md: \"a\", lg: \"b\" }") })).toEqual(ACCEPTED);
    expect(await check({ [file]: table("Id", "{}") })).toEqual(refusedFor(`${file} TS2345`, `${file} TS2345`));
    const sizes = (keys: string, text = "string") => "import type { Name } from \"pkg\";\nimport { takesText } from \"./own.js\";\n"
        + `export function show(one: Record<${keys}, ${text}>, other: { [Key in ${keys}]: ${text} }): void { takesText(one.md); takesText(other["md"]); }\n`;
    expect(await check({ [file]: sizes("Name") })).toEqual(ACCEPTED);
    expect(await check({ [file]: sizes("Name", "string | undefined") })).toEqual(refusedFor(`${file} TS2345`, `${file} TS2345`));
    expect(await check({ [file]: sizes("string") })).toEqual(refusedFor(`${file} TS2345`, `${file} TS2345`, `${file} TS4111`));
    const script = "import { takesText } from \"./own.js\";\n/** @type {Record<import(\"pkg\").Name, string>} */\nconst names = { md: \"a\", lg: \"b\" };\ntakesText(names.md);\n";
    expect(await check({ "src/new.js": script })).toEqual(ACCEPTED);
});

it("is not refused either when package.json starts with the mark that some Windows programs write", async () => {
    const check = await open({ ...PROJECT, "package.json": `\uFEFF${PROJECT["package.json"]}` });
    expect(await check({ "src/new.ts": "import { EventEmitter } from \"node:events\";\nimport { Base } from \"pkg\";\nexport class New extends Base { bus = new EventEmitter(); }\n" })).toEqual(ACCEPTED);
    expect(await check({ "src/new.ts": "import { on } from \"pkg\";\non(\"a\", message => { notThere(message); });\n" })).toEqual(refusedFor("src/new.ts TS2304"));
});

it("the same, next to a folder with its packages, and one of them twice", async () => {
    // Of two copies with the same version TypeScript keeps one, and puts a file of its own in place of the other.
    const lib = { "package.json": '{"name":"lib","version":"1.0.0"}', "index.d.ts": "export declare class Lib { private own; }\n" };
    const twice = ["lib", "other/node_modules/lib"].flatMap(at => Object.entries(lib).map(([name, text]): [string, string] => [`a/node_modules/${at}/${name}`, text]));
    const was = 'import { thing } from "pkg";\nexport const id = thing.id;\nexport const check = (): void => { expect(1).toBe(1); };\n';
    const check = await open({
        ...Object.fromEntries(twice), "package.json": "{}", "tsconfig.json": tsconfig().replace('["src"]', '["*/src"]'),
        "a/node_modules/other/package.json": '{"name":"other","version":"1.0.0"}', "a/node_modules/other/index.d.ts": 'import { Lib } from "lib";\nexport declare function other(): Lib;\n',
        "a/package.json": '{"type":"module","dependencies":{"lib":"1","other":"1"}}', "a/src/uses.ts": 'import { Lib } from "lib";\nimport { other } from "other";\nexport const all: Lib[] = [other(), new Lib()];\n',
        "b/package.json": '{"type":"module","dependencies":{"pkg":"1"},"devDependencies":{"@types/jest":"1"}}', "b/src/shop.ts": was,
    });
    const file = "b/src/shop.ts";
    // The first one needs what the project had before, and the second one the types that the package would give.
    expect(await check({ [file]: `${was}expect(2).toBe(2);\n` })).toEqual(ACCEPTED);
    expect(await check({ [file]: `${was}export const ids = (): string[] => Object.values(thing.items).map(one => one.id);\n` })).toEqual(ACCEPTED);
    expect(await check({ [file]: `${was}export const size: number = "a";\n` })).toEqual(refusedFor(`${file} TS2322`));
});

describe("a folder with a tsconfig of its own", () => {
    const files: Files = { "package.json": "{}", ...Object.fromEntries(Object.entries(PROJECT).map(([name, content]) => [`app/${name}`, content])) };
    const inherited = "import { EventEmitter } from \"node:events\";\nexport class Watcher extends EventEmitter { run(): void { this.emit(\"change\", 1); } }\n";
    const misspelled = "import { on } from \"pkg\";\non(\"a\", message => { notThere(message); });\n";

    it("is not refused for its packages, and is for its own errors", async () => {
        const check = await open(files), file = "app/src/new.ts";
        expect(await check({ [file]: inherited })).toEqual(ACCEPTED);
        expect(await check({ [file]: misspelled })).toEqual(refusedFor(`${file} TS2304`));
    });

    it("nor in syntax mode, where nothing else checks its types", async () => {
        const dir = project(files), file = path.join(dir, "app/src/new.ts");
        const check = (content: string) => standaloneContractError(dir, new Map([[file, null]]), new Map([[file, content]]));
        expect(await check(inherited)).toBeNull();
        expect(await check(misspelled)).toMatch(/TS2304 - Cannot find name 'notThere'/);
    });
});
