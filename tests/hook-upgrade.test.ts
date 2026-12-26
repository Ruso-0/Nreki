/**
 * F-01 (external audit of 12.1.1): the server rewrote .claude/hooks/nreki-enforcer.mjs
 * at start whenever it lacked "cwdPosix" — any file, including a hook the user
 * wrote, and through a symbolic link to a file outside the project. `nreki init`
 * and `deinit` also wrote through links. On Windows without symlink rights, a
 * directory junction (reported as a link by lstat) stands in for the link.
 */
import { describe, it, expect, afterEach } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { upgradeEnforcerHook } from "../src/init/hook-upgrade.js";
import { runInit } from "../src/init/init-runner.js";
import { unsafeWriteTarget } from "../src/utils/path-jail.js";
import { codeOf } from "../src/utils/errors.js";

const cleanups: Array<() => void> = [];
afterEach(() => { for (let clean = cleanups.pop(); clean; clean = cleanups.pop()) clean(); });

function tmp(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
}

/** `.claude` inside the project is a link to a folder outside it. */
function linkedClaudeDir(ctx: { skip: (note?: string) => void }): { project: string; outside: string } {
    const project = tmp("nreki-hook-project-");
    const outside = tmp("nreki-hook-outside-");
    fs.mkdirSync(path.join(outside, "hooks"), { recursive: true });
    try {
        fs.symlinkSync(outside, path.join(project, ".claude"), process.platform === "win32" ? "junction" : "dir");
    } catch (err) {
        if (codeOf(err) === "EPERM") ctx.skip("environment blocks directory junctions");
        throw err;
    }
    return { project, outside };
}

const STOCK_V1 = "#!/usr/bin/env node\nif (/^(Write|Edit|Replace)(File)?$/i.test(tool)) {}\n";
const UPSTREAM = "// nreki-enforcer:v5 — upgraded\n";

describe("hook upgrade at server start", () => {
    it("upgrades the stock hooks, and only those", () => {
        const project = tmp("nreki-hook-stock-");
        const hook = path.join(project, ".claude", "hooks", "nreki-enforcer.mjs");
        fs.mkdirSync(path.dirname(hook), { recursive: true });

        fs.writeFileSync(hook, STOCK_V1);
        expect(upgradeEnforcerHook(project, () => UPSTREAM)).toBe("upgraded");
        expect(fs.readFileSync(hook, "utf8")).toBe(UPSTREAM);

        fs.writeFileSync(hook, "// nreki-enforcer:v2\n");
        expect(upgradeEnforcerHook(project, () => UPSTREAM)).toBe("upgraded");

        // v3 wrote its state file through a `.nreki` link (audit of 0d48ca4).
        fs.writeFileSync(hook, "// nreki-enforcer:v3 — Claude Code PreToolUse hook\n");
        expect(upgradeEnforcerHook(project, () => UPSTREAM)).toBe("upgraded");
        fs.writeFileSync(hook, "// nreki-enforcer:v4 — Claude Code PreToolUse hook\n");
        expect(upgradeEnforcerHook(project, () => UPSTREAM)).toBe("upgraded");
        expect(upgradeEnforcerHook(project, () => UPSTREAM)).toBe("current");

        // A hook the user wrote (no stock matcher): left alone. It lacked "cwdPosix"
        // and used to be overwritten.
        const custom = "#!/usr/bin/env node\n// my own PreToolUse hook\nprocess.exit(0);\n";
        fs.writeFileSync(hook, custom);
        expect(upgradeEnforcerHook(project, () => UPSTREAM)).toBe("not-nreki");
        expect(fs.readFileSync(hook, "utf8")).toBe(custom);
    });

    it("never writes through a link that leaves the project", (ctx) => {
        const { project, outside } = linkedClaudeDir(ctx);
        const target = path.join(outside, "hooks", "nreki-enforcer.mjs");
        fs.writeFileSync(target, STOCK_V1);
        expect(unsafeWriteTarget(project, ".claude/hooks/nreki-enforcer.mjs")).toBe("a symbolic link");
        expect(upgradeEnforcerHook(project, () => UPSTREAM)).toBe("unsafe-path");
        expect(fs.readFileSync(target, "utf8")).toBe(STOCK_V1);
    });
});

describe("nreki init", () => {
    it("skips the files it would write through a linked folder, and writes the others", (ctx) => {
        const { project, outside } = linkedClaudeDir(ctx);
        const result = runInit({ cwd: project, agent: "claude" });
        const skipped = result.actions.filter(a => a.op === "skipped" && /symbolic link/.test(a.note ?? ""));
        expect(skipped.map(a => a.path.replace(/\\/g, "/")).sort()).toEqual([
            ".claude/hooks/nreki-enforcer.mjs", ".claude/settings.json", ".claude/skills/nreki-optimizer/SKILL.md",
        ]);
        expect(fs.readdirSync(path.join(outside, "hooks"))).toEqual([]);
        expect(fs.existsSync(path.join(outside, "settings.json"))).toBe(false);
        expect(fs.existsSync(path.join(outside, "skills"))).toBe(false);
        expect(fs.readFileSync(path.join(project, "CLAUDE.md"), "utf8")).toContain("# NREKI ACTIVE");
    });
});
