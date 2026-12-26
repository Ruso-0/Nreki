import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AstSandbox } from "../src/ast-sandbox.js";
import { CircuitBreaker } from "../src/circuit-breaker.js";
import { ChronosMemory } from "../src/chronos-memory.js";
import { handleCode } from "../src/router.js";
import { NrekiEngine } from "../src/engine.js";
import { handleHostHook } from "../src/hooks/host-hooks.js";
import { hasDirectHooks, isDirectHook, mergeDirectHooks } from "../src/init/direct-hooks.js";
import { NrekiKernel } from "../src/kernel/nreki-kernel.js";
import { dependenciesMissing } from "../src/kernel/missing-dependencies.js";
import { addPin } from "../src/pin-memory.js";
import { jsonAt, type JsonObject } from "../src/utils/json.js";
import { listIn, objectIn, textIn } from "./json-file.js";
import { defined } from "./defined.js";
import { partsOf } from "./router-parts.js";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

const OPTIONS = { strict: true, target: "ES2022", module: "ESNext", moduleResolution: "bundler", skipLibCheck: true };
const TSCONFIG = JSON.stringify({ compilerOptions: { ...OPTIONS, types: [] }, include: ["src"] });
const STRICTER = JSON.stringify({ compilerOptions: { ...OPTIONS, types: [], noUncheckedIndexedAccess: true }, include: ["src"] });
const PRICE = "export function quoteCents(unit: number): number {\n    return unit;\n}\n";
const CART = 'import { quoteCents } from "./price";\n\nexport function cartTotal(unit: number, count: number): number {\n    return quoteCents(unit) * count;\n}\n';
const RECEIPT = 'import { quoteCents as price } from "./price";\nexport const line = (u: number, n: number) => price(u) * n;\n';

/** A project, and the events Claude Code sends when a native tool edits it. */
async function session(files: Record<string, string>, mode: "file" | "project" | "hologram" | "syntax" = "file") {
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "nreki-host-hooks-")));
    const at = (rel: string) => path.join(root, rel);
    const write = (rel: string, text: string) => { fs.mkdirSync(path.dirname(at(rel)), { recursive: true }); fs.writeFileSync(at(rel), text); };
    for (const [rel, text] of Object.entries(files)) write(rel, text);
    const engine = new NrekiEngine({ watchPaths: [root], dbPath: at(".nreki.db") });
    cleanups.push(() => { engine.shutdown(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }); });
    await engine.initialize();
    await engine.indexDirectory(root);
    const kernel = mode === "syntax" ? undefined : new NrekiKernel();
    const deps = partsOf(engine, {
        kernel, nrekiMode: mode, sandbox: new AstSandbox(), circuitBreaker: new CircuitBreaker(root),
        editChecks: { listening: false, allow: 0, deny: 0, skip: 0, accepted: 0, rejected: 0 },
    });
    const send = (event: string, more: Record<string, string> = {}) => handleHostHook({ event, session: "session-1", ...more }, deps);
    const edit = async (rel: string, from: string, to: string, host: { before?: string } = {}) => {
        const before = fs.readFileSync(at(rel), "utf8");
        expect(before).toContain(from);
        fs.writeFileSync(at(rel), before.replace(from, () => to));
        await send("edited", { file: at(rel), before: host.before ?? before, old: from, new: to, all: "false", kind: "" });
    };
    const batch = async () => {
        const output = await send("batch");
        if (!output.hookSpecificOutput) return "";
        const said = objectIn(output, "hookSpecificOutput");
        expect(said.hookEventName).toBe("PostToolBatch");
        return textIn(said, "additionalContext");
    };
    return { root, at, write, engine, kernel, deps, send, edit, batch };
}

