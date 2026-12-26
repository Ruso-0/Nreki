/**
 * Pre-13.4.0 closure: the four release blockers, each scenario as specified.
 *
 *  F14  A native Read counts only for the Claude Code session that made it, and
 *       only once it succeeded (PostToolUse); the server learns its session per
 *       MCP call (`_meta["claudecode/toolUseId"]` + the hook's binding), also
 *       after /clear; two Reads at once keep both receipts; deinit removes both
 *       hook events.
 *  F4   The audit origin is one of three exclusive egress policies: loopback,
 *       remote (public on every resolution) or authorized private staging
 *       (pinned to its first addresses and port).
 *  F3   A late roots/list answer cannot give back a folder the client stopped
 *       sharing; a client without roots keeps its launch/explicit binding.
 *  F6   The footer names the tsconfig it checked in every mode, finds consumers
 *       that reach the edited file through re-exports under another tsconfig,
 *       and says so when a limit cut the search short.
 *
 * Every scenario but the no-roots guard fails on the 13.3.0 working tree.
 * The end-to-end tests run the built server: `npm run build` first.
 */
import crypto from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net, { type AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ListRootsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import * as ts from "typescript";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { AstSandbox } from "../src/ast-sandbox.js";
import { ChronosMemory } from "../src/chronos-memory.js";
import { handleBatchEdit } from "../src/handlers/code/edit.js";
import { buildValidationBanner } from "../src/handlers/code/validation-banner.js";
import { CognitiveEnforcer } from "../src/hooks/cognitive-enforcer.js";
import { registerGlobalAgent, unregisterGlobalAll } from "../src/init/global-register.js";
import { runInit } from "../src/init/init-runner.js";
import { NrekiKernel } from "../src/kernel/nreki-kernel.js";
import { OtherConfigScanner } from "../src/kernel/other-configs.js";
import { ASTParser } from "../src/parser.js";
import type { RouterDependencies } from "../src/router.js";
import { auditEgressPolicy, startEgressProxy, vetDestination, type EgressLookup } from "../src/utils/audit-egress.js";

const repoRoot = path.resolve(__dirname, "..");
const HOOK = path.join(repoRoot, "templates", "hooks", "nreki-enforcer.mjs");
const SERVER = path.join(repoRoot, "dist", "index.js");

const dirs: string[] = [];
const cleanups: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
    while (cleanups.length > 0) {
        try { await cleanups.pop()!(); } catch { /* already closed */ }
    }
    vi.unstubAllEnvs();
    for (const dir of dirs.splice(0)) {
        try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }); } catch { /* Windows: a handle lingers */ }
    }
});

function tmp(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    dirs.push(dir);
    return dir;
}

function write(base: string, rel: string, content: string): string {
    const full = path.join(base, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, "utf8");
    return full;
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** A built NREKI server over stdio, as an MCP client starts it. */
async function startServer(cwd: string, opts: {
    clientName?: string;
    roots?: (request: number) => Promise<string[]>;
    env?: Record<string, string>;
} = {}): Promise<{ client: Client; stderr: () => string }> {
    if (!fs.existsSync(SERVER)) throw new Error("Run npm run build before the end-to-end tests.");
    const transport = new StdioClientTransport({
        command: process.execPath,
        args: [SERVER],
        cwd,
        env: {
            ...getDefaultEnvironment(),
            VITEST: "true",
            NREKI_SEMANTIC: "off",
            NREKI_TRUST_DIR: path.join(cwd, ".nreki-trust"),
            ...opts.env,
        },
        stderr: "pipe",
    });
    let stderr = "";
    transport.stderr?.on("data", chunk => { stderr += String(chunk); });
    const client = new Client(
        { name: opts.clientName ?? "pre-13-4-0-test", version: "1.0.0" },
        { capabilities: opts.roots ? { roots: { listChanged: true } } : {} },
    );
    if (opts.roots) {
        const answer = opts.roots;
        let request = 0;
        client.setRequestHandler(ListRootsRequestSchema, async () => ({
            roots: (await answer(++request)).map(dir => ({ uri: pathToFileURL(dir).href, name: path.basename(dir) })),
        }));
    }
    await client.connect(transport);
    cleanups.push(() => client.close());
    return { client, stderr: () => stderr };
}

async function call(client: Client, name: string, args: Record<string, unknown>, toolUseId?: string): Promise<{ text: string; isError: boolean }> {
    const r = await client.callTool({
        name,
        arguments: args,
        ...(toolUseId ? { _meta: { "claudecode/toolUseId": toolUseId } } : {}),
    });
    return {
        text: (r.content as Array<{ text?: string }>).map(c => c.text ?? "").join("\n"),
        isError: r.isError === true,
    };
}

async function navigateUntil(client: Client, args: Record<string, unknown>, needle: string): Promise<string> {
    let text = "";
    for (let i = 0; i < 40; i++) {
        text = (await call(client, "nreki_navigate", args)).text;
        if (text.includes(needle)) break;
        await sleep(250);
    }
    return text;
}

// ─── F14 ────────────────────────────────────────────────────────────────

// 60 functions of 3 lines each: fnN is lines 3N+1..3N+3, past the 100-line blind-edit threshold.
const SOURCE = Array.from({ length: 60 }, (_, i) => `export function fn${i}(x: number): number {\n  return x + ${i};\n}`).join("\n") + "\n";
const TOTAL_LINES = SOURCE.split("\n").length; // Claude Code counts the empty last line too
const linesOf = (n: number) => ({ startLine: 3 * n + 1, numLines: 3 });
const SESSION_A = "session-aaaa-1111";
const SESSION_A_AFTER_CLEAR = "session-aaaa-2222";
const SESSION_B = "session-bbbb-1111";

const hookEnv: NodeJS.ProcessEnv = (() => {
    const { CLAUDE_PID: _pid, CLAUDE_CODE_SESSION_ID: _sid, ...rest } = process.env;
    return rest;
})();

/** Run the hook as Claude Code does (several may run at once). */
function runHook(project: string, payload: Record<string, unknown>): Promise<void> {
    return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [HOOK], {
            cwd: project,
            env: { ...hookEnv, CLAUDE_PROJECT_DIR: project },
            stdio: ["pipe", "ignore", "pipe"],
        });
        let stderr = "";
        child.stderr.on("data", chunk => { stderr += String(chunk); });
        child.on("error", reject);
        child.on("close", code => (code === 0 ? resolve() : reject(new Error(`hook exited ${code}: ${stderr}`))));
        child.stdin.end(JSON.stringify(payload));
    });
}

