/**
 * Memory tools (memorize, set_plan, engram, and outline's cleanup of obsolete engrams) report a
 * change as saved only once it is on disk. Each change is one transaction in
 * .nreki/memory.sqlite: it is committed, or it failed and none of it was applied, in this
 * session or on disk. Route A's third answer, "pending" (in this session, on disk once another
 * process released the index lock, lost if this one stopped first), no longer exists.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NrekiEngine } from "../src/engine.js";
import { handleEngram, handleMemorize, handleSetPlan } from "../src/handlers/guard.js";
import { handleOutline } from "../src/handlers/navigate.js";
import { MemoryStore } from "../src/memory-store.js";
import type { McpToolResponse } from "../src/router.js";
import { partsOf } from "./router-parts.js";

describe("memory tools confirm a change only once it is on disk", () => {
    let root: string;
    let dbPath: string;
    let memoryFile: string;
    const engines: NrekiEngine[] = [];
    const wait = MemoryStore.WAIT_MS;

    const open = async () => {
        const engine = new NrekiEngine({ dbPath, watchPaths: [root] });
        engines.push(engine);
        await engine.initialize();
        return { engine, deps: partsOf(engine) };
    };
    const textOf = (response: McpToolResponse) => response.content[0].text;
    /** The disk refuses every commit, as a full disk does, until the spy is restored. */
    const diskFull = () => {
        const realExec = DatabaseSync.prototype.exec;
        return vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (this: DatabaseSync, sql: string): void {
            if (sql === "COMMIT") {
                throw Object.assign(new Error("database or disk is full"), { code: "ERR_SQLITE_ERROR", errcode: 13, errstr: "database or disk is full" });
            }
            realExec.call(this, sql);
        });
    };

    beforeEach(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-memory-write-"));
        dbPath = path.join(root, ".nreki.db");
        memoryFile = path.join(root, ".nreki", "memory.sqlite");
        fs.writeFileSync(path.join(root, "a.ts"), "export function target() { return 1; }\n");
        fs.writeFileSync(path.join(root, "PLAN.md"), "- step 1\n");
    });
    afterEach(() => {
        vi.restoreAllMocks();
        MemoryStore.WAIT_MS = wait;
        for (const engine of engines.splice(0)) engine.shutdown();
        fs.rmSync(root, { recursive: true, force: true });
    });

    it("saves each of two notes in turn, the later one replacing the earlier", async () => {
        const { engine, deps } = await open();
        expect(textOf(await handleMemorize({ action: "memorize", text: "review the parser" }, deps))).toContain("## Memory Saved");
        expect(textOf(await handleMemorize({ action: "memorize", text: "ship the grammar" }, deps))).toContain("## Memory Saved");
        expect(engine.getMemoryNote("nreki_scratchpad")).toBe("ship the grammar");
    });

    it("says a note the disk refuses is not saved, and keeps nothing of it", async () => {
        const { engine, deps } = await open();
        expect(textOf(await handleMemorize({ action: "memorize", text: "kept" }, deps))).toContain("## Memory Saved");
        const full = diskFull();
        const reply = await handleMemorize({ action: "memorize", text: "refused" }, deps);
        full.mockRestore();
        expect(reply.isError).toBe(true);
        expect(textOf(reply)).toContain("NOT Saved");
        expect(textOf(reply)).toContain("disk is full");
        expect(engine.getMemoryNote("nreki_scratchpad")).toBe("kept");
    });

    it("says nothing was written while another process keeps the memory file locked, without waiting long", async () => {
        MemoryStore.WAIT_MS = 200;
        const { engine, deps } = await open();
        expect(textOf(await handleMemorize({ action: "memorize", text: "before" }, deps))).toContain("## Memory Saved");
        const other = new DatabaseSync(memoryFile);
        try {
            other.exec("BEGIN IMMEDIATE");
            const started = performance.now();
            const reply = await handleMemorize({ action: "memorize", text: "blocked" }, deps);
            expect(performance.now() - started).toBeLessThan(2_000);
            expect(reply.isError).toBe(true);
            expect(textOf(reply)).toMatch(/NOT Saved[\s\S]*locked/);
            other.exec("ROLLBACK");
        } finally {
            other.close();
        }
        expect(engine.getMemoryNote("nreki_scratchpad")).toBe("before");
    });

    it("a saved note can be read back by another process at once", async () => {
        const { deps } = await open();
        expect(textOf(await handleMemorize({ action: "memorize", text: "durable note" }, deps))).toContain("## Memory Saved");
        const reader = spawnSync(process.execPath, ["-e", [
            "const { DatabaseSync } = require('node:sqlite');",
            "const db = new DatabaseSync(process.argv[1], { readOnly: true });",
            "process.stdout.write(String(db.prepare(\"SELECT value FROM notes WHERE key = 'nreki_scratchpad'\").get().value));",
        ].join("\n"), memoryFile], { encoding: "utf8", timeout: 30_000 });
        expect(reader.stdout, reader.stderr).toBe("durable note");
    });

    it("set_plan saves the plan pointer in memory and its drift with the index", async () => {
        const { engine, deps } = await open();
        const reply = await handleSetPlan({ action: "set_plan", text: "PLAN.md" }, deps);
        expect(textOf(reply)).toContain("## Master Plan Anchored");
        expect(engine.getMemoryNote("nreki_master_plan")).toBe("PLAN.md");
        expect(engine.getMetadata("nreki_plan_last_drift")).toBe(String(engine.getUsageStats().total_output));
    });

    it("an engram the disk refuses is not reported anchored", async () => {
        const { engine, deps } = await open();
        const full = diskFull();
        const reply = await handleEngram({ action: "engram", path: "a.ts", symbol: "target", text: "returns one" }, deps);
        full.mockRestore();
        expect(reply.isError).toBe(true);
        expect(textOf(reply)).not.toContain("[Engram Anchored]");
        expect(textOf(reply)).toContain("disk is full");
        expect(engine.getEngramsForFile(path.join(root, "a.ts")).size).toBe(0);
    });

    it("an outline that cannot delete obsolete engrams says so instead of reporting them deleted", async () => {
        const { engine, deps } = await open();
        const file = path.join(root, "a.ts");
        expect(textOf(await handleEngram({ action: "engram", path: "a.ts", symbol: "target", text: "returns one" }, deps))).toContain("[Engram Anchored]");
        fs.writeFileSync(file, "export function target() { return 2; }\n");

        const full = diskFull();
        const refused = await handleOutline({ action: "outline", path: "a.ts" }, deps);
        full.mockRestore();
        expect(textOf(refused)).toContain("1 obsolete engram(s) hidden because their underlying code changed");
        expect(textOf(refused)).not.toContain("automatically deleted");
        expect(engine.getEngramsForFile(file).size).toBe(1);

        const retried = await handleOutline({ action: "outline", path: "a.ts" }, deps);
        expect(textOf(retried)).toContain("1 obsolete engram(s) automatically deleted");
        expect(engine.getEngramsForFile(file).size).toBe(0);
    });
});
