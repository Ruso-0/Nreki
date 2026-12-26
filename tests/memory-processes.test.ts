/**
 * Third review of the 2026-12-06 closure, cases Route A could not close. Memory lived in the
 * .nreki.db image, so a note reached the disk only with a whole image, under a write lock that
 * was taken from a holder once it looked stale. A process that checked its claim on that lock
 * and was then suspended past STALE_LOCK_MS published its older image over the next holder's:
 * that holder's note was gone from disk, and from its own memory at its next merge (E1). Memory
 * is now written to .nreki/memory.sqlite one row at a time, and the index lock is the operating
 * system's: it is held while its process lives and released when it dies.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CircuitBreaker } from "../src/circuit-breaker.js";
import { NrekiDB } from "../src/database.js";
import { NrekiEngine } from "../src/engine.js";
import { handleMemorize } from "../src/handlers/guard.js";
import { applyContextHeartbeat } from "../src/router.js";
import { partsOf } from "./router-parts.js";
import { jsonAt } from "../src/utils/json.js";

const repoRoot = path.resolve(__dirname, "..");
const tsxCli = path.join(repoRoot, "node_modules", "tsx", "dist", "cli.mjs");
const helper = path.join(repoRoot, "tests", "memory-process.ts");

describe("memory and the index between NREKI processes", () => {
    let root: string;
    let dbPath: string;
    let file: string;
    const lockWait = NrekiDB.LOCK_WAIT_MS;

    /** Another NREKI process anchors an engram on `target`; returns its reply. */
    const engramFromAnotherProcess = (text: string, clockSkewMs: number): { text: string; isError: boolean } => {
        const run = spawnSync(process.execPath, [tsxCli, helper, "engram", root, dbPath, "a.ts", "target", text, String(clockSkewMs)], {
            cwd: repoRoot, encoding: "utf8", timeout: 90_000,
        });
        expect(run.status, run.stderr).toBe(0);
        const reply = JSON.parse(run.stdout), said = jsonAt(reply, "text");
        if (typeof said !== "string") throw new Error(`unexpected reply: ${run.stdout}`);
        return { text: said, isError: jsonAt(reply, "isError") === true };
    };
    /** Runs `during` once, in the middle of this process publishing an image onto .nreki.db. */
    const whilePublishing = (during: () => void) => {
        const realRename = fs.renameSync;
        let done = false;
        vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
            if (!done && path.resolve(String(to)) === dbPath) {
                done = true;
                during();
            }
            realRename(from, to);
        });
    };
    const savedEngram = async (): Promise<string | undefined> => {
        const reader = new NrekiDB(dbPath, root);
        await reader.initialize();
        try {
            return reader.getEngramsForFile(file).get("target")?.insight;
        } finally {
            reader.close();
        }
    };

    beforeEach(async () => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-memory-processes-"));
        dbPath = path.join(root, ".nreki.db");
        file = path.join(root, "a.ts");
        fs.writeFileSync(file, "export function target() { return 1; }\n");
        const seed = new NrekiDB(dbPath, root);
        await seed.initialize();
        seed.close();
    });
    afterEach(() => {
        vi.restoreAllMocks();
        NrekiDB.LOCK_WAIT_MS = lockWait;
        fs.rmSync(root, { recursive: true, force: true });
    });

    it("keeps a note another process saved while this one, suspended past any lock timeout, was publishing its image", async () => {
        const db = new NrekiDB(dbPath, root);
        await db.initialize();
        let reply = { text: "", isError: true };
        // This process has checked its claim and is about to publish. The other one sees it as
        // suspended for 61 s, longer than any write lock was ever held before being taken over.
        whilePublishing(() => { reply = engramFromAnotherProcess("written by the other process", 61_000); });
        db.save();
        db.close();
        expect(reply.text).toContain("[Engram Anchored]");
        expect(await savedEngram()).toBe("written by the other process");
    });

    it("saves another process's note at once while this one holds the index lock", async () => {
        const db = new NrekiDB(dbPath, root);
        await db.initialize();
        let reply = { text: "", isError: true };
        whilePublishing(() => { reply = engramFromAnotherProcess("not held back by the index", 0); });
        db.save();
        db.close();
        expect(reply.isError).toBe(false);
        expect(reply.text).toContain("[Engram Anchored]");
        expect(await savedEngram()).toBe("not held back by the index");
    });

    it("never takes the index lock from a live holder however long it has held it, and takes a dead holder's at once", async () => {
        const marker = path.join(root, "holding");
        const holder = spawn(process.execPath, [tsxCli, helper, "hold-index", root, dbPath, marker], { cwd: repoRoot, stdio: "ignore" });
        const exited = new Promise<void>((resolve, reject) => {
            holder.once("error", reject);
            holder.once("exit", () => resolve());
        });
        try {
            await vi.waitFor(() => expect(fs.existsSync(marker)).toBe(true), { timeout: 60_000, interval: 50 });
            const db = new NrekiDB(dbPath, root);
            await db.initialize();
            NrekiDB.LOCK_WAIT_MS = 300;
            // As seen from here, the holder took the lock more than a minute ago.
            const realNow = Date.now.bind(Date);
            const clock = vi.spyOn(Date, "now").mockImplementation(() => realNow() + 61_000);
            expect(() => db.save()).toThrow(/busy/);
            clock.mockRestore();

            holder.kill();
            await exited;
            const started = performance.now();
            db.save();
            expect(performance.now() - started).toBeLessThan(5_000);
            db.close();
        } finally {
            if (holder.exitCode === null && holder.signalCode === null) {
                holder.kill();
                await exited;
            }
        }
    });

    it("shows in the heartbeat a note another server saved, without restarting", async () => {
        const engines = [new NrekiEngine({ dbPath, watchPaths: [root] }), new NrekiEngine({ dbPath, watchPaths: [root] })];
        try {
            const [reader, writer] = engines;
            await reader.initialize();
            await writer.initialize();
            const saved = await handleMemorize({ action: "memorize", text: "noted by the other server" }, partsOf(writer));
            expect(saved.content[0].text).toContain("## Memory Saved");
            vi.spyOn(reader, "getUsageStats").mockReturnValue({ total_input: 60_000, total_output: 60_000, total_saved: 0, tool_calls: 1 });
            const deps = partsOf(reader, { circuitBreaker: new CircuitBreaker(), pressure: 0 });
            const response = applyContextHeartbeat("search", { content: [{ type: "text", text: "results" }] }, deps);
            expect(response.content[0].text).toContain("noted by the other server");
        } finally {
            for (const engine of engines) {
                try { engine.shutdown(); } catch { /* the other engine's final save */ }
            }
        }
    });
});
