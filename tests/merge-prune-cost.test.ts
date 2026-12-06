import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/search/embedding-input.js", async importOriginal => {
    const actual = await importOriginal<typeof import("../src/search/embedding-input.js")>();
    return { ...actual, embeddingHash: vi.fn(actual.embeddingHash) };
});

import { embeddingHash, embeddingInput } from "../src/search/embedding-input.js";
import { NrekiDB } from "../src/database.js";
import { NrekiEngine } from "../src/engine.js";

const MODEL = "voyage-code-3";
const vector = Int8Array.of(1, 2, 3);

// Pruning vectors after a peer's save must cost what changed, not the whole index.
describe("embedding pruning when merging a peer's image", () => {
    let root: string;
    let dbPath: string;
    const dbs: NrekiDB[] = [];
    const openDb = async () => {
        const db = new NrekiDB(dbPath, root);
        await db.initialize();
        dbs.push(db);
        return db;
    };
    const hashesOf = (db: NrekiDB, file?: string) => db.getEmbeddingSources()
        .filter(source => file === undefined || source.path === file)
        .flatMap(source => {
            const input = embeddingInput(root, source);
            return "text" in input ? [embeddingHash(input.text)] : [];
        });
    const peerWritesMetadata = async (key: string) => {
        const peer = await openDb();
        peer.setMetadata(key, "1");
        peer.save();
        peer.close();
    };

    beforeEach(async () => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-prune-"));
        dbPath = path.join(root, ".nreki.db");
        for (let i = 0; i < 30; i++) {
            const body = [0, 1, 2].map(k => `export function f${i}_${k}(value: number): number {\n    return value * ${k + 1} + ${i};\n}\n`).join("\n");
            fs.writeFileSync(path.join(root, `m${i}.ts`), body);
        }
        const engine = new NrekiEngine({ dbPath, watchPaths: [root] });
        await engine.ensureIndexed();
        engine.shutdown();
    });
    afterEach(() => {
        for (const db of dbs.splice(0)) db.close();
        fs.rmSync(root, { recursive: true, force: true });
    });

    it("hashes no chunk when the peer only wrote metadata, and keeps every vector", async () => {
        const own = await openDb();
        const live = hashesOf(own);
        own.putEmbeddings(MODEL, live.map(hash => ({ hash, vec: vector })));
        own.save();
        await peerWritesMetadata("peer_write");
        vi.mocked(embeddingHash).mockClear();
        own.setMetadata("own_write", "1");
        own.save();
        expect(vi.mocked(embeddingHash)).toHaveBeenCalledTimes(0);
        expect(own.getEmbeddingHashes(MODEL)).toEqual(new Set(live));
    });

    it("prunes only the vector of the replaced chunk, checking just that file", async () => {
        const own = await openDb();
        own.putEmbeddings(MODEL, hashesOf(own).map(hash => ({ hash, vec: vector })));
        own.save();
        const file = path.join(root, "m0.ts");
        const before = own.getEmbeddingSources().filter(source => source.path === file);
        const oldHashes = hashesOf(own, file);
        // m0.ts changes on disk and is re-indexed with its last function changed, the others byte-identical.
        const changed = fs.readFileSync(file, "utf8") + "// changed\n";
        fs.writeFileSync(file, changed);
        own.clearChunks(file);
        own.insertChunksBatch(before.map((source, k) => ({
            path: file, shorthand: "", nodeType: source.node_type, startLine: 1 + 4 * k, endLine: 3 + 4 * k,
            rawCode: k === before.length - 1 ? `${source.raw_code} // changed` : source.raw_code,
            symbolName: source.symbol_name, contextComment: source.context_comment,
        })));
        own.upsertFile(file, own.hashContent(changed), 1, 1, "");
        const newHashes = hashesOf(own, file);
        await peerWritesMetadata("peer_write");
        vi.mocked(embeddingHash).mockClear();
        own.save();
        expect(vi.mocked(embeddingHash).mock.calls.length).toBeLessThanOrEqual(2 * before.length);
        const kept = own.getEmbeddingHashes(MODEL);
        const replaced = oldHashes.filter(hash => !newHashes.includes(hash));
        expect(replaced.length).toBe(1);
        expect(kept.has(replaced[0])).toBe(false);
        for (const hash of oldHashes.filter(h => newHashes.includes(h))) expect(kept.has(hash)).toBe(true);
        expect(kept.size).toBe(hashesOf(own).length - 1); // the changed chunk has no vector yet
    });
});
