/**
 * search-no-results-hint.test.ts — v11.4.2 UX regression guard
 * (v12.0.0 amputation update: hybrid_search removed; hints now point to
 *  fast_grep and host-agent grep only).
 *
 * v11.4.1 user feedback: when semantic search returns empty, the user
 * resorted to native grep because the response gave no hint about
 * available fallbacks. The "Index pending" branch already suggested
 * fallbacks — the "No results" branch was asymmetric.
 *
 * v11.4.2 added fallback hints to the "No semantic results found" branch.
 * v12.0.0 amputated hybrid_search; the hint set is now {fast_grep,
 * broaden query, host grep}.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { handleNavigate, type RouterDependencies } from "../src/router.js";
import { routerParts } from "./router-parts.js";
import fs from "fs";
import path from "path";
import os from "os";

function depsWithEmptySearch(tmpDir: string, hasIndexed: boolean): RouterDependencies {
    const deps = routerParts(tmpDir);
    vi.spyOn(deps.engine, "initialize").mockResolvedValue(undefined);
    vi.spyOn(deps.engine, "hasIndexedFiles").mockReturnValue(hasIndexed);
    vi.spyOn(deps.engine, "hasFreshIndex").mockReturnValue(hasIndexed);
    vi.spyOn(deps.engine, "ensureIndexedBackground").mockReturnValue(false);
    vi.spyOn(deps.engine, "search").mockResolvedValue([]);
    vi.spyOn(deps.engine, "getStats").mockReturnValue({
        filesIndexed: 42, totalChunks: 1234, totalRawChars: 5000, totalShorthandChars: 2000, compressionRatio: 0.6, watchedPaths: [tmpDir],
    });
    vi.spyOn(deps.engine, "logUsage").mockReturnValue(undefined);
    return deps;
}

describe("v11.4.2 — search 'No results' fallback hint", () => {
    let tmpDir: string;

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "v1142-search-"));
    });

    afterEach(() => { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {} });

    it("emits fallback hints (fast_grep, broaden query, host grep) on empty results", async () => {
        const deps = depsWithEmptySearch(tmpDir, /* hasIndexed */ true);

        const result = await handleNavigate("search", {
            action: "search",
            query: "nonexistent-symbol-xyz",
        }, deps);

        const text = (result.content[0] as { text: string }).text;

        // Header retained
        expect(text).toMatch(/No semantic results found/i);

        // Three remaining fallback paths
        expect(text).toMatch(/fast_grep/);
        expect(text).toMatch(/Broaden the query|broader query/i);
        expect(text).toMatch(/grep/);

        // Anti-regression: hybrid_search must NOT reappear (v12.0.0 amputation).
        expect(text).not.toMatch(/hybrid_search/);
    });

    it("does NOT regress 'Index pending' branch when the index goes stale while the answer is prepared", async () => {
        const deps = depsWithEmptySearch(tmpDir, /* hasIndexed */ false);
        vi.spyOn(deps.engine, "ensureIndexedBackground").mockReturnValue(true);
        // Fresh for the two looks of boundedNavigation, and no longer when the search itself starts.
        vi.spyOn(deps.engine, "hasFreshIndex").mockReturnValueOnce(true).mockReturnValueOnce(true);

        const result = await handleNavigate("search", {
            action: "search",
            query: "anything",
        }, deps);

        const text = (result.content[0] as { text: string }).text;
        expect(text).toMatch(/Index pending/i);
        expect(text).toMatch(/fast_grep/);
        // v12.0.0 anti-regression: hybrid_search must NOT appear here either.
        expect(text).not.toMatch(/hybrid_search/);
    });
});
