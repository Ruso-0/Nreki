// Exercise the installed Claude Code client against a local, scripted Messages endpoint.
// Usage: node scripts/verify-claude-preflight.mjs [path/to/claude]
// No account, real model, existing Claude settings, project files or API key are required.
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { text } from "node:stream/consumers";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
import { z } from "zod";

// What is read of a request to the Messages endpoint; a content block keeps every key.
const Block = z.record(z.string(), z.json());
const Request = z.object({ model: z.string(), stream: z.boolean().optional(),
    messages: z.array(z.object({ content: z.union([z.string(), z.array(Block)]) })) });

const cli = process.argv[2] || "claude";
const server = fileURLToPath(new URL("../dist/index.js", import.meta.url));
assert.ok(fs.existsSync(server), "Build NREKI before running this check.");
const parent = fs.realpathSync(os.tmpdir());
const scratch = fs.mkdtempSync(path.join(parent, "nreki-claude-check-"));
const cwd = path.join(scratch, "project");
const home = path.join(scratch, "home");
const file = path.join(cwd, "price.ts");
const extra = path.join(cwd, "other.ts");
const original = "export function price(unit: number): number { return unit; }\n";
/** @param {string} new_string @returns {[string, Record<string, string>]} */
const edit = new_string => ["Edit", { file_path: file, old_string: "return unit;", new_string }];
/** @type {[string, Record<string, string>][]} */
const script = [
    ["Read", { file_path: file }],
    edit("return unit as any;"),
    edit("return unit as unknown as number;"),
    ["Write", { file_path: extra, content: "export const v: any = 1;\n" }],
    ["Edit", { file_path: file, old_string: "unit: number", new_string: "unit: unknown" }],
    edit("return unit + 1;"),
];
/** @type {Map<string, z.infer<typeof Block>>} */
const answers = new Map();
/** @typedef {[string, bigint, boolean]} Snapshot */
/** @type {Snapshot[]} */
const snapshots = [];
/** @returns {Snapshot} */
const snapshot = () => [fs.readFileSync(file, "utf8"), fs.statSync(file, { bigint: true }).mtimeNs, fs.existsSync(extra)];
let calls = 0;

/** @param {http.ServerResponse} res @param {z.infer<typeof Request>} body */
function respond(res, body) {
    const tool = script[calls];
    const id = ++calls;
    const content = tool ? { type: "tool_use", id: "toolu_local" + id, name: tool[0], input: tool[1] }
        : { type: "text", text: "Local check complete." };
    const usage = { input_tokens: 1, output_tokens: 1 };
    const message = { id: "msg_local" + id, type: "message", role: "assistant", model: body.model, content: [content],
        stop_reason: tool ? "tool_use" : "end_turn", stop_sequence: null, usage };
    if (!body.stream) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(message));
        return;
    }
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    /** @param {string} type @param {import("../src/utils/json.js").JsonObject | { message: typeof message } | { index: number, content_block?: typeof content } | { delta: { stop_reason: string, stop_sequence: null }, usage: typeof usage }} data */
    const emit = (type, data) => res.write("event: " + type + "\ndata: " + JSON.stringify({ type, ...data }) + "\n\n");
    emit("message_start", { message: { ...message, content: [], stop_reason: null } });
    emit("content_block_start", { index: 0, content_block: tool ? { ...content, input: {} } : { type: "text", text: "" } });
    emit("content_block_delta", { index: 0, delta: tool ? { type: "input_json_delta", partial_json: JSON.stringify(content.input) }
        : { type: "text_delta", text: content.text } });
    emit("content_block_stop", { index: 0 });
    emit("message_delta", { delta: { stop_reason: message.stop_reason, stop_sequence: null }, usage });
    emit("message_stop", {});
    res.end();
}

const api = http.createServer(async (req, res) => {
    if (req.method !== "POST" || !/^\/v1\/messages(?:\?|$)/.test(String(req.url)) || calls > 8) {
        res.writeHead(404);
        res.end();
        return;
    }
    const body = Request.parse(JSON.parse(await text(req)));
    for (const message of body.messages) {
        if (!Array.isArray(message.content)) continue;
        for (const c of message.content) if (c.type === "tool_result") answers.set(String(c.tool_use_id), c);
    }
    snapshots.push(snapshot());
    respond(res, body);
});

