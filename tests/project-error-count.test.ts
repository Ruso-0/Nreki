/**
 * The report says how many type errors the project has, and whether the session added any (found 2026-12-26, in every
 * version until 14.4.1).
 *
 * It gave the size of the list that an edit is compared with: the errors of the last files that were looked at, and those
 * of a test that the tsconfig does not have. So a project without any had "4 errors, DEGRADING", and one with fifty had 0.
 * Here TypeScript is asked too, and both have to say the same.
 */
import { execFile } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import * as ts from "typescript";
import { afterEach, describe, expect, it } from "vitest";
import { computeAudit } from "../src/audit.js";
import { ChronosMemory } from "../src/chronos-memory.js";
import { NrekiEngine } from "../src/engine.js";
import { ensureHologramReady } from "../src/handlers/code/kernel-bridge.js";
import { handleReport } from "../src/handlers/guard.js";
import { NrekiKernel } from "../src/kernel/nreki-kernel.js";
import type { NrekiEdit } from "../src/kernel/types.js";
import type { JsonObject } from "../src/utils/json.js";
import { partsOf } from "./router-parts.js";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

const OPTIONS = { strict: true, target: "ES2022", module: "ESNext", moduleResolution: "bundler", skipLibCheck: true, types: [] };
const config = (more: JsonObject = {}, options: JsonObject = {}): string =>
    JSON.stringify({ compilerOptions: { ...OPTIONS, rootDir: "src", outDir: "dist", ...options }, include: ["src"], ...more });
const PRICE = "export function price(unit: number): number {\n    return unit;\n}\n";
const CLEAN = {
    "tsconfig.json": config(),
    "src/price.ts": PRICE,
    "src/cart.ts": 'import { price } from "./price";\nexport const total = price(2);\n',
    "tests/cart.test.ts": 'import { total } from "../src/cart";\nexport const doubled: number = total * 2;\n',
};
/** Two errors that were there before the session. */
const OLD = 'export const old: number = "a";\nexport const same: number = "b";\n';

/** A mistake of syntax. */
const HALF = "export function half( {\n";
/** Types that a declaration cannot say. */
const SECRET = "class Secret { private one = 1; }\nexport class Open { private two = 2; static readonly make = () => class extends Secret {}; }\n";

/** What TypeScript says of the whole project, with nothing of NREKI. */
function tsc(root: string, name = "tsconfig.json"): number {
    const parsed = ts.getParsedCommandLineOfConfigFile(path.join(root, name), {}, {
        ...ts.sys, onUnRecoverableConfigFileDiagnostic: wrong => { throw new Error(ts.flattenDiagnosticMessageText(wrong.messageText, "\n")); },
    });
    if (!parsed) throw new Error(`No ${name} in ${root}`);
    const { fileNames: rootNames, options } = parsed;
    return ts.getPreEmitDiagnostics(ts.createProgram({ rootNames, options, configFileParsingDiagnostics: ts.getConfigFileParsingDiagnostics(parsed) })).length;
}

/** How many errors the command shows: it leaves some for when others are fixed. */
const shownIn = (root: string): Promise<number> => new Promise(done => {
    const command = createRequire(import.meta.url).resolve("typescript/lib/tsc.js");
    execFile(process.execPath, [command, "-p", root, "--pretty", "false"], (_, out) => done(out.split("\n").filter(line => /error TS\d+:/.test(line)).length));
});

type Mode = "file" | "project" | "hologram";
async function session(mode: Mode, files: Record<string, string>) {
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "nreki-error-count-")));
    cleanups.push(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }));
    const at = (rel: string): string => path.join(root, rel);
    const write = (rel: string, text: string): void => { fs.mkdirSync(path.dirname(at(rel)), { recursive: true }); fs.writeFileSync(at(rel), text); };
    for (const [rel, text] of Object.entries(files)) write(rel, text);
    const kernel = new NrekiKernel();
    await ensureHologramReady(kernel, mode, root);
    kernel.boot(root, mode);
    /** An edit through NREKI. */
    const edit = async (...edits: NrekiEdit[]): Promise<void> => {
        const { safe, errorText } = await kernel.interceptAtomicBatch(edits);
        expect(safe, errorText).toBe(true);
        await kernel.commitToDisk();
    };
    /** One of a native tool, that NREKI looks at once it is on the disk. `null` deletes the file. */
    const native = async (rel: string, text: string | null): Promise<void> => {
        const before = fs.existsSync(at(rel)) ? fs.readFileSync(at(rel), "utf8") : null;
        if (text === null) fs.rmSync(at(rel)); else write(rel, text);
        await kernel.notifyExternalChange([at(rel)]);
        await kernel.reviewAppliedEdits([{ targetFile: rel, before }]);
    };
    /** Now and before the edits of the session. What there is now is what TypeScript says too. */
    const count = async (): Promise<{ now: number; before: number | undefined }> => {
        const said = await kernel.countProjectErrors();
        if ("notCounted" in said) throw new Error(said.notCounted);
        expect(said.errors).toBe(tsc(root, said.config));
        return { now: said.errors, before: said.before };
    };
    return { root, at, write, kernel, edit, native, count };
}

