import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import ts from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";
import { handleHostHook } from "../src/hooks/host-hooks.js";
import { NrekiKernel } from "../src/kernel/nreki-kernel.js";
import { OtherConfigScanner } from "../src/kernel/other-configs.js";
import { jsonAt } from "../src/utils/json.js";
import { defined } from "./defined.js";
import { routerParts } from "./router-parts.js";

const folders: string[] = [];
afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    for (const folder of folders.splice(0)) fs.rmSync(folder, { recursive: true, force: true, maxRetries: 5 });
});

const before = "export const size: number = 1;\n";
const wrong = "export const size: number = 'bad';\n";
const config = JSON.stringify({ compilerOptions: { strict: true, target: "ES2022", types: [] }, include: ["src"] });

function fixture(extra: Record<string, string> = {}) {
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "nreki-hook-review-")));
    folders.push(root);
    const at = (rel: string) => path.join(root, rel);
    const write = (rel: string, content: string) => {
        fs.mkdirSync(path.dirname(at(rel)), { recursive: true });
        fs.writeFileSync(at(rel), content);
    };
    for (const [file, content] of Object.entries({ "tsconfig.json": config, "src/a.ts": before, "src/b.ts": before, ...extra })) {
        write(file, content);
    }
    const deps = routerParts(root);
    const kernel = new NrekiKernel();
    deps.kernel = kernel;
    deps.nrekiMode = "file";
    vi.spyOn(deps.engine, "findDependents").mockResolvedValue([]);
    const send = (event: string) => handleHostHook({ event }, deps);
    const edit = async (rel: string, content: string) => {
        const original = fs.readFileSync(at(rel), "utf8");
        write(rel, content);
        await handleHostHook({ event: "edited", file: at(rel), before: original }, deps);
    };
    const batch = async () => jsonAt(await send("batch"), "hookSpecificOutput", "additionalContext") ?? "";
    return { kernel, at, edit, batch, stop: () => send("stop") };
}

describe("native review while the compiler cannot start", () => {
    const fail = () => { throw new Error("compiler unavailable"); };

    it("checks syntax, reports the affected files once per batch and at Stop, and never retries on empty events", async () => {
        const s = fixture();
        const boot = vi.spyOn(s.kernel, "boot").mockImplementation(fail);
        await s.edit("src/a.ts", "export const size = ;\n");
        await s.edit("src/b.ts", wrong);
        const first = await s.batch();
        expect(first).toContain("src/a.ts:1:");
        expect(first).toContain("syntax");
        expect(first).not.toContain("type-checked");
        expect(first).toContain("could not check");
        expect(first).toContain("src/b.ts");
        vi.useFakeTimers();
        expect(await s.batch()).toBe("");
        expect(await s.batch()).toBe("");
        await vi.advanceTimersByTimeAsync(500);
        const held = await s.stop();
        expect(held.decision).toBe("block");
        expect(held.reason).toContain("syntax");
        expect(held.systemMessage).toContain("src/b.ts");
        expect((await s.stop()).systemMessage).toBeUndefined();
        expect(boot).toHaveBeenCalledTimes(1);
        vi.useRealTimers();
        await s.edit("src/a.ts", before);
        const next = await s.batch();
        expect(next).toContain("could not check");
        expect(next).toContain("src/b.ts");
        expect((await s.stop()).systemMessage).toContain("src/b.ts");
        expect(await s.stop()).toEqual({});
        expect(boot).toHaveBeenCalledTimes(2);
    });

    it("still blocks a forbidden annotation and a suppression", async () => {
        const s = fixture();
        vi.spyOn(s.kernel, "boot").mockImplementation(fail);
        const annotation = ts.tokenToString(ts.SyntaxKind.AnyKeyword);
        const directive = ts.tokenToString(ts.SyntaxKind.AtToken) + "ts-nocheck";
        await s.edit("src/a.ts", before.replace("number", defined(annotation)));
        await s.edit("src/b.ts", "// " + directive + "\n" + before);
        const batch = await s.batch();
        expect(batch).toContain("src/a.ts:1:");
        expect(batch).toContain("src/b.ts:1:1 suppression");
        const held = await s.stop();
        expect(held.decision).toBe("block");
        expect(held.reason).toContain("src/a.ts:1:");
        expect(held.reason).toContain("src/b.ts:1:1 suppression");
    });

    it("rechecks the original text after startup succeeds, even across turns", async () => {
        const s = fixture();
        const boot = vi.spyOn(s.kernel, "boot").mockImplementationOnce(fail);
        const review = vi.spyOn(s.kernel, "reviewAppliedEdits");
        await s.edit("src/a.ts", wrong);
        expect(await s.batch()).toContain("could not check");
        expect((await s.stop()).systemMessage).toContain("src/a.ts");
        expect(await s.stop()).toEqual({});
        expect(boot).toHaveBeenCalledTimes(1);
        await s.edit("src/b.ts", before.replace("1", "2"));
        expect(await s.batch()).toContain("TS2322");
        expect(review.mock.calls[0]?.[0]).toContainEqual({ targetFile: s.at("src/a.ts"), before });
        expect((await s.stop()).decision).toBe("block");
        await s.edit("src/a.ts", before);
        expect(await s.batch()).toContain("fixed");
        expect(await s.stop()).toEqual({});
    });

    it("checks pending syntax at Stop if no batch ran", async () => {
        const s = fixture();
        const boot = vi.spyOn(s.kernel, "boot").mockImplementation(fail);
        await s.edit("src/a.ts", "export const size = ;\n");
        const held = await s.stop();
        expect(held.decision).toBe("block");
        expect(held.reason).toContain("syntax");
        expect(held.systemMessage).toContain("src/a.ts");
        expect((await s.stop()).decision).toBe("block");
        expect(boot).toHaveBeenCalledTimes(1);
    });

    it("does not retry a failed start when a previous warm-up timer fires", async () => {
        const s = fixture();
        const boot = vi.spyOn(s.kernel, "boot").mockImplementation(fail);
        vi.useFakeTimers();
        expect(await s.batch()).toBe("");
        await s.edit("src/a.ts", wrong);
        expect(await s.batch()).toContain("could not check");
        await vi.advanceTimersByTimeAsync(500);
        expect(boot).toHaveBeenCalledTimes(1);
    });
});

