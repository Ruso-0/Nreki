/**
 * Review of the 2026-12-06 closure. memorize, set_plan and engram answered "saved" right after
 * scheduling a save: while another NREKI process held the write lock the note was only in RAM,
 * and after a disk failure it never reached the disk at all. A memory tool now confirms its own
 * change only once an image holding it has been renamed onto .nreki.db.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import initSqlJs from "sql.js";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NrekiDB } from "../src/database.js";
import { NrekiEngine } from "../src/engine.js";
import { handleEngram, handleMemorize, handleSetPlan } from "../src/handlers/guard.js";
import type { McpToolResponse, RouterDependencies } from "../src/router.js";

/** Alive, and not a writer of these databases. */
const LIVE_PID = process.ppid;

describe("memory tools confirm a change only once it is on disk", () => {
    let sqlite: Awaited<ReturnType<typeof initSqlJs>>;
    let root: string;
    let dbPath: string;
    let lock: string;
    const engines: NrekiEngine[] = [];
    const limits = { lock: NrekiDB.LOCK_WAIT_MS, memory: NrekiDB.MEMORY_WRITE_WAIT_MS };

    const open = async () => {
        const engine = new NrekiEngine({ dbPath, watchPaths: [root] });
        engines.push(engine);
        await engine.ensureIndexed();
        return { engine, deps: { engine } as RouterDependencies };
    };
    /** Another live NREKI process holds the write lock. */
    const holdLock = () => {
        fs.mkdirSync(lock);
        fs.writeFileSync(path.join(lock, String(LIVE_PID)),
            JSON.stringify({ pid: LIVE_PID, token: "another-writer", acquiredAt: Date.now() }));
    };
    const releaseLock = () => fs.rmSync(lock, { recursive: true, force: true });
    const scratchpadIn = (image: Uint8Array): string | undefined => {
        const db = new sqlite.Database(image);
        try {
            const value = db.exec("SELECT value FROM metadata WHERE key = 'nreki_scratchpad'")[0]?.values[0]?.[0];
            return value === undefined || value === null ? undefined : String(value);
        } finally {
            db.close();
        }
    };
    const savedScratchpad = () => (fs.existsSync(dbPath) ? scratchpadIn(fs.readFileSync(dbPath)) : undefined);
    const textOf = (response: McpToolResponse) => response.content[0].text;
    /** Every rename of a temporary over .nreki.db (one per published save), or `code` thrown for it. */
    const watchPublishes = (code?: string) => {
        const realRename = fs.renameSync;
        const published: Array<string | undefined> = [];
        const spy = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
            if (path.resolve(String(to)) === dbPath) {
                if (code) throw Object.assign(new Error(`${code}: simulated, rename`), { code });
                published.push(scratchpadIn(fs.readFileSync(from)));
            }
            realRename(from, to);
        });
        return { published, count: () => spy.mock.calls.filter(([, to]) => path.resolve(String(to)) === dbPath).length };
    };

    beforeAll(async () => {
        sqlite = await initSqlJs();
    });
    beforeEach(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-memory-write-"));
        dbPath = path.join(root, ".nreki.db");
        lock = dbPath + ".write-lock";
        fs.writeFileSync(path.join(root, "a.ts"), "export function target() { return 1; }\n");
        fs.writeFileSync(path.join(root, "PLAN.md"), "- step 1\n");
    });
    afterEach(() => {
        vi.restoreAllMocks();
        releaseLock();
        NrekiDB.LOCK_WAIT_MS = limits.lock;
        NrekiDB.MEMORY_WRITE_WAIT_MS = limits.memory;
        for (const engine of engines.splice(0)) {
            try { engine.shutdown(); } catch { /* its final save could not take the lock */ }
        }
        fs.rmSync(root, { recursive: true, force: true });
    });

    it("confirms each of two writes to one note only once its own text is on disk", async () => {
        const { deps } = await open();
        const watch = watchPublishes();
        holdLock();
        const first = handleMemorize({ action: "memorize", text: "review the parser" }, deps);
        const second = handleMemorize({ action: "memorize", text: "ship the grammar" }, deps);
        await new Promise(resolve => setTimeout(resolve, 200));
        releaseLock();
        expect(textOf(await first)).toContain("## Memory Saved");
        expect(textOf(await second)).toContain("## Memory Saved");
        expect(watch.published).toEqual(["review the parser", "ship the grammar"]);
        expect(savedScratchpad()).toBe("ship the grammar");
    });

    it("says the note is not saved when the disk refuses it, and keeps it in this session", async () => {
        const { engine, deps } = await open();
        watchPublishes("ENOSPC");
        const reply = await handleMemorize({ action: "memorize", text: "kept in RAM only" }, deps);
        expect(reply.isError).toBe(true);
        expect(textOf(reply)).toContain("NOT Saved");
        expect(textOf(reply)).toContain("ENOSPC");
        expect(engine.getMetadata("nreki_scratchpad")).toBe("kept in RAM only");
    });

    it("does not confirm a note whose database closes while it waits for the lock", async () => {
        const { engine, deps } = await open();
        holdLock();
        NrekiDB.LOCK_WAIT_MS = 200;
        const reply = handleMemorize({ action: "memorize", text: "lost with the session" }, deps);
        await new Promise(resolve => setTimeout(resolve, 50));
        expect(() => engine.shutdown()).toThrow(/busy/);
        const answer = await reply;
        expect(answer.isError).toBe(true);
        expect(textOf(answer)).toContain("NOT Saved");
        expect(savedScratchpad()).not.toBe("lost with the session");
    });

    it("answers pending while another process holds the lock past the wait, then writes the note once it frees", async () => {
        const { deps } = await open();
        holdLock();
        NrekiDB.MEMORY_WRITE_WAIT_MS = 200;
        const reply = await handleMemorize({ action: "memorize", text: "written later" }, deps);
        expect(reply.isError).not.toBe(true);
        expect(textOf(reply)).toContain("Pending");
        expect(textOf(reply)).not.toContain("Memory Saved");
        expect(savedScratchpad()).not.toBe("written later");
        releaseLock();
        await vi.waitFor(() => expect(savedScratchpad()).toBe("written later"), { timeout: 5_000, interval: 50 });
    });

    it("a saved note can be read back by another process at once", async () => {
        const { deps } = await open();
        expect(textOf(await handleMemorize({ action: "memorize", text: "durable note" }, deps))).toContain("## Memory Saved");
        const reader = spawnSync(process.execPath, ["-e", [
            "require('sql.js')().then(SQL => {",
            "  const db = new SQL.Database(require('fs').readFileSync(process.argv[1]));",
            "  process.stdout.write(String(db.exec(\"SELECT value FROM metadata WHERE key = 'nreki_scratchpad'\")[0].values[0][0]));",
            "});",
        ].join("\n"), dbPath], { cwd: process.cwd(), encoding: "utf8", timeout: 30_000 });
        expect(reader.stdout).toBe("durable note");
    });

    it("set_plan writes the plan and its drift in one save", async () => {
        const { deps } = await open();
        const watch = watchPublishes();
        const reply = await handleSetPlan({ action: "set_plan", text: "PLAN.md" }, deps);
        expect(textOf(reply)).toContain("## Master Plan Anchored");
        expect(watch.count()).toBe(1);
    });

    it("an invalidation deletes only the engram revision it examined, not one another process anchored since", async () => {
        const file = path.join(root, "a.ts");
        const base = new NrekiDB(dbPath, root);
        await base.initialize();
        base.upsertEngram(file, "target", "h1", "old note");
        base.close();
        const stale = new NrekiDB(dbPath, root);
        await stale.initialize();
        const fresh = new NrekiDB(dbPath, root);
        await fresh.initialize();
        const realRename = fs.renameSync;
        let refused = false;
        vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
            if (!refused && path.resolve(String(to)) === dbPath) {
                refused = true; // the stale process's save fails, so its invalidation stays pending
                throw Object.assign(new Error("EIO: simulated, rename"), { code: "EIO" });
            }
            realRename(from, to);
        });
        try {
            stale.deleteEngram(file, "target");
            fresh.upsertEngram(file, "target", "h2", "new note");
            stale.save();
            const saved = new sqlite.Database(fs.readFileSync(dbPath));
            try {
                expect(saved.exec("SELECT ast_hash, insight FROM engrams WHERE symbol_name = 'target'")[0]?.values).toEqual([["h2", "new note"]]);
            } finally {
                saved.close();
            }
        } finally {
            stale.close();
            fresh.close();
        }
    });

    it("an engram the disk refuses is not reported anchored", async () => {
        const { deps } = await open();
        watchPublishes("EIO");
        const reply = await handleEngram({ action: "engram", path: "a.ts", symbol: "target", text: "returns one" }, deps);
        expect(reply.isError).toBe(true);
        expect(textOf(reply)).not.toContain("[Engram Anchored]");
        expect(textOf(reply)).toContain("EIO");
    });
});
