import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { NrekiDB } from "../src/database.js";
import fs from "fs";
import path from "path";
import os from "os";

// Tests del Schema Version Gate (v10.18.1, updated v11.0.0 amputation).
// Diseño Black-Box: solo API pública de NrekiDB.
//
// Verificación empírica del wipe:
// - getStats().total_chunks: chunks lógicos borrados
// - insertChunk() retorna rowid 1 post-wipe: AUTOINCREMENT reseteado
// (.vec file checks removed v11.0.0 — embeddings amputated.)

describe("Parser schema version gate", () => {
    let testDbPath: string;

    beforeEach(() => {
        testDbPath = path.join(
            os.tmpdir(),
            `nreki-schema-test-${Date.now()}-${Math.random().toString(36).slice(2)}.db`
        );
    });

    afterEach(() => {
        try { fs.unlinkSync(testDbPath); } catch { /* ignore */ }
    });

    it("Test 1: fresh DB sets schema version on first init", async () => {
        const db = new NrekiDB(testDbPath);
        await db.initialize();

        expect(db.getMetadata("parser_schema_version")).toBe("7");
    });

    it("Test 2: older schema triggers full wipe (chunks, sequence)", async () => {
        // Setup: DB con 2 chunks. Verificar que IDs son 1 y 2 (sequence virgen).
        const db1 = new NrekiDB(testDbPath);
        await db1.initialize();

        const id1 = db1.insertChunk(
            "/fake/file1.ts", "[func] foo()", "function foo(){}",
            "func", 1, 1, 0, 10, "foo"
        );
        const id2 = db1.insertChunk(
            "/fake/file2.ts", "[func] bar()", "function bar(){}",
            "func", 1, 1, 0, 10, "bar"
        );
        expect(id1).toBe(1);
        expect(id2).toBe(2);

        // Simular DB legacy: schema_version=0 es matemáticamente idéntico
        // a key ausente (parseInt(undefined ?? "0") === 0 < PARSER_SCHEMA_VERSION)
        db1.setMetadata("parser_schema_version", "0");
        db1.save();

        // Reabrir la base con una versión anterior a la migración selectiva.
        const db2 = new NrekiDB(testDbPath);
        await db2.initialize();

        // Assert lógico: chunks borrados (snake_case según TokenStats)
        expect(db2.getStats().total_chunks).toBe(0);

        // Assert empírico de sqlite_sequence reset:
        // Si la secuencia fue reseteada, el próximo INSERT retorna rowid 1.
        // Si la secuencia persistiera, retornaría rowid 3.
        const newId = db2.insertChunk(
            "/fake/postwipe.ts", "[func] baz()", "function baz(){}",
            "func", 1, 1, 0, 10, "baz"
        );
        expect(newId).toBe(1);

        // Schema version actualizada
        expect(db2.getMetadata("parser_schema_version")).toBe("7");
    });

    it("Test 3: current schema preserves data (no wipe)", async () => {
        const db1 = new NrekiDB(testDbPath);
        await db1.initialize();

        db1.insertChunk(
            "/fake/file.ts", "[func] foo()", "function foo(){}",
            "func", 1, 1, 0, 10, "foo"
        );
        // Re-escribe la versión que el propio gate acaba de fijar: robusto a
        // futuros bumps de PARSER_SCHEMA_VERSION (un literal no lo era).
        db1.setMetadata("parser_schema_version", db1.getMetadata("parser_schema_version")!);
        db1.save();

        // Reabrir con schema actual -> gate no entra -> datos preservados
        const db2 = new NrekiDB(testDbPath);
        await db2.initialize();

        expect(db2.getStats().total_chunks).toBe(1);
    });

    it("v6 invalidates only HTML hashes and keeps vectors and signed memories", async () => {
        const legacy = new NrekiDB(testDbPath);
        await legacy.initialize();
        const html = path.join(path.dirname(testDbPath), "index.HTML");
        const ts = path.join(path.dirname(testDbPath), "main.ts");
        legacy.upsertFile(html, legacy.hashContent("html"));
        legacy.upsertFile(ts, legacy.hashContent("ts"));
        const id = legacy.insertChunk(ts, "fn", "ts", "func", 1, 1, 0, 2, "fn");
        legacy.putEmbeddings("model", [{ hash: "cached", vec: Int8Array.of(3, 4) }]);
        legacy.upsertEngram(html, "hero", "ast", "remember");
        legacy.setMetadata("parser_schema_version", "6");
        legacy.close();

        const current = new NrekiDB(testDbPath);
        await current.initialize();
        expect(current.fileNeedsUpdate(html, "html")).toBe(true);
        expect(current.fileNeedsUpdate(ts, "ts")).toBe(false);
        expect(current.getChunksBySymbolExact("fn")[0].id).toBe(id);
        expect(current.getEmbeddings("model").get("cached")).toEqual(Int8Array.of(3, 4));
        expect(current.getEngramsForFile(html).get("hero")?.insight).toBe("remember");
        current.close();
    });

    it("compacts >=1 MB of dead freelist pages on save() after clearing bloated HTML chunks", async () => {
        const legacy = new NrekiDB(testDbPath);
        await legacy.initialize();
        const html = path.join(path.dirname(testDbPath), "bloated.html");
        const ts = path.join(path.dirname(testDbPath), "keep.ts");
        const bigSubtree = "<div class=\"wrap\">" + "x".repeat(40_000) + "</div>";
        for (let i = 0; i < 40; i++) {
            legacy.insertChunk(html, `[class] wrap${i}`, bigSubtree, "class", 1, 10, 0, bigSubtree.length, `wrap${i}`);
        }
        legacy.upsertFile(html, legacy.hashContent(bigSubtree));
        const keptId = legacy.insertChunk(ts, "export function keep()", "export function keep() { return 1; }", "func", 1, 1, 0, 36, "keep");
        legacy.upsertFile(ts, legacy.hashContent("export function keep() { return 1; }"));
        legacy.putEmbeddings("voyage-code-4", [{ hash: "h1", vec: new Int8Array(1024).fill(7) }]);
        legacy.upsertEngram(ts, "keep", "ast", "ASSERT: stable");
        legacy.close();

        const bloatedBytes = fs.statSync(testDbPath).size;
        expect(bloatedBytes).toBeGreaterThan(1_500_000);

        const compacted = new NrekiDB(testDbPath);
        await compacted.initialize();
        compacted.clearChunks(html);
        compacted.save();
        compacted.close();

        const compactedBytes = fs.statSync(testDbPath).size;
        expect(compactedBytes).toBeLessThan(bloatedBytes * 0.25);

        const reopened = new NrekiDB(testDbPath);
        await reopened.initialize();
        expect(reopened.getChunksBySymbolExact("keep")[0].id).toBe(keptId);
        expect(reopened.getEmbeddings("voyage-code-4").get("h1")?.[0]).toBe(7);
        expect(reopened.getEngramsForFile(ts).get("keep")?.insight).toBe("ASSERT: stable");
        reopened.close();
    });

    // Test 4 (.vec stale unlink) removed v11.0.0: .vec file no longer
    // created or managed post-embeddings amputation.
});
