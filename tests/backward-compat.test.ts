/**
 * backward-compat.test.ts - Backward compatibility tests for v3.0.1.
 *
 * For each of the 16 original tools, verifies that the equivalent
 * router call produces a valid response structure. This ensures
 * all original functionality is accessible through the new 3-tool API.
 *
 * v3.0.1: Updated to use flat params (no more options bag).
 * "terminal" action renamed to "filter_output".
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
    handleNavigate,
    handleCode,
    handleGuard,
    type RouterDependencies,
} from "../src/router.js";
import { answeringRouterParts } from "./router-parts.js";
import { estimateTokens } from "../src/utils/token-estimator.js";

// ─── Shared mock ────────────────────────────────────────────────────

const tempRoots: string[] = [];

function createMockRoot(): string {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-backcompat-"));
    const srcDir = path.join(root, "src");
    fs.mkdirSync(srcDir, { recursive: true });
    fs.writeFileSync(
        path.join(srcDir, "router.ts"),
        "export class CircuitBreaker {}\nexport function handleSearch() { return 1; }\n",
    );
    fs.writeFileSync(
        path.join(srcDir, "file.ts"),
        "export function init() { return 1; }\n",
    );
    tempRoots.push(root);
    return root;
}

const createMockDeps = (): RouterDependencies => answeringRouterParts(createMockRoot(), {
    search: [{
        path: "/src/file.ts", shorthand: "fn init()", rawCode: "function init() { return 1; }", nodeType: "function", startLine: 1, endLine: 3, score: 0.85,
    }],
    mapText: "# Repo Map\nsrc/index.ts\nsrc/router.ts",
});

afterEach(() => {
    while (tempRoots.length > 0) {
        const root = tempRoots.pop();
        if (root) fs.rmSync(root, { recursive: true, force: true });
    }
});

// ─── Original nreki_navigate tools ─────────────────────────────────────

describe("Backward Compatibility: nreki_navigate tools", () => {
    let deps: RouterDependencies;

    beforeEach(() => {
        deps = createMockDeps();
    });

    it("nreki_search → nreki_navigate action:'search'", async () => {
        const result = await handleNavigate("search", { action: "search", query: "database initialization", limit: 5 }, deps);
        expect(result.content[0].text).toContain("Search");
        expect(result.isError).toBeUndefined();
    });

    it("nreki_def → nreki_navigate action:'definition'", async () => {
        const result = await handleNavigate("definition", { action: "definition", symbol: "CircuitBreaker", kind: "class" }, deps);
        expect(result.content).toBeDefined();
        expect(result.content[0].type).toBe("text");
    });

    it("nreki_refs → nreki_navigate action:'references'", async () => {
        const result = await handleNavigate("references", { action: "references", symbol: "handleSearch" }, deps);
        expect(result.content).toBeDefined();
        expect(result.content[0].type).toBe("text");
    });

    it("nreki_outline → nreki_navigate action:'outline'", async () => {
        const result = await handleNavigate("outline", { action: "outline", path: "src/router.ts" }, deps);
        expect(result.content).toBeDefined();
        expect(result.content[0].type).toBe("text");
    });

    it("nreki_map → nreki_navigate action:'map'", async () => {
        const result = await handleNavigate("map", { action: "map", refresh: false }, deps);
        expect(result.content[0].text).toContain("Repo Map");
    });
});

// ─── Original nreki_code tools ─────────────────────────────────────────

describe("Backward Compatibility: nreki_code tools", () => {
    let deps: RouterDependencies;

    beforeEach(() => {
        deps = createMockDeps();
    });

    it("nreki_read → nreki_code action:'read'", async () => {
        // Read with a non-existent file should return an error
        const result = await handleCode("read", { action: "read", path: "nonexistent.ts" }, deps);
        expect(result.content[0].type).toBe("text");
    });

    it("nreki_compress → nreki_code action:'compress'", async () => {
        const result = await handleCode("compress", { action: "compress", path: "nonexistent.ts", level: "medium" }, deps);
        expect(result.content[0].type).toBe("text");
    });

    it("nreki_semantic_edit → nreki_code action:'edit'", async () => {
        const result = await handleCode("edit", {
            action: "edit",
            path: "test.ts",
            symbol: "myFunction",
            new_code: "function myFunction() { return 42; }",
        }, deps);
        expect(result.content[0].type).toBe("text");
    });

    it("nreki_undo → nreki_code action:'undo'", async () => {
        const result = await handleCode("undo", { action: "undo", path: "no-backup.ts" }, deps);
        expect(result.content[0].text).toContain("nreki_undo");
    });

    it("nreki_terminal → nreki_code action:'filter_output' (renamed in v3.0.1)", async () => {
        const noisy = "npm ERR! code ELIFECYCLE\nerror TS2345: Argument mismatch\n" +
            "  at Module._compile (internal/modules/cjs/loader.js:1063:30)\n" +
            "  at node_modules/ts-node/src/index.ts:1618:12\n";
        const result = await handleCode("filter_output", { action: "filter_output", output: noisy, max_lines: 50 }, deps);
        const text = result.content[0].text;
        expect(text).toContain("ELIFECYCLE");
        expect(text).toContain("TS2345: Argument mismatch");
        expect(estimateTokens(text)).toBeLessThanOrEqual(estimateTokens(noisy));
    });

    it("old 'terminal' action gives helpful rename hint", async () => {
        const result = await handleCode("terminal", { action: "terminal" }, deps);
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toContain("renamed");
        expect(result.content[0].text).toContain("filter_output");
        expect(result.content[0].text).toContain("v3.0.1");
    });
});

// ─── Original nreki_guard tools ────────────────────────────────────────

describe("Backward Compatibility: nreki_guard tools", () => {
    let deps: RouterDependencies;

    beforeEach(() => {
        deps = createMockDeps();
    });

    it("nreki_pin → nreki_guard action:'pin'", async () => {
        const result = await handleGuard("pin", { action: "pin", text: "Always use strict null checks" }, deps);
        expect(result.content[0].text).toContain("Pin");
        // Could be ADDED or FAILED (max pins) depending on existing state
        expect(result.content[0].type).toBe("text");
    });

    it("nreki_pin (remove) → nreki_guard action:'unpin'", async () => {
        // Pin first, then try to unpin
        await handleGuard("pin", { action: "pin", text: "Test rule to remove" }, deps);
        const result = await handleGuard("unpin", { action: "unpin", id: "pin_001" }, deps);
        expect(result.content[0].type).toBe("text");
    });

    it("nreki_status → nreki_guard action:'status'", async () => {
        const result = await handleGuard("status", { action: "status" }, deps);
        expect(result.content[0].text).toContain("Index Status");
        expect(result.content[0].text).toContain("Files");
        expect(result.content[0].text).toContain("Chunks");
    });

    it("nreki_session_report → nreki_guard action:'report'", async () => {
        const result = await handleGuard("report", { action: "report" }, deps);
        expect(result.content[0].text).toContain("Session Report");
        expect(result.content[0].text).toContain("Tokens Saved");
    });
});

// ─── Removed tools validation ───────────────────────────────────────

describe("Removed tools are correctly integrated", () => {
    let deps: RouterDependencies;

    beforeEach(() => {
        deps = createMockDeps();
    });

    it("nreki_validate is now automatic inside nreki_code edit - edit with missing symbol reports error", async () => {
        const result = await handleCode("edit", { action: "edit", path: "test.ts", symbol: "", new_code: "" }, deps);
        expect(result.content[0].text).toContain("symbol");
    });

    it("nreki_circuit_breaker is now passive middleware - breaker accessible via guard status", async () => {
        const result = await handleGuard("status", { action: "status" }, deps);
        expect(result.content[0].type).toBe("text");
    });
});
