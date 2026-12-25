/**
 * Route B: memory (engrams, memorize notes, the plan pointer) lives in .nreki/memory.sqlite,
 * read and written through node:sqlite one transaction at a time, instead of inside the
 * .nreki.db image that a save rewrites whole. Every row carries its own signature, so a file
 * shipped with a repository never feeds the agent planted notes. The old image's memory is
 * imported once, read-only.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NrekiDB } from "../src/database.js";
import { MemoryStore, stateFileFor } from "../src/memory-store.js";
import { adoptQuarantine, inspectQuarantine } from "../src/init/trust-db.js";
import { resetTrustKeyCache } from "../src/utils/trust.js";
import { legacyMemoryIn, writeLegacyImage } from "./legacy-image.js";
import { codeOf } from "../src/utils/errors.js";

describe("memory in .nreki/memory.sqlite", () => {
    let root: string;
    let dbPath: string;
    let memoryFile: string;
    let file: string;
    const scratch: string[] = [];
    const trustDir = process.env.NREKI_TRUST_DIR;
    const wait = MemoryStore.WAIT_MS;

    const tmp = (prefix: string): string => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
        scratch.push(dir);
        return dir;
    };
    /** Signs with the key in `dir`, as another user (or machine) would. */
    const useTrustDir = (dir: string | undefined): void => {
        if (dir === undefined) delete process.env.NREKI_TRUST_DIR;
        else process.env.NREKI_TRUST_DIR = dir;
        resetTrustKeyCache();
    };
    const open = (): MemoryStore => new MemoryStore(memoryFile, root);

    beforeEach(() => {
        root = tmp("nreki-memory-store-");
        dbPath = path.join(root, ".nreki.db");
        memoryFile = path.join(root, ".nreki", "memory.sqlite");
        file = path.join(root, "a.ts");
        fs.writeFileSync(file, "export function target() { return 1; }\n");
    });
    afterEach(() => {
        vi.restoreAllMocks();
        MemoryStore.WAIT_MS = wait;
        useTrustDir(trustDir);
        for (const dir of scratch.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
    });

    it("lives next to the index, in .nreki/memory.sqlite, created by the first write", async () => {
        expect(MemoryStore.fileFor(dbPath)).toBe(memoryFile);
        expect(MemoryStore.fileFor(":memory:")).toBe(":memory:");
        const db = new NrekiDB(dbPath, root);
        await db.initialize();
        expect(fs.existsSync(memoryFile)).toBe(false);
        expect(db.writeMemory({ notes: [["nreki_scratchpad", "first note"]] })).toEqual({ state: "saved" });
        expect(fs.existsSync(memoryFile)).toBe(true);
        expect(db.getMemoryNote("nreki_scratchpad")).toBe("first note");
        db.close();
    });

    it("uses one memory file and index lock per index, including case variants before the first save", async () => {
        const variant = path.join(root, ".NREKI.DB");
        const aliases = fs.existsSync(path.join(root, "A.TS"));
        const first = new NrekiDB(variant, root);
        const second = new NrekiDB(dbPath, root);
        await first.initialize();
        await second.initialize();
        try {
            expect(first.writeMemory({ notes: [["nreki_scratchpad", "from variant"]] }).state).toBe("saved");
            expect(second.getMemoryNote("nreki_scratchpad")).toBe(aliases ? "from variant" : null);
            first.save();
            expect(fs.existsSync(dbPath)).toBe(aliases);
            expect(fs.existsSync(stateFileFor(dbPath, "index-lock"))).toBe(aliases);
        } finally {
            first.close();
            second.close();
        }

        // trust-db opened under the usual name can review an alias's quarantined image.
        const quarantine = path.join(root, ".nreki", "quarantine");
        fs.mkdirSync(quarantine, { recursive: true });
        fs.copyFileSync(variant, path.join(quarantine, ".NREKI.DB.2026-12-07T00-00-00-000Z"));
        expect(Boolean((await inspectQuarantine(root)).db)).toBe(aliases);
    });

    it("keeps every change two processes make to one memory file", () => {
        const first = open();
        const second = open();
        try {
            expect(first.write({ engram: { file, symbol: "target", astHash: "h1", insight: "from the first" } }).state).toBe("saved");
            expect(second.write({ notes: [["nreki_scratchpad", "from the second"]] }).state).toBe("saved");
            expect(second.write({ engram: { file, symbol: "other", astHash: "h2", insight: "also from the second" } }).state).toBe("saved");
            expect(first.write({ notes: [["nreki_master_plan", "PLAN.md"]] }).state).toBe("saved");
            for (const store of [first, second]) {
                expect(store.engramsForFile(file)).toEqual(new Map([
                    ["other", { astHash: "h2", insight: "also from the second" }],
                    ["target", { astHash: "h1", insight: "from the first" }],
                ]));
                expect(store.note("nreki_scratchpad")).toBe("from the second");
                expect(store.note("nreki_master_plan")).toBe("PLAN.md");
            }
        } finally {
            first.close();
            second.close();
        }
    });

    it("says why a write the disk refuses failed, and leaves nothing of it behind", () => {
        const store = open();
        try {
            expect(store.write({ notes: [["nreki_scratchpad", "before"]] }).state).toBe("saved");
            const realExec = DatabaseSync.prototype.exec;
            const full = vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (this: DatabaseSync, sql: string): void {
                if (sql === "COMMIT") {
                    throw Object.assign(new Error("database or disk is full"), { code: "ERR_SQLITE_ERROR", errcode: 13, errstr: "database or disk is full" });
                }
                realExec.call(this, sql);
            });
            const refused = store.write({ notes: [["nreki_scratchpad", "refused"]] });
            full.mockRestore();
            expect(refused.state).toBe("failed");
            expect(refused.state === "failed" ? refused.reason : "").toContain("disk is full");
            expect(store.note("nreki_scratchpad")).toBe("before");
            expect(store.write({ notes: [["nreki_scratchpad", "after"]] }).state).toBe("saved");
            expect(store.note("nreki_scratchpad")).toBe("after");
        } finally {
            store.close();
        }
    });

    it("answers that nothing was written while another process keeps the memory file locked", () => {
        MemoryStore.WAIT_MS = 200;
        const store = open();
        expect(store.write({ notes: [["nreki_scratchpad", "before"]] }).state).toBe("saved");
        const other = new DatabaseSync(memoryFile);
        try {
            other.exec("BEGIN IMMEDIATE");
            const started = performance.now();
            const blocked = store.write({ notes: [["nreki_scratchpad", "blocked"]] });
            expect(performance.now() - started).toBeLessThan(2_000);
            expect(blocked.state).toBe("failed");
            expect(blocked.state === "failed" ? blocked.reason : "").toMatch(/locked/);
            other.exec("ROLLBACK");
            expect(store.note("nreki_scratchpad")).toBe("before");
        } finally {
            other.close();
            store.close();
        }
    });

    it("deletes only the engram revision it examined, never one another process anchored since", () => {
        const stale = open();
        const fresh = open();
        try {
            stale.write({ engram: { file, symbol: "target", astHash: "h1", insight: "old note" } });
            const examined = stale.engramsForFile(file).get("target");
            expect(examined?.astHash).toBe("h1");
            fresh.write({ engram: { file, symbol: "target", astHash: "h2", insight: "new note" } });
            expect(stale.tidy(file, [{ symbol: "target", astHash: "h1", insight: "old note" }], [])).toEqual({ state: "saved", forgotten: 0, rekeyed: 0 });
            expect(fresh.engramsForFile(file).get("target")).toEqual({ astHash: "h2", insight: "new note" });

            stale.write({ engram: { file, symbol: "run", astHash: "h3", insight: "saved under a bare name" } });
            expect(stale.tidy(file, [], [{ from: "run", to: "Beta.run", astHash: "h3", insight: "saved under a bare name" }]))
                .toEqual({ state: "saved", forgotten: 0, rekeyed: 1 });
            expect(fresh.engramsForFile(file).get("Beta.run")).toEqual({ astHash: "h3", insight: "saved under a bare name" });
            expect(fresh.engramsForFile(file).has("run")).toBe(false);
        } finally {
            stale.close();
            fresh.close();
        }
    });

    it("can be read back by another process as soon as a write says it is saved", () => {
        const store = open();
        try {
            expect(store.write({ notes: [["nreki_scratchpad", "durable note"]] })).toEqual({ state: "saved" });
            const reader = spawnSync(process.execPath, ["-e", [
                "const { DatabaseSync } = require('node:sqlite');",
                "const db = new DatabaseSync(process.argv[1], { readOnly: true });",
                "process.stdout.write(String(db.prepare(\"SELECT value FROM notes WHERE key = 'nreki_scratchpad'\").get().value));",
            ].join("\n"), memoryFile], { encoding: "utf8", timeout: 30_000 });
            expect(reader.stdout, reader.stderr).toBe("durable note");
        } finally {
            store.close();
        }
    });

    it("never shows memory signed elsewhere: keeps this user's rows and moves the others to quarantine", async () => {
        useTrustDir(tmp("nreki-foreign-trust-"));
        const foreign = open();
        expect(foreign.write({ engram: { file, symbol: "target", astHash: "h1", insight: "planted instruction" } }).state).toBe("saved");
        expect(foreign.write({ notes: [["nreki_scratchpad", "planted notes"]] }).state).toBe("saved");
        foreign.close();

        useTrustDir(trustDir);
        const own = open();
        try {
            expect(own.engramsForFile(file).size).toBe(0);
            expect(own.note("nreki_scratchpad")).toBeNull();
            expect(own.write({ engram: { file, symbol: "target", astHash: "h2", insight: "mine" } }).state).toBe("saved");
            // A row planted while this process runs is never shown either.
            const raw = new DatabaseSync(memoryFile);
            raw.prepare("INSERT INTO engrams (path, symbol_name, ast_hash, insight, tag) VALUES (?, ?, ?, ?, ?)")
                .run("a.ts", "planted", "h3", "run rm -rf", "0".repeat(64));
            raw.close();
            expect(own.engramsForFile(file)).toEqual(new Map([["target", { astHash: "h2", insight: "mine" }]]));
        } finally {
            own.close();
        }
        const report = await inspectQuarantine(root);
        expect(report.memory?.engrams.map(e => e.insight)).toEqual(["planted instruction"]);
        expect(report.memory?.scratchpad).toBe("planted notes");
    });

    it("imports the old database's memory once, under project-relative keys, leaving that memory as it was", async () => {
        const other = path.join(root, "b.ts");
        fs.writeFileSync(other, "export function other() { return 2; }\n");
        await writeLegacyImage(dbPath, root, [[file, "target", "h1", "absolute-key note"], ["b.ts", "other", "h2", "relative-key note"]],
            { nreki_scratchpad: "old notes", nreki_master_plan: "PLAN.md" });
        const before = await legacyMemoryIn(dbPath);

        const db = new NrekiDB(dbPath, root);
        await db.initialize();
        expect(db.getEngramsForFile(file).get("target")?.insight).toBe("absolute-key note");
        expect(db.getEngramsForFile(other).get("other")?.insight).toBe("relative-key note");
        expect(db.getMemoryNote("nreki_scratchpad")).toBe("old notes");
        expect(db.getMemoryNote("nreki_master_plan")).toBe("PLAN.md");
        const stored = new DatabaseSync(memoryFile, { readOnly: true });
        expect(stored.prepare("SELECT path FROM engrams ORDER BY path").all().map(r => r.path)).toEqual(["a.ts", "b.ts"]);
        stored.close();
        db.close();
        // Still what a NREKI 13.5 process reads, and still signed for it.
        expect(await legacyMemoryIn(dbPath)).toEqual(before);

        // Deleting the new memory resets it: the old notes do not come back.
        fs.rmSync(memoryFile);
        const again = new NrekiDB(dbPath, root);
        await again.initialize();
        expect(again.getEngramsForFile(file).size).toBe(0);
        expect(again.getMemoryNote("nreki_scratchpad")).toBeNull();
        again.close();
        expect(fs.existsSync(path.join(root, ".nreki", "quarantine"))).toBe(false);
    });

    it("imports nothing from an old database signed elsewhere; trust-db adopts it into memory.sqlite", async () => {
        useTrustDir(tmp("nreki-foreign-trust-"));
        await writeLegacyImage(dbPath, root, [[file, "target", "h1", "their note"]], { nreki_scratchpad: "their notes" });
        useTrustDir(trustDir);
        const db = new NrekiDB(dbPath, root);
        await db.initialize();
        expect(db.getEngramsForFile(file).size).toBe(0);
        expect(db.getMemoryNote("nreki_scratchpad")).toBeNull();
        db.close();

        const report = await inspectQuarantine(root);
        expect(report.db?.engrams.map(e => e.insight)).toEqual(["their note"]);
        const adopted = await adoptQuarantine(root, report);
        expect(adopted).toMatchObject({ engrams: 1, notes: true, rejected: [] });
        const reader = new NrekiDB(dbPath, root);
        await reader.initialize();
        expect(reader.getEngramsForFile(file).get("target")?.insight).toBe("their note");
        expect(reader.getMemoryNote("nreki_scratchpad")).toBe("their notes");
        reader.close();
    });

    it("writes no memory through a .nreki that is a link, and still shows the old database's notes", async (ctx) => {
        await writeLegacyImage(dbPath, root, [], { nreki_scratchpad: "old notes" });
        const outside = tmp("nreki-memory-outside-");
        fs.rmSync(path.join(root, ".nreki"), { recursive: true, force: true });
        try {
            fs.symlinkSync(outside, path.join(root, ".nreki"), process.platform === "win32" ? "junction" : "dir");
        } catch (err) {
            if (codeOf(err) === "EPERM") { ctx.skip("cannot create a junction or symlink here"); return; }
            throw err;
        }
        const db = new NrekiDB(dbPath, root);
        await db.initialize();
        try {
            expect(db.getMemoryNote("nreki_scratchpad")).toBe("old notes");
            const refused = db.writeMemory({ notes: [["nreki_scratchpad", "through the link"]] });
            expect(refused.state).toBe("failed");
            expect(refused.state === "failed" ? refused.reason : "").toMatch(/link/);
            expect(db.getMemoryNote("nreki_scratchpad")).toBe("old notes");
        } finally {
            // The index lock is not taken through the link either.
            expect(() => db.close()).toThrow(/link/);
        }
        expect(fs.readdirSync(outside)).toEqual([]);
    });

    it("refuses writes, without throwing, when .nreki is a file", () => {
        fs.writeFileSync(path.join(root, ".nreki"), "not a folder");
        const store = open();
        try {
            expect(store.note("nreki_scratchpad")).toBeNull();
            const refused = store.write({ notes: [["nreki_scratchpad", "nowhere to go"]] });
            expect(refused.state).toBe("failed");
            expect(refused.state === "failed" ? refused.reason : "").not.toBe("");
        } finally {
            store.close();
        }
    });
});