try {
    fs.mkdirSync(home);
    fs.mkdirSync(cwd);
    fs.writeFileSync(file, original);
    fs.writeFileSync(path.join(cwd, "tsconfig.json"), '{"compilerOptions":{"strict":true,"noEmit":true}}');
    const before = snapshot();
    /** @type {Promise<void>} */
    const listening = new Promise((resolve, reject) => api.once("error", reject).listen(0, "127.0.0.1", resolve));
    await listening;
    const address = api.address();
    if (!address || typeof address === "string") throw new Error("The local endpoint has no port");
    const env = {
        ...getDefaultEnvironment(), HOME: home, USERPROFILE: home, LOCALAPPDATA: home, APPDATA: home,
        TMP: scratch, TEMP: scratch, TMPDIR: scratch, NREKI_USER_HOME: home, NREKI_TRUST_DIR: path.join(home, "trust"),
        NREKI_PROJECT_ROOT: cwd, NREKI_SEMANTIC: "off", CLAUDE_CONFIG_DIR: path.join(home, ".claude"),
        ANTHROPIC_API_KEY: "local-test-only", ANTHROPIC_BASE_URL: "http://127.0.0.1:" + address.port,
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1", DISABLE_TELEMETRY: "1",
        NO_PROXY: "127.0.0.1,localhost", HTTP_PROXY: "http://127.0.0.1:1", HTTPS_PROXY: "http://127.0.0.1:1",
    };
    /** @type {import("node:child_process").ExecFileSyncOptionsWithStringEncoding} */
    const options = { cwd, env, windowsHide: true, timeout: 90000, maxBuffer: 4 * 1024 * 1024, encoding: "utf8" };
    console.log(execFileSync(cli, ["--version"], options).trim());
    execFileSync(process.execPath, [server, "init", "--project", "--agent", "claude", "--no-mcp", "--no-prompt"],
        { ...options, stdio: "pipe" });
    const config = path.join(scratch, "mcp.json");
    fs.writeFileSync(config, JSON.stringify({ mcpServers: { nreki: { type: "stdio", command: process.execPath,
        args: [server], env: { NREKI_PROJECT_ROOT: cwd, NREKI_SEMANTIC: "off" }, alwaysLoad: true } } }));
    await promisify(execFile)(cli, ["-p", "Run the local preflight fixture.", "--output-format", "json",
        "--strict-mcp-config", "--mcp-config", config, "--setting-sources", "project,local", "--model", "sonnet",
        "--no-session-persistence", "--permission-mode", "acceptEdits", "--permission-prompts", "none",
        "--allowedTools", "Read", "Edit", "Write", "mcp__nreki"], options);
    const answer = (/** @type {number} */ n) => answers.get("toolu_local" + n);
    assert.equal(calls, script.length + 1);
    assert.ok(answer(1) && !answer(1)?.is_error, "Read did not succeed");
    /** @type {[number, RegExp][]} */
    const refusals = [[2, /explicit 'any'/], [3, /double cast/], [4, /explicit 'any'/], [5, /unsafe use of 'unknown'/]];
    for (const [i, reason] of refusals) {
        const result = answer(i);
        assert.match(JSON.stringify(result ?? null), /NREKI refused/);
        assert.ok(result?.is_error);
        assert.match(JSON.stringify(result), reason);
        assert.deepEqual(snapshots[i], before, "The client wrote a rejected edit");
    }
    assert.ok(answer(6) && !answer(6)?.is_error, "Valid Edit did not succeed");
    assert.equal(fs.readFileSync(file, "utf8"), original.replace("return unit;", "return unit + 1;"));
    assert.ok(!fs.existsSync(extra));
    console.log("PASS  Claude Code honored four NREKI refusals before writing and applied the valid Edit. Scripted local responses only.");
} finally {
    api.closeAllConnections();
    api.close();
    assert.equal(path.dirname(fs.realpathSync(scratch)), parent);
    assert.match(path.basename(scratch), /^nreki-claude-check-[\w-]+$/);
    fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
}
