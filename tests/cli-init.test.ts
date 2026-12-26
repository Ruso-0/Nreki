/**
 * cli-init.test.ts — v11.3.0 `nreki init` agent-aware install.
 *
 * Tests are filesystem-based: each test mkdtemps a workspace, optionally
 * stubs an agent-config marker, runs runInit, and asserts the on-disk
 * outcome. Templates are read from the live templates/ dir (no mocking)
 * so the test exercises the same code path consumers do.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { detectAgent } from "../src/init/agent-detect.js";
import { isNrekiHookCommand, ODD_CLAUDE_HOOKS, registerGlobalAgent, removeClaudeHooks } from "../src/init/global-register.js";
import { parseInitArgs, runInit } from "../src/init/init-runner.js";
import { jsonAt } from "../src/utils/json.js";
import { listIn, objectIn, readJson } from "./json-file.js";
import { LEGACY_AGENTS_BLOCK } from "./legacy-nreki-blocks.js";

let tmpDir: string;
/** Empty home folder: detection must not depend on the agents installed on this machine. */
let homeDir: string;

beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-init-"));
    homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-home-"));
});

afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(homeDir, { recursive: true, force: true });
});

describe("detectAgent", () => {
    it("returns generic when no agent config is present", () => {
        const result = detectAgent(tmpDir, homeDir);
        expect(result.agent).toBe("generic");
        expect(result.detected).toEqual([]);
    });

    it("detects claude from .claude/ directory", () => {
        fs.mkdirSync(path.join(tmpDir, ".claude"), { recursive: true });
        const result = detectAgent(tmpDir, homeDir);
        expect(result.agent).toBe("claude");
        expect(result.detected).toContain("claude");
    });

    it("detects claude from CLAUDE.md alone", () => {
        fs.writeFileSync(path.join(tmpDir, "CLAUDE.md"), "user content\n");
        expect(detectAgent(tmpDir, homeDir).agent).toBe("claude");
    });

    it("detects cursor from .cursor/ directory", () => {
        fs.mkdirSync(path.join(tmpDir, ".cursor"), { recursive: true });
        expect(detectAgent(tmpDir, homeDir).agent).toBe("cursor");
    });

    it("detects cursor from legacy .cursorrules", () => {
        fs.writeFileSync(path.join(tmpDir, ".cursorrules"), "x");
        expect(detectAgent(tmpDir, homeDir).agent).toBe("cursor");
    });

    it("detects cline from .clinerules", () => {
        fs.writeFileSync(path.join(tmpDir, ".clinerules"), "x");
        expect(detectAgent(tmpDir, homeDir).agent).toBe("cline");
    });

    it("detects copilot from .github/copilot-instructions.md", () => {
        fs.mkdirSync(path.join(tmpDir, ".github"), { recursive: true });
        fs.writeFileSync(path.join(tmpDir, ".github", "copilot-instructions.md"), "x");
        expect(detectAgent(tmpDir, homeDir).agent).toBe("copilot");
    });

    it("lists claude first and installs both when claude and cursor are present", () => {
        fs.mkdirSync(path.join(tmpDir, ".claude"));
        fs.mkdirSync(path.join(tmpDir, ".cursor"));
        const result = detectAgent(tmpDir, homeDir);
        expect(result.agent).toBe("claude");
        expect(result.detected).toEqual(["claude", "cursor"]);
        // v12.3.0: every agent configured in the project is installed, not only the first.
        expect(result.agents).toEqual(["claude", "cursor"]);
        expect(result.reason).toContain("--agent to choose");
    });
});

describe("parseInitArgs", () => {
    it("parses --agent <value>", () => {
        const r = parseInitArgs(["--agent", "cursor"]);
        expect(r.error).toBeUndefined();
        expect(r.opts.agent).toBe("cursor");
    });

    it("parses --agent=<value>", () => {
        const r = parseInitArgs(["--agent=cline"]);
        expect(r.opts.agent).toBe("cline");
    });

    it("rejects unknown agent names", () => {
        const r = parseInitArgs(["--agent", "bibi"]);
        expect(r.error).toMatch(/unknown agent/);
    });

    it("rejects --agent with no value", () => {
        const r = parseInitArgs(["--agent"]);
        expect(r.error).toMatch(/requires a value/);
    });

    it("parses --force and --dry-run together", () => {
        const r = parseInitArgs(["--force", "--dry-run"]);
        expect(r.opts.force).toBe(true);
        expect(r.opts.dryRun).toBe(true);
    });

    it("rejects unknown flags", () => {
        const r = parseInitArgs(["--nope"]);
        expect(r.error).toMatch(/unknown flag/);
    });
});