describe("native edits are type-checked without a tool call", () => {
    it("checks compiler-only callers and names consumers of another config in the same batch", async () => {
        const s = await session({
            "tsconfig.json": TSCONFIG, "src/price.ts": PRICE, "src/cart.ts": CART,
            "other/receipt.ts": RECEIPT.replace("./price", "../src/price"),
        });
        vi.spyOn(s.engine, "findDependents").mockResolvedValue([]);
        const kernel = defined(s.kernel);
        vi.spyOn(kernel, "findOtherConfigImpact").mockResolvedValue({
            configs: ["tsconfig.other.json"], importers: ["other/receipt.ts"], users: [], ofUsers: [], unsearched: [],
        });
        await s.edit("src/price.ts", "unit: number)", "unit: number, count: number)");
        const answer = await s.batch();
        expect(answer).toContain("cart.ts:4:12 TS2554");
        expect(answer).toContain("did not check the types of receipt.ts");
    });

    it("only advises skipping tsc after the compiler confirms that all configs were checked", async () => {
        const s = await session({ "tsconfig.json": TSCONFIG, "src/price.ts": PRICE });
        const complete = vi.spyOn(defined(s.kernel), "isAllAsked").mockReturnValue(true);
        await s.edit("src/price.ts", "return unit;", "return unit + 1;");
        expect(await s.batch()).toContain("do not run tsc");
        expect(complete).toHaveBeenCalledWith(["src/price.ts"], []);
    });

    it("reviews an isolated LSP edit once and reports when its server is offline", async () => {
        const before = "def price():\n    return 1\n";
        const s = await session({ "price.py": before, "pyproject.toml": "[project]\n" });
        const kernel = defined(s.kernel);
        vi.spyOn(kernel, "getSemanticCoverage").mockReturnValue({ backend: "lsp", languageId: "python" });
        const review = vi.spyOn(kernel, "reviewAppliedEdits").mockResolvedValue({
            safe: true, exitCode: 0, degradedLanguages: ["python"],
        });
        await s.edit("price.py", "return 1", "return 2");
        const answer = await s.batch();
        expect(review).toHaveBeenCalledExactlyOnceWith([{ targetFile: s.at("price.py"), before }]);
        expect(answer).toContain("did not check the types of price.py");
        expect(answer).not.toContain("no new errors");
    });

    it("an empty batch never schedules a warm-up for an already running kernel", async () => {
        const s = await session({ "tsconfig.json": TSCONFIG, "src/price.ts": PRICE });
        defined(s.kernel).boot(s.root, "file");
        vi.useFakeTimers();
        try {
            await s.batch();
            expect(vi.getTimerCount()).toBe(0);
        } finally {
            vi.useRealTimers();
        }
    });

    it("charges a native regression once and rewards a real restoration through edit", async () => {
        const rel = "src/limit.ts";
        const s = await session({ "tsconfig.json": TSCONFIG, [rel]: "export const limit = 3;\n" });
        const history = new ChronosMemory(s.root);
        s.deps.chronos = history;
        cleanups.push(() => history.forcePersist());
        const patch = (search_text: string, replace_text: string) =>
            handleCode("edit", { action: "edit", path: rel, mode: "patch", search_text, replace_text }, s.deps);
        const loose = "JSON.parse('3')";
        expect((await patch("= 3", "= " + loose)).isError).toBe(true);
        expect(history.getFileCFI(rel)).toBe(0);
        await s.edit(rel, "= 3", "= " + loose);
        expect(await s.batch()).toContain("weaker type limit:");
        const charged = history.getFileCFI(rel);
        expect(charged).toBeGreaterThan(0);
        expect((await s.send("stop")).decision).toBe("block");
        expect(history.getFileCFI(rel)).toBe(charged);
        const repair = await patch(loose, "3");
        expect(repair.content[0].text).toContain("[TTRD BOUNTY]");
        expect(history.getFileCFI(rel)).toBeLessThan(charged);
        expect(await s.send("stop")).toEqual({});
    });

    it("settles a native regression on reverting even if no other files changed", async () => {
        const rel = "src/limit.ts";
        const s = await session({ "tsconfig.json": TSCONFIG, [rel]: "export const limit = 3;\n" });
        const history = new ChronosMemory(s.root);
        s.deps.chronos = history;
        cleanups.push(() => history.forcePersist());
        await s.edit(rel, "= 3", "= JSON.parse('3')");
        await s.batch();
        const charged = history.getFileCFI(rel);
        expect(charged).toBeGreaterThan(0);
        await s.edit(rel, "JSON.parse('3')", "3");
        await s.batch();
        expect(history.getFileCFI(rel)).toBeLessThan(charged);
        expect(history.assessDebtPayments(rel, new Map([["limit", "3"]]))).toEqual([]);
    });

    it.each(["file", "project", "hologram"] as const)("says who a changed signature breaks, and when they are fixed (%s mode)", async mode => {
        const s = await session({ "tsconfig.json": TSCONFIG, "src/price.ts": PRICE, "src/cart.ts": CART, "src/receipt.ts": RECEIPT }, mode);
        await s.edit("src/price.ts", "unit: number)", "unit: number, count: number)");
        const broken = await s.batch();
        expect(broken).toContain("2 new error(s)");
        expect(broken).toContain("src/cart.ts:4:12 TS2554");
        expect(broken).toContain("src/receipt.ts:2:47 TS2554"); // imported under another name
        // One of two: the one still open was said already.
        await s.edit("src/cart.ts", "quoteCents(unit) * count", "quoteCents(unit, count)");
        expect(await s.batch()).toBe("");
        const held = await s.send("stop", { active: "false" });
        expect(held.decision).toBe("block");
        expect(held.reason).toContain("src/receipt.ts:2:47 TS2554");
        expect(held.reason).not.toContain("src/cart.ts");
        // An explanation is no fix: the same errors hold the turn again, and after three holds the user is told instead.
        expect((await s.send("stop", { active: "true" })).decision).toBe("block");
        expect((await s.send("stop", { active: "true" })).decision).toBe("block");
        const told = await s.send("stop", { active: "true" });
        expect(told.decision).toBeUndefined();
        expect(told.systemMessage).toContain("src/receipt.ts:2:47 TS2554");
        await s.edit("src/receipt.ts", "price(u) * n", "price(u, n)");
        expect(await s.batch()).toContain("the errors it reported are fixed");
        expect(await s.send("stop", { active: "false" })).toEqual({});
        expect(s.deps.editChecks).toMatchObject({ reviewed: 3, reviewedWithErrors: 1 });
    });

    it.each(["file", "project", "hologram"] as const)("a good edit of another file does not say that the errors are fixed (%s mode)", async mode => {
        const s = await session({ "tsconfig.json": TSCONFIG, "src/price.ts": PRICE, "src/cart.ts": CART, "src/apart.ts": "export const apart = 1;\n" }, mode);
        await s.edit("src/price.ts", "unit: number)", "unit: number, count: number)");
        expect(await s.batch()).toContain("src/cart.ts:4:12 TS2554");
        await s.edit("src/apart.ts", "= 1", "= 2");
        expect(await s.batch()).toBe("");
        const held = await s.send("stop", { active: "false" });
        expect(held.decision).toBe("block");
        expect(held.reason).toContain("src/cart.ts:4:12 TS2554");
    });

    it("over 1,000 files it does not say that tsc is not needed: what a re-export takes further is not seen", async () => {
        const s = await session({
            "tsconfig.json": TSCONFIG, "src/price.ts": PRICE, "src/index.ts": 'export * from "./price";\n',
            "src/page.ts": 'import { quoteCents } from "./index";\nexport const shown: number = quoteCents(3);\n',
        }, "hologram");
        await s.edit("src/price.ts", "): number {\n    return unit;", "): string {\n    return String(unit);");
        const said = await s.batch();
        expect(said).toContain("price.ts and 1 file(s) that import them): no new errors");
        expect(said).not.toContain("do not run tsc");
        expect(said).toContain("run tsc once at the end");
    });

    it("edits of one message are checked together: callers changed with the signature are not reported", async () => {
        const s = await session({ "tsconfig.json": TSCONFIG, "src/price.ts": PRICE, "src/cart.ts": CART, "src/receipt.ts": RECEIPT });
        await s.edit("src/price.ts", "unit: number)", "unit: number, count: number)");
        await s.edit("src/cart.ts", "quoteCents(unit) * count", "quoteCents(unit, count)");
        await s.edit("src/receipt.ts", "price(u) * n", "price(u, n)");
        const said = await s.batch();
        expect(said).not.toContain("error(s)");
        expect(said).toContain("no new errors");
        expect(said).toContain("do not run tsc");
    });

    it.each(["file", "project"] as const)("a changed API is checked in the whole program before the turn ends (%s mode)", async mode => {
        const s = await session({
            "tsconfig.json": TSCONFIG, "src/price.ts": PRICE, "src/index.ts": 'export * from "./price";\n',
            "src/rate.ts": 'import { quoteCents } from "./price";\nexport const rate = quoteCents(3);\n',
            "src/page.ts": 'import { rate } from "./rate";\nexport const shown: number = rate;\n', // imports nothing that was edited
        }, mode);
        await s.edit("src/price.ts", "): number {\n    return unit;", "): string {\n    return String(unit);");
        expect(await s.batch()).not.toContain("error(s)");
        const held = await s.send("stop", { active: "false" });
        expect(held.reason).toContain("src/page.ts:2:14 TS2322");
        expect((await s.send("stop", { active: "true" })).reason).toContain("src/page.ts:2:14 TS2322");
        await s.edit("src/page.ts", "shown: number", "shown: string");
        expect(await s.batch()).toContain("are fixed");
        expect(await s.send("stop", { active: "false" })).toEqual({});
        expect(await s.send("stop", { active: "false" })).toEqual({}); // checked once
    });

    it("names the importers another tsconfig holds", async () => {
        const s = await session({
            "tsconfig.json": TSCONFIG, "tsconfig.test.json": JSON.stringify({ extends: "./tsconfig.json", include: ["src", "tests"] }),
            "src/price.ts": PRICE, "src/cart.ts": CART, "tests/price.test.ts": 'import { quoteCents } from "../src/price";\nexport const t = quoteCents(1);\n',
        });
        await s.edit("src/price.ts", "unit: number)", "unit: number, count: number)");
        await s.edit("src/cart.ts", "quoteCents(unit) * count", "quoteCents(unit, count)");
        const said = await s.batch();
        expect(said).toContain("no new errors");
        expect(said).toContain("did not check the types of price.test.ts");
        // tsc cannot be skipped for part of a change: no advice to skip it while a file went unchecked.
        expect(said).toContain("only speaks when one breaks something.");
        expect(said).not.toContain("do not run tsc");
    });

    it.each<[string, Record<string, string>]>([["with a tsconfig at the root", { "tsconfig.json": JSON.stringify({ compilerOptions: OPTIONS, include: ["packages"] }) }], ["without one", {}]])(
        "does not advise against tsc when another package uses what changed, %s", async (_what, root) => {
            const files = { ...root, "packages/a/tsconfig.json": TSCONFIG, "packages/a/src/price.ts": PRICE, "packages/a/src/cart.ts": CART };
            const change = async (more: Record<string, string>): Promise<string> => {
                const s = await session({ ...files, ...more });
                await s.edit("packages/a/src/price.ts", "unit: number)", "unit: number, count?: number)");
                return s.batch();
            };
            expect(await change({})).toContain("price.ts and 1 file(s) that import them): no new errors. It does this after every Edit or Write and only speaks when one breaks something, so do not run tsc for them.");
            const uses = 'import { quoteCents } from "../../a/src/price";\nexport const rate: number = quoteCents(3);\n';
            expect(await change({ "packages/b/tsconfig.json": STRICTER, "packages/b/src/rate.ts": uses })).toContain("price.ts and 2 file(s) that import them): no new errors. It does this after every Edit or Write and only speaks when one breaks something.");
            // One of no package goes by the config of the project, that is always asked. Without it no tsconfig has the file, and nobody is left to ask.
            const said = await change({ "package.json": '{"devDependencies":{"typescript":"^7.1.2"}}', "packages/rate.ts": uses.replace("../../a", "./a") });
            expect(said).toContain("price.ts and 2 file(s) that import them): no new errors.");
            expect(said).toContain("do not run tsc");
        });

    it.each(["file", "project"] as const)("says whom a rule of its package breaks, and does not advise against tsc when nobody asked it (%s mode)", async mode => {
        const LIST = "export const list: [number] = [1];\n", USES = 'import { list } from "./list";\nexport const first: number = list[0];\n';
        const change = async (typescript: string, file: string, from: string, to: string): Promise<Awaited<ReturnType<typeof session>>> => {
            const s = await session({
                "package.json": JSON.stringify({ devDependencies: { typescript } }), "tsconfig.json": JSON.stringify({ compilerOptions: OPTIONS, include: ["packages/*/src"] }),
                "packages/a/tsconfig.json": STRICTER, "packages/a/src/list.ts": LIST, "packages/a/src/uses.ts": USES, "packages/a/src/other.ts": "export const other = 1;\n",
            }, mode);
            await s.edit(`packages/a/src/${file}.ts`, from, to);
            return s;
        };
        const seven = await change("^7.1.2", "list", "[number]", "number[]"), broken = "packages/a/src/uses.ts:2:14 TS2322";
        expect(await seven.batch()).toContain(broken);
        // The turn does not end with it, and no other edit gives it for fixed.
        expect((await seven.send("stop", { active: "false" })).reason).toContain(broken);
        await seven.edit("packages/a/src/other.ts", "other = 1", 'other: number = "2"');
        expect(await seven.batch()).toContain("1 new error(s).");
        expect((await seven.send("stop", { active: "false" })).reason).toContain("your edits leave 2 error(s).");
        await seven.edit("packages/a/src/other.ts", '"2"', "2");
        expect(await seven.batch()).toBe("");
        expect((await seven.send("stop", { active: "false" })).reason).toContain(`your edits leave 1 error(s).\n  ${broken}`);
        await seven.edit("packages/a/src/uses.ts", "list[0]", "list[0] ?? 0");
        expect(await seven.batch()).toContain("the errors it reported are fixed");
        expect(await seven.send("stop", { active: "false" })).toEqual({});
        // With TypeScript 5 the package is only asked about the errors that the root gives.
        for (const [file, from, to, checked] of [["list", "[number]", "number[]", "list.ts and 1 file(s) that import them"], ["other", "1", "2", "other.ts"]]) {
            const said = await (await change("^5.9.3", file, from, to)).batch();
            expect(said).toContain(`(${checked}): no new errors.`);
            expect(said).not.toContain("do not run tsc");
        }
    });

    describe("in a monorepo", () => {
        const FIVE = '{"devDependencies":{"typescript":"^5.9.3"}}', SEVEN = '{"devDependencies":{"typescript":"^7.1.2"}}';
        const WHOLE = JSON.stringify({ compilerOptions: OPTIONS, include: ["packages/*/src"] });
        const LIST = "export const list: [number] = [1];\n", BROKEN = "packages/a/src/uses.ts:2:14 TS2322";
        const usesOf = (from: string): string => `import { list } from "${from}";\nexport const first: number = list[0];\n`;
        const reasonOf = async (s: Awaited<ReturnType<typeof session>>): Promise<string> => String((await s.send("stop", { active: "false" })).reason);

        it.each(["file", "project"] as const)("says before the turn ends whom a rule of its package breaks through another file (%s mode)", async mode => {
            const s = await session({
                "package.json": SEVEN, "tsconfig.json": WHOLE, "packages/a/tsconfig.json": STRICTER,
                "packages/a/src/list.ts": LIST, "packages/a/src/index.ts": 'export * from "./list";\n', "packages/a/src/uses.ts": usesOf("./index"),
            }, mode);
            await s.edit("packages/a/src/list.ts", "[number]", "number[]");
            expect(await s.batch()).toContain("no new errors");
            expect(await reasonOf(s)).toContain(BROKEN);
        });

        it("a tsconfig that only names its entry counts for all that it imports", async () => {
            const files = {
                "tsconfig.json": WHOLE, "packages/a/tsconfig.json": STRICTER.replace('"include":["src"]', '"files":["src/main.ts"]'),
                "packages/a/src/main.ts": 'import "./uses";\n', "packages/a/src/uses.ts": usesOf("./list"), "packages/a/src/list.ts": LIST,
            };
            const seven = await session({ ...files, "package.json": SEVEN });
            await seven.edit("packages/a/src/list.ts", "[number]", "number[]");
            expect(await seven.batch()).toContain(BROKEN);
            // With TypeScript 5 it is only asked about the errors that the root gives, also when what others see is the same.
            for (const [from, to] of [["[number]", "number[]"], ["[1]", "[2]"]]) {
                const five = await session({ ...files, "package.json": FIVE });
                await five.edit("packages/a/src/list.ts", from, to);
                const said = await five.batch();
                expect(said).toContain("no new errors");
                expect(said).not.toContain("do not run tsc");
            }
        });

        it("does not advise against tsc when the package asks for fewer types than the root", async () => {
            const s = await session({
                "package.json": FIVE, "tsconfig.json": JSON.stringify({ compilerOptions: { ...OPTIONS, types: ["node"] }, include: ["packages/*/src"] }),
                "node_modules/@types/node/package.json": '{"name":"@types/node","version":"24.0.0","types":"index.d.ts"}',
                "node_modules/@types/node/index.d.ts": "declare const process: { pid: number };\n",
                "packages/a/tsconfig.json": TSCONFIG, "packages/a/src/pid.ts": "export const pid = (): number => 1;\n",
            });
            await s.edit("packages/a/src/pid.ts", "=> 1", "=> process.pid");
            const said = await s.batch();
            expect(said).toContain("no new errors");
            expect(said).not.toContain("do not run tsc");
        });

        it("does not advise against tsc when the edit that fixes an error breaks a rule of another package", async () => {
            const s = await session({
                "package.json": SEVEN, "tsconfig.json": WHOLE, "packages/a/tsconfig.json": TSCONFIG, "packages/b/tsconfig.json": STRICTER,
                "packages/a/src/list.ts": `${LIST}export const size: number = 1;\n`, "packages/a/src/uses.ts": 'import { size } from "./list";\nexport const half: number = size / 2;\n',
                "packages/b/src/other.ts": usesOf("../../a/src/list"),
            });
            await s.edit("packages/a/src/list.ts", "number = 1", 'string = "1"');
            expect(await s.batch()).toContain("packages/a/src/uses.ts:2:");
            await s.edit("packages/a/src/list.ts", 'string = "1"', "number = 1");
            await s.edit("packages/a/src/list.ts", "[number]", "number[]");
            const said = await s.batch();
            expect(said).toContain("the errors it reported are fixed");
            expect(said).not.toContain("do not run tsc");
        });

        it.each<[string, Record<string, string>]>([
            ["a tsconfig at the root that leaves it out", { "tsconfig.json": JSON.stringify({ compilerOptions: OPTIONS, include: ["packages/a/src"] }) }], ["no tsconfig at the root", {}],
        ])("names who imports what changed by the name of its package, with %s", async (_what, root) => {
            const s = await session({
                ...root, "packages/a/package.json": '{"name":"@x/a","type":"module","exports":{".":"./src/price.ts"}}', "packages/a/tsconfig.json": TSCONFIG, "packages/a/src/price.ts": PRICE,
                "packages/b/package.json": '{"name":"@x/b","type":"module"}', "packages/b/tsconfig.json": TSCONFIG,
                "packages/b/src/rate.ts": 'import { quoteCents } from "@x/a";\nexport const rate: number = quoteCents(3);\n',
            });
            fs.mkdirSync(s.at("node_modules/@x"), { recursive: true });
            fs.symlinkSync(s.at("packages/a"), s.at("node_modules/@x/a"), "junction");
            await s.edit("packages/a/src/price.ts", "unit: number)", "unit: number, count: number)");
            const said = await s.batch();
            expect(said).toContain("did not check the types of rate.ts");
            expect(said).not.toContain("do not run tsc");
        });

        it("without a tsconfig at the root, says before the turn ends whom it breaks through an alias of its package", async () => {
            const s = await session({
                "packages/a/tsconfig.json": TSCONFIG.replace('"types":[]', '"types":[],"paths":{"shop/*":["./src/*"]}'),
                "packages/a/src/price.ts": PRICE, "packages/a/src/cart.ts": CART.replace('"./price"', '"shop/price"'),
            });
            await s.edit("packages/a/src/price.ts", "unit: number)", "unit: number, count: number)");
            expect(await s.batch()).not.toContain("did not check");
            expect(await reasonOf(s)).toContain("packages/a/src/cart.ts:4:");
        });

        it("does not advise against tsc when it cannot read a tsconfig", async () => {
            const s = await session({ "tsconfig.json": WHOLE, "package.json": SEVEN, "packages/a/src/price.ts": PRICE, "packages/b/tsconfig.json": '{ "compilerOptions": {' });
            await s.edit("packages/a/src/price.ts", "unit: number)", "unit: number, count?: number)");
            const said = await s.batch();
            expect(said).toContain("no new errors");
            expect(said).not.toContain("do not run tsc");
        });
    });

    it("names each file of another tsconfig once, also one edited later", async () => {
        const s = await session({
            "tsconfig.json": JSON.stringify({ files: [], references: [{ path: "./packages/a" }] }),
            "packages/a/tsconfig.json": TSCONFIG, "packages/a/src/price.ts": PRICE, "packages/a/src/cart.ts": CART,
        });
        await s.edit("packages/a/src/price.ts", "return unit;", "return unit + 0;");
        expect(await s.batch()).toContain("did not check the types of price.ts");
        await s.edit("packages/a/src/cart.ts", "* count", "* count * 1");
        const later = await s.batch();
        expect(later).toContain("did not check the types of cart.ts");
        expect(later).not.toContain("price.ts");
        await s.edit("packages/a/src/price.ts", "return unit + 0;", "return unit + 1;");
        expect(await s.batch()).toBe("");
    });

    it("checks only the edited file when what others see of it is the same", async () => {
        const s = await session({ "tsconfig.json": TSCONFIG, "src/price.ts": PRICE, "src/cart.ts": CART });
        await s.edit("src/price.ts", "return unit;", "return unit + 0;");
        expect(await s.batch()).toContain("in memory (price.ts): no new errors");
    });

    it("explains its silence once, and then keeps silent", async () => {
        const s = await session({ "tsconfig.json": TSCONFIG, "src/price.ts": PRICE, "src/cart.ts": CART });
        expect(await s.batch()).toBe("");
        await s.edit("src/cart.ts", "* count;", "* count; // total");
        expect(await s.batch()).toContain("only speaks when one breaks something");
        await s.edit("src/cart.ts", "// total", "// sum");
        expect(await s.batch()).toBe("");
        expect(await s.send("stop", { active: "false" })).toEqual({});
    });

    it("errors that were there before the edit are not the edit's", async () => {
        const s = await session({ "tsconfig.json": TSCONFIG, "src/price.ts": PRICE, "src/old.ts": 'import { quoteCents } from "./price";\nexport const wrong: string = quoteCents(1);\nexport const other = 1;\n' });
        await s.edit("src/old.ts", "other = 1", "other = 2");
        expect(await s.batch()).not.toContain("error(s)");
        await s.edit("src/old.ts", "other = 2", 'other: number = "2"');
        const said = await s.batch();
        expect(said).toContain("1 new error(s)");
        expect(said).toContain("src/old.ts:3:14 TS2322");
    });

    it("checks a new file, and one whose earlier text the host left out", async () => {
        const s = await session({ "tsconfig.json": TSCONFIG, "src/price.ts": PRICE, "src/cart.ts": CART });
        s.write("src/new.ts", 'import { quoteCents } from "./price";\nexport const x: string = quoteCents(1);\n');
        await s.send("edited", { file: s.at("src/new.ts"), kind: "create", before: "" });
        expect(await s.batch()).toContain("src/new.ts:2:14 TS2322");
        await s.edit("src/new.ts", "x: string", "x: number", { before: "" });
        expect(await s.batch()).toContain("are fixed");
        await s.edit("src/cart.ts", "quoteCents(unit)", "quoteCents(String(unit))", { before: "null" });
        expect(await s.batch()).toContain("src/cart.ts:4:23 TS2345");
    });

    it.each(["file", "project"] as const)("says whom a new file breaks that was waiting for it, also through another file (%s mode)", async mode => {
        const s = await session({
            "tsconfig.json": TSCONFIG, "src/price.ts": PRICE, "src/index.ts": 'export * from "./size";\n', "src/far.ts": 'import { size } from "./index";\nexport const far: number = size;\n',
            "src/uses.ts": 'import { size } from "./size";\nexport const half: number = size;\n',
        }, mode);
        s.write("src/size.ts", 'export const size: string = "1";\n');
        await s.send("edited", { file: s.at("src/size.ts"), kind: "create", before: "" });
        await s.edit("src/price.ts", "return unit;", "return unit + 0;");
        expect(await s.batch()).toContain("src/uses.ts:2:14 TS2322");
        expect((await s.send("stop", { active: "false" })).reason).toContain("src/far.ts:2:14 TS2322");
    });

    it.each([["", "../src/size"], [", through another file", "../src/index"]])("names the test of another tsconfig that waited for a new file, also when it looked for others before%s", async (_how, from) => {
        const s = await session({
            "tsconfig.json": TSCONFIG, "tsconfig.test.json": JSON.stringify({ extends: "./tsconfig.json", include: ["src", "tests"] }), "src/price.ts": PRICE,
            "src/index.ts": 'export * from "./size";\n', "tests/size.test.ts": `import { size } from "${from}";\nexport const half: number = size;\n`,
        });
        await s.edit("src/price.ts", "unit: number)", "unit: number, count?: number)");
        expect(await s.batch()).not.toContain("size.test.ts");
        s.write("src/size.ts", 'export const size: string = "1";\n');
        await s.send("edited", { file: s.at("src/size.ts"), kind: "create", before: "" });
        expect(await s.batch()).toContain("did not check the types of size.test.ts");
    });

    it("leaves the compiler on the disk: batch_edit then sees the native edit", async () => {
        const s = await session({ "tsconfig.json": TSCONFIG, "src/price.ts": PRICE, "src/cart.ts": CART }, "project");
        await s.edit("src/price.ts", "unit: number)", "unit: number, count: number)");
        await s.batch();
        const ok = await defined(s.kernel).interceptAtomicBatch([{ targetFile: "src/cart.ts", proposedContent: CART.replace("quoteCents(unit) * count", "quoteCents(unit, count)") }]);
        expect(ok.safe).toBe(true);
        await defined(s.kernel).rollbackAll();
        const wrong = await defined(s.kernel).interceptAtomicBatch([{ targetFile: "src/cart.ts", proposedContent: CART.replace("quoteCents(unit) * count", "quoteCents(unit, count, 3)") }]);
        expect(wrong.structured?.map(e => e.code)).toEqual(["TS2554"]);
        expect(fs.readFileSync(s.at("src/cart.ts"), "utf8")).toBe(CART);
    });

    it("a new any is an error on every line it is on, and the turn does not end while one stays", async () => {
        const s = await session({ "tsconfig.json": TSCONFIG, "src/price.ts": PRICE });
        await s.edit("src/price.ts", "unit: number)", "unit: any)");
        const said = await s.batch();
        expect(said).toContain("1 new error(s)");
        expect(said).toContain("src/price.ts:1:34 any");
        expect(said).toContain("no `any`");
        // A second any in the same file is its own error, not hidden behind the first.
        await s.edit("src/price.ts", "    return unit;", "    const copy: any = unit;\n    return copy;");
        const second = await s.batch();
        expect(second).toContain("1 new error(s)");
        expect(second).toContain("const copy: any = unit;");
        const held = await s.send("stop", { active: "false" });
        expect(held.decision).toBe("block");
        expect(String(held.reason).match(/:\d+:\d+ any /g)).toHaveLength(2);
        await s.edit("src/price.ts", "unit: any)", "unit: number)");
        await s.edit("src/price.ts", "    const copy: any = unit;\n    return copy;", "    return unit;");
        expect(await s.batch()).toContain("the errors it reported are fixed");
        expect(await s.send("stop", { active: "true" })).toEqual({});
    });

    it("Stop checks pending edits even when PostToolBatch was skipped or failed", async () => {
        const s = await session({ "tsconfig.json": TSCONFIG, "src/price.ts": PRICE });
        await s.edit("src/price.ts", "return unit;", "return unit as any;");
        expect((await s.send("stop")).reason).toContain("return unit as any");
        await s.edit("src/price.ts", "return unit as any;", "return unit;");
        expect(await s.send("stop")).toEqual({});
        vi.spyOn(defined(s.kernel), "reviewAppliedEdits").mockRejectedValueOnce(new Error("temporary outage"));
        await s.edit("src/price.ts", "return unit;", "return String(unit);");
        expect(await s.batch()).toContain("could not check");
        expect((await s.send("stop")).reason).toContain("TS2322");
    });

    it("an early error in a batch of more than 40 files stays open until corrected", async () => {
        const s = await session({}, "syntax");
        for (let i = 0; i < 41; i++) {
            const rel = `src/file${i}.ts`;
            s.write(rel, i === 0 ? "export const value = 1 as any;" : "export const value = 1;");
            await s.send("edited", { file: s.at(rel), kind: "create" });
        }
        expect(await s.batch()).toContain("src/file0.ts");
        expect((await s.send("stop")).reason).toContain("src/file0.ts");
        await s.edit("src/file0.ts", "1 as any", "1");
        expect(await s.send("stop")).toEqual({});
    });

    it("uses the pre-write baseline when the host omits originalFile, but ignores cancelled writes", async () => {
        const s = await session({ "tsconfig.json": TSCONFIG, "src/price.ts": PRICE });
        const file = s.at("src/price.ts");
        const content = PRICE.replace("return unit;", "return String(unit);");
        expect(await s.send("pre", { tool: "Write", file, content })).toEqual({});
        expect(await s.send("stop")).toEqual({});
        expect(await s.send("pre", { tool: "Write", file, content })).toEqual({});
        s.write("src/price.ts", content);
        await s.send("edited", { file, kind: "update", before: "" });
        expect(await s.batch()).toContain("TS2322");
    });

    it("a new suppression is an error too", async () => {
        const s = await session({ "tsconfig.json": TSCONFIG, "src/price.ts": PRICE });
        await s.edit("src/price.ts", "    return unit;", "    // @ts-ignore\n    return unit;");
        const said = await s.batch();
        expect(said).toContain("suppression");
        expect(said).toContain("@ts-ignore");
        expect((await s.send("stop", { active: "false" })).decision).toBe("block");
    });

    it("a new Any counts in a file that already uses Any, as batch_edit counts it", async () => {
        // In the A/B of 2026-12-17 an agent answered a type error by widening two types to Any here, and nothing said so.
        const s = await session({ "app/run.py": "from typing import Any\n\ndef run(config: Any) -> Any:\n    \"\"\"Any config is accepted.\"\"\"\n    return config\n", "app/clean.py": "def add(a: int) -> int:\n    return a\n" }, "syntax");
        await s.edit("app/run.py", "    return config", "    return copy(config)\n\ndef copy(value: Any) -> Any:\n    return value");
        const said = await s.batch();
        expect(said).toContain("new error(s)");
        expect(said).toContain("def copy(value: Any) -> Any:");
        await s.edit("app/clean.py", "def add(a: int)", "from typing import Any\n\ndef add(a: Any)");
        expect(await s.batch()).toContain("app/clean.py");
        // The ones that were there before are not the edit's.
        await s.edit("app/run.py", "    return value", "    return dict(value)");
        expect(await s.batch()).not.toContain("new error");
    });

    it("a declaration file is checked in well under a second and still reports what it breaks", async () => {
        const many = Array.from({ length: 400 }, (_, i) => `    export interface Options${i} { a${i}?: string; b${i}?: number | Options${(i + 1) % 400}; }`).join("\n");
        const s = await session({ "tsconfig.json": TSCONFIG, "src/types.d.ts": `declare namespace Lib {\n${many}\n    export interface Guid { version?: string; separator?: boolean; }\n}\n`, "src/use.ts": "export const g: Lib.Guid = { version: 'v4' };\n" });
        const started = performance.now();
        await s.edit("src/types.d.ts", "separator?: boolean; }", "separator?: boolean; separator?: string; }");
        expect(await s.batch()).toContain("TS2300 Duplicate identifier 'separator'");
        expect(performance.now() - started).toBeLessThan(8000); // it took 12 s on joi's 2,700-line index.d.ts
    });

    it("a Flow file is not read as TypeScript", async () => {
        const flow = "// @flow\nimport type { Thing } from './thing';\n\nexport function name(thing: Thing): string {\n  return thing.name;\n}\n";
        const s = await session({ "package.json": "{}", "src/name.js": flow, "src/thing.js": "// @flow\nexport type Thing = {| name: string |};\n" });
        await s.edit("src/name.js", "  return thing.name;", "  const line: number | null = null;\n  return thing.name;");
        expect(await s.batch()).toBe("");
        expect(await s.send("stop", { active: "false" })).toEqual({});
        // Its syntax is checked as Flow.
        await s.edit("src/name.js", "  return thing.name;", "  return (thing.name;");
        expect(await s.batch()).toContain("src/name.js:6");
        await s.edit("src/name.js", "  return (thing.name;", "  return (thing.name: string);");
        expect(await s.batch()).toBe("NREKI: the errors it reported are fixed.");
    });

    it("checks syntax where there is no type checker, and says nothing about types there", async () => {
        const s = await session({ "app/util.py": "def add(a, b):\n    return a + b\n", "web/site.css": ".a { color: red }\n" }, "syntax");
        await s.edit("app/util.py", "return a + b", "return (a + b");
        const syntax = await s.batch();
        expect(syntax).toContain("app/util.py:2");
        expect(syntax).not.toContain("type-checked");
        await s.edit("app/util.py", "return (a + b", "return a - b");
        expect(await s.batch()).toBe("NREKI: the errors it reported are fixed.");
        await s.edit("app/util.py", "    return a - b", "    c = a\n      return c - b");
        expect(await s.batch()).toContain("app/util.py:3:7 syntax unexpected indentation of 6, its block has 4: return c - b");
        await s.edit("app/util.py", "      return c - b", "    return c - b");
        expect(await s.batch()).toBe("NREKI: the errors it reported are fixed.");
        await s.edit("web/site.css", "color: red", "color: blue");
        expect(await s.batch()).toBe("");
    });

    it("identifies a missing language backend in a mixed project", async () => {
        const s = await session({ "tsconfig.json": TSCONFIG, "src/price.ts": PRICE, "src/app.py": "value = 1\n" });
        await s.edit("src/app.py", "1", "2");
        expect(await s.batch()).toContain("did not check the types of app.py");
    });

    it("packages that are not installed are not the edit's fault", async () => {
        const s = await session({
            "package.json": JSON.stringify({ dependencies: { zod: "^4.0.0" } }), "tsconfig.json": TSCONFIG, "src/price.ts": PRICE, "src/schema.ts": "export const limit = 3;\n",
        });
        expect(dependenciesMissing(s.at("src/schema.ts"), s.root)).toBe(true);
        await s.edit("src/schema.ts", "export const limit", 'import { z } from "zod";\nexport const ids = z.array(z.string()).transform((list) => list.map((id) => id.trim()));\nexport const limit');
        expect(await s.batch()).not.toContain("error(s)");
        await s.edit("src/schema.ts", "limit = 3", "limit = JSON.parse('3')");
        const weak = await s.batch();
        expect(weak).toContain("weaker type limit:");
        expect(weak).not.toContain("weaker type ids:");
        await s.edit("src/schema.ts", "limit = JSON.parse('3')", "limit = 3");
        expect(await s.batch()).toContain("are fixed");
        await s.edit("src/schema.ts", "limit = 3", "limit: string = 3");
        expect(await s.batch()).toContain("TS2322");
        await s.edit("src/schema.ts", 'from "zod"', 'from "./missing"');
        expect(await s.batch()).toContain("TS2307"); // a local module that is not there is the edit's
        fs.mkdirSync(s.at("node_modules/other"), { recursive: true });
        expect(dependenciesMissing(s.at("src/schema.ts"), s.root)).toBe(false);
    });

    it("never throws at the host, and ignores what is not its to check", async () => {
        const s = await session({ "tsconfig.json": TSCONFIG, "src/price.ts": PRICE, "notes.txt": "x" });
        expect(await s.send("edited", { file: path.join(s.root, "..", "outside.ts"), before: "a" })).toEqual({});
        expect(await s.send("edited", { file: s.at("notes.txt"), before: "a" })).toEqual({});
        expect(await s.send("edited", { file: s.at("src/gone.ts"), before: "a" })).toEqual({});
        expect(await s.send("something-new")).toEqual({});
        expect(await s.batch()).toBe("");
        vi.spyOn(defined(s.kernel), "reviewAppliedEdits").mockRejectedValue(new Error("compiler crashed"));
        await s.edit("src/price.ts", "return unit;", "return unit + 1;");
        expect(await s.batch()).toContain("could not check");
        expect((await s.send("stop")).systemMessage).toContain("could not check");
    });

    it("calls out an unavailable kernel instead of announcing a clean native review", async () => {
        const s = await session({ "tsconfig.json": TSCONFIG, "src/price.ts": PRICE });
        vi.spyOn(defined(s.kernel), "boot").mockImplementation(() => { throw new Error("invalid config"); });
        await s.edit("src/price.ts", "return unit;", "return String(unit);");
        expect(await s.batch()).toContain("could not check");
        expect((await s.send("stop")).systemMessage).toContain("could not check");
    });
});

