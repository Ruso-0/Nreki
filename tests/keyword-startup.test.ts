import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { NrekiEngine } from "../src/engine.js";
import { KeywordIndex } from "../src/search/keyword-index.js";

const cleanup: Array<() => void> = [];
afterEach(() => {
    vi.restoreAllMocks();
    for (const close of cleanup.splice(0).reverse()) close();
});

async function reopen() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-keyword-startup-"));
    cleanup.push(() => fs.rmSync(root, { recursive: true, force: true }));
    const create = () => {
        const engine = new NrekiEngine({ watchPaths: [root], dbPath: path.join(root, ".nreki.db") });
        cleanup.push(() => engine.shutdown());
        return engine;
    };
    const snapshot = path.join(root, ".nreki", "keyword.snapshot");
    const file = path.join(root, "billing.ts");
    fs.writeFileSync(file, "export function settle() {}\n");
    fs.writeFileSync(path.join(root, "stable.ts"), "export function ledger() {}\n");
    const original = create();
    await original.ensureIndexed();
    const db = original["db"];
    await db.prepareKeywordIndex();
    db.save();
    db["cancelKeywords"]();
    for (const _ of db["saveKeywords"]()) { /* publish the seed */ }
    expect(fs.existsSync(snapshot)).toBe(true);
    original.shutdown();
    fs.writeFileSync(file, "export function reimburse() { return 42; }\n");
    const engine = create();
    await engine.initialize();
    return { engine, db: engine["db"], snapshot, file };
}

it.each(["valid", "missing", "corrupt"])("applies offline edits after trying a %s snapshot", async kind => {
    const { engine, db, snapshot, file } = await reopen();
    if (kind === "missing") fs.unlinkSync(snapshot);
    if (kind === "corrupt") fs.writeFileSync(snapshot, "bad snapshot");
    const insert = vi.spyOn(KeywordIndex.prototype, "insert");
    const scan = engine.indexDirectory.bind(engine);
    let restored = false, inserted = -1;
    vi.spyOn(engine, "indexDirectory").mockImplementation(async root => {
        restored = !!db["restoredGeneration"];
        inserted = insert.mock.calls.length;
        return scan(root);
    });
    expect(engine.ensureIndexedBackground(true)).toBe(true);
    await engine["backgroundIndexPromise"];
    expect(restored).toBe(kind === "valid");
    expect(inserted).toBe(0);
    expect(engine.hasFreshIndex()).toBe(true);
    expect(db["kwIndexLoaded"]).toBe(true);
    if (kind === "valid") expect(insert.mock.calls.map(call => call[2])).toEqual([file]);
    const hits = (query: string) => db.searchPassages(query, 5, () => true).map(hit => hit.row.path);
    expect(hits("settle")).toEqual([]);
    expect(hits("reimburse")).toEqual([file]);
    expect(hits("ledger")).toHaveLength(1);
});

it("lets a foreground lookup reconcile while the speculative restore is paused", async () => {
    const { engine, db } = await reopen();
    let release!: () => void;
    const paused = new Promise<void>(resolve => { release = resolve; });
    const prepare = vi.spyOn(db, "prepareKeywordIndex").mockReturnValueOnce(paused);
    engine.ensureIndexedBackground(true);
    try {
        await vi.waitFor(() => expect(prepare).toHaveBeenCalledWith("restore"));
        expect(engine.hasFreshIndex()).toBe(false);
        const rows = await engine.getChunksBySymbolExact("reimburse");
        expect(rows).toHaveLength(1);
        expect(engine.hasFreshIndex()).toBe(true);
    } finally {
        release();
        await engine["backgroundIndexPromise"];
    }
});
