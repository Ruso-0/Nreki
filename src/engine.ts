/**
 * engine.ts - Core Orchestrator Facade for NREKI (v8.5+)
 *
 * Thin facade over:
 *  - NrekiDB (persistence)
 *  - ASTParser (Tree-sitter)
 *  - IndexPipeline (write side — see engine/indexer.ts)
 *  - SearchEngine (read side — see engine/searcher.ts)
 *  - SessionTracker (token savings telemetry)
 *
 * All processing is local. Zero cloud dependencies.
 */

import fs from "fs";
import path from "path";
import chokidar, { type FSWatcherEventMap } from "chokidar";
import type { EventEmitter } from "node:events";
import { WindowsWatcher } from "./engine/windows-watcher.js";
import { DEFAULT_EXTENSIONS, DEFAULT_IGNORE, isInsidePath, listImmediateNestedGitRepos, ProjectFilter } from "./utils/project-filter.js";
import { GitIndex } from "./utils/git-tracked.js";

import { NrekiDB, type ChunkRecord, type FastGrepHit } from "./database.js";
import type { EngramRevision, MemoryChange, MemoryKey, MemoryWrite, TidyResult } from "./memory-store.js";
import type { StoredEngram } from "./utils/engram-identity.js";
import { estimateTokens, WholeFileTokens } from "./utils/token-estimator.js";
import { ASTParser, type ParseResult } from "./parser.js";
import { Compressor, type CompressionResult } from "./compressor.js";
import { AdvancedCompressor, type CompressionLevel, type AdvancedCompressionResult } from "./compressor.js";
import { shouldProcess, isSecondaryPath } from "./utils/file-filter.js";
import { readSource } from "./utils/read-source.js";
import { readAdmittedSource, ReadChecks } from "./utils/safe-read.js";
import { escapeRegExp } from "./utils/imports.js";
import { safePath } from "./utils/path-jail.js";
import { caseInsensitiveFs, onDiskCase, onDiskCaseUnder } from "./utils/path-case.js";
import {
    BRIDGE_GUARD_MAX_FILES, generateDependencyGraph, refreshDependencyGraph, getOrGenerateRepoMap, withSpectralTopology,
    type RepoMap, type DependencyGraph,
} from "./repo-map.js";
import { logFailure, logger } from "./utils/logger.js";
import { FastGrepRAMCache } from "./search/fastgrep-cache.js";
import { ExactChunks } from "./search/exact-chunks.js";
import { ProjectTextFiles } from "./search/text-files.js";
import { regexCandidate } from "./search/regex-prefilter.js";
import { RegexTexts } from "./search/regex-texts.js";
import { registerTestResource } from "./utils/test-resource-registry.js";
import { RegexExecutionTimeout, RegexMatchLimitExceeded, runRegexOverBatches, type RegexMatch } from "./utils/regex-worker.js";
import { nativeRegexScan } from "./native/accelerator.js";

// ─── Sub-pipelines (v8.5 decomposition) ──────────────────────────────
import { IndexPipeline, newIndexProgress, statKeyOf, type IndexFileOptions, type IndexFileResult } from "./engine/indexer.js";
import { partialNavigation, type PartialQuery } from "./engine/partial-navigation.js";
import {
    auxiliaryStage, beforeDeadline, DEPENDENCY_GRAPH, navigationScope, navigationStage, VOYAGE_RERANK, type NavigationMetrics,
} from "./utils/navigation-timing.js";
import { MIN_RERANK_RELEVANCE, SearchEngine, type SearchOptions } from "./engine/searcher.js";
import { VectorIndex } from "./search/vector-index.js";
import { resolveVoyageConfig } from "./search/voyage.js";

// ─── Shared types (re-exported for backward compatibility) ──────────
export type { SearchResult, SearchProvenance, SemanticStatus, IndexStats, EngineConfig, SessionReport } from "./engine-types.js";
import type { EngineConfig, IndexStats, SearchProvenance, SearchResult, SemanticStatus, SessionReport } from "./engine-types.js";
import { asError, isPermissionError, messageOf } from "./utils/errors.js";
import { present } from "./utils/present.js";

// ─── Session Tracker ─────────────────────────────────────────────────

class SessionTracker {
    private totalTokensSaved = 0;
    private totalOriginalTokens = 0;
    private compressionsByType = new Map<string, { count: number; saved: number; original: number }>();
    private compressionsBySize = new Map<string, { count: number; saved: number; original: number }>();
    private startTime = Date.now();
    private autoContextInjections = 0;
    public planReinjections = 0;

    public recordCompression(ext: string, originalTokens: number, savedTokens: number, lineCount: number = 0): void {
        this.totalTokensSaved += savedTokens;
        this.totalOriginalTokens += originalTokens;
        const entry = this.compressionsByType.get(ext) ?? { count: 0, saved: 0, original: 0 };
        entry.count++;
        entry.saved += savedTokens;
        entry.original += originalTokens;
        this.compressionsByType.set(ext, entry);

        const sizeBucket = lineCount < 100 ? "<100L" :
            lineCount < 300 ? "100-299L" :
            lineCount < 1000 ? "300-999L" : "≥1000L";
        const sizeEntry = this.compressionsBySize.get(sizeBucket) ?? { count: 0, saved: 0, original: 0 };
        sizeEntry.count++;
        sizeEntry.saved += savedTokens;
        sizeEntry.original += originalTokens;
        this.compressionsBySize.set(sizeBucket, sizeEntry);
    }

    public incrementAutoContext(): void {
        this.autoContextInjections++;
    }

    public getReport(): SessionReport {
        const durationMs = Date.now() - this.startTime;
        const durationMinutes = durationMs / 60_000;
        const totalSaved = this.totalTokensSaved;
        const totalOriginal = this.totalOriginalTokens;

        const byFileType: SessionReport["byFileType"] = [];
        for (const [ext, data] of this.compressionsByType) {
            byFileType.push({
                ext,
                count: data.count,
                tokensSaved: data.saved,
                originalTokens: data.original,
                ratio: data.original > 0 ? 1 - (data.original - data.saved) / data.original : 0,
            });
        }
        byFileType.sort((a, b) => b.tokensSaved - a.tokensSaved);

        const bySize: SessionReport["bySize"] = [];
        for (const [bucket, data] of this.compressionsBySize) {
            bySize.push({
                bucket,
                count: data.count,
                tokensSaved: data.saved,
                originalTokens: data.original,
                ratio: data.original > 0 ? 1 - (data.original - data.saved) / data.original : 0,
            });
        }
        bySize.sort((a, b) => {
            const order = ["<100L", "100-299L", "300-999L", "≥1000L"];
            return order.indexOf(a.bucket) - order.indexOf(b.bucket);
        });

        return {
            durationMinutes: Math.round(durationMinutes * 10) / 10,
            totalTokensSaved: totalSaved,
            totalOriginalTokens: totalOriginal,
            overallRatio: totalOriginal > 0 ? totalSaved / totalOriginal : 0,
            // Input list prices per 1M tokens (Sonnet 5.5 / Opus 5.5, Nov 2026); the
            // old $15 was Opus 4.1-era and overstated Opus savings ~4×.
            savedUsdSonnet: (totalSaved / 1_000_000) * 2,
            savedUsdOpus: (totalSaved / 1_000_000) * 4,
            byFileType,
            bySize,
            autoContextInjections: this.autoContextInjections,
            planReinjections: this.planReinjections,
        };
    }
}

// ─── NREKI Engine ────────────────────────────────────────────────────

type UsageRow = [tool: string, input: number, output: number, saved: number];
type ContextUsage = { row: UsageRow; files: readonly string[]; form: "lf" | "original" };

const NOT_STARTED = "The engine is used before initialize()";

/** For callers that need a complete line inventory past their preview limit.
 * A file straddling the boundary contributes all its lines. Consumers take
 * the union with the preview. Pipe alternatives also need that union.
 */
export interface GrepTally {
    lines: Map<string, Set<number>>;
    all?: boolean;
    interrupted?: string;
}

function recordLines(tally: GrepTally, file: string, text: string) {
    let lines = tally.lines.get(file);
    let line = 1, nl = text.indexOf("\n");
    return (at: number) => {
        while (nl !== -1 && nl < at) {
            line++;
            nl = text.indexOf("\n", nl + 1);
        }
        if (!lines) {
            lines = new Set<number>();
            tally.lines.set(file, lines);
        }
        lines.add(line);
    };
}

function literalOffsets(text: string, query: string, folded: RegExp | null, visit: (at: number, length: number) => void): void {
    if (folded) {
        folded.lastIndex = 0;
        for (let m = folded.exec(text); m; m = folded.exec(text)) visit(m.index, m[0].length);
    } else {
        for (let at = text.indexOf(query); at !== -1; at = text.indexOf(query, at + query.length)) visit(at, query.length);
    }
}

export class NrekiEngine {
    public readonly fgCache = new FastGrepRAMCache();
    private readonly regexTexts = new RegexTexts();
    readonly fileTokens = new WholeFileTokens(this.regexTexts.budget);
    private readonly exactChunks = new ExactChunks(this.fgCache, this.regexTexts.budget);
    /** The project's text files NREKI does not index, which fast_grep searches too (search/text-files.ts). */
    private readonly textFiles: ProjectTextFiles;
    private lastNavigation?: NavigationMetrics;

    private db: NrekiDB;
    private parser: ASTParser;
    private compressor: Compressor;
    private advancedCompressor: AdvancedCompressor;

    // Sub-pipelines: initialize() makes them.
    private indexer?: IndexPipeline;
    private searcher?: SearchEngine;

    private watcher: (EventEmitter<FSWatcherEventMap> & { close(): Promise<void> }) | null = null;
    private watcherReady: Promise<void> | null = null;
    private gitIndexTimer?: NodeJS.Timeout;
    private config: Required<EngineConfig>;
    private indexingQueue = new Set<string>();
    private usageBuffer: UsageRow[] = [];
    private readonly pendingContext: ContextUsage[] = [];
    private contextImmediate?: NodeJS.Immediate;
    private pendingContextBytes = 0;
    private static readonly CONTEXT_QUEUE_BYTES = 8 * 1024 * 1024;
    private readonly sessionStartedAt = new Date().toISOString();
    private usageFlushTimer: NodeJS.Timeout | null = null;
    private static readonly USAGE_BATCH_SIZE = 50;
    private static readonly USAGE_FLUSH_INTERVAL_MS = 2000;
    /** How often a fresh index probes the paths it could not read, to admit them again. */
    static UNREADABLE_RECHECK_MS = 5_000;
    private unreadableCheckedAt = 0;
    private isIndexing = false;
    private initialized = false;
    private initializationPromise: Promise<void> | null = null;
    private closed = false;
    private indexSession = 0;
    private saveTimeout: NodeJS.Timeout | null = null;
    /** Opt-in Voyage dense index; null unless NREKI_SEMANTIC=voyage and a key are set. */
    private vectors: VectorIndex | null = null;

