/**
 * The same error does not always read the same before and after an edit: TypeScript suggests another name for the first
 * ten unknown ones only, prints a type's members in the order its checker met them, and names the declarations around it.
 * An old error that only reads differently must not refuse the edit; one the edit adds still must.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import ts from "typescript";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { ensureHologramReady } from "../src/handlers/code/kernel-bridge.js";
import { standaloneContractError } from "../src/kernel/backends/ts-compiler-wrapper.js";
import { NrekiKernel } from "../src/kernel/nreki-kernel.js";

type Files = Record<string, string>;
type Mode = "project" | "file" | "hologram";

const roots: string[] = [];
afterEach(() => {
    for (const dir of roots.splice(0)) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
});

const OPTIONS = { target: "ES2022", module: "NodeNext", moduleResolution: "NodeNext", strict: true, noImplicitOverride: true, skipLibCheck: true, types: [] };
function project(files: Files): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-reworded-"));
    roots.push(dir);
    const all: Files = { "package.json": '{"type":"module"}', "tsconfig.json": JSON.stringify({ compilerOptions: OPTIONS }), ...files };
    for (const [name, content] of Object.entries(all)) {
        fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
        fs.writeFileSync(path.join(dir, name), content);
    }
    return dir;
}

async function apply(kernel: NrekiKernel, dir: string, mode: Mode, edits: Files) {
    // In hologram mode the server's index finds them. Here, any other file.
    const importers = mode === "file" ? await kernel.findTypeScriptImporters(Object.keys(edits)) ?? []
        : mode === "hologram" ? fs.readdirSync(dir).filter(name => name.endsWith(".ts") && !(name in edits)) : [];
    const result = await kernel.interceptAtomicBatch(
        Object.entries(edits).map(([name, proposedContent]) => ({ targetFile: path.join(dir, name), proposedContent })), importers);
    return {
        safe: result.safe, healed: /AUTO-HEAL/.test(result.errorText ?? ""),
        errors: (result.structured ?? []).map(e => `${e.file}:${e.line} ${e.code}`),
    };
}
async function edit(mode: Mode, files: Files, edits: Files) {
    const dir = project(files);
    const kernel = new NrekiKernel();
    await ensureHologramReady(kernel, mode, dir);
    kernel.boot(dir, mode);
    return apply(kernel, dir, mode, edits);
}
const ACCEPTED = { safe: true, healed: false, errors: [] };

/** An edit of a page script, in a project without a config. */
async function editPage(before: string, after: string) {
    const dir = project({ "page.js": before });
    fs.rmSync(path.join(dir, "tsconfig.json"));
    const kernel = new NrekiKernel();
    kernel.boot(dir, "file");
    return apply(kernel, dir, "file", { "page.js": after });
}

/** Twelve unknown names: more than the ten TypeScript looks a suggestion for. */
const TWELVE = Array.from({ length: 12 }, (_, i) => `export const m${i} = missing${i};\n`).join("");
const BUFFER = "export const buffer = 1;\nexport function size(): number {\n    return Buffer;\n}\n";

const MAKE = (fields: string) => `export function make() {\n    return { ${fields} };\n}\n`;
const WRONG = "    const n: number = \"x\";\n    return n;\n}\n";

