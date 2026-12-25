/**
 * database.ts - SQLite persistence layer for NREKI.
 *
 * Uses sql.js (SQLite compiled to WASM) for zero-native-dependency
 * operation. Vector search AND keyword search are both implemented
 * in pure JavaScript:
 *
 * - KeywordIndex: inverted index with Porter-inspired BM25 scoring
 *
 * This eliminates the need for FTS5, sqlite-vec, better-sqlite3,
 * node-gyp, and Visual Studio Build Tools - making NREKI
 * portable to any platform without native compilation.
 */

import initSqlJs, { type Database as SqlJsDatabase, type Statement as SqlJsStatement } from "sql.js";
import crypto from "crypto";
import fs from "fs";
import { DatabaseSync } from "node:sqlite";
import { renameOverOrDiscard, writeExclusiveTemp } from "./utils/file-traits.js";
import path from "path";
import { logger } from "./utils/logger.js";
import { escapeRegExp } from "./utils/imports.js";
import { registerTestResource } from "./utils/test-resource-registry.js";
import { quarantineFile, signState, trustKeyProblem, verifyState } from "./utils/trust.js";
import { unsafeWriteTarget } from "./utils/path-jail.js";
import { MEMORY_KEYS, MemoryStore, stateFileFor, type LegacyMemory, type LegacySource, type MemoryChange, type MemoryKey, type MemoryWrite } from "./memory-store.js";
import type { StoredEngram } from "./utils/engram-identity.js";

// ─── Motores de Búsqueda (Segregación de Dominio) ───
import { KeywordIndex, PASSAGE_INDEX_CHARS, splitPassages } from "./search/keyword-index.js";
import type { FastGrepRAMCache } from "./search/fastgrep-cache.js";
import { FlatKeywords } from "./search/keyword-flat.js";
import { MAX_KEYWORD_ROWS, readKeywords, writeKeywords, type KeywordIdentity } from "./search/keyword-snapshot.js";
import { embeddingHash, embeddingInput } from "./search/embedding-input.js";
import { isPermissionError, ProjectFilter } from "./utils/project-filter.js";
import { readSource } from "./utils/read-source.js";
import { statKeyOf } from "./engine/indexer.js";
import { messageOf } from "./utils/errors.js";

/** Chunks read per keyword-index page: one query per page, the page held in memory. */
const KEYWORD_PAGE_ROWS = 256;
/** Indexing work between two yields to the event loop while the keyword index builds. */
const KEYWORD_SLICE_MS = 12;
type KeywordPreparation = "lookup" | "restore" | "afterScan";

/** One process's saved row for a file, as the inventory merge compares it. */
interface FileRevision { hash: string; mtime: number; size: number; statKey: string; indexedAt: string }

interface InventoryMerge {
    dead: Set<string>;
    peerId: string | null;
    /** A non-null schema means the peer already persisted this entire inventory. */
    equivalentSchema: string | null;
}

/** What happened to an image this process could not use: moved, copied, replaced since, or left. */
type QuarantineOutcome =
    | { kind: "moved"; target: string }
    | { kind: "copied"; target: string }
    | { kind: "replaced" }
    | { kind: "gone" }
    | { kind: "failed" };

/** Image metadata: this image's own memory (NREKI 13.5 and earlier) was imported into a memory file. */
const MEMORY_MIGRATED_KEY = "memory_file_migrated";

/** SQLITE_BUSY: another connection holds the lock (errcode carries extended codes in its high bits). */
function sqliteBusy(error: unknown): boolean {
    return error instanceof Error && "errcode" in error && typeof error.errcode === "number" && (error.errcode & 0xff) === 5;
}

/** An ISO time ("…T…Z") in the text form SQLite's datetime('now') writes ("YYYY-MM-DD HH:MM:SS", UTC). */
export function toSqliteUtc(iso: string): string {
    if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(iso)) return iso; // already SQLite's form (Date.parse would read it as local time)
    const t = Date.parse(iso);
    return Number.isNaN(t) ? iso : new Date(t).toISOString().slice(0, 19).replace("T", " ");
}

// ─── Types ───────────────────────────────────────────────────────────

export interface FileRecord {
    path: string;
    hash: string;
}

export interface ChunkRecord {
    id: number;
    path: string;
    shorthand: string;
    raw_code: string;
    node_type: string;
    start_line: number;
    end_line: number;
    start_index: number;
    end_index: number;
    symbol_name: string;
    /** Class.method (Go: Receiver.method); "" for gap chunks. Engram key (utils/engram-identity.ts). */
    qualified_name?: string;
}

/** Shape returned by NrekiEngine.fastGrep(): the 4 columns handleFastGrep consumes. */
export interface FastGrepHit {
    path: string;
    raw_code: string;
    start_line: number;
    symbol_name: string;
    /** UTF-16 source offsets let aggregators deduplicate overlapping AST chunks. */
    start_index?: number;
    end_index?: number;
    regex_matches?: Array<{ at: number; len: number; value?: string }>;
    /** The whole file text the hit was found in (with start_index): a match's physical line. */
    source?: string;
    /** From a project text file NREKI does not index (search/text-files.ts): no symbol names its lines. */
    text_file?: boolean;
}

export type FastGrepCacheRow = [
    id: number,
    path: string,
    symbolName: string,
    startLine: number,
    rawCode: string,
    startIndex?: number,
    endIndex?: number,
];

export interface HybridSearchResult {
    id: number;
    path: string;
    shorthand: string;
    raw_code: string;
    node_type: string;
    start_line: number;
    end_line: number;
    start_index: number;
    end_index: number;
    symbol_name: string;
    qualified_name?: string;
    rrf_score: number;
}

/** A chunk as the dense index sees it (search/vector-index.ts builds the text from this). */
export interface EmbeddingSource {
    id: number;
    path: string;
    raw_code: string;
    node_type: string;
    symbol_name: string;
    context_comment: string;
}

export interface TokenStats {
    total_chunks: number;
    total_files: number;
    total_raw_tokens: number;
    total_shorthand_tokens: number;
    compression_ratio: number;
}


// ─── Database Manager ────────────────────────────────────────────────

export class NrekiDB {
    private db!: SqlJsDatabase;
    private kwIndex = new KeywordIndex();
    /**
     * The BM25 index is built lazily on the first keyword search: tokenizing
     * every chunk body on startup cost ~0.5 s on NREKI's own repo, paid even by
     * sessions that never search. While false, inserts/deletes skip the RAM
     * index; the deferred rebuild reads the final DB state (context_comment is
     * persisted, so the rebuilt index equals the one built during indexing).
     */
    private kwIndexLoaded = false;
    private keywordRequested = false;
    private restoredGeneration: string | null = null;
    private oversizedGeneration: string | null = null;
    private keywordTimer?: NodeJS.Timeout;
    private keywordTurn?: NodeJS.Immediate;
    private keywordWriter?: Generator<void, void, void>;
    private keywordBuild: Promise<void> | null = null;
    /** Absolute project root; path boosts are computed relative to it. */
    private projectRoot: string | null;
    /** Bumped on every chunk insert/delete: cheap staleness check for RAM caches (vector index). */
    private _chunkGeneration = 0;
    private verifiedSlots?: { generation: number; version: number; cache: WeakRef<FastGrepRAMCache> };
    private savedChunkGeneration = 0;
    /** A re-read file's stat row changed (`touchFileStat`) since the last save. */
    private statsTouched = false;
    /** In-memory identifier index: file path → unique identifiers in that file's raw code. */
    private rawIdentsByFile = new Map<string, Set<string>>();
    private rawIdentsLoaded = false;
    private dbPath: string;
    private initPromise: Promise<void> | null = null;
    private _ready = false;
    private closed = false;
    private _hasIndexedFiles = false;
    private usageStmt: SqlJsStatement | null = null;
    private fastGrepCacheInvalidationHook: ((filePath?: string) => void) | null = null;
    /** A merge imported a peer's revision of `file` (`imported`), or kept rows that no longer
     *  match the disk (`current` false: they must be re-indexed before they count as fresh). */
    private onPeerFile: ((file: string, imported: boolean, current: boolean) => void) | undefined;

    /**
     * Phase 5 Sprint 4.8 (Furia round 26+ post-INV-6):
     *
     * Hot-path cached prepared statements. The previous `db.run(...)` /
     * `db.exec(...)` shorthands in insertChunk / upsertFile / clearChunks
     * each trigger one sqlite3_prepare_v2 + sqlite3_finalize cycle.
     * sql.js leaks a uint16 schema-ref counter per cycle in our access
     * pattern, overflowing the SQLite cap of 65535 after ~6 engine
     * lifetimes on vscode-scale workspaces ("too many references to
     * \"idx_chunks_symbol_name\": max 65535" → "memory access out of
     * bounds" WASM trap).
     *
     * Caching these statements once per Database instance and re-binding
     * across thousands of inserts collapses the cycle count from
     * ~50 000/engine for insertChunk alone down to 1, plus a single
     * cycle each for upsertFile / clearChunks DELETEs — well below cap.
     *
     * NOTE -- intentionally NOT cached: SELECT statements that alternate
     * between "row present" and "row absent" between calls (the
     * fileNeedsUpdate path + the clearChunks initial SELECT). Bisect on
     * engine-watcher.test.ts showed a sql.js cursor-staleness pattern
     * when those are cached: the watcher's bootstrap-then-re-index
     * flow reads a stale "no rows" result on the second invocation
     * even after reset()+bind(). The cost (~5K prepare/finalize/file)
     * is dominated by chunk-INSERT cycles anyway.
     *
     * All cached handles are freed in close() so the WASM-side struct
     * is released alongside the Database.
     */
    private insertChunkStmt: SqlJsStatement | null = null;
    private lastInsertRowidStmt: SqlJsStatement | null = null;
    private upsertFileStmt: SqlJsStatement | null = null;
    private clearChunksDeleteSymbolIoStmt: SqlJsStatement | null = null;
    private clearChunksDeleteChunksStmt: SqlJsStatement | null = null;
    private clearChunksDeleteFilesStmt: SqlJsStatement | null = null;

    constructor(dbPath: string = ".nreki.db", projectRoot?: string,
        private readonly inventoryRoots: string[] = projectRoot ? [projectRoot] : [],
        private readonly ignorePaths?: string[]) {
        this.dbPath = dbPath;
        this.projectRoot = projectRoot ? path.resolve(projectRoot) : null;
        registerTestResource(this);
    }

    /** Async initialization - must be called before any DB operation. */
    async initialize(): Promise<void> {
        if (this._ready) return;
        this.initPromise ??= this.initOrClose();
        await this.initPromise;
        this.closed = false;
    }

    private async initOrClose(): Promise<void> {
        try {
            await this._init();
        } catch (error) {
            this.initPromise = null;
            this._ready = false;
            this.closed = true;
            this.releaseCachedStatements();
            this.db?.close();
            this.memoryStore?.close();
            this.memoryStore = null;
            throw error;
        }
    }

    private async _init(): Promise<void> {
        const SQL = await initSqlJs();
        this.sqlModule = SQL;
        if (this.closing) {
            this.closing = false;
            this.kwIndex = new KeywordIndex();
            this.kwIndexLoaded = this.keywordRequested = false;
            this.restoredGeneration = this.oversizedGeneration = null;
            this.verifiedSlots = undefined;
            this.savedChunkGeneration = ++this._chunkGeneration;
        }

        // Load existing database if it exists
        let loadedFromDisk = false;
        this.noSaveReason = null;
        this.peerSchema = null;
        this.diskStamp = this.stampOnDisk();
        const examined = this.diskStamp;
        let image: Buffer | null = null;
        if (fs.existsSync(this.dbPath)) {
            try {
                image = fs.readFileSync(this.dbPath);
            } catch (err) {
                // Unreadable is not damaged (a held or failing disk): the file stays as it is, this
                // session neither imports from it nor saves over it, and a later one reads it.
                this.stopSaving(`${this.dbPath} could not be read (${messageOf(err)}); it is left as it is`);
            }
        }
        const loaded = image ? new SQL.Database(image) : null;
        if (loaded && NrekiDB.readable(loaded)) {
            this.db = loaded;
            loadedFromDisk = true;
        } else {
            loaded?.close();
            this.db = new SQL.Database();
            if (loaded) {
                const outcome = this.quarantineExamined(examined);
                logger.error(`[NREKI] ${this.dbPath} is not a database NREKI can read. ${NrekiDB.describeQuarantine(outcome)}The index is rebuilt.`);
            }
        }

        // Setup schema first (creates metadata table needed for dimension lookup)
        this.setupSchema();

        // ─── Trust gate (NREKI-SEC-06) ─────────────────────────────────
        // Engrams, memorize notes and the plan pointer stored here (NREKI 13.5
        // and earlier) are imported as the agent's OWN memory. A DB this user
        // did not create on this machine (shipped with a cloned repo, copied,
        // or written by NREKI <= 12.0.0) is quarantined, never read. See
        // utils/trust.ts. Without the persistent trust key nothing can be
        // verified: the file is neither trusted nor moved, and not saved over.
        if (!this.ownerVerified() || !this.memoryVerified()) {
            const keyProblem = trustKeyProblem();
            if (keyProblem) {
                if (loadedFromDisk) {
                    this.db.close();
                    this.db = new SQL.Database();
                    this.setupSchema();
                    loadedFromDisk = false;
                }
                this.stopSaving(`the trust key is unavailable (${keyProblem}), so ${this.dbPath} cannot be verified`);
            } else if (loadedFromDisk) {
                this.quarantineUntrusted(SQL, examined);
            }
            this.signOwner();
        }

        // ─── Schema Version Gate ──────────────────────────────────────
        // Invalidate files whose parser output changed even if their source is unchanged.
        const PARSER_SCHEMA_VERSION = 13;
        const storedSchema = parseInt(this.getMetadata("parser_schema_version") ?? "0", 10);
        if (storedSchema < PARSER_SCHEMA_VERSION) {
            this.db.run("BEGIN TRANSACTION");
            try {
                if (storedSchema < 6) {
                    this.wipeAllIndexedData();
                } else {
                    // Rebuild only file types whose parser representation changed. v13: .htm
                    // pages are chunked as HTML (whole lines, bounded gaps), as .html always were.
                    const types = ["LOWER(path) LIKE '%.htm'"];
                    if (storedSchema < 12) types.push("LOWER(path) LIKE '%.rs'");
                    if (storedSchema < 11) types.push("LOWER(path) LIKE '%.html'", "LOWER(path) LIKE '%.css'");
                    if (storedSchema < 8) types.push("LOWER(path) LIKE '%.js'", "LOWER(path) GLOB '*.[cm]js'");
                    this.db.run("UPDATE files SET hash = '', mtime_ms = 0 WHERE " + types.join(" OR "));
                }
                this.setMetadata("parser_schema_version", String(PARSER_SCHEMA_VERSION));
                this.db.run("COMMIT");
            } catch (error) {
                this.db.run("ROLLBACK");
                throw error;
            }
            if (storedSchema >= 6) this._chunkGeneration++;
        }

        // Memory lives in .nreki/memory.sqlite (memory-store.ts). This image's own engrams and
        // notes are what NREKI 13.5 and earlier wrote: imported once, read-only, kept as they are.
        // An image this session could not read or verify is no source: nothing is recorded as
        // imported, and a later session imports it.
        const owner = this.getMetadata("owner_db_id");
        const legacy: LegacySource | undefined = this.noSaveReason === null && owner !== null ? {
            id: owner,
            migrated: () => this.getMetadata(MEMORY_MIGRATED_KEY) !== null,
            read: () => this.legacyMemory(),
        } : undefined;
        this.memoryStore = new MemoryStore(MemoryStore.fileFor(this.dbPath), this.projectRoot, legacy);
        const imported = this.memoryStore.importLegacy();
        if ((imported === "imported" || imported === "present" || imported === "skipped") && this.getMetadata(MEMORY_MIGRATED_KEY) === null) {
            // A hint for subsequent opens; the memory transaction itself records the import durably.
            this.setMetadata(MEMORY_MIGRATED_KEY, new Date().toISOString());
        }
        if (imported === "imported") {
            logger.info(`[NREKI] Memory moved to ${this.memoryStore.file}; ${this.dbPath} keeps its own copy for NREKI 13.5 and earlier.`);
        }

        // In-memory BM25 index: an empty DB is trivially "loaded" (inserts go
        // straight in); otherwise it is rebuilt on the first keyword search.
        const anyChunk = this.db.exec("SELECT 1 FROM chunks LIMIT 1");
        this.kwIndexLoaded = !(anyChunk.length > 0 && anyChunk[0].values.length > 0);

        this.diskPruneId = this.getMetadata("index_prune_id");
        this._ready = true;
        const result = this.db.exec("SELECT 1 FROM files LIMIT 1");
        this._hasIndexedFiles = result.length > 0 && result[0].values.length > 0;
    }