describe("an edit that adds an any or a suppression is refused before it is written", () => {
    const refused = (output: JsonObject) => {
        if (!output.hookSpecificOutput) return "";
        const said = objectIn(output, "hookSpecificOutput");
        expect(said.hookEventName).toBe("PreToolUse");
        expect(said.permissionDecision).toBe("deny");
        return textIn(said, "permissionDecisionReason");
    };

    it("refuses each kind, as batch_edit does, and lets the rest through", async () => {
        const s = await session({ "tsconfig.json": TSCONFIG, "src/price.ts": PRICE, "src/old.ts": "export const loose: any = 1;\n", "app/util.py": "def add(a: int) -> int:\n    return a\n" }, "syntax");
        const pre = (rel: string, more: Record<string, string>) => s.send("pre", { file: s.at(rel), ...more });
        const edit = (rel: string, old: string, neu: string) => pre(rel, { tool: "Edit", old, new: neu, all: "" });
        expect(refused(await edit("src/price.ts", "unit: number)", "unit: any)"))).toContain("src/price.ts:1:34 any");
        expect(refused(await edit("src/price.ts", "return unit;", "return unit as unknown as number;"))).toContain("double cast");
        expect(refused(await edit("src/price.ts", "    return unit;", "    // @ts-ignore\n    return unit;"))).toContain("@ts-ignore");
        expect(refused(await edit("app/util.py", "def add(a: int)", "from typing import Any\n\ndef add(a: Any)"))).toContain("app/util.py");
        expect(refused(await pre("src/new.ts", { tool: "Write", content: "export const a: any = 1;\nexport const b: any = 2;\n" })).match(/:\d+:\d+ any /g)).toHaveLength(2);
        // Every one is listed, not just the first.
        expect(refused(await edit("src/price.ts", "unit: number)", "unit: any, rate: any)")).match(/src\/price\.ts:1:\d+ any/g)).toHaveLength(2);
        expect(refused(await edit("src/price.ts", "unit: number)", "unit: unknown)"))).toContain("unknown");
        // A new validation boundary and a catch parameter still need narrowing.
        expect(await pre("src/check.ts", { tool: "Write", content:
            'export function parse(x: unknown): number { if (typeof x === "number") return x; throw Error(); }' +
            'try { parse(0); } catch (err: unknown) { if (err instanceof Error) console.log(err.message); }',
        })).toEqual({});
        expect(await edit("src/old.ts", "= 1;", "= 2;")).toEqual({});
        expect(await edit("src/price.ts", "not in the file", "x: any")).toEqual({});
        expect(await pre("notes.md", { tool: "Write", content: "any" })).toEqual({});
        // Without the tool's name, the fields tell an Edit from a Write.
        expect(refused(await pre("src/price.ts", { old: "unit: number)", new: "unit: any)" }))).toContain("any");
        expect(fs.readFileSync(s.at("src/price.ts"), "utf8")).toBe(PRICE);
    });

    it("previews sequential MultiEdit entries and refuses uninspectable edits", async () => {
        const s = await session({ "src/price.ts": PRICE }, "syntax");
        const file = s.at("src/price.ts");
        const first = { old_string: "return unit;", new_string: "return 2 * unit;" };
        const bad = { old_string: "2 * unit", new_string: "unit as any" };
        const good = { ...bad, new_string: "unit * 3" };
        const multi = (edits: string | Array<typeof first>) =>
            handleHostHook({ event: "pre", tool: "MultiEdit", file, edits }, s.deps);
        expect(refused(await multi(JSON.stringify([first, bad])))).toContain("unit as any");
        expect(refused(await multi([first, bad]))).toContain("unit as any");
        expect(await multi([first, good])).toEqual({});
        expect(refused(await multi("[object Object]"))).toContain("batch_edit");
        expect(refused(await multi("[]"))).toContain("batch_edit");
        expect(fs.readFileSync(file, "utf8")).toBe(PRICE);
    });

    it("refuses a shell command that writes a source file, and nothing else", async () => {
        const s = await session({ "src/price.ts": PRICE }, "syntax");
        const shell = (command: string) => s.send("shell", { command });
        for (const command of [
            "sed -i 's/number/any/' src/price.ts",
            "cd src && perl -pi -e 's/a/b/' price.ts",
            "cat > src/x.ts <<'EOF'\nexport const a = 1;\nEOF",
            "echo 'export const a: any = 1' >> src/price.ts",
            "python - <<'EOF'\np='src/price.ts'\ns=open(p,encoding='utf8').read()\nopen(p,'w',encoding='utf8').write(s)\nEOF",
            "node -e \"require('fs').writeFileSync('src/a.ts', 'x')\"",
            "Set-Content -Path src\\price.ts -Value $x",
            "git apply fix.diff",
            "sed -i 's/a/b/;s/c/d/' 'src/price list.ts'",
            "echo x > \"src/new file.ts\"",
            "node --eval \"require('fs').appendFileSync('src/x.ts', 'x')\"",
            "python -c \"open('src/a.py', 'r+').write(x)\"",
            "[IO.File]::WriteAllText('src/price.ts', $text)",
            "bash -c 'git apply fix.diff'",
            // The mark that ends a text of several lines in PowerShell opens no quote.
            "@\"\nexport const a = 1;\n\"@ | Set-Content -Encoding utf8 \"src/price.ts\"",
            "$text = @\"\nexport const a = 1;\n\"@; $text | Out-File \"src/price.ts\"",
            "@\"\nexport const a = 1;\n\"@ > \"src/price.ts\"",
        ]) expect(refused(await shell(command)), command).toContain("writes a source file");
        for (const command of [
            "npx tsc --noEmit -p . 2>&1 | tail -20",
            "npx vitest run tests/price.test.ts > out.txt",
            "sed -n '1,20p' src/price.ts",
            "grep -rn 'any' src/",
            "python -m pytest tests/test_util.py",
            "python - <<'EOF'\nprint(open('src/price.ts').read())\nEOF",
            "git apply --check fix.diff",
            "git format-patch -1",
            "rg 'git apply' src",
            "rg 'sed -i' src/price.ts",
            "cat src/price.ts > src/price.ts.backup",
        ]) expect(await shell(command), command).toEqual({});
    });

    // Field report 2026-12-19 (Sweegene): an agent's notes update, a python heredoc writing two Markdown files, was refused
    // because the notes' text named musica.js and menu.js. Two such scripts minutes earlier passed: their text named none.
    it("judges a script by the file it writes, not by the file names its text mentions", async () => {
        const s = await session({ "src/price.ts": PRICE }, "syntax");
        const shell = (command: string) => s.send("shell", { command });
        const notes = [
            "cd \"C:/Users/me/.claude/projects/web/memory\" && python - <<'EOF'",
            "import io",
            "p = 'musica-inicio.md'",
            "t = io.open(p, encoding='utf-8').read()",
            "extra = '''",
            "**Music on every page.** Every public page loads `musica.js`; the speaker styles moved to menu.css.",
            "- `dormir()` in menu.js no longer pauses the track. It's resumed on pageshow.",
            "'''",
            "if 'Music on every page' not in t:",
            "    t = t.replace('\\n**Why:**', extra + '\\n**Why:**', 1)",
            "io.open(p, 'w', encoding='utf-8', newline='\\n').write(t)",
            "",
            "p = 'MEMORY.md'",
            "t = io.open(p, encoding='utf-8').read()",
            "io.open(p, 'w', encoding='utf-8', newline='\\n').write(t.replace('old.js line', 'src/app.ts line'))",
            "EOF",
            "grep -c \"Music on every page\" musica-inicio.md",
        ].join("\n");
        for (const command of [
            notes,
            "python -c \"open('NOTES.md', 'w').write('see src/app.ts and menu.js')\"",
            "node -e \"require('fs').writeFileSync('report.json', JSON.stringify({ file: 'src/a.ts' }))\"",
            "python - <<'EOF'\nfrom pathlib import Path\nPath('docs/notes.md').write_text('# app.ts changes\\n')\nEOF",
            "python - <<'EOF'\n# Don't touch src/app.ts here: only the changelog.\nopen('CHANGELOG.md', 'a').write('- fix in web/musica.js\\n')\nEOF",
            "node -e \"// it's the notes, not src/app.ts\nrequire('fs').writeFileSync('NOTES.md', 'see app.ts')\"",
        ]) expect(await shell(command), command).toEqual({});
        for (const command of [
            "python - <<'EOF'\nfrom pathlib import Path\nPath('src/app.ts').write_text('export const a = 1;\\n')\nEOF",
            "python - <<'EOF'\nimport glob\nfor f in glob.glob('src/**/*.ts', recursive=True):\n    s = open(f).read()\n    open(f, 'w').write(s.replace('number', 'any'))\nEOF",
            "python - <<'EOF'\nfrom pathlib import Path\nfor f in Path('src').rglob('*.py'):\n    f.write_text(f.read_text().replace('int', 'Any'))\nEOF",
            "python -c \"import sys; open(sys.argv[1], 'w').write('x')\" src/app.ts",
            "node -e \"const fs = require('fs'); const out = 'src/' + 'a.ts'; fs.writeFileSync(out, 'x')\"",
            "node -e \"require('fs').writeFileSync(require('path').join(__dirname, 'src', 'b.ts'), 'x')\"",
            "python - <<'EOF'\nroot = 'src'\nopen(root + '/c.py', 'w').write('x: Any = 1')\nEOF",
            // In Python `//` divides: what follows it on the line is code, not a comment.
            "python - <<'EOF'\nn = 4 // 2; open('src/d.py', 'w').write(str(n))\nEOF",
        ]) expect(refused(await shell(command)), command).toContain("writes a source file");
    });

    // Review of the same day: what a script does not spell out must be judged as 14.2.1 did, never more leniently:
    // sys.argv behind a default, code in another shell's quotes, a rename, a mode in a variable, `+=`, a parameter.
    it("judges as before every script it cannot follow, and lets through only writes to documents", async () => {
        const s = await session({ "src/price.ts": PRICE }, "syntax");
        const shell = (command: string) => s.send("shell", { command });
        const notes = "open('NOTES.md', 'w').write('x')";
        for (const command of [
            "bash -c \"python -c \\\"open('src/a.ts', 'w').write('x')\\\"\"",
            "bash -c 'python -c \"open(\\\"src/a.ts\\\", \\\"w\\\").write(\\\"x\\\")\"'",
            "python -c \"open(`\"src/a.ts`\", `\"w`\").write('x')\"",
            "python -c \"open(\"\"src/a.ts\"\", \"\"w\"\").write('x')\"",
            "python -c $'open(\\'src/a.ts\\', \\'w\\').write(\\'x\\')'",
            "python -c \"import sys; p = sys.argv[1] if len(sys.argv) > 1 else 'NOTES.md'; open(p, 'w').write('x')\" src/a.ts",
            "python - \"$TARGET\" <<'EOF'\nimport sys\np = sys.argv[1] if len(sys.argv) > 1 else 'NOTES.md'\nopen(p, 'w').write('notes on src/a.ts')\nEOF",
            "node -e \"const out = process.argv[2] ?? 'notes.md'; require('fs').writeFileSync(out, 'x')\" src/a.ts",
            "OUT=src/a.ts python -c \"import os; open(os.environ.get('OUT', 'NOTES.md'), 'w').write('x')\"",
            "python - <<'EOF'\nimport os\nopen('src/a.ts.tmp', 'w').write('x')\nos.replace('src/a.ts.tmp', 'src/a.ts')\nEOF",
            `python - <<'EOF'\n${notes}\nexec("open('src/a.ts', 'w').write('y')")\nEOF`,
            `python - <<'EOF'\nfrom pathlib import Path\n${notes}\nPath('src/a.ts').open('w').write('y')\nEOF`,
            `python - <<'EOF'\nimport shutil\n${notes}\nshutil.copy('/tmp/new.ts', 'src/a.ts')\nEOF`,
            `python - <<'EOF'\nm = 'w'\n${notes}\nopen('src/a.ts', m).write('y')\nEOF`,
            "python - <<'EOF'\np = 'NOTES.md'\np += '.ts'\nopen(p, 'w').write('x')\nEOF",
            "python - <<'EOF'\ndef put(p='NOTES.md'):\n    open(p, 'w').write('x')\nput('src/a.ts')\nEOF",
            "python -c \"open('src/my file.ts', 'w').write('x')\"",
            "python -c \"open('fix.sh', 'w').write('sed -i s/a/b/ src/a.ts')\" && bash fix.sh",
            "@'\nopen('src/a.ts', 'w').write('x')\n'@ | python -",
        ]) expect(refused(await shell(command)), command).toContain("writes a source file");
        for (const command of [
            "@'\nconst fs = require('fs');\nconst file = 'data/galeria.json';\nconsole.log('posters for menu.js');\nfs.writeFileSync(file, JSON.stringify({}));\n'@ | node -",
            "node -e \"const fs=require('fs');let f='NOTES.md',s=fs.readFileSync(f,'utf8');fs.writeFileSync(f,s+'see app.ts')\"",
            "python - <<'EOF'\nM = 'C:/notes/'\np = M + 'MEMORY.md'\ns = open(p, encoding='utf-8').read()\nopen(p, 'w', encoding='utf-8').write(s + '- musica.js moved')\nEOF",
            "python - <<'EOF'\nfrom pathlib import Path\nPath.home().joinpath('notes.md').write_text('see app.ts')\nEOF",
            // The shell never reads the code it hands to node: `r=>r.ts` is an arrow function, not a redirect.
            "node -e \"\nconst rows = [{ ts: 1 }];\nconsole.log(rows.map(r=>r.ts));\n\"",
        ]) expect(await shell(command), command).toEqual({});
    });

    /** A project, a folder outside it, both as a shell writes them, and what the hook answers to a command. */
    async function besideAProject() {
        const s = await session({ "src/price.ts": PRICE }, "syntax");
        const away = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "nreki-scratch-")));
        cleanups.push(() => fs.rmSync(away, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }));
        const slashes = (p: string) => p.replace(/\\/g, "/");
        return { away, OUT: slashes(away), IN: slashes(s.root), NAME: path.basename(s.root), shell: (command: string) => s.send("shell", { command }) };
    }
    const doc = (target: string, body = "export const a = rows.map(r=>r.ts);") => `cat > ${target} <<'EOF'\n${body}\nEOF`;

    // Nobody checks a native edit outside the project, so refusing the shell there only made the agent write the command
    // twice: 83 of the 85 refusals logged by 2026-12-26 were scratch files, other checkouts and notes.
    it("lets a command write source files outside the project", async () => {
        const { away, OUT, shell } = await besideAProject();
        const made = (name: string, code: string) => doc(`"${OUT}/${name}"`, code);
        for (const command of [
            doc(`"${OUT}/x.mjs"`),
            `${doc(`${OUT}/x.mjs`)}\nnode ${OUT}/x.mjs src/price.ts`,
            `S="${OUT}"; mkdir -p "$S/a"; ${doc("\"$S/a/x.mjs\"")}\nnode "$S/a/x.mjs"`,
            `S=${OUT} && D="$S/deep"\n${doc("\"${D}/it's here.ts\"")}`,
            `cd "${OUT}" && ${doc("x.mjs")}`,
            `cd "${OUT}"\n${doc("x.mjs")}\n${doc("./sub/y.py", "print(1)")}`,
            `mkdir -p "${OUT}/new" && cd "${OUT}/new" && printf 'x' > a.ts; echo y >> b.ts`,
            `mkdir -p "${OUT}/new/deep"; cd "${OUT}/new"; echo x > a.ts`,
            `mkdir "${OUT}/one"; cd "${OUT}/one"; echo x > a.ts`,
            `git show HEAD:src/price.ts > "${OUT}/before.ts" 2>/dev/null; diff "${OUT}/before.ts" src/price.ts`,
            `S="${OUT}"; sed -i 's/src\\/a.ts/b/; s/x > y/z/' "$S/x.mjs" "$S/y.mjs" && grep -c b "$S/x.mjs"`,
            `echo x | tee -a "${OUT}/x.ts" "${OUT}/y.ts"`,
            `cd "${OUT}" && git apply fix.diff`,
            `cd "${OUT}" && python - <<'EOF'\nimport glob\nfor f in glob.glob('*.ts'):\n    s = open(f).read()\n    open(f, 'w').write(s)\nEOF`,
            `cd "${OUT}" && node -e "const fs = require('fs'); fs.writeFileSync('src/a.ts', 'x')"`,
            `S="${OUT}"; cat > "$S/run.mjs" <<'EOF'\nimport fs from "node:fs";\nfs.writeFileSync("notes.ts", "x");\nEOF\nnode -e "console.log(1)"`,
            // The text of a file is not a command: what it names is written by nobody.
            doc(`"${OUT}/fix.mjs"`, "// It's run by hand: cat > src/x.ts, sed -i 's/a/b/' src/price.ts"),
            // One that writes a script and runs it, when the script writes outside or a document, or names no source file that it writes.
            `${made("probe.mjs", `import { a } from "./a.mjs";\nfs.writeFileSync(path.join(import.meta.dirname, "out.json"), fs.readFileSync("src/price.ts"));`)}\nnode "${OUT}/probe.mjs"`,
            `${made("fix.py", `p = '${OUT}/x.ts'\nopen(p, 'w').write('x')`)}\npython "${OUT}/fix.py" src/price.ts`,
            `${made("notes.py", "open('NOTES.md', 'w').write('see src/price.ts')")}\npython "${OUT}/notes.py"`,
            `${made("notes.py", "open('Makefile', 'w').write('see src/price.ts')")}\npython "${OUT}/notes.py"`,
            `${made("fix.py", "import sys\nopen(sys.argv[1], 'w').write('x')")}\ncd "${OUT}" && python fix.py x.ts`,
            // And one that only writes it: a native Write of that script is not refused either.
            `${made("fix.py", "open('src/price.ts', 'w').write('x')")}\ngrep -c open "${OUT}/fix.py"`,
            // What a `$(…)` holds between quotes has its own quotes.
            `echo "a $(grep "b\\|c" x.txt | head -1) d" > "${OUT}/x.ts"`,
            `${doc(`"${OUT}/x.ts"`)}\ngit commit -m "$(cat <<'EOF'\nIt's (the "first\nEOF\n)"`,
            // PowerShell.
            `$s = "${away}"; Set-Content -Path "$s${path.sep}x.ts" -Value $text -Encoding utf8`,
            `$s = '${away}'\n"export const a = 1" | Out-File "$s${path.sep}x.ts"`,
            `[IO.File]::WriteAllText("${OUT}/x.ts", $text)`,
            `Set-Location "${OUT}"; "x" > a.ts`,
            `Set-Location "${OUT}"; & node build.mjs > a.ts; if (Test-Path b) { "y" > b.ts }`,
            `$s = "${away}"; @'\nconst a = 1;\n'@ | Set-Content -NoNewline -Encoding utf8 "$s${path.sep}x.mjs"`,
            // A copy that stays outside, or that is no source file, and a file that a variable names.
            `F="${OUT}/x.ts"; ${doc(`"${OUT}/y.ts"`)}\necho x > "$F"; cp "$F" "${OUT}/y.ts" && mv "${OUT}/y.ts" "${OUT}/new/"`,
            `${doc(`"${OUT}/x.mjs"`)}\nnode "${OUT}/x.mjs" > "${OUT}/x.json"; cp "${OUT}/x.json" data.json; cp "${OUT}"/*.wasm wasm/`,
            `$f = "${OUT}/x.ts"; "x" > "${OUT}/y.ts"; [IO.File]::WriteAllText($f,$text); Copy-Item $f -Destination "${OUT}/z.ts" -Force`,
            `"x" > "${OUT}/y.ts"; node build.mjs > $null 2> "$log.txt"; $n = 1`,
            // What was written before a file was sourced was settled.
            `S="${OUT}"; ${doc("\"$S/x.mjs\"")}\nsource "$S/env.sh"; node "$S/x.mjs"`,
            // A document whose new text names a source file.
            "sed -i 's/(`old.mjs`)/(`new.mjs`)/' NOTES.md && grep -c new.mjs NOTES.md",
            // A script that spells out the files it writes, wherever it runs and whatever its text says.
            `python - <<'EOF'\np = '${OUT}/x.mjs'\ns = open(p, encoding='utf-8').read()\nopen(p, 'w', encoding='utf-8').write(s.replace('../a.ts', '../b.ts'))\nEOF`,
            `cd "${OUT}" && node -e 'const fs = require("fs"); const f = "x.mjs"; fs.writeFileSync(f, fs.readFileSync(f, "utf8") + "process.env.X ?? path.join(dir, \`..\`)")'`,
        ]) expect(await shell(command), command).toEqual({});
    });

    it("refuses a command that writes in the project from another folder, or that does not settle where it writes", async () => {
        const { away, OUT, IN, NAME, shell } = await besideAProject();
        const made = (name: string, code: string) => doc(`"${OUT}/${name}"`, code);
        fs.symlinkSync(IN, path.join(away, "link"), "junction");
        for (const command of [
            doc(`"${IN}/src/x.ts"`),
            `cd "${OUT}" && ${doc(`"${IN}/src/x.ts"`)}`,
            `cd "${OUT}" && ${doc(`"../${NAME}/src/x.ts"`)}`,
            `cd "${OUT}" && cd "../${NAME}" && ${doc("src/x.ts")}`,
            `cd "${OUT}"; cd "${IN}"; ${doc("src/x.ts")}`,
            // Through a link that leads into the project.
            doc(`"${OUT}/link/src/x.ts"`),
            `cd "${OUT}/link" && ${doc("src/x.ts")}`,
            // One of two.
            `sed -i 's/a/b/' "${OUT}/x.ts" src/price.ts`,
            `${doc(`"${OUT}/x.ts"`)}\n${doc("src/y.ts")}`,
            `cd "${OUT}" && ${doc("x.ts")}\ncd - && ${doc("src/y.ts")}`,
            // A `cd` that may not happen, or that happens in another shell.
            `cd "${OUT}/missing"; ${doc("src/x.ts")}`,
            `mkdir "${OUT}/missing/deep"; cd "${OUT}/missing/deep"; ${doc("src/x.ts")}`,
            `mkdir "${OUT}" && cd "${OUT}"; ${doc("src/x.ts")}`,
            `test -f "${OUT}/x" && cd "${OUT}"; ${doc("src/x.ts")}`,
            `x=\`ls; cd "${OUT}"; pwd\`; ${doc("src/x.ts")}`,
            // The folder ends in a bar in PowerShell; in Bash the bar takes the semicolon.
            `cd "${OUT}"; cd ${IN}\\; echo x > a.ts`,
            `if true; then cd "${OUT}"; fi; ${doc("src/x.ts")}`,
            `if (true); then\ncd "${OUT}"\nfi\n${doc("src/x.ts")}`,
            `test -f x && echo $(echo y) && cd "${OUT}"; ${doc("src/x.ts")}`,
            `cd "${OUT}"; put() { echo x > src/x.ts; }; cd "${IN}"; put`,
            `(cd "${OUT}" && ls); ${doc("src/x.ts")}`,
            `cd "${OUT}" | cat; ${doc("src/x.ts")}`,
            `echo "cd ${OUT}"; ${doc("src/x.ts")}`,
            `echo "$(echo "a; cd ${OUT}; b")"; ${doc("src/x.ts")}`,
            `# cd "${OUT}"\n${doc("src/x.ts")}`,
            // A name whose value the text does not settle.
            doc("\"$NREKI_UNSET/x.ts\""),
            doc("\"$(git rev-parse --show-toplevel)/src/x.ts\""),
            doc("\"${S:-src}/x.ts\""),
            `S="${OUT}"; S="${IN}"; ${doc("\"$S/x.ts\"")}`,
            `S="${OUT}"; for S in src lib; do echo x > "$S/x.ts"; done`,
            `S="${OUT}"; read -r S < where.txt; echo x > "$S/x.ts"`,
            `S="${OUT}"; [ -f a ] && S="${IN}"; [ -f b ] && S="${OUT}"; echo x > "$S/x.ts"`,
            `S='$HOME/../src'; ${doc("\"$S/x.ts\"")}`,
            `S="${OUT}"; export A=1 S="${IN}"; ${doc("\"$S/x.ts\"")}`,
            `S="${OUT}"; export S="${IN}" A=1; ${doc("\"$S/x.ts\"")}`,
            `export A=1 HOME="${IN}"; ${doc("\"$HOME/src/x.ts\"")}`,
            `S="${OUT}"; source set-s.sh; ${doc("\"$S/x.ts\"")}`,
            `cd "${OUT}"; eval "$GO"; ${doc("src/x.ts")}`,
            `sed -i 's/a/b/' "${OUT}"/*.ts $FILES`,
            // A script outside the project that names it, climbs to it, or is told the file.
            `cd "${OUT}" && python - <<'EOF'\nopen('${IN}/src/x.ts', 'w').write('x')\nEOF`,
            `cd "${OUT}" && python - <<'EOF'\nimport os\nopen(os.path.join('..', '${NAME}', 'src', 'x.ts'), 'w').write('x')\nEOF`,
            `cd "${OUT}" && python - <<EOF\nopen('$TARGET/x.ts', 'w').write('x')\nEOF`,
            `cd "${OUT}" && node -e "require('fs').writeFileSync(process.argv[1], 'x')" "${IN}/src/x.ts"`,
            `cd "${OUT}" && node -e "require('fs').writeFileSync(process.env.CLAUDE_PROJECT_DIR + '/src/x.ts', 'x')"`,
            `cd "${path.posix.dirname(OUT)}" && python -c "import glob; [open(f, 'w').write('x') for f in glob.glob('*/src/*.ts')]"`,
            `cd "${OUT}" && git apply --directory="../${NAME}" fix.diff`,
            // One that spells out its files, and one of them is in the project, or not all are spelled out.
            `python - <<'EOF'\np = '${OUT}/x.mjs'\nopen(p, 'w').write('x')\np = '${IN}/src/x.ts'\nopen(p, 'w').write('x')\nEOF`,
            `python - <<'EOF'\nfor p in ['${OUT}/x.mjs', 'src/x.ts']:\n    open(p, 'w').write('x')\nEOF`,
            `python - <<'EOF'\nopen('${OUT}/x.mjs', 'w').write('x')\nopen(name + '.ts', 'w').write('x')\nEOF`,
            `python - <<'EOF'\nd = 'src'\nopen(f'{d}/x.ts', 'w').write('x')\nEOF`,
            `python - <<'EOF'\np = 'src/x.ts'\nopen(p, 'w').write('x')\nEOF`,
            `node -e 'const fs = require("fs"); fs.writeFileSync("${OUT}/x.mjs", "x"); fs.renameSync("${OUT}/x.mjs", "src/x.mjs")'`,
            // One that the command itself writes outside and runs.
            `${made("fix.py", "open('src/price.ts', 'w').write('x')")}\npython "${OUT}/fix.py"`,
            `${made("fix.py", "open('src/price.ts', 'w').write('x')")}\ntime python3 -X utf8 "${OUT}/fix.py" && git diff --stat`,
            `${made("fix.mjs", "fs.writeFileSync(process.argv[2], 'x');")}\nnode "$(cygpath -w "${OUT}/fix.mjs")" "$(cygpath -w "$PWD/src/price.ts")"`,
            `${made("fix.mjs", "const edit = (f, a, b) => fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace(a, b));\nedit('src/price.ts', 'a', 'b');")}\nnode "${OUT}/fix.mjs"`,
            `${made("fix.py", `W = '${IN}/src/'\nfor f in ['price.ts']:\n    open(W + f, 'w').write('x')`)}\ncd "${OUT}" && python fix.py`,
            `cat <<'EOF' | tee "${OUT}/fix.py" > /dev/null\nopen('src/price.ts', 'w').write('x')\nEOF\npython "${OUT}/fix.py"`,
            `@'\nfs.writeFileSync("src/price.ts", "x");\n'@ | Set-Content "${OUT}/fix.mjs"; node "${OUT}/fix.mjs"`,
            // A script edited before it runs is still that script, and a variable can name what it is given.
            `${made("fix.py", "open('src/price.ts', 'w').write('x')")}\nsed -i 's/x/y/' "${OUT}/fix.py"; python "${OUT}/fix.py"`,
            `F=src/price.ts; ${made("fix.py", "import sys\nopen(sys.argv[1], 'w').write('x')")}\npython "${OUT}/fix.py" "$F"`,
            // A second write, which a variable or a quote of several lines hides.
            `F=src/x.ts; ${doc(`"${OUT}/y.ts"`)}\necho x > "$F"`,
            `F=src/x.ts; echo x > "${OUT}/y.ts"; sed -i 's/a/b/' "$F"`,
            `echo x > "${OUT}/y.ts"; echo "a\nb" && echo x > "src/x.ts"`,
            `F="$(pwd)/src/x.ts"; echo x > "${OUT}/y.ts"; sed -i 's/a/b/' "$F"`,
            `echo x > "${OUT}/y.ts"; for f in src/*.ts; do sed -i 's/a/b/' "$f"; done`,
            `$f = "src/x.ts"; "x" > "${OUT}/y.ts"; Set-Content $f $text`,
            `$f = "${IN}/src/x.ts"; "x" > "${OUT}/y.ts"; [IO.File]::WriteAllText($f,$text)`,
            // One that is then copied or moved into the project.
            `${doc(`"${OUT}/x.ts"`)}\ncp "${OUT}/x.ts" src/x.ts`,
            `${doc(`"${OUT}/new/x.ts"`)}\ncp -r "${OUT}/new/." src/`,
            `${doc(`"${OUT}/x.ts"`)}\nmv -f "${OUT}"/*.ts "${IN}/src"`,
            `"x" > "${OUT}/x.ts"; Copy-Item -Destination src -Path "${OUT}/x.ts" -Force`,
            // Text that another shell runs.
            `cd "${OUT}" && bash -c 'cat > ${IN}/src/x.ts'`,
            `cd "${OUT}" && bash <<'EOF'\n${doc("src/x.ts")}\nEOF`,
            `cat <<'EOF' | bash\necho x > ${OUT}/x.ts\necho x > src/x.ts\nEOF`,
            `cat > "${OUT}/x.ts" <<EOF\n$(echo x > src/x.ts)\nEOF`,
            `tee "${OUT}/x.ts" <<'EOF' | bash\necho x > src/x.ts\nEOF`,
            // PowerShell.
            `$s = "${away}"; $s = "${IN}"; Set-Content "$s/x.ts" $text`,
            `$s = "${OUT}"; [string]$s = "${IN}"; Set-Content "$s/x.ts" $text`,
            `$s = "${OUT}"; $S = "${IN}"; Set-Content "$s/x.ts" $text`,
            `<#\ncd "${OUT}"\n#>\n"x" > src/a.ts`,
            `$s = "${away}"; Set-Content $target "see $s/x.ts"`,
            `Set-Location "${OUT}"; Set-Content -Value x "${IN}/src/x.ts"`,
            `Set-Location "${OUT}"; Set-Content -Value "see a.ts" $target`,
            `$s = "${OUT}"; Copy-Item a.txt C:\\copies\\\n$s = "${IN}"; Set-Content "$s/x.ts" $text`,
            `[IO.File]::WriteAllText("${IN}/src/x.ts", $text)`,
            `[IO.File]::WriteAllText($target, "see ${OUT}/x.ts")`,
            `Set-Location "${OUT}"; [IO.File]::WriteAllText("src/x.ts", $text)`,
            `Set-Content "${OUT}/x.ts","${IN}/src/x.ts" $text`,
            `foreach ($d in $folders) { Set-Location $d; "x" > a.ts }`,
            `[IO.File]::WriteAllText("${OUT}/x.ts", $text); @"\nx\n"@ | Set-Content "src/x.ts"`,
        ]) expect(refused(await shell(command)), command).toContain("writes a source file");
    });

    it("answers a command with hundreds of writes at once", async () => {
        const { OUT, shell } = await besideAProject();
        const many = (line: (i: number) => string) => Array.from({ length: 300 }, (_, i) => line(i)).join("\n");
        for (const command of [
            `python - <<'EOF'\n${many(() => `p = '${OUT}/a.ts'\nopen(p, 'w').write('x')`)}\nEOF`,
            `cd "${OUT}"\n${many(i => `mkdir -p d${i}; cd d${i}; echo x > a.ts; cd ..`)}`,
        ]) {
            const start = performance.now();
            expect(await shell(command), command.slice(0, 80)).toEqual({});
            expect(performance.now() - start, command.slice(0, 80)).toBeLessThan(2_000);
        }
    });

    it.runIf(process.platform === "win32")("reads the paths of Git Bash", async () => {
        const { OUT, IN, shell } = await besideAProject();
        const msys = (p: string) => p.replace(/^([A-Za-z]):/, (_, drive: string) => `/${drive.toLowerCase()}`);
        expect(await shell(doc(`"${msys(OUT)}/x.mjs"`))).toEqual({});
        expect(await shell(doc("/tmp/x.py", "print(1)"))).toEqual({});
        expect(await shell(`cd ${msys(OUT)} && ${doc("x.mjs")}`)).toEqual({});
        expect(refused(await shell(doc(`"${msys(IN)}/src/x.ts"`)))).toContain("writes a source file");
        expect(refused(await shell(doc(`"${msys(IN).toUpperCase()}/SRC/x.ts"`)))).toContain("writes a source file");
        // The temporary folder, where this project is.
        expect(refused(await shell(doc(`"/tmp/${path.basename(IN)}/src/x.ts"`)))).toContain("writes a source file");
    });
});

