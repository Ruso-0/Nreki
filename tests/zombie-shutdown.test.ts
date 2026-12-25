import { describe, it, expect } from "vitest";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { LATEST_PROTOCOL_VERSION } from "@modelcontextprotocol/sdk/types.js";
import { type Json, jsonAt } from "../src/utils/json.js";

// ESM equivalent of __dirname (package.json type=module)
const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** A promise that rejects with `message` after `ms`, unless cancelled first. */
function deadline(ms: number, message: () => string): { promise: Promise<never>; cancel: () => void } {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const promise = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message())), ms);
    });
    return { promise, cancel: () => clearTimeout(timer) };
}

describe("Graceful shutdown on stdin close (zombie fix v10.19.0)", () => {
    // The 1 s budget covers the shutdown alone. The test first waits for the
    // server's answer to `initialize` (main() attaches its stdin handlers before
    // it connects), so a slow cold start cannot use the budget up, as a fixed
    // 500 ms wait let it do on a busy CI runner (macos-latest, Node 26).
    it("exits cleanly within 1s when stdin is closed", async () => {
        const binPath = path.resolve(__dirname, "..", "dist", "index.js");

        // Guard: build artifact must exist. npm test does not run build.
        if (!fs.existsSync(binPath)) {
            throw new Error(
                `Build artifact not found: ${binPath}\n` +
                `Run 'npm run build' before 'npm test' for this integration test.`
            );
        }

        // A throwaway project: the server never writes its state into this repo.
        const project = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-zombie-"));
        fs.writeFileSync(path.join(project, "package.json"), JSON.stringify({ name: "zombie-fixture", private: true }));
        fs.writeFileSync(path.join(project, "a.ts"), "export const a = 1;\n");

        const child = spawn(process.execPath, [binPath], { cwd: project, stdio: ["pipe", "pipe", "pipe"] });
        let stderr = "";
        child.stderr.setEncoding("utf8").on("data", (d: string) => { stderr += d; });
        child.stdin.on("error", () => { /* EPIPE if it died early: reported by the exit below */ });
        const exited = new Promise<number | null>(resolve => child.once("exit", code => resolve(code)));
        const ready = new Promise<void>((resolve, reject) => {
            let pending = "";
            child.stdout.setEncoding("utf8").on("data", (d: string) => {
                pending += d;
                const lines = pending.split("\n");
                pending = lines.pop() ?? "";
                for (const line of lines) {
                    let msg: Json;
                    try { msg = JSON.parse(line); } catch { continue; }
                    if (jsonAt(msg, "id") !== 1 || jsonAt(msg, "method") !== undefined) continue; // the answer, not a request from the server
                    if (jsonAt(msg, "error")) reject(new Error(`initialize failed: ${jsonAt(msg, "error", "message")}`));
                    else resolve();
                }
            });
            child.once("error", reject);
            child.once("exit", code => reject(new Error(`Exited (${code}) before answering initialize. stderr:\n${stderr.slice(-2000)}`)));
        });

        try {
            child.stdin.write(JSON.stringify({
                jsonrpc: "2.0", id: 1, method: "initialize",
                params: { protocolVersion: LATEST_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "zombie-shutdown-test", version: "1.0.0" } },
            }) + "\n");
            const boot = deadline(30_000, () => `No answer to initialize within 30 s. stderr:\n${stderr.slice(-2000)}`);
            try { await Promise.race([ready, boot.promise]); } finally { boot.cancel(); }

            // Trigger orphan condition: close stdin from parent side.
            // This emits 'end' on child's process.stdin -> triggers gracefulShutdown.
            child.stdin.end();
            const stop = deadline(1000, () => "Did not exit within 1s of stdin closing");
            let exitCode: number | null;
            try { exitCode = await Promise.race([exited, stop.promise]); } finally { stop.cancel(); }
            expect(exitCode).toBe(0);
        } finally {
            if (child.exitCode === null && child.signalCode === null) child.kill();
            await fs.promises.rm(project, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => undefined);
        }
    }, 45_000);
});
