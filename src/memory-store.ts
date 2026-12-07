/**
 * memory-store.ts — the agent's memory: engrams, memorize notes and the plan pointer.
 *
 * Kept in .nreki/memory.sqlite and written through node:sqlite, one transaction per change.
 * Until NREKI 13.5 it lived inside the .nreki.db image, which every save rewrites whole: a
 * process that published an older image erased another process's notes, from the disk and,
 * at its next merge, from that process's memory too. SQLite's locks are the operating
 * system's, held while their process lives and released when it dies, so a change is on disk
 * when write() says "saved", and no other process's save can take it back.
 *
 * Every row is signed (utils/trust.ts). Memory is shown to the agent as its own notes, so a
 * row signed elsewhere (a file shipped with a repository) is never read: it is copied to
 * .nreki/quarantine/ for `nreki trust-db` and removed.
 */
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync, type SQLOutputValue } from "node:sqlite";
import { logger } from "./utils/logger.js";
import { unsafeWriteTarget } from "./utils/path-jail.js";
import { registerTestResource } from "./utils/test-resource-registry.js";
import { quarantineFile, quarantinePathFor, signState, verifyState } from "./utils/trust.js";
import type { StoredEngram } from "./utils/engram-identity.js";

/** Notes the agent gets back as its own. The plan pointer is a path inside the project. */
export const MEMORY_KEYS = ["nreki_scratchpad", "nreki_master_plan"] as const;
export type MemoryKey = (typeof MEMORY_KEYS)[number];

/** One engram as a tool anchors it; `file` is stored under its project-relative key. */
export interface EngramWrite { file: string; symbol: string; astHash: string; insight: string }

/** One transaction: notes written together, one engram, or an outline's cleanup of one file. */
export type MemoryChange =
    | { notes: ReadonlyArray<readonly [MemoryKey, string]> }
    | { engram: EngramWrite }
    | { tidy: {
        file: string;
        /** Engrams whose code changed, each by the revision that was examined. */
        forget: ReadonlyArray<{ symbol: string; astHash: string }>;
        /** Engrams saved under a bare name, re-stored under their qualified name. */
        rekey: ReadonlyArray<{ from: string; to: string; astHash: string }>;
    } };

/** Whether a change is on disk. A failed change was applied nowhere, not even in this session. */
export type MemoryWrite = { state: "saved" } | { state: "failed"; reason: string };

/** The memory a NREKI 13.5 image holds. */
export interface LegacyMemory {
    engrams: ReadonlyArray<{ path: string; symbol: string; astHash: string; insight: string; createdAt: string | null }>;
    notes: ReadonlyArray<readonly [MemoryKey, string]>;
}

/** The index image that held memory before this file. It is read, never written, and imported once. */
export interface LegacySource {
    /** This image's memory was already imported into a memory file (which may since have been deleted). */
    migrated(): boolean;
    read(): LegacyMemory;
}

/**
 * imported: the old memory was copied in now. present / skipped: the file already had it, or
 * the image says an earlier file did. none: no file and nothing to import. unavailable: memory
 * cannot be written here. failed: the import could not run now (it is retried by the next write).
 */
