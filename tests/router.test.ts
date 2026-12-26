/**
 * router.test.ts - Tests for the v3.0.1 router dispatcher.
 *
 * Covers:
 * - All 14 {tool, action} dispatch combinations
 * - Invalid action handling (including terminal→filter_output rename hint)
 * - Error response formatting
 * - Correct delegation to handler functions
 * - Flat parameter schema validation
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
    handleNavigate,
    handleCode,
    handleGuard,
    type RouterDependencies,
    type McpToolResponse,
} from "../src/router.js";
import { answeringRouterParts } from "./router-parts.js";
import fs from "fs";
import path from "path";
import os from "os";

// ─── Mock dependencies ──────────────────────────────────────────────

const createMockDeps = (tmpDir: string): RouterDependencies =>
    answeringRouterParts(tmpDir, { search: [], mapText: "# Repo Map\nfile1.ts\nfile2.ts" });

// ─── nreki_navigate dispatch ───────────────────────────────────────────

describe("handleNavigate", () => {
    let deps: RouterDependencies;
    let tmpDir: string;

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-router-"));
        deps = createMockDeps(tmpDir);
    });

    afterEach(() => {
        try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
    });

    it("dispatches 'search' action correctly", async () => {
        const result = await handleNavigate("search", { action: "search", query: "database init" }, deps);
        expect(result.content).toBeDefined();
        expect(result.content[0].type).toBe("text");
        expect(result.isError).toBeUndefined();
    });

    it("dispatches 'search' with results from engine", async () => {
        vi.spyOn(deps.engine, "search").mockResolvedValue([
            {
                path: "/test/file.ts",
                shorthand: "fn init()",
                rawCode: "function init() { ... }",
                nodeType: "function",
                startLine: 1,
                endLine: 5,
                score: 0.95,
            },
        ]);
        const result = await handleNavigate("search", { action: "search", query: "init" }, deps);
        expect(result.content[0].text).toContain("init");
        expect(result.content[0].text).toContain("Search");
    });

    it("dispatches 'definition' action correctly", async () => {
        const result = await handleNavigate("definition", { action: "definition", symbol: "MyClass" }, deps);
        expect(result.content[0].type).toBe("text");
        // No definition found in mock, so message should indicate that
        expect(result.content[0].text).toContain("MyClass");
    });

    it("dispatches 'references' action correctly", async () => {
        const result = await handleNavigate("references", { action: "references", symbol: "handleSearch" }, deps);
        expect(result.content[0].type).toBe("text");
    });

    it("dispatches 'outline' action correctly", async () => {
        const result = await handleNavigate("outline", { action: "outline", path: "src/router.ts" }, deps);
        expect(result.content[0].type).toBe("text");
    });

    it("dispatches 'map' action correctly", async () => {
        const result = await handleNavigate("map", { action: "map" }, deps);
        expect(result.content[0].text).toContain("Repo Map");
    });

    it("dispatches 'map' with refresh option", async () => {
        const result = await handleNavigate("map", { action: "map", refresh: true }, deps);
        expect(result.content[0].type).toBe("text");
    });

    it("returns error for invalid action", async () => {
        const result = await handleNavigate("invalid_action", { action: "invalid_action" }, deps);
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toContain("Unknown nreki_navigate action");
        expect(result.content[0].text).toContain("invalid_action");
    });

    it("lists valid actions in error message", async () => {
        const result = await handleNavigate("wrong", { action: "wrong" }, deps);
        expect(result.content[0].text).toContain("search");
        expect(result.content[0].text).toContain("definition");
        expect(result.content[0].text).toContain("references");
        expect(result.content[0].text).toContain("outline");
        expect(result.content[0].text).toContain("map");
    });

    it("reads query from flat params (not options bag)", async () => {
        const result = await handleNavigate("search", { action: "search", query: "specific query" }, deps);
        expect(result.content[0].text).toContain("specific query");
    });

    it("reads limit from flat params", async () => {
        const search = vi.spyOn(deps.engine, "search").mockResolvedValue([]);
        await handleNavigate("search", { action: "search", query: "test", limit: 5 }, deps);
        expect(search).toHaveBeenCalledWith("test", 5);
    });
});

// ─── nreki_code dispatch ───────────────────────────────────────────────

describe("handleCode", () => {
    let deps: RouterDependencies;
    let tmpDir: string;

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-router-"));
        deps = createMockDeps(tmpDir);
    });

    afterEach(() => {
        try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
    });

    it("dispatches 'read' action correctly", async () => {
        const testFile = path.join(tmpDir, "test.ts");
        fs.writeFileSync(testFile, "const x = 1;\n".repeat(100));

        const result = await handleCode("read", { action: "read", path: testFile }, deps);
        expect(result.content[0].type).toBe("text");
    });

    it("dispatches 'compress' action correctly", async () => {
        const testFile = path.join(tmpDir, "compress-test.ts");
        fs.writeFileSync(testFile, "function foo() { return 1; }\n".repeat(50));

        const result = await handleCode("compress", { action: "compress", path: testFile, level: "medium" }, deps);
        expect(result.content[0].type).toBe("text");
    });

    it("dispatches 'edit' validates required fields conditionally", async () => {
        // 1. Fails on missing symbol first
        const res1 = await handleCode("edit", { action: "edit", path: "test.ts" }, deps);
        expect(res1.content[0].text).toContain("symbol");
        expect(res1.content[0].text).not.toContain("new_code");

        // 2. With symbol provided, fails on missing new_code
        const res2 = await handleCode("edit", { action: "edit", path: "test.ts", symbol: "foo" }, deps);
        expect(res2.content[0].text).toContain("new_code");
    });

    it("dispatches 'undo' requires valid file", async () => {
        const result = await handleCode("undo", { action: "undo", path: "nonexistent.ts" }, deps);
        expect(result.content[0].text).toContain("nreki_undo");
    });

    it("dispatches 'filter_output' requires output", async () => {
        const result = await handleCode("filter_output", { action: "filter_output" }, deps);
        expect(result.content[0].text).toContain("output");
    });

    it("dispatches 'filter_output' filters noisy output", async () => {
        const noisyOutput = "Error: something broke\n".repeat(10) +
            "\x1b[31mRed text\x1b[0m\n".repeat(5) +
            "  at node_modules/foo.js:42:10\n".repeat(20);

        const result = await handleCode("filter_output", { action: "filter_output", output: noisyOutput }, deps);
        expect(result.content[0].text).toContain("Terminal Filter");
    });

    it("returns error for invalid action", async () => {
        const result = await handleCode("deploy", { action: "deploy", path: "file.ts" }, deps);
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toContain("Unknown nreki_code action");
        expect(result.content[0].text).toContain("deploy");
    });

    it("lists valid actions in error message", async () => {
        const result = await handleCode("wrong", { action: "wrong", path: "file.ts" }, deps);
        expect(result.content[0].text).toContain("read");
        expect(result.content[0].text).toContain("compress");
        expect(result.content[0].text).toContain("edit");
        expect(result.content[0].text).toContain("undo");
        expect(result.content[0].text).toContain("filter_output");
    });

    it("shows helpful hint when 'terminal' is used (renamed to filter_output)", async () => {
        const result = await handleCode("terminal", { action: "terminal" }, deps);
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toContain("renamed");
        expect(result.content[0].text).toContain("filter_output");
    });

    it("reads edit params from flat object (not options bag)", async () => {
        const result = await handleCode("edit", {
            action: "edit",
            path: "test.ts",
            symbol: "myFunc",
            new_code: "function myFunc() {}",
        }, deps);
        // Should attempt to edit (not complain about missing params)
        expect(result.content[0].text).not.toContain("are required");
    });
});

// ─── nreki_guard dispatch ──────────────────────────────────────────────

describe("handleGuard", () => {
    let deps: RouterDependencies;
    let tmpDir: string;

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-router-"));
        deps = createMockDeps(tmpDir);
    });

    afterEach(() => {
        try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
    });

    it("dispatches 'pin' action correctly", async () => {
        const result = await handleGuard("pin", { action: "pin", text: "Always use camelCase" }, deps);
        expect(result.content[0].text).toContain("Pin");
        expect(result.content[0].type).toBe("text");
    });

    it("dispatches 'pin' requires text", async () => {
        const result = await handleGuard("pin", { action: "pin" }, deps);
        expect(result.content[0].text).toContain("text");
    });

    it("dispatches 'unpin' action correctly", async () => {
        // Pin first, then unpin
        await handleGuard("pin", { action: "pin", text: "Test rule" }, deps);
        const result = await handleGuard("unpin", { action: "unpin", id: "pin_001" }, deps);
        expect(result.content[0].type).toBe("text");
    });

    it("dispatches 'status' action correctly", async () => {
        const result = await handleGuard("status", { action: "status" }, deps);
        expect(result.content[0].text).toContain("Index Status");
    });

    it("dispatches 'report' action correctly", async () => {
        const result = await handleGuard("report", { action: "report" }, deps);
        expect(result.content[0].text).toContain("Session Report");
    });

    it("returns error for invalid action", async () => {
        const result = await handleGuard("deploy", { action: "deploy" }, deps);
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toContain("Unknown nreki_guard action");
    });

    it("lists valid actions in error message", async () => {
        const result = await handleGuard("wrong", { action: "wrong" }, deps);
        expect(result.content[0].text).toContain("pin");
        expect(result.content[0].text).toContain("unpin");
        expect(result.content[0].text).toContain("status");
        expect(result.content[0].text).toContain("report");
    });

    it("reads pin text from flat params (not options bag)", async () => {
        // Unpin any previous test pins to make room
        for (let i = 1; i <= 20; i++) {
            await handleGuard("unpin", { action: "unpin", id: `pin_${String(i).padStart(3, "0")}` }, deps);
        }
        const result = await handleGuard("pin", { action: "pin", text: "Use strict mode" }, deps);
        expect(result.content[0].text).toContain("Use strict mode");
    });
});

// ─── Response format ────────────────────────────────────────────────

describe("Response format", () => {
    let deps: RouterDependencies;
    let tmpDir: string;

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-router-"));
        deps = createMockDeps(tmpDir);
    });

    afterEach(() => {
        try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
    });

    it("all responses have content array with text type", async () => {
        const results: McpToolResponse[] = [
            await handleNavigate("search", { action: "search", query: "test" }, deps),
            await handleCode("filter_output", { action: "filter_output", output: "hello" }, deps),
            await handleGuard("status", { action: "status" }, deps),
        ];

        for (const result of results) {
            expect(result.content).toBeInstanceOf(Array);
            expect(result.content.length).toBeGreaterThan(0);
            expect(result.content[0].type).toBe("text");
            expect(typeof result.content[0].text).toBe("string");
        }
    });

    it("error responses always have isError: true", async () => {
        const errors: McpToolResponse[] = [
            await handleNavigate("bad_action", { action: "bad_action" }, deps),
            await handleCode("bad_action", { action: "bad_action" }, deps),
            await handleGuard("bad_action", { action: "bad_action" }, deps),
        ];

        for (const result of errors) {
            expect(result.isError).toBe(true);
        }
    });

    it("successful responses do not set isError", async () => {
        const success = await handleNavigate("search", { action: "search", query: "test" }, deps);
        expect(success.isError).toBeUndefined();
    });
});
