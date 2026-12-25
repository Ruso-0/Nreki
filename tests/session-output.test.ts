import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { describe, expect, it } from "vitest";
import { SessionOutput } from "../src/session-output.js";
import { CognitiveEnforcer } from "../src/hooks/cognitive-enforcer.js";
import { buildValidationBanner } from "../src/handlers/code/validation-banner.js";
import { NrekiEngine } from "../src/engine.js";

describe("session output", () => {
    it("omits only matching ranges from the supplied workspace receipt", () => {
        const session = new SessionOutput();
        const text = "only before\r\nshown first\r\nshown second\r\nonly after";
        const receipt = session.remember([{ file: "a", start: 2, body: "shown first\nshown second" }]);
        expect(session.delta(receipt, "a", text)).toBe(`only before\n[L2–L3 unchanged since ${receipt}]\nonly after`);
        expect(session.delta(receipt, "a", text.replace("shown second", "edited second"))).toBeUndefined();
        expect(session.delta(receipt, "b", text)).toBeUndefined();
        expect(new SessionOutput().delta(receipt, "a", text)).toBeUndefined();
        for (let i = 0; i < 64; i++) session.remember([{ file: "b", start: 1, body: "other" }]);
        expect(session.delta(receipt, "a", text)).toBeUndefined();
    });

    it("shortens a repeated syntax-only banner while keeping the required check", () => {
        const scope = { files: ["a.css"], kernelRan: false, reasonNoKernel: "syntax mode", sessionOutput: new SessionOutput() };
        expect(buildValidationBanner(scope)).toContain("NO type/semantic check ran");
        expect(buildValidationBanner(scope)).toBe("[Validated: syntax only. Run the compiler/tests.]");
        expect(buildValidationBanner({ ...scope, reasonNoKernel: "kernel offline" })).toContain("kernel offline");
    });

    it("starts the MCP enforcer and pressure with no earlier session's state", async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-session-reset-"));
        const newEngine = () => new NrekiEngine({ watchPaths: [dir], dbPath: path.join(dir, ".nreki.db") });
        const source = path.join(dir, "big.ts");
        const previous = newEngine();
        const current = newEngine();
        try {
            fs.writeFileSync(source, "export const demo = 123;\n".repeat(120));
            new CognitiveEnforcer(dir).registerRawRead(source);
            expect(fs.existsSync(path.join(dir, ".nreki", "enforcer-state.json"))).toBe(true);
            const enforcer = new CognitiveEnforcer(dir, "new-session");
            expect(enforcer.evaluate("nreki_code", "edit", { path: source, symbol: "demo" }).blocked).toBe(true);
            expect(fs.existsSync(path.join(dir, ".nreki", "enforcer-state.json"))).toBe(false);
            enforcer.registerRawRead(source);
            expect(new CognitiveEnforcer(dir, "new-session").evaluate("nreki_code", "edit", { path: source, symbol: "demo" }).blocked).toBe(true);
            await previous.initialize();
            previous.setMetadata("nreki_karma_penalty", "0.8");
            previous.shutdown();
            await current.initialize();
            expect(current.getMetadata("nreki_karma_penalty")).toBe("0");
        } finally {
            previous.shutdown();
            current.shutdown();
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it("delivers hints, deltas, engrams, walking and plans through a real MCP connection", async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-session-mcp-"));
        const repo = fileURLToPath(new URL("../", import.meta.url));
        const source = path.join(dir, "consumer.ts");
        const head = 'import type { Invoice } from "./model.js";';
        const tail = Array.from({ length: 107 }, (_, i) => `export const other${i} = ${i};`).join("\n");
        const body = "export function invoiceTotal(invoice: Invoice): number {\n    const value = invoice.cents;\n    return Math.max(value, 0);\n}";
        fs.writeFileSync(source, [head, body, tail].join("\n"));
        fs.writeFileSync(path.join(dir, "model.ts"), "export interface Invoice {\n    cents: number;\n}");
        fs.writeFileSync(path.join(dir, "data.json"), JSON.stringify({ records: "data".repeat(2800) }));
        fs.writeFileSync(path.join(dir, "plan.md"), "Check the totals.");
        // A genuinely heavy, unread source exercises the once-per-session warning.
        fs.writeFileSync(path.join(dir, "heavy.ts"), 'export const data = [\n' + "    123456,\n".repeat(600) + '];\n');
        const client = new Client({ name: "claude-code", version: "1.0" });
        try {
            await client.connect(new StdioClientTransport({
                command: process.execPath,
                args: [path.join(repo, "node_modules", "tsx", "dist", "cli.mjs"), path.join(repo, "src", "index.ts")],
                cwd: dir, env: { NREKI_PROJECT_ROOT: dir, VITEST: "true", NREKI_TRUST_DIR: path.join(dir, ".nreki-trust") },
                stderr: "pipe",
            }));
            const call = async (name: string, args: Record<string, string | number>) => {
                const result = CallToolResultSchema.parse(await client.callTool({ name: `nreki_${name}`, arguments: args }));
                expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
                return result.content.flatMap(item => item.type === "text" ? [item.text] : []).join("\n");
            };
            const context = () => call("navigate", { action: "context", query: "fix invoiceTotal" });
            const read = (since?: string) => call("code", { action: "read", path: "consumer.ts", ...(since ? { since } : {}) });
            const first = await context();
            expect(first).toContain(body);
            expect(first).toContain("one nreki_code batch_edit");
            expect(first).not.toContain("same cell");
            expect(await context()).not.toContain("batch_edit");
            const receipt = /Read receipt: (\S+)/.exec(first)?.[1];
            expect(receipt).toBeTruthy();
            const partial = await read(receipt);
            expect(partial).toContain("unchanged since");
            expect(partial).toContain("other106");
            expect(partial).not.toContain(body);
            await call("guard", { action: "engram", path: "consumer.ts", symbol: "invoiceTotal", text: "ASSERT amounts are cents" });
            const full = await read();
            expect(full).toContain(body);
            expect(full).toContain("ASSERT amounts are cents");
            const wholeReceipt = /Read receipt: (\S+)/.exec(full)?.[1];
            expect(wholeReceipt).toBeTruthy();
            const repeat = await read(wholeReceipt);
            expect(repeat).toContain("unchanged since");
            expect(repeat).not.toContain("other106");
            fs.appendFileSync(source, "\n// new line on disk");
            expect(await read(wholeReceipt)).toContain("// new line on disk");
            const compress = (depth: number) => call("code", { action: "compress", path: "consumer.ts", focus: "invoiceTotal", walk_depth: depth });
            expect(await compress(1)).toContain("// from model.ts:");
            expect(await compress(0)).not.toContain("// from model.ts:");
            expect(await call("guard", { action: "set_plan", path: "plan.md" })).toContain("plan.md");
            const status = () => call("guard", { action: "status" });
            const before = await status();
            expect(before).toContain("DANGER ZONES");
            expect(before).toContain("heavy.ts");
            expect(before).not.toContain("data.json");
            expect(await status()).not.toContain("DANGER ZONES");
        } finally {
            await client.close();
            fs.rmSync(dir, { recursive: true, force: true, maxRetries: 12, retryDelay: 150 });
        }
    }, 30_000);
});