describe("what an agent asked to remember comes back after a compaction", () => {
    it("gives the plan, the notes and the pins at once, and nothing when there are none", async () => {
        const s = await session({ "plan.md": "1. Change quoteCents and its callers.\n", "src/price.ts": PRICE }, "syntax");
        expect(await s.send("compacted")).toEqual({});
        expect(s.engine.writeMemory({ notes: [["nreki_scratchpad", "Prices are whole cents"], ["nreki_master_plan", "plan.md"]] }).state).toBe("saved");
        addPin(s.root, "Do not touch legacy", "user");
        const output = await s.send("compacted");
        expect(output.hookSpecificOutput).toMatchObject({ hookEventName: "SessionStart" });
        const said = textIn(output, "hookSpecificOutput", "additionalContext");
        for (const part of ["1. Change quoteCents", "Prices are whole cents", "Do not touch legacy"]) expect(said).toContain(part);
        expect(said.length).toBeLessThan(10_000);
    });
});

describe("registering the direct hooks", () => {
    it("adds them beside the user's, updates old ones and repeats nothing", () => {
        const mine = { hooks: [{ type: "command", command: "echo mine" }] };
        const hooks: JsonObject = { Stop: [mine], PostToolUse: [{ matcher: "Edit|Write|MultiEdit", hooks: [{ type: "command", command: "prettier" }] }] };
        expect(hasDirectHooks(hooks)).toBe(false);
        expect(mergeDirectHooks(hooks)).toBe(6);
        expect(hasDirectHooks(hooks)).toBe(true);
        expect(mergeDirectHooks(hooks)).toBe(0);
        expect(jsonAt(hooks, "Stop", 0)).toEqual(mine);
        expect(listIn(hooks, "PreToolUse").map(entry => jsonAt(entry, "matcher"))).toEqual(["Edit|Write|MultiEdit", "Bash|PowerShell"]);
        const original = { type: "command", command: "echo user" };
        const legacy = { matcher: "Edit|Write", hooks: [original, { type: "mcp_tool", tool: "nreki_hook" }] };
        const oldSettings = { PreToolUse: [legacy] };
        mergeDirectHooks(oldSettings);
        expect(oldSettings.PreToolUse[0]).toEqual({ matcher: "Edit|Write", hooks: [original] });
        expect(oldSettings.PreToolUse.filter(e => e.hooks.some(isDirectHook))).toHaveLength(2);
        expect(JSON.stringify(oldSettings.PreToolUse)).toContain("${tool_input.edits}");
        const calls = Object.values(hooks).flatMap(entries => listIn(entries).flatMap(entry => listIn(entry, "hooks"))).filter(isDirectHook);
        expect(calls).toHaveLength(6);
        objectIn(calls[0]).timeout = 1;
        expect(hasDirectHooks(hooks)).toBe(false);
        expect(mergeDirectHooks(hooks)).toBe(1);
        expect(hasDirectHooks(hooks)).toBe(true);
    });
});
