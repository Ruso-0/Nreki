/**
 * Audit 2026-12-04 A3: Claude Code's enforcer hook works in CLAUDE_PROJECT_DIR,
 * the server published itself only in its workspace. With the workspace in
 * another folder (NREKI_PROJECT_ROOT on a sub-package, project_root, an
 * absolute path elsewhere, MCP roots) the hook saw no server: it stopped sizing
 * Reads and wrote no receipts or bindings (a /clear went unnoticed). After a
 * switch, relative paths resolved in the new workspace without saying so.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ListRootsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { CognitiveEnforcer } from "../src/hooks/cognitive-enforcer.js";
import { hookDirFor, publishHookMarker } from "../src/hooks/hook-dir.js";
import { objectIn, readJson } from "./json-file.js";
import { defined } from "./defined.js";
import type { JsonObject } from "../src/utils/json.js";
import { toolText } from "./tool-text.js";

const repoRoot = path.resolve(__dirname, "..");
const HOOK = path.join(repoRoot, "templates", "hooks", "nreki-enforcer.mjs");
const SESSION = "session-hookroot-0001";
const AFTER_CLEAR = "session-hookroot-0002";
/** A code file well over the hook's Read budget (6000 tokens ≈ 24 000 chars). */
const BIG = Array.from({ length: 900 }, (_, i) => `export function f${i}(x: number): number { return x + ${i}; }`).join("\n") + "\n";

let parent: string;
let sub: string;

beforeEach(() => {
    parent = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-a3-"));
    sub = path.join(parent, "packages", "app");
    fs.mkdirSync(path.join(sub, "src"), { recursive: true });
    fs.writeFileSync(path.join(parent, "package.json"), "{\"name\":\"mono\",\"private\":true}\n");
    fs.writeFileSync(path.join(sub, "package.json"), "{\"name\":\"app\"}\n");
    fs.writeFileSync(path.join(sub, "src", "mod.ts"), "export const mod = 1;\n");
    fs.writeFileSync(path.join(parent, "big.ts"), BIG);
});