/** What the edit does, the project, the edit, and what TypeScript says of the old error before and after it. */
const REWORDED: Array<[string, Files, Files, string, string]> = [
    ["declares a similar name",
        { "a.ts": "export const x = usrName;\n" },
        { "a.ts": "const userName = 1;\nexport const x = usrName;\nexport const y = userName;\n" },
        "TS2304 Cannot find name 'usrName'.", "TS2552 Cannot find name 'usrName'. Did you mean 'userName'?"],
    ["takes away the name that was suggested",
        { "a.ts": "const userName = 1;\nexport const x = usrName;\nexport const y = userName;\n" },
        { "a.ts": "const other = 1;\nexport const x = usrName;\nexport const y = other;\n" },
        "TS2552 Cannot find name 'usrName'. Did you mean 'userName'?", "TS2304 Cannot find name 'usrName'."],
    ["declares a name similar to a shorthand property",
        { "a.ts": "export const o = { usrName };\n" },
        { "a.ts": "const userName = 1;\nexport const o = { usrName };\nexport const y = userName;\n" },
        "TS18004 No value exists in scope for the shorthand property 'usrName'. Either declare one or provide an initializer.",
        "TS2552 Cannot find name 'usrName'. Did you mean 'userName'?"],
    ["gives the class a member with the unknown name",
        { "a.ts": "export class Box {\n    run() { return total; }\n}\n" },
        { "a.ts": "export class Box {\n    total = 1;\n    run() { return total; }\n}\n" },
        "TS2304 Cannot find name 'total'.", "TS2663 Cannot find name 'total'. Did you mean the instance member 'this.total'?"],
    ["adds a similar member",
        { "a.ts": "export interface User { id: number }\n", "b.ts": "import type { User } from \"./a.js\";\nexport const f = (u: User) => u.usrName;\n" },
        { "a.ts": "export interface User { id: number; userName: string }\n" },
        "TS2339 Property 'usrName' does not exist on type 'User'.", "TS2551 Property 'usrName' does not exist on type 'User'. Did you mean 'userName'?"],
    ["adds a similar optional property",
        { "a.ts": "export interface Opts { id: number }\n", "b.ts": "import type { Opts } from \"./a.js\";\nexport const o: Opts = { id: 1, usrName: \"x\" };\n" },
        { "a.ts": "export interface Opts { id: number; userName?: string }\n" },
        "TS2353 Object literal may only specify known properties, and 'usrName' does not exist in type 'Opts'.",
        "TS2561 Object literal may only specify known properties, but 'usrName' does not exist in type 'Opts'. Did you mean to write 'userName'?"],
    ["adds a similar method to the base class",
        { "a.ts": "export class Base { run() {} }\n", "b.ts": "import { Base } from \"./a.js\";\nexport class Sub extends Base { override usrName() {} }\n" },
        { "a.ts": "export class Base { run() {} userName() {} }\n" },
        "TS4113 This member cannot have an 'override' modifier because it is not declared in the base class 'Base'.",
        "TS4117 This member cannot have an 'override' modifier because it is not declared in the base class 'Base'. Did you mean 'userName'?"],
    ["adds a similar export",
        { "a.ts": "export const one = 1;\n", "b.ts": "import { usrName } from \"./a.js\";\nexport const f = usrName;\n" },
        { "a.ts": "export const one = 1;\nexport const userName = 2;\n" },
        "TS2305 Module '\"./a.js\"' has no exported member 'usrName'.", "TS2724 '\"./a.js\"' has no exported member named 'usrName'. Did you mean 'userName'?"],
    ["adds a default export",
        { "a.ts": "export const one = 1;\n", "b.ts": "import { user } from \"./a.js\";\nexport const f = user;\n" },
        { "a.ts": "export const one = 1;\nexport default 2;\n" },
        "TS2305 Module '\"./a.js\"' has no exported member 'user'.",
        "TS2614 Module '\"./a.js\"' has no exported member 'user'. Did you mean to use 'import user from \"./a.js\"' instead?"],
    ["declares what another file imports, without exporting it",
        { "a.ts": "export const one = 1;\n", "b.ts": "import { two } from \"./a.js\";\nexport const f = two;\n" },
        { "a.ts": "const two = 2;\nexport const one = two;\n" },
        "TS2305 Module '\"./a.js\"' has no exported member 'two'.", "TS2459 Module '\"./a.js\"' declares 'two' locally, but it is not exported."],
    ["adds a field to the type the error prints",
        { "a.ts": MAKE("id: 1"), "b.ts": "import { make } from \"./a.js\";\nexport const f = () => make().zzz;\n" },
        { "a.ts": MAKE("id: 1, extra: 2") },
        "TS2339 Property 'zzz' does not exist on type '{ id: number; }'.", "TS2339 Property 'zzz' does not exist on type '{ id: number; extra: number; }'."],
    ["renames the function that holds the error",
        { "a.ts": `export function before(): number {\n${WRONG}` }, { "a.ts": `export function after(): number {\n${WRONG}` },
        "TS2322 Type 'string' is not assignable to type 'number'.", "TS2322 Type 'string' is not assignable to type 'number'."],
    ["renames one of two methods with the same name",
        { "a.ts": `export class One {\n    run() { return 1; }\n}\nexport class Two {\n    run(): number {\n${WRONG}}\n` },
        { "a.ts": `export class One {\n    run() { return 1; }\n}\nexport class Two {\n    start(): number {\n${WRONG}}\n` },
        "TS2322 Type 'string' is not assignable to type 'number'.", "TS2322 Type 'string' is not assignable to type 'number'."],
    ["renames the test that holds the error",
        { "a.ts": `declare function it(name: string, run: () => number): void;\nit("adds", (): number => {\n${WRONG.trimEnd()});\n` },
        { "a.ts": `declare function it(name: string, run: () => number): void;\nit("adds two numbers", (): number => {\n${WRONG.trimEnd()});\n` },
        "TS2322 Type 'string' is not assignable to type 'number'.", "TS2322 Type 'string' is not assignable to type 'number'."],
    ["renames the type the error names",
        { "a.ts": "export interface Before { id: number }\n", "b.ts": "import type { Before } from \"./a.js\";\nexport const f = (u: Before) => u.zzz;\n" },
        { "a.ts": "export interface After { id: number }\n", "b.ts": "import type { After } from \"./a.js\";\nexport const f = (u: After) => u.zzz;\n" },
        "TS2339 Property 'zzz' does not exist on type 'Before'.", "TS2339 Property 'zzz' does not exist on type 'After'."],
];

