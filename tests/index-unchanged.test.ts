import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NrekiDB } from "../src/database.js";
import { NrekiEngine } from "../src/engine.js";

describe("incremental indexing of unchanged files", () => {
    let root: string;
    let engine: NrekiEngine;
    const source = "export function savedValue() { return 42; }\n";
    const verify = { verifyContent: true };

    beforeEach(() => {
        root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nreki-unchanged-")));
        engine = new NrekiEngine({ dbPath: ":memory:", watchPaths: [root] });
    });

    afterEach(() => {
        vi.restoreAllMocks();
        engine.shutdown();
        fs.rmSync(root, { recursive: true, force: true });
    });

    it.each(["a.ts", "plain.txt"])("leaves live slots alone for a false notification on %s", async name => {
        const file = path.join(root, name);
        fs.writeFileSync(file, source);
        await engine.indexFile(file);
        expect(engine.countIndexedFiles()).toBe(1);
        const version = engine.fgCache.version;
        const remove = vi.spyOn(engine.fgCache, "tombstoneByPath");
        const read = vi.spyOn(NrekiDB.prototype, "exportChunksByPath");
        const append = vi.spyOn(engine.fgCache, "appendChunks");
        expect(await engine.indexFile(file, verify)).toBeNull();
        expect(remove).not.toHaveBeenCalled();
        expect(read).not.toHaveBeenCalled();
        expect(append).not.toHaveBeenCalled();
        expect(engine.fgCache.version).toBe(version);
    });

    it("rejects a transient literal read when the source reverts before the notification", async () => {
        const file = path.join(root, "a.ts");
        fs.writeFileSync(file, source);
        await engine.ensureIndexed();
        const cache = engine.fgCache;
        const transient = "export function temporaryValue() { return 17; }\n";
        fs.writeFileSync(file, transient);
        const pending = cache.readTicket(file);
        fs.writeFileSync(file, source);
        expect(await engine.indexFile(file, verify)).toBeNull();
        expect(cache.keepText(pending, transient)).toBeNull();

        fs.writeFileSync(file, transient);
        expect(await engine.fastGrep("temporaryValue")).toHaveLength(1);
        fs.writeFileSync(file, source);
        expect(await engine.indexFile(file, verify)).toBeNull();
        expect(await engine.fastGrep("temporaryValue")).toHaveLength(0);
        expect(await engine.fastGrep("savedValue")).toHaveLength(1);

        const live = cache.textOf(file);
        expect(live?.text).toBe(source);
        await engine.indexFile(file, verify);
        expect(cache.textOf(file)).toBe(live);
    });

    it("restores unchanged rows after a denied read and drops them on deletion", async () => {
        const file = path.join(root, "a.ts");
        fs.writeFileSync(file, source);
        await engine.indexFile(file);
        const read = fs.readFileSync;
        const denied = vi.spyOn(fs, "readFileSync").mockImplementation((p, options) => {
            if (p === file) throw Object.assign(new Error("Access denied"), { code: "EACCES" });
            return read(p, options);
        });
        expect(await engine.indexFile(file, verify)).toBeNull();
        expect(engine.isUnreadable(file)).toBe(true);
        expect(engine.countIndexedFiles()).toBe(0);
        denied.mockRestore();
        expect(await engine.indexFile(file, verify)).toBeNull();
        expect(engine.isUnreadable(file)).toBe(false);
        expect(engine.countIndexedFiles()).toBe(1);
        fs.unlinkSync(file);
        expect(await engine.indexFile(file, verify)).toBeNull();
        expect(engine.countIndexedFiles()).toBe(0);
    });

    it("publishes unchanged files during reconciliation, before the final cache snapshot", async () => {
        const file = path.join(root, "a.ts");
        fs.writeFileSync(file, source);
        await engine.indexFile(file);
        const cache = engine.fgCache;
        const populate = cache.populateFromDatabase.bind(cache);
        const snapshot = vi.spyOn(cache, "populateFromDatabase").mockImplementation((db, keep) => {
            expect(engine.verifiedFiles().has(file)).toBe(true);
            expect(engine.countIndexedFiles()).toBe(1);
            populate(db, keep);
        });
        expect(await engine.indexDirectory(root)).toEqual({ indexed: 0, skipped: 1, errors: 0 });
        expect(snapshot).toHaveBeenCalledOnce();
    });

    it("publishes a verified row when the cache is still empty", async () => {
        const file = path.join(root, "a.ts");
        fs.writeFileSync(file, source);
        await engine.indexFile(file);
        engine.fgCache.clear();
        expect(await engine.indexFile(file, verify)).toBeNull();
        expect(engine.countIndexedFiles()).toBe(1);
        expect(engine.fgCache.symbols).toContain("savedValue");
    });
});
