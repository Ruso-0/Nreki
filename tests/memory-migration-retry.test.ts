import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync, StatementSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NrekiDB } from "../src/database.js";
import { MemoryStore } from "../src/memory-store.js";
import { writeLegacyImage } from "./legacy-image.js";
import { onText } from "../src/utils/chunks.js";

describe("legacy memory migration during contention and I/O failures", () => {
    let root: string;
    let image: string;
    let memory: string;
    const wait = MemoryStore.WAIT_MS;
    beforeEach(async () => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-migration-retry-"));
        image = path.join(root, ".nreki.db");
        memory = MemoryStore.fileFor(image);
        await writeLegacyImage(image, root, [], { nreki_scratchpad: "legacy" });
        MemoryStore.WAIT_MS = 25;
    });
    afterEach(() => {
        vi.restoreAllMocks();
        MemoryStore.WAIT_MS = wait;
        fs.rmSync(root, { recursive: true, force: true });
    });

    it("rolls back imported rows if the migration receipt cannot be written, then retries on the next write", async () => {
        const run = StatementSync.prototype.run;
        const failReceipt = vi.spyOn(StatementSync.prototype, "run").mockImplementation(function (this: StatementSync, ...params) {
            if (this.sourceSQL.startsWith("INSERT INTO migration.imports")) throw new Error("receipt disk full");
            return run.apply(this, params);
        });
        const db = new NrekiDB(image, root);
        try {
            await db.initialize();
            expect(db.getMemoryNote("nreki_scratchpad")).toBeNull();
            expect(db.writeMemory({ notes: [["nreki_master_plan", "PLAN.md"]] })).toMatchObject({
                state: "failed", reason: "receipt disk full",
            });
            expect(db.getMemoryNote("nreki_master_plan")).toBeNull();
            failReceipt.mockRestore();
            expect(db.writeMemory({ notes: [["nreki_master_plan", "PLAN.md"]] })).toEqual({ state: "saved" });
            expect(db.getMemoryNote("nreki_scratchpad")).toBe("legacy");
        } finally {
            db.close();
        }
    });

    it("recovers a receipt that a killed process left mid-transaction, then imports and writes", async () => {
        const receipt = memory + ".migration.sqlite";
        fs.mkdirSync(path.dirname(receipt), { recursive: true });
        // The writer dies inside a transaction whose pages already reached the receipt (a commit,
        // or here a cache spill): its rollback journal stays "hot", and only a read-write
        // connection can roll it back.
        const writer = spawn(process.execPath, ["-e", [
            "const { DatabaseSync } = require('node:sqlite');",
            "const db = new DatabaseSync(process.argv[1]);",
            "db.exec('PRAGMA journal_mode = DELETE');",
            "db.exec('CREATE TABLE IF NOT EXISTS imports (source TEXT PRIMARY KEY, tag TEXT NOT NULL)');",
            "db.exec('PRAGMA cache_size = 1');",
            "db.exec('BEGIN IMMEDIATE');",
            "const insert = db.prepare('INSERT INTO imports (source, tag) VALUES (?, ?)');",
            "for (let i = 0; i < 400; i++) insert.run('another image ' + i, 'x'.repeat(1000));",
            "process.stdout.write('ready\\n');",
            "setInterval(() => {}, 1000);",
        ].join("\n"), receipt], { stdio: ["ignore", "pipe", "ignore"] });
        await new Promise<void>((resolve, reject) => {
            onText(writer.stdout, text => { if (text.includes("ready")) resolve(); });
            writer.once("exit", code => reject(new Error(`the writer exited early (${code})`)));
        });
        const exited = new Promise(resolve => writer.once("exit", resolve));
        writer.kill("SIGKILL");
        await exited;
        // A journal is hot once its header carries the magic number (written at its first sync).
        expect(fs.readFileSync(receipt + "-journal")[0]).not.toBe(0);

        const db = new NrekiDB(image, root);
        try {
            await db.initialize();
            expect(db.getMemoryNote("nreki_scratchpad")).toBe("legacy");
            expect(db.writeMemory({ notes: [["nreki_master_plan", "PLAN.md"]] })).toEqual({ state: "saved" });
        } finally {
            db.close();
        }
        expect(fs.existsSync(receipt + "-journal")).toBe(false);
    });

    it("can write a new note while another connection holds the already committed receipt", async () => {
        const importer = new NrekiDB(image, root);
        await importer.initialize();
        const receipt = new DatabaseSync(memory + ".migration.sqlite");
        const next = new NrekiDB(image, root);
        try {
            // The importer has not exported the index hint. A reserved writer still permits reads.
            receipt.exec("BEGIN IMMEDIATE");
            await next.initialize();
            expect(next.writeMemory({ notes: [["nreki_scratchpad", "new note"]] })).toEqual({ state: "saved" });
            expect(importer.getMemoryNote("nreki_scratchpad")).toBe("new note");
        } finally {
            receipt.close();
            next.close();
            importer.close();
        }
    });

    it.each([false, true])("keeps the reset after a failed index export (initially busy: %s)", async busy => {
        const rename = fs.renameSync;
        const failPublish = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
            if (to === image) throw Object.assign(new Error("cannot publish index"), { code: "EIO" });
            return rename(from, to);
        });
        const holder = busy ? new DatabaseSync(memory) : null;
        holder?.exec("BEGIN EXCLUSIVE");
        const db = new NrekiDB(image, root);
        try {
            await db.initialize();
        } finally {
            holder?.close();
        }
        try {
            expect(db.writeMemory({ notes: [["nreki_master_plan", "PLAN.md"]] })).toEqual({ state: "saved" });
            expect(db.getMemoryNote("nreki_scratchpad")).toBe("legacy");
        } finally {
            expect(() => db.close()).toThrow();
            failPublish.mockRestore();
        }
        fs.unlinkSync(memory);
        // The legacy image still has no marker. Even its read-only RAM fallback must
        // respect the reset when the current memory file cannot be recreated.
        fs.mkdirSync(memory);
        const degraded = new NrekiDB(image, root);
        try {
            await degraded.initialize();
            expect(degraded.getMemoryNote("nreki_scratchpad")).toBeNull();
        } finally {
            degraded.close();
            fs.rmdirSync(memory);
        }
        const reopened = new NrekiDB(image, root);
        try {
            await reopened.initialize();
            expect(reopened.getMemoryNote("nreki_scratchpad")).toBeNull();
        } finally {
            reopened.close();
        }
    });
});