const ANY = "declare const lib: any;\n";
const MAKER = "declare function make(o: { fn: () => number }): number;\n";
/** What the edit renames, always the word `old`, and the file before and after it. */
const RENAMES: Array<[string, string, string]> = [
    ["a parameter", "export function run(old) {\n    return 1;\n}\n", "export function run(text) {\n    return 1;\n}\n"],
    ["a destructured name", `${ANY}export const all = lib.map(({ old }) => [old]);\n`, `${ANY}export const all = lib.map(({ old: text }) => [text]);\n`],
    ["a variable that an object has under its name",
        "declare const old: number | undefined;\nexport const server: { old: number } = { old };\n",
        "declare const port: number | undefined;\nexport const server: { old: number } = { old: port };\n"],
    ["a function that the exported object has under its name", `function old(): number {\n${WRONG}export default { old };\n`, `function start(): number {\n${WRONG}export default { old: start };\n`],
    ["a variable whose line has the same word in a string",
        "export function run(all: unknown[]) {\n    for (const old of all) {\n        if (old.type === \"old\") return 1;\n    }\n    return 2;\n}\n",
        "export function run(all: unknown[]) {\n    for (const part of all) {\n        if (part.type === \"old\") return 1;\n    }\n    return 2;\n}\n"],
    ["a test of one line", "declare function it(name: string, run: () => number): void;\nit('old', () => missing);\nexport {};\n", "declare function it(name: string, run: () => number): void;\nit('new one', () => missing);\nexport {};\n"],
    ["a variable in one of two callbacks alike",
        `${MAKER}export const all = [make({ fn: () => { const old = 1; return old; } }), make({ fn: () => { const old: number = "x"; return old; } })];\n`,
        `${MAKER}export const all = [make({ fn: () => { const old = 1; return old; } }), make({ fn: () => { const sum: number = "x"; return sum; } })];\n`],
    ["a variable that another block of the function also declares",
        "export function run(a: number) {\n    if (a) { const old = 1; return old; }\n    { const old: number = \"x\"; return old; }\n}\n",
        "export function run(a: number) {\n    if (a) { const old = 1; return old; }\n    { const sum: number = \"x\"; return sum; }\n}\n"],
    ["a function with a directive that expects no error", "export function old() {\n    // @ts-expect-error\n    return 1;\n}\n", "export function start() {\n    // @ts-expect-error\n    return 1;\n}\n"],
    ["a destructured name of a callback that nothing types", `${ANY}lib.on({ run: ({ old }) => [old] });\n`, `${ANY}lib.on({ run: ({ text }) => [text] });\n`],
    ["a method of an object that nothing types", `${ANY}lib.on({ old(event) { return 1; } });\n`, `${ANY}lib.on({ start(event) { return 1; } });\n`],
    ["a test whose callback nothing types", `${ANY}lib.it("old", (done) => { done(); });\n`, `${ANY}lib.it("new one", (done) => { done(); });\n`],
    // Of what holds the error, another part changes too.
    ["the type of a field", "interface old { id: 1 }\nexport class Box {\n    one = 1;\n    two: old = {};\n}\n", "interface size { id: 1 }\nexport class Box {\n    one = 2;\n    two: size = {};\n}\n"],
    ["a type that an interface has", "interface old { id: 1 }\nexport interface Box {\n    one: 1;\n    two: old<1>;\n}\n", "interface size { id: 1 }\nexport interface Box {\n    one: 2;\n    two: size<1>;\n}\n"],
    ["a type that a value of an enum has",
        "interface old { id: 1 }\ndeclare const it: old;\nexport enum Box { one = 1, two = it.zzz }\n",
        "interface size { id: 1 }\ndeclare const it: size;\nexport enum Box { one = 2, two = it.zzz }\n"],
];

const FIELDS = (count: number) => Array.from({ length: count }, (_, i) => `f${i}: string; `).join("");
const TYPES = "export interface User { id: string }\nexport interface A { a: 1 }\nexport interface B { b: 1 }\n";
/** What a type gains or loses, the type without it and with it, and the wrong use of an `it` of that type, in a file that the edit leaves alone. */
const GROWN: Array<[string, string, string, string]> = [
    ["undefined, where it is assigned", "string", "string | undefined", "export const n: number = it;"],
    ["undefined, where it is passed", "string", "string | undefined", "declare function f(n: number): void;\nf(it);"],
    ["null, and it already lacked something", "User", "User | null", "export const n: { mail: string } = it;"],
    ["null, and it already could be undefined", "User | undefined", "User | null | undefined", "export const n = it.id;"],
    ["null, in a property", "{ id: string }", "{ id: string | null }", "export const n: { id: number } = it;"],
    ["undefined, in a promise", "Promise<string>", "Promise<string | undefined>", "export const n: Promise<number> = it;"],
    ["the member that the message is about", "B", "A | B", "export const n = it.zzz;"],
    ["a value that it can take", "(kind: \"a\" | \"b\") => void", "(kind: \"a\" | \"b\" | \"c\") => void", "it(\"zz\");"],
    ["a last parameter", "(id: number) => string", "(id: number, now?: boolean) => string", "export const n: number = it;"],
    ["a field, of too many to print them all", `{ ${FIELDS(40)}}`, `{ more: string; ${FIELDS(40)}}`, "export const n: number = it;"],
];
/** What the use of an `it` lacks, the type with which it lacks more and the one with which it lacks less, the use, and its error when it lacks more. */
const LACKING: Array<[string, string, string, string, string]> = [
    ["a field of two that it asks for", "(user: { id: string; mail: string }) => void", "(user: { id: string; mail?: string }) => void", "it({});", "TS2345"],
    ["a field of two that it does not have", "{ size: 1 }", "{ size: 1; id: string }", "export const n: { id: string; mail: string } = it;", "TS2739"],
    ["a field of seven", `{ ${FIELDS(7)}}`, `{ ${FIELDS(6)}}`, "export const n: typeof it = {};", "TS2740"],
    ["a field of six", `{ ${FIELDS(6)}}`, `{ ${FIELDS(5)}}`, "export const n: typeof it = {};", "TS2740"],
    ["an argument of two", "(a: number, b: number) => void", "(a: number, b?: number) => void", "it();", "TS2554"],
    ["an argument of two, with as many as wanted after them", "(a: number, b: number) => void", "(a: number, ...others: number[]) => void", "it();", "TS2554"],
];