    get ready(): boolean {
        return this._ready;
    }

    private ownerVerified(db: SqlJsDatabase = this.db): boolean {
        const meta = (key: string) => {
            const v = db.exec("SELECT value FROM metadata WHERE key = ?", [key])[0]?.values[0]?.[0];
            return v === undefined ? null : String(v);
        };
        const id = meta("owner_db_id");
        return id !== null && verifyState("db", id, meta("owner_tag"));
    }

    private signOwner(): void {
        const id = crypto.randomUUID();
        this.setMetadata("owner_db_id", id);
        this.setMetadata("owner_tag", signState("db", id));
        this.resignMemory();
    }

    /** Metadata values the agent received as its own memory (plus every engram) while memory lived
     *  in this image, NREKI 13.5 and earlier. Part of the image's signed format: never changed. */
    private static readonly MEMORY_META_KEYS: ReadonlyArray<string> = ["nreki_scratchpad", "nreki_master_plan"];

    /**
     * Digest of everything this DB feeds back to the agent as memory. The owner
     * tag alone signs a random id: copied into another DB next to planted rows it
     * still verified (S-02). Not bound to the project path on purpose: moving a
     * project must keep its engrams, and planted rows already break the digest.
     */
    private memoryDigest(db: SqlJsDatabase = this.db): string {
        const h = crypto.createHash("sha256");
        const rows = db.exec("SELECT path, symbol_name, ast_hash, insight FROM engrams ORDER BY path, symbol_name");
        for (const r of rows[0]?.values ?? []) h.update(`E\u0000${r.map(String).join("\u0000")}\n`);
        for (const key of NrekiDB.MEMORY_META_KEYS) {
            const r = db.exec("SELECT value FROM metadata WHERE key = ?", [key]);
            const v = r[0]?.values[0]?.[0];
            h.update(`M\u0000${key}\u0000${v === undefined ? "\u0001absent" : String(v)}\n`);
        }
        return h.digest("hex");
    }

    private memoryVerified(db: SqlJsDatabase = this.db): boolean {
        const r = db.exec("SELECT value FROM metadata WHERE key = 'memory_tag'");
        return verifyState("memory", this.memoryDigest(db), r[0]?.values[0]?.[0]);
    }

    // ─── Two NREKI servers on one project (I-02) ───────────────────
    // sql.js keeps the whole DB in RAM and save() writes it back whole, so
    // with Cursor + Claude Code both running, the last writer used to erase
    // the other's work. save() merges what another process wrote from disk
    // first. Memory no longer travels in the image: it has its own file
    // (memory-store.ts), written one transaction at a time.

    private sqlModule: Awaited<ReturnType<typeof initSqlJs>> | null = null;
    /** Identity of the DB file as this process last read or wrote it (see stampOnDisk). */
    private diskStamp: string | null = null;
    /** Last reconciled inventory published on disk. A later purge supersedes an older RAM image. */
    private diskPruneId: string | null = null;
    /** Same files, potentially different local chunk ids. Only the peer can publish for this stamp. */
    private peerSchema: string | null = null;
    private removedSinceSave = new Set<string>();
    private writtenSinceSave = new Set<string>();
    /** Vector hashes of chunks removed while vectors were stored, by path, until a merge
     *  drops the ones no chunk of that path still uses (or a full sweep covers them). */
    private deadVectorCandidates = new Map<string, Set<string>>();
    private closing = false;
    private asyncSaveChain: Promise<void> = Promise.resolve();
    /** The agent's memory: .nreki/memory.sqlite, written one transaction at a time (memory-store.ts). */
    private memoryStore: MemoryStore | null = null;

    /**
     * Every save() renames a NEW temp file onto the DB path, so the file id
     * (`ino`, also on NTFS) changes on each write. mtime + size alone collide:
     * sql.js pages keep the size, and quick writes can share one mtime tick.
     */
    private stampOnDisk(): string | null {
        try {
            // NTFS file ids can exceed Number.MAX_SAFE_INTEGER. A rounded
            // id could hide a replacement of the same size in the same tick.
            const st = fs.statSync(this.dbPath, { bigint: true });
            return `${st.ino}:${st.mtimeNs}:${st.size}`;
        } catch {
            return null;
        }
    }

    /** Only a missing file counts as gone: any other stat error keeps the image protected. */
    private imageGone(): boolean {
        try {
            return fs.lstatSync(this.dbPath, { throwIfNoEntry: false }) === undefined;
        } catch {
            return false;
        }
    }

    private mergeMemoryFromDisk(): InventoryMerge | null {
        if (!this.sqlModule) return null;
        const other = new this.sqlModule.Database(fs.readFileSync(this.dbPath));
        try {
            // Never import memory we cannot verify (e.g. a file planted while we ran). Bytes sql.js
            // cannot read are no image either: read errors (EBUSY, EIO) still throw and are retried.
            if (!NrekiDB.readable(other) || !this.ownerVerified(other) || !this.memoryVerified(other)) return null;

            const cols = "path, symbol_name, ast_hash, insight, created_at";
            const insert = `INSERT OR REPLACE INTO engrams (${cols}) VALUES (?, ?, ?, ?, ?)`;
            const theirs = other.exec(`SELECT ${cols} FROM engrams`)[0]?.values ?? [];
            // A failed merge rolls back in RAM and aborts the save before publishing it.
            const beforeMerge = this.chunkGeneration;
            let inventory: InventoryMerge;
            this.db.run("SAVEPOINT nreki_merge");
            try {
                // This image's own memory is NREKI 13.5's: this version keeps memory in its own file
                // and never changes the image's. The disk's copy is adopted as it is, so notes a 13.5
                // process saves on this project are not lost to this save.
                this.db.run("DELETE FROM engrams");
                for (const row of theirs) this.db.run(insert, row as Array<string | number | null>);
                for (const key of NrekiDB.MEMORY_META_KEYS) {
                    const v = other.exec("SELECT value FROM metadata WHERE key = ?", [key])[0]?.values[0]?.[0];
                    if (v === undefined) this.db.run("DELETE FROM metadata WHERE key = ?", [key]);
                    else this.db.run("INSERT OR REPLACE INTO metadata (key, value) VALUES (?, ?)", [key, String(v)]);
                }
                inventory = this.mergeEmbeddingInventory(other);
                const { dead } = inventory;
                // Copy only the peer's vectors this image lacks; their blobs are read one by one.
                const key = (hash: unknown, model: unknown) => `${String(hash)}\n${String(model)}`;
                const have = new Set((this.db.exec("SELECT text_hash, model FROM embeddings")[0]?.values ?? [])
                    .map(([hash, model]) => key(hash, model)));
                const missing = (other.exec("SELECT text_hash, model FROM embeddings")[0]?.values ?? [])
                    .filter(([hash, model]) => !dead.has(String(hash)) && !have.has(key(hash, model)));
                const read = other.prepare("SELECT dim, vec FROM embeddings WHERE text_hash = ? AND model = ?");
                const write = this.db.prepare("INSERT OR IGNORE INTO embeddings (text_hash, model, dim, vec) VALUES (?, ?, ?, ?)");
                const drop = this.db.prepare("DELETE FROM embeddings WHERE text_hash = ?");
                try {
                    for (const [hash, model] of missing) {
                        read.bind([hash, model]);
                        if (read.step()) {
                            const [dim, vec] = read.get();
                            write.run([hash, model, dim, vec]);
                        }
                        read.reset();
                    }
                    for (const hash of dead) drop.run([hash]);
                } finally {
                    read.free();
                    write.free();
                    drop.free();
                }
                this.db.run("RELEASE nreki_merge");
                this.deadVectorCandidates.clear();
            } catch (err) {
                this.db.run("ROLLBACK TO nreki_merge");
                // SQL restores the old rows, but cannot undo posting deletions in RAM.
                if (beforeMerge !== this.chunkGeneration) {
                    this.cancelKeywords();
                    this.kwIndexLoaded = this.rawIdentsLoaded = false;
                    this._chunkGeneration++;
                }
                this.db.run("RELEASE nreki_merge");
                throw err;
            }
            this.resignMemory();
            return inventory;
        } finally {
            other.close();
        }
    }

    /** Re-sign after every change NREKI itself makes to engrams / memory metadata. */
    private resignMemory(): void {
        this.db.run("INSERT OR REPLACE INTO metadata (key, value) VALUES ('memory_tag', ?)", [signState("memory", this.memoryDigest())]);
    }

    private quarantineUntrusted(SQL: Awaited<ReturnType<typeof initSqlJs>>, examined: string | null): void {
        const count = (table: string) => {
            try {
                const r = this.db.exec(`SELECT COUNT(*) FROM ${table}`);
                return Number(r[0]?.values[0]?.[0] ?? 0);
            } catch { return 0; }
        };
        const engrams = count("engrams");
        const hasNotes = this.getMetadata("nreki_scratchpad") !== null;
        this.db.close();
        const outcome = this.quarantineExamined(examined);
        this.db = new SQL.Database();
        this.setupSchema();
        logger.warn(
            `[NREKI] ${this.dbPath} has no valid owner signature (written by NREKI <= 12.0.0, on another machine, ` +
            `or shipped with the repository). ` + NrekiDB.describeQuarantine(outcome) +
            `Nothing from it is loaded (${engrams} engram(s)${hasNotes ? ", memorize notes" : ""}, plan, index); ` +
            `the index is rebuilt. If it is yours, restore its engrams and notes from an interactive terminal: ` +
            `npx nreki trust-db`,
        );
    }

    /** How long the image's quarantine waits for the index lock before keeping a copy instead. */
    static QUARANTINE_LOCK_WAIT_MS = 2_000;

    /**
     * Moves aside the image this process examined and cannot use: under the index lock, and only
     * while the file is still that image, since another process may have saved a new one in the
     * meantime. Without the lock in time (or through a linked .nreki), a copy is kept instead.
     */
    private quarantineExamined(examined: string | null): QuarantineOutcome {
        let lock: DatabaseSync | null = null;
        try {
            lock = this.lockIndex(NrekiDB.QUARANTINE_LOCK_WAIT_MS);
        } catch {
            lock = null;
        }
        try {
            const now = this.stampOnDisk();
            if (now === null || now !== examined) {
                // Moved away (e.g. into another process's quarantine): nothing is left here to
                // protect, and an image saved here later is still verified before each save.
                if (now === null && this.imageGone()) return { kind: "gone" };
                this.stopSaving("the index changed before quarantine and must be verified on the next open");
                return { kind: "replaced" };
            }
            const target = quarantineFile(this.dbPath, lock === null);
            if (!target) {
                this.stopSaving("quarantine could not preserve the original index");
                return { kind: "failed" };
            }
            return lock ? { kind: "moved", target } : { kind: "copied", target };
        } finally {
            if (lock) NrekiDB.unlockIndex(lock);
        }
    }

    private static describeQuarantine(outcome: QuarantineOutcome): string {
        switch (outcome.kind) {
            case "moved": return `Moved to ${outcome.target}. `;
            case "copied": return `Copied to ${outcome.target}; the file itself is replaced by this session's next save. `;
            case "replaced": return "Another process saved a new image there meanwhile; that one is kept. ";
            case "gone": return "Another process moved it away meanwhile. ";
            case "failed": return "Quarantine failed. The original stays on disk and the next session will retry. ";
        }
    }

    /**
     * sql.js may read the schema even when table pages are corrupt. Check structural integrity
     * on open and before merging a peer's replacement. This omits the slower cross-checks
     * between table rows and their indexes performed by integrity_check.
     */
    private static readable(db: SqlJsDatabase): boolean {
        try {
            return db.exec("PRAGMA quick_check(1)")[0]?.values[0]?.[0] === "ok";
        } catch {
            return false;
        }
    }

    /** Why this session does not save the image (null: it does). Saving would replace an image it
     *  could not read, or could not verify for want of the persistent trust key. */
    private noSaveReason: string | null = null;

    private stopSaving(reason: string): void {
        if (this.noSaveReason !== null) return;
        this.noSaveReason = reason;
        logger.warn(`[NREKI] Not saving the index this session: ${reason}. It is served from memory.`);
    }

    setFastGrepCacheInvalidationHook(hook: ((filePath?: string) => void) | null, onPeerFile?: (file: string, imported: boolean, current: boolean) => void): void {
        this.fastGrepCacheInvalidationHook = hook;
        this.onPeerFile = onPeerFile;
    }

    // ─── Schema ──────────────────────────────────────────────────

