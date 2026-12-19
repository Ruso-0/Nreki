import fs from "node:fs";
import { expect, it, vi } from "vitest";
import { GrepBudget, RegexTexts } from "../src/search/regex-texts.js";

it("bounds negative evidence and releases only its share of the grep budget", () => {
    const stamp = fs.statSync("package.json", { bigint: true });
    const budget = new GrepBudget("0.004");
    expect(budget.reserve(1700)).toBe(true);
    const texts = new RegexTexts(budget);
    const files = ["a", "b"].map(file => ({ file, textFile: false }));
    for (const { file } of files) texts.keep(file, false, "abc", stamp);
    expect(texts.plan(files, 0, () => false)).toEqual([stamp, undefined]);
    expect(budget.usedBytes).toBeLessThanOrEqual(budget.limitBytes);
    texts.invalidate("a");
    expect(budget.usedBytes).toBe(1700);
    texts.keep("b", false, "abc", stamp);
    texts.keep("b", false, "abc", stamp);
    texts.clear();
    expect(budget.usedBytes).toBe(1700);
});

it("honors zero and defaults invalid settings to 128 MiB", () => {
    vi.stubEnv("NREKI_FASTGREP_INDEX_MB", "0");
    try {
        const texts = new RegexTexts();
        texts.keep("a", false, "", fs.statSync("package.json", { bigint: true }));
        expect(texts.budget.usedBytes).toBe(0);
        expect(texts.budget.limitBytes).toBe(0);
        for (const bad of ["-1", " ", "NaN", "Infinity", "1e99"]) {
            expect(new GrepBudget(bad).limitBytes).toBe(128 * 1024 * 1024);
        }
    } finally { vi.unstubAllEnvs(); }
});
