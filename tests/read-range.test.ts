import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { AstSandbox } from "../src/ast-sandbox.js";
import { ChronosMemory } from "../src/chronos-memory.js";
import { CircuitBreaker } from "../src/circuit-breaker.js";
import { NrekiEngine } from "../src/engine.js";
import { CognitiveEnforcer } from "../src/hooks/cognitive-enforcer.js";
import { TokenMonitor } from "../src/monitor.js";
import { handleCode, type CodeParams } from "../src/router.js";
import { SessionOutput } from "../src/session-output.js";
import { estimateTokens } from "../src/utils/token-estimator.js";

describe("read line ranges", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-read-range-"));
    const engine = new NrekiEngine({ dbPath: path.join(root, ".nreki.db"), watchPaths: [root] });
    const enforcer = new CognitiveEnforcer(root);
    const chronos = new ChronosMemory(root);
    const sessionOutput = new SessionOutput();
    const deps = {
        engine, enforcer, chronos, sessionOutput,
        monitor: new TokenMonitor(), sandbox: new AstSandbox(), circuitBreaker: new CircuitBreaker(root),
    };
    const read = (args: Partial<CodeParams>) =>
        handleCode("read", { action: "read", path: "small.ts", ...args }, deps);

    beforeAll(async () => {
        fs.writeFileSync(path.join(root, "small.ts"), "\uFEFF// first\r\n  // middle\r\n\r\n// last\r\n");
        fs.writeFileSync(path.join(root, "big.ts"), Array.from({ length: 4000 },
            (_, i) => `export const item${i + 1} = ${i + 1};`).join("\n"));
        fs.writeFileSync(path.join(root, "wide.js"), "// " + "word, ".repeat(12_000) + "\n// remainder");
        await engine.initialize();
    });
    afterEach(() => { vi.restoreAllMocks(); });
    afterAll(() => {
        engine.shutdown();
        fs.rmSync(root, { recursive: true, force: true });
    });

    it("uses one-based offsets, preserves indentation and CRLF, and counts empty lines", async () => {
        const text = (await read({ offset: 2, limit: 3, compress: false })).content[0].text;
        expect(text).toContain("lines 2-4 of 4");
        expect(text).toContain("  // middle\r\n\r\n// last");
        expect(text).not.toContain("// first");
        expect((await read({ limit: 1 })).content[0].text).toContain("\n// first\n");
        expect((await read({ offset: 4 })).content[0].text).toContain("lines 4-4 of 4");
        expect((await read({ offset: 5 })).isError).toBe(true);
    });

    it("reads a small literal window directly from a large file without compression or edit credit", async () => {
        const compress = vi.spyOn(engine, "compressFileAdvanced");
        const mark = vi.spyOn(engine, "markFileRead");
        const usage = vi.spyOn(engine, "logUsage");
        const credit = vi.spyOn(enforcer, "registerRawRead");
        const receipt = vi.spyOn(sessionOutput, "remember");
        const text = (await read({ path: "big.ts", offset: 3150, limit: 1 })).content[0].text;
        expect(text).toContain("export const item3150 = 3150;");
        expect(text).not.toMatch(/item3149|item3151|AUTO-SHIELD|Read receipt/);
        expect(usage).toHaveBeenCalledWith("nreki_read", estimateTokens(text), estimateTokens(text), 0);
        expect(compress).not.toHaveBeenCalled();
        expect(mark).not.toHaveBeenCalled();
        expect(credit).not.toHaveBeenCalled();
        expect(receipt).not.toHaveBeenCalled();
        expect(chronos.hasReadUncompressed(path.join(root, "big.ts"))).toBe(false);
    });

    it("labels truncation with a continuation at the first unshown complete line", async () => {
        const text = (await read({ path: "big.ts", offset: 7, limit: 10_000 })).content[0].text;
        expect(estimateTokens(text)).toBeLessThanOrEqual(12_000);
        const next = Number(/Truncated\. Continue with offset:(\d+)/.exec(text)?.[1]);
        expect(next).toBeGreaterThan(7);
        expect(text).toContain(`item${next - 1} = ${next - 1};`);
        expect(text).not.toContain(`item${next} =`);
        const continuation = await read({ path: "big.ts", offset: next, limit: 1 });
        expect(continuation.content[0].text).toContain(`item${next} = ${next};`);
    });

    it("explicitly labels an oversized single line without granting read credit", async () => {
        const text = (await read({ path: "wide.js", limit: 1 })).content[0].text;
        expect(text).toContain("Line 1 truncated");
        expect(text).not.toMatch(/remainder|Read receipt/);
        expect(estimateTokens(text)).toBeLessThanOrEqual(12_000);
        expect(chronos.hasReadUncompressed(path.join(root, "wide.js"))).toBe(false);
    });

    it.each([
        { limit: 0 }, { offset: -1 }, { offset: 1.5 }, { limit: Infinity }, { limit: Number.MAX_SAFE_INTEGER + 1 },
        { focus: "" }, { search_text: "" }, { since: "receipt" }, { compress: true }, { level: "light" },
        { tier: 2 }, { _nreki_bypass: "chronos_recovery" }, { path: "../outside.ts" },
    ])("rejects invalid combinations and unsafe paths %j", async (args) => {
        expect((await read({ offset: 1, ...args })).isError).toBe(true);
    });

    it("rejects ranges on compress and preserves whole reads without offsets or limits", async () => {
        const params = { action: "compress", path: "small.ts", limit: 1 };
        expect((await handleCode("compress", params, deps)).isError).toBe(true);
        expect((await read({})).content[0].text).toContain("Read receipt:");
        expect(chronos.hasReadUncompressed(path.join(root, "small.ts"))).toBe(true);
    });
});