export type LegacyImport = "imported" | "present" | "skipped" | "none" | "unavailable" | "failed";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS engrams (
    path        TEXT NOT NULL,
    symbol_name TEXT NOT NULL,
    ast_hash    TEXT NOT NULL,
    insight     TEXT NOT NULL,
    created_at  TEXT NOT NULL DEFAULT (datetime('now')),
    tag         TEXT NOT NULL,
    PRIMARY KEY (path, symbol_name)
);
CREATE TABLE IF NOT EXISTS notes (key TEXT PRIMARY KEY, value TEXT NOT NULL, tag TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL, tag TEXT NOT NULL);
`;
const TABLES = ["engrams", "notes", "meta"];
const LEGACY_MARKER = "legacy_import";
const SQLITE_ERROR = 1;
const SQLITE_BUSY = 5;
const SQLITE_CORRUPT = 11;
const SQLITE_NOTADB = 26;

function sqliteCode(error: unknown): number | undefined {
    return error instanceof Error && "errcode" in error && typeof error.errcode === "number" ? error.errcode & 0xff : undefined;
}

function messageOf(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function text(value: SQLOutputValue | undefined): string {
    return typeof value === "string" ? value : value === null || value === undefined ? "" : String(value);
}

const engramTag = (key: string, symbol: string, astHash: string, insight: string): string =>
    signState("memory-engram", JSON.stringify([key, symbol, astHash, insight]));
const noteTag = (key: string, value: string): string => signState("memory-note", JSON.stringify([key, value]));
const metaTag = (key: string, value: string): string => signState("memory-meta", JSON.stringify([key, value]));
const engramSigned = (key: string, symbol: string, astHash: string, insight: string, tag: SQLOutputValue | undefined): boolean =>
    verifyState("memory-engram", JSON.stringify([key, symbol, astHash, insight]), tag);

/** The memory a quarantined file holds that this user did not sign: what `nreki trust-db` offers. */
export interface UnsignedMemory {
    engrams: Array<{ path: string; symbol: string; astHash: string; insight: string }>;
    notes: Map<string, string>;
}

/** Reads `file` (read-only) for its unsigned rows; null when it is not a memory file. */
export function unsignedMemoryIn(file: string): UnsignedMemory | null {
    let db: DatabaseSync;
    try {
        db = new DatabaseSync(file, { readOnly: true });
    } catch {
        return null;
    }
    try {
        const engrams: UnsignedMemory["engrams"] = [];
        for (const row of db.prepare("SELECT path, symbol_name, ast_hash, insight, tag FROM engrams ORDER BY path, symbol_name").all()) {
            const engram = { path: text(row.path), symbol: text(row.symbol_name), astHash: text(row.ast_hash), insight: text(row.insight) };
            if (!engramSigned(engram.path, engram.symbol, engram.astHash, engram.insight, row.tag)) engrams.push(engram);
        }
        const notes = new Map<string, string>();
        for (const row of db.prepare("SELECT key, value, tag FROM notes ORDER BY key").all()) {
            const key = text(row.key);
            const value = text(row.value);
            if (!verifyState("memory-note", JSON.stringify([key, value]), row.tag)) notes.set(key, value);
        }
        return { engrams, notes };
    } catch {
        return null;
    } finally {
        db.close();
    }
}

/** Runs `work` in a write transaction: committed when it returns, rolled back when it throws. */
function inWriteTransaction<T>(db: DatabaseSync, work: () => T): T {
    db.exec("BEGIN IMMEDIATE");
    try {
        const result = work();
        db.exec("COMMIT");
        return result;
    } catch (error) {
        try {
            db.exec("ROLLBACK");
        } catch {
            // SQLite already rolled it back (a failed COMMIT on a full disk does).
        }
        throw error;
    }
}

export class MemoryStore {
    /** How long a write waits for another process's transaction, and a read for its commit. */
    static WAIT_MS = 2_500;

    /** `<folder of the index>/.nreki/memory.sqlite`; an index in memory keeps memory in memory. */
    static fileFor(dbPath: string): string {
        return dbPath === ":memory:" ? ":memory:" : path.join(path.dirname(path.resolve(dbPath)), ".nreki", "memory.sqlite");
    }

    readonly file: string;
    private readonly projectRoot: string | null;
    private canonicalRoot: string | null = null;
    private db: DatabaseSync | null = null;
    /** The file the connection has open (dev:ino), to notice one deleted or replaced under it. */
    private identity: string | null = null;
    /** Why changes cannot be saved here (a linked .nreki, a file in its place). Reads still work. */
    private unavailable: string | null = null;
    /** This process has seen the legacy marker in the file (or written it). */
    private legacyChecked = false;
    private closed = false;
    private warnedForeign = false;

    constructor(file: string, projectRoot: string | null = null, private readonly legacy?: LegacySource) {
        this.file = file;
        this.projectRoot = projectRoot ? path.resolve(projectRoot) : null;
        registerTestResource(this);
    }

    /** The engrams stored for `filePath`, by symbol. Rows this user did not sign are left out. */
    engramsForFile(filePath: string): Map<string, StoredEngram> {
        const result = new Map<string, StoredEngram>();
        const db = this.connection(false);
        if (!db) return result;
        const key = this.engramKey(filePath);
        const rows = db.prepare("SELECT symbol_name, ast_hash, insight, tag FROM engrams WHERE path = ? ORDER BY symbol_name").all(key);
        for (const row of rows) {
            const symbol = text(row.symbol_name);
            const astHash = text(row.ast_hash);
            const insight = text(row.insight);
            if (!engramSigned(key, symbol, astHash, insight, row.tag)) {
                this.warnForeign();
                continue;
            }
            result.set(symbol, { astHash, insight });
        }
        return result;
    }

    note(key: MemoryKey): string | null {
        const db = this.connection(false);
        if (!db) return null;
        const row = db.prepare("SELECT value, tag FROM notes WHERE key = ?").get(key);
        if (!row) return null;
        const value = text(row.value);
        if (!verifyState("memory-note", JSON.stringify([key, value]), row.tag)) {
            this.warnForeign();
            return null;
        }
        return value;
    }

    /**
     * Applies `change` in one transaction and says whether it is on disk. While another process
     * writes, it waits up to WAIT_MS (blocking: a memory transaction takes milliseconds). Never
     * throws: a change that fails is reported with its reason and was not applied.
     */
    write(change: MemoryChange): MemoryWrite {
        if (this.closed) return { state: "failed", reason: "the memory store is closed" };
        let db: DatabaseSync | null;
        try {
            db = this.connection(true);
        } catch (error) {
            return { state: "failed", reason: this.reason(error) };
        }
        if (!db || this.unavailable !== null) return { state: "failed", reason: this.unavailable ?? "memory cannot be written here" };
        const conn = db;
        try {
            conn.exec(`PRAGMA busy_timeout = ${MemoryStore.WAIT_MS}`);
            inWriteTransaction(conn, () => {
                if (!this.legacyChecked) this.importLegacyRows(conn);
                this.apply(conn, change);
            });
            this.legacyChecked = true;
            return { state: "saved" };
        } catch (error) {
            return { state: "failed", reason: this.reason(error) };
        }
    }

    /**
     * Copies the old image's memory in, once, when there is any (a write does it otherwise).
     * The file is created only when there is something to import.
     */
    importLegacy(): LegacyImport {
        if (!this.legacy || this.closed) return "none";
        const legacy = this.legacy.migrated() ? null : this.legacy.read();
        const create = legacy !== null && (legacy.engrams.length > 0 || legacy.notes.length > 0);
        try {
            const db = this.connection(create);
            if (!db) return "none";
            if (this.unavailable !== null) return "unavailable";
            if (this.validMeta(db, LEGACY_MARKER) !== null) {
                this.legacyChecked = true;
                return "present";
            }
            db.exec(`PRAGMA busy_timeout = ${MemoryStore.WAIT_MS}`);
            const outcome = inWriteTransaction(db, () => this.importLegacyRows(db));
            this.legacyChecked = true;
            return outcome;
        } catch (error) {
            logger.warn(`[NREKI] Importing memory from the old database failed (retried by the next memory write): ${messageOf(error)}`);
            return "failed";
        }
    }

    close(): void {
        if (this.closed) return;
        this.closed = true;
        const db = this.db;
        this.db = null;
        db?.close();
    }

    // ─── Connection ──────────────────────────────────────────────

    /**
     * The open connection. A missing file is created only for a write; until then reads find
     * nothing. A file deleted or replaced under an open connection (POSIX allows it) is opened
     * again, so a write never lands in an unlinked copy.
     */
    private connection(create: boolean): DatabaseSync | null {
        if (this.closed) return null;
        if (this.db && (this.unavailable !== null || this.file === ":memory:" || this.sameFile())) return this.db;
        if (this.db) {
            this.db.close();
            this.db = null;
            this.legacyChecked = false;
        }
        if (this.file === ":memory:") {
            const db = new DatabaseSync(":memory:");
            db.exec(SCHEMA);
            this.db = db;
            return db;
        }
        if (!create && !fs.existsSync(this.file)) return null;
        this.db = this.open();
        return this.db;
    }

    private open(): DatabaseSync {
        const root = path.dirname(path.dirname(this.file));
        const unsafe = unsafeWriteTarget(root, this.file);
        if (unsafe) {
            return this.fallBack(`not writing ${path.relative(root, this.file)}: ${unsafe} (NREKI never writes its own files through one)`);
        }
        try {
            fs.mkdirSync(path.dirname(this.file), { recursive: true });
        } catch (error) {
            return this.fallBack(`its folder cannot be created (${messageOf(error)})`);
        }
        for (let attempt = 0; ; attempt++) {
            let db: DatabaseSync | null = null;
            try {
                db = new DatabaseSync(this.file);
                db.exec(`PRAGMA busy_timeout = ${MemoryStore.WAIT_MS}`);
                db.exec("PRAGMA synchronous = FULL");
                this.createSchema(db);
                this.identity = this.fileIdentity();
                this.dropForeignRows(db);
                return db;
            } catch (error) {
                try { db?.close(); } catch { /* never opened */ }
                const code = sqliteCode(error);
                // Busy: another process is creating it; this call fails and the next one retries.
                if (code === SQLITE_BUSY) throw error;
                if (attempt === 0 && (code === SQLITE_CORRUPT || code === SQLITE_NOTADB || code === SQLITE_ERROR)) {
                    const moved = quarantineFile(this.file);
                    logger.warn(`[NREKI] ${this.file} is not a memory database NREKI can read (${messageOf(error)}). ` +
                        (moved ? `Moved to ${moved}; ` : "") + "starting a new one.");
                    if (moved && !fs.existsSync(this.file)) continue;
                }
                return this.fallBack(`it cannot be opened (${messageOf(error)})`);
            }
        }
    }

    /** DELETE journal: a rollback journal beside the file, removed after each commit. */
    private createSchema(db: DatabaseSync): void {
        try {
            db.exec("PRAGMA journal_mode = DELETE");
        } catch {
            // Another connection keeps a planted file in WAL mode: commits are still atomic.
        }
        const present = db.prepare(`SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name IN (${TABLES.map(() => "?").join(", ")})`)
            .get(...TABLES);
        if (Number(present?.n ?? 0) === TABLES.length) return;
        inWriteTransaction(db, () => {
            db.exec(SCHEMA);
            db.exec("PRAGMA user_version = 1");
        });
    }

    /**
     * Memory that cannot be written here (its folder is a link or a file) is still read: an
     * in-memory copy holds the old image's memory, and every write says why it failed.
     */
    private fallBack(reason: string): DatabaseSync {
        logger.warn(`[NREKI] Memory changes cannot be saved in ${this.file}: ${reason}.`);
        this.unavailable = reason;
        const db = new DatabaseSync(":memory:");
        db.exec(SCHEMA);
        if (this.legacy && !this.legacy.migrated()) this.copyLegacy(db, this.legacy.read());
        return db;
    }

    private fileIdentity(): string | null {
        try {
            const stat = fs.statSync(this.file, { bigint: true });
            return `${stat.dev}:${stat.ino}`;
        } catch {
            return null;
        }
    }

    private sameFile(): boolean {
        return this.identity !== null && this.fileIdentity() === this.identity;
    }

    private reason(error: unknown): string {
        return sqliteCode(error) === SQLITE_BUSY
            ? `another NREKI process kept ${this.file} locked for over ${MemoryStore.WAIT_MS} ms, so nothing was written`
            : messageOf(error);
    }

    // ─── Writes ──────────────────────────────────────────────────

    private apply(db: DatabaseSync, change: MemoryChange): void {
        if ("notes" in change) {
            const put = db.prepare("INSERT OR REPLACE INTO notes (key, value, tag) VALUES (?, ?, ?)");
            for (const [key, value] of change.notes) put.run(key, value, noteTag(key, value));
            return;
        }
        if ("engram" in change) {
            const { file, symbol, astHash, insight } = change.engram;
            const key = this.engramKey(file);
            db.prepare("INSERT OR REPLACE INTO engrams (path, symbol_name, ast_hash, insight, tag) VALUES (?, ?, ?, ?, ?)")
                .run(key, symbol, astHash, insight, engramTag(key, symbol, astHash, insight));
            return;
        }
        const key = this.engramKey(change.tidy.file);
        // Only the revision examined: another process may have anchored a new one since.
        const forget = db.prepare("DELETE FROM engrams WHERE path = ? AND symbol_name = ? AND ast_hash = ?");
        for (const { symbol, astHash } of change.tidy.forget) forget.run(key, symbol, astHash);
        const read = db.prepare("SELECT insight, created_at, tag FROM engrams WHERE path = ? AND symbol_name = ? AND ast_hash = ?");
        const add = db.prepare("INSERT OR IGNORE INTO engrams (path, symbol_name, ast_hash, insight, created_at, tag) VALUES (?, ?, ?, ?, ?, ?)");
        for (const { from, to, astHash } of change.tidy.rekey) {
            const row = read.get(key, from, astHash);
            if (!row) continue;
            const insight = text(row.insight);
            if (!engramSigned(key, from, astHash, insight, row.tag)) continue;
            // OR IGNORE: when the qualified name already has an engram, both are kept rather than one lost.
            const moved = add.run(key, to, astHash, insight, text(row.created_at), engramTag(key, to, astHash, insight));
            if (Number(moved.changes) > 0) forget.run(key, from, astHash);
        }
    }

    /** Inside a write transaction: imports the old image's memory unless this file (or an earlier one) has. */
    private importLegacyRows(db: DatabaseSync): "imported" | "present" | "skipped" {
        if (this.validMeta(db, LEGACY_MARKER) !== null) return "present";
        const at = new Date().toISOString();
        let value = JSON.stringify({ at, imported: false });
        let outcome: "imported" | "skipped" = "skipped";
        if (this.legacy && !this.legacy.migrated()) {
            const legacy = this.legacy.read();
            value = JSON.stringify({ at, imported: true, engrams: this.copyLegacy(db, legacy), notes: legacy.notes.length });
            outcome = "imported";
        }
        db.prepare("INSERT OR REPLACE INTO meta (key, value, tag) VALUES (?, ?, ?)").run(LEGACY_MARKER, value, metaTag(LEGACY_MARKER, value));
        return outcome;
    }

    /** Old rows under the current key layout. Rows already in the file win; so does a row under
     *  a project-relative key over a leftover one under an absolute path. Returns engrams added. */
    private copyLegacy(db: DatabaseSync, legacy: LegacyMemory): number {
        const add = db.prepare("INSERT OR IGNORE INTO engrams (path, symbol_name, ast_hash, insight, created_at, tag) " +
            "VALUES (?, ?, ?, ?, COALESCE(?, datetime('now')), ?)");
        const rows = [...legacy.engrams].sort((a, b) => Number(path.isAbsolute(a.path)) - Number(path.isAbsolute(b.path)));
        let added = 0;
        for (const e of rows) {
            const key = path.isAbsolute(e.path) ? this.engramKey(e.path) : e.path;
            added += Number(add.run(key, e.symbol, e.astHash, e.insight, e.createdAt, engramTag(key, e.symbol, e.astHash, e.insight)).changes);
        }
        const note = db.prepare("INSERT OR IGNORE INTO notes (key, value, tag) VALUES (?, ?, ?)");
        for (const [key, value] of legacy.notes) note.run(key, value, noteTag(key, value));
        return added;
    }

    private validMeta(db: DatabaseSync, key: string): string | null {
        const row = db.prepare("SELECT value, tag FROM meta WHERE key = ?").get(key);
        if (!row) return null;
        const value = text(row.value);
        return verifyState("memory-meta", JSON.stringify([key, value]), row.tag) ? value : null;
    }

    // ─── Trust ───────────────────────────────────────────────────

    /**
     * Rows not signed with this user's key are copied aside with the whole file (VACUUM INTO, a
     * consistent copy), then removed. A row that cannot be copied stays where it is, never read.
     */
    private dropForeignRows(db: DatabaseSync): void {
        if (this.foreignRows(db, false) === 0) return;
        const root = path.dirname(path.dirname(this.file));
        const target = quarantinePathFor(this.file);
        let copied: string | null = null;
        if (!unsafeWriteTarget(root, target)) {
            try {
                fs.mkdirSync(path.dirname(target), { recursive: true });
                db.prepare("VACUUM INTO ?").run(target);
                copied = target;
            } catch (error) {
                logger.warn(`[NREKI] Could not copy unsigned memory aside: ${messageOf(error)}`);
            }
        }
        if (copied) {
            try {
                inWriteTransaction(db, () => this.foreignRows(db, true));
            } catch (error) {
                logger.warn(`[NREKI] Unsigned memory stays in ${this.file}, unread: ${messageOf(error)}`);
            }
        }
        logger.warn(
            `[NREKI] ${this.file} holds memory not signed on this machine (copied from another one, shipped with the ` +
            `repository, or written with another trust key). It is never shown to the agent. ` +
            (copied ? `A copy is in ${copied}. If it is yours, restore it from an interactive terminal: npx nreki trust-db`
                : "It could not be copied aside, so it stays in place, unread."),
        );
    }

    /** Counts the rows whose signature fails and, with `remove`, deletes them. */
    private foreignRows(db: DatabaseSync, remove: boolean): number {
        let found = 0;
        for (const row of db.prepare("SELECT path, symbol_name, ast_hash, insight, tag FROM engrams").all()) {
            if (engramSigned(text(row.path), text(row.symbol_name), text(row.ast_hash), text(row.insight), row.tag)) continue;
            found++;
            if (remove) db.prepare("DELETE FROM engrams WHERE path = ? AND symbol_name = ?").run(row.path, row.symbol_name);
        }
        for (const [table, purpose] of [["notes", "memory-note"], ["meta", "memory-meta"]] as const) {
            for (const row of db.prepare(`SELECT key, value, tag FROM ${table}`).all()) {
                if (verifyState(purpose, JSON.stringify([text(row.key), text(row.value)]), row.tag)) continue;
                found++;
                if (remove) db.prepare(`DELETE FROM ${table} WHERE key = ?`).run(row.key);
            }
        }
        return found;
    }

    private warnForeign(): void {
        if (this.warnedForeign) return;
        this.warnedForeign = true;
        logger.warn(`[NREKI] Skipped memory in ${this.file} that is not signed on this machine (written there while this server ran).`);
    }

    // ─── Keys ────────────────────────────────────────────────────

    /**
     * Engrams are keyed by the project-relative CANONICAL path (on-disk case), so a file
     * reached as D:\x\a.ts or d:\X\A.ts, or a project folder that moved, keeps its notes.
     * Without a project root (tests, old callers) the key is the absolute path.
     */
    private engramKey(filePath: string): string {
        const canon = (p: string): string => {
            try { return fs.realpathSync.native(p); } catch { return path.resolve(p); }
        };
        if (!this.projectRoot) return path.resolve(filePath);
        this.canonicalRoot ??= canon(this.projectRoot);
        const abs = canon(filePath);
        const rel = path.relative(this.canonicalRoot, abs);
        if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return abs;
        return rel.split(path.sep).join("/");
    }
}
