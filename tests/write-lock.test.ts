import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import initSqlJs, { type Database } from "sql.js";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NrekiDB } from "../src/database.js";
import { NrekiEngine } from "../src/engine.js";
import { logger } from "../src/utils/logger.js";

/** Alive, and not a writer of these databases: what a dead holder's reused PID looks like. */
const LIVE_PID = process.ppid;
/** PIDs the process.kill spy reports as exited, and as another user's live process (EPERM). */
const EXITED_PID = 999_999_001;
const PROTECTED_PID = 999_999_002;
/** Longer than any save holds the lock. */
const OLD = 120_000;

describe("the .write-lock shared by NREKI processes", () => {
    let sqlite: Awaited<ReturnType<typeof initSqlJs>>;
    let root: string;
    let dbPath: string;
    let lock: string;
    const dbs: NrekiDB[] = [];
    const engines: NrekiEngine[] = [];
    const limits = { wait: NrekiDB.LOCK_WAIT_MS, stale: NrekiDB.STALE_LOCK_MS };

    const open = async () => {
        const db = new NrekiDB(dbPath, root);
        await db.initialize();
        dbs.push(db);
        return db;
    };
    const engineOn = () => {
        const engine = new NrekiEngine({ dbPath, watchPaths: [root] });
        engines.push(engine);
        return engine;
    };
    const backdate = (file: string, ms: number) => {
        const then = new Date(Date.now() - ms);
        fs.utimesSync(file, then, then);
    };
    const hold = (pid: number, content: string, ageMs: number) => {
        fs.mkdirSync(lock);
        const record = path.join(lock, String(pid));
        fs.writeFileSync(record, content);
        if (ageMs) backdate(record, ageMs);
    };
    /** A lock as NREKI 13.5 and earlier record it: an empty file named after the holder's PID. */
    const holdLegacy = (pid: number, ageMs = 0) => hold(pid, "", ageMs);
    /** A lock as this version records it: the same file, holding the save's fencing token. */
    const holdOwned = (pid: number, ageMs = 0, token = "another-writer") =>
        hold(pid, JSON.stringify({ pid, token, acquiredAt: Date.now() - ageMs }), ageMs);
    const release = () => fs.rmSync(lock, { recursive: true, force: true });
    /** Reads the saved image without opening it as NREKI, which saves when it closes. */
    const saved = <T>(read: (db: Database) => T, fallback: T): T => {
        if (!fs.existsSync(dbPath)) return fallback;
        const db = new sqlite.Database(fs.readFileSync(dbPath));
        try {
            return read(db);
        } finally {
            db.close();
        }
    };
    const rows = (db: Database, sql: string, params: string[] = []) => db.exec(sql, params)[0]?.values ?? [];
    const savedMeta = (key: string) => saved(db => rows(db, "SELECT value FROM metadata WHERE key = ?", [key])[0]?.[0], undefined);
    const savedSymbols = () => saved(db => rows(db, "SELECT symbol_name FROM chunks").map(([name]) => String(name)), []);
    const savedEngrams = () => saved(db => rows(db, "SELECT symbol_name, insight FROM engrams ORDER BY symbol_name")
        .map(([symbol, insight]) => `${String(symbol)}=${String(insight)}`), []);
    const elapsed = (work: () => void) => {
        const started = performance.now();
        work();
        return performance.now() - started;
    };

    beforeAll(async () => {
        sqlite = await initSqlJs();
    });
    beforeEach(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-lock-"));
        dbPath = path.join(root, ".nreki.db");
        lock = dbPath + ".write-lock";
        const kill = process.kill.bind(process);
        vi.spyOn(process, "kill").mockImplementation((pid: number, signal?: string | number) => {
            if (pid === EXITED_PID) throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });
            if (pid === PROTECTED_PID) throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
            return kill(pid, signal);
        });
    });
    afterEach(() => {
        vi.restoreAllMocks();
        release();
        NrekiDB.LOCK_WAIT_MS = limits.wait;
        NrekiDB.STALE_LOCK_MS = limits.stale;
        for (const engine of engines.splice(0)) engine.shutdown();
        for (const db of dbs.splice(0)) db.close();
        fs.rmSync(root, { recursive: true, force: true });
    });

    it("records its holder the way NREKI 13.5 reads it: one file named after its PID, with its token", async () => {
        const db = await open();
        const realOpen = fs.openSync;
        const seen: string[][] = [];
        let token: unknown;
        vi.spyOn(fs, "openSync").mockImplementation((target, flags, mode) => {
            if (String(target).startsWith(`${dbPath}.`) && String(target).endsWith(".tmp")) {
                seen.push(fs.readdirSync(lock));
                const record: unknown = JSON.parse(fs.readFileSync(path.join(lock, String(process.pid)), "utf8"));
                if (typeof record === "object" && record !== null && "token" in record) token = record.token;
            }
            return realOpen(target, flags, mode);
        });
        db.save();
        expect(seen).toEqual([[String(process.pid)]]);
        expect(token).toMatch(/^[0-9a-f]{32}$/);
        expect(fs.existsSync(lock)).toBe(false);
    });

    it.each([
        ["an NREKI 13.5 marker", () => holdLegacy(LIVE_PID, OLD)],
        ["a record with a fencing token", () => holdOwned(LIVE_PID, OLD)],
        ["another user's process (EPERM)", () => holdOwned(PROTECTED_PID, OLD)],
    ])("reclaims a lock that a live PID has held longer than any save: %s", async (_label, hold) => {
        const db = await open();
        hold();
        db.setMetadata("probe", "saved");
        expect(elapsed(() => db.save())).toBeLessThan(5_000);
        expect(fs.existsSync(lock)).toBe(false);
        expect(savedMeta("probe")).toBe("saved");
    });

    it("reclaims at once a lock whose process exited, in either format", async () => {
        const db = await open();
        for (const hold of [() => holdLegacy(EXITED_PID), () => holdOwned(EXITED_PID)]) {
            hold();
            expect(elapsed(() => db.save())).toBeLessThan(5_000);
            expect(fs.existsSync(lock)).toBe(false);
        }
    });

    it.each([
        ["an NREKI 13.5 marker", () => holdLegacy(LIVE_PID)],
        ["a record with a fencing token", () => holdOwned(LIVE_PID)],
        ["another user's process (EPERM)", () => holdOwned(PROTECTED_PID)],
        ["a holder that has not recorded itself yet", () => fs.mkdirSync(lock)],
    ])("never takes a recent lock from a live holder: %s", async (_label, hold) => {
        const db = await open();
        hold();
        const before = fs.readdirSync(lock);
        NrekiDB.LOCK_WAIT_MS = 300;
        expect(() => db.save()).toThrow(/busy/);
        expect(fs.readdirSync(lock)).toEqual(before);
    });

    it("puts back a lock that a new holder took while the stale one was being reclaimed", async () => {
        const db = await open();
        holdOwned(LIVE_PID, OLD);
        const realRename = fs.renameSync;
        let raced = false;
        vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
            if (!raced && String(from) === lock) {
                raced = true;
                // Another recoverer reclaimed the stale lock first, and a new holder took it.
                release();
                holdOwned(LIVE_PID, 0, "new-holder");
            }
            realRename(from, to);
        });
        NrekiDB.LOCK_WAIT_MS = 300;
        expect(() => db.save()).toThrow(/busy/);
        expect(raced).toBe(true);
        const record: unknown = JSON.parse(fs.readFileSync(path.join(lock, String(LIVE_PID)), "utf8"));
        expect(record).toMatchObject({ token: "new-holder" });
        expect(fs.readdirSync(root).filter(name => name.includes(".stale-"))).toEqual([]);
    });

    it("discards its image when another writer reclaimed the lock during the save (fencing)", async () => {
        const file = path.join(root, "a.ts");
        const peer = await open();
        peer.upsertEngram(file, "first", "h1", "peer's first note");
        const own = await open();
        own.setMetadata("nreki_scratchpad", "own notes");
        const realOpen = fs.openSync;
        let suspended = true;
        vi.spyOn(fs, "openSync").mockImplementation((target, flags, mode) => {
            if (suspended && String(target).startsWith(`${dbPath}.`) && String(target).endsWith(".tmp")) {
                suspended = false;
                // This writer was suspended past the stale limit: a peer reclaimed the lock and saved.
                fs.renameSync(lock, `${lock}.reclaimed`);
                fs.rmSync(`${lock}.reclaimed`, { recursive: true, force: true });
                peer.upsertEngram(file, "second", "h2", "peer's later note");
            }
            return realOpen(target, flags, mode);
        });
        expect(() => own.save()).toThrow(/write lock/);
        expect(savedEngrams()).toEqual(["first=peer's first note", "second=peer's later note"]);
        expect(fs.readdirSync(root).filter(name => name.endsWith(".tmp"))).toEqual([]);
        // Nothing was published, so nothing is lost: the next save merges the peer's image first.
        own.save();
        expect(savedEngrams()).toEqual(["first=peer's first note", "second=peer's later note"]);
        expect(savedMeta("nreki_scratchpad")).toBe("own notes");
    });

    it("saveAsync keeps the lock it waited for until its save is published", async () => {
        const db = await open();
        db.setMetadata("probe", "async");
        holdLegacy(LIVE_PID);
        const pending = db.saveAsync();
        await new Promise(resolve => setTimeout(resolve, 100));
        release();
        // A competing writer takes the lock the moment it is released.
        const realRmdir = fs.rmdirSync;
        let competitor = false;
        vi.spyOn(fs, "rmdirSync").mockImplementation((target, options) => {
            realRmdir(target, options);
            if (!competitor && String(target) === lock) {
                competitor = true;
                holdLegacy(LIVE_PID);
            }
        });
        const started = performance.now();
        await expect(pending).resolves.toBeUndefined();
        expect(performance.now() - started).toBeLessThan(5_000);
        expect(savedMeta("probe")).toBe("async");
    });

    it("serves the reconciled index from memory while another process holds the lock, then saves it", async () => {
        fs.writeFileSync(path.join(root, "a.ts"), "export function lockedTarget() { return 1; }\n");
        holdLegacy(LIVE_PID);
        const engine = engineOn();
        const started = performance.now();
        await engine.ensureIndexed();
        expect(performance.now() - started).toBeLessThan(5_000);
        expect(engine.hasFreshIndex()).toBe(true);
        expect((await engine.getChunksBySymbolExact("lockedTarget")).length).toBe(1);
        expect(savedSymbols()).not.toContain("lockedTarget");
        release();
        await vi.waitFor(() => expect(savedSymbols()).toContain("lockedTarget"), { timeout: 5_000, interval: 50 });
    });

    it("keeps the reconciled index when saving it fails, and saves it again shortly", async () => {
        fs.writeFileSync(path.join(root, "a.ts"), "export function retriedTarget() { return 1; }\n");
        const realRename = fs.renameSync;
        let failures = 0;
        vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
            if (failures === 0 && String(to) === dbPath) {
                failures++;
                throw Object.assign(new Error("EIO: i/o error, rename"), { code: "EIO" });
            }
            realRename(from, to);
        });
        const engine = engineOn();
        await engine.ensureIndexed();
        expect(failures).toBe(1);
        expect(engine.hasFreshIndex()).toBe(true);
        expect((await engine.getChunksBySymbolExact("retriedTarget")).length).toBe(1);
        await vi.waitFor(() => expect(savedSymbols()).toContain("retriedTarget"), { timeout: 5_000, interval: 50 });
    });

    it("reports a failed save as a rejection, never as a throw out of saveAsync, saveSoon or setMetadata", async () => {
        const engine = engineOn();
        await engine.ensureIndexed();
        const db = await open();
        const realRename = fs.renameSync;
        let failing = true;
        vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
            if (failing && String(to) === dbPath) throw Object.assign(new Error("EIO: i/o error, rename"), { code: "EIO" });
            realRename(from, to);
        });
        let pending: Promise<void> | undefined;
        expect(() => { pending = db.saveAsync(); }).not.toThrow();
        await expect(pending).rejects.toThrow(/EIO/);
        expect(() => db.saveSoon()).not.toThrow();
        expect(() => engine.setMetadata("nreki_master_plan", "PLAN.md")).not.toThrow();
        failing = false;
        engine.setMetadata("nreki_master_plan", "PLAN.md");
        await vi.waitFor(() => expect(savedMeta("nreki_master_plan")).toBe("PLAN.md"), { timeout: 5_000, interval: 50 });
    });

    it("logs a debounced save that fails again instead of throwing out of its timer", async () => {
        fs.writeFileSync(path.join(root, "a.ts"), "export function stillServed() { return 1; }\n");
        const realRename = fs.renameSync;
        let failures = 0;
        vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
            if (failures < 2 && String(to) === dbPath) {
                failures++;
                throw Object.assign(new Error("EIO: i/o error, rename"), { code: "EIO" });
            }
            realRename(from, to);
        });
        const warn = vi.spyOn(logger, "warn");
        const engine = engineOn();
        await engine.ensureIndexed();
        await vi.waitFor(() => expect(warn.mock.calls.some(([message]) => message.startsWith("Deferred DB save failed"))).toBe(true),
            { timeout: 5_000, interval: 50 });
        expect(failures).toBe(2);
        expect(engine.hasFreshIndex()).toBe(true);
        expect((await engine.getChunksBySymbolExact("stillServed")).length).toBe(1);
    });

    it("saveAsync never blocks the event loop on a lock another writer takes as it saves", async () => {
        const db = await open();
        holdOwned(LIVE_PID);
        NrekiDB.LOCK_WAIT_MS = 2_000;
        const realLstat = fs.lstatSync;
        // The lock was free when this writer looked, and taken an instant later.
        vi.spyOn(fs, "lstatSync").mockImplementation((target, options) =>
            String(target) === lock && options?.throwIfNoEntry === false ? undefined : realLstat(target, options));
        let pending: Promise<void> | undefined;
        expect(elapsed(() => { pending = db.saveAsync(); })).toBeLessThan(1_000);
        db.setMetadata("written_after_wait", "yes");
        release();
        await pending;
        expect(savedMeta("written_after_wait")).toBe("yes");
    });

    it("returns from metadata and engram writes at once while another process holds the lock, then saves them", async () => {
        const file = path.join(root, "a.ts");
        fs.writeFileSync(file, "export function noted() { return 1; }\n");
        const engine = engineOn();
        await engine.ensureIndexed();
        const db = await open();
        holdLegacy(LIVE_PID);
        expect(elapsed(() => engine.setMetadata("nreki_master_plan", "PLAN.md"))).toBeLessThan(1_000);
        expect(elapsed(() => db.upsertEngram(file, "noted", "h", "kept note"))).toBeLessThan(1_000);
        expect(elapsed(() => db.upsertEngram(file, "dropped", "h", "deleted note"))).toBeLessThan(1_000);
        expect(elapsed(() => db.renameEngram(file, "noted", "Noted.noted"))).toBeLessThan(1_000);
        expect(elapsed(() => db.deleteEngram(file, "dropped"))).toBeLessThan(1_000);
        release();
        await vi.waitFor(() => {
            expect(savedEngrams()).toEqual(["Noted.noted=kept note"]);
            expect(savedMeta("nreki_master_plan")).toBe("PLAN.md");
        }, { timeout: 5_000, interval: 50 });
    });

    it("releases the database even when its final save cannot take the lock", async () => {
        const db = await open();
        holdOwned(LIVE_PID);
        NrekiDB.LOCK_WAIT_MS = 300;
        expect(() => db.close()).toThrow(/busy/);
        expect(db.ready).toBe(false);
        expect(elapsed(() => db.close())).toBeLessThan(100); // closed: no second wait
    });
});