    /** Files that have been read (raw or compressed) in this session. */
    private safelyReadFiles = new Set<string>();

    /** Session-level savings tracker. */
    private sessionTracker = new SessionTracker();

    /** Lazy-loaded topology cache (invalidated on file changes). */
    private cachedGraph: DependencyGraph | null = null;
    private graphBuild: Promise<DependencyGraph> | null = null;
    private graphVersion = 0;
    /** Each graph's spectral topology, solved once, when the edit Bridge Guard asks for it. */
    private readonly topologies = new WeakMap<DependencyGraph, Promise<DependencyGraph>>();
    private lastGraphMs = 0;

    get graphMs(): number { return this.lastGraphMs; }

    // Batch notifications already track which edits were external. Ticketed
    // writes retain the graph until the edit handler sees an import change.
    private readonly watcherReindex: IndexFileOptions = { verifyContent: true };
    private pendingGraph: { prior: DependencyGraph; files: Set<string> } | null = null;

    private resetGraph(files?: readonly string[]): void {
        const prior = this.cachedGraph ?? this.pendingGraph?.prior;
        if (prior && files?.length && files.length <= 64) {
            const dirty = new Set(this.pendingGraph?.files);
            for (const file of files) dirty.add(file);
            this.pendingGraph = dirty.size <= 64 ? { prior, files: dirty } : null;
        } else {
            this.pendingGraph = null;
        }
        this.graphVersion++;
        this.cachedGraph = null;
        this.graphBuild = null;
    }

    /** Cryptographic tickets for in-flight internal edits (ordered expected disk hashes). */
    private expectedInternalHashes = new Map<string, string[]>();
    /** Short duplicate-event window for OS watchers that emit 2 change events per atomic rename. */
    private lastInternalAck = new Map<string, { hash: string; at: number }>();
    private externalFileChange: ((file: string) => Promise<void>) | null = null;
    private externalBatchChange: ((files: string[]) => Promise<void>) | null = null;

    /**
     * One file changed outside the MCP tools. Only tests listen here: the server
     * keeps the kernel in sync through onExternalBatchChange.
     */
    public onExternalFileChange(listener: (file: string) => Promise<void>): void {
        this.externalFileChange = listener;
    }

    /** Coalesced notification for all external files processed in a watcher queue drain. */
    public onExternalBatchChange(listener: (files: string[]) => Promise<void>): void {
        this.externalBatchChange = listener;
    }

    constructor(config: EngineConfig = {}) {
        this.config = {
            dbPath: config.dbPath ?? ".nreki.db",
            // An absolute root is keyed as spelled on disk: started once as d:\p
            // (VS Code) and once as D:\p (a terminal), the same .nreki.db held
            // every file twice (utils/path-case.ts).
            watchPaths: (config.watchPaths ?? ["./src"]).map(w => (path.isAbsolute(w) ? onDiskCase(w) : w)),
            extensions: config.extensions ?? DEFAULT_EXTENSIONS,
            ignorePaths: config.ignorePaths ?? DEFAULT_IGNORE,
            wasmDir: config.wasmDir ?? "",
            // Phase 4 MBF is enabled by default for backwards
            // compatibility with v11+ npm consumers. Phase 5 ablation
            // sets this to false on a per-runner basis (Furia round
            // 19 P1) without affecting MCP-handler call paths.
            enableMarkovBlanket: config.enableMarkovBlanket ?? true,
        };

        // Defensive: empty watchPaths is a programmer error
        if (this.config.watchPaths.length === 0) {
            throw new Error("[NREKI] watchPaths cannot be empty");
        }

        this.db = new NrekiDB(this.config.dbPath, this.config.watchPaths[0], this.config.watchPaths, this.config.ignorePaths);
        this.parser = new ASTParser(this.config.wasmDir || undefined);
        this.compressor = new Compressor(this.parser);
        this.advancedCompressor = new AdvancedCompressor(this.parser);
        this.textFiles = new ProjectTextFiles(this.config.watchPaths, this.config.ignorePaths, this.config.extensions);
        registerTestResource(this);
    }

    // ─── Initialization ────────────────────────────────────────────

    /**
     * Initialization: SQLite + Tree-sitter. Completes in ~100ms.
     * v11.0.0: ONNX embeddings amputated; only one init path remains.
     */
    async initialize(): Promise<void> {
        if (this.initialized) return;
        if (this.initializationPromise) return this.initializationPromise;
        this.closed = false;
        const indexSession = this.indexSession;
        this.initializationPromise = this.initializeCore(indexSession).finally(() => {
            this.initializationPromise = null;
        });
        return this.initializationPromise;
    }

    private async initializeCore(indexSession: number): Promise<void> {
        await this.db.initialize();
        if (this.closed || indexSession !== this.indexSession) {
            this.db.close();
            throw new Error("[NREKI] Index session closed.");
        }
        // Older releases carried a context-pressure penalty into unrelated sessions.
        if (Number(this.db.getMetadata("nreki_karma_penalty"))) this.db.setMetadata("nreki_karma_penalty", "0");
        this.db.setFastGrepCacheInvalidationHook((filePath?: string) => {
            if (filePath !== undefined) {
                this.fgCache.tombstoneByPath(filePath);
            } else {
                this.fgCache.clear();
            }
        }, (file, imported, current) => {
            // A peer revision verified against the disk keeps this index fresh.
            if (!current) this.indexReconciled = false;
            this.resetGraph(current ? [file] : undefined);
            if (!imported) return;
            if (!this.isUnreadable(file)) this.fgCache.appendChunks(this.db.exportChunksByPath(file));
        });
        await this.parser.initialize();
        if (this.closed || indexSession !== this.indexSession) {
            this.parser.shutdown();
            this.db.close();
            throw new Error("[NREKI] Index session closed.");
        }

        // Inject dependencies into sub-pipelines
        this.indexer = new IndexPipeline(
            this.db, this.parser, this.config,
            async () => {
                if (this.closed || indexSession !== this.indexSession) {
                    throw new Error("[NREKI] Index session closed.");
                }
                await this.initialize();
            },
            files => this.fgCache.appendChunks(files.flatMap(file => this.db.exportChunksByPath(file))),
            () => this.scheduleSave(),
        );
        // Opt-in whole-repository dense index (NREKI_SEMANTIC=voyage + key).
        const voyage = resolveVoyageConfig();
        this.vectors = voyage
            ? new VectorIndex(this.db, voyage, this.getProjectRoot(), {
                onStored: () => this.scheduleSave(),
                onComplete: () => this.flushSaveSync(),
            })
            : null;
        this.searcher = new SearchEngine(
            this.db,
            () => this.getDependencyGraph(),
            () => this.getProjectRoot(),
            () => this.initialize(),
            () => this.vectors,
            file => this.isUnreadable(file),
        );
        // Dense indexing starts only after indexDirectory has reconciled source files.

        // The fast_grep RAM cache (struct of arrays), loaded from the DB: fastGrep
        // and its regex path scan it instead of querying SQLite.
        // Loading tens of thousands of unverified rows here blocks the first call
        // and makes each migration deletion walk that stale cache. The complete
        // cache is published once all files reconcile; partial queries read verified files.
        if (this.db.getFileCount() <= 256) this.fgCache.populateFromDatabase(this.db, this.readableFilter());

        // Tier-write-behind: periodic flush of usage telemetry.
        this.usageFlushTimer = setInterval(
            () => this.flushUsageSync(),
            NrekiEngine.USAGE_FLUSH_INTERVAL_MS,
        );
        if (typeof this.usageFlushTimer.unref === "function") {
            this.usageFlushTimer.unref();
        }

        this.initialized = true;
    }

    // ─── Indexing (delegated to IndexPipeline) ─────────────────────

    async indexFile(filePath: string, options: IndexFileOptions = {}): Promise<ParseResult | null> {
        await this.initialize();
        // One row per file. On Windows a case-only rename (limpieza.ts →
        // Limpieza.ts) reaches the watcher under both spellings, and each
        // became a row: the old one froze with stale text for the session.
        const file = path.isAbsolute(filePath) ? onDiskCaseUnder(this.getProjectRoot(), filePath) : filePath;
        this.regexTexts.invalidate(file);
        const filters = this.config.watchPaths.map(root => new ProjectFilter(root, this.config.ignorePaths));
        if (!filters.some(filter => filter.allowsPath(file, false))) {
            if (filters.some(filter => filter.isUnreadable(file))) return this.lostAccess(file);
            this.db.clearChunks(file);
            this.fgCache.tombstoneByPath(file);
            this.resetGraph();
            return null;
        }
        if (caseInsensitiveFs()) {
            for (const twin of this.db.pathsSpelledOtherwise(file)) {
                this.db.clearChunks(twin);
                this.fgCache.tombstoneByPath(twin);
            }
        }
        const indexer = present(this.indexer, NOT_STARTED);
        let result: IndexFileResult;
        try {
            result = await indexer.indexFile(file, options);
        } catch (error) {
            if (isPermissionError(error)) return this.lostAccess(file);
            this.resetGraph();
            throw error;
        }
        if (indexer.unreadable.delete(path.resolve(file))) this.resetGraph();
        if (result && "unchanged" in result) {
            // A restored permission or a large index reopened before reconciliation
            // can leave a verified SQLite row without its corresponding RAM slots.
            if (!this.fgCache.confirmUnchanged(file, result.text)) {
                this.fgCache.appendChunks(this.db.exportChunksByPath(file));
            }
            return null;
        }
        // Incremental fgCache update: tombstone old slots of
        // this path, append fresh chunks. Avoids O(N) full
        // repopulate per file.
        this.fgCache.tombstoneByPath(file);
        const rows = this.db.exportChunksByPath(file);
        this.fgCache.appendChunks(rows);
        if (options !== this.watcherReindex) this.resetGraph([file]);
        return result;
    }

    async indexDirectory(dirPath: string): Promise<{ indexed: number; skipped: number; errors: number }> {
        await this.initialize();
        const session = this.indexSession;
        // Rebuild only from this reconciliation's verified batches. The final snapshot also
        // covers sibling watch roots and canonical DB order for callers of exportAllChunksForCache.
        this.fgCache.clear();
        this.regexTexts.clear();
        const result = await present(this.indexer, NOT_STARTED).indexDirectory(dirPath);
        if (this.closed || session !== this.indexSession) throw new Error("[NREKI] Index session closed.");
        this.fgCache.populateFromDatabase(this.db, this.readableFilter());
        this.resetGraph();
        if (result.errors > 0) this.indexReconciled = false;
        else if (this.config.watchPaths.every(root => path.resolve(root) === path.resolve(dirPath))) {
            this.indexReconciled = true;
        }
        if (this.indexReconciled) void this.vectors?.sync();
        return result;
    }

    /**
     * v11.2.1: kick off a full project index in the background and return
     * immediately. MCP tool handlers call this on first request so they
     * can respond inside Claude Code's tool-call timeout window instead
     * of blocking on a multi-minute walk that surfaces as "connection
     * closed: EOF" on large repos. Concurrent calls coalesce on the
     * single in-flight reconciliation, including persisted databases. Once
     * complete, the watcher maintains the current session's index.
     */
    private backgroundIndexPromise: Promise<void> | null = null;
    private indexReconciled = false;
    private reconciliationPromise: Promise<void> | null = null;

