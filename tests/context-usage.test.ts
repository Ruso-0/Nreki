import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CircuitBreaker } from "../src/circuit-breaker.js";
import { NrekiDB } from "../src/database.js";
import { NrekiEngine } from "../src/engine.js";
import { handleNavigate } from "../src/router.js";
import { estimateTokens } from "../src/utils/token-estimator.js";
import { partsOf } from "./router-parts.js";

describe("context usage recorded across the reply boundary", () => {
    let root: string;
    let engine: NrekiEngine;
    const open = () => new NrekiEngine({ watchPaths: [root], dbPath: path.join(root, ".nreki.db") });
    beforeEach(async () => {
        root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "nreki-context-usage-")));
        engine = open();
        await engine.initialize();
    });
    afterEach(() => {
        vi.restoreAllMocks();
        engine.shutdown();
        fs.rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    });

    it.each(["lf", "original"] as const)("defers a long file through heartbeat and reports the exact %s text immediately", async form => {
        const source = "export function reconcileLedger() { return 42; }\r\n"
            + Array.from({ length: 160 }, (_, i) => `export const value${i} = ${i};\r\n`).join("");
        const file = path.join(root, "ledger.ts");
        fs.writeFileSync(file, source);
        await engine.indexDirectory(root);
        const count = vi.spyOn(engine.fileTokens, "count");
        const terms = form === "original" ? ["reconcileLedger"] : undefined;
        const deps = partsOf(engine, { circuitBreaker: new CircuitBreaker() });
        const answer = await handleNavigate("context", { action: "context", query: "reconcileLedger()", terms }, deps);
        expect(answer.content[0].text).toContain("reconcileLedger");
        const output = estimateTokens(answer.content[0].text);
        expect(engine.getUsageStats(engine.getSessionStart(), "output").total_output).toBe(output);
        expect(count).not.toHaveBeenCalled();
        fs.writeFileSync(file, "export const changed = 1;\n");
        const admitted = form === "original" ? source : source.replace(/\r\n/g, "\n");
        const raw = estimateTokens(admitted);
        expect(engine.getUsageStats(engine.getSessionStart())).toEqual({
            total_input: raw, total_output: output, total_saved: Math.max(0, raw - output), tool_calls: 1,
        });
        expect(count).toHaveBeenCalledWith(admitted, form);
        await nextTurn();
        expect(count).toHaveBeenCalledTimes(1);
    });

    it("counts on the next turn without a stats reader and flushes only once", async () => {
        const count = vi.spyOn(engine.fileTokens, "count");
        const code = "export const raw = 10;\n".repeat(40);
        engine.logContextUsage(3, [code, code], "original"); // equal sources at two paths
        engine.logContextUsage(7, [], "lf");
        expect(count).not.toHaveBeenCalled();
        await nextTurn();
        expect(count).toHaveBeenCalledTimes(2);
        await engine.flushUsage();
        const raw = 2 * estimateTokens(code);
        expect(engine.getUsageStats()).toEqual({
            total_input: raw + 7, total_output: 10, total_saved: raw - 3, tool_calls: 2,
        });
        expect(count).toHaveBeenCalledTimes(2);
    });

    it("preserves call order at a batch boundary and persists a pending row on immediate shutdown", async () => {
        const write = vi.spyOn(NrekiDB.prototype, "batchInsertUsage");
        const code = "export const old = 1;\n".repeat(10);
        const raw = estimateTokens(code);
        for (let i = 0; i < 48; i++) engine.logUsage("read", 1, 1, 0);
        engine.logContextUsage(2, [code], "lf");
        engine.logUsage("search", 3, 3, 0);
        expect(write.mock.calls[0][0].slice(-2)).toEqual([
            ["nreki_context", raw, 2, raw - 2], ["search", 3, 3, 0],
        ]);
        engine.logContextUsage(4, [code], "original");
        engine.shutdown();
        await nextTurn();
        expect(write).toHaveBeenCalledTimes(2);
        engine = open();
        await engine.initialize();
        expect(engine.getUsageStats()).toEqual({
            total_input: 51 + 2 * raw, total_output: 57, total_saved: 2 * raw - 6, tool_calls: 51,
        });
    });
});
