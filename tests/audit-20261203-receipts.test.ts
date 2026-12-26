/**
 * Audit 2026-12-03 F14, as closed for 13.4.0: a native Read counts for a NREKI
 * server only once the hook saw it succeed (PostToolUse), only for the Claude
 * Code session that made it, and only with a receipt that server can verify.
 * v7 credited every live server when it could not tell the session, so another
 * session inherited reads it never made; it now credits none.
 */
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CognitiveEnforcer, initialClientSession } from "../src/hooks/cognitive-enforcer.js";
import { receiptFileKey, recordMac, sessionDirName, tokenId } from "../src/hooks/native-receipts.js";
import { upgradeEnforcerHook } from "../src/init/hook-upgrade.js";
import type { JsonObject } from "../src/utils/json.js";

const HOOK = path.resolve(__dirname, "..", "templates", "hooks", "nreki-enforcer.mjs");
// 60 functions of 3 lines each: past the 100-line blind-edit threshold.
const SOURCE = Array.from({ length: 60 }, (_, i) => `export function fn${i}(x: number): number {\n  return x + ${i};\n}`).join("\n") + "\n";
const SESSION_A = "session-aaaa-1111";
const SESSION_B = "session-bbbb-2222";

let root: string;
let file: string;

beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-a1203-receipts-"));
    file = path.join(root, "src", "service.ts");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, SOURCE, "utf8");
    fs.mkdirSync(path.join(root, ".nreki", "sessions"), { recursive: true });
});

afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

/** A live NREKI server on the project that Claude Code launched for `session`. */
function server(pid: number, session: string | null): { enforcer: CognitiveEnforcer; readToken: string } {
    const readToken = crypto.randomBytes(32).toString("hex");
    fs.writeFileSync(
        path.join(root, ".nreki", "sessions", String(pid)),
        JSON.stringify({ startedAt: new Date().toISOString(), readToken }),
        "utf8",
    );
    const enforcer = new CognitiveEnforcer(root, "new-session");
    enforcer.configureNativeReads({ readToken, launchSession: session });
    enforcer.bindToolUse(undefined, "claude-code");
    return { enforcer, readToken };
}

/** The hook, run as Claude Code runs it. */
function hook(payload: JsonObject): void {
    const { CLAUDE_PID: _pid, CLAUDE_CODE_SESSION_ID: _sid, ...base } = process.env;
    const run = spawnSync(process.execPath, [HOOK], {
        cwd: root,
        env: { ...base, CLAUDE_PROJECT_DIR: root },
        input: JSON.stringify(payload),
        encoding: "utf8",
    });
    expect(run.status, run.stderr).toBe(0);
}

const lineCount = SOURCE.split("\n").length; // Claude Code counts the empty last line too

/** Claude Code finished a whole-file Read for `session`. */
function readDone(session: string): void {
    hook({
        hook_event_name: "PostToolUse", session_id: session, tool_name: "Read",
        tool_use_id: `toolu_${crypto.randomBytes(6).toString("hex")}`,
        tool_input: { file_path: file },
        tool_response: { type: "text", file: { filePath: file, content: "…", numLines: lineCount, startLine: 1, totalLines: lineCount } },
    });
}

const blindEdit = { edits: [{ path: "src/service.ts", symbol: "fn10", new_code: "export function fn10(x: number): number { return x; }" }] };
const credited = (enforcer: CognitiveEnforcer): boolean => !enforcer.evaluate("nreki_code", "batch_edit", blindEdit).blocked;
const fileKey = (): string => (process.platform === "win32" || process.platform === "darwin" ? fs.realpathSync(file).toLowerCase() : fs.realpathSync(file)).replace(/\\/g, "/");

// Two live processes: this test and its parent.
const PID_A = process.pid;
const PID_B = process.ppid;

