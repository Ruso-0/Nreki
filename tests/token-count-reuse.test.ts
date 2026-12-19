import { describe, expect, it, vi } from "vitest";
import { createRequire } from "node:module";
import { estimateTokens } from "../src/utils/token-estimator.js";

describe("usage and latency telemetry", () => {
    it("counts an identical response only once per turn, and measures a changed reply", async () => {
        const tokenizer: typeof import("tiktoken") = createRequire(import.meta.url)("tiktoken");
        const count = vi.spyOn(tokenizer.Tiktoken.prototype, "encode_ordinary");
        const text = "response Ω\r\n😃 — x".repeat(200);
        try {
            const expected = estimateTokens(text);
            expect(estimateTokens([text].join(""))).toBe(expected);
            expect(count).toHaveBeenCalledTimes(1);
            expect(estimateTokens(text + " more data")).toBeGreaterThan(expected);
            expect(estimateTokens(text)).toBe(expected);
            expect(count).toHaveBeenCalledTimes(3);
            await new Promise<void>(resolve => setImmediate(resolve));
            expect(estimateTokens(text)).toBe(expected);
            expect(count).toHaveBeenCalledTimes(4);
        } finally { count.mockRestore(); }
    });
});