afterEach(() => {
    fs.rmSync(parent, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

/** The real hook, run by Claude Code in `projectDir`. */
function runHook(projectDir: string, payload: JsonObject): { status: number | null; stderr: string } {
    const run = spawnSync(process.execPath, [HOOK], {
        cwd: projectDir,
        env: { ...process.env, CLAUDE_PROJECT_DIR: projectDir },
        input: JSON.stringify(payload),
        encoding: "utf8",
    });
    return { status: run.status, stderr: run.stderr };
}

function nativeRead(projectDir: string, file: string, session: string): void {
    const lines = fs.readFileSync(file, "utf8").split("\n").length;
    const run = runHook(projectDir, {
        hook_event_name: "PostToolUse", session_id: session, tool_name: "Read",
        tool_input: { file_path: file },
        tool_response: { type: "text", file: { filePath: file, content: "…", numLines: lines, startLine: 1, totalLines: lines } },
    });
    expect(run.status, run.stderr).toBe(0);
}

describe("A3: the hook's folder (unit)", () => {
    it("is Claude Code's folder only under Claude Code, and only when it is not the workspace", () => {
        const env = { CLAUDE_CODE_SESSION_ID: SESSION };
        expect(hookDirFor(sub, {}, parent)).toBeNull();
        expect(hookDirFor(sub, env, parent)).toBe(path.resolve(parent));
        expect(hookDirFor(parent, env, parent)).toBeNull();
        expect(hookDirFor(sub, { ...env, CLAUDE_PROJECT_DIR: parent }, sub)).toBe(path.resolve(parent));
        expect(hookDirFor(sub, env, os.homedir())).toBeNull();
        expect(hookDirFor(sub, env, path.join(parent, "missing"))).toBeNull();
    });

    it("the marker there holds the read token only and goes away", () => {
        const token = crypto.randomBytes(32).toString("hex");
        const remove = publishHookMarker(parent, token);
        const marker = path.join(parent, ".nreki", "sessions", String(process.pid));
        const parsed = objectIn(readJson(marker));
        expect(parsed.readToken).toBe(token);
        expect(parsed).not.toHaveProperty("token");
        if (process.platform !== "win32") expect(fs.statSync(marker).mode & 0o777).toBe(0o600);
        remove();
        expect(fs.existsSync(marker)).toBe(false);
    });

    it("receipts and bindings the hook writes in its folder count for a server rooted in a sub-package", () => {
        const token = crypto.randomBytes(32).toString("hex");
        const remove = publishHookMarker(parent, token);
        try {
            const mod = path.join(sub, "src", "mod.ts");
            nativeRead(parent, mod, SESSION);

            const enforcer = new CognitiveEnforcer(sub, "new-session");
            enforcer.configureNativeReads({ readToken: token, launchSession: SESSION, hookRoot: parent });
            enforcer.bindToolUse(undefined, "claude-code");
            expect(enforcer.hasNativeRead(mod)).toBe(true);

            // /clear: the hook binds the next MCP call to the new session, in its folder.
            const bound = runHook(parent, {
                hook_event_name: "PreToolUse", session_id: AFTER_CLEAR, tool_name: "mcp__nreki__nreki_code",
                tool_use_id: "toolu_hookroot_1", tool_input: { action: "read", path: "src/mod.ts" },
            });
            expect(bound.status, bound.stderr).toBe(0);
            expect(enforcer.bindToolUse("toolu_hookroot_1", "claude-code")).toBe(true);
            expect(enforcer.activeClientSession()).toBe(AFTER_CLEAR);
            expect(enforcer.hasNativeRead(mod)).toBe(false); // that read was the old session's
        } finally {
            remove();
        }
    });
});

// ─── The built server (npm run build) ───────────────────────────────

const builtServer = path.join(repoRoot, "dist", "index.js");

async function startBuiltServer(cwd: string, env: Record<string, string>, roots: string[] | null = null) {
    if (!fs.existsSync(builtServer)) throw new Error("Run npm run build before the built-server test.");
    const transport = new StdioClientTransport({
        command: process.execPath,
        args: [builtServer],
        cwd,
        env: { ...getDefaultEnvironment(), VITEST: "true", NREKI_PROJECT_ROOT: "", NREKI_TRUST_DIR: process.env.NREKI_TRUST_DIR ?? "", ...env },
        stderr: "ignore",
    });
    const client = new Client({ name: "a3-test", version: "1.0.0" }, { capabilities: roots ? { roots: { listChanged: true } } : {} });
    if (roots) {
        client.setRequestHandler(ListRootsRequestSchema, async () => ({
            roots: roots.map(dir => ({ uri: pathToFileURL(dir).href, name: path.basename(dir) })),
        }));
    }
    await client.connect(transport);
    const pid = defined(transport.pid);
    return {
        client,
        pid,
        close: async () => {
            await client.close();
            for (let i = 0; i < 50; i++) {
                try { process.kill(pid, 0); } catch { return; }
                await new Promise(ok => setTimeout(ok, 100));
            }
        },
    };
}

async function call(client: Client, name: string, args: JsonObject): Promise<{ text: string; isError: boolean }> {
    const r = await client.callTool({ name, arguments: args });
    return { text: toolText(r), isError: r.isError === true };
}

describe("A3: built server", () => {
    it("NREKI_PROJECT_ROOT on a sub-package: the hook in Claude Code's folder sees the server and sizes Reads", async () => {
        const server = await startBuiltServer(parent, { NREKI_PROJECT_ROOT: sub, CLAUDE_CODE_SESSION_ID: SESSION });
        const hookMarker = path.join(parent, ".nreki", "sessions", String(server.pid));
        try {
            const marker = objectIn(readJson(hookMarker));
            expect(marker.readToken).toMatch(/^[a-f0-9]{64}$/);
            expect(marker).not.toHaveProperty("token");
            expect(fs.existsSync(path.join(sub, ".nreki", "sessions", String(server.pid)))).toBe(true);

            const gate = runHook(parent, {
                hook_event_name: "PreToolUse", session_id: SESSION, tool_name: "Read",
                tool_use_id: "toolu_hookroot_gate", tool_input: { file_path: path.join(parent, "big.ts") },
            });
            expect(gate.status, gate.stderr).toBe(2);
            expect(gate.stderr).toContain("NREKI");
        } finally {
            await server.close();
        }
        expect(fs.existsSync(hookMarker)).toBe(false);
    }, 60_000);

    it("expired receipts the hook left in Claude Code's folder are swept at boot; fresh ones stay", async () => {
        const receipts = path.join(parent, ".nreki", "receipts");
        const stale = path.join(receipts, AFTER_CLEAR, "stale-receipt");
        const fresh = path.join(receipts, SESSION, "fresh-receipt");
        for (const file of [stale, fresh]) {
            fs.mkdirSync(path.dirname(file), { recursive: true });
            fs.writeFileSync(file, "{}\n");
        }
        const threeHoursAgo = new Date(Date.now() - 3 * 60 * 60 * 1000);
        fs.utimesSync(stale, threeHoursAgo, threeHoursAgo);
        const server = await startBuiltServer(parent, { NREKI_PROJECT_ROOT: sub, CLAUDE_CODE_SESSION_ID: SESSION });
        try {
            for (let i = 0; i < 50 && fs.existsSync(stale); i++) await new Promise(ok => setTimeout(ok, 100));
            expect(fs.existsSync(stale)).toBe(false);
            expect(fs.existsSync(path.dirname(stale))).toBe(false);
            expect(fs.existsSync(fresh)).toBe(true);
        } finally {
            await server.close();
        }
    }, 60_000);

    it("outside Claude Code nothing is written in the launch folder", async () => {
        const server = await startBuiltServer(parent, { NREKI_PROJECT_ROOT: sub, CLAUDE_CODE_SESSION_ID: "" });
        try {
            expect(fs.existsSync(path.join(sub, ".nreki", "sessions", String(server.pid)))).toBe(true);
            expect(fs.existsSync(path.join(parent, ".nreki", "sessions", String(server.pid)))).toBe(false);
        } finally {
            await server.close();
        }
    }, 60_000);

    it("after a switch to another root, a relative path names the workspace it resolved in", async () => {
        const projectA = path.join(parent, "alpha");
        const projectB = path.join(parent, "beta");
        for (const [dir, file, body] of [[projectA, "alpha.ts", "export const alphaCondor = 1;\n"], [projectB, "beta.ts", "export const betaJaguar = 2;\n"]]) {
            fs.mkdirSync(dir, { recursive: true });
            fs.writeFileSync(path.join(dir, "package.json"), "{}\n");
            fs.writeFileSync(path.join(dir, file), body);
        }
        const server = await startBuiltServer(projectA, { CLAUDE_CODE_SESSION_ID: "" }, [projectA, projectB]);
        try {
            const absolute = await call(server.client, "nreki_navigate", { action: "outline", path: path.join(projectB, "beta.ts") });
            expect(absolute.isError, absolute.text).toBe(false);
            expect(absolute.text).not.toContain("[Workspace:");

            const relative = await call(server.client, "nreki_code", { action: "read", path: "beta.ts" });
            expect(relative.isError, relative.text).toBe(false);
            expect(relative.text).toContain(`[Workspace: ${JSON.stringify("beta")}]`);
            expect(relative.text).toContain("betaJaguar");
        } finally {
            await server.close();
        }
    }, 60_000);
});