describe("runInit — generic", () => {
    it("creates AGENTS.md when no agent is detected", () => {
        const result = runInit({ cwd: tmpDir, home: homeDir });
        expect(result.agent).toBe("generic");
        expect(result.reason).toMatch(/no agent-specific/);
        const agents = fs.readFileSync(path.join(tmpDir, "AGENTS.md"), "utf-8");
        expect(agents).toContain("NREKI MCP instructions");
        expect(result.actions.some(a => a.path === "AGENTS.md" && a.op === "created")).toBe(true);
    });

    it("skips when AGENTS.md already contains NREKI marker", () => {
        fs.writeFileSync(path.join(tmpDir, "AGENTS.md"), "NREKI MCP instructions — already here\n");
        const result = runInit({ cwd: tmpDir, agent: "generic" });
        expect(result.actions[0].op).toBe("skipped");
    });

    it("appends to AGENTS.md when present without marker", () => {
        fs.writeFileSync(path.join(tmpDir, "AGENTS.md"), "# user rules\n- be helpful\n");
        const result = runInit({ cwd: tmpDir, agent: "generic" });
        expect(result.actions[0].op).toBe("appended");
        const final = fs.readFileSync(path.join(tmpDir, "AGENTS.md"), "utf-8");
        expect(final).toContain("# user rules");
        expect(final).toContain("NREKI MCP instructions");
    });

    it("--force rewrites even when marker is present", () => {
        fs.writeFileSync(path.join(tmpDir, "AGENTS.md"), LEGACY_AGENTS_BLOCK);
        const result = runInit({ cwd: tmpDir, agent: "generic", force: true });
        expect(result.actions[0].op).toBe("rewritten");
        const final = fs.readFileSync(path.join(tmpDir, "AGENTS.md"), "utf-8");
        expect(final).not.toContain("ZERO-CHATTER");
    });

    // Audit 2026-12-03 F7: even --force never deletes a line NREKI did not write.
    it("--force leaves a marker line NREKI never wrote untouched and says why", () => {
        fs.writeFileSync(path.join(tmpDir, "AGENTS.md"), "NREKI MCP instructions — our own notes\n");
        const result = runInit({ cwd: tmpDir, agent: "generic", force: true });
        expect(result.actions[0].op).toBe("skipped");
        expect(result.actions[0].note).toMatch(/mixed with your own text/);
        expect(fs.readFileSync(path.join(tmpDir, "AGENTS.md"), "utf-8")).toBe("NREKI MCP instructions — our own notes\n");
    });

    it("--dry-run does not write to disk", () => {
        const result = runInit({ cwd: tmpDir, agent: "generic", dryRun: true });
        expect(result.actions[0].op).toBe("created");
        expect(fs.existsSync(path.join(tmpDir, "AGENTS.md"))).toBe(false);
    });

    // Regression (pre-v12.1.0): --force rewrote the WHOLE user file.
    it("--force replaces only a legacy NREKI block and keeps the user's content", () => {
        const legacy =
            "# Team rules\n- always write tests\n\n" + LEGACY_AGENTS_BLOCK + "\n" +
            "## 1. Deployment notes\nship on fridays\n";
        fs.writeFileSync(path.join(tmpDir, "AGENTS.md"), legacy);
        const result = runInit({ cwd: tmpDir, agent: "generic", force: true });
        expect(result.actions[0].op).toBe("rewritten");
        const final = fs.readFileSync(path.join(tmpDir, "AGENTS.md"), "utf-8");
        expect(final).toContain("# Team rules\n- always write tests");
        // A numbered team section right after the block used to be taken for NREKI's (F7).
        expect(final).toContain("## 1. Deployment notes\nship on fridays");
        expect(final).not.toContain("ZERO-CHATTER");
        expect(final).toContain("<!-- nreki:begin -->");
        expect(final.match(/NREKI MCP instructions/g)?.length).toBe(1);
    });

    it("--force on a sentinel block is idempotent and keeps surrounding content", () => {
        fs.writeFileSync(path.join(tmpDir, "AGENTS.md"), "# mine\nkeep me\n");
        runInit({ cwd: tmpDir, agent: "generic" });
        runInit({ cwd: tmpDir, agent: "generic", force: true });
        runInit({ cwd: tmpDir, agent: "generic", force: true });
        const final = fs.readFileSync(path.join(tmpDir, "AGENTS.md"), "utf-8");
        expect(final.startsWith("# mine\nkeep me\n")).toBe(true);
        expect(final.match(/<!-- nreki:begin -->/g)?.length).toBe(1);
        expect(final.match(/<!-- nreki:end -->/g)?.length).toBe(1);
    });
});

