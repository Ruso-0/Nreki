/**
 * Audit 2026-12-03, what the agent is told.
 * F16: the 800-token budget was measured on a three-field projection (777)
 * while clients received the SDK's tools/list array (807), which adds
 * `inputSchema.$schema` and the default `execution` to every tool. The
 * real-array budget is pinned in token-economy.test.ts.
 * F18: the templates said the hook blocks only whole-file Reads; it measures
 * the requested lines, so a long offset/limit range is blocked too.
 */
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { slimToolList } from "../src/utils/tool-list-slim.js";
import type { JsonObject } from "../src/utils/json.js";
import { HOST_HOOK_TOOL } from "../src/hooks/host-hooks.js";

const TEMPLATES = path.resolve(__dirname, "..", "templates");

function tool(extra: JsonObject = {}): JsonObject {
    return {
        name: "nreki_code",
        description: "read, edit",
        inputSchema: {
            type: "object",
            properties: { action: { type: "string" } },
            required: ["action"],
            $schema: "http://json-schema.org/draft-07/schema#",
            additionalProperties: {},
        },
        execution: { taskSupport: "forbidden" },
        ...extra,
    };
}

describe("F16: tools/list without the SDK's no-op fields", () => {
    it("drops $schema and the default execution, keeping every other field and its order", () => {
        const message: JSONRPCMessage = { jsonrpc: "2.0", id: 1, result: { tools: [tool({ annotations: { readOnlyHint: false } })] } };
        const before = JSON.stringify(message);
        const slim = slimToolList(message);
        expect(JSON.stringify(message)).toBe(before);
        expect(JSON.stringify(slim)).toBe(JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            result: {
                tools: [{
                    name: "nreki_code",
                    description: "read, edit",
                    inputSchema: { type: "object", properties: { action: { type: "string" } }, required: ["action"], additionalProperties: {} },
                    annotations: { readOnlyHint: false },
                }],
            },
        }));
    });

    it("keeps an execution that asks for task support", () => {
        const slim = slimToolList({ jsonrpc: "2.0", id: 2, result: { tools: [tool({ execution: { taskSupport: "optional" } })] } });
        expect(slim).toMatchObject({ result: { tools: [{ execution: { taskSupport: "optional" } }] } });
    });

    it("reads the list as the client gets it: a field without a value does not leave it as it came", () => {
        const listed = [tool({ inputSchema: { type: "object", $schema: "http://json-schema.org/draft-07/schema#", description: undefined } }), tool({ name: HOST_HOOK_TOOL })];
        const slim = slimToolList({ jsonrpc: "2.0", id: 6, result: { tools: listed } });
        expect(JSON.stringify(slim)).toBe(JSON.stringify({
            jsonrpc: "2.0", id: 6, result: { tools: [{ name: "nreki_code", description: "read, edit", inputSchema: { type: "object" } }] },
        }));
    });

    it("passes every other message through untouched", () => {
        const call: JSONRPCMessage = { jsonrpc: "2.0", id: 3, result: { content: [{ type: "text", text: "\"$schema\"" }] } };
        const request: JSONRPCMessage = { jsonrpc: "2.0", id: 4, method: "tools/list" };
        const failure: JSONRPCMessage = { jsonrpc: "2.0", id: 5, error: { code: -32601, message: "Method not found" } };
        for (const message of [call, request, failure]) expect(slimToolList(message)).toBe(message);
    });
});

describe("F18: the templates describe the hook's Read budget as the hook applies it", () => {
    it("say the budget is on the requested lines and that a shorter offset/limit range goes through", () => {
        for (const file of ["SKILL.md", "CLAUDE.md"]) {
            const text = fs.readFileSync(path.join(TEMPLATES, file), "utf8");
            expect(text, file).not.toMatch(/whole-file Read/i);
            expect(text, file).toMatch(/requested lines/i);
            expect(text, file).toMatch(/shorter range \(offset\/limit\)/i);
        }
    });

    it("the hook blocks a long offset/limit range of a big file and lets a shorter one through", () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-a1203-range-"));
        try {
            // 1,000 lines of ~69 chars: lines 101-600 are ~8.6k tokens, lines 101-300 ~3.5k.
            const file = path.join(root, "big.ts");
            fs.writeFileSync(file, Array.from({ length: 1000 }, (_, i) => `export const v${String(i).padStart(4, "0")} = "${"x".repeat(44)}";\n`).join(""));
            fs.mkdirSync(path.join(root, ".nreki", "sessions"), { recursive: true });
            fs.writeFileSync(
                path.join(root, ".nreki", "sessions", String(process.pid)),
                JSON.stringify({ startedAt: new Date().toISOString(), readToken: crypto.randomBytes(32).toString("hex") }),
            );
            const { NREKI_READ_MAX_TOKENS: _budget, ...base } = process.env;
            const read = (offset: number, limit: number) => spawnSync(process.execPath, [path.join(TEMPLATES, "hooks", "nreki-enforcer.mjs")], {
                cwd: root,
                env: { ...base, CLAUDE_PROJECT_DIR: root },
                input: JSON.stringify({ tool_name: "Read", tool_input: { file_path: file, offset, limit } }),
                encoding: "utf8",
            });
            const long = read(101, 500);
            expect(long.status, long.stderr).toBe(2);
            expect(long.stderr).toContain("lines 101-600");
            const shorter = read(101, 200);
            expect(shorter.status, shorter.stderr).toBe(0);
        } finally {
            fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
        }
    });
});
