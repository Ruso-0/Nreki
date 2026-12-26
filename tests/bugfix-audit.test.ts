import { describe, it, expect, vi, beforeEach } from "vitest";
import path from "path";
import fs from "fs";
import os from "os";
import { CircuitBreaker } from "../src/circuit-breaker.js";
import { defined } from "./defined.js";

describe("Bug 1: Path normalization in Circuit Breaker", () => {
    it("should treat relative and absolute paths as the same file", () => {
        const cb = new CircuitBreaker();
        const cwd = process.cwd();
        const relativePath = "src/app.ts";
        const absolutePath = path.resolve(cwd, relativePath);

        // Simulate 3 failures with mixed path formats
        cb.recordToolCall("nreki_code:edit", "TypeError: fail", relativePath);
        cb.recordToolCall("nreki_code:edit", "TypeError: fail", absolutePath);
        cb.recordToolCall("nreki_code:edit", "TypeError: fail", "src/app.ts");

        const state = cb.getState();
        // Should be tripped - all 3 failures are on the SAME normalized file
        expect(state.tripped).toBe(true);
    });

    it("should normalize Windows backslashes", () => {
        const cb = new CircuitBreaker();

        cb.recordToolCall("nreki_code:edit", "TypeError: fail", "src\\app.ts");
        cb.recordToolCall("nreki_code:edit", "TypeError: fail", "src/app.ts");

        const state = cb.getState();
        // Both should map to the same key
        const uniqueFiles = new Set(
            state.history.map(r => r.filePath).filter(Boolean)
        );
        expect(uniqueFiles.size).toBe(1);
    });
});

describe("Bug 3: Plaintext fallback for unsupported languages", () => {
    it("should index a .zig file as plaintext chunk", async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tg-lang-"));
        const sourceFile = path.join(tmpDir, "main.zig");
        fs.writeFileSync(sourceFile, 'pub fn main() void {\n    return;\n}');

        const { NrekiEngine } = await import("../src/engine.js");
        const engine = new NrekiEngine({
            dbPath: path.join(tmpDir, "test.db"),
            watchPaths: [tmpDir],
        });
        await engine.initialize();

        const result = await engine.indexFile(sourceFile);

        // Should NOT be null - should have indexed as plaintext
        expect(result).not.toBeNull();
        expect(defined(result).chunks.length).toBeGreaterThan(0);
        expect(defined(result).chunks[0].nodeType).toBe("file");
        expect(defined(result).chunks[0].rawCode).toContain("fn main()");

        // Cleanup
        engine.shutdown();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it("should find Zig code via BM25 search after plaintext indexing", async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tg-search-"));
        const sourceFile = path.join(tmpDir, "auth.zig");
        fs.writeFileSync(sourceFile, [
            "pub fn validate_token(token: []const u8) bool {",
            "    return token.len > 0;",
            "}",
            "",
        ].join("\n"));

        const { NrekiEngine } = await import("../src/engine.js");
        const engine = new NrekiEngine({
            dbPath: path.join(tmpDir, "test.db"),
            watchPaths: [tmpDir],
        });
        await engine.initialize();
        await engine.indexFile(sourceFile);

        // BM25 search should find the plaintext file.
        const results = await engine.search("validate_token", 5);
        expect(results.length).toBeGreaterThan(0);
        expect(results[0].rawCode).toContain("validate_token");

        engine.shutdown();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });
});