describe.each(["file", "project"] as const)("the errors of the project in %s mode are the ones of tsc", mode => {
    it("does not count a test that the tsconfig does not have", async () => {
        const s = await session(mode, CLEAN);
        await s.native("tests/cart.test.ts", `${CLEAN["tests/cart.test.ts"]}export const tripled: number = total * 3;\n`);
        expect(await s.count()).toEqual({ now: 0, before: 0 });
        await s.edit({ targetFile: "tests/cart.test.ts", proposedContent: CLEAN["tests/cart.test.ts"] });
        expect(await s.count()).toEqual({ now: 0, before: 0 });
    });

    it("counts the ones of the files that nobody looked at, and does not take them for new", async () => {
        const s = await session(mode, { ...CLEAN, "src/old.ts": OLD });
        expect(await s.count()).toEqual({ now: 2, before: 2 });
        await s.edit({ targetFile: "src/price.ts", proposedContent: `${PRICE}// Without the tax.\n` });
        expect(await s.count()).toEqual({ now: 2, before: 2 });
        await s.edit({ targetFile: "src/old.ts", proposedContent: OLD.replace('"a"', "1") });
        expect(await s.count()).toEqual({ now: 1, before: 2 });
        await s.native("src/old.ts", OLD.replace('"a"', "1").replace('"b"', "2"));
        expect(await s.count()).toEqual({ now: 0, before: 2 });
    });

    it("counts what an edit breaks in the files that it does not touch", async () => {
        const s = await session(mode, CLEAN);
        await s.native("src/price.ts", PRICE.replace("unit: number", "unit: number, tax: number"));
        expect(await s.count()).toEqual({ now: 1, before: 0 });
        await s.native("src/cart.ts", CLEAN["src/cart.ts"].replace("price(2)", "price(2, 1)"));
        expect(await s.count()).toEqual({ now: 0, before: 0 });
    });

    it("counts with the files that the session makes and deletes", async () => {
        const s = await session(mode, { ...CLEAN, "src/old.ts": OLD });
        await s.native("src/new/wrong.ts", 'export const wrong: number = "c";\n');
        expect(await s.count()).toEqual({ now: 3, before: 2 });
        await s.native("src/old.ts", null);
        expect(await s.count()).toEqual({ now: 1, before: 2 });
        await s.edit({ targetFile: "src/new/wrong.ts", proposedContent: null });
        fs.rmdirSync(s.at("src/new"));
        expect(await s.count()).toEqual({ now: 0, before: 2 });
        await s.native("src/price.ts", null);
        expect(await s.count()).toEqual({ now: 1, before: 2 });
        // As it was at the start.
        s.write("src/price.ts", PRICE);
        s.write("src/old.ts", OLD);
        expect(await s.count()).toEqual({ now: 2, before: 2 });
    });

    it("does not blame the session for what others change", async () => {
        const s = await session(mode, CLEAN);
        await s.edit({ targetFile: "src/price.ts", proposedContent: `${PRICE}// Without the tax.\n` });
        s.write("src/old.ts", OLD); // nobody said it
        expect(await s.count()).toEqual({ now: 2, before: 2 });
    });

    it("compares nothing when the session changed the tsconfig", async () => {
        const s = await session(mode, { ...CLEAN, "src/loose.ts": "export const echo = (one) => one;\n" });
        expect(await s.count()).toEqual({ now: 1, before: 1 });
        await s.native("tsconfig.json", config({}, { strict: false }));
        expect(await s.count()).toEqual({ now: 0, before: undefined });
    });

    it("counts a mistake of syntax and the errors that tsc leaves for later", async () => {
        const s = await session(mode, { ...CLEAN, "src/old.ts": OLD });
        s.write("src/half.ts", HALF);
        expect((await s.count()).now).toBeGreaterThan(2);
    });

    it("counts the types that a declaration cannot say", async () => {
        const s = await session(mode, { ...CLEAN, "tsconfig.json": config({}, { declaration: true }), "src/secret.ts": SECRET });
        expect((await s.count()).now).toBeGreaterThan(0);
    });

    it("leaves the next edits as they were", async () => {
        const s = await session(mode, { ...CLEAN, "src/old.ts": OLD });
        await s.edit({ targetFile: "src/price.ts", proposedContent: `${PRICE}// Without the tax.\n` });
        const known = s.kernel.getBaselineErrorCount(), files = s.kernel.getTrackedFiles();
        await s.count();
        expect([s.kernel.getBaselineErrorCount(), s.kernel.getTrackedFiles(), s.kernel.getStagingSize()]).toEqual([known, files, 0]);
        const bad = await s.kernel.interceptAtomicBatch([{ targetFile: "src/cart.ts", proposedContent: 'import { price } from "./price";\nexport const total = price("2");\n' }]);
        expect(bad.structured?.map(e => `${e.file} ${e.code}`)).toEqual(["src/cart.ts TS2345"]);
        await s.kernel.rollbackAll();
        await s.edit({ targetFile: "src/old.ts", proposedContent: `${OLD}export const more = 1;\n` });
        expect(await s.count()).toEqual({ now: 2, before: 2 });
    });

    it("counts only the files of the tsconfig that sends to another", async () => {
        const shared = JSON.stringify({ compilerOptions: { ...OPTIONS, composite: true, rootDir: ".", outDir: "../dist/shared" }, include: ["."] });
        const s = await session(mode, {
            ...CLEAN, "tsconfig.json": config({ references: [{ path: "./shared" }] }), "shared/tsconfig.json": shared,
            "shared/unit.ts": 'export const unit = 1;\nexport const wrong: number = "a";\n',
            "src/cart.ts": 'import { price } from "./price";\nimport { unit } from "../shared/unit";\nexport const total: string = price(unit);\n',
        });
        const said = await s.kernel.countProjectErrors();
        // `tsc -b` gives one here and another one in `shared`. This program reads the sources of `shared`, that are not in `rootDir`.
        expect(said).toEqual({ errors: 1, hidden: 0, before: 1, files: 2, config: "tsconfig.json" });
    });

    it("does not count a file of secrets as missing", async () => {
        const s = await session(mode, {
            ...CLEAN, "tsconfig.json": config({}, { resolveJsonModule: true }), "src/credentials.json": '{"user":"ana"}',
            "src/login.ts": 'import account from "./credentials.json";\nexport const user: string = account.user;\n',
        });
        expect(await s.count()).toEqual({ now: 0, before: 0 });
    });
});

