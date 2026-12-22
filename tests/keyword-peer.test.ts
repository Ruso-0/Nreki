import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { NrekiDB } from "../src/database.js";

const cleanup: Array<() => void> = [];
afterEach(() => {
    for (const close of cleanup.splice(0).reverse()) close();
});

const fileId = (file: string) => fs.statSync(file, { bigint: true }).ino;

function project() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-keyword-peer-"));
    cleanup.push(() => fs.rmSync(root, { recursive: true, force: true }));
    const image = path.join(root, ".nreki.db");
    const snapshot = path.join(root, ".nreki", "keyword.snapshot");
    const file = path.join(root, "invoice.ts");
    const open = async () => {
        const db = new NrekiDB(image, root);
        await db.initialize();
        cleanup.push(() => db.close());
        await db.prepareKeywordIndex();
        return db;
    };
    const edit = (db: NrekiDB, word = "settle") => {
        const code = `export function ${word}() {}`;
        fs.writeFileSync(file, code);
        db.clearChunks(file);
        db.upsertFile(file, db.hashContent(code));
        return db.insertChunk(file, word, code, "function", 1, 1);
    };
    return { open, edit, image, snapshot, file };
}

// Run the idle writer to completion without sleeping for the debounce.
function publish(db: NrekiDB) {
    db["cancelKeywords"]();
    for (const _ of db["saveKeywords"]()) { /* drain */ }
}

it("preserves a matching peer's image and snapshot across saves and close, even with different row ids", async () => {
    const { open, edit, image, snapshot, file } = project();
    const local = await open(), peer = await open();
    edit(local, "temporary");
    expect(edit(local)).not.toBe(edit(peer));
    peer.save();
    publish(peer);
    const generation = peer.getMetadata("keyword_generation");
    const stamp = fileId(image);
    const bytes = fs.readFileSync(snapshot);
    local.save();
    local.batchInsertUsage([["context", 1, 2, 3]]);
    local.touchFileStat(file, 42, 28, "local");
    local.save();
    await local.prepareKeywordIndex();
    expect(local["keywordTimer"]).toBeUndefined();
    publish(local);
    local.close();
    expect(fileId(image)).toBe(stamp);
    expect(fs.readFileSync(snapshot)).toEqual(bytes);
    const next = await open();
    expect(next["restoredGeneration"]).toBe(generation);
    expect(next.getUsageStats().tool_calls).toBe(0);
    expect(next.fileUnchangedByStat(file, 42, 28, "local")).toBe(false);
});

it("cancels an active writer on adoption and publishes again after a local edit", async () => {
    const { open, edit, image } = project();
    const local = await open();
    edit(local);
    local.save();
    local["cancelKeywords"]();
    const writer = local["keywordWriter"] = local["saveKeywords"]();
    expect(writer.next().done).toBe(false);
    const peer = await open();
    edit(peer);
    peer.save();
    publish(peer);
    const stamp = fileId(image);
    local.save();
    expect(writer.next().done).toBe(true);
    expect(fileId(image)).toBe(stamp);
    edit(local, "refund");
    local.save();
    expect(local["keywordTimer"]).toBeDefined();
    publish(local);
    const next = await open();
    expect(next["restoredGeneration"]).toBeTruthy();
    expect(next["restoredGeneration"]).not.toBe(peer.getMetadata("keyword_generation"));
    expect(next.searchPassages("refund", 5, () => true)).toHaveLength(1);
    expect(next.searchPassages("settle", 5, () => true)).toHaveLength(0);
});

it.each(["schema", "missing hash", "local vector", "peer vector", "new vector"])(
    "saves an independent image for %s", async kind => {
        const { open, edit, image, file } = project();
        const local = await open(), peer = await open();
        edit(local);
        edit(peer);
        const embed = (db: NrekiDB) => db.putEmbeddings("model", [{ hash: "sample", vec: Int8Array.of(1) }]);
        if (kind === "schema") peer.setMetadata("parser_schema_version", "0");
        if (kind === "missing hash") {
            local.upsertFile(file, "");
            peer.upsertFile(file, "");
        }
        if (kind === "local vector") embed(local);
        if (kind === "peer vector") embed(peer);
        peer.save();
        const stamp = fileId(image);
        if (kind === "new vector") {
            local.save();
            expect(fileId(image)).toBe(stamp);
            embed(local); // Does not increment chunkGeneration.
        }
        local.save();
        expect(fileId(image)).not.toBe(stamp);
        expect(local["stampOnDisk"]()?.split(":")[0]).toBe(fileId(image).toString());
        if (kind.endsWith("vector")) expect((await open()).getEmbeddingHashes("model")).toContain("sample");
    },
);
