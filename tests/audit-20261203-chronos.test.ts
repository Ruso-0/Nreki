/**
 * Audit 2026-12-03 F13: Chronos asked again for a read the agent had already done.
 * The native Read hook and definition/search/outline credited the read to
 * CognitiveEnforcer only; for a high-friction file, edit and batch_edit asked
 * ChronosMemory, which never heard of it, so the agent re-read the file over MCP.
 * Chronos now accepts the hook's receipt (the whole file, or a line range that
 * holds the symbol) and is credited with exactly the bodies NREKI showed.
 */
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AstSandbox } from "../src/ast-sandbox.js";
import { ChronosMemory } from "../src/chronos-memory.js";
import { CircuitBreaker } from "../src/circuit-breaker.js";
import { NrekiEngine } from "../src/engine.js";
import { handleBatchEdit, handleEdit } from "../src/handlers/code/edit.js";
import { handleDefinition, handleOutline, handleSearch } from "../src/handlers/navigate.js";
import { CognitiveEnforcer } from "../src/hooks/cognitive-enforcer.js";
import { TokenMonitor } from "../src/monitor.js";
import { handleCode, type McpToolResponse, type RouterDependencies } from "../src/router.js";

const HOOK = path.resolve(__dirname, "..", "templates", "hooks", "nreki-enforcer.mjs");
// 60 functions of 3 lines each: fn10 is L31-L33, fn50 is L151-L153.
const SOURCE = Array.from({ length: 60 }, (_, i) => `export function fn${i}(x: number): number {\n  return x + ${i};\n}`).join("\n") + "\n";
/** The Claude Code session the server was launched for (CLAUDE_CODE_SESSION_ID). */
const SESSION = "session-chronos-0001";

// Two HIGH-risk bodies an outline expands, and a trivial one it only lists.
const PRICING = [
    "export function calculatePrice(amount: number, rate: number): number {",
    "  let total = amount * rate;",
    "  total += amount / 10;",
    "  total -= rate % 3;",
    "  return total * 2 + 1;",
    "}",
    "export function computeMargin(price: number, cost: number): number {",
    "  let margin = price - cost;",
    "  margin *= 2;",
    "  margin += cost / price;",
    "  return margin * 100 - 1;",
    "}",
    "export function label(x: number): string {",
    "  return String(x);",
    "}",
].join("\n") + "\n";

let root: string;
let file: string;
let pricing: string;
let deps: RouterDependencies;

beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-a1203-chronos-"));
    vi.stubEnv("NREKI_SEMANTIC", "");
    vi.stubEnv("NREKI_VOYAGE_API_KEY", "");
    vi.stubEnv("VOYAGE_API_KEY", "");
    file = path.join(root, "src", "fragile.ts");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, SOURCE, "utf8");
    pricing = path.join(root, "src", "pricing.ts");
    fs.writeFileSync(pricing, PRICING, "utf8");

    // The session token the server publishes and the hook stamps on each receipt.
    const readToken = crypto.randomBytes(32).toString("hex");
    fs.mkdirSync(path.join(root, ".nreki", "sessions"), { recursive: true });
    fs.writeFileSync(
        path.join(root, ".nreki", "sessions", String(process.pid)),
        JSON.stringify({ startedAt: new Date().toISOString(), readToken }),
        "utf8",
    );
    const enforcer = new CognitiveEnforcer(root, "new-session");
    enforcer.configureNativeReads({ readToken, launchSession: SESSION });
    enforcer.bindToolUse(undefined, "claude-code");

    const chronos = new ChronosMemory(root);
    for (const fragile of [file, pricing]) {
        chronos.recordTrip(fragile, "doom loop 1");
        chronos.recordTrip(fragile, "doom loop 2");
        expect(chronos.isHighFriction(fragile)).toBe(true);
    }

    const engine = new NrekiEngine({ dbPath: path.join(root, ".nreki.db"), watchPaths: [root] });
    await engine.ensureIndexed();
    deps = { engine, monitor: new TokenMonitor(), sandbox: new AstSandbox(), circuitBreaker: new CircuitBreaker(root), enforcer, chronos };
});