const newToolUseId = (): string => `toolu_${crypto.randomBytes(9).toString("hex")}`;

/** Claude Code's Read returned `lines` (default: the whole file) to `session`. */
function readDone(project: string, file: string, session: string, lines?: { startLine: number; numLines: number }): Promise<void> {
    return runHook(project, {
        hook_event_name: "PostToolUse", session_id: session, tool_name: "Read", tool_use_id: newToolUseId(),
        tool_input: lines ? { file_path: file, offset: lines.startLine, limit: lines.numLines } : { file_path: file },
        tool_response: {
            type: "text",
            file: { filePath: file, content: "…", numLines: lines?.numLines ?? TOTAL_LINES, startLine: lines?.startLine ?? 1, totalLines: TOTAL_LINES },
        },
    });
}

/** A live NREKI server on `project` that Claude Code launched for `session`, in this process. */
function liveServer(project: string, pid: number, session: string): CognitiveEnforcer {
    const readToken = crypto.randomBytes(32).toString("hex");
    write(project, path.join(".nreki", "sessions", String(pid)), JSON.stringify({ startedAt: new Date().toISOString(), readToken }));
    const enforcer = new CognitiveEnforcer(project, "new-session");
    enforcer.configureNativeReads({ readToken, launchSession: session });
    enforcer.bindToolUse(undefined, "claude-code");
    return enforcer;
}

const replaceFn = (n: number) => ({
    edits: [{ path: "src/service.ts", symbol: `fn${n}`, new_code: `export function fn${n}(x: number): number {\n  return x - ${n};\n}` }],
});
const credited = (enforcer: CognitiveEnforcer, n: number): boolean => !enforcer.evaluate("nreki_code", "batch_edit", replaceFn(n)).blocked;

function receiptFiles(project: string): string[] {
    const root = path.join(project, ".nreki", "receipts");
    if (!fs.existsSync(root)) return [];
    return fs.readdirSync(root).flatMap(session => fs.readdirSync(path.join(root, session)).filter(f => f.endsWith(".json")));
}

function f14Project(): { project: string; file: string } {
    const project = tmp("nreki-pre1340-f14-");
    write(project, "package.json", "{}\n");
    return { project, file: write(project, "src/service.ts", SOURCE) };
}

// Two live processes for the in-process servers: this test and its parent.
const PID_A = process.pid;
const PID_B = process.ppid;

