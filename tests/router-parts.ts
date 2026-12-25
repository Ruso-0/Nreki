/** router-parts.ts — the real parts of a router over a folder, for tests that decide some of their answers. */
import path from "node:path";
import { vi } from "vitest";
import { AstSandbox } from "../src/ast-sandbox.js";
import { CircuitBreaker } from "../src/circuit-breaker.js";
import { NrekiEngine } from "../src/engine.js";
import { TokenMonitor } from "../src/monitor.js";
import type { RouterDependencies } from "../src/router.js";

/** The engine does not start when the router asks it to, so it opens no index and leaves nothing on the disk. */
export function routerParts(root: string): RouterDependencies {
    const engine = new NrekiEngine({ dbPath: path.join(root, ".nreki.db"), watchPaths: [root] });
    vi.spyOn(engine, "initialize").mockResolvedValue(undefined);
    return { engine, monitor: new TokenMonitor(), sandbox: new AstSandbox(), circuitBreaker: new CircuitBreaker() };
}

/** The same, with an engine that answers every question at once, as if it had indexed ten files. */
export function answeringRouterParts(root: string, answers: { search: Awaited<ReturnType<NrekiEngine["search"]>>; mapText: string }): RouterDependencies {
    const parts = routerParts(root), { engine } = parts;
    vi.spyOn(engine, "search").mockResolvedValue(answers.search);
    vi.spyOn(engine, "getStats").mockReturnValue({
        filesIndexed: 10, totalChunks: 100, totalRawChars: 1000, totalShorthandChars: 400, compressionRatio: 0.6, watchedPaths: ["/test"],
    });
    vi.spyOn(engine, "hasIndexedFiles").mockReturnValue(true);
    vi.spyOn(engine, "hasFreshIndex").mockReturnValue(true);
    vi.spyOn(engine, "ensureIndexedBackground").mockReturnValue(false);
    vi.spyOn(engine, "getSkippedNestedGitRepos").mockReturnValue([]);
    vi.spyOn(engine, "indexDirectory").mockResolvedValue({ indexed: 5, skipped: 0, errors: 0 });
    vi.spyOn(engine, "getRepoMap").mockResolvedValue({
        map: { version: "1", generatedAt: "2026-01-01T00:00:00.000Z", totalFiles: 0, totalLines: 0, entries: [] },
        text: answers.mapText, fromCache: false,
    });
    const compressed = { compressed: "fn foo() => ...", originalSize: 1000, compressedSize: 200, ratio: 0.8, tokensSaved: 200 };
    vi.spyOn(engine, "compressFile").mockResolvedValue({ ...compressed, tier: 1, chunksFound: 3 });
    vi.spyOn(engine, "compressFileAdvanced").mockResolvedValue({
        ...compressed, level: "medium", breakdown: { preprocessingReduction: 100, tokenFilterReduction: 300, structuralReduction: 400 },
    });
    vi.spyOn(engine, "logUsage").mockReturnValue(undefined);
    vi.spyOn(engine, "getSessionReport").mockReturnValue({
        totalTokensSaved: 5000, totalOriginalTokens: 15000, overallRatio: 0.66, durationMinutes: 10,
        savedUsdSonnet: 0.015, savedUsdOpus: 0.075, byFileType: [], bySize: [], autoContextInjections: 0, planReinjections: 0,
    });
    vi.spyOn(engine, "getMetadata").mockReturnValue(null);
    vi.spyOn(engine, "getUsageStats").mockReturnValue({ total_input: 1000, total_output: 500, total_saved: 3000, tool_calls: 15 });
    vi.spyOn(engine, "getTopHeavyFiles").mockReturnValue([]);
    vi.spyOn(engine, "markFileRead").mockReturnValue(undefined);
    return parts;
}