    /** A persisted database is not proof that its source files are current. */
    hasFreshIndex(): boolean {
        if (this.indexReconciled && this.accessReturned()) this.indexReconciled = false;
        return this.indexReconciled;
    }

    /** A path the index could not read is readable again, or gone: the next lookup reconciles it. */
    private accessReturned(): boolean {
        const unreadable = this.indexer?.unreadable;
        if (!unreadable?.size || Date.now() - this.unreadableCheckedAt < NrekiEngine.UNREADABLE_RECHECK_MS) return false;
        this.unreadableCheckedAt = Date.now();
        for (const entry of [...unreadable].slice(0, 64)) {
            try {
                if (fs.statSync(entry).isDirectory()) {
                    // Recorded when it cannot be listed, and also when it lists but its .gitignore
                    // cannot be read or (POSIX, no search permission) its .git cannot be probed:
                    // the filter does all three before it admits what is inside.
                    fs.readdirSync(entry);
                    fs.lstatSync(path.join(entry, ".git"), { throwIfNoEntry: false });
                    const rules = path.join(entry, ".gitignore");
                    if (fs.lstatSync(rules, { throwIfNoEntry: false })?.isFile()) fs.closeSync(fs.openSync(rules, "r"));
                } else fs.closeSync(fs.openSync(entry, "r"));
                return true;
            } catch (error) {
                if (!isPermissionError(error)) return true;
            }
        }
        return false;
    }

    /** The file exists but cannot be read: its rows stay in SQLite and stop being served. */
    private lostAccess(file: string): null {
        this.resetGraph();
        this.indexer?.unreadable.add(path.resolve(file));
        this.fgCache.tombstoneByPath(file);
        return null;
    }

    /** `file` lies inside a path the index could not read; such rows are never served. */
    isUnreadable(file: string): boolean {
        const unreadable = this.indexer?.unreadable;
        if (!unreadable?.size) return false;
        const target = path.resolve(file);
        for (const entry of unreadable) if (isInsidePath(entry, target)) return true;
        return false;
    }

    /** Keeps unreadable paths out of the fast_grep cache; undefined while every path is readable. */
    private readableFilter(): ((file: string) => boolean) | undefined {
        return this.indexer?.unreadable.size ? file => !this.isUnreadable(file) : undefined;
    }

    getIndexProgress() {
        return { ...(this.indexer?.progress ?? newIndexProgress()) };
    }

    /** The files the current reconciliation has verified so far, each searchable by fastGrep
     *  from the moment it was verified (pass them as `onlyFiles`). */
    verifiedFiles(): ReadonlySet<string> {
        return new Set(this.indexer?.verified);
    }

    navigationVoyageState(): string {
        if (!this.initialized) return "initializing";
        if (this.vectors) return "enabled (vector coverage unverified)";
        return process.env.NREKI_SEMANTIC?.trim().toLowerCase() === "voyage" ? "missing key" : "off";
    }

    getLastNavigationMetrics(): NavigationMetrics | undefined {
        return this.lastNavigation ? { ...this.lastNavigation } : undefined;
    }

    recordNavigationMetrics(metrics: NavigationMetrics): void {
        this.lastNavigation = { ...metrics };
        logger.info(JSON.stringify({ event: "navigation", ...metrics }));
    }

    scanPartialNavigation(query: PartialQuery, deadline: number): Promise<string[]> {
        const verified = this.indexer?.verified;
        const priority = new Set<string>();
        if (this.initialized && !query.regex) {
            for (const term of query.terms.slice(0, 16)) {
                if (Date.now() >= deadline) break;
                for (const candidate of this.db.partialSymbolPaths(term)) {
                    // An old path is only a disk-scan hint, never evidence:
                    // the filter, safePath and actual current bytes are checked.
                    priority.add(candidate);
                }
            }
        }
        if (verified && this.fgCache.size && !query.regex && !query.definitionOffsets) {
            const cache = this.fgCache;
            const terms = query.ignoreCase ? query.terms.map(t => t.toLowerCase()) : query.terms;
            const until = Math.min(deadline, Date.now() + 25);
            for (let i = 0; i < cache.size && priority.size < 64; i++) {
                if (i % 32 === 0 && Date.now() >= until) break;
                const file = cache.paths[i];
                if (!verified.has(file) || priority.has(file)) continue;
                const code = query.ignoreCase ? cache.rawCodes[i].toLowerCase() : cache.rawCodes[i];
                if (terms.some(term => code.includes(term))) priority.add(file);
            }
        }
        return partialNavigation(this.getProjectRoot(), this.config.ignorePaths, this.config.extensions,
            priority, verified ?? [], query, deadline);
    }

    /** Share one disk reconciliation between every first indexed lookup. */
    async ensureIndexed(): Promise<void> {
        await this.initialize();
        if (this.indexReconciled) return;
        const session = this.indexSession;
        if (!this.reconciliationPromise) {
            this.reconciliationPromise = (async () => {
                for (const root of this.config.watchPaths) {
                    const result = await this.indexDirectory(path.resolve(root));
                    if (result.errors > 0) throw new Error("[NREKI] Index reconciliation failed; retry the lookup.");
                }
                if (this.closed || session !== this.indexSession) throw new Error("[NREKI] Index session closed.");
                if (!this.indexReconciled) {
                    this.indexReconciled = true;
                    void this.vectors?.sync();
                }
            })().finally(() => {
                if (session === this.indexSession) this.reconciliationPromise = null;
            });
        }
        await this.reconciliationPromise;
    }

    /**
     * The reconciliation a lookup waits for. A navigation answer starts on a reconciled index;
     * one that went stale meanwhile (a peer's save, a .gitignore change) is waited for no longer
     * than the answer's budget, after which NavigationTimeout sends it to disk evidence.
     */
    private async ensureIndexedForLookup(): Promise<void> {
        const scope = navigationScope.getStore();
        if (!scope || this.indexReconciled) return this.ensureIndexed();
        await beforeDeadline(this.ensureIndexed(), scope.deadline);
    }

    ensureIndexedBackground(prewarm = false): boolean {
        if (this.backgroundIndexPromise || this.indexReconciled) return false;
        const session = this.indexSession;
        this.backgroundIndexPromise = logFailure((async () => {
            // Warm the saved rows before applying offline edits as deltas.
            // A foreground lookup can still start ensureIndexed immediately,
            // independently of this speculative restore and its yields.
            if (prewarm) {
                await this.initialize();
                if (this.closed || session !== this.indexSession) return;
                await this.db.prepareKeywordIndex("restore");
                if (this.closed || session !== this.indexSession) return;
            }
            await this.ensureIndexed();
            logger.info("Background index reconciled with disk.");
            if (prewarm && !this.closed && session === this.indexSession) {
                await this.db.prepareKeywordIndex("afterScan");
                // On smaller projects also prepare the bounded exact filter and the
                // tokenizer used by context. Neither needs a speculative question.
                if (!this.closed && session === this.indexSession && this.indexReconciled &&
                    this.db.chunkCount() <= 65_536) {
                    await this.exactChunks.prewarm(this.db);
                    if (!this.closed && session === this.indexSession) estimateTokens("");
                }
                logger.info("Background keyword preparation finished.");
            }
        })(), logger.error, "Background indexing failed")
            .finally(() => {
                if (session === this.indexSession) this.backgroundIndexPromise = null;
            });
        return true;
    }

    /**
     * Embed every chunk still missing from the opt-in Voyage index and resolve
     * when done (no-op when the semantic index is off). Indexing already
     * triggers this in the background; callers await it to know it finished.
     */
    async syncSemanticIndex(): Promise<{ embedded: number; total: number } | null> {
        await this.initialize();
        if (!this.vectors) return null;
        await this.ensureIndexed();
        await this.vectors.sync();
        this.flushSaveSync();
        return this.vectors.coverage();
    }

    // ─── Search (delegated to SearchEngine) ─────────────────────────

    async search(
        query: string,
        limit: number = 10,
        options?: SearchOptions,
    ) {
        await this.ensureIndexedForLookup();
        return navigationStage("searchMs", async () => {
            await this.db.prepareKeywordIndex();
            return present(this.searcher, NOT_STARTED).search(query, limit, options);
        });
    }

    /** Combined single-call reranking over a multi-issue candidate pool. */
    async rerankCandidates(
        query: string,
        chunks: Array<{ id: number; path: string; raw_code: string; symbol_name: string }>,
        retrievals: SearchProvenance[],
    ): Promise<{ scores: Map<number, number> | null; modes: SearchProvenance[] } | null> {
        const reranker = this.vectors?.reranker;
        if (!reranker || !retrievals.length) return null;
        const diagnostic: { reason?: string } = {};
        const ranked = await auxiliaryStage(VOYAGE_RERANK,
            () => reranker.rankScored(query, chunks, this.db.chunkGeneration, diagnostic), null, "rerankMs");
        // rankScored always gives the reason of a null; none means the stage ran out of time.
        if (!ranked) diagnostic.reason ??= "no answer in time";
        const scores = ranked && new Map(ranked.map(item => [item.id, item.score]));
        const modes = retrievals.map((retrieval): SearchProvenance => {
            const { unrerankedReason: _deferred, ...base } = retrieval;
            if (!ranked) return { ...base, rerankFailure: diagnostic.reason };
            return { ...base, mode: base.mode === "dense" ? "dense+rerank" : base.mode,
                rerankModel: this.vectors?.rerankModel, lowConfidence: ranked.every(r => r.score < MIN_RERANK_RELEVANCE) };
        });
        this.searcher?.recordExternalRerank(modes[modes.length - 1], Boolean(scores));
        return { scores, modes };
    }

    getLastSearchProvenance(results?: SearchResult[]): SearchProvenance | undefined {
        return this.searcher?.getLastProvenance(results);
    }

    getSemanticStatus(): SemanticStatus {
        const telemetry = this.searcher?.getTelemetry() ?? { denseQueries: 0, rerankedQueries: 0, fallbackQueries: 0 };
        if (this.vectors) {
            const info = this.vectors.inspect();
            return {
                state: "active",
                model: info.model,
                ...(info.rerankModel ? { rerankModel: info.rerankModel } : {}),
                dim: info.dim,
                syncing: info.syncing,
                totalChunks: info.totalChunks,
                eligibleChunks: info.eligibleChunks,
                embeddedChunks: info.embeddedChunks,
                uniqueVectors: info.uniqueVectors,
                pendingChunks: info.pendingChunks,
                skippedShort: info.skippedShort,
                skippedExcluded: info.skippedExcluded,
                denseQueries: telemetry.denseQueries,
                rerankedQueries: telemetry.rerankedQueries,
                fallbackQueries: telemetry.fallbackQueries,
                cacheHits: info.cacheHits,
                ...(telemetry.lastQuery ? { lastQuery: telemetry.lastQuery } : {}),
                ...(info.lastIndexFailure ? { lastIndexFailure: info.lastIndexFailure } : {}),
            };
        }
        const wantedVoyage = (process.env.NREKI_SEMANTIC ?? "").trim().toLowerCase() === "voyage";
        return {
            state: wantedVoyage ? "missing-key" : "off",
            totalChunks: this.getStats().totalChunks,
            eligibleChunks: 0,
            embeddedChunks: 0,
            uniqueVectors: 0,
            pendingChunks: 0,
            skippedShort: 0,
            skippedExcluded: 0,
            denseQueries: telemetry.denseQueries,
            rerankedQueries: telemetry.rerankedQueries,
            fallbackQueries: telemetry.fallbackQueries,
            cacheHits: 0,
            ...(telemetry.lastQuery ? { lastQuery: telemetry.lastQuery } : {}),
        };
    }

