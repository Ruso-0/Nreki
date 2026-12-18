import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NrekiEngine } from "../src/engine.js";
import { handleContext } from "../src/handlers/context-pack.js";
import { handleRead } from "../src/handlers/code/read.js";
import type { RouterDependencies } from "../src/router.js";
import { SessionOutput } from "../src/session-output.js";
import { estimateTokens } from "../src/utils/token-estimator.js";

describe("Context selection and dense reads", () => {
    let root: string, engine: NrekiEngine;
    beforeAll(async () => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-context-budget-"));
        const files = {
            "dispatch.js": [
                "function preview() { return [" + Array.from({ length: 120 }, (_, i) => i).join(", ") + "]; }",
                "function firstHelper() { return 1; }",
                "function secondHelper() { return 2; }",
                "function thirdHelper() { return 3; }",
                "function fourthHelper() { return 4; }",
                "function dispatchInvoice() { return 'dispatched'; }",
            ],
            "billing.js": ["function applyRefund() { return 'refunded'; }"],
        };
        for (const [name, lines] of Object.entries(files)) {
            fs.writeFileSync(path.join(root, name), lines.join("\n") + "\n".repeat(140) + "// end\n");
        }
        engine = new NrekiEngine({ watchPaths: [root], dbPath: path.join(root, ".nreki.db") });
        await engine.initialize();
        await engine.indexDirectory(root);
    });
    afterEach(() => vi.restoreAllMocks());
    afterAll(() => {
        engine.shutdown();
        fs.rmSync(root, { recursive: true, force: true });
    });

    async function context(query: string, names: string[], runnerUpScore = 95) {
        const hits = await Promise.all(names.map(async (name, i) => {
            const [c] = await engine.getChunksBySymbolExact(name, true);
            return { path: c.path, shorthand: c.shorthand, rawCode: c.raw_code, nodeType: c.node_type,
                startLine: c.start_line, endLine: c.end_line, symbolName: c.symbol_name,
                score: i === 0 ? 100 : runnerUpScore / i };
        }));
        vi.spyOn(engine, "search").mockResolvedValue(hits);
        const response = await handleContext({ action: "context", query, token_budget: 300 }, { engine } as RouterDependencies);
        return response.content[0].text;
    }

    it("spends the budget on the best hit before earlier lines of the same file", async () => {
        const text = await context("deliver a paid order", ["dispatchInvoice", "preview"]);
        expect(text).toContain("return 'dispatched'");
    });

    it("recovers a compound declaration in sixth place before pruning the list", async () => {
        const text = await context("dispatch a pending invoice",
            ["preview", "firstHelper", "secondHelper", "thirdHelper", "fourthHelper", "dispatchInvoice"]);
        expect(text).toContain("return 'dispatched'");
    });

    it("uses a complete compound name to resolve a close lexical tie", async () => {
        const text = await context("apply a refund to the bill", ["preview", "applyRefund"]);
        expect(text).toContain("return 'refunded'");
    });

    it("does not grant read credit for a one-line body over the explicit budget", async () => {
        const sessionOutput = new SessionOutput();
        const remember = vi.spyOn(sessionOutput, "remember");
        const result = await handleContext({
            action: "context", query: "inspect `preview`", path: "dispatch.js", token_budget: 300,
        }, { engine, sessionOutput } as RouterDependencies);
        const text = result.content[0].text;
        expect(text).toContain("function preview()");
        expect(text).toContain('compress focus:"preview"');
        expect(text).not.toContain("return [0, 1, 2");
        expect(estimateTokens(text)).toBeLessThanOrEqual(300);
        expect(remember).not.toHaveBeenCalled();
    });

    it("keeps a clear lexical leader across files", async () => {
        const text = await context("apply a refund to the bill", ["preview", "applyRefund"], 20);
        expect(text).toContain("function preview()");
    });

    it("preserves a semantic provider's ranking", async () => {
        vi.spyOn(engine, "getLastSearchProvenance").mockReturnValue({ mode: "dense+rerank" });
        const text = await context("apply a refund to the bill", ["preview", "applyRefund"]);
        expect(text).toContain("function preview()");
    });

    it.each(["", "\n"])("bounds a dense 99-line file with trailing newline %j, including framing", async suffix => {
        const src = Array.from({ length: 99 }, (_, i) => `export const row${i} = [` +
            Array.from({ length: 75 }, (_, j) => i * 100 + j).join(", ") + "];").join("\n") + suffix;
        fs.writeFileSync(path.join(root, "dense.js"), src);
        const sessionOutput = new SessionOutput();
        const receipt = vi.spyOn(sessionOutput, "remember");
        const usage = vi.spyOn(engine, "logUsage");
        const result = await handleRead({ action: "read", path: "dense.js" }, { engine, sessionOutput } as RouterDependencies);
        const text = result.content[0].text ?? "";
        const shown = estimateTokens(text);
        expect(text).toContain("AUTO-SHIELD");
        expect(text).toContain("Preview truncated");
        expect(text).toContain("row0");
        expect(shown).toBeLessThanOrEqual(12_000);
        expect(receipt).not.toHaveBeenCalled();
        expect(usage).toHaveBeenCalledWith("nreki_read", estimateTokens(src), shown, estimateTokens(src) - shown);
    });
});