describe("F14: native Read receipts belong to one session", () => {
    it("A/B isolation: a Read counts for the reading session's server only, and a session no server serves counts for none", async () => {
        const { project, file } = f14Project();
        const a = liveServer(project, PID_A, SESSION_A);
        const b = liveServer(project, PID_B, SESSION_B);

        await readDone(project, file, SESSION_A, linesOf(10));
        expect(credited(a, 10)).toBe(true);
        expect(credited(b, 10)).toBe(false);

        // v7 gave a Read from a session it could not place to every live server.
        await readDone(project, file, "session-zzzz-9999");
        expect(credited(a, 50)).toBe(false);
        expect(credited(b, 50)).toBe(false);
    });

    it("a cancelled, failed, not-text or vanished Read credits nothing", async () => {
        const { project, file } = f14Project();
        const a = liveServer(project, PID_A, SESSION_A);
        const read = { session_id: SESSION_A, tool_name: "Read", tool_input: { file_path: file } };

        // Before the Read runs (v7 wrote the receipt here, so a Read the user then cancelled counted).
        await runHook(project, { hook_event_name: "PreToolUse", tool_use_id: newToolUseId(), ...read });
        // Claude Code reports a failed or interrupted Read as PostToolUseFailure.
        await runHook(project, { hook_event_name: "PostToolUseFailure", tool_use_id: newToolUseId(), ...read, error: "Interrupted by user", is_interrupt: true });
        // A response that reports an error (object, string or content-block array), and one that is not the file's text.
        await runHook(project, { hook_event_name: "PostToolUse", tool_use_id: newToolUseId(), ...read, tool_response: { is_error: true, error: "EACCES" } });
        await runHook(project, { hook_event_name: "PostToolUse", tool_use_id: newToolUseId(), ...read, tool_response: "<tool_use_error>File content exceeds maximum allowed tokens.</tool_use_error>" });
        await runHook(project, { hook_event_name: "PostToolUse", tool_use_id: newToolUseId(), ...read, tool_response: [{ type: "text", text: "<tool_use_error>Permission denied</tool_use_error>" }] });
        await runHook(project, { hook_event_name: "PostToolUse", tool_use_id: newToolUseId(), ...read, tool_response: { type: "file_unchanged", file: { filePath: file } } });
        // A 1-line shell dump whose stdout came back empty credits nothing.
        await runHook(project, {
            hook_event_name: "PostToolUse", session_id: SESSION_A, tool_name: "Bash", tool_use_id: newToolUseId(),
            tool_input: { command: `sed -n '31p' src/service.ts` }, tool_response: { stdout: "" },
        });
        // The file is gone when the hook runs.
        const gone = write(project, "src/gone.ts", SOURCE);
        fs.unlinkSync(gone);
        await readDone(project, gone, SESSION_A);

        expect(credited(a, 10)).toBe(false);
        expect(receiptFiles(project)).toEqual([]);
    });

    it("two Reads finishing at once keep both receipts", async () => {
        const { project, file } = f14Project();
        const a = liveServer(project, PID_A, SESSION_A);

        await Promise.all([10, 30, 40, 50].map(n => readDone(project, file, SESSION_A, linesOf(n))));

        expect(receiptFiles(project)).toHaveLength(4);
        for (const n of [10, 30, 40, 50]) expect(credited(a, n), `fn${n}`).toBe(true);
        expect(credited(a, 20)).toBe(false);
    });

    it("/clear: the server follows its session through _meta claudecode/toolUseId; the old session and another server stay out", async () => {
        const { project, file } = f14Project();
        // Long enough that "[L1–L11 unchanged since <receipt>]" (≤ 21 tokens for any random receipt id)
        // is always shorter than the file (56 tokens): read.ts sends the whole file when a delta is not.
        const fragile = write(project, "src/fragile.ts", [
            "export const LIMIT = 10;",
            "export const FLOOR = 0;",
            "",
            "export function clamp(x: number): number {",
            "  return Math.min(LIMIT, Math.max(FLOOR, x));",
            "}",
            "",
            "export function risky(x: number): number {",
            "  return x + 1;",
            "}",
            "",
        ].join("\n"));
        vi.stubEnv("NREKI_TRUST_DIR", path.join(project, ".nreki-trust"));
        const seededChronos = new ChronosMemory(project);
        for (let t = 0; t < 4; t++) seededChronos.recordTrip(fragile, "err");
        seededChronos.forcePersist();

        const { client } = await startServer(project, { clientName: "claude-code", env: { CLAUDE_CODE_SESSION_ID: SESSION_A } });
        const b = liveServer(project, PID_A, SESSION_B); // a second session's server on the same project
        /** "blocked" (a blind edit), or "edited" once the change is on disk. */
        const edit = async (n: number, toolUseId?: string): Promise<string> => {
            // Repeated blocks on one file trip the circuit breaker, which then answers for the next call.
            await call(client, "nreki_guard", { action: "reset" });
            const { text } = await call(client, "nreki_code", { action: "batch_edit", ...replaceFn(n) }, toolUseId);
            if (/Blind batch_edit/.test(text)) return "blocked";
            return fs.readFileSync(file, "utf8").includes(`return x - ${n};`) ? "edited" : text;
        };
        const editFragile = async (val: number): Promise<string> => {
            await call(client, "nreki_guard", { action: "reset" });
            const { text } = await call(client, "nreki_code", {
                action: "batch_edit",
                edits: [{ path: "src/fragile.ts", symbol: "risky", new_code: `export function risky(x: number): number {\n  return x + ${val};\n}` }],
            });
            if (/High Friction File/.test(text)) return "high-friction-blocked";
            return fs.readFileSync(fragile, "utf8").includes(`return x + ${val};`) ? "edited" : text;
        };
        /** Claude Code calls NREKI for `session`: its PreToolUse hook binds the call id first. */
        const editFrom = async (session: string, n: number): Promise<string> => {
            const id = newToolUseId();
            await runHook(project, { hook_event_name: "PreToolUse", session_id: session, tool_name: "mcp__nreki__nreki_code", tool_use_id: id, tool_input: { action: "batch_edit" } });
            return edit(n, id);
        };

        expect(await edit(10)).toBe("blocked");
        // Another session's Read is not this server's.
        await readDone(project, file, SESSION_B, linesOf(10));
        expect(await edit(10)).toBe("blocked");
        expect(credited(b, 10)).toBe(true);
        // The launch session's own Read is (CLAUDE_CODE_SESSION_ID, client "claude-code").
        await readDone(project, file, SESSION_A, linesOf(10));
        expect(await edit(10)).toBe("edited");

        // Before /clear: MCP read credits Chronos on a small high-friction file and issues a SessionOutput receipt.
        expect(await editFragile(2)).toBe("high-friction-blocked");
        const firstRead = (await call(client, "nreki_code", { action: "read", path: "src/fragile.ts", _nreki_bypass: "chronos_recovery" })).text;
        const receiptId = /Read receipt: (\S+)/.exec(firstRead)?.[1];
        expect(receiptId).toBeTruthy();
        expect(await editFragile(2)).toBe("edited");
        const rereadBeforeClear = (await call(client, "nreki_code", { action: "read", path: "src/fragile.ts", _nreki_bypass: "chronos_recovery" })).text;
        const postEditReceipt = /Read receipt: (\S+)/.exec(rereadBeforeClear)?.[1]!;
        expect((await call(client, "nreki_code", { action: "read", path: "src/fragile.ts", since: postEditReceipt })).text)
            .toContain(`unchanged since ${postEditReceipt}`);

        // /clear: Claude Code keeps the server, the session id changes.
        expect(await editFrom(SESSION_A_AFTER_CLEAR, 20)).toBe("blocked");
        // Chronos read credit and SessionOutput receipts from before /clear are forgotten too.
        expect(await editFragile(3)).toBe("high-friction-blocked");
        const afterClearDelta = (await call(client, "nreki_code", { action: "read", path: "src/fragile.ts", since: postEditReceipt })).text;
        expect(afterClearDelta).not.toContain("unchanged since");
        expect(afterClearDelta).toContain("return x + 2;");

        await readDone(project, file, SESSION_A_AFTER_CLEAR, linesOf(20));
        expect(await editFrom(SESSION_A_AFTER_CLEAR, 20)).toBe("edited");
        // What the session before /clear reads no longer counts…
        await readDone(project, file, SESSION_A, linesOf(30));
        expect(await editFrom(SESSION_A_AFTER_CLEAR, 30)).toBe("blocked");
        // …a call without the id keeps the session the last one named…
        await readDone(project, file, SESSION_A_AFTER_CLEAR, linesOf(40));
        expect(await edit(40)).toBe("edited");
        // …and the other session's server never sees the new session's Reads.
        expect(credited(b, 20)).toBe(false);
        expect(credited(b, 40)).toBe(false);
    }, 120_000);

    it("/clear, then another workspace: its server starts from the session that called last, not the launch session", async () => {
        const { project: first } = f14Project();
        const { project: second, file: secondFile } = f14Project();
        const { client } = await startServer(first, {
            clientName: "claude-code",
            env: { CLAUDE_CODE_SESSION_ID: SESSION_A, NREKI_EXTRA_ROOTS: second },
        });
        // /clear: the next call comes from a new session; the PreToolUse hook binds it in the first workspace.
        const id = newToolUseId();
        await runHook(first, {
            hook_event_name: "PreToolUse", session_id: SESSION_A_AFTER_CLEAR, tool_name: "mcp__nreki__nreki_guard",
            tool_use_id: id, tool_input: { action: "status" },
        });
        await call(client, "nreki_guard", { action: "status" }, id);
        // The server moves to the second workspace, where calls carry no call id.
        await call(client, "nreki_guard", { action: "status", project_root: second });
        const editSecond = async (n: number): Promise<string> => {
            await call(client, "nreki_guard", { action: "reset", project_root: second });
            const { text } = await call(client, "nreki_code", { action: "batch_edit", project_root: second, ...replaceFn(n) });
            if (/Blind batch_edit/.test(text)) return "blocked";
            return fs.readFileSync(secondFile, "utf8").includes(`return x - ${n};`) ? "edited" : text;
        };
        // There, the session after /clear read fn10 and the launch session read fn20.
        await readDone(second, secondFile, SESSION_A_AFTER_CLEAR, linesOf(10));
        await readDone(second, secondFile, SESSION_A, linesOf(20));
        expect(await editSecond(10)).toBe("edited");
        expect(await editSecond(20)).toBe("blocked");
    }, 120_000);

    it("deinit removes NREKI's PreToolUse and PostToolUse hooks (project and user scope) and the receipt folders", () => {
        const project = tmp("nreki-pre1340-deinit-");
        const home = tmp("nreki-pre1340-home-");
        write(project, "package.json", "{}\n");
        runInit({ cwd: project, home, agent: "claude", mcp: false });
        const settingsPath = path.join(project, ".claude", "settings.json");
        type Settings = { hooks?: Record<string, Array<{ matcher?: string; hooks: Array<{ type: string; command: string }> }>> };
        const wired = JSON.parse(fs.readFileSync(settingsPath, "utf8")) as Settings;
        expect(Object.keys(wired.hooks ?? {}).sort()).toEqual(["PostToolBatch", "PostToolUse", "PreToolUse", "SessionStart", "Stop"]);
        expect(wired.hooks!.PostToolUse.map(e => e.matcher)).toEqual(["Read", "Bash", "PowerShell", "Edit|Write|MultiEdit"]);
        expect(wired.hooks!.PreToolUse.map(e => e.matcher)).toContain("mcp__.*nreki.*");
        // A hook of the user's that shares NREKI's PostToolUse matcher stays.
        const mine = { type: "command", command: "node my-post-read.mjs" };
        wired.hooks!.PostToolUse[0].hooks.push(mine);
        fs.writeFileSync(settingsPath, JSON.stringify(wired, null, 2));
        write(project, ".nreki/receipts/abc/x.json", "{}");
        write(project, ".nreki/bindings/y.json", "{}");

        const run = spawnSync(process.execPath, [SERVER, "deinit"], {
            cwd: project,
            env: { ...getDefaultEnvironment(), NREKI_USER_HOME: home, HOME: home, USERPROFILE: home },
            encoding: "utf8",
        });
        expect(run.status, run.stderr).toBe(0);
        const after = JSON.parse(fs.readFileSync(settingsPath, "utf8")) as Settings;
        expect(JSON.stringify(after)).not.toContain("nreki-enforcer.mjs");
        expect(after.hooks).toEqual({ PostToolUse: [{ matcher: "Read", hooks: [mine] }] });
        expect(fs.existsSync(path.join(project, ".nreki", "receipts"))).toBe(false);
        expect(fs.existsSync(path.join(project, ".nreki", "bindings"))).toBe(false);

        registerGlobalAgent("claude", { home, version: "13.4.0" });
        const userSettings = path.join(home, ".claude", "settings.json");
        const global = JSON.parse(fs.readFileSync(userSettings, "utf8")) as Settings;
        expect(Object.keys(global.hooks ?? {}).sort()).toEqual(["PostToolBatch", "PostToolUse", "PreToolUse", "SessionStart", "Stop"]);
        unregisterGlobalAll(home);
        expect(fs.existsSync(userSettings) ? fs.readFileSync(userSettings, "utf8") : "").not.toMatch(/nreki/);
    }, 60_000);
});