describe("F14 (v8): a native Read is credited to the session that made it, and to no other", () => {
    it("the reading session's server gets it, and only that one", () => {
        const a = server(PID_A, SESSION_A);
        const b = server(PID_B, SESSION_B);
        expect(credited(a.enforcer)).toBe(false);

        readDone(SESSION_A);
        expect(credited(a.enforcer)).toBe(true);
        expect(credited(b.enforcer)).toBe(false);
    });

    it("a Read from a session no server serves counts for none (v7 credited every live server)", () => {
        const a = server(PID_A, SESSION_A);
        const b = server(PID_B, SESSION_B);

        readDone("session-cccc-3333");
        expect(credited(a.enforcer)).toBe(false);
        expect(credited(b.enforcer)).toBe(false);
    });

    it("PreToolUse writes no receipt: a Read that was about to run is not one the agent has", () => {
        const a = server(PID_A, SESSION_A);
        hook({ hook_event_name: "PreToolUse", session_id: SESSION_A, tool_name: "Read", tool_input: { file_path: file } });
        expect(credited(a.enforcer)).toBe(false);
        expect(fs.existsSync(path.join(root, ".nreki", "receipts"))).toBe(false);
    });

    it("a receipt the server cannot verify grants nothing: another token, a planted one, a bad MAC", () => {
        const a = server(PID_A, SESSION_A);
        const dir = path.join(root, ".nreki", "receipts", sessionDirName(SESSION_A));
        fs.mkdirSync(dir, { recursive: true });
        const at = Date.now();
        const fields = [SESSION_A, fileKey(), true, null, at];
        const plant = (name: string, macs: Record<string, string>) => fs.writeFileSync(
            path.join(dir, `${receiptFileKey(fileKey())}.${name}.json`),
            JSON.stringify({ v: 1, session: SESSION_A, file: fileKey(), whole: true, range: null, at, macs }),
        );
        const otherToken = "1".repeat(64);
        plant("other", { [tokenId(otherToken)]: recordMac(otherToken, "receipt", fields) });
        plant("forged", { [tokenId(a.readToken)]: "0".repeat(64) });
        plant("wrong-fields", { [tokenId(a.readToken)]: recordMac(a.readToken, "receipt", [SESSION_B, fileKey(), true, null, at]) });
        expect(credited(a.enforcer)).toBe(false);

        plant("genuine", { [tokenId(a.readToken)]: recordMac(a.readToken, "receipt", fields) });
        expect(credited(a.enforcer)).toBe(true);
    });

    it("the server starts from CLAUDE_CODE_SESSION_ID, trusted only when the client is Claude Code", () => {
        expect(initialClientSession({ CLAUDE_CODE_SESSION_ID: "c4ba1088-4ac5-47a5-acf8-b92d0b91f34b" }))
            .toBe("c4ba1088-4ac5-47a5-acf8-b92d0b91f34b");
        expect(initialClientSession({ CLAUDE_CODE_SESSION_ID: "x" })).toBeNull();
        expect(initialClientSession({})).toBeNull();

        const readToken = crypto.randomBytes(32).toString("hex");
        const other = new CognitiveEnforcer(root, "new-session");
        other.configureNativeReads({ readToken, launchSession: SESSION_A });
        other.bindToolUse(undefined, "some-other-host"); // inherited the variable from a Claude Code shell
        expect(other.activeClientSession()).toBeNull();
        other.bindToolUse(undefined, "claude-code");
        expect(other.activeClientSession()).toBe(SESSION_A);
    });

    it("an installed v7 hook is upgraded to the current one (v10)", () => {
        const hookFile = path.join(root, ".claude", "hooks", "nreki-enforcer.mjs");
        fs.mkdirSync(path.dirname(hookFile), { recursive: true });
        fs.writeFileSync(hookFile, "#!/usr/bin/env node\n// nreki-enforcer:v7\nfunction isLinkedPackageRead() {}\nfunction recordNativeRead() {}\nconst receiptOwners = 1;\n", "utf8");
        const upstream = fs.readFileSync(HOOK, "utf8");

        expect(upgradeEnforcerHook(root, () => upstream)).toBe("upgraded");
        const installed = fs.readFileSync(hookFile, "utf8");
        expect(installed).toContain("nreki-enforcer:v12");
        expect(installed).toContain("function onPostToolUse");
        expect(installed).not.toContain("receiptOwners");
        expect(upgradeEnforcerHook(root, () => upstream)).toBe("current");
    });
});
