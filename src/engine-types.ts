/**
 * engine-types.ts - Shared type definitions for NREKI Engine (v8.5+)
 *
 * Extracted from engine.ts to break circular import topology between
 * the orchestrator and its sub-pipelines (IndexPipeline, SearchEngine).
 */

export interface SearchResult {
    /** Database identity used to share rerank results across searches. */
    chunkId?: number;
    path: string;
    shorthand: string;
    rawCode: string;
    nodeType: string;
    startLine: number;
    endLine: number;
    score: number;
    /** Bare symbol name of the chunk ("" for top-level gaps). */
    symbolName?: string;
    /** Class.method (Go: Receiver.method); the engram key. */
    qualifiedName?: string;
    topology?: {
        tier: "core" | "logic" | "leaf" | "orphan";
        inDegree: number;
        isEpicenter: boolean;
        isBlastRadius: boolean;
        dependents: string[];
    };
}

export interface IndexStats {
    filesIndexed: number;
    totalChunks: number;
    totalRawChars: number;
    totalShorthandChars: number;
    compressionRatio: number;
    watchedPaths: string[];
}

export interface EngineConfig {
    dbPath?: string;
    watchPaths?: string[];
    extensions?: string[];
    ignorePaths?: string[];
    wasmDir?: string;
    /**
     * Phase 4 Markov Blanket Foveal cross-file Type Ledger injection.
     * When false, tfcCompress callers should pass maxCrossFile: 0 to
     * skip the cross-file parafovea section (equivalent to passing
     * walk_depth=0 on every call).
     *
     * Default: true (preserves v11+ public behaviour).
     * Phase 5 C.3.E ablation toggles this per-cell (Furia round 19 P1).
     *
     * Note: this flag is read by external consumers (e.g. Phase 5
     * runners). The MCP handler in src/handlers/code/ intentionally
     * does NOT consult this flag -- it preserves legacy walk_depth /
     * max_cross_file MCP param semantics for weekly npm consumers.
     */
    enableMarkovBlanket?: boolean;
}

export interface SessionReport {
    /** Session duration in minutes. */
    durationMinutes: number;
    /** Total tokens saved across all compressions. */
    totalTokensSaved: number;
    /** Total original tokens processed. */
    totalOriginalTokens: number;
    /** Overall compression ratio. */
    overallRatio: number;
    /** USD saved at Sonnet pricing ($3/M input). */
    savedUsdSonnet: number;
    /** USD saved at Opus pricing ($15/M input). */
    savedUsdOpus: number;
    /** Per-file-type breakdown. */
    byFileType: Array<{
        ext: string;
        count: number;
        tokensSaved: number;
        originalTokens: number;
        ratio: number;
    }>;
    /** Per-file-size breakdown (Phase 5.5.1 empirical verify). */
    bySize: Array<{
        bucket: string;
        count: number;
        tokensSaved: number;
        originalTokens: number;
        ratio: number;
    }>;
    /** Number of auto-context injections in this session */
    autoContextInjections: number;
    /** Heartbeats that actually delivered plan content. */
    planReinjections: number;
}

export interface SearchProvenance {
    mode: "bm25" | "dense" | "dense+rerank" | "bm25-fallback";
    model?: string;
    rerankModel?: string;
    fallbackReason?: string;
    rerankFailure?: string;
    unrerankedReason?: string;
    lowConfidence?: boolean;
    bestRerankScore?: number;
    fromCache?: boolean;
}

export interface SemanticStatus {
    state: "active" | "missing-key" | "off";
    model?: string;
    rerankModel?: string;
    dim?: number;
    syncing?: boolean;
    totalChunks: number;
    eligibleChunks: number;
    embeddedChunks: number;
    uniqueVectors: number;
    pendingChunks: number;
    skippedShort: number;
    skippedExcluded: number;
    denseQueries: number;
    rerankedQueries: number;
    fallbackQueries: number;
    cacheHits: number;
    lastQuery?: SearchProvenance;
    lastIndexFailure?: string;
}