describe("the errors that tsc does not show yet are said", () => {
    const WRONG: Record<string, string>[] = [{}, { "src/old.ts": OLD }, { "src/old.ts": OLD, "src/half.ts": HALF }];
    it.each([
        ["when it writes files", { declaration: true }],
        ["when it writes none", { declaration: true, noEmit: true }],
        ["when it writes them only without errors", { declaration: true, noEmitOnError: true }],
        ["when the config has a mistake too", { declaration: true, paths: { "a*b*": ["./x"] } }],
    ])("%s", async (_, options) => {
        for (const more of WRONG) {
            const s = await session("file", { ...CLEAN, "tsconfig.json": config({}, options), "src/secret.ts": SECRET, ...more }), { now } = await s.count();
            expect(await s.kernel.countProjectErrors()).toMatchObject({ errors: now, hidden: now - await shownIn(s.root) });
        }
    });
});

describe("where the errors were not counted, no number is given", () => {
    /** Why they were not counted. */
    const reasonOf = async (kernel: NrekiKernel): Promise<string> => {
        const count = await kernel.countProjectErrors();
        return "notCounted" in count ? count.notCounted : `counted: ${count.errors}`;
    };

    it("in a project that is too big to check whole", async () => {
        const s = await session("hologram", { ...CLEAN, "src/old.ts": OLD });
        await s.native("src/price.ts", `${PRICE}// Without the tax.\n`);
        expect(await reasonOf(s.kernel)).toMatch(/hologram.*run tsc/);
    });

    it("without a tsconfig, or with one that has no files", async () => {
        const { "tsconfig.json": _none, ...loose } = CLEAN;
        expect(await reasonOf((await session("file", loose)).kernel)).toMatch(/no tsconfig/);
        const empty = await session("file", { ...CLEAN, "tsconfig.json": config({ include: ["none"] }) });
        expect(await reasonOf(empty.kernel)).toMatch(/selects no files/);
    });

    it("while an edit waits to be written", async () => {
        const s = await session("file", CLEAN);
        await s.kernel.interceptAtomicBatch([{ targetFile: "src/price.ts", proposedContent: `${PRICE}// Without the tax.\n` }]);
        expect(await reasonOf(s.kernel)).toMatch(/edit is waiting/);
        await s.kernel.rollbackAll();
        expect(await s.count()).toEqual({ now: 0, before: 0 });
    });

    it("before the check of types starts", async () => {
        expect(await reasonOf(new NrekiKernel())).toMatch(/not started/);
    });
});