afterEach(() => {
    deps.engine.shutdown();
    deps.sandbox.shutdown();
    // Chronos saves 1.5 s after a change: written now, its history is not written into a removed root later.
    deps.chronos?.forcePersist();
    vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

/** Claude Code's native Read once it returned its lines, through the real PostToolUse hook (v8). */
function nativeRead(range: { offset?: number; limit?: number } = {}): void {
    const total = SOURCE.split("\n").length; // Claude Code counts the empty last line too
    const startLine = range.offset ?? 1;
    const numLines = Math.min(total - startLine + 1, range.limit ?? total);
    const run = spawnSync(process.execPath, [HOOK], {
        cwd: root,
        env: { ...process.env, CLAUDE_PROJECT_DIR: root },
        input: JSON.stringify({
            hook_event_name: "PostToolUse", session_id: SESSION, tool_name: "Read",
            tool_input: { file_path: file, ...range },
            tool_response: { type: "text", file: { filePath: file, content: "…", numLines, startLine, totalLines: total } },
        }),
        encoding: "utf8",
    });
    expect(run.status, run.stderr).toBe(0);
}

const replaceFn = (n: number) => ({
    path: "src/fragile.ts", symbol: `fn${n}`, mode: "replace",
    new_code: `export function fn${n}(x: number): number {\n  return x * ${n};\n}`,
});
const textOf = (res: McpToolResponse): string => res.content[0].text;

describe("F13: Chronos accepts the reads the agent already has", () => {
    it("a whole native Read: the batch passes without a second read over MCP", async () => {
        nativeRead();

        const res = await handleCode("batch_edit", { action: "batch_edit", edits: [replaceFn(10), replaceFn(50)] }, deps);
        expect(textOf(res)).not.toContain("High Friction");
        expect(res.isError, textOf(res)).not.toBe(true);
        expect(fs.readFileSync(file, "utf8")).toContain("return x * 50;");
    });

    it("a whole native Read: a single edit passes too", async () => {
        nativeRead();

        const res = await handleCode("edit", { action: "edit", ...replaceFn(50) }, deps);
        expect(res.isError, textOf(res)).not.toBe(true);
    });

    it("a line-range native Read covers only the symbols inside it", async () => {
        nativeRead({ offset: 28, limit: 15 }); // L28-L42: fn10, not fn50

        expect(textOf(await handleEdit({ action: "edit", ...replaceFn(50) }, deps))).toContain("High Friction");
        expect(textOf(await handleBatchEdit({ action: "batch_edit", edits: [replaceFn(50)] }, deps))).toContain("High Friction");
        const inside = await handleCode("edit", { action: "edit", ...replaceFn(10) }, deps);
        expect(inside.isError, textOf(inside)).not.toBe(true);
    });

    it("definition credits the body it showed, and only that one", async () => {
        expect(textOf(await handleDefinition({ action: "definition", symbol: "fn10" }, deps))).toContain("return x + 10;");

        const shown = await handleCode("edit", { action: "edit", ...replaceFn(10) }, deps);
        expect(shown.isError, textOf(shown)).not.toBe(true);
        expect(textOf(await handleEdit({ action: "edit", ...replaceFn(50) }, deps))).toContain("High Friction");
    });

    it("search with include_raw credits the bodies it showed", async () => {
        const found = textOf(await handleSearch({ action: "search", query: "fn42", include_raw: true, limit: 1 }, deps));
        expect(found).toContain("return x + 42;");

        const shown = await handleCode("edit", { action: "edit", ...replaceFn(42) }, deps);
        expect(shown.isError, textOf(shown)).not.toBe(true);
        expect(textOf(await handleEdit({ action: "edit", ...replaceFn(50) }, deps))).toContain("High Friction");
    });

    it("an outline credits the bodies it expanded, not the ones it only listed", async () => {
        const outline = textOf(await handleOutline({ action: "outline", path: "src/pricing.ts" }, deps));
        expect(outline).toContain("### calculatePrice (L");
        expect(outline).not.toContain("### label (L");

        const expanded = await handleEdit({
            action: "edit", path: "src/pricing.ts", symbol: "calculatePrice", mode: "replace",
            new_code: "export function calculatePrice(amount: number, rate: number): number {\n  return amount * rate;\n}",
        }, deps);
        expect(expanded.isError, textOf(expanded)).not.toBe(true);
        expect(textOf(await handleEdit({
            action: "edit", path: "src/pricing.ts", symbol: "label", mode: "replace",
            new_code: "export function label(x: number): string {\n  return x.toString();\n}",
        }, deps))).toContain("High Friction");
    });
});