    // ─── Compression ───────────────────────────────────────────────

    /** Compress a file for token-efficient reading. */
    async compressFile(
        filePath: string,
        tier: 1 | 2 | 3 = 1,
        focusQuery?: string,
    ): Promise<CompressionResult> {
        await this.initialize();

        // PATH JAIL: Validate path before any I/O.
        const projectRoot = this.config.watchPaths[0] || process.cwd();
        filePath = safePath(projectRoot, filePath);

        // FIX 7: Check file size/extension
        const stat = fs.statSync(filePath);
        const filterResult = shouldProcess(filePath, stat.size);
        if (!filterResult.process) {
            throw new Error(`File skipped: ${filterResult.reason}`);
        }

        const content = readSource(filePath);
        const result = await this.compressor.compress(filePath, content, { tier, focusQuery });
        this.recordFileCompression(filePath, content, result.tokensSaved);
        return result;
    }

    /** Compress a file using the advanced LLMLingua-2-inspired pipeline. */
    async compressFileAdvanced(
        filePath: string,
        level: CompressionLevel = "medium",
        preloadedContent?: string,
    ): Promise<AdvancedCompressionResult> {
        await this.initialize();

        // PATH JAIL: Validate path before any I/O.
        const projectRoot = this.config.watchPaths[0] || process.cwd();
        filePath = safePath(projectRoot, filePath);

        // Validate size ALWAYS - even with preloaded content (prevents bypass)
        let sizeInBytes: number;
        if (preloadedContent !== undefined) {
            sizeInBytes = Buffer.byteLength(preloadedContent, "utf8");
        } else {
            try {
                sizeInBytes = fs.statSync(filePath).size;
            } catch {
                throw new Error(`Cannot access file: ${filePath}`);
            }
        }
        const filterResult = shouldProcess(filePath, sizeInBytes);
        if (!filterResult.process) {
            throw new Error(`File skipped: ${filterResult.reason}`);
        }

        const content = preloadedContent ?? readSource(filePath);
        const result = await this.advancedCompressor.compress(filePath, content, level);

        this.recordFileCompression(filePath, content, result.tokensSaved);

        return result;
    }

    /**
     * Mark a file as safely read (raw or compressed) in this session.
     * Used by Danger Zones to filter out files that are no longer a risk.
     */
    markFileRead(filePath: string): void {
        this.safelyReadFiles.add(path.resolve(filePath));
    }

    /** Resolve import signatures via BM25 for Auto-Context injection */
    resolveImportSignatures(deps: Array<{ symbol: string; pathHint: string }>): Array<{ raw: string; path: string }> {
        return this.db.resolveImportSignatures(deps);
    }

    // ─── Memory (.nreki/memory.sqlite, memory-store.ts) ──────────────

    upsertEngram(filePath: string, symbolName: string, astHash: string, insight: string): MemoryWrite {
        return this.writeMemory({ engram: { file: filePath, symbol: symbolName, astHash, insight } });
    }

    getEngramsForFile(filePath: string): Map<string, StoredEngram> {
        if (!this.db.ready) return new Map();
        return this.db.getEngramsForFile(filePath);
    }

    /** Deletes the examined revisions of engrams whose code changed and re-keys bare-name ones, in one transaction. */
    tidyEngrams(
        filePath: string,
        forget: ReadonlyArray<EngramRevision>,
        rekey: ReadonlyArray<{ from: string; to: string; astHash: string; insight: string }>,
    ): TidyResult {
        if (!this.db.ready) return { state: "failed", reason: "the database is not open" };
        return this.db.memory.tidy(filePath, forget, rekey);
    }

    /** A memorize note or the plan pointer, as saved by any NREKI process on this project. */
    getMemoryNote(key: MemoryKey): string | null {
        if (!this.db.ready) return null;
        return this.db.getMemoryNote(key);
    }

    /** A memory tool's change, in one transaction: "saved" means it is on disk. */
    writeMemory(change: MemoryChange): MemoryWrite {
        if (!this.db.ready) return { state: "failed", reason: "the database is not open" };
        return this.db.writeMemory(change);
    }

    // ─── Type Ledger facade (Phase 3 type_graph) ─────────────────

    getChunksByConsumedType(typeName: string): number[] {
        return this.db.getChunksByConsumedType(typeName);
    }

    getChunksByProducedType(typeName: string): number[] {
        return this.db.getChunksByProducedType(typeName);
    }

    getSymbolIOByChunkId(chunkId: number): { consumes: string[]; produces: string[] } {
        return this.db.getSymbolIOByChunkId(chunkId);
    }

    /** The best matches of a query by its words, best first. */
    searchKeywords(query: string, limit: number) {
        return this.db.searchKeywordOnly(query, limit);
    }

    getChunksByIds(ids: number[]) {
        return this.db.getChunksByIds(ids);
    }

    getAllTypeNames(): string[] {
        return this.db.getAllTypeNames();
    }

    /** Phase 4: O(1) lookup chunk_id by exact (path, symbol_name). */
    getChunkIdByPathAndSymbol(path: string, symbolName: string): number | null {
        return this.db.getChunkIdByPathAndSymbol(path, symbolName);
    }

    recordFileCompression(filePath: string, content: string, tokensSaved: number): void {
        const ext = path.extname(filePath).toLowerCase() || ".unknown";
        this.sessionTracker.recordCompression(ext, estimateTokens(content), tokensSaved, content.split("\n").length);
    }

    recordPlanReinjection(): void {
        this.sessionTracker.planReinjections++;
    }

    /** Increment the auto-context injection counter */
    incrementAutoContext(): void {
        this.sessionTracker.incrementAutoContext();
    }

    /**
     * Get the heaviest files that haven't been safely read yet.
     * Filters out files already compressed/read in this session.
     */
    getTopHeavyFiles(limit: number = 5): Array<{ path: string; estimated_tokens: number }> {
        const allHeavy = this.db.getTopHeavyFiles(limit + this.safelyReadFiles.size);
        return allHeavy
            .filter(f => !this.safelyReadFiles.has(path.resolve(f.path)))
            .slice(0, limit);
    }

    /** Get a comprehensive session savings report. */
    getSessionReport(): SessionReport {
        return this.sessionTracker.getReport();
    }

    // ─── Accessors ─────────────────────────────────────────────────

    /** Get the AST parser instance (for use by AST navigator). */
    getParser(): ASTParser {
        return this.parser;
    }

    /** Get the project root directory. */
    getProjectRoot(): string {
        return this.config.watchPaths[0] || process.cwd();
    }

    /** An explicitly named source must still honor project excludes and nested ignore files. */
    allowsNamedSource(file: string): boolean {
        return this.config.extensions.includes(path.extname(file).toLowerCase()) &&
            new ProjectFilter(this.getProjectRoot(), this.config.ignorePaths).allowsPath(file, false);
    }

    /**
     * Returns true if Markov Blanket Foveal cross-file injection
     * (Phase 4 Type Ledger parafovea) is enabled for this engine
     * instance. Default: true.
     *
     * External consumers (e.g. Phase 5 ablation runners) read this
     * to decide whether to pass `maxCrossFile: 0` when invoking
     * `tfcCompress` directly. The MCP handler does NOT consult this
     * value -- it preserves legacy walk_depth / max_cross_file
     * MCP param semantics for weekly npm consumers.
     */
    isMarkovBlanketEnabled(): boolean {
        return this.config.enableMarkovBlanket ?? true;
    }

    // ─── DB Delegation Wrappers (Facade) ───────────────────────────

    /** Persistent key-value store for session state (uses existing metadata table in SQLite) */
    getMetadata(key: string): string | null {
        if (!this.db.ready) return null;
        return this.db.getMetadata(key);
    }

    setMetadata(key: string, value: string): void {
        if (!this.db.ready) return;
        this.db.setMetadata(key, value);
        this.db.saveSoon(); // never waits on another process's write lock
    }

    // ─── Repo Map ──────────────────────────────────────────────────

    async getRepoMap(forceRefresh: boolean = false): Promise<{ map: RepoMap; text: string; fromCache: boolean }> {
        await this.initialize();
        const version = this.graphVersion;
        const result = await getOrGenerateRepoMap(this.getProjectRoot(), this.parser, forceRefresh, this.config, this.db.unchangedHashes());
        if (result.map.graph && version === this.graphVersion) {
            this.cachedGraph = result.map.graph;
            this.pendingGraph = null;
        }
        return result;
    }

    /** Single-flight import graph. Explicit map output separately extracts signatures. */
    async getDependencyGraph(): Promise<DependencyGraph> {
        if (this.cachedGraph) return this.cachedGraph;
        if (this.graphBuild) return this.graphBuild;
        const version = this.graphVersion;
        const started = performance.now();
        const pending = this.pendingGraph;
        const build = pending
            ? refreshDependencyGraph(this.getProjectRoot(), this.config, pending.prior, pending.files)
            : generateDependencyGraph(this.getProjectRoot(), this.config);
        this.graphBuild = build.then(graph => {
            if (!this.closed && this.graphVersion !== version) return this.getDependencyGraph();
            if (this.graphVersion === version) {
                this.cachedGraph = graph;
                this.pendingGraph = null;
                this.lastGraphMs = Math.round(performance.now() - started);
                logger.info(JSON.stringify({ stage: "dependencyGraph", graphMs: this.lastGraphMs, files: graph.tiers.size }));
            }
            return graph;
        }).finally(() => {
            if (this.graphVersion === version) this.graphBuild = null;
        });
        return this.graphBuild;
    }

    /**
     * The dependency graph with its spectral topology (clusters, v2 scores, Fiedler value),
     * for the edit Bridge Guard. Navigation reads edges and tiers only; the CPU-bound solve
     * runs here, once per graph, for graphs of up to BRIDGE_GUARD_MAX_FILES files.
     */
    async getDependencyTopology(): Promise<DependencyGraph> {
        const graph = await this.getDependencyGraph();
        if (graph.clusters || graph.tiers.size > BRIDGE_GUARD_MAX_FILES) return graph;
        let topology = this.topologies.get(graph);
        if (!topology) {
            topology = withSpectralTopology(graph);
            this.topologies.set(graph, topology);
        }
        return topology;
    }