describe("runInit — claude", () => {
    it("installs CLAUDE.md + SKILL.md + enforcer hook + settings", () => {
        const result = runInit({ cwd: tmpDir, agent: "claude" });
        expect(result.agent).toBe("claude");
        expect(fs.existsSync(path.join(tmpDir, "CLAUDE.md"))).toBe(true);
        // Claude Code loads project skills from .claude/skills/<name>/SKILL.md only.
        expect(fs.existsSync(path.join(tmpDir, ".claude", "skills", "nreki-optimizer", "SKILL.md"))).toBe(true);
        expect(fs.existsSync(path.join(tmpDir, "SKILL.md"))).toBe(false);
        expect(fs.existsSync(path.join(tmpDir, ".claude", "hooks", "nreki-enforcer.mjs"))).toBe(true);
        expect(fs.existsSync(path.join(tmpDir, ".claude", "settings.json"))).toBe(true);
        const entries = listIn(readJson(path.join(tmpDir, ".claude", "settings.json")), "hooks", "PreToolUse");
        expect(entries.some(entry => jsonAt(entry, "matcher") === "Read")).toBe(true);
    });

    it("does not duplicate matchers in an existing settings.json", () => {
        const settingsPath = path.join(tmpDir, ".claude", "settings.json");
        fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
        const original = {
            hooks: {
                PreToolUse: [
                    { matcher: "Read", hooks: [{ type: "command", command: "node .claude/hooks/nreki-enforcer.mjs" }] },
                ],
            },
        };
        fs.writeFileSync(settingsPath, JSON.stringify(original, null, 2), "utf-8");

        const result = runInit({ cwd: tmpDir, agent: "claude" });
        const settingsAction = result.actions.find(a => a.path.endsWith("settings.json"));
        // 8 of 9 matchers still need to be added; "Read" already exists.
        expect(settingsAction?.op).toBe("merged");
        const readEntries = listIn(readJson(settingsPath), "hooks", "PreToolUse").filter(entry => jsonAt(entry, "matcher") === "Read");
        expect(readEntries).toHaveLength(1);
        // The relative command failed on every call once the agent's shell left the project root (A/B of 2026-12-17).
        expect(jsonAt(readEntries[0], "hooks")).toEqual([{ type: "command", command: 'node "${CLAUDE_PROJECT_DIR}/.claude/hooks/nreki-enforcer.mjs"' }]);
    });

    const NOT_AN_OBJECT = "settings.json is not a JSON object";
    it.each([
        ["[]", NOT_AN_OBJECT], ["null", NOT_AN_OBJECT], ["\"text\"", NOT_AN_OBJECT], ["7", NOT_AN_OBJECT],
        ["{\"hooks\":[]}", ODD_CLAUDE_HOOKS], ["{\"hooks\":\"none\"}", ODD_CLAUDE_HOOKS],
        ["{\"hooks\":{\"PreToolUse\":{\"matcher\":\"Read\"}}}", ODD_CLAUDE_HOOKS], ["{\"hooks\":{\"Stop\":\"x\"}}", ODD_CLAUDE_HOOKS],
    ])("does not touch a settings.json that holds %s, in the project or in the home folder", (text, note) => {
        for (const root of [tmpDir, homeDir]) {
            const settingsPath = path.join(root, ".claude", "settings.json");
            fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
            fs.writeFileSync(settingsPath, text);
            const actions = root === tmpDir ? runInit({ cwd: root, agent: "claude" }).actions : registerGlobalAgent("claude", { home: root, version: "14.4.0" });
            expect(actions.find(a => a.path.endsWith("settings.json"))).toMatchObject({ op: "skipped", note });
            expect(fs.readFileSync(settingsPath, "utf-8")).toBe(text);
        }
    });

    it("installs beside entries that it does not understand, and takes only its own away", () => {
        const settingsPath = path.join(tmpDir, ".claude", "settings.json");
        const strange = [null, "text", 3, { matcher: "Read" }, { matcher: "Bash", hooks: [] }];
        fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
        fs.writeFileSync(settingsPath, JSON.stringify({ hooks: { PreToolUse: strange } }));

        expect(runInit({ cwd: tmpDir, agent: "claude" }).actions.find(a => a.path.endsWith("settings.json"))?.op).toBe("merged");
        const settings = objectIn(readJson(settingsPath));
        expect(listIn(settings, "hooks", "PreToolUse").slice(0, 4)).toEqual(strange.slice(0, 4));
        expect(listIn(settings, "hooks", "PreToolUse", 4, "hooks").map(isNrekiHookCommand)).toEqual([true]);

        expect(removeClaudeHooks(settings)).toBeGreaterThan(1);
        // An entry that only held NREKI's hook goes with it; the empty one of the user became such an entry.
        expect(settings).toEqual({ hooks: { PreToolUse: strange.slice(0, 4) } });
        const own = { hooks: { PreToolUse: [{ matcher: "Bash", hooks: [] }] } };
        expect(removeClaudeHooks(own)).toBe(0);
        expect(own).toEqual({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [] }] } });
    });

    it("upgrades legacy enforcer hook (no cwdPosix marker)", () => {
        const hookPath = path.join(tmpDir, ".claude", "hooks", "nreki-enforcer.mjs");
        fs.mkdirSync(path.dirname(hookPath), { recursive: true });
        fs.writeFileSync(hookPath, "// legacy hook without security hardening\n");

        const result = runInit({ cwd: tmpDir, agent: "claude" });
        const hookAction = result.actions.find(a => a.path.endsWith("nreki-enforcer.mjs"));
        expect(hookAction?.op).toBe("rewritten");
        const final = fs.readFileSync(hookPath, "utf-8");
        expect(final).toContain("nreki-enforcer:v12");
        expect(final).toContain("cwdPosix"); // older servers' auto-patch must not mistake the current hook for a legacy one
    });
});