// ─── F4 ─────────────────────────────────────────────────────────────────

const servers: http.Server[] = [];
afterEach(async () => {
    for (const s of servers.splice(0)) {
        s.closeAllConnections();
        await new Promise<void>(resolve => s.close(() => resolve()));
    }
});

async function serve(handler: http.RequestListener): Promise<number> {
    const server = http.createServer(handler);
    servers.push(server);
    await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => resolve());
    });
    return (server.address() as AddressInfo).port;
}

/** A plain HTTP request through the egress proxy. */
function viaProxy(proxyUrl: string, target: string): Promise<{ status: number; body: string }> {
    const proxy = new URL(proxyUrl);
    const url = new URL(target);
    return new Promise((resolve, reject) => {
        const req = http.request({ host: proxy.hostname, port: Number(proxy.port), method: "GET", path: target, headers: { host: url.host } });
        req.on("response", res => {
            let body = "";
            res.on("data", c => { body += c; });
            res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
        });
        req.on("error", reject);
        req.end();
    });
}

function connectViaProxy(proxyUrl: string, hostPort: string): Promise<number> {
    const proxy = new URL(proxyUrl);
    return new Promise((resolve, reject) => {
        const req = http.request({ host: proxy.hostname, port: Number(proxy.port), method: "CONNECT", path: hostPort });
        req.on("connect", (res, socket) => { socket.destroy(); resolve(res.statusCode ?? 0); });
        req.on("error", reject);
        req.end();
    });
}