const JSX = {
    "tsconfig.json": JSON.stringify({ compilerOptions: { ...OPTIONS, jsx: "preserve" } }),
    "jsx.d.ts": "declare namespace JSX { interface Element { tag: string } }\n",
};
/** The edit renames `old` everywhere to `text`: what has its name from another declaration still stands for it. */
const EVERYWHERE: Array<[string, Files]> = [
    ["a property and that of an object", { "a.ts": "export interface User { old: number }\n", "b.ts": "import type { User } from \"./a.js\";\nexport const user: User = { old: \"x\" };\n" }],
    ["a property that a function destructures", { "a.ts": "export interface User { old?: string }\n", "b.ts": "import type { User } from \"./a.js\";\nexport const size = ({ old }: User) => old.length;\n" }],
    ["an export and its import", { "a.ts": "export declare const old: string | undefined;\n", "b.ts": "import { old } from \"./a.js\";\nexport const size = old.length;\n" }],
    ["a method and the one that overrides it", { "a.ts": "export class Base { old() { return 1; } }\n", "b.ts": "import { Base } from \"./a.js\";\nexport class Sub extends Base { override old() { return \"x\"; } }\n" }],
    ["a component's attribute", { ...JSX, "a.tsx": "export declare function Box(props: { old: number }): JSX.Element;\n", "b.tsx": "import { Box } from \"./a.js\";\nexport const oldBox = <Box old=\"x\" />;\n" }],
    ["a property that an object lacks", { "a.ts": "export interface User { old: number }\n", "b.ts": "import type { User } from \"./a.js\";\nexport const user: User = {};\n" }],
];

const LIB = {
    "lib.ts": `export interface User { id: number; name: string }
export interface Team { id: number; members: User[] }
export interface Project { users: User[]; teams: Team[] }
export declare function createUser(input: { mail: string }): void;
export declare function createTeam(input: { size: number }): void;
export declare function greet(user: User): string;
export declare function log(text: unknown): void;
export declare function UserBox(props: { user: string }): JSX.Element;
export declare function TeamBox(props: { team: string }): JSX.Element;
`,
    "user.ts": "export default class User { id = 1; }\n", "team.ts": "export default class Team { size = 1; }\n",
    "one.ts": "export const one = 1;\n", "two.ts": "export const two = 2;\n",
};
/** What the edit has where there was an old error, the file, what it replaces, and the errors it adds. */
const INSTEAD: Array<[string, string, Array<[string, string]>, string[]]> = [
    ["another list, on the third line of the statement",
        "import type { Project } from \"./lib.js\";\nexport function owner(project: Project) {\n    const found: { name: string } = project\n        .users\n        .find((one) => one.id === 1);\n    return found;\n}\n",
        [[".users", ".teams"]], ["a.tsx:3 TS2322"]],
    ["another list, and the call that takes what comes from it stays",
        "import { greet, type Project } from \"./lib.js\";\nexport function run(project: Project) {\n    const found = project.users.at(0);\n    return greet(found);\n}\n",
        [["project.users", "project.teams"]], ["a.tsx:4 TS2345"]],
    ["another list, and the type of the function stays",
        "import type { Team, User } from \"./lib.js\";\nexport function find(users: User[]): User {\n    return users.at(0);\n}\nexport type Other = Team;\n",
        [["users: User[]", "teams: Team[]"], ["users.at", "teams.at"]], ["a.tsx:3 TS2322"]],
    ["a callback that returns something else",
        "export function names(items: { id: number; name: string }[]): Map<string, string> {\n    return new Map(\n        items.map((item) => [item.id, item.name] as const),\n    );\n}\n",
        [["[item.id, item.name]", "[item, item.id]"]], ["a.tsx:2 TS2322"]],
    ["another function", "import { createUser } from \"./lib.js\";\nexport const run = () => createUser({ name: \"x\" });\n", [["createUser", "createTeam"]], ["a.tsx:2 TS2353"]],
    ["another component", "import { UserBox } from \"./lib.js\";\nexport const box = <UserBox name=\"x\" />;\n", [["UserBox", "TeamBox"]], ["a.tsx:2 TS2322"]],
    ["another module's default export", "import User from \"./user.js\";\nexport const f = (item: User) => item.mail;\n", [["User", "Team"], ["./user.js", "./team.js"]], ["a.tsx:2 TS2339"]],
    ["another module, without its extension too", "import { one } from \"./one\";\nexport const n = one;\n", [["one", "two"]], ["a.tsx:1 TS2835"]],
    ["another variable, while something else gets its name",
        "export function first(user: { id: number }, team: { size: number }) {\n    return user.mail;\n}\nexport function second(user: { id: number }) {\n    return user.id;\n}\n",
        [["return user.mail", "return team.mail"], ["second(user: { id: number }) {\n    return user.id", "second(team: { id: number }) {\n    return team.id"]], ["a.tsx:2 TS2339"]],
    ["a variable of another type, with a use left behind",
        "import { log, type User } from \"./lib.js\";\nexport function title(user?: User): string {\n    const label = user?.name;\n    log(label);\n    return label;\n}\n",
        [["label = user?.name", "key = user?.id"], ["return label", "return key"]], ["a.tsx:4 TS2304", "a.tsx:5 TS2322"]],
    ["nothing wrong, and its mistake in another function, both renamed",
        "export function loadUser(): number {\n    const n: number = \"x\";\n    return n;\n}\nexport function loadTeam(): number {\n    const n: number = 2;\n    return n;\n}\n",
        [["loadUser", "fetchUser"], ["\"x\"", "1"], ["loadTeam", "fetchTeam"], ["= 2", "= \"x\""]], ["a.tsx:6 TS2322"]],
    ["nothing wrong, and its mistake in another test, both renamed",
        "declare function it(name: string, run: () => void): void;\nit(\"adds\", () => {\n    const n: number = \"x\";\n});\nit(\"takes\", () => {\n    const n: number = 2;\n});\nexport {};\n",
        [["adds", "adds two"], ["\"x\"", "1"], ["takes", "takes two"], ["= 2", "= \"x\""]], ["a.tsx:6 TS2322"]],
    ["another repeated name", "export const one = 1;\nexport const two = 2;\nexport const two = 3;\n", [["two = 3", "one = 3"]], ["a.tsx:1 TS2451", "a.tsx:3 TS2451"]],
    ["another function, which returns something else, and what uses it has another name too",
        "function pick(list: string[]) {\n    return list.at(0);\n}\nexport function run(list: string[]) {\n    return pick(list).length;\n}\n",
        [["pick", "last"], ["at(0)", "at(-1)"], ["run", "end"]], ["a.tsx:5 TS2532"]],
    ["another function, unlike the one that is gone, with its mistake",
        "export function load(url: string, times: number): string {\n    const n: number = \"x\";\n    for (let i = n; i < times; i++) if (url.length > i) return url;\n    return \"\";\n}\n",
        [["load(url: string, times: number): string", "total(list: number[])"], ["for (let i = n; i < times; i++) if (url.length > i) return url;\n    return \"\"", "return list.reduce((sum, one) => sum + one, n)"]], ["a.tsx:2 TS2322"]],
    ["another key of a mapped type",
        "export function run(box: { [K in \"id\" | \"size\"]?: string }) {\n    const { id } = box;\n    return id.length;\n}\n",
        [["{ id }", "{ size }"], ["id.length", "size.length"]], ["a.tsx:3 TS18048"]],
    ["another type, of which the message only explains undefined", "export declare const it: string | undefined;\nexport const n: string = it;\n", [["string |", "boolean |"]], ["a.tsx:2 TS2322"]],
    ["what an argument lacked, but of another type",
        "export interface User { id: number }\ndeclare function f(user: { id: number; mail: string }): void;\nexport const run = (user: User) => f(user);\n",
        [["{ id: number }", "{ id: number; mail: number }"]], ["a.tsx:3 TS2345"]],
    ["what one of two types lacked, but of another type",
        "export interface User { id: number }\nexport interface Team { mail: string }\ndeclare function f(user: { mail: string }): void;\nexport const run = (one: User | Team) => f(one);\n",
        [["{ id: number }", "{ id: number; mail: number }"]], ["a.tsx:4 TS2345"]],
    ["a field that was private, and is now optional", "class Box { private size = 1; }\nexport const box: { size: number } = new Box();\n", [["private size = 1", "size?: number"]], ["a.tsx:2 TS2322"]],
    ["another type under the same name", "type Level = \"low\" | \"high\";\nexport const level = (user: { id: number }): Level => user;\n", [["\"low\" | \"high\"", "{ rank: number }"]], ["a.tsx:2 TS2741"]],
];

