/** index-start-failure.test.ts — what the index says when SQLite itself cannot start. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { NrekiDB } from "../src/database.js";

const sqlite = vi.hoisted(() => ({ fails: false }));
vi.mock("sql.js", async importOriginal => {
    const { default: start } = await importOriginal<typeof import("sql.js")>();
    return { default: () => (sqlite.fails ? Promise.reject(new RangeError("Cannot allocate Wasm memory")) : start()) };
});

it("says why SQLite did not start, and starts when it is asked again", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-start-"));
    const db = new NrekiDB(path.join(dir, "index.db"), dir);
    try {
        sqlite.fails = true;
        await expect(db.initialize()).rejects.toThrow("Cannot allocate Wasm memory");
        sqlite.fails = false;
        await db.initialize();
        expect(db.ready).toBe(true);
    } finally {
        db.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