const answers = (table: Record<string, string[]>): EgressLookup => async host => {
    const addresses = table[host];
    if (!addresses) throw new Error(`ENOTFOUND ${host}`);
    return addresses.map(address => ({ address, family: net.isIP(address) }));
};

describe("F4: three exclusive egress policies for the audit origin", () => {
    it("remote: an origin that answers with a private address on a later connection is refused (DNS rebinding)", async () => {
        let lookups = 0;
        const rebinding: EgressLookup = async host => {
            if (host !== "shop.example") throw new Error(`ENOTFOUND ${host}`);
            lookups++;
            return [{ address: lookups <= 2 ? "93.184.216.34" : "10.0.0.7", family: 4 }];
        };
        const policy = await auditEgressPolicy(new URL("https://shop.example/"), { allowExternalFonts: false }, rebinding);
        expect(policy).toEqual({ mode: "remote", origin: { host: "shop.example", port: 443 } });

        expect(await vetDestination(policy, "shop.example", 443, rebinding)).toEqual({ addresses: ["93.184.216.34"] });
        expect(await vetDestination(policy, "shop.example", 443, rebinding))
            .toEqual({ denied: "the audit's origin no longer resolves to public addresses only" });
        // A public answer mixed with a private one is no better.
        const mixed = answers({ "shop.example": ["93.184.216.34", "192.168.1.10"] });
        expect(await vetDestination(policy, "shop.example", 443, mixed)).toHaveProperty("denied");
    });

    it("loopback: the local origin works through the proxy, other local ports do not, and external fonts reach public HTTPS on port 443 only", async () => {
        const sitePort = await serve((_req, res) => res.end("local site"));
        const otherPort = await serve((_req, res) => res.end("other service"));
        const lookup = answers({ "127.0.0.1": ["127.0.0.1"], "localhost": ["::1", "127.0.0.1"], "cdn.example": ["8.8.8.8"], "evil.example": ["10.0.0.5"] });

        const policy = await auditEgressPolicy(new URL(`http://127.0.0.1:${sitePort}/index.html`), { allowExternalFonts: true }, lookup);
        expect(policy).toEqual({ mode: "loopback", origin: { host: "127.0.0.1", port: sitePort }, allowPublic: true });
        expect(await vetDestination(policy, "cdn.example", 443, lookup)).toEqual({ addresses: ["8.8.8.8"] });
        expect(await vetDestination(policy, "evil.example", 443, lookup)).toHaveProperty("denied");

        const proxy = await startEgressProxy(policy, lookup);
        cleanups.push(() => proxy.close());
        expect(await viaProxy(proxy.url, `http://127.0.0.1:${sitePort}/`)).toEqual({ status: 200, body: "local site" });
        expect((await viaProxy(proxy.url, `http://127.0.0.1:${otherPort}/`)).status).toBe(403);
        for (const port of [80, 8080]) expect((await viaProxy(proxy.url, `http://cdn.example:${port}/font.woff2`)).status).toBe(403);
        expect(await connectViaProxy(proxy.url, "cdn.example:22")).toBe(403);
        expect(proxy.blocked()).toBe(4);
    });

    it("staging: an authorized private host is pinned to the addresses and port it had when the audit started", async () => {
        const sitePort = await serve((_req, res) => res.end("staging"));
        const otherPort = await serve((_req, res) => res.end("internal service"));
        let stagingAnswer = ["127.0.0.1"];
        const lookup: EgressLookup = async host => {
            if (host === "staging.test") return stagingAnswer.map(address => ({ address, family: net.isIP(address) }));
            if (host === "redis.internal" || host === "admin.internal" || host === "127.0.0.1") return [{ address: "127.0.0.1", family: 4 }];
            if (host === "meta.internal") return [{ address: "169.254.169.254", family: 4 }];
            if (host === "v4compat.internal") return [{ address: "::7f00:1", family: 6 }];
            if (host === "siit-meta.internal") return [{ address: "::ffff:0:169.254.169.254", family: 6 }];
            throw new Error(`ENOTFOUND ${host}`);
        };
        await expect(auditEgressPolicy(new URL(`http://staging.test:${sitePort}/`), { allowExternalFonts: false }, lookup))
            .rejects.toThrow(/NREKI_AUDIT_ALLOW_PRIVATE=1/);
        await expect(auditEgressPolicy(new URL("http://v4compat.internal/"), { allowExternalFonts: false }, lookup))
            .rejects.toThrow(/private or loopback/);
        await expect(auditEgressPolicy(new URL("http://meta.internal/"), { allowExternalFonts: false, allowPrivate: true }, lookup))
            .rejects.toThrow(/link-local/);
        await expect(auditEgressPolicy(new URL("http://siit-meta.internal/"), { allowExternalFonts: false, allowPrivate: true }, lookup))
            .rejects.toThrow(/link-local/);
        const policy = await auditEgressPolicy(new URL(`http://staging.test:${sitePort}/`), { allowExternalFonts: false, allowPrivate: true }, lookup);
        expect(policy).toEqual({ mode: "staging", origin: { host: "staging.test", port: sitePort, addresses: ["127.0.0.1"] } });

        stagingAnswer = ["10.20.30.40"]; // the name changes mid-audit: the pinned address is still the one used
        const proxy = await startEgressProxy(policy, lookup);
        cleanups.push(() => proxy.close());
        expect(await viaProxy(proxy.url, `http://staging.test:${sitePort}/`)).toEqual({ status: 200, body: "staging" });
        expect((await viaProxy(proxy.url, `http://staging.test:${otherPort}/`)).status).toBe(403);
        expect((await viaProxy(proxy.url, `http://admin.internal:${sitePort}/`)).status).toBe(403); // same ingress IP:port, different vhost
        expect((await viaProxy(proxy.url, `http://redis.internal:${otherPort}/`)).status).toBe(403);
        expect(await connectViaProxy(proxy.url, `127.0.0.1:${otherPort}`)).toBe(403);
        expect(proxy.blocked()).toBe(4);
    });

    it("a trailing dot (FQDN form) names the same host: the origin keeps its policy and no other name gains one", async () => {
        // The stub knows each name only without its trailing dot.
        const lookup = answers({
            "staging.test": ["10.0.0.5"], "admin.internal": ["10.0.0.5"], "localhost": ["127.0.0.1"],
            "shop.example": ["93.184.216.34"], "cdn.example": ["8.8.8.8"], "10.0.0.5": ["10.0.0.5"],
        });
        const staging = await auditEgressPolicy(new URL("http://staging.test.:8080/"), { allowExternalFonts: false, allowPrivate: true }, lookup);
        expect(staging).toEqual({ mode: "staging", origin: { host: "staging.test", port: 8080, addresses: ["10.0.0.5"] } });
        for (const host of ["staging.test", "staging.test.", "Staging.Test.."]) {
            expect(await vetDestination(staging, host, 8080, lookup)).toEqual({ addresses: ["10.0.0.5"] });
        }
        expect(await vetDestination(staging, "staging.test.", 9090, lookup)).toHaveProperty("denied");
        expect(await vetDestination(staging, "admin.internal.", 8080, lookup)).toEqual({ denied: "loopback, private or link-local address" });
        expect(await vetDestination(staging, "...", 8080, lookup)).toHaveProperty("denied");

        const local = await auditEgressPolicy(new URL("http://localhost.:3000/"), { allowExternalFonts: false }, lookup);
        expect(local).toEqual({ mode: "loopback", origin: { host: "localhost", port: 3000 }, allowPublic: false });
        expect(await vetDestination(local, "localhost.", 3000, lookup)).toEqual({ addresses: ["127.0.0.1"] });
        expect(await vetDestination(local, "localhost.", 3001, lookup)).toHaveProperty("denied");
        expect(await vetDestination(local, "cdn.example.", 443, lookup)).toEqual({ denied: "not the audit's origin" });

        const remote = await auditEgressPolicy(new URL("https://shop.example./"), { allowExternalFonts: false }, lookup);
        expect(remote).toEqual({ mode: "remote", origin: { host: "shop.example", port: 443 } });
        expect(await vetDestination(remote, "shop.example.", 443, lookup)).toEqual({ addresses: ["93.184.216.34"] });
        expect(await vetDestination(remote, "10.0.0.5.", 443, lookup)).toEqual({ denied: "loopback, private or link-local address" });
    });
});