    private setupSchema(): void {
        this.db.run(`
      -- Indexed files with content hashes for Merkle-style diffing
      CREATE TABLE IF NOT EXISTS files (
        path      TEXT PRIMARY KEY,
        hash      TEXT NOT NULL,
        mtime_ms  REAL NOT NULL DEFAULT 0,
        size      INTEGER NOT NULL DEFAULT -1,
        stat_key  TEXT NOT NULL DEFAULT '',
        indexed_at TEXT DEFAULT (datetime('now'))
      );

      -- AST chunks extracted from source files
      CREATE TABLE IF NOT EXISTS chunks (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        path        TEXT NOT NULL,
        shorthand   TEXT NOT NULL,
        raw_code    TEXT NOT NULL,
        node_type   TEXT NOT NULL DEFAULT 'unknown',
        start_line  INTEGER NOT NULL DEFAULT 0,
        end_line    INTEGER NOT NULL DEFAULT 0,
        start_index INTEGER NOT NULL DEFAULT 0,
        end_index   INTEGER NOT NULL DEFAULT 0,
        symbol_name TEXT NOT NULL DEFAULT '',
        context_comment TEXT NOT NULL DEFAULT '',
        qualified_name TEXT NOT NULL DEFAULT ''
      );

      -- Several public names can share one parsed source range.
      CREATE TABLE IF NOT EXISTS chunk_aliases (
        alias TEXT NOT NULL,
        chunk_id INTEGER NOT NULL,
        PRIMARY KEY (alias, chunk_id)
      );
      CREATE INDEX IF NOT EXISTS idx_chunk_aliases_nocase ON chunk_aliases(alias COLLATE NOCASE);
      CREATE INDEX IF NOT EXISTS idx_chunk_aliases_chunk ON chunk_aliases(chunk_id);
      CREATE TRIGGER IF NOT EXISTS delete_chunk_aliases AFTER DELETE ON chunks BEGIN
        DELETE FROM chunk_aliases WHERE chunk_id = old.id;
      END;

      -- Token usage tracking
      CREATE TABLE IF NOT EXISTS usage_log (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        timestamp  TEXT DEFAULT (datetime('now')),
        tool_name  TEXT NOT NULL,
        input_tokens  INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        saved_tokens  INTEGER NOT NULL DEFAULT 0
      );

      -- Indexes for common queries
      -- Case-only renames: seek the folded key and return the original spellings in path order.
      CREATE INDEX IF NOT EXISTS idx_files_folded_path ON files(lower(path), path);
      CREATE INDEX IF NOT EXISTS idx_chunks_path ON chunks(path);
      CREATE INDEX IF NOT EXISTS idx_usage_timestamp ON usage_log(timestamp);

      -- Metadata key-value store (embedding dimension, model name, etc.)
      CREATE TABLE IF NOT EXISTS metadata (
        key   TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      -- Long-term symbol memories (Exocortex Engrams)
      CREATE TABLE IF NOT EXISTS engrams (
        path        TEXT NOT NULL,
        symbol_name TEXT NOT NULL,
        ast_hash    TEXT NOT NULL,
        insight     TEXT NOT NULL,
        created_at  TEXT DEFAULT (datetime('now')),
        PRIMARY KEY (path, symbol_name)
      );

      -- Dense vectors (opt-in Voyage), int8. Keyed by the hash of the embedded
      -- text, so re-indexing an unchanged chunk reuses its vector (no API
      -- call) and a schema-upgrade wipe of chunks keeps them.
      CREATE TABLE IF NOT EXISTS embeddings (
        text_hash TEXT NOT NULL,
        model     TEXT NOT NULL,
        dim       INTEGER NOT NULL,
        vec       BLOB NOT NULL,
        PRIMARY KEY (text_hash, model)
      );

      CREATE TABLE IF NOT EXISTS symbol_io (
        chunk_id   INTEGER NOT NULL,
        io_type    TEXT NOT NULL CHECK (io_type IN ('consumes', 'produces')),
        type_name  TEXT NOT NULL,
        PRIMARY KEY (chunk_id, io_type, type_name)
      );
      CREATE INDEX IF NOT EXISTS idx_symbol_io_type_name ON symbol_io(type_name);
      CREATE INDEX IF NOT EXISTS idx_symbol_io_chunk     ON symbol_io(chunk_id);
    `);

        // Migration: add columns for existing DBs that lack them
        const migrationColumns = [
            "ALTER TABLE files ADD COLUMN mtime_ms REAL NOT NULL DEFAULT 0",
            "ALTER TABLE files ADD COLUMN size INTEGER NOT NULL DEFAULT -1",
            "ALTER TABLE files ADD COLUMN stat_key TEXT NOT NULL DEFAULT ''",
            "ALTER TABLE chunks ADD COLUMN start_index INTEGER NOT NULL DEFAULT 0",
            "ALTER TABLE chunks ADD COLUMN end_index INTEGER NOT NULL DEFAULT 0",
            "ALTER TABLE chunks ADD COLUMN symbol_name TEXT NOT NULL DEFAULT ''",
            "ALTER TABLE chunks ADD COLUMN context_comment TEXT NOT NULL DEFAULT ''",
            "ALTER TABLE chunks ADD COLUMN qualified_name TEXT NOT NULL DEFAULT ''",
        ];
        for (const sql of migrationColumns) {
            try { this.db.run(sql); } catch { /* column already exists */ }
        }

        this.db.run(`
            CREATE INDEX IF NOT EXISTS idx_chunks_symbol_name ON chunks(symbol_name);
            CREATE INDEX IF NOT EXISTS idx_chunks_qualified_nocase ON chunks(qualified_name COLLATE NOCASE);
            PRAGMA cache_size = -65536;
            PRAGMA temp_store = MEMORY;
        `);
        if (this.usageStmt) {
            this.usageStmt.free();
            this.usageStmt = null;
        }
    }

    /**
     * Keyset pages leave no open SQLite cursor across yields or an intervening DB export: each
     * page is read whole, then indexed row by row, yielding after KEYWORD_SLICE_MS of work.
     */
    private keywordFile(): string {
        return stateFileFor(this.dbPath, "index-lock").replace(/index-lock\.sqlite$/i, "keyword.snapshot");
    }

    private keywordOwner(): Omit<KeywordIdentity, "rows"> | null {
        if (!this.projectRoot || this.closed || this.dbPath === ":memory:" || this.noSaveReason !== null ||
            this.peerSchema !== null || this._chunkGeneration !== this.savedChunkGeneration) return null;
        const generation = this.getMetadata("keyword_generation");
        const owner = this.getMetadata("owner_db_id");
        const schema = this.getMetadata("parser_schema_version");
        if (!generation || !owner || !schema) return null;
        return { root: this.projectRoot, owner, schema, generation };
    }

    /** One length-framed stream, including NULL vs empty and bytes following a NUL.
     * Do not retain SQL statements across yields: a concurrent export finalizes them. */
    private *keywordIdentity(): Generator<void, KeywordIdentity | null, void> {
        const identity = this.keywordOwner();
        if (!identity) return null;
        const count = this.chunkCount();
        if (!count || count > MAX_KEYWORD_ROWS) return null;
        const revision = this.chunkGeneration;
        const hash = crypto.createHash("sha256");
        const buf = Buffer.allocUnsafe(1 << 20);
        let at = 0, last = 0, seen = 0;
        const columns = ["path", "shorthand", "raw_code", "node_type", "symbol_name", "context_comment"];
        const sql = `SELECT id,${columns.map(c => `CAST(${c} AS BLOB)`).join(",")} FROM chunks WHERE id > ? ORDER BY id LIMIT 128`;
        for (;;) {
            if (this.closed || revision !== this.chunkGeneration) return null;
            const rows = this.db.exec(sql, [last])[0]?.values;
            if (!rows?.length) break;
            for (const row of rows) {
                last = Number(row[0]);
                seen++;
                let size = 8 + 4 * columns.length;
                for (let i = 1; i < row.length; i++) {
                    const field = row[i];
                    if (field instanceof Uint8Array) size += field.length;
                    else if (field !== null) return null;
                }
                if (at + size > buf.length) {
                    hash.update(buf.subarray(0, at));
                    at = 0;
                }
                const dest = size > buf.length ? Buffer.allocUnsafe(size) : buf;
                let p = at;
                dest.writeDoubleLE(last, p);
                p += 8;
                for (let i = 1; i < row.length; i++) {
                    const field = row[i];
                    dest.writeInt32LE(field instanceof Uint8Array ? field.length : -1, p);
                    p += 4;
                }
                for (let i = 1; i < row.length; i++) {
                    const field = row[i];
                    if (field instanceof Uint8Array) {
                        dest.set(field, p);
                        p += field.length;
                    }
                }
                if (dest === buf) at = p;
                else hash.update(dest);
            }
            yield;
        }
        if (seen !== count || this.getMetadata("keyword_generation") !== identity.generation) return null;
        return { ...identity, rows: hash.update(buf.subarray(0, at)).digest("hex") };
    }

    private *restoreKeywords(): Generator<void, boolean, void> {
        if (!this.projectRoot || this.dbPath === ":memory:" || this.closed) return false;
        const generation = this.chunkGeneration;
        const stale = () => this.closed || this.kwIndexLoaded || generation !== this.chunkGeneration;
        try {
            const file = this.keywordFile();
            if (!fs.existsSync(file)) return false;
            const identity = yield* this.keywordIdentity();
            if (!identity || stale()) return false;
            const frozen = yield* readKeywords(file, identity);
            if (!frozen || stale()) return false;
            const base = new FlatKeywords(frozen);
            yield* base.prepare();
            if (stale() || this.getMetadata("keyword_generation") !== identity.generation) return false;
            this.kwIndex = KeywordIndex.restore(frozen, base);
            this.kwIndexLoaded = true;
            this.restoredGeneration = identity.generation;
            return true;
        } catch { return false; } // The sliced SQL build is authoritative.
    }

    /** Regenerable state is never part of the SQL transaction. Build it when
     * both in-memory and saved rows are current. A new save supersedes work
     * in progress, and closing cancels it without waiting for the packer. */
    private scheduleKeywords(): void {
        if (this.peerSchema !== null || !this.keywordRequested || !this.kwIndexLoaded || this.closed || this.closing ||
            this.keywordTimer || this.keywordWriter || !this.projectRoot || this.dbPath === ":memory:" ||
            this.noSaveReason !== null || this.savedChunkGeneration !== this.chunkGeneration) return;
        const generation = this.getMetadata("keyword_generation");
        if (generation && (generation === this.restoredGeneration || generation === this.oversizedGeneration)) return;
        if (!this.kwIndex.canPack(MAX_KEYWORD_ROWS)) return;
        // On large repositories let a burst of edits settle before compacting.
        const delay = this.kwIndex.canPack(65_536) ? 250 : 5_000;
        this.keywordTimer = setTimeout(() => {
            this.keywordTimer = undefined;
            if (this.closed || this.closing || !this.kwIndexLoaded || this.savedChunkGeneration !== this.chunkGeneration) return;
            if (!this.getMetadata("keyword_generation")) {
                // First upgrade of an already reconciled DB. Mint its persistent
                // generation on disk before publishing any derived state.
                this.saveSoon();
                return;
            }
            this.keywordWriter = this.saveKeywords();
            this.writeKeywordSlice();
        }, delay).unref();
    }

    private writeKeywordSlice(): void {
        const writer = this.keywordWriter;
        if (!writer) return;
        try {
            const until = performance.now() + 6;
            do {
                if (writer.next().done) {
                    this.keywordWriter = undefined;
                    return;
                }
            } while (performance.now() < until);
            this.keywordTurn = setImmediate(() => this.writeKeywordSlice());
        } catch {
            this.keywordWriter = undefined; // A later save may retry.
        }
    }

    private cancelKeywords(): void {
        clearTimeout(this.keywordTimer);
        clearImmediate(this.keywordTurn);
        this.keywordTimer = undefined;
        this.keywordTurn = undefined;
        this.keywordWriter?.return(undefined);
        this.keywordWriter = undefined;
    }

    /** An index that failed half way, out of memory, would give wrong answers. SQLite has the rows to build it again. */
    private forgetKeywords(): void {
        this.cancelKeywords();
        this.kwIndex = new KeywordIndex();
        this.kwIndexLoaded = false;
    }

    private deleteKeywords(ids: number[]): void {
        if (!this.kwIndexLoaded) return;
        try { this.kwIndex.deleteBulk(ids); } catch { this.forgetKeywords(); }
    }

    private *saveKeywords(): Generator<void, void, void> {
        const index = this.kwIndex, revision = this.chunkGeneration;
        const current = () => !this.closed && !this.closing && this.noSaveReason === null && this.peerSchema === null &&
            revision === this.chunkGeneration && this.savedChunkGeneration === revision && this.kwIndex === index;
        const identity = yield* this.keywordIdentity();
        if (!identity || !current() || this.restoredGeneration === identity.generation) return;
        const packing = index.pack();
        let step = packing.next();
        while (!step.done) {
            yield;
            if (!current()) return;
            step = packing.next();
        }
        const stillSaved = () => current() && this.getMetadata("keyword_generation") === identity.generation;
        const snapshot = step.value;
        const saved = yield* writeKeywords(this.keywordFile(), identity, snapshot, stillSaved, publish => {
            // A peer may have replaced both files while we were packing. Take
            // its lock only for the final stamp check and atomic rename.
            const lock = this.lockIndex(0);
            if (!lock) return false;
            try {
                if (!this.diskStamp || this.stampOnDisk() !== this.diskStamp || !stillSaved()) return false;
                publish();
                return true;
            } finally { NrekiDB.unlockIndex(lock); }
        });
        if (saved === "oversized") this.oversizedGeneration = identity.generation;
        if (saved !== true || !stillSaved()) return;
        // Compact the delta and let the original lists go after a successful write.
        const base = new FlatKeywords(snapshot);
        for (const _ of base.prepare()) {
            yield;
            if (!current()) return;
        }
        if (stillSaved()) {
            this.kwIndex = KeywordIndex.restore(snapshot, base);
            this.restoredGeneration = identity.generation;
        }
    }

    private *keywordPages(mode: KeywordPreparation = "lookup"): Generator<void, void, void> {
        const generation = this.chunkGeneration;
        // The background scan already tried the snapshot before checking files.
        // Avoid a second pass over the same rows on a miss.
        if (mode !== "afterScan" && (yield* this.restoreKeywords())) return;
        if (mode === "restore") return;
        const index = new KeywordIndex();
        const stale = () => this.closed || this.kwIndexLoaded || generation !== this.chunkGeneration;
        let lastId = 0;
        let slice = performance.now();
        for (;;) {
            if (stale()) return;
            const rows = this.db.exec(`SELECT id,path,shorthand,raw_code,node_type,symbol_name,context_comment FROM chunks WHERE id > ? ORDER BY id LIMIT ${KEYWORD_PAGE_ROWS}`, [lastId])[0]?.values;
            if (!rows) break;
            for (const [id, file, short, body, kind, symbol, comment] of rows) {
                lastId = Number(id);
                index.insert(lastId, this.keywordHeader(String(file), String(short), String(symbol), String(comment ?? "")),
                    String(file), this.keywordPassages(String(body), String(kind)));
                if (performance.now() - slice >= KEYWORD_SLICE_MS) {
                    yield;
                    if (stale()) return;
                    slice = performance.now();
                }
            }
        }
        this.kwIndex = index;
        this.kwIndexLoaded = true;
    }

