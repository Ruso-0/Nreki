import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { NrekiDB } from "../src/database.js";
import fs from "fs";
import path from "path";
import os from "os";
import initSqlJs from "sql.js";
import { defined } from "./defined.js";

// Tests del Schema Version Gate (v10.18.1, updated v11.0.0 amputation).
// Diseño Black-Box: solo API pública de NrekiDB.
//
// Verificación empírica del wipe:
// - getStats().total_chunks: chunks lógicos borrados
// - insertChunk() retorna rowid 1 post-wipe: AUTOINCREMENT reseteado
// (.vec file checks removed v11.0.0 — embeddings amputated.)

describe("Parser schema version gate", () => {
    let testDbPath: string;
    /** Every database a test opens: closed before its file is removed, or the harness
     * closes it after this suite and its final save writes the file again. */
    const opened: NrekiDB[] = [];
    const open = () => {
        const db = new NrekiDB(testDbPath);
        opened.push(db);
        return db;
    };

    let testDir: string;

    beforeEach(() => {
        // A folder per test: memory (.nreki/memory.sqlite) is kept beside the database.
        testDir = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-schema-test-"));
        testDbPath = path.join(testDir, "schema.db");
    });

    afterEach(() => {
        for (const db of opened.splice(0)) db.close();
        fs.rmSync(testDir, { recursive: true, force: true });
    });

    it("Test 1: fresh DB sets schema version on first init", async () => {
        const db = open();
        await db.initialize();

        expect(db.getMetadata("parser_schema_version")).toBe("13");
    });

    it.each([false, true])("indexes case-sensitive and folded qualified lookups (legacy columns missing: %s)", async legacy => {
        const SQL = await initSqlJs();
        if (legacy) {
            const original = open();
            await original.initialize();
            original.setMetadata("test_migration_marker", "keep");
            original.close();
            const raw = new SQL.Database(fs.readFileSync(testDbPath));
            raw.run("DROP INDEX idx_chunks_qualified_nocase; ALTER TABLE chunks DROP COLUMN qualified_name");
            fs.writeFileSync(testDbPath, raw.export());
            raw.close();
        }
        const db = open();
        await db.initialize();
        if (legacy) expect(db.getMetadata("test_migration_marker")).toBe("keep");
        const id = db.insertChunk("/test/a.ts", "run", "run() {}", "method", 1, 1, 0, 8, "run", "", "One.run");
        db.insertChunk("/test/b.ts", "run", "run() {}", "method", 1, 1, 0, 8, "run", "", "Two.run");
        expect(db.getChunksBySymbolExact("One.run").map(c => c.id)).toEqual([id]);
        expect(db.getChunksBySymbolExact("ONE.RUN")).toEqual([]);
        expect(db.getChunksBySymbolExact("ONE.RUN", false).map(c => c.id)).toEqual([id]);
        db.close();
        const raw = new SQL.Database(fs.readFileSync(testDbPath));
        const plan = raw.exec("EXPLAIN QUERY PLAN SELECT id FROM chunks WHERE qualified_name = 'ONE.RUN' COLLATE NOCASE");
        expect(plan[0].values.flat().join(" ")).toContain("idx_chunks_qualified_nocase");
        raw.close();
    });

    it("Test 2: older schema triggers full wipe (chunks, sequence)", async () => {
        // Setup: DB con 2 chunks. Verificar que IDs son 1 y 2 (sequence virgen).
        const db1 = open();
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
        const db2 = open();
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
        expect(db2.getMetadata("parser_schema_version")).toBe("13");
    });

    it("Test 3: current schema preserves data (no wipe)", async () => {
        const db1 = open();
        await db1.initialize();

        db1.insertChunk(
            "/fake/file.ts", "[func] foo()", "function foo(){}",
            "func", 1, 1, 0, 10, "foo"
        );
        // Re-escribe la versión que el propio gate acaba de fijar: robusto a
        // futuros bumps de PARSER_SCHEMA_VERSION (un literal no lo era).
        db1.setMetadata("parser_schema_version", defined(db1.getMetadata("parser_schema_version")));
        db1.save();

        // Reabrir con schema actual -> gate no entra -> datos preservados
        const db2 = open();
        await db2.initialize();

        expect(db2.getStats().total_chunks).toBe(1);
    });

    it.each(["6", "7", "8", "9", "10", "11", "12"])("selectively invalidates schema v%s and keeps vectors and signed memories", async (version) => {
        const legacy = open();
        await legacy.initialize();
        const html = path.join(path.dirname(testDbPath), "index.HTML");
        const ts = path.join(path.dirname(testDbPath), "main.ts");
        const files = [html, ts, ...["legacy.HTM", "style.CSS", "entry.JS", "common.CJS", "module.MJS", "widget.jsx", "widget.tsx", "resolver.rs"]
            .map(name => path.join(path.dirname(testDbPath), name))];
        for (const file of files) legacy.upsertFile(file, legacy.hashContent(file));
        const id = legacy.insertChunk(ts, "fn", "ts", "func", 1, 1, 0, 2, "fn");
        legacy.putEmbeddings("model", [{ hash: "cached", vec: Int8Array.of(3, 4) }]);
        legacy.upsertEngram(html, "hero", "ast", "remember");
        legacy.setMetadata("parser_schema_version", version);
        legacy.close();

        const current = open();
        await current.initialize();
        expect(current.getMetadata("parser_schema_version")).toBe("13");
        // v13: .htm is chunked as HTML (indexer), so only .htm pages are rebuilt from v12.
        const v = Number(version);
        expect(files.filter(file => current.fileNeedsUpdate(file, file)).map(file => path.basename(file)))
            .toEqual([...(v < 11 ? ["index.HTML"] : []), "legacy.HTM", ...(v < 11 ? ["style.CSS"] : []),
                ...(v < 8 ? ["entry.JS", "common.CJS", "module.MJS"] : []), ...(v < 12 ? ["resolver.rs"] : [])]);
        expect(current.getChunksBySymbolExact("fn")[0].id).toBe(id);
        expect(current.getEmbeddings("model").get("cached")).toEqual(Int8Array.of(3, 4));
        expect(current.getEngramsForFile(html).get("hero")?.insight).toBe("remember");
        current.close();
    });

    it("can retry initialization after the migration fails to set the schema version", async () => {
        const legacy = open();
        await legacy.initialize();
        const file = path.join(path.dirname(testDbPath), "module.js");
        const content = "module.exports = function answer() { return 42; };";
        legacy.upsertFile(file, legacy.hashContent(content));
        legacy.setMetadata("parser_schema_version", "7");
        legacy.close();
        const before = fs.readFileSync(testDbPath);

        const current = open();
        vi.spyOn(current, "setMetadata").mockImplementationOnce(key => {
            expect(key).toBe("parser_schema_version");
            expect(current.fileNeedsUpdate(file, content)).toBe(true);
            throw new Error("schema write failed");
        });
        // Both calls share one in-flight initialization.
        const rejected = await Promise.allSettled([current.initialize(), current.initialize()]);
        expect(rejected.map(result => result.status)).toEqual(["rejected", "rejected"]);
        expect(rejected[0]).toMatchObject({ reason: { message: "schema write failed" } });
        expect(fs.readFileSync(testDbPath).equals(before)).toBe(true);

        await current.initialize();
        expect(current.getMetadata("parser_schema_version")).toBe("13");
        expect(current.fileNeedsUpdate(file, content)).toBe(true);
        current.close();
    });

    it("compacts >=1 MB of dead freelist pages on save() after clearing bloated HTML chunks", async () => {
        const legacy = open();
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

        const compacted = open();
        await compacted.initialize();
        compacted.clearChunks(html);
        compacted.save();
        compacted.close();

        const compactedBytes = fs.statSync(testDbPath).size;
        expect(compactedBytes).toBeLessThan(bloatedBytes * 0.25);

        const reopened = open();
        await reopened.initialize();
        expect(reopened.getChunksBySymbolExact("keep")[0].id).toBe(keptId);
        expect(reopened.getEmbeddings("voyage-code-4").get("h1")?.[0]).toBe(7);
        expect(reopened.getEngramsForFile(ts).get("keep")?.insight).toBe("ASSERT: stable");
        reopened.close();
    });

    // Test 4 (.vec stale unlink) removed v11.0.0: .vec file no longer
    // created or managed post-embeddings amputation.
});
