/**
 * Review of 30db2f6 (Route B): error and recovery paths, each reproduced first.
 * - A read error on .nreki.db deleted it and published an empty image over the only copy of
 *   NREKI 13.5's memory; a damaged image stopped NREKI from starting at all.
 * - With the persistent trust key unavailable, a note was "saved" under a key no later process
 *   has, and the user's signed rows were moved to quarantine as if they were planted.
 * - outline deleted an engram another session had just rewritten (same code, new text).
 * - trust-db archived a source whose restoration failed, and so stopped offering it.
 * - Two databases kept in one folder shared one memory file.
 * - Deleting memory.sqlite brought the old notes back when the process that imported them
 *   died before saving its image.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { DatabaseSync, StatementSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NrekiDB } from "../src/database.js";
import { MemoryStore } from "../src/memory-store.js";
import { adoptQuarantine, inspectQuarantine } from "../src/init/trust-db.js";
import { resetTrustKeyCache } from "../src/utils/trust.js";
import { legacyMemoryIn, writeLegacyImage } from "./legacy-image.js";

const repoRoot = path.resolve(__dirname, "..");
const tsxCli = path.join(repoRoot, "node_modules", "tsx", "dist", "cli.mjs");
const helper = path.join(repoRoot, "tests", "memory-process.ts");

describe("memory recovery paths", () => {
    let root: string;
    let dbPath: string;
    let memoryFile: string;
    let file: string;
    const scratch: string[] = [];
    const trustDir = process.env.NREKI_TRUST_DIR;
    const limits = { wait: MemoryStore.WAIT_MS, lock: NrekiDB.LOCK_WAIT_MS };

    const tmp = (prefix: string): string => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
        scratch.push(dir);
        return dir;
    };
    const useTrustDir = (dir: string | undefined): void => {
        if (dir === undefined) delete process.env.NREKI_TRUST_DIR;
        else process.env.NREKI_TRUST_DIR = dir;
        resetTrustKeyCache();
    };
    /** A trust folder that cannot be created: the key falls back to one held in memory only. */
    const breakTrustKey = (): void => {
        const blocker = path.join(tmp("nreki-no-trust-"), "a-file");
        fs.writeFileSync(blocker, "not a folder");
        useTrustDir(path.join(blocker, "trust"));
    };
    const open = async (target = dbPath, projectRoot = root): Promise<NrekiDB> => {
        const db = new NrekiDB(target, projectRoot);
        await db.initialize();
        return db;
    };
    const rowsIn = (sqlite: string, table: string): number => {
        const raw = new DatabaseSync(sqlite, { readOnly: true });
        try {
            return Number(raw.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()?.n ?? 0);
        } finally {
            raw.close();
        }
    };
    const quarantined = (): string[] => {
        try { return fs.readdirSync(path.join(root, ".nreki", "quarantine")); } catch { return []; }
    };

    beforeEach(() => {
        root = tmp("nreki-memory-recovery-");
        dbPath = path.join(root, ".nreki.db");
        memoryFile = path.join(root, ".nreki", "memory.sqlite");
        file = path.join(root, "a.ts");
        fs.writeFileSync(file, "export function target() { return 1; }\n");
    });
    afterEach(() => {
        vi.restoreAllMocks();
        MemoryStore.WAIT_MS = limits.wait;
        NrekiDB.LOCK_WAIT_MS = limits.lock;
        useTrustDir(trustDir);
        for (const dir of scratch.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
    });

    it("never deletes or saves over the old database when reading it fails, and imports it once it can be read", async () => {
        await writeLegacyImage(dbPath, root, [[file, "target", "h1", "only copy"]], { nreki_scratchpad: "only notes" });
        const before = fs.readFileSync(dbPath);
        const realRead = fs.readFileSync;
        let failed = false;
        vi.spyOn(fs, "readFileSync").mockImplementation((target, options) => {
            if (!failed && path.resolve(String(target)) === dbPath) {
                failed = true;
                throw Object.assign(new Error("EIO: i/o error, read"), { code: "EIO" });
            }
            return realRead(target, options);
        });
        const db = await open();
        expect(failed).toBe(true);
        db.close();
        vi.restoreAllMocks();
        expect(fs.readFileSync(dbPath).equals(before)).toBe(true);
        expect(quarantined()).toEqual([]);

        const again = await open();
        expect(again.getEngramsForFile(file).get("target")?.insight).toBe("only copy");
        expect(again.getMemoryNote("nreki_scratchpad")).toBe("only notes");
        again.close();
    });

    it("starts on a damaged database, keeping its bytes in quarantine", async () => {
        const garbage = Buffer.from("this is not a sqlite database ".repeat(100));
        fs.writeFileSync(dbPath, garbage);
        const db = await open();
        expect(db.writeMemory({ notes: [["nreki_scratchpad", "after the damage"]] }).state).toBe("saved");
        db.close();
        const moved = quarantined().filter(name => name.startsWith(".nreki.db."));
        expect(moved).toHaveLength(1);
        expect(fs.readFileSync(path.join(root, ".nreki", "quarantine", moved[0])).equals(garbage)).toBe(true);
    });

    it("rebuilds a damaged files table while preserving notes and the original bytes", async () => {
        const db = await open();
        db.upsertFile("src/before.ts", "h".padEnd(64, "0"), 1, 1);
        expect(db.writeMemory({ notes: [["nreki_scratchpad", "keep this note"]] }).state).toBe("saved");
        db.save();
        db.close();

        const raw = new DatabaseSync(dbPath, { readOnly: true });
        let page: number;
        try {
            page = Number(raw.prepare("SELECT rootpage FROM sqlite_master WHERE name='files' AND type='table'").get()?.rootpage);
        } finally {
            raw.close();
        }
        const image = fs.readFileSync(dbPath);
        const pageSize = image.readUInt16BE(16) === 1 ? 65536 : image.readUInt16BE(16);
        expect(page).toBeGreaterThan(1);
        expect(page * pageSize).toBeLessThanOrEqual(image.length);
        image.fill(0xff, (page - 1) * pageSize, page * pageSize);
        fs.writeFileSync(dbPath, image);
        const damaged = new DatabaseSync(dbPath, { readOnly: true });
        try {
            expect(Number(damaged.prepare("SELECT COUNT(*) AS n FROM sqlite_master").get()?.n)).toBeGreaterThan(0);
            expect(damaged.prepare("PRAGMA quick_check(1)").get()?.quick_check).not.toBe("ok");
        } finally {
            damaged.close();
        }

        const rebuilt = await open();
        expect(rebuilt.getMemoryNote("nreki_scratchpad")).toBe("keep this note");
        rebuilt.upsertFile("src/after.ts", "h".padEnd(64, "0"), 1, 1);
        rebuilt.save();
        rebuilt.close();
        expect(rowsIn(dbPath, "files")).toBe(1);
        const moved = quarantined().filter(name => name.startsWith(".nreki.db."));
        expect(moved).toHaveLength(1);
        expect(fs.readFileSync(path.join(root, ".nreki", "quarantine", moved[0])).equals(image)).toBe(true);
        const again = await open();
        expect(again.getMemoryNote("nreki_scratchpad")).toBe("keep this note");
        again.close();
        expect(quarantined().filter(name => name.startsWith(".nreki.db."))).toEqual(moved);
    });

    it("keeps a replacement image if stat fails before a save", async () => {
        const session = await open();
        session.save();
        const replacement = Buffer.from("only copy on disk".repeat(128));
        fs.writeFileSync(dbPath, replacement);
        const stat = fs.statSync;
        const spy = vi.spyOn(fs, "statSync").mockImplementation((target, options) => {
            if (path.resolve(String(target)) === dbPath) throw Object.assign(new Error("stat failed"), { code: "EIO" });
            return stat(target, options);
        });
        try {
            session.save();
        } finally {
            spy.mockRestore();
            session.close();
        }
        expect(fs.readFileSync(dbPath)).toEqual(replacement);
        expect(quarantined()).toEqual([]);
    });

    it.each(["damaged", "foreign"])("keeps the only %s image across saves and restarts until quarantine succeeds", async (kind) => {
        if (kind === "foreign") {
            useTrustDir(tmp("nreki-foreign-trust-"));
            await writeLegacyImage(dbPath, root, [[file, "target", "h1", "recover me"]], {});
            useTrustDir(trustDir);
        } else {
            fs.writeFileSync(dbPath, Buffer.from("damaged index image".repeat(100)));
        }
        const original = fs.readFileSync(dbPath);
        const quarantine = path.join(root, ".nreki", "quarantine");
        fs.mkdirSync(path.dirname(quarantine), { recursive: true });
        fs.writeFileSync(quarantine, "a file blocks the quarantine directory");

        for (let restart = 0; restart < 2; restart++) {
            const db = await open();
            try {
                db.save();
                await db.saveAsync();
            } finally {
                db.close();
            }
            expect(fs.readFileSync(dbPath)).toEqual(original);
        }

        fs.unlinkSync(quarantine);
        const recovered = await open();
        recovered.close();
        const copies = quarantined().filter(name => name.startsWith(".nreki.db."));
        expect(copies).toHaveLength(1);
        expect(fs.readFileSync(path.join(quarantine, copies[0]))).toEqual(original);
    });

    it("does not move a database that another process replaced after this one examined it", async () => {
        useTrustDir(tmp("nreki-foreign-trust-"));
        await writeLegacyImage(dbPath, root, [[file, "target", "h1", "theirs"]], {});
        useTrustDir(trustDir);
        const fresh = path.join(tmp("nreki-fresh-image-"), ".nreki.db");
        await writeLegacyImage(fresh, root, [[file, "target", "h2", "mine"]], {});
        const realMkdir = fs.mkdirSync;
        let swapped = false;
        // Just before this process takes the index lock to move the untrusted file aside,
        // another process saves its own (trusted) image there.
        vi.spyOn(fs, "mkdirSync").mockImplementation((target, options) => {
            if (!swapped && path.resolve(String(target)) === path.join(root, ".nreki")) {
                swapped = true;
                fs.copyFileSync(fresh, dbPath);
            }
            return realMkdir(target, options);
        });
        const db = await open();
        expect(swapped).toBe(true);
        expect(quarantined()).toEqual([]);
        db.close();
        // A fresh reader can still import the replacement that this session never examined.
        expect((await legacyMemoryIn(dbPath)).engrams).toEqual([[file, "target", "h2", "mine"]]);
        const next = await open();
        try {
            expect(next.getEngramsForFile(file).get("target")?.insight).toBe("mine");
        } finally {
            next.close();
        }
    });

    it("keeps saving its own index when another process moved the examined image away first", async () => {
        useTrustDir(tmp("nreki-foreign-trust-"));
        await writeLegacyImage(dbPath, root, [[file, "target", "h1", "theirs"]], {});
        useTrustDir(trustDir);
        const elsewhere = path.join(tmp("nreki-moved-image-"), ".nreki.db");
        const realMkdir = fs.mkdirSync;
        let moved = false;
        // Just before this process takes the index lock, another process moves the same untrusted
        // file into its own quarantine: nothing is left here to protect.
        vi.spyOn(fs, "mkdirSync").mockImplementation((target, options) => {
            if (!moved && path.resolve(String(target)) === path.join(root, ".nreki")) {
                moved = true;
                fs.renameSync(dbPath, elsewhere);
            }
            return realMkdir(target, options);
        });
        const db = await open();
        expect(moved).toBe(true);
        expect(quarantined()).toEqual([]);
        db.setMetadata("audit_probe", "saved by this session");
        db.save();
        db.close();
        expect(fs.existsSync(dbPath)).toBe(true);
        const next = await open();
        try {
            expect(next.getMetadata("audit_probe")).toBe("saved by this session");
        } finally {
            next.close();
        }
    });

    it("preserves a foreign image installed while an existing session is running", async () => {
        const replacement = path.join(tmp("nreki-foreign-image-"), ".nreki.db");
        useTrustDir(tmp("nreki-foreign-trust-"));
        await writeLegacyImage(replacement, root, [[file, "target", "h1", "recover later"]], {});
        useTrustDir(trustDir);
        const expected = fs.readFileSync(replacement);
        const live = await open();
        try {
            live.save();
            fs.copyFileSync(replacement, dbPath + ".replacement");
            fs.renameSync(dbPath + ".replacement", dbPath);
            await live.saveAsync();
        } finally {
            live.close();
        }
        expect(fs.readFileSync(dbPath).equals(expected)).toBe(true);
        const next = await open();
        next.close();
        const copies = quarantined().filter(name => name.startsWith(".nreki.db."));
        expect(copies).toHaveLength(1);
        expect(fs.readFileSync(path.join(root, ".nreki", "quarantine", copies[0])).equals(expected)).toBe(true);
    });

    it("stops saving quietly, like for a foreign image, when a damaged image replaces the index mid-session", async () => {
        const garbage = Buffer.from("not an index image ".repeat(200));
        const live = await open();
        try {
            live.save();
            fs.writeFileSync(dbPath + ".replacement", garbage);
            fs.renameSync(dbPath + ".replacement", dbPath);
            live.setMetadata("audit_probe", "after the damage");
            await expect(live.saveAsync()).resolves.toBeUndefined();
            expect(() => live.save()).not.toThrow();
        } finally {
            expect(() => live.close()).not.toThrow();
        }
        expect(fs.readFileSync(dbPath).equals(garbage)).toBe(true);
    });

    it("refuses to save memory while the persistent trust key is unavailable, and moves nothing to quarantine", async () => {
        const db = await open();
        expect(db.upsertEngram(file, "target", "h1", "signed note").state).toBe("saved");
        expect(db.writeMemory({ notes: [["nreki_scratchpad", "signed notes"]] }).state).toBe("saved");
        db.close();
        const image = fs.readFileSync(dbPath);

        breakTrustKey();
        const blind = await open();
        try {
            const refused = blind.writeMemory({ notes: [["nreki_scratchpad", "unverifiable later"]] });
            expect(refused.state).toBe("failed");
            expect(refused.state === "failed" ? refused.reason : "").toMatch(/trust key/);
        } finally {
            blind.close();
        }
        expect(quarantined()).toEqual([]);
        expect(fs.readFileSync(dbPath).equals(image)).toBe(true);
        expect(rowsIn(memoryFile, "engrams")).toBe(1);

        useTrustDir(trustDir);
        const back = await open();
        try {
            expect(back.getEngramsForFile(file).get("target")?.insight).toBe("signed note");
            expect(back.getMemoryNote("nreki_scratchpad")).toBe("signed notes");
        } finally {
            back.close();
        }
    });

    it("an outline's cleanup keeps an engram another session rewrote on the same code", () => {
        const stale = new MemoryStore(memoryFile, root);
        const fresh = new MemoryStore(memoryFile, root);
        try {
            stale.write({ engram: { file, symbol: "target", astHash: "h1", insight: "returns one" } });
            const examined = stale.engramsForFile(file).get("target");
            expect(examined).toEqual({ astHash: "h1", insight: "returns one" });
            fresh.write({ engram: { file, symbol: "target", astHash: "h1", insight: "ASSERT returns a number" } });
            const tidied = stale.tidy(file, [{ symbol: "target", astHash: "h1", insight: "returns one" }], []);
            expect(tidied).toEqual({ state: "saved", forgotten: 0, rekeyed: 0 });
            expect(fresh.engramsForFile(file).get("target")).toEqual({ astHash: "h1", insight: "ASSERT returns a number" });
            expect(stale.tidy(file, [{ symbol: "target", astHash: "h1", insight: "ASSERT returns a number" }], []))
                .toEqual({ state: "saved", forgotten: 1, rekeyed: 0 });
        } finally {
            stale.close();
            fresh.close();
        }
    });

    it("trust-db keeps offering a source whose restoration failed, and reports the failure", async () => {
        useTrustDir(tmp("nreki-foreign-trust-"));
        await writeLegacyImage(dbPath, root, [[file, "target", "h1", "their note"]], { nreki_scratchpad: "their notes" });
        useTrustDir(trustDir);
        const db = await open();
        expect(db.writeMemory({ notes: [["nreki_master_plan", "PLAN.md"]] }).state).toBe("saved");
        db.close();
        const report = await inspectQuarantine(root);
        expect(report.db?.engrams).toHaveLength(1);

        MemoryStore.WAIT_MS = 200;
        const holder = new DatabaseSync(memoryFile);
        let adopted: Awaited<ReturnType<typeof adoptQuarantine>>;
        try {
            holder.exec("BEGIN IMMEDIATE");
            adopted = await adoptQuarantine(root, report);
        } finally {
            holder.close();
        }
        expect(adopted.engrams).toBe(0);
        expect(adopted.failed.length).toBeGreaterThan(0);
        expect(adopted.rejected).toEqual([]);
        expect((await inspectQuarantine(root)).db?.file).toBe(report.db?.file);

        const retried = await adoptQuarantine(root, await inspectQuarantine(root));
        expect(retried).toMatchObject({ engrams: 1, notes: true, failed: [] });
        expect((await inspectQuarantine(root)).db).toBeUndefined();
    });

    it("keeps the memory of two databases in one folder apart", async () => {
        const first = path.join(root, "projectA.sqlite");
        const second = path.join(root, "projectB.sqlite");
        expect(MemoryStore.fileFor(first)).not.toBe(MemoryStore.fileFor(second));
        const a = await open(first, root);
        const b = await open(second, root);
        a.writeMemory({ notes: [["nreki_scratchpad", "notes of A"]] });
        b.writeMemory({ notes: [["nreki_scratchpad", "notes of B"]] });
        expect(a.getMemoryNote("nreki_scratchpad")).toBe("notes of A");
        expect(b.getMemoryNote("nreki_scratchpad")).toBe("notes of B");
        a.close();
        b.close();
        expect(MemoryStore.fileFor(dbPath)).toBe(memoryFile);
    });

    it("does not bring old notes back when memory.sqlite is deleted after an importer died without closing", async () => {
        await writeLegacyImage(dbPath, root, [[file, "target", "h1", "old note"]], { nreki_scratchpad: "old notes" });
        const run = spawnSync(process.execPath, [tsxCli, helper, "migrate-and-die", root, dbPath], { cwd: repoRoot, encoding: "utf8", timeout: 90_000 });
        expect(run.status, run.stderr).toBe(0);
        expect(rowsIn(memoryFile, "notes")).toBe(1);
        fs.rmSync(memoryFile);
        const db = await open();
        try {
            expect(db.getMemoryNote("nreki_scratchpad")).toBeNull();
            expect(db.getEngramsForFile(file).size).toBe(0);
        } finally {
            db.close();
        }
    });

    it("removes from the live file only the unsigned rows its quarantine copy holds", () => {
        useTrustDir(tmp("nreki-foreign-trust-"));
        const planted = new MemoryStore(memoryFile, root);
        planted.write({ engram: { file, symbol: "first", astHash: "h1", insight: "planted before the copy" } });
        planted.close();
        useTrustDir(trustDir);
        const realRun = StatementSync.prototype.run;
        let copied = false;
        vi.spyOn(StatementSync.prototype, "run").mockImplementation(function (this: StatementSync, ...params) {
            const result = realRun.apply(this, params);
            if (!copied && this.sourceSQL === "VACUUM INTO ?") {
                copied = true;
                // A row written between the copy and the cleanup is not in the copy.
                const raw = new DatabaseSync(memoryFile);
                raw.prepare("INSERT INTO engrams (path, symbol_name, ast_hash, insight, tag) VALUES (?, ?, ?, ?, ?)")
                    .run("a.ts", "second", "h2", "written after the copy", "f".repeat(64));
                raw.close();
            }
            return result;
        });
        const own = new MemoryStore(memoryFile, root);
        try {
            expect(own.engramsForFile(file).size).toBe(0);
            expect(copied).toBe(true);
            const live = new DatabaseSync(memoryFile, { readOnly: true });
            try {
                expect(live.prepare("SELECT symbol_name FROM engrams ORDER BY symbol_name").all().map(r => r.symbol_name)).toEqual(["second"]);
            } finally {
                live.close();
            }
        } finally {
            own.close();
        }
    });

    it("says clearly that memory is locked when a write in another process stalls past the wait", () => {
        MemoryStore.WAIT_MS = 200;
        const store = new MemoryStore(memoryFile, root);
        expect(store.write({ notes: [["nreki_scratchpad", "before"]] }).state).toBe("saved");
        const holder = new DatabaseSync(memoryFile);
        try {
            holder.exec("BEGIN EXCLUSIVE");
            expect(() => store.note("nreki_scratchpad")).toThrow(/memory is locked by another NREKI process/i);
        } finally {
            holder.close();
            store.close();
        }
    });
});