    private ensureKeywordIndex(): void {
        if (!this.kwIndexLoaded) for (const _ of this.keywordPages()) { /* synchronous DB API */ }
    }

    async prepareKeywordIndex(mode: KeywordPreparation = "lookup"): Promise<void> {
        if (this.closed) return;
        if (mode !== "restore") this.keywordRequested = true;
        // Measure inactivity from the most recent lookup. In particular, do
        // not export a legacy image for its first generation mid-query burst.
        this.keywordTimer?.refresh();
        // Large projects with no usable snapshot still build only on demand.
        if (mode === "afterScan" && !this.kwIndexLoaded && this.chunkCount() > 65_536) return;
        do {
            if (this.closed) return;
            if (this.kwIndexLoaded) break;
            this.keywordBuild ??= (async () => {
                let slice = performance.now();
                for (const _ of this.keywordPages(mode)) {
                    if (this.closed || this.kwIndexLoaded) return;
                    if (performance.now() - slice >= 6) {
                        await new Promise<void>(resolve => setImmediate(resolve));
                        slice = performance.now();
                    }
                }
            })().finally(() => { this.keywordBuild = null; });
            await this.keywordBuild;
            // A lookup joining a speculative restore still needs a full index on a miss.
        } while (mode !== "restore" && !this.kwIndexLoaded);
        if (mode !== "restore") this.scheduleKeywords();
    }