describe("what the report and the audit say", () => {
    async function report(mode: Mode, files: Record<string, string>, change: (s: Awaited<ReturnType<typeof session>>) => Promise<void>) {
        const s = await session(mode, files), engine = new NrekiEngine({ watchPaths: [s.root], dbPath: s.at(".nreki.db") });
        cleanups.push(() => engine.shutdown());
        await change(s);
        const chronos = new ChronosMemory(s.root), deps = partsOf(engine, { kernel: s.kernel, chronos, nrekiMode: mode });
        const { content: [{ text }] } = await handleReport(deps);
        const row = (label: string): string | undefined => new RegExp(`\\|\\s+${label}:\\s+(.*?)\\s*\\|`).exec(text)?.[1];
        const names = ["src/price.ts", "src/cart.ts"];
        const { components, issues } = await computeAudit({ importedBy: new Map(), inDegree: new Map(), tiers: new Map() }, names, s.root, s.kernel, chronos);
        return { text, row, safety: components.find(one => one.name === "Type Safety"), wrong: issues.filter(one => one.type === "type_errors") };
    }

    it.each(["file", "project"] as const)("a test outside the tsconfig is not an error (%s mode)", async mode => {
        const { row, safety, wrong } = await report(mode, CLEAN, s => s.native("tests/cart.test.ts", `${CLEAN["tests/cart.test.ts"]}\n`));
        expect(row("Current Project Errors")).toBe("0");
        expect(row("Session Delta")).toBe("0");
        expect(row("Project Trend")).toContain("STABLE");
        expect(safety).toMatchObject({ score: 1, available: true, detail: "Error density: 0 errors / 2 files" });
        expect(wrong).toEqual([]);
    });

    it.each(["file", "project"] as const)("an old error is there from the start, and a paid one is said (%s mode)", async mode => {
        const { row, text, safety, wrong } = await report(mode, { ...CLEAN, "src/old.ts": OLD }, s =>
            s.edit({ targetFile: "src/old.ts", proposedContent: OLD.replace('"a"', "1") }));
        expect(row("Current Project Errors")).toBe("1");
        expect(row("Session Delta")).toBe("-1");
        expect(row("Project Trend")).toContain("IMPROVING");
        expect(text).toContain("tsc -p tsconfig.json");
        expect(safety?.detail).toBe("Error density: 1 errors / 3 files");
        expect(wrong).toHaveLength(1);
    });

    it("a project that was not counted has no number, and does not lose points for it", async () => {
        const { row, text, safety, wrong } = await report("hologram", { ...CLEAN, "src/old.ts": OLD }, s => s.native("src/price.ts", `${PRICE}\n`));
        expect(row("Current Project Errors")).toBe("not counted");
        expect(row("Session Delta")).toBeUndefined();
        expect(row("Project Trend")).toBeUndefined();
        expect(text).toMatch(/Not counted: .*tsc/);
        expect(safety).toMatchObject({ available: false, weight: 0 });
        expect(wrong).toEqual([]);
    });
});
