import { describe, expect, it, vi } from "vitest";
import { createRequire } from "node:module";
import { WholeFileTokens, estimateTokens } from "../src/utils/token-estimator.js";
import { GrepBudget } from "../src/search/regex-texts.js";

const { Tiktoken } = createRequire(import.meta.url)("tiktoken") as typeof import("tiktoken");

describe("whole file context token budget", () => {
    it("reuses only the same revision, tokenizer and normal form", () => {
        const cache = new WholeFileTokens(new GrepBudget());
        const text = "const año = '🧭';\r\n".repeat(23);
        const lf = text.replace(/\r\n/g, "\n");
        const expected = [text, lf, lf + "extra"].map(t => estimateTokens(t));
        const spy = vi.spyOn(Tiktoken.prototype, "encode_ordinary");
        try {
            for (let i = 0; i < 3; i++) {
                expect(cache.count(text, "original")).toBe(expected[0]);
                expect(cache.count(lf, "lf")).toBe(expected[1]);
                expect(cache.count(lf + "extra", "lf")).toBe(expected[2]);
                expect(cache.count(lf, "original")).toBe(expected[1]);
            }
            expect(spy).toHaveBeenCalledTimes(4);
        } finally { spy.mockRestore(); }
    });

    it("shares capacity with grep, evicts old revisions and releases its own memory", () => {
        const budget = new GrepBudget("0.001");
        expect(budget.reserve(512)).toBe(true);
        const cache = new WholeFileTokens(budget);
        for (let i = 0; i < 50; i++) {
            const text = "export const value = " + i;
            expect(cache.count(text, "lf")).toBe(estimateTokens(text));
            expect(budget.usedBytes).toBeLessThanOrEqual(budget.limitBytes);
        }
        expect(budget.usedBytes).toBeGreaterThan(512);
        cache.clear();
        expect(budget.usedBytes).toBe(512);
        const disabled = new WholeFileTokens(new GrepBudget("0"));
        expect(disabled.count("東京", "original")).toBe(estimateTokens("東京"));
    });
});