    /**
     * What identifies a chunk for BM25, repeated with each passage of its body: file path segments,
     * symbol name, signature shorthand and JSDoc/header comments.
     */
    private keywordHeader(filePath: string, shorthand: string, symbolName: string, contextComment: string): string {
        const posixPath = this.searchPath(filePath).replace(/\\/g, "/");
        const segments = posixPath.split("/").filter(Boolean).slice(-3);
        const baseStem = path.basename(posixPath, path.extname(posixPath));
        const pathTokens = `${segments.join(" ")} ${baseStem} ${baseStem}`;

        const cleanShort = shorthand.replace(/\/\*\s*TG:L\d+-L\d+\s*\*\//g, "");
        const symTokens = symbolName ? `${symbolName} ${symbolName}` : "";
        const commentTokens = contextComment ? `${contextComment} ${contextComment}` : "";
        return `${pathTokens}\n${symTokens}\n${cleanShort}\n${cleanShort}\n${commentTokens}`;
    }

    /** The whole body, in passages. A large class gives only its opening lines: its methods are chunks of their own. */
    private keywordPassages(rawCode: string, nodeType: string): string[] {
        // Import statements are not indexed, so imported symbols don't pollute this file's BM25.
        const withoutImports = (text: string) => text.replace(/^\s*import\b[^\n]*$/gm, "").slice(0, PASSAGE_INDEX_CHARS);
        if (nodeType === "class" && rawCode.length > 1500) return [withoutImports(rawCode.split("\n").slice(0, 35).join("\n"))];
        return splitPassages(rawCode).map(p => withoutImports(p.text));
    }

    /** Lazy-build the in-memory raw identifier index on first searchRawCode call. */
    private buildRawIdentsIfNeeded(): void {
        if (this.rawIdentsLoaded) return;
        this.rawIdentsByFile.clear();
        const stmt = this.db.prepare("SELECT path, raw_code FROM chunks");
        try {
            while (stmt.step()) {
                const row = stmt.getAsObject() as { path: string; raw_code: string };
                let idents = this.rawIdentsByFile.get(row.path);
                if (!idents) { idents = new Set(); this.rawIdentsByFile.set(row.path, idents); }
                const matches = row.raw_code.match(/[a-zA-Z_$][a-zA-Z0-9_$]*/g);
                if (matches) for (const m of matches) idents.add(m);
            }
        } finally {
            stmt.free();
        }
        this.rawIdentsLoaded = true;
    }

    /** Extract identifiers from raw code and add to the per-file index. */
    private addRawIdents(filePath: string, rawCode: string): void {
        if (!this.rawIdentsLoaded && this._ready) return; // Skip if lazy cache not yet built
        let idents = this.rawIdentsByFile.get(filePath);
        if (!idents) { idents = new Set(); this.rawIdentsByFile.set(filePath, idents); }
        const matches = rawCode.match(/[a-zA-Z_$][a-zA-Z0-9_$]*/g);
        if (matches) for (const m of matches) idents.add(m);
    }

    // ─── Metadata ────────────────────────────────────────────────

    /** Read a metadata value by key, or null if not set. */
    getMetadata(key: string): string | null {
        const stmt = this.db.prepare("SELECT value FROM metadata WHERE key = ?");
        try {
            stmt.bind([key]);
            if (stmt.step()) {
                return (stmt.getAsObject() as { value: string }).value;
            }
            return null;
        } finally {
            stmt.free();
        }
    }

    /** Write a metadata key-value pair (upsert). */
    setMetadata(key: string, value: string): void {
        this.db.run(
            "INSERT OR REPLACE INTO metadata (key, value) VALUES (?, ?)",
            [key, value]
        );
        // One of this image's own memory keys: its signature stays valid.
        if (NrekiDB.MEMORY_META_KEYS.includes(key)) this.resignMemory();
    }

    /**
     * Wipes all indexed data from RAM and disk.
     * Prevents ghost vectors and ID drift by cleaning up sequence counters
     * and orphaned .vec files. Used during cache invalidation.
     */
    private wipeAllIndexedData(): void {
        if (this.usageStmt) {
            this.usageStmt.free();
            this.usageStmt = null;
        }

        // 1. Wipe SQL tables. symbol_io MUST go too: the chunks sequence is
        // reset below, so surviving rows would attach old type relations to
        // the unrelated chunks that reuse their ids.
        this.db.run("DELETE FROM symbol_io");
        this.db.run("DELETE FROM chunks");
        this.db.run("DELETE FROM files");

        // 2. Reset AUTOINCREMENT sequences (ONLY for wiped tables)
        try {
            this.db.run("DELETE FROM sqlite_sequence WHERE name = 'chunks'");
        } catch {
            // Ignored: sqlite_sequence is created automatically by SQLite on first INSERT
        }

        // 3. Reset RAM state (an empty DB needs no deferred rebuild)
        this._chunkGeneration++;
        this.kwIndex = new KeywordIndex();
        this.kwIndexLoaded = true;
        this.rawIdentsByFile.clear();
        this.rawIdentsLoaded = false;
        this._hasIndexedFiles = false;
        this.fastGrepCacheInvalidationHook?.();
    }

    // ─── Persistence ─────────────────────────────────────────────

    /** The agent's memory (engrams, memorize notes, the plan pointer), in .nreki/memory.sqlite. */
    get memory(): MemoryStore {
        if (!this.memoryStore) throw new Error("[NREKI] The database is not open.");
        return this.memoryStore;
    }

    getEngramsForFile(filePath: string): Map<string, StoredEngram> {
        return this.memory.engramsForFile(filePath);
    }

    upsertEngram(filePath: string, symbolName: string, astHash: string, insight: string): MemoryWrite {
        return this.memory.write({ engram: { file: filePath, symbol: symbolName, astHash, insight } });
    }

    getMemoryNote(key: MemoryKey): string | null {
        return this.memory.note(key);
    }

    /** Applies one memory change in one transaction; "saved" means it is on disk. */
    writeMemory(change: MemoryChange): MemoryWrite {
        return this.memory.write(change);
    }

    /** What this image held as memory while memory lived in it (NREKI 13.5 and earlier). Read only. */
    private legacyMemory(): LegacyMemory {
        const rows = this.db.exec("SELECT path, symbol_name, ast_hash, insight, created_at FROM engrams")[0]?.values ?? [];
        const notes: Array<readonly [MemoryKey, string]> = [];
        for (const key of MEMORY_KEYS) {
            const value = this.getMetadata(key);
            if (value !== null) notes.push([key, value]);
        }
        return {
            engrams: rows.map(([file, symbol, astHash, insight, createdAt]) => ({
                path: String(file), symbol: String(symbol), astHash: String(astHash), insight: String(insight),
                createdAt: createdAt === null || createdAt === undefined ? null : String(createdAt),
            })),
            notes,
        };
    }

    /** Directory reconciliation also flushes a pending incremental source edit. */
    saveIndexChanges(): void {
        // Refreshed stat rows are saved too: otherwise every start re-reads the
        // files whose stat moved without their content changing.
        if (this.savedChunkGeneration !== this._chunkGeneration || this.statsTouched) this.save();
    }

    /** Reconciliation saves its changes now, or in the background while another process holds
     *  the index lock: the reconciled index is served from memory meanwhile. */
    saveIndexChangesSoon(onFailure?: (error: Error) => void): void {
        if (this.savedChunkGeneration !== this._chunkGeneration || this.statsTouched) this.saveSoon(onFailure);
    }

    /**
     * Saves now when the index lock is free. Otherwise the save waits for it in the background
     * instead of blocking the event loop. Never throws: a failure, now or after that wait, goes
     * to `onFailure`, which logs it by default.
     */
    saveSoon(onFailure: (error: Error) => void = error => logger.warn(`Deferred DB save failed: ${error.message}`)): void {
        this.saveAsync().catch((error: unknown) => onFailure(error instanceof Error ? error : new Error(String(error))));
    }

    /** Longest a save blocks the event loop waiting for the index lock (close, CLI). */
    static LOCK_WAIT_MS = 15_000;
    /** Longest a background save waits for the index lock before it gives up (and is retried later). */
    static ASYNC_LOCK_WAIT_MS = 75_000;

    /** `<folder of the index>/.nreki/index-lock.sqlite` (see stateFileFor): an empty file whose SQLite lock is the index lock. */
    private indexLockFile(): string {
        return stateFileFor(this.dbPath, "index-lock");
    }

    /**
     * Takes the index lock, serializing stamp, merge, export and rename across processes: SQLite's
     * write lock (BEGIN IMMEDIATE) on an empty file. The operating system holds it for this
     * process until it is released or the process ends, so a holder that is only suspended
     * keeps it, and a holder that died frees it at once. Waits up to `waitMs`; returns null
     * while another process holds it.
     */
    private lockIndex(waitMs: number): DatabaseSync | null {
        const file = this.indexLockFile();
        const root = path.dirname(path.dirname(file));
        const unsafe = unsafeWriteTarget(root, file);
        if (unsafe) throw new Error(`not writing ${path.relative(root, file)}: ${unsafe} (NREKI never writes its own files through one)`);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        const lock = new DatabaseSync(file);
        try {
            lock.exec(`PRAGMA busy_timeout = ${Math.max(0, Math.floor(waitMs))}`);
            lock.exec("BEGIN IMMEDIATE");
            return lock;
        } catch (error) {
            lock.close();
            if (sqliteBusy(error)) return null;
            throw error;
        }
    }

    private static unlockIndex(lock: DatabaseSync): void {
        try {
            lock.exec("ROLLBACK");
        } finally {
            lock.close();
        }
    }

    private saveUnderLock(lock: DatabaseSync): void {
        try {
            this.saveLocked();
        } finally {
            NrekiDB.unlockIndex(lock);
        }
    }

    /**
     * Persist database and vector index to disk without blocking the Node.js event loop while
     * waiting on another process. Saved at once when the lock is free; otherwise the save waits
     * for it below. A failure is a rejection.
     */
    saveAsync(): Promise<void> {
        if (!this.db || this.closed || this.closing || this.dbPath === ":memory:" || this.noSaveReason !== null) return Promise.resolve();
        try {
            fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
            const lock = this.lockIndex(0);
            if (lock) {
                this.saveUnderLock(lock);
                return Promise.resolve();
            }
        } catch (error) {
            return Promise.reject(error instanceof Error ? error : new Error(String(error)));
        }
        const next = this.asyncSaveChain.then(async () => {
            if (!this.db || this.closed || this.closing || this.dbPath === ":memory:") return;
            fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
            // Waiting here blocks nothing. A save holds the lock for seconds at most: a holder still
            // there after this long is suspended or stuck, and this save is retried later.
            const until = Date.now() + NrekiDB.ASYNC_LOCK_WAIT_MS;
            for (;;) {
                const lock = this.lockIndex(0);
                if (lock) {
                    this.saveUnderLock(lock);
                    return;
                }
                if (Date.now() >= until) throw new Error(`Database is busy (index lock: ${this.indexLockFile()}).`);
                await new Promise<void>(resolve => setTimeout(resolve, 20));
                if (!this.db || this.closed || this.closing) return;
            }
        });
        this.asyncSaveChain = next.catch(() => {});
        return next;
    }

    /** Persist database and vector index to disk, waiting up to LOCK_WAIT_MS for the index lock. */
    save(): void {
        if (!this.db || this.dbPath === ":memory:" || this.noSaveReason !== null) return;
        fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
        // sql.js exports a whole image: one process at a time stamps, merges, exports and
        // renames, including two first writers with no DB on disk yet.
        const lock = this.lockIndex(NrekiDB.LOCK_WAIT_MS);
        if (!lock) throw new Error(`Database is busy (index lock: ${this.indexLockFile()}).`);
        this.saveUnderLock(lock);
    }

    /** sql.js returns a standalone image. Detach only a full, private array
     * after the synchronous write. Older runtimes and non-transferable memory
     * can always fall back to ordinary collection. */
    private static releaseImage(data: Uint8Array): void {
        try {
            const buffer = data.buffer;
            if (!(buffer instanceof ArrayBuffer) || data.constructor !== Uint8Array ||
                data.byteOffset !== 0 || data.byteLength !== buffer.byteLength) return;
            const owned: ArrayBuffer & { transfer?: (length: number) => ArrayBuffer } = buffer;
            owned.transfer?.(0);
        } catch { /* A cleanup failure must never hide a write error or prevent rename. */ }
    }

    private saveLocked(): void {
        // Phase 5 Sprint 4.8 (Furia round 26+): sql.js's Database.export()
        // calls sqlite3_finalize on every active prepared statement as a
        // side effect. Any cached Statement handle we still hold becomes
        // "Statement closed"; the next .step() throws and silently aborts
        // the surrounding watcher re-index path (engine-watcher.test.ts
        // bisect proved this is the only failure mode of the cached
        // statement refactor).
        //
        // Cheapest correct fix: free + null all of our long-lived
        // statements before export so the lazy "if (!this.X) prepare"
        // guards re-arm them on next use. The save itself runs at most
        // once per debounce window (~1 s of inactivity), so the few
        // prepare/finalize cycles this introduces are negligible vs the
        // ~50 000/engine that the caching avoided.
        if (this.noSaveReason !== null) return;
        const onDisk = this.stampOnDisk();
        if (onDisk === null && !this.imageGone()) {
            // A stat failure does not give this session permission to overwrite a peer's image.
            this.stopSaving("the index file could not be identified before saving");
            return;
        }
        if (onDisk !== null && onDisk !== this.diskStamp) {
            const merge = this.mergeMemoryFromDisk();
            if (!merge) {
                this.stopSaving("the replacement index could not be verified and must be recovered on the next open");
                return;
            }
            if (merge.equivalentSchema !== null) {
                this.cancelKeywords();
                this.peerSchema = merge.equivalentSchema;
                this.recordSavedInventory(onDisk, merge.peerId);
                return;
            }
        } else if (onDisk !== null && this.peerSchema !== null && this.savedChunkGeneration === this._chunkGeneration &&
            this.peerSchema === this.getMetadata("parser_schema_version") && !this.hasVectors()) {
            // Usage and refreshed stats stay local until an actual change warrants a new image.
            this.statsTouched = false;
            return;
        }
        this.releaseCachedStatements();
        // Reclaim large dead-page runs (e.g. after v6 -> v7 HTML chunk compaction)
        // before exporting the WASM image; header PRAGMAs are O(1).
        try {
            const free = Number(this.db.exec("PRAGMA freelist_count")[0]?.values[0]?.[0] ?? 0);
            const pages = Number(this.db.exec("PRAGMA page_count")[0]?.values[0]?.[0] ?? 0);
            if (free >= 256 && free * 4 >= pages) this.db.run("VACUUM");
        } catch { /* best-effort compaction */ }
        // Persist a fresh generation alongside changed rows. Unlike the RAM
        // chunk counter this survives reopens and cannot collide across writers.
        if (this.projectRoot && (this.peerSchema !== null || this.savedChunkGeneration !== this._chunkGeneration ||
            (this.keywordRequested && !this.getMetadata("keyword_generation")))) {
            this.setMetadata("keyword_generation", crypto.randomUUID());
        }
        const data = this.db.export(); // written as is: no Buffer copy of the whole image
        // Random suffix prevents collision between concurrent
        // MCP processes (Cursor + Claude Code terminal) writing the same DB.
        const tmpDb = `${this.dbPath}.${crypto.randomBytes(4).toString("hex")}.tmp`;
        // `wx`: never through a link planted at the temporary's name. The rename
        // replaces a link at .nreki.db itself; it does not follow it.
        try {
            writeExclusiveTemp(tmpDb, data);
        } finally {
            NrekiDB.releaseImage(data);
        }
        renameOverOrDiscard(tmpDb, this.dbPath);
        this.peerSchema = null;
        if (this.savedChunkGeneration !== this._chunkGeneration) this.cancelKeywords();
        this.recordSavedInventory(this.stampOnDisk(), this.getMetadata("index_prune_id"));
        this.scheduleKeywords();
    }

    private recordSavedInventory(stamp: string | null, pruneId: string | null): void {
        this.diskStamp = stamp;
        this.diskPruneId = pruneId;
        this.removedSinceSave.clear();
        this.writtenSinceSave.clear();
        this.savedChunkGeneration = this._chunkGeneration;
        this.statsTouched = false;
    }

    /**
     * Free and null every cached prepared statement. Safe to call
     * multiple times. Used by save() (before export, which would
     * invalidate them anyway) and by close() (before db.close()).
     */
    private releaseCachedStatements(): void {
        const freeIfSet = (s: SqlJsStatement | null): null => {
            if (s) { try { s.free(); } catch { /* best-effort on corrupt handle */ } }
            return null;
        };
        this.usageStmt                     = freeIfSet(this.usageStmt);
        this.insertChunkStmt               = freeIfSet(this.insertChunkStmt);
        this.lastInsertRowidStmt           = freeIfSet(this.lastInsertRowidStmt);
        this.upsertFileStmt                = freeIfSet(this.upsertFileStmt);
        this.clearChunksDeleteSymbolIoStmt = freeIfSet(this.clearChunksDeleteSymbolIoStmt);
        this.clearChunksDeleteChunksStmt   = freeIfSet(this.clearChunksDeleteChunksStmt);
        this.clearChunksDeleteFilesStmt    = freeIfSet(this.clearChunksDeleteFilesStmt);
    }

    // ─── File Operations ─────────────────────────────────────────

    /** Enumerate persisted file records, including files without chunks. */
    getIndexedPaths(): string[] {
        const stmt = this.db.prepare("SELECT path FROM files");
        const paths: string[] = [];
        try {
            while (stmt.step()) paths.push(String(stmt.get()[0]));
        } finally {
            stmt.free();
        }
        return paths;
    }

    /**
     * Each indexed file's content hash, given only while the file's stat proves it unchanged
     * since it was hashed (the rule of fileUnchangedByStat): a rewrite that keeps size and
     * mtime still moves the change time, and that file must be read again.
     */
    unchangedHashes(): (file: string, stat: fs.Stats) => string | undefined {
        const rows = new Map<string, Omit<FileRevision, "indexedAt">>();
        const stmt = this.db.prepare("SELECT path, hash, mtime_ms, size, stat_key FROM files WHERE hash != '' AND stat_key != ''");
        try {
            while (stmt.step()) {
                const [file, hash, mtime, size, statKey] = stmt.get();
                rows.set(String(file), { hash: String(hash), mtime: Number(mtime), size: Number(size), statKey: String(statKey) });
            }
        } finally {
            stmt.free();
        }
        return (file, stat) => {
            const row = rows.get(file);
            return row && row.statKey === statKeyOf(stat) && row.size === stat.size && row.mtime > 0 &&
                Math.abs(row.mtime - stat.mtimeMs) < 1 ? row.hash : undefined;
        };
    }

    /** Rows of the same file under another spelling (ASCII case; case-insensitive file systems only). */
    pathsSpelledOtherwise(filePath: string): string[] {
        const stmt = this.db.prepare("SELECT path FROM files WHERE lower(path) = lower(?) AND path != ?");
        const paths: string[] = [];
        try {
            stmt.bind([filePath, filePath]);
            while (stmt.step()) paths.push(String(stmt.get()[0]));
        } finally {
            stmt.free();
        }
        return paths;
    }

    /**
     * Fast warm-reconciliation skip: the row has a hash and a stat key, and mtime,
     * size and the key (change time + file identity, see engine/indexer.ts) all match
     * disk. mtime alone can be set back by any tool; the change time cannot.
     */
    fileUnchangedByStat(filePath: string, mtimeMs: number, size: number, statKey: string): boolean {
        if (!(mtimeMs > 0) || size < 0 || statKey === "") return false;
        const stmt = this.db.prepare("SELECT hash, mtime_ms, size, stat_key FROM files WHERE path = ?");
        try {
            stmt.bind([filePath]);
            if (stmt.step()) {
                const row = stmt.getAsObject() as { hash: string; mtime_ms: number; size: number; stat_key: string };
                return Boolean(row.hash) && row.stat_key === statKey && row.size === size && row.mtime_ms > 0 && Math.abs(row.mtime_ms - mtimeMs) < 1;
            }
            return false;
        } finally {
            stmt.free();
        }
    }

    /** Records the stat of a file that was re-read and found unchanged. */
    touchFileStat(filePath: string, mtimeMs: number, size: number, statKey: string = ""): void {
        if (!(mtimeMs > 0) || size < 0) return;
        this.db.run(
            "UPDATE files SET mtime_ms = ?, size = ?, stat_key = ? WHERE path = ? AND (mtime_ms != ? OR size != ? OR stat_key != ?)",
            [mtimeMs, size, statKey, filePath, mtimeMs, size, statKey],
        );
        if (this.db.getRowsModified() > 0) this.statsTouched = true;
    }

    fileNeedsUpdate(filePath: string, content: string): boolean {
        // SELECT intentionally NOT cached (see clearChunks comment for
        // the staleness pattern observed under cached SELECTs in the
        // watcher bootstrap-then-re-index flow).
        const newHash = crypto.createHash("sha256").update(content).digest("hex");
        const stmt = this.db.prepare("SELECT hash FROM files WHERE path = ?");
        try {
            stmt.bind([filePath]);
            if (stmt.step()) {
                const row = stmt.getAsObject() as { hash: string };
                return row.hash !== newHash;
            }
            return true;
        } finally {
            stmt.free();
        }
    }

    hashContent(content: string): string {
        return crypto.createHash("sha256").update(content).digest("hex");
    }

    upsertFile(filePath: string, hash: string, mtimeMs: number = 0, size: number = -1, statKey: string = ""): void {
        if (!this.upsertFileStmt) {
            this.upsertFileStmt = this.db.prepare(
                "INSERT OR REPLACE INTO files (path, hash, mtime_ms, size, stat_key, indexed_at) VALUES (?, ?, ?, ?, ?, datetime('now'))",
            );
        }
        const stmt = this.upsertFileStmt;
        stmt.reset();
        stmt.bind([filePath, hash, mtimeMs, size, statKey]);
        stmt.step();
        this._chunkGeneration++;
        this._hasIndexedFiles = true;
        this.writtenSinceSave.add(filePath);
        this.removedSinceSave.delete(filePath);
    }

    clearChunks(filePath: string): void {
        // SELECT statement intentionally NOT cached: the bisect on
        // engine-watcher.test.ts showed that caching a SELECT that
        // alternates between "row present" and "row absent" between
        // calls exposes a sql.js cursor staleness pattern in the
        // watcher's bootstrap-then-re-index flow. Cost: one
        // prepare/finalize cycle per dirty file -- dominated by the
        // ~5 INSERT cycles per chunk per file anyway.
        const stmt = this.db.prepare("SELECT id FROM chunks WHERE path = ?");
        const ids: number[] = [];
        try {
            stmt.bind([filePath]);
            while (stmt.step()) {
                const row = stmt.getAsObject() as { id: number };
                ids.push(row.id);
            }
        } finally {
            stmt.free();
        }

        if (ids.length > 0) {
            // Only a stored vector can be orphaned by removing its chunk.
            if (this.hasVectors()) {
                const removed = this.chunkVectorHashes(this.db, filePath);
                const pending = this.deadVectorCandidates.get(filePath);
                if (pending) for (const hash of removed) pending.add(hash);
                else if (removed.size) this.deadVectorCandidates.set(filePath, removed);
            }
            this._chunkGeneration++;
            this.deleteKeywords(ids);
            if (this.rawIdentsLoaded) this.rawIdentsByFile.delete(filePath);

            // DELETE statements safe to cache -- no result-set staleness.
            if (!this.clearChunksDeleteSymbolIoStmt) {
                this.clearChunksDeleteSymbolIoStmt = this.db.prepare(
                    "DELETE FROM symbol_io WHERE chunk_id IN (SELECT id FROM chunks WHERE path = ?)",
                );
            }
            const delSymbol = this.clearChunksDeleteSymbolIoStmt;
            delSymbol.reset();
            delSymbol.bind([filePath]);
            delSymbol.step();

            if (!this.clearChunksDeleteChunksStmt) {
                this.clearChunksDeleteChunksStmt = this.db.prepare(
                    "DELETE FROM chunks WHERE path = ?",
                );
            }
            const delChunks = this.clearChunksDeleteChunksStmt;
            delChunks.reset();
            delChunks.bind([filePath]);
            delChunks.step();
        }
        // PATCH-6: Also remove from files table so fileNeedsUpdate() doesn't
        // skip re-indexing when the file is recreated with the same content.
        if (!this.clearChunksDeleteFilesStmt) {
            this.clearChunksDeleteFilesStmt = this.db.prepare(
                "DELETE FROM files WHERE path = ?",
            );
        }
        const delFiles = this.clearChunksDeleteFilesStmt;
        delFiles.reset();
        delFiles.bind([filePath]);
        delFiles.step();
        const hadFile = this.db.getRowsModified() > 0;
        if (ids.length === 0 && hadFile) this._chunkGeneration++;
        if (hadFile || ids.length) {
            this.removedSinceSave.add(filePath);
            this.writtenSinceSave.delete(filePath);
            this.fastGrepCacheInvalidationHook?.(filePath);
        }
        this._hasIndexedFiles = false;
    }

    // ─── Chunk Operations ────────────────────────────────────────

    insertChunk(
        filePath: string,
        shorthand: string,
        rawCode: string,
        nodeType: string,
        startLine: number,
        endLine: number,
        startIndex: number = 0,
        endIndex: number = 0,
        symbolName: string = "",
        contextComment: string = "",
        qualifiedName: string = "",
    ): number {
        if (!this.insertChunkStmt) {
            this.insertChunkStmt = this.db.prepare(
                `INSERT INTO chunks (path, shorthand, raw_code, node_type, start_line, end_line, start_index, end_index, symbol_name, context_comment, qualified_name)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            );
        }
        const insStmt = this.insertChunkStmt;
        insStmt.reset();
        insStmt.bind([filePath, shorthand, rawCode, nodeType, startLine, endLine, startIndex, endIndex, symbolName, contextComment, qualifiedName]);
        insStmt.step();

        if (!this.lastInsertRowidStmt) {
            this.lastInsertRowidStmt = this.db.prepare(
                "SELECT last_insert_rowid() AS id",
            );
        }
        const ridStmt = this.lastInsertRowidStmt;
        ridStmt.reset();
        ridStmt.step();
        const rowid = (ridStmt.getAsObject() as { id: number }).id;
        this._chunkGeneration++;

        if (this.kwIndexLoaded) {
            try {
                this.kwIndex.insert(
                    rowid,
                    this.keywordHeader(filePath, shorthand, symbolName, contextComment),
                    filePath,
                    this.keywordPassages(rawCode, nodeType),
                );
            } catch (err) {
                this.forgetKeywords();
                throw err;
            }
        }
        this.addRawIdents(filePath, rawCode);
        return rowid;
    }

    insertChunksBatch(
        chunks: Array<{
            path: string;
            shorthand: string;
            rawCode: string;
            nodeType: string;
            startLine: number;
            endLine: number;
            startIndex?: number;
            endIndex?: number;
            symbolName?: string;
            contextComment?: string;
            qualifiedName?: string;
            aliases?: string[];
        }>
    ): number[] {
        this.db.run("BEGIN TRANSACTION");
        // Track inserted IDs so we can purge RAM indexes on rollback.
        // Without this, SQLite rows are reverted but kwIndex retains
        // phantom entries that crash the result hydrator.
        const insertedIds: number[] = [];
        try {
            for (const chunk of chunks) {
                const id = this.insertChunk(
                    chunk.path,
                    chunk.shorthand,
                    chunk.rawCode,
                    chunk.nodeType,
                    chunk.startLine,
                    chunk.endLine,
                    chunk.startIndex ?? 0,
                    chunk.endIndex ?? 0,
                    chunk.symbolName ?? "",
                    chunk.contextComment ?? "",
                    chunk.qualifiedName ?? "",
                );
                insertedIds.push(id);
                for (const alias of chunk.aliases ?? []) {
                    this.db.run("INSERT INTO chunk_aliases (alias, chunk_id) VALUES (?, ?)", [alias, id]);
                }
            }
            this.db.run("COMMIT");
            return insertedIds;
        } catch (err) {
            // Purge phantom entries from in-memory indexes
            this.deleteKeywords(insertedIds);
            // SQLite undoes the batch by itself when it runs out of memory, and then there is nothing to roll back.
            try { this.db.run("ROLLBACK"); } catch { /* the caller needs the first error */ }
            throw err;
        }
    }

    // ─── Path Boosting ────────────────────────────────────────────

    // ─── Dense vectors (opt-in Voyage; see search/vector-index.ts) ───

    get chunkGeneration(): number {
        return this._chunkGeneration;
    }

    /** Every chunk with the fields its embedding text is built from. */
    getEmbeddingSources(): EmbeddingSource[] {
        const out: EmbeddingSource[] = [];
        const stmt = this.db.prepare(
            "SELECT id, path, raw_code, node_type, symbol_name, context_comment FROM chunks ORDER BY id",
        );
        try {
            while (stmt.step()) out.push(stmt.getAsObject() as unknown as EmbeddingSource);
        } finally {
            stmt.free();
        }
        return out;
    }

    /** Vector hashes of the chunks in `db`, or only of `file`'s: the embedding text starts
     *  with the path, so only chunks of the same file can share a hash. */
    private chunkVectorHashes(db: SqlJsDatabase, file?: string): Set<string> {
        const hashes = new Set<string>();
        const select = "SELECT path, raw_code, node_type, context_comment FROM chunks" + (file === undefined ? "" : " WHERE path = ?");
        const stmt = db.prepare(select);
        const root = this.projectRoot ?? path.dirname(path.resolve(this.dbPath));
        try {
            if (file !== undefined) stmt.bind([file]);
            while (stmt.step()) {
                const [chunkPath, code, kind, comment] = stmt.get();
                const input = embeddingInput(root, { path: String(chunkPath), raw_code: String(code),
                    node_type: String(kind), context_comment: String(comment) });
                if ("text" in input) hashes.add(embeddingHash(input.text));
            }
        } finally { stmt.free(); }
        return hashes;
    }

    private hasVectors(): boolean {
        return this.db.exec("SELECT 1 FROM embeddings LIMIT 1").length > 0;
    }

    /**
     * Which of the saved `revisions` of `file` its bytes on disk are now, or -1: the stat
     * recorded with a revision proves it without a read (as fileUnchangedByStat does),
     * otherwise the content hash decides.
     */
    private revisionOnDisk(file: string, revisions: ReadonlyArray<FileRevision | undefined>): number {
        let stat: fs.Stats;
        try { stat = fs.statSync(file); } catch { return -1; }
        const key = statKeyOf(stat);
        const byStat = revisions.findIndex(r => r !== undefined && r.hash !== "" && r.statKey !== "" &&
            r.statKey === key && r.size === stat.size && Math.abs(r.mtime - stat.mtimeMs) < 1);
        if (byStat >= 0) return byStat;
        let hash: string;
        try { hash = this.hashContent(readSource(file)); } catch { return -1; }
        return revisions.findIndex(r => r !== undefined && r.hash === hash);
    }

    /** Keeps `file`'s rows, but never as current: the next read or reconciliation re-indexes it. */
    private invalidateFile(file: string): void {
        this.db.run("UPDATE files SET hash = '', mtime_ms = 0, stat_key = '' WHERE path = ?", [file]);
        this.writtenSinceSave.add(file);
        this.statsTouched = true;
    }

    private restrictEmbeddings(hashes: ReadonlySet<string>): void {
        this.db.run("CREATE TEMP TABLE IF NOT EXISTS nreki_live_vectors (hash TEXT PRIMARY KEY) WITHOUT ROWID");
        this.db.run("DELETE FROM nreki_live_vectors");
        const insert = this.db.prepare("INSERT INTO nreki_live_vectors VALUES (?)");
        try {
            for (const hash of hashes) insert.run([hash]);
            this.db.run("DELETE FROM embeddings WHERE text_hash NOT IN (SELECT hash FROM nreki_live_vectors)");
        } finally {
            insert.free();
            this.db.run("DROP TABLE nreki_live_vectors");
        }
    }

    removeInventoryFile(file: string): void {
        if (!this.removedSinceSave.size || this.getMetadata("index_prune_pending") !== "1") {
            this.setMetadata("index_prune_id", crypto.randomUUID());
            this.setMetadata("index_prune_pending", "1");
        }
        this.removedSinceSave.add(file);
        this.writtenSinceSave.delete(file);
        this.clearChunks(file);
    }

    /** A checkpoint saved during an interrupted reconciliation still needs its offline sweep. */
    finishInventoryRemoval(): void {
        if (this.getMetadata("index_prune_pending") !== "1") return;
        if (this.hasVectors()) this.restrictEmbeddings(this.chunkVectorHashes(this.db));
        this.deadVectorCandidates.clear(); // the sweep covered them
        this.setMetadata("index_prune_pending", "0");
        this.statsTouched = true;
    }

    /** Reconcile files once, tracking whether the peer already has the result
     *  and which vector hashes the merged image no longer uses. */
    private mergeEmbeddingInventory(other: SqlJsDatabase): InventoryMerge {
        const id = other.exec("SELECT value FROM metadata WHERE key = 'index_prune_id'")[0]?.values[0]?.[0];
        const peerId = typeof id === "string" ? id : null;
        const text = (value: unknown) => (value === null || value === undefined ? "" : String(value));
        const files = (db: SqlJsDatabase) => new Map<string, FileRevision>(
            (db.exec("SELECT path,hash,mtime_ms,size,stat_key,indexed_at FROM files")[0]?.values ?? [])
                .map(([file, hash, mtime, size, statKey, at]) => [String(file),
                    { hash: text(hash), mtime: Number(mtime), size: Number(size), statKey: text(statKey), indexedAt: text(at) }]));
        const peerPaths = files(other);
        const localPaths = files(this.db);
        const filters = this.inventoryRoots.map(root => new ProjectFilter(root, this.ignorePaths));
        // "unknown": this process may not read the path, so neither its removal nor a
        // peer's version of it can be verified; its rows are left as they are.
        const access = (file: string): "admitted" | "excluded" | "unknown" => {
            if (!filters.length) return "admitted";
            let stat: fs.Stats | undefined;
            try {
                stat = fs.lstatSync(file, { throwIfNoEntry: false });
            } catch (error) {
                if (isPermissionError(error)) return "unknown";
                throw error;
            }
            if (!stat?.isFile()) return "excluded";
            if (filters.some(filter => filter.allowsPath(file, false))) return "admitted";
            return filters.some(filter => filter.isUnreadable(file)) ? "unknown" : "excluded";
        };
        const peerPurged = Boolean(peerId && peerId !== this.diskPruneId);
        let sameFiles = true;
        // Never resurrect a file (or its vectors) that is absent from the peer's saved
        // inventory and either no longer exists on disk / fails ProjectFilter, or pre-dated a purge.
        for (const file of localPaths.keys()) {
            if (peerPaths.has(file)) continue;
            if (access(file) === "excluded" || (peerPurged && !this.writtenSinceSave.has(file))) {
                this.clearChunks(file);
            } else sameFiles = false;
        }
        if (peerPurged && this.getMetadata("index_prune_id") === this.diskPruneId && peerId) {
            this.setMetadata("index_prune_id", peerId);
        }
        const vectors = other.exec("SELECT 1 FROM embeddings LIMIT 1").length > 0 || this.hasVectors();
        const dead = new Set<string>();
        // A file's rows here are final once the loop below has decided it.
        const liveHashes = new Map<string, Set<string>>();
        const liveOf = (file: string): Set<string> => {
            let live = liveHashes.get(file);
            if (!live) {
                live = this.chunkVectorHashes(this.db, file);
                liveHashes.set(file, live);
            }
            return live;
        };
        // Chunk ids are connection-local, so importing the raw ids would corrupt aliases and IO.
        for (const [file, peer] of peerPaths) {
            const local = localPaths.get(file);
            if (!peer.hash) sameFiles = false;
            if (local?.hash === peer.hash) continue;
            let adopt = false;
            let current = true;
            if (access(file) === "admitted") {
                // Different revisions (or only the peer has one, or this process removed it):
                // the one matching the file on disk now is current, whoever indexed it.
                const onDisk = this.revisionOnDisk(file, [peer, local]);
                if (onDisk === 0) adopt = true;
                else if (onDisk !== 1 && !this.removedSinceSave.has(file)) {
                    // Both are behind the disk: keep the newer one, flagged for re-indexing.
                    adopt = !local || peer.indexedAt > local.indexedAt;
                    current = false;
                }
            }
            if (!adopt || !current) sameFiles = false;
            if (adopt) {
                if (local) this.clearChunks(file);
                this.importPeerFile(other, file, current);
            } else if (vectors) {
                // The peer's revision stays out of this image, and so do its vectors.
                const live = liveOf(file);
                for (const hash of this.chunkVectorHashes(other, file)) if (!live.has(hash)) dead.add(hash);
            }
            if (!current) {
                this.invalidateFile(file);
                if (!adopt) this.onPeerFile?.(file, false, false);
            }
        }
        if (vectors) {
            for (const [file, removed] of this.deadVectorCandidates) {
                const live = liveOf(file);
                for (const hash of removed) if (!live.has(hash)) dead.add(hash);
            }
        }
        // Equal hashes cover rows only for files actually in the inventory. Direct
        // DB callers may insert chunks without first registering their paths.
        const schema = this.getMetadata("parser_schema_version");
        const uncovered = "SELECT 1 FROM chunks WHERE path NOT IN (SELECT path FROM files) LIMIT 1";
        const equivalent = sameFiles && !vectors && schema &&
            other.exec("SELECT value FROM metadata WHERE key = 'parser_schema_version'")[0]?.values[0]?.[0] === schema &&
            !this.db.exec(uncovered).length && !other.exec(uncovered).length;
        return { dead, peerId, equivalentSchema: equivalent ? schema : null };
    }

    private importPeerFile(other: SqlJsDatabase, file: string, current: boolean): void {
        const row = other.exec("SELECT path,hash,mtime_ms,size,stat_key,indexed_at FROM files WHERE path = ?", [file])[0].values[0];
        this.db.run("INSERT INTO files (path,hash,mtime_ms,size,stat_key,indexed_at) VALUES (?,?,?,?,?,?)", row);
        const chunks = other.prepare("SELECT id,path,shorthand,raw_code,node_type,start_line,end_line,start_index,end_index,symbol_name,context_comment,qualified_name FROM chunks WHERE path = ? ORDER BY id");
        try {
            chunks.bind([file]);
            while (chunks.step()) {
                const [id, ...fields] = chunks.get();
                this.db.run("INSERT INTO chunks (path,shorthand,raw_code,node_type,start_line,end_line,start_index,end_index,symbol_name,context_comment,qualified_name) VALUES (?,?,?,?,?,?,?,?,?,?,?)", fields);
                const newId = this.db.exec("SELECT last_insert_rowid()")[0].values[0][0];
                for (const [alias] of other.exec("SELECT alias FROM chunk_aliases WHERE chunk_id = ?", [id])[0]?.values ?? []) {
                    this.db.run("INSERT INTO chunk_aliases (alias,chunk_id) VALUES (?,?)", [alias, newId]);
                }
                for (const [kind, type] of other.exec("SELECT io_type,type_name FROM symbol_io WHERE chunk_id = ?", [id])[0]?.values ?? []) {
                    this.db.run("INSERT INTO symbol_io (chunk_id,io_type,type_name) VALUES (?,?,?)", [newId, kind, type]);
                }
            }
        } finally { chunks.free(); }
        this._chunkGeneration++;
        this._hasIndexedFiles = true;
        this.kwIndexLoaded = false;
        this.rawIdentsLoaded = false;
        this.onPeerFile?.(file, true, current);
    }

    getEmbeddingHashes(model: string): Set<string> {
        const out = new Set<string>();
        const stmt = this.db.prepare("SELECT text_hash FROM embeddings WHERE model = ?");
        try {
            stmt.bind([model]);
            while (stmt.step()) out.add((stmt.getAsObject() as { text_hash: string }).text_hash);
        } finally {
            stmt.free();
        }
        return out;
    }

    getEmbeddings(model: string): Map<string, Int8Array> {
        const out = new Map<string, Int8Array>();
        const stmt = this.db.prepare("SELECT text_hash, vec FROM embeddings WHERE model = ?");
        try {
            stmt.bind([model]);
            while (stmt.step()) {
                const row = stmt.getAsObject() as { text_hash: string; vec: Uint8Array };
                out.set(row.text_hash, new Int8Array(row.vec.buffer, row.vec.byteOffset, row.vec.byteLength));
            }
        } finally {
            stmt.free();
        }
        return out;
    }

    putEmbeddings(model: string, rows: ReadonlyArray<{ hash: string; vec: Int8Array }>): void {
        if (rows.length === 0) return;
        this.db.run("BEGIN TRANSACTION");
        const stmt = this.db.prepare("INSERT OR REPLACE INTO embeddings (text_hash, model, dim, vec) VALUES (?, ?, ?, ?)");
        try {
            for (const { hash, vec } of rows) {
                stmt.reset();
                stmt.bind([hash, model, vec.length, new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength)]);
                stmt.step();
            }
            this.db.run("COMMIT");
        } catch (err) {
            this.db.run("ROLLBACK");
            throw err;
        } finally {
            stmt.free();
        }
    }

    /** Drop vectors no current chunk uses. Returns how many were removed. */
    pruneEmbeddings(model: string, keep: ReadonlySet<string>): number {
        const stale = [...this.getEmbeddingHashes(model)].filter(h => !keep.has(h));
        if (stale.length === 0) return 0;
        this.db.run("BEGIN TRANSACTION");
        const stmt = this.db.prepare("DELETE FROM embeddings WHERE text_hash = ? AND model = ?");
        try {
            for (const h of stale) {
                stmt.reset();
                stmt.bind([h, model]);
                stmt.step();
            }
            this.db.run("COMMIT");
        } catch (err) {
            this.db.run("ROLLBACK");
            throw err;
        } finally {
            stmt.free();
        }
        return stale.length;
    }

    /** Candidate names whose two or more distinct BM25 terms all occur in the query. */
    matchingSymbolIds(query: string, candidates: ReadonlyArray<Pick<HybridSearchResult, "id" | "symbol_name">>): Set<number> {
        const queryTerms = new Set(this.kwIndex.tokenize(query, true));
        const matches = new Set<number>();
        for (const candidate of candidates) {
            const name = candidate.symbol_name;
            if (new Set(this.kwIndex.tokenize(name)).size < 2) continue;
            // Words ignored by BM25 can distinguish names such as creditsBeforeTax and creditsAfterTax.
            if (this.kwIndex.tokenize(name, true).every(term => queryTerms.has(term))) matches.add(candidate.id);
        }
        return matches;
    }

    /** Path prior (src/ up, tests/scripts/docs down) for rankings built outside BM25. */
    pathBoost(filePath: string, nodeType: string = ""): number {
        return this.getPathBoost(filePath, nodeType);
    }

    /** Lexical terms and ranking use project-relative paths for files in this workspace. */
    private searchPath(filePath: string): string {
        if (!this.projectRoot || !path.isAbsolute(filePath)) return filePath;
        const relative = path.relative(this.projectRoot, filePath);
        if (relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) return filePath;
        return relative;
    }

    /**
     * Apply path-based weighting: boost src/, penalize scripts/tests/docs/node_modules/.
     * Matched against the path RELATIVE to the project root: on the absolute path a
     * root such as ~/test/app or D:/docs/app put every file in the same bucket.
     */
    private getPathBoost(filePath: string, nodeType: string = ""): number {
        const normalized = "/" + this.searchPath(filePath).replace(/\\/g, "/").toLowerCase();
        let boost = 1.0;
        if (normalized.includes("/node_modules/")) boost = 0.2;
        else if (normalized.includes("/dist/") || normalized.includes("/build/")) boost = 0.35;
        else if (
            normalized.includes("/scripts/") ||
            normalized.includes("/benchmarks/") ||
            normalized.includes("/bench/") ||
            normalized.includes("/docs/") ||
            normalized.includes("/examples/")
        ) boost = 0.4;
        else if (
            normalized.includes("/test") ||
            normalized.includes("/__test") ||
            /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(normalized) ||
            /\/(?:verify|check|eval|benchmark)\.[cm]?[jt]sx?$/.test(normalized)
        ) boost = 0.5;
        else if (normalized.includes("/src/")) boost = 1.35;
        else if (normalized.includes("/lib/") || normalized.includes("/core/")) boost = 1.2;

        if (nodeType === "top_level") boost *= 0.85;
        else if (nodeType === "class" || nodeType === "element" || nodeType === "html_anchor") boost *= 0.9;
        return boost;
    }

    // ─── Batch Helpers ─────────────────────────────────────────────

    /**
     * Batch-fetch full chunk data for an array of chunk IDs. Single SQL query.
     * Used by all search methods to hydrate final results without N+1 queries.
     */
    private fetchChunksBatch(ids: number[], verified?: ReadonlyMap<number, string>): Map<number, ChunkRecord> {
        const result = new Map<number, ChunkRecord>();
        if (ids.length === 0) return result;
        const placeholders = ids.map(() => "?").join(",");
        // Keep SQLite's row selection and order. Skip only the body when every
        // requested id has already been verified against this revision.
        const bodies = verified && ids.every(id => verified.has(id)) ? verified : undefined;
        const codeColumn = bodies ? "NULL AS raw_code" : "raw_code";
        const stmt = this.db.prepare(
            `SELECT id, path, shorthand, ${codeColumn}, node_type, start_line, end_line, start_index, end_index, symbol_name, qualified_name
             FROM chunks WHERE id IN (${placeholders})`,
        );
        try {
            stmt.bind(ids);
            while (stmt.step()) {
                // sql.js getAsObject decodes all column names on every row.
                const [id, file, shorthand, code, type, start, end, from, to, symbol, qualified] = stmt.get();
                result.set(id as number, {
                    id: id as number, path: file as string, shorthand: shorthand as string,
                    raw_code: bodies?.get(id as number) ?? (code as string),
                    node_type: type as string, start_line: start as number, end_line: end as number,
                    start_index: (from as number) ?? 0, end_index: (to as number) ?? 0,
                    symbol_name: (symbol as string) ?? "", qualified_name: (qualified as string) ?? "",
                });
            }
        } finally {
            stmt.free();
        }
        return result;
    }

    // ─── Search Operations ───────────────────────────────────────

    /** Local to one request. Avoid a second scan of the SQLite chunks table for each scoped query. */
    chunkScope(acceptsPath: (file: string) => boolean): (id: number) => boolean {
        this.ensureKeywordIndex();
        const paths = new Map<string, boolean>();
        return id => {
            const file = this.kwIndex.pathOf(id);
            if (file === undefined) return false;
            let allowed = paths.get(file);
            if (allowed === undefined) {
                allowed = acceptsPath(file);
                paths.set(file, allowed);
            }
            return allowed;
        };
    }

    /**
     * Keyword-only search using BM25 (v11.0.0: only retrieval mode post-amputation).
     * Uses the in-memory KeywordIndex with path boosting.
     */
    searchKeywordOnly(
        queryText: string,
        limit: number = 10,
        phraseText: string = queryText,
        accepts?: (id: number) => boolean,
    ): HybridSearchResult[] {
        this.ensureKeywordIndex();
        const kwResults = this.kwIndex.search(queryText, Math.max(limit * 4, 40), accepts);
        if (kwResults.length === 0) return [];

        const chunkMap = this.fetchChunksBatch(kwResults.map(r => r.rowid));
        const results: HybridSearchResult[] = [];

        for (const { rowid, score } of kwResults) {
            const row = chunkMap.get(rowid);
            if (row) {
                const boostedScore = score * this.getPathBoost(row.path, row.node_type);
                results.push({
                    id: row.id, path: row.path, shorthand: row.shorthand,
                    raw_code: row.raw_code, node_type: row.node_type,
                    start_line: row.start_line, end_line: row.end_line,
                    start_index: row.start_index, end_index: row.end_index,
                    symbol_name: row.symbol_name,
                    qualified_name: row.qualified_name ?? "",
                    rrf_score: boostedScore,
                });
            }
        }

        results.sort((a, b) => b.rrf_score - a.rrf_score);
        // Check only the strongest candidates for a short, literal multiword label.
        const phrase = phraseText.trim();
        if (phrase.length <= 120 && /^[\p{L}\p{N}]+(?:\s+[\p{L}\p{N}]+){1,9}$/u.test(phrase) &&
            new Set(this.kwIndex.tokenize(phrase)).size >= 2) {
            const words = phrase.split(/\s+/).join("\\s+");
            const exact = new RegExp("(?<![\\p{L}\\p{N}_])" + words + "(?![\\p{L}\\p{N}_])", "iu");
            const visible = new RegExp(">\\s*" + words + "\\s*<|(?:aria-label|placeholder|title)\\s*=\\s*[\"']" +
                words + "[\"']|>\\s*\\{[^{}<>]{0,180}[\"']" + words + "[\"'][^{}<>]{0,180}\\}\\s*<", "iu");
            for (const row of results.slice(0, 40)) {
                if (exact.test(row.raw_code)) {
                    const isMarkup = /\.(?:html?|[jt]sx|vue|svelte)$/i.test(row.path);
                    row.rrf_score *= isMarkup && visible.test(row.raw_code) ? 1.65 : 1.30;
                }
            }
            results.sort((a, b) => b.rrf_score - a.rrf_score);
        }
        return results.slice(0, limit);
    }

    /** Share the verified exact-search bodies with BM25 without caching result rows. */
    private passageBodies(ids: number[]): Map<number, string> | undefined {
        const checked = this.verifiedSlots;
        if (!checked || checked.generation !== this._chunkGeneration) return;
        const cache = checked.cache.deref();
        if (!cache || cache.version !== checked.version) return;
        const { chunkIds, rawCodes } = cache;
        const bodies = new Map<number, string>();
        for (const id of ids) {
            let lo = 0, hi = chunkIds.length;
            while (lo < hi) {
                const mid = (lo + hi) >>> 1;
                if (chunkIds[mid] < id) lo = mid + 1;
                else hi = mid;
            }
            if (chunkIds[lo] !== id) return;
            bodies.set(id, rawCodes[lo]);
        }
        return bodies;
    }

    /** The passages of long functions that match best, each on its own (context with `terms`). */
    searchPassages(
        queryText: string, limit: number, accepts: (id: number) => boolean,
        bestByFile?: Map<string, number>,
    ): Array<{ row: ChunkRecord; passage: number; score: number }> {
        this.ensureKeywordIndex();
        const found = this.kwIndex.searchPassages(queryText, limit * 2, accepts, bestByFile);
        const ids = [...new Set(found.map(hit => hit.rowid))];
        const rows = this.fetchChunksBatch(ids, this.passageBodies(ids));
        return found.flatMap(({ rowid, passage, score }) => {
            const row = rows.get(rowid);
            return row ? [{ row, passage, score: score * this.getPathBoost(row.path, row.node_type) }] : [];
        }).sort((a, b) => b.score - a.score).slice(0, limit);
    }

    /** Chunks whose code holds `text` in any ASCII case and `matches`, with how many there are; none beyond `limit`. */
    chunksContaining(
        text: string, limit: number, accepts: (id: number) => boolean, matches: (code: string) => boolean,
    ): { rows: ChunkRecord[]; total: number } {
        const ids = (this.db.exec("SELECT id, raw_code FROM chunks WHERE instr(lower(raw_code), lower(?)) > 0", [text])[0]?.values ?? [])
            .filter(([id, code]) => accepts(Number(id)) && matches(String(code))).map(([id]) => Number(id));
        return this.chunksForHits(ids, limit);
    }

    /** Both exact scans use the same cutoff and SQL row order. */
    chunksForHits(ids: number[], limit: number, verified?: ReadonlyMap<number, string>): {
        rows: ChunkRecord[]; total: number; beyond?: { count: number; files: string[] };
    } {
        // Many matching rows can still be in very few files. Both scans have
        // already checked these ids. Preserve the cutoff without fetching any bodies.
        if (ids.length > limit && process.env.NREKI_EXP_CONTEXT_LIST === "1") {
            return { rows: [], total: ids.length, beyond: this.kwIndex.filesOf(ids) };
        }
        return { rows: ids.length > limit ? [] : [...this.fetchChunksBatch(ids, verified).values()], total: ids.length };
    }

    /** Check the entire id -> body mapping once per pair of DB/slot revisions.
     * Counts alone can conceal a replacement or an incomplete peer merge.
     * Collect NUL slots so SQLite searches the full value even when a binding
     * exposes only the prefix. The JS matcher still sees the same body as SQL.
     */
    *matchesChunkSlots(cache: FastGrepRAMCache, nulIds: number[]): Generator<void, boolean, void> {
        this.verifiedSlots = undefined;
        const { chunkIds: ids, rawCodes: texts, version } = cache;
        const generation = this.chunkGeneration;
        if (ids.length !== texts.length) return false;
        // Never keep an open statement across turns. A concurrent save finalizes it.
        let i = 0, last = 0;
        for (;;) {
            if (this.closed || cache.version !== version || generation !== this.chunkGeneration) return false;
            const page = this.db.exec(
                "SELECT id, raw_code, instr(raw_code, char(0)) FROM chunks WHERE id > ? ORDER BY id LIMIT 128", [last],
            )[0]?.values;
            if (!page) break;
            for (const [id, body, nul] of page) {
                while (i < ids.length && !ids[i]) i++;
                if (id !== ids[i] || body !== texts[i]) return false;
                if (nul !== 0) {
                    // Bound the per-term query. A larger exception list uses the full SQL scan.
                    if (nulIds.length >= 64) return false;
                    nulIds.push(ids[i]);
                }
                last = ids[i++];
            }
            yield;
        }
        while (i < ids.length && !ids[i]) i++;
        if (i !== ids.length) return false;
        // Without holes the verified ids are strictly increasing. The DB
        // must not keep a dropped cache or a second copy of its texts alive.
        if (!cache.tombstoneCount) this.verifiedSlots = { generation, version, cache: new WeakRef(cache) };
        return true;
    }

    /** SQL decides both hits and misses for NUL slots, before any user callbacks. */
    chunkMatchesById(ids: number[], text: string): Map<number, boolean> {
        const slots = ids.map(() => "?").join(",");
        const result = this.db.exec(
            `SELECT id, instr(lower(raw_code), lower(?)) > 0 FROM chunks WHERE id IN (${slots})`,
            [text, ...ids],
        );
        return new Map((result[0]?.values ?? []).map(([id, hit]) => [Number(id), hit === 1]));
    }

    chunkCount(): number {
        return Number(this.db.exec("SELECT count(*) FROM chunks")[0]?.values[0][0] ?? 0);
    }

    /**
     * BM25-powered fast resolution for import-anchored auto-context.
     * Searches "symbol pathHint" together to defeat homonyms.
     * Enforces a 150ms hard timeout to prevent event loop blocking.
     */
    resolveImportSignatures(
        deps: Array<{ symbol: string; pathHint: string }>,
        maxTimeMs: number = 150,
    ): Array<{ raw: string; path: string }> {
        if (!this._ready || deps.length === 0) return [];

        const start = performance.now();
        const results: Array<{ raw: string; path: string }> = [];
        const seenSymbols = new Set<string>();

        for (const dep of deps) {
            if (seenSymbols.has(dep.symbol)) continue;
            seenSymbols.add(dep.symbol);
            if (performance.now() - start > maxTimeMs) break;

            // BM25 with two terms: symbol + path hint defeats homonyms
            const cleanHint = dep.pathHint.replace(/['"%_]/g, " ").trim();
            const queryText = cleanHint
                ? `${dep.symbol} ${cleanHint}`
                : dep.symbol;

            const hits = this.searchKeywordOnly(queryText, 3);

            if (hits.length > 0) {
                // Final validation: symbol must appear textually in the shorthand
                // Uses safe boundaries (not \b) to handle $store etc.
                const safeSym = escapeRegExp(dep.symbol);
                const exactRegex = new RegExp(
                    `(^|[^a-zA-Z0-9_$])${safeSym}(?=[^a-zA-Z0-9_$]|$)`,
                );

                for (const hit of hits) {
                    if (exactRegex.test(hit.shorthand)) {
                        results.push({ raw: hit.shorthand, path: hit.path });
                        break;
                    }
                }
            }
        }

        return results;
    }

    // ─── Usage Tracking ──────────────────────────────────────────

    /** Rows buffered by NrekiEngine.logUsage: [tool, input, output, saved]. */
    batchInsertUsage(batch: ReadonlyArray<[string, number, number, number]>): void {
        if (!this._ready || batch.length === 0) return;
        if (!this.usageStmt) {
            this.usageStmt = this.db.prepare(
                "INSERT INTO usage_log (tool_name, input_tokens, output_tokens, saved_tokens) VALUES (?, ?, ?, ?)"
            );
        }
        const stmt = this.usageStmt;
        this.db.run("BEGIN TRANSACTION");
        try {
            for (const row of batch) {
                stmt.bind(row);
                stmt.step();
                stmt.reset();
            }
            this.db.run("COMMIT");
        } catch (err) {
            this.db.run("ROLLBACK");
            throw err;
        }
    }

    getUsageStats(since?: string): {
        total_input: number;
        total_output: number;
        total_saved: number;
        tool_calls: number;
    } {
        const whereClause = since ? "WHERE timestamp >= ?" : "";
        // Rows are stamped by SQLite's datetime('now') ("2026-11-27 08:15:30", UTC)
        // and session starts are ISO strings ("2026-11-27T08:15:00.000Z"). As text
        // " " < "T", so every row of the session's own UTC day was left out: the
        // session total read 0 and the pressure valve never moved.
        const params = since ? [toSqliteUtc(since)] : [];

        const stmt = this.db.prepare(
            `SELECT
        COALESCE(SUM(input_tokens), 0)  AS total_input,
        COALESCE(SUM(output_tokens), 0) AS total_output,
        COALESCE(SUM(saved_tokens), 0)  AS total_saved,
        COUNT(*)                         AS tool_calls
      FROM usage_log ${whereClause}`
        );

        try {
            if (params.length > 0) stmt.bind(params);

            let result = { total_input: 0, total_output: 0, total_saved: 0, tool_calls: 0 };
            if (stmt.step()) {
                const row = stmt.getAsObject() as Record<string, number>;
                result = {
                    total_input: row.total_input ?? 0,
                    total_output: row.total_output ?? 0,
                    total_saved: row.total_saved ?? 0,
                    tool_calls: row.tool_calls ?? 0,
                };
            }
            return result;
        } finally {
            stmt.free();
        }
    }

    /**
     * Estimate from each indexed file's stored size. Summing raw chunks double counts
     * nested symbols. Older rows without sizes use their furthest indexed byte offset.
     */
    getTopHeavyFiles(limit: number = 5): Array<{ path: string; estimated_tokens: number }> {
        if (!this._ready) return [];
        const stmt = this.db.prepare(`
            SELECT f.path, CASE WHEN f.size >= 0 THEN f.size ELSE
                COALESCE((SELECT MAX(end_index) FROM chunks c WHERE c.path = f.path), 0)
            END AS bytes
            FROM files f
            WHERE lower(f.path) NOT LIKE '%.json' AND f.hash != ''
            ORDER BY bytes DESC, f.path
            LIMIT ?
        `);
        try {
            stmt.bind([limit]);

            const results: Array<{ path: string; estimated_tokens: number }> = [];
            while (stmt.step()) {
                const row = stmt.getAsObject() as { path: string; bytes: number };
                results.push({
                    path: row.path,
                    estimated_tokens: Math.ceil(row.bytes / 3.5),
                });
            }
            return results;
        } finally {
            stmt.free();
        }
    }

    // ─── Statistics ──────────────────────────────────────────────

    getStats(): TokenStats {
        const rows = this.db.exec(`
      SELECT
        COUNT(*)                     AS total_chunks,
        COUNT(DISTINCT path)         AS total_files,
        COALESCE(SUM(LENGTH(raw_code)), 0)   AS total_raw_tokens,
        COALESCE(SUM(LENGTH(shorthand)), 0)  AS total_shorthand_tokens
      FROM chunks
    `);

        if (rows.length === 0 || rows[0].values.length === 0) {
            return {
                total_chunks: 0,
                total_files: 0,
                total_raw_tokens: 0,
                total_shorthand_tokens: 0,
                compression_ratio: 0,
            };
        }

        const [total_chunks, total_files, total_raw_tokens, total_shorthand_tokens] =
            rows[0].values[0] as number[];

        return {
            total_chunks,
            total_files,
            total_raw_tokens,
            total_shorthand_tokens,
            compression_ratio:
                total_raw_tokens > 0
                    ? 1 - total_shorthand_tokens / total_raw_tokens
                    : 0,
        };
    }

    getFileCount(): number {
        const rows = this.db.exec("SELECT COUNT(*) AS count FROM files");
        if (rows.length === 0) return 0;
        return rows[0].values[0][0] as number;
    }

    /**
     * Find all files whose raw code contains the given symbol name.
     * Returns distinct file paths. Used by prepare_refactor for 100% coverage.
     *
     * Uses the in-memory rawIdentsByFile index (lazy-built on first call via
     * buildRawIdentsIfNeeded). Substring match on identifiers — same
     * semantics as the previous LIKE %term% scan but O(unique_idents) instead
     * of O(total_raw_code_bytes).
     */
    searchRawCode(symbolName: string): string[] {
        if (!this._ready) return [];
        this.buildRawIdentsIfNeeded();
        const results: string[] = [];
        for (const [filePath, idents] of this.rawIdentsByFile) {
            if (idents.has(symbolName)) { results.push(filePath); }
        }
        return results;
    }

    /**
     * Exact symbol definition lookup. Used by ast-navigator findDefinition fast path.
     * Replaces the O(N) full-disk walk. Requires idx_chunks_symbol_name.
     */
    /** Candidate paths only: a warming caller checks its verification set and reads
     * current disk bytes. Avoid materializing large bodies or scanning raw_code. */
    partialSymbolPaths(symbol: string): string[] {
        const stmt = this.db.prepare(`SELECT path FROM chunks WHERE symbol_name = ?1
            UNION SELECT c.path FROM chunk_aliases a JOIN chunks c ON c.id = a.chunk_id
            WHERE a.alias = ?1 COLLATE NOCASE LIMIT 64`);
        try {
            stmt.bind([symbol]);
            const paths: string[] = [];
            while (stmt.step()) paths.push(String(stmt.get()[0]));
            return paths;
        } finally { stmt.free(); }
    }

    getChunksBySymbolExact(symbolName: string, exact: boolean = true): ChunkRecord[] {
        if (!this._ready) return [];
        const match = exact ? "= ?1" : "= ?1 COLLATE NOCASE";
        const sql = `SELECT id, path, shorthand, raw_code, node_type, start_line, end_line, start_index, end_index, symbol_name, qualified_name
            FROM chunks WHERE id IN (
                SELECT id FROM chunks WHERE symbol_name ${match}
                UNION SELECT id FROM chunks WHERE qualified_name = ?1 COLLATE NOCASE ${exact ? "AND qualified_name = ?1" : ""}
                UNION SELECT chunk_id FROM chunk_aliases WHERE alias ${match}
            )`;
        const stmt = this.db.prepare(sql);
        const results: ChunkRecord[] = [];
        try {
            stmt.bind([symbolName]);
            while (stmt.step()) {
                const row = stmt.getAsObject() as Record<string, unknown>;
                results.push({
                    id: row.id as number,
                    path: row.path as string,
                    shorthand: row.shorthand as string,
                    raw_code: row.raw_code as string,
                    node_type: row.node_type as string,
                    start_line: row.start_line as number,
                    end_line: row.end_line as number,
                    start_index: (row.start_index as number) ?? 0,
                    end_index: (row.end_index as number) ?? 0,
                    symbol_name: (row.symbol_name as string) ?? "",
                    qualified_name: (row.qualified_name as string) ?? "",
                });
            }
        } finally {
            stmt.free();
        }
        return results;
    }

    getChunksByPath(filePath: string): ChunkRecord[] {
        if (!this._ready) return [];
        const stmt = this.db.prepare(
            "SELECT id, path, shorthand, raw_code, node_type, start_line, end_line, start_index, end_index, symbol_name, qualified_name FROM chunks WHERE path = ? ORDER BY start_line ASC, id ASC",
        );
        const results: ChunkRecord[] = [];
        try {
            stmt.bind([filePath]);
            while (stmt.step()) {
                const row = stmt.getAsObject() as Record<string, unknown>;
                results.push({
                    id: row.id as number,
                    path: row.path as string,
                    shorthand: row.shorthand as string,
                    raw_code: row.raw_code as string,
                    node_type: row.node_type as string,
                    start_line: row.start_line as number,
                    end_line: row.end_line as number,
                    start_index: (row.start_index as number) ?? 0,
                    end_index: (row.end_index as number) ?? 0,
                    symbol_name: (row.symbol_name as string) ?? "",
                    qualified_name: (row.qualified_name as string) ?? "",
                });
            }
        } finally {
            stmt.free();
        }
        return results;
    }


    insertSymbolIosBulk(rows: { chunkId: number; ioType: 'consumes' | 'produces'; typeName: string }[]): void {
        if (rows.length === 0) return;
        // Defense-in-depth: drop single-letter UPPERCASE generic params at
        // insert time (T, U, K, V...). Upstream emitOrDiscard already filters
        // these post-2.2.2.2, but old indexed data was poisoned. Sub-sprint
        // 2.4 alignment prod/eval — single source of truth at storage layer.
        const SINGLE_LETTER = /^[A-Z]$/;
        const filtered = rows.filter(r => !SINGLE_LETTER.test(r.typeName));
        if (filtered.length === 0) return;
        this.db.run("BEGIN");
        try {
            const stmt = this.db.prepare(
                "INSERT OR IGNORE INTO symbol_io (chunk_id, io_type, type_name) VALUES (?, ?, ?)"
            );
            try {
                for (const r of filtered) {
                    stmt.run([r.chunkId, r.ioType, r.typeName]);
                }
            } finally {
                stmt.free();
            }
            this.db.run("COMMIT");
        } catch (err) {
            this.db.run("ROLLBACK");
            throw err;
        }
    }

    /**
     * Inverse Type Ledger lookup: chunk_id → {consumes, produces}.
     * Used by Phase 3 type_graph walker to expand from a chunk to its
     * neighbors via the types it produces/consumes.
     */
    getSymbolIOByChunkId(chunkId: number): { consumes: string[]; produces: string[] } {
        const consumes: string[] = [];
        const produces: string[] = [];
        const stmt = this.db.prepare(
            "SELECT io_type, type_name FROM symbol_io WHERE chunk_id = ?"
        );
        try {
            stmt.bind([chunkId]);
            while (stmt.step()) {
                const row = stmt.getAsObject() as { io_type: string; type_name: string };
                if (row.io_type === "consumes") consumes.push(row.type_name);
                else if (row.io_type === "produces") produces.push(row.type_name);
            }
        } finally {
            stmt.free();
        }
        return { consumes, produces };
    }

    /**
     * Phase 4: O(1) lookup chunk_id by exact (path, symbol_name).
     * Used by compressor-foveal cross-file Type Ledger injection
     * to bridge from in-memory ParsedChunk (no DB id) to symbol_io
     * queries. Defensive fail-open: returns null if no match (e.g.,
     * Type Ledger sync gap during watcher debounce).
     *
     * Index used: idx_chunks_symbol_name (existing).
     */
    getChunkIdByPathAndSymbol(path: string, symbolName: string): number | null {
        const stmt = this.db.prepare(
            "SELECT id FROM chunks WHERE path = ? AND symbol_name = ? LIMIT 1"
        );
        try {
            stmt.bind([path, symbolName]);
            if (stmt.step()) {
                const row = stmt.getAsObject() as { id: number };
                return row.id;
            }
            return null;
        } finally {
            stmt.free();
        }
    }

    /**
     * Returns all distinct type names in the symbol_io ledger.
     * Used by Phase 3 type_graph NOCASE fallback for educating
     * agent LLMs about case mismatch in seed_type queries.
     */
    getAllTypeNames(): string[] {
        const stmt = this.db.prepare("SELECT DISTINCT type_name FROM symbol_io");
        const out: string[] = [];
        try {
            while (stmt.step()) {
                const row = stmt.getAsObject() as { type_name: string };
                out.push(row.type_name);
            }
        } finally {
            stmt.free();
        }
        return out;
    }

    /**
     * Public batch chunk hydration. Wraps the private fetchChunksBatch.
     * Returns chunks in the order requested (missing ids skipped).
     */
    getChunksByIds(ids: number[]): ChunkRecord[] {
        if (ids.length === 0) return [];
        const map = this.fetchChunksBatch(ids);
        const out: ChunkRecord[] = [];
        for (const id of ids) {
            const row = map.get(id);
            if (row) out.push(row);
        }
        return out;
    }

    getChunksByConsumedType(typeName: string): number[] {
        const stmt = this.db.prepare(
            "SELECT chunk_id FROM symbol_io WHERE type_name = ? AND io_type = 'consumes'"
        );
        const results: number[] = [];
        try {
            stmt.bind([typeName]);
            while (stmt.step()) {
                const row = stmt.getAsObject() as { chunk_id: number };
                results.push(row.chunk_id);
            }
        } finally {
            stmt.free();
        }
        return results;
    }

    getChunksByProducedType(typeName: string): number[] {
        const stmt = this.db.prepare(
            "SELECT chunk_id FROM symbol_io WHERE type_name = ? AND io_type = 'produces'"
        );
        const results: number[] = [];
        try {
            stmt.bind([typeName]);
            while (stmt.step()) {
                const row = stmt.getAsObject() as { chunk_id: number };
                results.push(row.chunk_id);
            }
        } finally {
            stmt.free();
        }
        return results;
    }

    hasIndexedFiles(): boolean {
        if (this._hasIndexedFiles) return true;
        if (!this._ready) return false;
        const result = this.db.exec("SELECT 1 FROM files LIMIT 1");
        if (result.length > 0 && result[0].values.length > 0) {
            this._hasIndexedFiles = true;
            return true;
        }
        return false;
    }



    exportAllChunksForCache(): FastGrepCacheRow[] {
        if (!this._ready) return [];
        const stmt = this.db.prepare(
            "SELECT id, path, COALESCE(NULLIF(qualified_name, ''), symbol_name), start_line, raw_code, start_index, end_index FROM chunks ORDER BY id ASC"
        );
        const results: FastGrepCacheRow[] = [];
        try {
            while (stmt.step()) {
                const row = stmt.get() as Array<string | number | null>;
                results.push([
                    row[0] as number,
                    row[1] as string,
                    (row[2] as string | null) ?? "",
                    row[3] as number,
                    row[4] as string,
                    row[5] as number,
                    row[6] as number,
                ]);
            }
        } finally {
            stmt.free();
        }
        return results;
    }

    /**
     * Exports chunks for a specific file path. Used by the
     * incremental fgCache update path (after indexFile).
     * Returns rows in the same FastGrepCacheRow format as
     * exportAllChunksForCache but filtered.
     */
    exportChunksByPath(filePath: string): FastGrepCacheRow[] {
        if (!this._ready) return [];
        const stmt = this.db.prepare(
            "SELECT id, path, COALESCE(NULLIF(qualified_name, ''), symbol_name), start_line, raw_code, start_index, end_index FROM chunks WHERE path = ? ORDER BY id ASC"
        );
        const results: FastGrepCacheRow[] = [];
        try {
            stmt.bind([filePath]);
            while (stmt.step()) {
                const row = stmt.get() as Array<string | number | null>;
                results.push([
                    row[0] as number,
                    row[1] as string,
                    (row[2] as string | null) ?? "",
                    row[3] as number,
                    row[4] as string,
                    row[5] as number,
                    row[6] as number,
                ]);
            }
        } finally {
            stmt.free();
        }
        return results;
    }

    close(): void {
        if (this.closed || !this.db) return;
        this.closing = true;
        this.cancelKeywords();
        try {
            // save() releases cached statements internally before export.
            this.save();
        } finally {
            // Also when the final save failed (a lock it could not take): its error still
            // reaches the caller, but the database is closed. The explicit second release
            // covers anything re-prepared between save() and db.close().
            this.releaseCachedStatements();
            this.db.close();
            this.memoryStore?.close();
            this.memoryStore = null;
            this.closed = true;
            this._ready = false;
            this.initPromise = null;
        }
    }
}


