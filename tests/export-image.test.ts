import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { NrekiDB } from "../src/database.js";
import { firstReturned } from "./first-returned.js";

const cleanup: Array<() => void> = [];
afterEach(() => {
    vi.restoreAllMocks();
    for (const finish of cleanup.reverse()) finish();
    cleanup.length = 0;
});

async function fixture() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "export-image-"));
    cleanup.push(() => fs.rmSync(root, { recursive: true, force: true }));
    const file = path.join(root, ".nreki.db");
    const open = async () => {
        const db = new NrekiDB(file, root);
        await db.initialize();
        cleanup.push(() => db.close());
        return db;
    };
    const db = await open();
    db.insertChunk(path.join(root, "a.ts"), "one", "export const violet = 1;", "variable", 1, 1);
    return { db, root, file, open };
}

it("detaches the exported image after writing and reopens the signed index", async () => {
    const { db, open } = await fixture();
    const exported = vi.spyOn(db["db"], "export");
    db.save();
    expect(firstReturned(exported).byteLength).toBe(0);
    expect(db.chunkCount()).toBe(1);
    db.close();
    const fresh = await open();
    expect(fresh.chunkCount()).toBe(1);
    expect(fresh["db"].exec("PRAGMA quick_check")[0].values).toEqual([["ok"]]);
    expect(fresh.searchPassages("violet", 1, () => true)).toHaveLength(1);
});

it("releases a failed export and leaves the previous file and error intact", async () => {
    const { db, file, root } = await fixture();
    db.save();
    const original = fs.readFileSync(file);
    db.insertChunk(path.join(root, "b.ts"), "two", "export const amber = 2;", "variable", 1, 1);
    const exported = vi.spyOn(db["db"], "export");
    const write = fs.writeFileSync;
    const fail = vi.spyOn(fs, "writeFileSync").mockImplementation((fd, data, opts) => {
        if (typeof fd === "number" && data instanceof Uint8Array && data.byteLength > 4096) {
            throw new Error("simulated disk full");
        }
        return write(fd, data, opts);
    });
    expect(() => db.save()).toThrow("simulated disk full");
    fail.mockRestore();
    expect(firstReturned(exported).byteLength).toBe(0);
    expect(fs.readFileSync(file).equals(original)).toBe(true);
    expect(fs.readdirSync(root).some(f => f.endsWith(".tmp"))).toBe(false);
    db.save();
    expect(db.chunkCount()).toBe(2);
});

it("never detaches a slice, pooled view, shared buffer or an unavailable transfer", () => {
    const whole = new Uint8Array(16);
    const shared = new Uint8Array(new SharedArrayBuffer(16));
    const nodeBuffer = Buffer.alloc(16);
    for (const v of [whole.subarray(1), whole.subarray(0, 15), shared, nodeBuffer]) {
        NrekiDB["releaseImage"](v);
    }
    for (const v of [whole, shared, nodeBuffer]) expect(v.byteLength).toBe(16);
    for (const value of [undefined, () => { throw new Error("not transferable"); }]) {
        const bytes = new Uint8Array(32);
        Object.defineProperty(bytes.buffer, "transfer", { value });
        NrekiDB["releaseImage"](bytes);
        expect(bytes.byteLength).toBe(32);
    }
});