    // ─── Cryptographic ticket API (internal-edit detection) ────────

    private normalizeInternalPath(filePath: string): string {
        const posix = path.resolve(this.getProjectRoot(), filePath).replace(/\\/g, "/");
        // The watcher reports the on-disk spelling; a ticket filed as d:\… must still match D:\….
        return caseInsensitiveFs() ? posix.toLowerCase() : posix;
    }

    public expectInternalEdit(filePath: string, content: string): void {
        const posixPath = this.normalizeInternalPath(filePath);
        const hash = this.db.hashContent(content.replace(/^\uFEFF/, ""));
        let list = this.expectedInternalHashes.get(posixPath);
        if (!list) {
            list = [];
            this.expectedInternalHashes.set(posixPath, list);
        }
        if (list[list.length - 1] !== hash) {
            list.push(hash);
            if (list.length > 8) list.shift();
        }
        if (this.expectedInternalHashes.size > 100) {
            const firstKey = this.expectedInternalHashes.keys().next().value;
            if (firstKey !== undefined) {
                this.expectedInternalHashes.delete(firstKey);
            }
        }
    }

    public cancelInternalEdit(filePath: string, content?: string): void {
        const posixPath = this.normalizeInternalPath(filePath);
        if (content === undefined) {
            this.expectedInternalHashes.delete(posixPath);
            return;
        }
        const list = this.expectedInternalHashes.get(posixPath);
        if (!list) return;
        const hash = this.db.hashContent(content.replace(/^\uFEFF/, ""));
        const idx = list.lastIndexOf(hash);
        if (idx >= 0) list.splice(idx, 1);
        if (list.length === 0) {
            this.expectedInternalHashes.delete(posixPath);
        }
    }

    public invalidateCachedGraph(files?: readonly string[]): void {
        this.resetGraph(files);
        logger.info("Topology cache invalidated due to structural changes.");
    }

    /**
     * Exhaustive scan for files containing a symbol.
     * Used by AST navigator for definition/references lookup.
     */
    async searchFilesBySymbol(symbolName: string): Promise<string[]> {
        await this.ensureIndexedForLookup();
        return this.db.searchRawCode(symbolName).filter(file => !this.isUnreadable(file));
    }

    /**
     * Indexed files whose physical text holds `word` with no word character joined to an edge of
     * it that is one (the edges `\b` tests), read under the index's rules. references and
     * prepare_refactor take their candidates from here: a substring search made every file that
     * merely holds the letters of a short name (`x`, `id`) a candidate to read and parse, and its
     * 100,000-hit cap could leave files out.
     */
    async filesWithWord(word: string): Promise<string[]> {
        if (!word) return [];
        await this.ensureIndexedForLookup();
        const pattern = new RegExp((/^\w/.test(word) ? "(?<!\\w)" : "") + escapeRegExp(word) + (/\w$/.test(word) ? "(?!\\w)" : ""));
        const found: string[] = [];
        await this.eachIndexedText([...this.fgCache.slotsByFile().keys()], new ReadChecks(), (file, kept) => {
            if (kept && pattern.test(kept.text)) found.push(file);
            return false;
        });
        return found;
    }

    /**
     * Fast symbol lookup via SQLite. Used by ast-navigator findDefinition fast path.
     * Returns chunks matching symbol_name. If exact=false, COLLATE NOCASE fallback.
     */
    async getChunksBySymbolExact(symbolName: string, exact: boolean = true): Promise<ChunkRecord[]> {
        await this.ensureIndexedForLookup();
        return navigationStage("symbolLookupMs", async () => this.db.getChunksBySymbolExact(symbolName, exact)
            .filter(row => !this.isUnreadable(row.path)));
    }

    /** The two searches behind context with `terms`: by words, passage by passage, and by exact text. */
    async passageIndex(acceptsPath: (file: string) => boolean): Promise<{
        total: number;
        files: () => string[];
        byWords: (query: string, limit: number, bestByFile?: Map<string, number>) => Array<{ row: ChunkRecord; passage: number; score: number }>;
        holding: (text: string, limit: number, matches: (code: string) => boolean) => ReturnType<NrekiDB["chunksForHits"]>;
    }> {
        await this.ensureIndexedForLookup();
        await this.db.prepareKeywordIndex();
        const readable = (file: string) => acceptsPath(file) && !this.isUnreadable(file);
        const accepts = this.db.chunkScope(readable);
        return {
            total: this.db.chunkCount(),
            files: () => this.db.getIndexedPaths().filter(readable),
            byWords: (query, limit, bestByFile) => this.db.searchPassages(query, limit, accepts, bestByFile),
            holding: (text, limit, matches) => this.exactChunks.find(this.db, text, limit, accepts, matches),
        };
    }

    /** How likely a path is to hold the code of a task: src/ up, tests, scripts and docs down. */
    pathPrior(file: string, nodeType: string): number {
        return this.db.pathBoost(file, nodeType);
    }

    /** Each of the project's text files (search/text-files.ts) that `accepts` admits, with its text; `visit` returns true to stop. */
    async eachTextFile(accepts: (file: string) => boolean, visit: (file: string, text: string) => boolean): Promise<void> {
        const files = (await this.textFiles.list()).filter(accepts);
        await this.textFiles.eachText(files, new ReadChecks(), (file, text) => text !== null && visit(file, text));
    }

    /** Reads the text files before the first search for them, once an index being checked is ready. */
    async loadTextFiles(): Promise<void> {
        await this.backgroundIndexPromise;
        if (!this.closed) await this.textFiles.load(new ReadChecks());
    }

    /** A text file as it is on disk now, or null when it can no longer be read under the project's rules. */
    async currentText(file: string): Promise<string | null> {
        const read = await this.textFiles.read(file, new ReadChecks(), true);
        return "text" in read ? read.text : null;
    }

    /**
     * Re-index a finalist file on demand when live disk bytes already read by the caller
     * differ from the SQLite snapshot (for example during Chokidar's debounce window).
     * Returns null when the snapshot is already current, or the refreshed file chunks.
     */
    /**
     * Re-index a file whose bytes no longer match its rows. Returns null when the rows
     * are current; otherwise the file's chunks before and after (none after when the
     * file is gone or unreadable), so a caller can find the same symbols again.
     */
    async refreshFileChunksIfStale(
        filePath: string, diskSource: string | null,
    ): Promise<{ before: ChunkRecord[]; after: ChunkRecord[] } | null> {
        await this.initialize();
        const file = path.isAbsolute(filePath) ? onDiskCaseUnder(this.getProjectRoot(), filePath) : filePath;
        if (diskSource !== null && !this.db.fileNeedsUpdate(file, diskSource)) return null;
        const before = this.db.getChunksByPath(file);
        await this.indexFile(file, { verifyContent: true });
        if (!this.closed) this.scheduleSave();
        return { before, after: diskSource === null ? [] : this.db.getChunksByPath(file) };
    }

