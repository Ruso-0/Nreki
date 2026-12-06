import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { NrekiEngine } from "../src/engine.js";
import { hasCatastrophicBacktracking } from "../src/handlers/navigate.js";
import { RegexExecutionTimeout, RegexMatchLimitExceeded, runRegexInWorker, runRegexOverBatches } from "../src/utils/regex-worker.js";

describe("fast_grep regex safety guard", () => {
    it.each([
        "(a+)+$",
        "(\\w+)+;",
        "(\\d+)*x",
        "((ab)+)+",
        "(a|aa)+$",
        "(?:[a-z]+){1,}",
        "((a+)?)+",
    ])("rejects the exponential shape %s", pattern => {
        expect(hasCatastrophicBacktracking(pattern)).toBe(true);
    });

    it.each([
        "#[0-9a-fA-F]{6}",
        "rgb\\([^)]+\\)",
        "foo(?:bar|baz)",
        "a{1,3}",
        "\\(a\\+\\)",
        // An optional group runs at most once, so it cannot multiply the
        // ways its inner quantifier splits the input.
        "\\d+(\\.\\d+)?px",
        "(\\w+)?",
        "(?:foo|bar)?",
    ])("keeps bounded or escaped regex %s", pattern => {
        expect(hasCatastrophicBacktracking(pattern)).toBe(false);
    });

    it("returns match offsets from the worker", async () => {
        await expect(runRegexInWorker("foo", "", ["foo x foo"])).resolves.toEqual([[
            { at: 0, len: 3, value: "foo" },
            { at: 6, len: 3, value: "foo" },
        ]]);
    });

    it("rejects an unbounded result instead of reporting an incomplete inventory", async () => {
        await expect(runRegexInWorker("a", "", ["a".repeat(10_001)])).rejects.toBeInstanceOf(RegexMatchLimitExceeded);
    });

    it("M2 (audit 2026-12-04): stops reading files once the limit is reached", async () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-regex-early-"));
        for (let i = 0; i < 300; i++) fs.writeFileSync(path.join(root, `f${i}.js`), `export const beacon${i} = ${i};\n`);
        const engine = new NrekiEngine({ dbPath: path.join(root, ".nreki.db"), watchPaths: [root] });
        try {
            await engine.ensureIndexed();
            const reads = vi.spyOn(fs.promises, "readFile");
            const hits = await engine.fastGrep("beacon\\d+", 1, { regex: true });
            expect(hits).toHaveLength(1);
            expect(reads.mock.calls.length).toBeLessThan(100);
            reads.mockRestore();

            // Every batch is scanned when the caller wants them all.
            const all = await engine.fastGrep("beacon\\d+", 100_000, { regex: true });
            expect(all).toHaveLength(300);
            expect(new Set(all.map(h => h.path)).size).toBe(300);
        } finally {
            engine.shutdown();
            fs.rmSync(root, { recursive: true, force: true });
        }
    });

    it("M2: the deadline applies to each batch, and a stop ends the scan", async () => {
        const pulled: number[] = [];
        let n = 0;
        await runRegexOverBatches("x", "", async () => (n < 5 ? (pulled.push(n++), ["x", "y"]) : null), matches => {
            expect(matches).toEqual([[{ at: 0, len: 1, value: "x" }], []]);
            return n === 2;
        });
        expect(pulled).toEqual([0, 1]);
        // A backtracking pattern still stops at the deadline of its batch.
        let sent = false;
        await expect(runRegexOverBatches("(\\w+){2,40}!", "", async () => (sent ? null : (sent = true, ["a".repeat(90)])), () => false, 300))
            .rejects.toBeInstanceOf(RegexExecutionTimeout);
    });

    it("a batch the worker never sees (the native accelerator scanned it) still counts against the deadline", async () => {
        let calls = 0;
        const scan = runRegexOverBatches("x", "", async () => {
            if (calls++ >= 20) return null;
            await new Promise(resolve => setTimeout(resolve, 15));
            return [];
        }, () => false, 10);
        await expect(scan).rejects.toBeInstanceOf(RegexExecutionTimeout);
        expect(calls).toBeLessThan(20);
    });

    it("checks the deadline when the last native batch returns null at the match limit", async () => {
        let now = 0;
        const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
        try {
            const scan = runRegexOverBatches("x", "", async () => {
                now = 101;
                return null;
            }, () => false, 10);
            await expect(scan).rejects.toBeInstanceOf(RegexExecutionTimeout);
        } finally {
            clock.mockRestore();
        }
    });

    it("sends only chunks inside the path scope to the worker", async () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-regex-scope-"));
        fs.mkdirSync(path.join(root, "slow"));
        fs.mkdirSync(path.join(root, "fast"));
        // `(\w+){2,40}!` passes the static guard but backtracks for far longer
        // than the worker deadline on a long word run. The timeout error tells
        // the agent to narrow the scope, so the scope must shrink the input.
        fs.writeFileSync(path.join(root, "slow", "long.js"), `export const k = "${"a".repeat(90)}" + Math.random();\n`);
        fs.writeFileSync(path.join(root, "fast", "ok.js"), "export const ok = 1;\n");
        const engine = new NrekiEngine({ dbPath: path.join(root, ".nreki.db"), watchPaths: [root] });
        try {
            await engine.ensureIndexed();
            await expect(engine.fastGrep("(\\w+){2,40}!", 50, { regex: true, scopePath: path.join(root, "fast") }))
                .resolves.toEqual([]);
        } finally {
            engine.shutdown();
            fs.rmSync(root, { recursive: true, force: true });
        }
    });
});
