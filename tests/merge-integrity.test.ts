import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NrekiEngine } from "../src/engine.js";
import { NrekiDB } from "../src/database.js";

// Two engines on one .nreki.db behave like two MCP processes: separate in-RAM images,
// and each save merges the other's saved image first.
describe("two processes indexing the same file", () => {
    let root: string;
    let dbPath: string;
    let file: string;
    const engines: NrekiEngine[] = [];
    const revision = (n: number) => `export function revision() { return "REV_${n}"; }\n`;
    const open = () => {
        const engine = new NrekiEngine({ dbPath, watchPaths: [root] });
        engines.push(engine);
        return engine;
    };
    /** The saved index: its code for `revision`, and which revisions its row accepts as current. */
    const savedIndex = async () => {
        const db = new NrekiDB(dbPath, root);
        await db.initialize();
        try {
            const code = db.getChunksBySymbolExact("revision").map(c => c.raw_code).join("\n");
            const current = new Set([111, 222, 333, 444].filter(n => !db.fileNeedsUpdate(file, revision(n))));
            return { code, current };
        } finally {
            db.close();
        }
    };
    const cached = (engine: NrekiEngine, text: string) => engine.fgCache.rawCodes.some(code => code.includes(text));

    beforeEach(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-merge-"));
        dbPath = path.join(root, ".nreki.db");
        file = path.join(root, "rev.ts");
    });
    afterEach(() => {
        for (const engine of engines.splice(0)) engine.shutdown();
        fs.rmSync(root, { recursive: true, force: true });
    });

    it("never saves an older revision over the one matching the disk (222 indexed, 333 on disk)", async () => {
        fs.writeFileSync(file, revision(111));
        const a = open();
        await a.ensureIndexed();
        fs.writeFileSync(file, revision(222));
        await a.indexFile(file, { verifyContent: true }); // A holds 222, unsaved
        fs.writeFileSync(file, revision(333));
        const b = open();
        await b.ensureIndexed(); // B indexes and saves 333
        b.shutdown();
        a.shutdown(); // A saves last, merging B's image
        const saved = await savedIndex();
        expect(saved.current).toEqual(new Set([333]));
        expect(saved.code).toContain("REV_333");
        expect(saved.code).not.toContain("REV_222");
    });

    it("forces a re-read when neither saved revision matches the disk any more", async () => {
        fs.writeFileSync(file, revision(111));
        const a = open();
        await a.ensureIndexed();
        fs.writeFileSync(file, revision(222));
        await a.indexFile(file, { verifyContent: true });
        fs.writeFileSync(file, revision(333));
        const b = open();
        await b.ensureIndexed();
        fs.writeFileSync(file, revision(444)); // both processes are now behind
        b.shutdown();
        a.shutdown();
        const saved = await savedIndex();
        expect(saved.current).toEqual(new Set());
        const c = open();
        await c.ensureIndexed();
        expect((await c.getChunksBySymbolExact("revision")).map(row => row.raw_code).join("\n")).toContain("REV_444");
    });

    it("adopts a peer revision that matches the disk without marking its own index stale", async () => {
        fs.writeFileSync(file, revision(111));
        fs.writeFileSync(path.join(root, "other.ts"), "export const other = 1;\n");
        const a = open();
        await a.ensureIndexed();
        fs.writeFileSync(file, revision(222));
        const b = open();
        await b.ensureIndexed(); // B saves 222; A still holds 111
        b.shutdown();
        a.setMetadata("own_write", "1"); // A's next save merges B's image
        // Observed without a lookup, which would reconcile a stale index first.
        await vi.waitFor(() => expect(cached(a, "REV_222")).toBe(true));
        expect(a.hasFreshIndex()).toBe(true);
        expect(cached(a, "REV_111")).toBe(false);
    });
});
