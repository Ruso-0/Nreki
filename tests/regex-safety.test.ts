import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { NrekiEngine } from "../src/engine.js";
import { hasCatastrophicBacktracking } from "../src/handlers/navigate.js";
import { RegexMatchLimitExceeded, runRegexInWorker } from "../src/utils/regex-worker.js";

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
