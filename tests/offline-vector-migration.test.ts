import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NrekiDB } from "../src/database.js";
import { NrekiEngine } from "../src/engine.js";
import { embeddingHash, embeddingInput } from "../src/search/embedding-input.js";
import { defined } from "./defined.js";

describe("offline inventory migration", () => {
    const roots: string[] = [];
    afterEach(() => {
        vi.unstubAllEnvs();
        for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
    });

    it.each([true, false])("keeps new valid vectors when the other writer saves before reconciliation: %s", async early => {
        vi.stubEnv("NREKI_SEMANTIC", "off");
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-vector-migration-"));
        roots.push(root);
        const dbPath = path.join(root, ".nreki.db");
        const old = new NrekiDB(dbPath, root);
        await old.initialize();
        const files = ["src/keep.ts", "target/keep.ts", "lib/clone/inside.ts", "audit/runs/old.json"];
        const hashes: string[] = [];
        for (const [i, file] of files.entries()) {
            const abs = path.join(root, file);
            const code = file.endsWith(".json") ? JSON.stringify({ evidence: "a".repeat(64) })
                : "export function importantCompilerIdentifier() { return 1234567; }";
            fs.mkdirSync(path.dirname(abs), { recursive: true });
            fs.writeFileSync(abs, code);
            old.upsertFile(abs, old.hashContent(code));
            old.insertChunk(abs, "sample", code, "func", 1, 1, 0, code.length, "sample");
            const input = embeddingInput(root, { path: abs, node_type: "func", raw_code: code, context_comment: "" });
            if (!("text" in input)) throw new Error("missing fixture embedding");
            hashes.push(embeddingHash(input.text));
            for (const model of ["current", "previous"]) old.putEmbeddings(model, [{ hash: hashes[i], vec: Int8Array.of(1, 2) }]);
        }
        fs.writeFileSync(path.join(root, "lib/clone/.git"), "gitdir: ../git/clone");
        old.close();
        const stale = new NrekiDB(dbPath, root);
        await stale.initialize();
        const engine = new NrekiEngine({ dbPath, watchPaths: [root] });
        await engine.initialize();
        stale.upsertFile(path.join(root, files[1]), stale.hashContent("stale writer still tracked target"));
        stale.putEmbeddings("peer-model", [{ hash: hashes[0], vec: Int8Array.of(7) }]);
        if (early) stale.save();
        await engine.ensureIndexed();
        // This file was discovered by the newer server after the stale writer opened.
        const added = path.join(root, "src/later.ts");
        const code = "export function newlyDiscoveredCompilerSymbol() { return 987654; }";
        fs.writeFileSync(added, code);
        await engine.indexFile(added);
        engine.shutdown();
        const writer = new NrekiDB(dbPath, root);
        await writer.initialize();
        const source = defined(writer.getEmbeddingSources().find(c => c.path === added));
        const input = embeddingInput(root, source);
        if (!("text" in input)) throw new Error("missing peer file embedding");
        const laterHash = embeddingHash(input.text);
        writer.putEmbeddings("later", [{ hash: laterHash, vec: Int8Array.of(3) }]);
        writer.close();
        stale.close();
        const result = new NrekiDB(dbPath, root);
        await result.initialize();
        try {
            expect(new Set(result.getIndexedPaths())).toEqual(new Set([path.join(root, files[0]), added]));
            expect(result.getEmbeddingHashes("later")).toEqual(new Set([laterHash]));
            for (const model of ["current", "previous", "peer-model"]) {
                expect([...result.getEmbeddingHashes(model)]).toEqual([hashes[0]]);
            }
        } finally { result.close(); }
    });

    it("does not resurrect a deleted file or its vector when an earlier writer had modified it before deletion", async () => {
        vi.stubEnv("NREKI_SEMANTIC", "off");
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-vector-resurrect-"));
        roots.push(root);
        const dbPath = path.join(root, ".nreki.db");
        const victim = path.join(root, "src/victim.ts");
        fs.mkdirSync(path.dirname(victim), { recursive: true });
        const v1 = "export function ephemeralCompilerPass() { return 100001; }\n";
        const v2 = "export function ephemeralCompilerPass() { return 200002; }\n";
        fs.writeFileSync(victim, v1);

        const seed = new NrekiDB(dbPath, root);
        await seed.initialize();
        seed.upsertFile(victim, seed.hashContent(v1));
        seed.insertChunk(victim, "ephemeralCompilerPass", v1, "func", 1, 1, 0, v1.length, "ephemeralCompilerPass");
        seed.close();

        const first = new NrekiDB(dbPath, root);
        await first.initialize();
        fs.writeFileSync(victim, v2);
        first.clearChunks(victim);
        first.upsertFile(victim, first.hashContent(v2));
        first.insertChunk(victim, "ephemeralCompilerPass", v2, "func", 1, 1, 0, v2.length, "ephemeralCompilerPass");
        const input = embeddingInput(root, { path: victim, node_type: "func", raw_code: v2, context_comment: "" });
        if (!("text" in input)) throw new Error("missing victim embedding");
        const hash = embeddingHash(input.text);
        first.putEmbeddings("test-model", [{ hash, vec: Int8Array.of(4, 5) }]);

        fs.unlinkSync(victim);
        const second = new NrekiEngine({ dbPath, watchPaths: [root] });
        await second.ensureIndexed();
        second.shutdown();

        first.close();

        const check = new NrekiDB(dbPath, root);
        await check.initialize();
        try {
            expect(check.getIndexedPaths()).toEqual([]);
            expect(check.getEmbeddingHashes("test-model").size).toBe(0);
        } finally {
            check.close();
        }
    });

    it("supports save() and close() on :memory: databases without creating a disk lock", async () => {
        const mem = new NrekiDB(":memory:");
        await mem.initialize();
        expect(() => mem.save()).not.toThrow();
        expect(() => mem.close()).not.toThrow();
    });
});