    /**
     * Exact substring search via RAM-resident fgCache. `ignoreCase` matches any
     * case ("LIMPIEZA" finds "Limpieza"); it is slower, so callers ask for it.
     */
    async fastGrep(
        queryText: string,
        limit: number = 50,
        opts: {
            ignoreCase?: boolean; scopePath?: string; regex?: boolean; pattern?: RegExp; onlyFiles?: ReadonlySet<string>;
            accepts?: (file: string) => boolean;
            /** Also the project's text files NREKI does not index, after the indexed code (fast_grep). */
            text?: boolean;
            /**
             * Filled by both modes: indexed files searched (`examined`), text files searched (`text`),
             * and files that could not be read again under the index's rules (`skipped`).
             */
            coverage?: { examined: number; skipped: number; text: number };
            tally?: GrepTally;
        } = {},
    ): Promise<FastGrepHit[]> {
        // `onlyFiles` (from verifiedFiles) searches a warming index as it stands, without waiting for it.
        if (!opts.onlyFiles) await this.ensureIndexedForLookup();
        // A warming search covers the verified files alone; the text files come with a warm index.
        const withText = opts.text === true && !opts.onlyFiles;
        if (this.fgCache.size === 0 && !withText) return [];
        const scope = opts.scopePath;
        const textFiles = withText
            ? (await this.textFiles.list()).filter(file => (!scope || isInsidePath(scope, file)) && (!opts.accepts || opts.accepts(file)))
            : [];

        const cache = this.fgCache;
        const inScope = (i: number): boolean => {
            if (opts.onlyFiles && !opts.onlyFiles.has(cache.paths[i])) return false;
            if (opts.accepts && !opts.accepts(cache.paths[i])) return false;
            if (!opts.scopePath) return true;
            const rel = path.relative(opts.scopePath, cache.paths[i]);
            return !(rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel));
        };
        // A regex runs on the files' physical lines (audit 2026-12-03 F10).
        if (opts.regex === true) {
            return this.fastGrepRegexOnFiles(
                opts.pattern?.source ?? queryText,
                (opts.pattern?.flags ?? (opts.ignoreCase ? "i" : "")).replace(/[gy]/g, ""),
                limit,
                inScope,
                opts.coverage,
                textFiles, opts.tally,
            );
        }
        // Literal text too: the indexed chunks only name each line's symbol.
        return this.fastGrepLiteralOnFiles(queryText, opts.ignoreCase === true, limit, inScope, opts.coverage, textFiles, opts.tally);
    }

    /** Production files followed by secondary files, split at the first secondary path. */
    private literalOrder: {
        version: number;
        files: string[];
        root: string;
        split: number;
        secondaryByFile: Map<string, boolean>;
    } | null = null;

    /**
     * Literal search over each indexed file's physical text, kept in RAM once read (under the rules
     * that indexed it, utils/safe-read.ts) until the file's chunks change. Text beside a
     * declaration on its line, or across two, used to be lost: the chunks were the text searched.
     * Production files come first, then tests, scripts and docs (C-03), each in cache order. A
     * file whose text cannot be read now is skipped and counted, as regex mode does: its chunks
     * hold what the path no longer does. The project's text files NREKI does not index come last.
     * `limit` counts hits: a chunk that holds matches whole, and one per file for the lines of the
     * rest (all the lines of a text file).
     */
    private async fastGrepLiteralOnFiles(
        query: string, ignoreCase: boolean, limit: number, inScope: (slot: number) => boolean,
        coverage?: { examined: number; skipped: number; text: number }, textFiles: readonly string[] = [], tally?: GrepTally,
    ): Promise<FastGrepHit[]> {
        const folded = ignoreCase ? new RegExp(escapeRegExp(query), "gi") : null;
        if (coverage) { coverage.examined = 0; coverage.skipped = 0; coverage.text = 0; }
        const results: FastGrepHit[] = [];
        const checks = new ReadChecks();
        const collect = (file: string, kept: { text: string; holders: readonly number[] }, plain: boolean) => {
            const left = limit - results.length;
            const hits = left > 0 ? this.literalHitsOfText(file, kept, query, folded) : [];
            if (tally && (tally.all || left === 0 || hits.length > left)) {
                literalOffsets(kept.text, query, folded, recordLines(tally, file, kept.text));
            }
            for (let i = 0; i < hits.length && i < left; i++) {
                const hit = hits[i];
                results.push(plain ? { ...hit, text_file: true } : hit);
            }
            return !tally && results.length >= limit;
        };
        await this.eachIndexedText(this.literalFiles(inScope), checks, (file, kept) => {
            if (!kept) {
                if (coverage) coverage.skipped++;
                return false;
            }
            if (coverage) coverage.examined++;
            return collect(file, kept, false);
        });
        if (!tally && results.length >= limit) return results;
        await this.textFiles.eachText(textFiles, checks, (file, text) => {
            if (text === null) {
                if (coverage) coverage.skipped++;
                return false;
            }
            if (coverage) coverage.text++;
            return collect(file, { text, holders: [] }, true);
        });
        return results;
    }

    /** The indexed files `inScope` keeps, production first, then tests, scripts and docs (C-03), each in cache order. */
    private literalFiles(inScope: (slot: number) => boolean): string[] {
        const cache = this.fgCache;
        const slots = cache.slotsByFile();
        const root = this.getProjectRoot();
        if (this.literalOrder?.version !== cache.version || this.literalOrder.root !== root) {
            const prior = this.literalOrder;
            // A replacement may move slots without changing either path sequence.
            // Reuse only a complete interleaving of the prior production and
            // secondary lists. Current slots and scope are still checked below.
            let main = 0, extra = prior?.split ?? 0;
            let same = prior?.root === root && prior.files.length === slots.size;
            if (same && prior) {
                for (const file of slots.keys()) {
                    if (main < prior.split && file === prior.files[main]) main++;
                    else if (file === prior.files[extra]) extra++;
                    else { same = false; break; }
                }
            }
            if (same && prior) {
                this.literalOrder = { ...prior, version: cache.version };
            } else {
                // Edits can reorder either group. Only a new path or a new root
                // needs another relative path calculation and classification.
                const secondaryByFile = prior?.root === root ? prior.secondaryByFile : new Map<string, boolean>();
                const primary: string[] = [], secondary: string[] = [];
                for (const file of slots.keys()) {
                    let isSecondary = secondaryByFile.get(file);
                    if (isSecondary === undefined) {
                        isSecondary = isSecondaryPath(path.relative(root, file));
                        secondaryByFile.set(file, isSecondary);
                    }
                    (isSecondary ? secondary : primary).push(file);
                }
                // All live paths are present now. Any excess keys were deleted.
                if (secondaryByFile.size > slots.size) {
                    for (const file of secondaryByFile.keys()) {
                        if (!slots.has(file)) secondaryByFile.delete(file);
                    }
                }
                this.literalOrder = {
                    version: cache.version, files: primary.concat(secondary), root, split: primary.length, secondaryByFile,
                };
            }
        }
        return this.literalOrder.files.filter(file => {
            const live = slots.get(file);
            return live !== undefined && inScope(live[0]);
        });
    }

    /**
     * Each of `files` with its physical text, read 64 at a time under the rules that indexed it
     * (utils/safe-read.ts) and kept until its chunks change; null for a file that cannot be read
     * now. A read that an edit, reindex or reload overtakes is not kept (FastGrepRAMCache.keepText)
     * and is made once more. `visit` returns true to stop.
     */
    private async eachIndexedText(
        files: readonly string[], checks: ReadChecks,
        visit: (file: string, kept: { text: string; holders: readonly number[] } | null) => boolean,
    ): Promise<void> {
        const cache = this.fgCache;
        const roots = this.config.watchPaths.map(r => path.resolve(r));
        const rootOf = (file: string) => roots.find(r => file.startsWith(r + path.sep)) ?? roots.find(r => isInsidePath(r, file));
        for (let k = 0; k < files.length; k += 64) {
            const batch = files.slice(k, k + 64);
            await Promise.all(batch.filter(file => !cache.textOf(file)).map(async file => {
                const root = this.isUnreadable(file) ? undefined : rootOf(file);
                if (root === undefined) return;
                for (let attempt = 0; attempt < 2 && !cache.textOf(file); attempt++) {
                    const ticket = cache.readTicket(file);
                    const read = await readAdmittedSource(root, file, checks);
                    if (!("text" in read)) return;
                    cache.keepText(ticket, read.text);
                }
            }));
            for (const file of batch) if (visit(file, cache.textOf(file) ?? null)) return;
        }
    }

    /**
     * A file's literal hits: each chunk that holds a match whole (the most specific, named first),
     * and one hit spanning the lines of the matches no chunk holds whole. Every hit carries the
     * file's text, so an answer can show a match's whole physical line.
     */
    private literalHitsOfText(
        file: string, kept: { text: string; holders: readonly number[] }, query: string, folded: RegExp | null,
    ): FastGrepHit[] {
        const cache = this.fgCache;
        const { text, holders } = kept;
        const held = new Set<number>();
        let spanStart = -1;
        let spanEnd = -1;
        const place = (at: number, len: number) => {
            const holder = holders.find(i => cache.startIndexes[i] <= at && at + len <= cache.endIndexes[i]);
            if (holder !== undefined) {
                held.add(holder);
                return;
            }
            const lineStart = text.lastIndexOf("\n", at - 1) + 1;
            const nl = text.indexOf("\n", at + len);
            if (spanStart === -1) spanStart = lineStart; // matches come in text order
            spanEnd = Math.max(spanEnd, nl === -1 ? text.length : nl);
        };
        literalOffsets(text, query, folded, place);
        const hits: FastGrepHit[] = [...held].sort((a, b) => cache.startIndexes[a] - cache.startIndexes[b]).map(i => ({
            path: file, raw_code: cache.rawCodes[i], start_line: cache.startLines[i], symbol_name: cache.symbols[i],
            start_index: cache.startIndexes[i], end_index: cache.endIndexes[i], source: text,
        }));
        if (spanStart !== -1) {
            let line = 1;
            for (let p = text.indexOf("\n"); p !== -1 && p < spanStart; p = text.indexOf("\n", p + 1)) line++;
            const raw = text.slice(spanStart, spanEnd).replace(/\r$/, "");
            hits.push({ path: file, raw_code: raw, start_line: line, symbol_name: "", start_index: spanStart, end_index: spanStart + raw.length, source: text });
        }
        return hits;
    }

    /**
     * A file's regex hits: under the most specific indexed chunk that holds each, else under its
     * line. A text file NREKI does not index (`textFile`) has no chunk: every hit is a line of it.
     */
    private regexHitsOfFile(
        file: string, text: string, found: readonly RegexMatch[], slots: readonly number[], textFile = false,
    ): FastGrepHit[] {
        const cache = this.fgCache;
        const hits: FastGrepHit[] = [];
        // Chunks whose recorded offsets still slice the same text out of the file.
        const chunks = slots
            .filter(i => cache.endIndexes[i] > cache.startIndexes[i] &&
                text.slice(cache.startIndexes[i], cache.endIndexes[i]) === cache.rawCodes[i])
            .sort((a, b) => (cache.endIndexes[a] - cache.startIndexes[a]) - (cache.endIndexes[b] - cache.startIndexes[b]) ||
                Number(!cache.symbols[a]) - Number(!cache.symbols[b]));
        const byChunk = new Map<number, RegexMatch[]>();
        const byLine = new Map<number, RegexMatch[]>();
        for (const m of found) {
            const holder = chunks.find(i => cache.startIndexes[i] <= m.at &&
                (m.at < cache.endIndexes[i] || (m.at === cache.endIndexes[i] && m.value === "")));
            if (holder !== undefined) {
                const list = byChunk.get(holder) ?? [];
                list.push({ ...m, at: m.at - cache.startIndexes[holder] });
                byChunk.set(holder, list);
            } else {
                const lineStart = text.lastIndexOf("\n", m.at - 1) + 1;
                const list = byLine.get(lineStart) ?? [];
                list.push({ ...m, at: m.at - lineStart });
                byLine.set(lineStart, list);
            }
        }
        for (const [slot, matches] of byChunk) {
            hits.push({
                path: file, raw_code: cache.rawCodes[slot], start_line: cache.startLines[slot], symbol_name: cache.symbols[slot],
                start_index: cache.startIndexes[slot], end_index: cache.endIndexes[slot], regex_matches: matches, source: text,
            });
        }
        for (const [lineStart, matches] of byLine) {
            const nl = text.indexOf("\n", lineStart);
            const lineEnd = nl === -1 ? text.length : nl;
            let line = 1;
            for (let p = text.indexOf("\n"); p !== -1 && p < lineStart; p = text.indexOf("\n", p + 1)) line++;
            const raw = text.slice(lineStart, lineEnd).replace(/\r$/, "");
            hits.push({
                path: file, raw_code: raw, start_line: line, symbol_name: "",
                start_index: lineStart, end_index: lineStart + raw.length, regex_matches: matches, source: text,
                ...(textFile ? { text_file: true } : {}),
            });
        }
        return hits;
    }

    /**
     * fast_grep with a regex, on the files' physical lines (audit 2026-12-03 F10).
     * On AST chunks, `^name` matched a method in the middle of a line and the
     * blank lines between symbols (never indexed) were invisible to `^$`. Each
     * hit is then filed under the most specific chunk that holds it, when that
     * chunk still matches the file on disk; otherwise under a top-level line.
     * The project's text files NREKI does not index come after the indexed code.
     */
    private async fastGrepRegexOnFiles(
        source: string, flags: string, limit: number, inScope: (slot: number) => boolean,
        coverage?: { examined: number; skipped: number; text: number }, textFiles: readonly string[] = [], tally?: GrepTally,
    ): Promise<FastGrepHit[]> {
        const cache = this.fgCache;
        const files = this.literalFiles(inScope).map(file => ({ file, textFile: false }))
            .concat(textFiles.map(file => ({ file, textFile: true })));
        const candidate = regexCandidate(source, flags);
        // Record the identity checked on the same handle as the read. An intervening
        // rename must not stamp old bytes with metadata from the replacement file.
        const opened = new Map<string, fs.BigIntStats>();
        const roots = this.config.watchPaths.map(r => path.resolve(r));
        const checks = new ReadChecks();
        checks.observed = (file, stat) => { opened.set(file, stat); };
        if (coverage) { coverage.examined = 0; coverage.skipped = 0; coverage.text = 0; }
        const results: FastGrepHit[] = [];
        let live: Array<{ file: string; textFile: boolean; text: string }> = [];
        let next = 0;
        // The native accelerator scans the texts it reads exactly as the worker
        // does; the worker gets the rest of each batch (src/native/accelerator.ts).
        const native = nativeRegexScan(source, flags);
        let nativeFound: Array<RegexMatch[] | null> = [];
        let forWorker: number[] = [];
        const collect = (found: ReadonlyArray<readonly RegexMatch[]>): boolean => {
            for (let k = 0; k < live.length && (tally || results.length < limit); k++) {
                if (found[k].length === 0) continue;
                const { file, textFile, text } = live[k];
                const left = limit - results.length;
                const hits = left > 0 ? this.regexHitsOfFile(file, text, found[k], textFile ? [] : cache.slotsByFile().get(file) ?? [], textFile) : [];
                if (tally && (left === 0 || hits.length > left)) {
                    const record = recordLines(tally, file, text);
                    for (const m of found[k]) record(m.at);
                }
                results.push(...(tally ? hits.slice(0, left) : hits));
            }
            return !tally && results.length >= limit;
        };
        const rootOf = (file: string) => roots.find(r => file.startsWith(r + path.sep)) ?? roots.find(r => isInsidePath(r, file));
        type Read = string | false | null | undefined;
        // The I/O window can span several sparse batches. Never speculate beyond
        // 64 expected opens. Keep the original 64-file *scan* boundary, including
        // deadlines, early termination, match caps and the reported coverage.
        let window: Read[] = [];
        let windowStart = 0;
        let revision = this.regexTexts.revision;
        const loadWindow = async (): Promise<void> => {
            windowStart = next;
            revision = this.regexTexts.revision;
            opened.clear();
            const negatives = this.regexTexts.plan(files, next, candidate);
            const pending = files.slice(next, next + negatives.length);
            const readOne = async ({ file, textFile }: typeof pending[number], k: number): Promise<Read> => {
                const root = !textFile && this.isUnreadable(file) ? undefined : rootOf(file);
                if (root === undefined) return null;
                // false = examined, proven negative; null = unreadable; undefined = excluded text.
                const prior = negatives[k];
                if (prior && await checks.unchanged(root, file, prior)) return false;
                const read = textFile
                    ? await this.textFiles.read(file, checks, true)
                    : await readAdmittedSource(root, file, checks);
                if (!("text" in read)) {
                    this.regexTexts.drop(file);
                    return "excluded" in read ? undefined : null;
                }
                if (revision === this.regexTexts.revision) {
                    this.regexTexts.keep(file, textFile, read.text, opened.get(file));
                }
                return candidate && !candidate(read.text) ? false : read.text;
            };
            // A mass replacement can turn every negative into a real open.
            // Keep at most 64 file operations in flight even then.
            window = new Array<Read>(pending.length);
            let cursor = 0;
            const consume = async (): Promise<void> => {
                while (cursor < pending.length) {
                    const i = cursor++;
                    window[i] = await readOne(pending[i], i);
                }
            };
            await Promise.all(Array.from({ length: Math.min(64, pending.length) }, consume));
        };
        const nextBatch = async (): Promise<string[] | null> => {
            if (next >= files.length) return null;
            if (next >= windowStart + window.length || revision !== this.regexTexts.revision) await loadWindow();
            const batch = files.slice(next, next + 64);
            const texts = window.slice(next - windowStart, next - windowStart + batch.length);
            next += batch.length;
            live = batch.flatMap((entry, k) => {
                const text = texts[k];
                return typeof text === "string" ? [{ ...entry, text }] : [];
            });
            if (coverage) {
                batch.forEach((entry, k) => {
                    if (texts[k] === null) coverage.skipped++;
                    else if (texts[k] !== undefined) coverage[entry.textFile ? "text" : "examined"]++;
                });
            }
            const liveTexts = live.map(f => f.text);
            if (!native) return liveTexts;
            nativeFound = native.scan(liveTexts);
            forWorker = nativeFound.flatMap((found, k) => found === null ? [k] : []);
            if (forWorker.length > 0) return forWorker.map(k => liveTexts[k]);
            // The whole batch was scanned natively: nothing for the worker, an empty
            // batch that still counts against the regex deadline.
            return collect(nativeFound.map(found => found ?? [])) ? null : [];
        };
        try {
            await runRegexOverBatches(source, flags, nextBatch, found => {
                if (!native) return collect(found);
                const merged = [...nativeFound];
                forWorker.forEach((k, j) => { merged[k] = found[j]; });
                return collect(merged.map(m => m ?? []));
            });
        } catch (error) {
            if (!tally || !(error instanceof RegexExecutionTimeout || error instanceof RegexMatchLimitExceeded)) throw error;
            tally.interrupted = error.message;
        }
        return results;
    }

    /** Find all files that import the given file path (relative). */
    async findDependents(filePath: string): Promise<string[]> {
        const graph = await auxiliaryStage(DEPENDENCY_GRAPH, () => this.getDependencyGraph(), null);
        // Within a navigation answer the importers wait no longer than its budget; an empty
        // list would claim there are none, so a graph still building is an error, as before.
        if (!graph) throw new Error("[NREKI] The dependency graph is still building.");
        const normalized = filePath.replace(/\\/g, "/");
        const deps = graph.importedBy.get(normalized);
        if (!normalized.endsWith(".pyi")) return deps ? [...deps] : [];
        // A stub's importers are the importers of the module it describes.
        const paired = graph.importedBy.get(normalized.slice(0, -1));
        return [...new Set([...(deps ?? []), ...(paired ?? [])])];
    }

    // ─── File Watching ────────────────────────────────────────────

    startWatcher(): Promise<void> {
        if (this.watcher) return this.watcherReady ?? Promise.resolve();

        const filters = this.config.watchPaths.map(root => new ProjectFilter(root, this.config.ignorePaths));
        let initialScan = true;
        const admitted = (file: string, directory?: boolean) => filters.some(filter => filter.allowsPath(file, directory, initialScan));
        const shouldWatchFile = (file: string) => this.config.extensions.includes(path.extname(file).toLowerCase()) &&
            admitted(file, false);
        // The text files fast_grep reads are watched too, `.d.ts` files and the project's
        // dot-folders among them, which the index does not walk (search/text-files.ts).
        const watched = (file: string, directory?: boolean) =>
            admitted(file, directory) || this.textFiles.admits(file, directory, initialScan);
        // Rules are input to the walker. Observe rule changes even when no source file changed.
        const ignoredMatcher = (file: string, stat?: fs.Stats): boolean => {
            if (path.basename(file) === ".gitignore") return !watched(path.dirname(file), true);
            return !watched(file, stat?.isDirectory());
        };
        const refreshPolicy = () => {
            if (this.closed) return;
            this.indexReconciled = false;
            this.resetGraph();
            this.stopWatcher();
            void logFailure(this.startWatcher(), logger.warn, "Watcher refresh failed");
            // A concurrent reconciliation may have discovered files under the old policy.
            // Run a new pass after it, including newly admitted subtrees.
            const pending = this.backgroundIndexPromise ?? this.reconciliationPromise ?? Promise.resolve();
            void pending.catch(() => {}).then(() => {
                if (!this.closed) {
                    this.indexReconciled = false;
                    this.ensureIndexedBackground();
                }
            });
        };

        const directoryWatch = process.platform === "win32" && !/^(true|1)$/i.test(process.env.CHOKIDAR_USEPOLLING ?? "");
        const differsFromIndex = (file: string, stat?: fs.Stats): boolean => {
            if (!this.initialized || !shouldWatchFile(file)) return false;
            if (!stat || !shouldProcess(file, stat.size).process) return this.fgCache.slotsByFile().has(file);
            // Same fast path and same-tick protection as the indexer. A recently
            // written file has no trusted stat key and needs a content check.
            if (this.db.fileUnchangedByStat(file, stat.mtimeMs, stat.size, statKeyOf(stat))) return false;
            try {
                safePath(this.getProjectRoot(), file);
                return this.db.fileNeedsUpdate(file, readSource(file));
            } catch { return true; }
        };
        const confirmIn = (dir: string) => {
            const checks = filters.map(filter => filter.regularFilesIn(dir));
            return (file: string, stat: fs.Stats): boolean => {
                // A duplicate after the first stamp still needs a read. Only fast-path
                // published files, leaving internal write tickets and recovery alone.
                if (!this.initialized || !this.indexer?.verified.has(file) || this.isUnreadable(file) ||
                    !shouldProcess(file, stat.size).process || !checks.some(check => check(file))) return false;
                const key = this.normalizeInternalPath(file);
                if (this.expectedInternalHashes.has(key) || this.lastInternalAck.has(key)) return false;
                try {
                    if (safePath(this.getProjectRoot(), file) !== file) return false;
                    const text = readSource(file);
                    return !this.db.fileNeedsUpdate(file, text) && this.fgCache.confirmUnchanged(file, text);
                } catch { return false; }
            };
        };
        this.watcher = directoryWatch ? new WindowsWatcher(this.config.watchPaths, ignoredMatcher, differsFromIndex, confirmIn)
            : chokidar.watch(this.config.watchPaths, {
                ignored: ignoredMatcher,
                persistent: true,
                ignoreInitial: true, // prevent race with handler bootstrap
                // A symlink must not pull files from outside the project into the index.
                followSymlinks: false,
            });

        // .git is outside the source watcher (and can be in a linked checkout).
        // Check the index alone. Ordinary lookups need no extra filesystem work. The commits of every day change
        // no rule: checking a project of 42,000 files again after each `git add` left `context` 38 s without its index.
        const gitChecks = filters.flatMap(filter => GitIndex.around(filter.root)?.membershipCheck(() => {
            const dependsOnGit = this.textFiles.dependsOnGit();
            return name => dependsOnGit(path.join(filter.root, name));
        }) ?? []);
        const watcher = this.watcher;
        this.watcherReady = new Promise((resolve, reject) => {
            watcher.once("ready", () => {
                if (this.closed || this.watcher !== watcher) return resolve();
                initialScan = false;
                for (const filter of filters) filter.finishInitialScan();
                // From here the watcher's events keep the text files current: they are kept.
                this.textFiles.setLive(true);
                if (gitChecks.length) {
                    this.gitIndexTimer = setInterval(() => {
                        if (this.watcher === watcher && gitChecks.some(changed => changed())) refreshPolicy();
                    }, 1000).unref();
                }
                resolve();
            });
            watcher.once("error", err => reject(asError(err)));
        });

        this.watcher
            .on("all", (event, file) => {
                const name = path.basename(file);
                if (name === "go.mod" || name === "Cargo.toml") this.invalidateCachedGraph();
                if (name === ".gitignore") refreshPolicy();
                this.textFiles.onEvent(event, file);
                if (event === "unlinkDir") this.regexTexts.clear();
                else this.regexTexts.invalidate(path.resolve(file));
            })
            .on("add", (fp: string) => { if (shouldWatchFile(fp)) this.queueIndexing(fp); })
            .on("change", (fp: string) => { if (shouldWatchFile(fp)) this.queueIndexing(fp); })
            .on("unlink", (fp: string) => {
                if (!shouldWatchFile(fp)) return;
                this.db.clearChunks(fp);
                this.queueIndexing(fp);
            });

        return this.watcherReady;
    }

    /** Queue a file for indexing (debounced). */
    private queueIndexing(filePath: string): void {
        this.indexingQueue.add(filePath);
        this.processQueue();
    }

    /** Process the indexing queue. */
    private async processQueue(): Promise<void> {
        if (this.isIndexing) return;
        this.isIndexing = true;
        let madeChanges = false;
        let externalTopologyChange = false;

        const externalBatch: string[] = [];
        try {
            while (this.indexingQueue.size > 0) {
                const [filePath] = this.indexingQueue;
                this.indexingQueue.delete(filePath);

                const posixPath = this.normalizeInternalPath(filePath);
                const expectedList = this.expectedInternalHashes.get(posixPath);
                let external = false;

                let diskContent: string | null = null;
                try {
                    diskContent = readSource(filePath);
                } catch { /* file deleted or read error */ }

                if (diskContent !== null) {
                    const currentHash = this.db.hashContent(diskContent);
                    const matchedIdx = expectedList ? expectedList.lastIndexOf(currentHash) : -1;
                    const ack = this.lastInternalAck.get(posixPath);
                    if (matchedIdx >= 0 && expectedList) {
                        // Purge this write and any earlier superseded internal writes for this file.
                        expectedList.splice(0, matchedIdx + 1);
                        if (expectedList.length === 0) this.expectedInternalHashes.delete(posixPath);
                        this.lastInternalAck.set(posixPath, { hash: currentHash, at: Date.now() });
                        if (this.lastInternalAck.size > 100) {
                            const oldestAck = this.lastInternalAck.keys().next().value;
                            if (oldestAck !== undefined) this.lastInternalAck.delete(oldestAck);
                        }
                    } else if (ack && ack.hash === currentHash && Date.now() - ack.at < 1000) {
                        // Duplicate OS watcher notification for the same internal atomic rename.
                    } else {
                        externalTopologyChange = true;
                        external = true;
                        this.expectedInternalHashes.delete(posixPath);
                        this.lastInternalAck.delete(posixPath);
                    }
                } else {
                    externalTopologyChange = true;
                    external = true;
                    this.expectedInternalHashes.delete(posixPath);
                    this.lastInternalAck.delete(posixPath);
                }

                if (external) {
                    externalBatch.push(filePath);
                    try { await this.externalFileChange?.(filePath); }
                    catch (err) { logger.warn(`Semantic cache refresh failed for ${filePath}: ${messageOf(err)}`); }
                }
                try {
                    // A change event: compare content even if the stat looks unchanged.
                    const res = await this.indexFile(filePath, this.watcherReindex);
                    if (res || diskContent === null) madeChanges = true;
                } catch (err) {
                    logger.error(
                        `Queue error for ${filePath}: ${messageOf(err)}`
                    );
                }
            }
            if (externalBatch.length > 0 && this.externalBatchChange) {
                try { await this.externalBatchChange(externalBatch); }
                catch (err) { logger.warn(`Semantic batch cache refresh failed: ${messageOf(err)}`); }
            }
        } finally {
            if (madeChanges && !this.closed) {
                this.scheduleSave();
                if (this.indexReconciled) void this.vectors?.sync();
                if (externalTopologyChange) {
                    this.resetGraph(externalBatch);
                    logger.info("Topology cache invalidated by Watcher (external modification).");
                }
            }
            this.isIndexing = false;
        }
    }

    /** Stop the file watcher. */
    stopWatcher(): void {
        clearInterval(this.gitIndexTimer);
        this.gitIndexTimer = undefined;
        if (this.watcher) {
            this.watcher.close();
            this.watcher = null;
            this.watcherReady = null;
        }
        // No events from here: the text files are walked and read again for each search.
        this.textFiles.setLive(false);
        this.regexTexts.clear();
    }

    // ─── DB Delegation Wrappers (Stats & Tracking) ─────────────────

    /** Project-relative POSIX paths of nested Git repositories pruned under the project root. */
    getSkippedNestedGitRepos(): string[] {
        const root = this.getProjectRoot();
        const found = new Set<string>(this.hasFreshIndex() ? [] : listImmediateNestedGitRepos(root, this.config.ignorePaths));
        for (const abs of this.indexer?.nestedGitRepos ?? []) {
            if (!isInsidePath(root, abs)) continue;
            const rel = path.relative(root, abs).replace(/\\/g, "/");
            if (rel) found.add(rel);
        }
        return [...found].sort();
    }

    /** Get indexing statistics. */
    getStats(): IndexStats {
        const dbStats = this.db.getStats();
        return {
            filesIndexed: dbStats.total_files,
            totalChunks: dbStats.total_chunks,
            totalRawChars: dbStats.total_raw_tokens,
            totalShorthandChars: dbStats.total_shorthand_tokens,
            compressionRatio: dbStats.compression_ratio,
            watchedPaths: this.config.watchPaths,
        };
    }

    hasIndexedFiles(): boolean {
        return this.db.hasIndexedFiles();
    }

    /** Files whose indexed code fast_grep reads; with `scopePath`, only those under it. */
    countIndexedFiles(scopePath?: string): number {
        const cache = this.fgCache;
        const seen = new Set<string>();
        let count = 0;
        for (let i = 0; i < cache.size; i++) {
            const file = cache.paths[i];
            if (cache.rawCodes[i].length === 0 || seen.has(file)) continue; // dead slot, or counted
            seen.add(file);
            if (!scopePath || isInsidePath(scopePath, file)) count++;
        }
        return count;
    }

    /** Log token usage for a tool invocation. */
    logUsage(
        toolName: string,
        inputTokens: number,
        outputTokens: number,
        savedTokens: number,
    ): void {
        this.usageBuffer.push([toolName, inputTokens, outputTokens, savedTokens]);
        if (this.usageBuffer.length >= NrekiEngine.USAGE_BATCH_SIZE) {
            this.flushUsageSync();
        }
    }

    /** Output is needed for heartbeat immediately. Only the savings depend on
     * the whole files. Keep the admitted strings, never a closure over a query
     * or a path that might deliver different bytes on the next turn. */
    logContextUsage(tokens: number, files: readonly string[], form: ContextUsage["form"]): void {
        if (this.closed) return;
        const bytes = files.reduce((sum, text) => sum + text.length * 2, 0);
        // A burst must not retain an unbounded backlog. A single large reply
        // can wait until the next turn, but cannot accumulate with others.
        if (this.usageBuffer.length >= NrekiEngine.USAGE_BATCH_SIZE) this.flushUsageSync();
        else if (this.pendingContextBytes + bytes > NrekiEngine.CONTEXT_QUEUE_BYTES) this.finishContextUsage();
        const row: UsageRow = ["nreki_context", tokens, tokens, 0];
        this.usageBuffer.push(row);
        this.pendingContext.push({ row, files, form });
        this.pendingContextBytes += bytes;
        this.contextImmediate ??= setImmediate(() => {
            this.contextImmediate = undefined;
            if (this.usageBuffer.length >= NrekiEngine.USAGE_BATCH_SIZE) this.flushUsageSync();
            else this.finishContextUsage();
        }).unref();
    }

    private finishContextUsage(): void {
        if (this.contextImmediate) {
            clearImmediate(this.contextImmediate);
            this.contextImmediate = undefined;
        }
        for (const { row, files, form } of this.pendingContext) {
            const raw = files.reduce((sum, text) => sum + this.fileTokens.count(text, form), 0);
            row[1] = raw || row[2];
            row[3] = Math.max(0, raw - row[2]);
        }
        this.pendingContext.length = 0;
        this.pendingContextBytes = 0;
    }

    async flushUsage(): Promise<void> {
        this.flushUsageSync();
    }

    flushUsageSync(): void {
        if (this.usageBuffer.length === 0) return;
        this.finishContextUsage();
        const batch = this.usageBuffer;
        this.usageBuffer = [];
        try {
            this.db.batchInsertUsage(batch);
        } catch (err) {
            logger.warn(`Usage log flush failed: ${err}`);
        }
    }

    /**
     * Aggregated usage, rows still in the write buffer included (they are this
     * session's: `report` used to miss up to 49 calls or 2 s of them).
     */
    getUsageStats(since: string | undefined, mode: "output"): { total_output: number };
    getUsageStats(since?: string): ReturnType<NrekiDB["getUsageStats"]>;
    getUsageStats(since?: string, mode?: "output"): ReturnType<NrekiDB["getUsageStats"]> {
        if (!mode) this.finishContextUsage();
        const stats = this.db.getUsageStats(since);
        for (const [, input, output, saved] of this.usageBuffer) {
            stats.total_input += input;
            stats.total_output += output;
            stats.total_saved += saved;
            stats.tool_calls++;
        }
        return stats;
    }

    /**
     * When this engine (one workspace session) started, as an ISO time. Kept in
     * memory: the old `nreki_session_start` metadata was written before the DB
     * was open, so it never existed, and every "this session" total (pressure
     * valve, report) summed the whole history of `.nreki.db`; past 150k
     * tokens of history the heartbeat stayed off for good.
     */
    getSessionStart(): string {
        return this.sessionStartedAt;
    }

    // ─── Cleanup ──────────────────────────────────────────────────

    /** Debounced save — coalesces rapid-fire events (e.g., folder deletion). */
    private scheduleSave(): void {
        if (this.saveTimeout) clearTimeout(this.saveTimeout);
        this.saveTimeout = setTimeout(() => {
            this.saveTimeout = null;
            if (!this.closed) {
                void logFailure(this.db.saveAsync(), logger.warn, "Deferred DB save failed");
            }
        }, 1_000);
    }

    /** Immediate save cancelling any pending debounce (e.g., after Voyage sync completes). */
    private flushSaveSync(): void {
        if (this.saveTimeout) {
            clearTimeout(this.saveTimeout);
            this.saveTimeout = null;
        }
        // Synchronous unless another process holds the write lock: then it saves in the background.
        if (!this.closed) this.db.saveSoon();
    }

    /** Shutdown engine: stop watcher and close database. */
    shutdown(): void {
        this.exactChunks.clear();
        if (this.closed) return;
        this.closed = true;
        this.resetGraph();
        this.indexSession++;
        this.backgroundIndexPromise = null;
        this.reconciliationPromise = null;
        if (this.usageFlushTimer) {
            clearInterval(this.usageFlushTimer);
            this.usageFlushTimer = null;
        }
        this.flushUsageSync();
        this.fileTokens.clear();
        this.vectors?.stop();
        if (this.saveTimeout) {
            clearTimeout(this.saveTimeout);
            this.saveTimeout = null;
        }
        this.stopWatcher();
        // Phase 5 Sprint 4.7 (Furia round 26): release Tree-sitter
        // WASM resources BEFORE db.close. The parser's `Query` objects
        // hold internal uint16 refcounts that overflow under cumulative
        // parses across many engine instances; explicit .delete() over
        // the WASM FFI is required because the JS GC cannot reclaim
        // WASM-side allocations.
        try {
            this.parser.shutdown();
        } catch (err) {
            logger.warn(`Parser shutdown failed: ${messageOf(err)}`);
        }
        this.db.close();
        this.closed = true;
        this.initialized = false;
        this.indexReconciled = false;
    }
}