// ─── F3 ─────────────────────────────────────────────────────────────────

describe("F3: roots/list answers apply in the order they were asked", () => {
    it("a late answer to an older query cannot give back a folder the client stopped sharing", async () => {
        const projectA = tmp("nreki-pre1340-rootsA-");
        write(projectA, "package.json", "{}\n");
        write(projectA, "alpha.ts", "export const alphaCondorBeacon = 1;\n");
        let shared = [projectA];
        let holdNext = false;
        let release: (dirs: string[]) => void = () => {};
        let heldArrived: () => void = () => {};
        const arrived = new Promise<void>(resolve => { heldArrived = resolve; });

        const { client, stderr } = await startServer(projectA, {
            roots: async () => {
                if (!holdNext) return shared;
                holdNext = false;
                return new Promise<string[]>(resolve => { release = resolve; heldArrived(); });
            },
        });
        const grep = { action: "fast_grep", query: "alphaCondorBeacon" };
        expect(await navigateUntil(client, grep, "alpha.ts")).toContain("alpha.ts");

        // Query 1, asked while the editor still shares A: its answer is held back.
        holdNext = true;
        await client.sendRootsListChanged();
        await arrived;
        // Query 2: the editor closed A meanwhile, and this answer arrives first.
        shared = [];
        await client.sendRootsListChanged();
        expect(await navigateUntil(client, grep, "No folder is shared")).toContain("No folder is shared");

        // The answer to query 1 arrives now, late: [A].
        release([projectA]);
        for (let i = 0; i < 50 && !stderr().includes("Ignored a stale roots/list answer"); i++) {
            if ((await call(client, "nreki_navigate", grep)).text.includes("alpha.ts")) break; // 13.3.0 took A back
            await sleep(100);
        }
        const after = await call(client, "nreki_navigate", grep);
        expect(after.text).not.toContain("alpha.ts");
        expect(after.text).toContain("No folder is shared");
        expect((await call(client, "nreki_navigate", { ...grep, project_root: projectA })).isError).toBe(true);
        expect(stderr()).toContain("Ignored a stale roots/list answer");
    }, 120_000);

    it("a client without roots keeps its binding: the launch project, or the first project_root outside one", async () => {
        const projectA = tmp("nreki-pre1340-noRootsA-");
        const projectB = tmp("nreki-pre1340-noRootsB-");
        const loose = tmp("nreki-pre1340-loose-");
        write(projectA, "package.json", "{}\n");
        write(projectA, "alpha.ts", "export const alphaCondorBeacon = 1;\n");
        write(projectB, "package.json", "{}\n");
        write(projectB, "beta.ts", "export const betaJaguarBeacon = 2;\n");
        const grepA = { action: "fast_grep", query: "alphaCondorBeacon" };
        const grepB = { action: "fast_grep", query: "betaJaguarBeacon" };

        const launched = await startServer(projectA);
        expect(await navigateUntil(launched.client, grepA, "alpha.ts")).toContain("alpha.ts");
        const refused = await call(launched.client, "nreki_navigate", { ...grepB, project_root: projectB });
        expect(refused.isError).toBe(true);
        expect(refused.text).toContain("NREKI is bound to");

        const guessed = await startServer(loose);
        const bound = await call(guessed.client, "nreki_navigate", { ...grepB, project_root: projectB });
        expect(bound.isError, bound.text).toBe(false);
        expect(await navigateUntil(guessed.client, { ...grepB, project_root: projectB }, "beta.ts")).toContain("beta.ts");
    }, 120_000);
});

