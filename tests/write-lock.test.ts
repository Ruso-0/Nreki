/**
 * The index lock: one NREKI process at a time stamps, merges, exports and renames the
 * .nreki.db image. It is SQLite's write lock (BEGIN IMMEDIATE) on the empty file
 * .nreki/index-lock.sqlite, held by the operating system for its process: a holder that is
 * only suspended keeps it however long, and one that dies frees it at once
 * (tests/memory-processes.test.ts runs that across processes). There is no staleness to judge,
 * so no lock is ever taken from a live holder.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import initSqlJs, { type Database } from "sql.js";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NrekiDB } from "../src/database.js";
import { NrekiEngine } from "../src/engine.js";
import { logger } from "../src/utils/logger.js";

describe("the index lock shared by NREKI processes", () => {
    let sqlite: Awaited<ReturnType<typeof initSqlJs>>;
    let root: string;
    let dbPath: string;
    let lockFile: string;
    const dbs: NrekiDB[] = [];
    const engines: NrekiEngine[] = [];
    const holders: DatabaseSync[] = [];
    const limits = { wait: NrekiDB.LOCK_WAIT_MS };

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
    /** Another writer takes the lock, as a NREKI process in the middle of its save holds it. */
    const hold = (): DatabaseSync => {
        fs.mkdirSync(path.dirname(lockFile), { recursive: true });
        const holder = new DatabaseSync(lockFile);
        holder.exec("BEGIN IMMEDIATE");
        holders.push(holder);
        return holder;
    };
    const release = (holder: DatabaseSync) => {
        try {
            holder.close();
        } catch {
            // Released already.
        }
    };
    /** Whether a third writer could take the lock right now. */
    const lockIsFree = (): boolean => {
        const probe = new DatabaseSync(lockFile);
        try {
            probe.exec("PRAGMA busy_timeout = 0");
            probe.exec("BEGIN IMMEDIATE");
            probe.exec("ROLLBACK");
            return true;
        } catch {
            return false;
        } finally {
            probe.close();
        }
    };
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
        lockFile = path.join(root, ".nreki", "index-lock.sqlite");
    });
    afterEach(() => {
        vi.restoreAllMocks();
        for (const holder of holders.splice(0)) release(holder);
        NrekiDB.LOCK_WAIT_MS = limits.wait;
        for (const engine of engines.splice(0)) engine.shutdown();
        for (const db of dbs.splice(0)) db.close();
        fs.rmSync(root, { recursive: true, force: true });
    });

    it("holds the lock on an empty .nreki/index-lock.sqlite only while it saves", async () => {
        const db = await open();
        const realOpen = fs.openSync;
        const heldDuringSave: boolean[] = [];
        vi.spyOn(fs, "openSync").mockImplementation((target, flags, mode) => {
            if (String(target).startsWith(`${dbPath}.`) && String(target).endsWith(".tmp")) heldDuringSave.push(!lockIsFree());
            return realOpen(target, flags, mode);
        });
        db.setMetadata("probe", "saved");
        db.save();
        expect(heldDuringSave).toEqual([true]);
        expect(lockIsFree()).toBe(true);
        expect(fs.statSync(lockFile).size).toBe(0);
        expect(savedMeta("probe")).toBe("saved");
    });

    it("never takes the lock from a live holder, however long ago it took it", async () => {
        const db = await open();
        const holder = hold();
        NrekiDB.LOCK_WAIT_MS = 300;
        const realNow = Date.now.bind(Date);
        vi.spyOn(Date, "now").mockImplementation(() => realNow() + 3_600_000);
        db.setMetadata("probe", "waited");
        expect(() => db.save()).toThrow(/busy/);
        expect(lockIsFree()).toBe(false);
        expect(savedMeta("probe")).toBeUndefined();
        release(holder);
        db.save();
        expect(savedMeta("probe")).toBe("waited");
    });

    it("saveAsync returns at once while another writer holds the lock, and saves once it is released", async () => {
        const db = await open();
        const holder = hold();
        NrekiDB.LOCK_WAIT_MS = 2_000;
        let pending: Promise<void> | undefined;
        expect(elapsed(() => { pending = db.saveAsync(); })).toBeLessThan(1_000);
        db.setMetadata("written_after_wait", "yes");
        await new Promise(resolve => setTimeout(resolve, 100));
        expect(savedMeta("written_after_wait")).toBeUndefined();
        release(holder);
        const started = performance.now();
        await expect(pending).resolves.toBeUndefined();
        expect(performance.now() - started).toBeLessThan(5_000);
        expect(savedMeta("written_after_wait")).toBe("yes");
    });

    it("serves the reconciled index from memory while another process holds the lock, then saves it", async () => {
        fs.writeFileSync(path.join(root, "a.ts"), "export function lockedTarget() { return 1; }\n");
        const holder = hold();
        const engine = engineOn();
        const started = performance.now();
        await engine.ensureIndexed();
        expect(performance.now() - started).toBeLessThan(5_000);
        expect(engine.hasFreshIndex()).toBe(true);
        expect((await engine.getChunksBySymbolExact("lockedTarget")).length).toBe(1);
        expect(savedSymbols()).not.toContain("lockedTarget");
        release(holder);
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
        expect(() => engine.setMetadata("nreki_plan_last_drift", "1234")).not.toThrow();
        failing = false;
        engine.setMetadata("nreki_plan_last_drift", "1234");
        await vi.waitFor(() => expect(savedMeta("nreki_plan_last_drift")).toBe("1234"), { timeout: 5_000, interval: 50 });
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

    it("returns from metadata writes at once while another process holds the lock and saves them later; engrams are saved at once", async () => {
        const file = path.join(root, "a.ts");
        fs.writeFileSync(file, "export function noted() { return 1; }\n");
        const engine = engineOn();
        await engine.ensureIndexed();
        const db = await open();
        const reader = await open();
        const holder = hold();
        expect(elapsed(() => engine.setMetadata("nreki_plan_last_drift", "1234"))).toBeLessThan(1_000);
        const writes = [
            db.upsertEngram(file, "noted", "h", "kept note"),
            db.upsertEngram(file, "dropped", "h", "deleted note"),
            db.memory.tidy(file, [{ symbol: "dropped", astHash: "h", insight: "deleted note" }],
                [{ from: "noted", to: "Noted.noted", astHash: "h", insight: "kept note" }]),
        ];
        expect(writes.map(w => w.state)).toEqual(["saved", "saved", "saved"]);
        expect(reader.getEngramsForFile(file)).toEqual(new Map([["Noted.noted", { astHash: "h", insight: "kept note" }]]));
        release(holder);
        await vi.waitFor(() => expect(savedMeta("nreki_plan_last_drift")).toBe("1234"), { timeout: 5_000, interval: 50 });
    });

    it("releases the database even when its final save cannot take the lock", async () => {
        const db = await open();
        hold();
        NrekiDB.LOCK_WAIT_MS = 300;
        expect(() => db.close()).toThrow(/busy/);
        expect(db.ready).toBe(false);
        expect(elapsed(() => db.close())).toBeLessThan(100); // closed: no second wait
    });
});