describe("JavaScript coverage notices", () => {
    const js = "export const size = 1;\n";
    const next = js.replace("1", "2");

    it("omits files outside every config, including importers, and still names excluded TypeScript", async () => {
        const s = fixture({
            "scripts/build.mjs": js, "eslint.config.js": js, "src/also.js": js, "tools/loose.ts": before,
            "tests/tsconfig.json": config, "tests/src/job.test.ts": before,
        });
        for (const file of ["scripts/build.mjs", "eslint.config.js", "src/also.js"]) {
            await s.edit(file, next);
            expect(await s.batch()).toBe("");
        }
        vi.spyOn(s.kernel, "findTypeScriptImporters").mockResolvedValue(["scripts/build.mjs", "tools/loose.ts"]);
        await s.edit("src/a.ts", "export const size = 'new';\n");
        const answer = await s.batch();
        expect(answer).toContain("loose.ts");
        expect(answer).not.toContain("build.mjs");
        await s.edit("tests/src/job.test.ts", wrong);
        expect(await s.batch()).toContain("job.test.ts");
    });

    it("finds named configs, including one in a sibling folder, and respects Flow and excludes", async () => {
        const flow = "// @flow\n";
        const compilerOptions = { allowJs: true, checkJs: true };
        const s = fixture({
            "tsconfig.js.json": JSON.stringify({ compilerOptions, include: ["scripts"], exclude: ["scripts/skip.js"] }),
            "checks/tsconfig.tools.json": JSON.stringify({ compilerOptions, include: ["../tools"] }),
            "scripts/clean.mjs": js, "scripts/skip.js": js, "scripts/flow.js": flow + js, "tools/note.cjs": js,
        });
        await s.edit("scripts/clean.mjs", next);
        await s.edit("tools/note.cjs", next);
        await s.edit("scripts/flow.js", flow + next);
        await s.edit("scripts/skip.js", next);
        const answer = await s.batch();
        expect(answer).toContain("clean.mjs");
        expect(answer).toContain("note.cjs");
        expect(answer).not.toContain("flow.js");
        expect(answer).not.toContain("skip.js");
    });

    it("treats unchecked JavaScript inside a config differently from scripts its include leaves out", async () => {
        const s = fixture({
            "tsconfig.json": JSON.stringify({ compilerOptions: { allowJs: true }, include: ["src"] }),
            "src/also.js": js, "tools/skip.js": js,
        });
        await s.edit("src/also.js", next);
        await s.edit("tools/skip.js", next);
        const answer = await s.batch();
        expect(answer).toContain("also.js");
        expect(answer).not.toContain("skip.js");
    });

    it("asks the configs once for each file, not at every edit of it", async () => {
        const s = fixture({ "tools/skip.js": js, "tools/other.js": js });
        const asked = vi.spyOn(OtherConfigScanner.prototype, "projectSelection");
        for (const text of [next, js, next]) {
            await s.edit("tools/skip.js", text);
            expect(await s.batch()).toBe("");
        }
        expect(asked).toHaveBeenCalledTimes(1);
        await s.edit("tools/other.js", next);
        expect(await s.batch()).toBe("");
        expect(asked).toHaveBeenCalledTimes(2);
    });

    it("does not report a script outside the program even when checkJs is enabled", async () => {
        const s = fixture({
            "tsconfig.json": JSON.stringify({ compilerOptions: { allowJs: true, checkJs: true }, include: ["src"] }),
            "tools/skip.js": js,
        });
        await s.edit("tools/skip.js", next);
        expect(await s.batch()).toBe("");
    });
});