// ─── F6 ─────────────────────────────────────────────────────────────────

let parser: ASTParser;
let sandbox: AstSandbox;
beforeAll(async () => {
    parser = new ASTParser();
    sandbox = new AstSandbox();
    await parser.initialize();
    await sandbox.initialize();
});

const MAIN = JSON.stringify({
    compilerOptions: { strict: true, noEmit: true, target: "ES2022", module: "ESNext", moduleResolution: "Bundler", skipLibCheck: true },
    include: ["src/**/*.ts"],
});
const TESTS = JSON.stringify({ extends: "./tsconfig.json", include: ["tests/**/*.ts"] });
const REDUNDANT = "Re-running tsc is redundant";

/** tests/api.test.ts (tsconfig.test.json) imports src/index.ts, which re-exports src/internal.ts. */
function reExportProject(): string {
    const dir = tmp("nreki-pre1340-f6-");
    write(dir, "tsconfig.json", MAIN);
    write(dir, "tsconfig.test.json", TESTS);
    write(dir, "src/internal.ts", "export function calc(x: number): number {\n    return x * 2;\n}\n");
    write(dir, "src/index.ts", "export * from \"./internal.js\";\n");
    write(dir, "tests/api.test.ts", "import { calc } from \"../src/index.js\";\nexport const t: number = calc(1);\n");
    return dir;
}

/** Deps whose import graph knows nothing: only the kernel and the other-config search find importers. */
function kernelDeps(dir: string, mode: "project" | "file" | "hologram"): RouterDependencies {
    const kernel = new NrekiKernel();
    kernel.boot(dir, mode);
    return {
        engine: {
            initialize: async () => {},
            getProjectRoot: () => dir,
            getParser: () => parser,
            expectInternalEdit: vi.fn(),
            cancelInternalEdit: vi.fn(),
            invalidateCachedGraph: vi.fn(),
            logUsage: vi.fn(),
            findDependents: async () => [],
            getDependencyGraph: async () => ({ importedBy: new Map(), inDegree: new Map(), tiers: new Map() }),
        },
        sandbox,
        kernel,
        nrekiMode: mode,
    } as unknown as RouterDependencies;
}

const TO_STRING = { path: "src/internal.ts", symbol: "calc", new_code: "export function calc(x: number): string {\n    return String(x * 2);\n}" };

