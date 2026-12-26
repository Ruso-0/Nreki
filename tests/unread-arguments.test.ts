/**
 * An argument that no handler reads never stops a call. The calls are written by hand: the client of the SDK cannot send
 * lists nested this deep, because its JSON.stringify runs out of stack at a depth that each Node sets (2,230 levels in
 * Node 22 on Windows).
 */
import { expect, it } from "vitest";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
import { LATEST_PROTOCOL_VERSION } from "@modelcontextprotocol/sdk/types.js";
import { type Json, jsonAt } from "../src/utils/json.js";
import { onText } from "../src/utils/chunks.js";

const repo = path.resolve(import.meta.dirname, "..");
const UNREAD = { huge: "1e999", nested: "[".repeat(20_000) + "]".repeat(20_000) };

it("a number out of range or lists nested 20,000 deep are passed over", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-unread-"));
    fs.writeFileSync(path.join(dir, "a.js"), "export const a = 1;\n");
    const child = spawn(process.execPath, [path.join(repo, "node_modules", "tsx", "dist", "cli.mjs"), path.join(repo, "src", "index.ts")], {
        cwd: dir, stdio: ["pipe", "pipe", "ignore"],
        env: { ...getDefaultEnvironment(), VITEST: "true", NREKI_TRUST_DIR: path.join(dir, ".nreki-trust") },
    });
    const exited = once(child, "exit");
    const waiting = new Map<Json | undefined, (answer: Json) => void>();
    let rest = "";
    onText(child.stdout, text => {
        const lines = (rest + text).split("\n");
        rest = lines.pop() ?? "";
        for (const line of lines) {
            const answer = JSON.parse(line);
            waiting.get(jsonAt(answer, "id"))?.(answer);
        }
    });
    const ask = (id: number, method: string, params: string) => new Promise<Json>((resolve, reject) => {
        waiting.set(id, resolve);
        void exited.then(() => reject(new Error(`The server stopped before it answered ${method}.`)));
        child.stdin.write(`{"jsonrpc":"2.0","id":${id},"method":"${method}","params":${params}}\n`);
    });
    try {
        await ask(1, "initialize", JSON.stringify({
            protocolVersion: LATEST_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "unread-arguments", version: "1" },
        }));
        child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
        let id = 1;
        for (const [name, value] of Object.entries(UNREAD)) {
            const answer = await ask(++id, "tools/call", `{"name":"nreki_navigate","arguments":{"action":"map","depth":"full","${name}":${value}}}`);
            expect(jsonAt(answer, "result", "content", 0, "text"), name).toContain("TOPOLOGY METADATA");
            expect(jsonAt(answer, "result", "isError"), name).not.toBe(true);
        }
    } finally {
        child.stdin.end(); // The server stops by itself: on Windows, a kill would reach tsx and not its child.
        const late = setTimeout(() => child.kill(), 10_000);
        await exited;
        clearTimeout(late);
        await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }).catch(() => undefined);
    }
}, 60_000);