describe("an old error that reads differently after the edit", () => {
    // TypeScript's libraries, parsed once for the check below.
    const libraries = new Map<string, ts.SourceFile | undefined>();
    afterAll(() => libraries.clear());
    const saidBy = (files: Files): string[] => {
        const dir = project(files);
        const { options } = ts.convertCompilerOptionsFromJson({ ...OPTIONS, jsx: "preserve" }, dir);
        const host = ts.createCompilerHost(options);
        const parse = host.getSourceFile.bind(host);
        host.getSourceFile = (name, how, ...rest) => {
            if (!name.includes("node_modules")) return parse(name, how, ...rest);
            if (!libraries.has(name)) libraries.set(name, parse(name, how, ...rest));
            return libraries.get(name);
        };
        const program = ts.createProgram(Object.keys(files).filter(f => /\.tsx?$/.test(f)).map(f => path.join(dir, f)), options, host);
        return ts.getPreEmitDiagnostics(program).map(d => `TS${d.code} ${ts.flattenDiagnosticMessageText(d.messageText, "\n")}`);
    };

    it("is what these projects have: TypeScript words it as each case says", () => {
        const said = REWORDED.map(([what, files, edits]) => [what, saidBy(files), saidBy({ ...files, ...edits })]);
        expect(said).toEqual(REWORDED.map(([what, , , before, after]) => [what, [before], [after]]));
    });

    for (const mode of ["project", "file", "hologram"] as const) {
        it.each(REWORDED)(`${mode} mode: is not the edit's when the edit %s`, async (_what, files, edits) => {
            expect(await edit(mode, files, edits)).toEqual(ACCEPTED);
        });
    }

    it.each(RENAMES)("is not the edit's when the edit renames %s", async (_what, before, after) => {
        expect(saidBy({ "a.ts": before })).toHaveLength(1);
        expect(saidBy({ "a.ts": after })).toHaveLength(1);
        expect(await edit("file", { "a.ts": before }, { "a.ts": after })).toEqual(ACCEPTED);
    });

    it.each(EVERYWHERE)("is not the edit's when the edit renames everywhere %s", async (_what, files) => {
        const edits = Object.fromEntries(Object.entries(files).filter(([, code]) => code.includes("old")).map(([name, code]) => [name, code.replaceAll("old", "text")]));
        expect(saidBy(files)).toHaveLength(1);
        expect(saidBy({ ...files, ...edits })).toHaveLength(1);
        for (const mode of ["project", "file"] as const) expect(await edit(mode, files, edits)).toEqual(ACCEPTED);
    });

    it.each(GROWN)("is not the edit's when a type gains, or loses, %s", async (_what, less, more, use) => {
        const [before, after] = [less, more].map(type => ({ "a.ts": `${TYPES}export declare const it: ${type};\n`, "b.ts": `import { it } from "./a.js";\n${use}\n` }));
        const said = [saidBy(before), saidBy(after)];
        expect(said.map(errors => errors.length)).toEqual([1, 1]);
        expect(said[0]).not.toEqual(said[1]);
        expect(await edit("file", before, { "a.ts": after["a.ts"] })).toEqual(ACCEPTED);
        expect(await edit("file", after, { "a.ts": before["a.ts"] })).toEqual(ACCEPTED);
    });

    it.each(LACKING)("is the edit's when more is lacking, not when less is: %s", async (_what, more, less, use, code) => {
        const [before, after] = [more, less].map(type => ({ "a.ts": `export declare const it: ${type};\n`, "b.ts": `import { it } from "./a.js";\n${use}\n` }));
        const said = [saidBy(before), saidBy(after)];
        expect(said.map(errors => errors.length)).toEqual([1, 1]);
        expect(said[0][0]).toContain(code);
        expect(said[0]).not.toEqual(said[1]);
        expect(await edit("file", before, { "a.ts": after["a.ts"] })).toEqual(ACCEPTED);
        expect(await edit("file", after, { "a.ts": before["a.ts"] })).toEqual({ safe: false, healed: false, errors: [`b.ts:2 ${code}`] });
    });

    it("is not the edit's when TypeScript has to read every file again", async () => {
        const files = { "package.json": "{}", "a.ts": MAKE("id: 1"), "b.ts": "import { make } from \"./a.js\";\nexport const f = () => make().zzz;\n" };
        expect(await edit("project", files, { "package.json": '{"type":"module"}', "a.ts": MAKE("id: 1, extra: 2") })).toEqual(ACCEPTED);
    });

    it("is not the edit's in either of two callbacks alike, whichever the edit changes", async () => {
        const run = (...calls: string[]) => ({ "a.ts": `${ANY}export function run() {\n${calls.map(call => `    lib.on(${call});\n`).join("")}}\n` });
        const files = run("(e) => e.x", "(e) => e.x");
        expect(await edit("file", files, run("(e) => e.y", "(e) => e.x"))).toEqual(ACCEPTED);
        expect(await edit("file", files, run("(e) => e.x", "(e) => e.y"))).toEqual(ACCEPTED);
        expect(await edit("file", files, run("() => 1", "(e) => e.y", "(e) => e.x"))).toEqual(ACCEPTED);
        // As many as a generated file has: what tells them apart must not take a search among all of them for each.
        const many = (name: string) => run(...Array.from({ length: 1_000 }, () => `(${name}) => ${name}.x`));
        expect(await edit("file", many("old"), many("text"))).toEqual(ACCEPTED);
    }, 20_000);

    it("is not the edit's when only the checking order gives it a suggestion", async () => {
        // The whole project is checked in order, so a.ts takes the ten suggestions; after the edit b.ts goes first.
        const files = { "a.ts": TWELVE, "b.ts": BUFFER };
        const added = "export function added(): number {\n    return 1;\n}\n";
        expect(await edit("project", files, { "b.ts": BUFFER + added })).toEqual(ACCEPTED);
        // The line that holds it can change too, and so can the way around: a suggestion that is gone.
        expect(await edit("project", files, { "b.ts": BUFFER.replace("return Buffer;", "return 1 + Buffer;") })).toEqual(ACCEPTED);
        expect(await edit("project", { "a.ts": BUFFER, "b.ts": TWELVE }, { "b.ts": TWELVE + added })).toEqual(ACCEPTED);
    });

    it("is not the edit's when a type lists its members in another order", async () => {
        const files = {
            "a.ts": "export const first = (x: \"label\") => x;\nexport const second = (x: \"text\") => x;\n",
            "b.ts": "export const data = { a: { kind: \"text\" as \"text\" | \"label\" } };\nexport function pick(k: string) {\n    return data[k];\n}\n",
        };
        expect(await edit("project", files, { "b.ts": files["b.ts"] + "export const added = 1;\n" })).toEqual(ACCEPTED);
        // A callback before the one that holds it moves its place among its siblings.
        const calls = (first: string) => `${files["b.ts"].split("\n")[0]}\nexport const all = [\n${first}    (k: string) => data[k],\n];\n`;
        expect(await edit("project", { ...files, "b.ts": calls("") }, { "b.ts": calls("    () => 1,\n") })).toEqual(ACCEPTED);
    });

    it("is known again by a kernel that starts from the saved compiler state", async () => {
        const dir = project({ "a.ts": TWELVE, "b.ts": BUFFER });
        const first = new NrekiKernel();
        first.boot(dir, "project");
        expect((await apply(first, dir, "project", { "b.ts": `${BUFFER}export const one = 1;\n` })).safe).toBe(true);
        await first.commitToDisk();
        expect(fs.existsSync(path.join(dir, ".nreki", "cache.tsbuildinfo"))).toBe(true);
        const second = new NrekiKernel();
        second.boot(dir, "project");
        expect(await apply(second, dir, "project", { "b.ts": `${BUFFER}export const two = 2;\n` })).toEqual(ACCEPTED);
        expect(await apply(second, dir, "project", { "a.ts": `${TWELVE}export const three = 3;\n` })).toEqual(ACCEPTED);
    });

    it("is not the edit's in a declaration file, nor in a package with its own config", async () => {
        const types = (more: string) => `${more}export declare const x: UsrName;\n`;
        const files = { "types.d.ts": types(""), "use.ts": "import { x } from \"./types.js\";\nexport const y = x;\n" };
        const edits = { "types.d.ts": types("export interface UserName { id: number }\n") };
        expect(await edit("file", files, edits)).toEqual(ACCEPTED);
        expect(await edit("project", files, edits)).toEqual(ACCEPTED);
        const dir = project(files);
        const at = path.join(dir, "types.d.ts");
        expect(await standaloneContractError(dir, new Map([[at, files["types.d.ts"]]]), new Map([[at, edits["types.d.ts"]]]))).toBeNull();

        // No config at the root: the package is checked with its own, all of it before the edit and the edited file first after it.
        const packaged = project({
            "tsconfig.json": "", "pkg/tsconfig.json": JSON.stringify({ compilerOptions: OPTIONS }), "pkg/package.json": '{"type":"module"}',
            "pkg/a.ts": TWELVE, "pkg/b.ts": BUFFER,
        });
        fs.rmSync(path.join(packaged, "tsconfig.json"));
        const kernel = new NrekiKernel();
        kernel.boot(packaged, "file");
        expect(await apply(kernel, packaged, "file", { "pkg/b.ts": `${BUFFER}export const added = 1;\n` })).toEqual(ACCEPTED);
    });

    it("is not the edit's in a page script, where an unknown name counts once it looks like a typo", async () => {
        const page = "function start() {\n    FPForms.validate();\n}\n", similar = "function FPForm() {\n    return 1;\n}\n";
        expect(await editPage(page, similar + page)).toEqual(ACCEPTED);
    });
});