describe("F6: the footer names the config it checked and the ones it did not", () => {
    for (const mode of ["project", "file", "hologram"] as const) {
        it(`${mode} mode: a consumer under tsconfig.test.json that reaches the edit through a re-export is named`, async () => {
            const dir = reExportProject();

            const res = await handleBatchEdit({ action: "batch_edit", edits: [TO_STRING] }, kernelDeps(dir, mode));

            const text = res.content.map(c => c.text ?? "").join("\n");
            expect(res.isError, text).not.toBe(true);
            expect(text).toContain(mode === "project" ? "(project mode) under tsconfig.json" : `(${mode} mode, under tsconfig.json`);
            expect(text).toContain("Not checked under tsconfig.test.json");
            expect(text).not.toContain(REDUNDANT);
        }, 60_000);
    }

    it("the scanner follows importers inside the main program, and reports the walk as partial when a cap cuts it", () => {
        const dir = reExportProject();
        const main = path.join(dir, "tsconfig.json");
        const options = ts.parseJsonConfigFileContent(JSON.parse(MAIN), ts.sys, dir).options;
        const mainFiles = ["src/internal.ts", "src/index.ts"].map(f => path.join(dir, f));
        const target = [path.join(dir, "src", "internal.ts")];

        const full = new OtherConfigScanner(dir).impact(main, options, mainFiles, target);
        expect(full).toEqual({ configs: ["tsconfig.test.json"], importers: ["tests/api.test.ts"], users: ["src/index.ts"], ofUsers: [], unsearched: [] });

        const capped = new OtherConfigScanner(dir, { maxProgramFiles: 0 }).impact(main, options, mainFiles, target);
        expect(capped.configs).toEqual([]);
        expect(capped.unsearched).toContain("tsconfig.test.json");

        // Namespace re-export (`export * as ns from …`) + test helper imported by `*.test.ts` outside `include`.
        const nsDir = tmp("nreki-pre1340-f6-ns-");
        write(nsDir, "tsconfig.json", MAIN);
        write(nsDir, "tsconfig.test.json", JSON.stringify({ extends: "./tsconfig.json", include: ["tests/**/*.test.ts"] }));
        write(nsDir, "src/internal.ts", "export function calc(x: number): number {\n    return x * 2;\n}\n");
        write(nsDir, "src/index.ts", "export * as internal from \"./internal.js\";\n");
        write(nsDir, "tests/helpers.ts", "import { internal } from \"../src/index.js\";\nexport const run = () => internal.calc(1);\n");
        write(nsDir, "tests/api.test.ts", "import { run } from \"./helpers.js\";\nexport const v: number = run();\n");
        const nsImpact = new OtherConfigScanner(nsDir).impact(
            path.join(nsDir, "tsconfig.json"),
            options,
            ["src/internal.ts", "src/index.ts"].map(f => path.join(nsDir, f)),
            [path.join(nsDir, "src", "internal.ts")],
        );
        expect(nsImpact).toEqual({ configs: ["tsconfig.test.json"], importers: ["tests/helpers.ts", "tests/api.test.ts"], users: ["src/index.ts"], ofUsers: [], unsearched: [] });
    });

    it("the scanner parses each file by its extension: `<T>x` in a .ts file or JSX text in a .tsx file hides no re-export", () => {
        const dir = tmp("nreki-pre1340-f6-kind-");
        write(dir, "tsconfig.json", MAIN);
        write(dir, "tsconfig.test.json", JSON.stringify({ extends: "./tsconfig.json", include: ["tests/**/*.test.ts"] }));
        write(dir, "src/internal.ts", "export function calc(x: number): number {\n    return x * 2;\n}\n");
        // Read as TSX, `<number>raw;` opens a JSX element that runs to the end of the file.
        write(dir, "src/index.ts", "const raw: unknown = 2;\nexport const two = <number>raw;\nexport * as internal from \"./internal.js\";\n");
        // Read as TS, the backtick in this JSX text opens a template literal that runs to the end of the file.
        write(dir, "src/view.tsx", "export const box = <div>it`s</div>;\nexport * as viewInternal from \"./internal.js\";\n");
        write(dir, "tests/helpers.ts", "import { internal } from \"../src/index.js\";\nexport const run = () => internal.calc(1);\n");
        write(dir, "tests/view-helpers.ts", "import { viewInternal } from \"../src/view.js\";\nexport const runView = () => viewInternal.calc(2);\n");
        write(dir, "tests/api.test.ts", "import { run } from \"./helpers.js\";\nimport { runView } from \"./view-helpers.js\";\nexport const v: number = run() + runView();\n");
        const impact = new OtherConfigScanner(dir).impact(
            path.join(dir, "tsconfig.json"),
            ts.parseJsonConfigFileContent(JSON.parse(MAIN), ts.sys, dir).options,
            ["src/internal.ts", "src/index.ts", "src/view.tsx"].map(f => path.join(dir, f)),
            [path.join(dir, "src", "internal.ts")],
        );
        expect({ ...impact, importers: [...impact.importers].sort() }).toEqual({
            configs: ["tsconfig.test.json"], importers: ["tests/api.test.ts", "tests/helpers.ts", "tests/view-helpers.ts"],
            users: ["src/index.ts", "src/view.tsx"], ofUsers: [], unsearched: [],
        });
    });

    it("a search for configs cut short by depth or folder count says where, and the footer stops vouching", () => {
        const dir = tmp("nreki-pre1340-f6-limits-");
        write(dir, "tsconfig.json", MAIN);
        write(dir, "src/a.ts", "export const a = 1;\n");
        write(dir, "packages/deep/inner/tsconfig.json", JSON.stringify({ include: ["*.ts"] }));
        const main = path.join(dir, "tsconfig.json");
        const target = [path.join(dir, "src", "a.ts")];

        const deep = new OtherConfigScanner(dir, { maxDepth: 1 }).impact(main, {}, target, target);
        expect(deep.unsearched).toEqual(["folders below depth 1 (such as packages/deep/)"]);
        const wide = new OtherConfigScanner(dir, { maxDirs: 2 }).impact(main, {}, target, target);
        expect(wide.unsearched.some(note => /^folders past the first 2 searched/.test(note))).toBe(true);
        expect(new OtherConfigScanner(dir).impact(main, {}, target, target).unsearched).toEqual([]);

        const banner = buildValidationBanner({
            kernelRan: true, mode: "project", files: ["src/a.ts"], validatedConfig: "tsconfig.json",
            coverage: () => ({ backend: "typescript" }),
            dependents: { lookedUp: true, checked: 0, total: 0, notInProgram: 0, unsearchedConfigs: deep.unsearched },
        });
        expect(banner).toContain("Other tsconfigs NOT searched in folders below depth 1 (such as packages/deep/)");
        expect(banner).not.toContain(REDUNDANT);
    });

    it("file and hologram footers name the config whose options they compared", () => {
        for (const mode of ["file", "hologram"]) {
            const base = {
                kernelRan: true, mode, files: ["src/a.ts"], validatedConfig: "tsconfig.app.json",
                coverage: () => ({ backend: "typescript" as const }), exportedApiUnchanged: true,
            };
            expect(buildValidationBanner({ ...base, dependents: { lookedUp: true, checked: 1, total: 1 } }))
                .toContain(`(${mode} mode, under tsconfig.app.json; exported API unchanged, no other file affected)`);
            const outside = buildValidationBanner({ ...base, dependents: { lookedUp: true, checked: 1, total: 1, notInProgram: 1 } });
            expect(outside).toContain("exported API unchanged under tsconfig.app.json's options");
            expect(outside).not.toContain("this tsconfig");
        }
        for (const mode of ["project", "file", "hologram"]) {
            const notSelected = buildValidationBanner({
                kernelRan: true, mode, files: ["scripts/x.ts"], validatedConfig: "tsconfig.app.json",
                coverage: () => ({ backend: "typescript", outsideProgram: true }),
                dependents: { lookedUp: true, checked: 0, total: 0 },
            });
            expect(notSelected).toContain("not selected by tsconfig.app.json");
            expect(notSelected).not.toContain(REDUNDANT);
        }
    });
});