describe("runInit — cursor", () => {
    it("creates .cursor/rules/nreki.mdc with frontmatter", () => {
        const result = runInit({ cwd: tmpDir, agent: "cursor" });
        const mdcPath = path.join(tmpDir, ".cursor", "rules", "nreki.mdc");
        expect(fs.existsSync(mdcPath)).toBe(true);
        const content = fs.readFileSync(mdcPath, "utf-8");
        expect(content.startsWith("---")).toBe(true);
        expect(content).toContain("alwaysApply: true");
        expect(content).toContain("# NREKI ACTIVE");
    });
});

describe("runInit — cline", () => {
    it("creates .clinerules/nreki.md", () => {
        const result = runInit({ cwd: tmpDir, agent: "cline" });
        const mdPath = path.join(tmpDir, ".clinerules", "nreki.md");
        expect(fs.existsSync(mdPath)).toBe(true);
        expect(fs.readFileSync(mdPath, "utf-8")).toContain("# NREKI ACTIVE");
    });
});

describe("runInit — copilot", () => {
    it("creates .github/copilot-instructions.md", () => {
        const result = runInit({ cwd: tmpDir, agent: "copilot" });
        const p = path.join(tmpDir, ".github", "copilot-instructions.md");
        expect(fs.existsSync(p)).toBe(true);
        expect(fs.readFileSync(p, "utf-8")).toContain("NREKI MCP instructions");
    });

    it("appends to existing .github/copilot-instructions.md without marker", () => {
        const p = path.join(tmpDir, ".github", "copilot-instructions.md");
        fs.mkdirSync(path.dirname(p), { recursive: true });
        fs.writeFileSync(p, "# user copilot rules\n- be terse\n");
        const result = runInit({ cwd: tmpDir, agent: "copilot" });
        expect(result.actions[0].op).toBe("appended");
        const final = fs.readFileSync(p, "utf-8");
        expect(final).toContain("# user copilot rules");
        expect(final).toContain("NREKI MCP instructions");
    });
});

describe("runInit — agent auto-detection end-to-end", () => {
    it("picks claude when .claude exists and writes claude files only", () => {
        fs.mkdirSync(path.join(tmpDir, ".claude"));
        const result = runInit({ cwd: tmpDir, home: homeDir });
        expect(result.agent).toBe("claude");
        expect(fs.existsSync(path.join(tmpDir, "CLAUDE.md"))).toBe(true);
        expect(fs.existsSync(path.join(tmpDir, "AGENTS.md"))).toBe(false);
        expect(fs.existsSync(path.join(tmpDir, ".cursor"))).toBe(false);
    });

    it("picks cursor when .cursorrules exists and skips claude files", () => {
        fs.writeFileSync(path.join(tmpDir, ".cursorrules"), "user rules\n");
        const result = runInit({ cwd: tmpDir, home: homeDir });
        expect(result.agent).toBe("cursor");
        expect(fs.existsSync(path.join(tmpDir, ".cursor", "rules", "nreki.mdc"))).toBe(true);
        expect(fs.existsSync(path.join(tmpDir, "CLAUDE.md"))).toBe(false);
        expect(fs.existsSync(path.join(tmpDir, "AGENTS.md"))).toBe(false);
    });
});