describe("a new error is still the edit's", () => {
    const refused = (...errors: string[]) => ({ safe: false, healed: false, errors });
    const files = { "a.ts": TWELVE, "b.ts": BUFFER };

    it("a misspelled name, in a project with more unknown names than suggestions", async () => {
        const typo = "export const added = bufer;\n";
        expect(await edit("project", files, { "b.ts": BUFFER + typo })).toEqual(refused("b.ts:5 TS2552"));
        expect(await edit("file", files, { "b.ts": BUFFER + typo })).toEqual(refused("b.ts:5 TS2552"));
        expect(await edit("project", files, { "a.ts": `${TWELVE}export const added = missng;\n` })).toEqual(refused("a.ts:13 TS2304"));
        expect(await edit("project", files, { "b.ts": BUFFER.replace("Buffer", "Bufer") })).toEqual(refused("b.ts:3 TS2552"));
    });

    it("the same unknown name once more: the line the edit wrote is the one reported", async () => {
        const above = "export const buffer = 1;\nexport function size(): number {\n    if (buffer) return 2 * Buffer;\n    return Buffer;\n}\n";
        for (const mode of ["project", "file"] as const) {
            expect(await edit(mode, files, { "b.ts": above })).toEqual(refused("b.ts:3 TS2552"));
            expect(await edit(mode, files, { "b.ts": `${BUFFER}export const added = Buffer;\n` })).toEqual(refused("b.ts:5 TS2552"));
        }
        // In a callback too, though the one that was the first is now the second.
        const calls = (...bodies: string[]) => ({ "a.ts": `${ANY}lib.all(\n${bodies.map(body => `    () => ${body},\n`).join("")});\n` });
        expect(await edit("file", calls("missing"), calls("[missing]", "missing"))).toEqual(refused("a.ts:3 TS2304"));
    });

    it("an old error put right in one place and made in another", async () => {
        const two = (first: string, second: string) => `export function one(): number {\n${first}export function two(): number {\n${second}`;
        const right = "    return 1;\n}\n";
        expect(await edit("file", { "a.ts": two(WRONG, right) }, { "a.ts": two(right, WRONG) })).toEqual(refused("a.ts:5 TS2322"));
        // `one` is still there, so `two` is not its new name.
        expect(await edit("file", { "a.ts": `export function one(): number {\n${WRONG}` }, { "a.ts": two(right, WRONG) })).toEqual(refused("a.ts:5 TS2322"));
        // `one` is gone, but what `two` does wrong is not what it did.
        expect(await edit("file", { "a.ts": `export function one(): number {\n${WRONG}` },
            { "a.ts": `export function two(): number {\n${WRONG.replace("\"x\"", "\"y\"")}` })).toEqual(refused("a.ts:2 TS2322"));
    });

    it("a mistake made while renaming: only that one is reported", async () => {
        const one = { "a.ts": `export function one(): number {\n${WRONG}` };
        expect(await edit("file", one, { "a.ts": `export function two(): number {\n    const m: number = "y";\n${WRONG}` })).toEqual(refused("a.ts:2 TS2322"));
        // The name changed where it is declared, not where it is used.
        const used = { "a.ts": `${one["a.ts"]}export const n = one();\n` };
        expect(await edit("file", used, { "a.ts": used["a.ts"].replace("one", "two") })).toEqual(refused("a.ts:5 TS2304"));
    });

    // `wrong` was, the edit writes `worse`, and it is wrong too: not a rename, even where the edit declares a variable called so.
    it.each([
        ["an import", 1, "import { wrong } from \"./lib.js\";\nexport const f = wrong;\n"],
        ["an export", 1, "export { wrong };\n"],
        ["a variable's property", 2, "declare const user: { id: number };\nexport const wrong = user.wrong;\n"],
        ["a variable's key", 2, "declare const user: { id: number };\nexport const wrong = user[\"wrong\"];\n"],
        ["a destructured property", 2, "declare const user: { id: number };\nexport const { wrong } = user;\n"],
        ["a destructured property with its variable", 2, "declare const user: { id: number };\nexport const { wrong: wrong } = user;\n"],
        ["a property of an object", 1, "export const user: { id: number; name?: string } = { id: 1, wrong: 2 };\n"],
        ["a property of an object with its variable", 2, "const wrong = 1;\nexport const user: { id: number; name?: string } = { id: 1, wrong };\n"],
        ["a quoted property of an object", 1, "export const user: { id: number; name?: string } = { id: 1, \"wrong\": 2 };\n"],
        ["a method of an object", 1, "export const user: { id: number } = { id: 1, wrong() { return 1; } };\n"],
        ["an argument with its variable", 2, "declare function get(key: \"open\" | \"close\"): number;\nexport const wrong = get(\"wrong\");\n"],
        ["a callback's property", 2, "declare const socket: { id: number };\nsocket.wrong = () => 1;\nexport {};\n"],
        ["a callback's key", 2, "declare function on(key: \"open\" | \"close\", run: () => number): void;\non(\"wrong\", () => 1);\nexport {};\n"],
        ["an overridden method", 2, "class Base { run() {} }\nexport class Sub extends Base { override wrong() {} }\n"],
        ["a method that the base class has otherwise", 2, "class Base { wrong() { return 1; } worse() { return 1; } }\nexport class Sub extends Base { override wrong() { return \"x\"; } }\n"],
        ["a component's attribute with its variable", 2, "import { Box } from \"./box.js\";\nexport const box = (wrong: number) => <Box id={1} wrong={wrong} />;\n"],
        ["a variable that an object has under its name", 1, "export const user = { id: 1, wrong };\n"],
        ["a property assigned to a variable", 3, "declare const user: { id: number };\nlet wrong: string;\n({ wrong } = user);\nexport {};\n"],
        ["a property of a parameter that has two types", 1, "export const f = ({ wrong }: { id: number } | { name: string }) => wrong;\n"],
    ])("another wrong name for %s", async (_what, line, before) => {
        const files = { ...JSX, "lib.ts": "export const right = 1;\n", "box.tsx": "export declare function Box(props: { id: number }): JSX.Element;\n", "a.tsx": before };
        const last = before.lastIndexOf("class Sub") + 1;
        const { errors, ...result } = await edit("file", files, { "a.tsx": before.slice(0, last) + before.slice(last).replaceAll("wrong", "worse") });
        expect(result).toEqual({ safe: false, healed: false });
        expect(errors.map(error => error.replace(/TS\d+$/, "TS"))).toEqual([`a.tsx:${line} TS`]);
    });

    it.each(INSTEAD)("in place of an old one, %s", async (_what, before, replaced, errors) => {
        const after = replaced.reduce((code, [from, to]) => code.replaceAll(from, to), before);
        for (const mode of ["project", "file"] as const) expect(await edit(mode, { ...JSX, ...LIB, "a.tsx": before }, { "a.tsx": after })).toEqual(refused(...errors));
    });

    it("an unknown name in a page script: one more, or once the page is a module and has to import it", async () => {
        const page = "function start() {\n    FPForms.validate();\n}\n", similar = "function FPForm() {\n    return 1;\n}\n";
        expect(await editPage(page, `${similar}${page}function stop() {\n    FPForms.clear();\n}\n`)).toEqual(refused("page.js:8 TS2552"));
        expect(await editPage(page, `export ${page}`)).toEqual(refused("page.js:2 TS2304"));
    });

    it("a name the edit declares somewhere else, or takes away", async () => {
        const files = { "lib.ts": "export const right = 1;\n", "a.ts": "import { wrong } from \"./lib.js\";\nexport const f = wrong;\n" };
        // It adds what it imports now, but does not export it.
        const unexported = { "lib.ts": "const worse = 1;\nexport const right = worse;\n", "a.ts": files["a.ts"].replaceAll("wrong", "worse") };
        expect(await edit("file", files, unexported)).toMatchObject({ safe: false, errors: ["a.ts:1 TS2459"] });
        // The parameter is now the name that was missing, and the one it had is missing.
        const sum = { "a.ts": "export function run(one: number) { return one + two; }\n" };
        expect(await edit("file", sum, { "a.ts": sum["a.ts"].replace("one:", "two:") })).toEqual(refused("a.ts:1 TS2304"));
    });

    it("another mistake of the same kind, whatever types the message prints", async () => {
        const data = "export const data = { a: { kind: \"text\" as \"text\" | \"label\" } };\nexport const more = { b: 1, c: \"x\" };\n";
        const pick = (body: string) => `${data}export function pick(k: string) {\n${body}}\n`;
        const old = { "b.ts": pick("    return data[k];\n") };
        expect(await edit("file", old, { "b.ts": pick("    return more[k];\n") })).toEqual(refused("b.ts:4 TS7053"));
        expect(await edit("file", old, { "b.ts": pick("    const other = more[k];\n    return data[k];\n") })).toEqual(refused("b.ts:4 TS7053"));
        const make = { "a.ts": MAKE("id: 1"), "b.ts": "import { make } from \"./a.js\";\nexport const f = () => make().zzz;\n" };
        expect(await edit("file", make, { "b.ts": make["b.ts"].replace("zzz", "yyy") })).toEqual(refused("b.ts:2 TS2339"));
    });

    it("a call that was right, next to one that was already wrong", async () => {
        const calls = { "a.ts": "export function foo(a: number) { return a; }\n", "b.ts": "import { foo } from \"./a.js\";\nexport const bad = foo(\"x\");\nexport const good = foo(1);\n" };
        const result = await edit("project", calls, { "a.ts": "export function foo(a: { id: number } | string[]) { return a; }\n" });
        expect(result.safe).toBe(false);
        expect(result.errors).toContain("b.ts:3 TS2345");
    });
});

it("an unknown name that asks for a package is not a typo in a project whose packages are not installed", async () => {
    const files = { "package.json": '{"type":"module","devDependencies":{"@types/node":"1"}}', "a.ts": "export const buffer = 1;\n" };
    for (const mode of ["project", "file"] as const) {
        expect(await edit(mode, files, { "a.ts": "export const buffer = 1;\nexport const size = Buffer;\n" })).toEqual(ACCEPTED);
        expect(await edit(mode, files, { "a.ts": "export const buffer = 1;\nexport const size = bufer;\n" }))
            .toEqual({ safe: false, healed: false, errors: ["a.ts:2 TS2552"] });
    }
});
