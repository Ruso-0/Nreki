import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NrekiEngine } from "../src/engine.js";
import { NrekiDB } from "../src/database.js";
import { VectorIndex } from "../src/search/vector-index.js";
import { handleFastGrep, handleSearch } from "../src/handlers/navigate.js";
import { handleContext } from "../src/handlers/context-pack.js";
import { handleStatus } from "../src/handlers/guard.js";
import { TokenMonitor } from "../src/monitor.js";
import type { RouterDependencies } from "../src/router.js";

function textOf(r: { content: Array<{ text?: string }> }): string {
    return r.content.map(c => c.text ?? "").join("\n");
}

describe("Field report fixes: fast_grep pipe alternation, CSS context coupling, and Voyage observability", () => {
    let root: string;
    const engines: NrekiEngine[] = [];

    beforeEach(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-css-voyage-"));
        vi.stubEnv("NREKI_SEMANTIC", "");
        vi.stubEnv("NREKI_VOYAGE_API_KEY", "");
        vi.stubEnv("VOYAGE_API_KEY", "");
        vi.stubEnv("NREKI_VOYAGE_RERANK", "");
    });

    afterEach(() => {
        for (const engine of engines.splice(0)) engine.shutdown();
        fs.rmSync(root, { recursive: true, force: true });
        vi.unstubAllEnvs();
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    function writeSite(): void {
        fs.mkdirSync(path.join(root, "css"), { recursive: true });
        fs.mkdirSync(path.join(root, "js"), { recursive: true });

        fs.writeFileSync(
            path.join(root, "verificar.html"),
            [
                "<!doctype html>",
                '<html lang="es">',
                "<head>",
                '  <link rel="stylesheet" href="css/components.css">',
                '  <link rel="stylesheet" href="css/verificar.css">',
                "</head>",
                "<body>",
                '  <header><nav class="site-nav">Force Peru</nav></header>',
                '  <main id="verify-page">',
                '    <h1>Página de verificación de certificados</h1>',
                '    <section class="contact-layout">',
                '      <div class="verify-card">Consultar código QR</div>',
                '      <aside class="verify-help">Soporte</aside>',
                "    </section>",
                "  </main>",
                "</body>",
                "</html>",
            ].join("\n"),
        );

        fs.writeFileSync(
            path.join(root, "css", "components.css"),
            [
                ".site-nav { display: flex; gap: 16px; }",
                ".btn-primary { padding: 10px 16px; border-radius: 6px; }",
                ".contact-layout {",
                "  display: grid;",
                "  grid-template-columns: minmax(0, 1.15fr) minmax(280px, 0.85fr);",
                "  gap: 32px;",
                "  align-items: start;",
                "}",
                ".contact-layout > aside { position: sticky; top: 24px; }",
                ".verify-card {",
                "  padding: 24px;",
                "  border: 1px solid #d0d7de;",
                "  border-radius: 12px;",
                "}",
            ].join("\n"),
        );

        fs.writeFileSync(
            path.join(root, "css", "verificar.css"),
            [
                "/* Estilos responsivos de la página de verificación */",
                "@media (max-width: 900px) {",
                "  .contact-layout {",
                "    grid-template-columns: 1fr;",
                "  }",
                "}",
            ].join("\n"),
        );

        // Unrelated stylesheet NOT linked by verificar.html — must not pollute verification layout context
        fs.writeFileSync(
            path.join(root, "css", "capacitacion.css"),
            [
                ".course-layout {",
                "  display: grid;",
                "  grid-template-columns: repeat(3, 1fr);",
                "}",
            ].join("\n"),
        );

        // Unrelated JS/HTML files mentioning certificates/verification words
        fs.writeFileSync(
            path.join(root, "js", "certificados.mjs"),
            "export function emitirCertificado(codigo) { return { codigo, verificado: true }; }\n",
        );
        fs.writeFileSync(
            path.join(root, "js", "qr-encode.js"),
            "function encodeQrPayload(url) { return String(url).trim(); }\n",
        );
    }

    it("fast_grep splits unescaped '|' into literal terms when literal query has 0 matches, while keeping real literal pipes intact", async () => {
        writeSite();
        fs.writeFileSync(path.join(root, "js", "union.ts"), "export type Mode = 'alpha|beta';\n");
        const engine = new NrekiEngine({ dbPath: path.join(root, ".nreki.db"), watchPaths: [root] });
        engines.push(engine);
        await engine.ensureIndexed();
        const deps = { engine } as RouterDependencies;

        // 1. Multi-selector alternation that used to return "No matches found"
        const multi = textOf(await handleFastGrep({
            action: "fast_grep",
            query: "verify-layout|contact-layout|verify-card",
        }, deps));
        expect(multi).toContain('No literal match for "|"; matched any of: "contact-layout", "verify-card"; 0 hits for "verify-layout"');
        expect(multi).toContain("css/components.css :: .contact-layout");
        expect(multi).toContain("css/components.css :: .verify-card");
        expect(multi).toContain("verificar.html");

        // 2. Literal pipe present in source code still matches literally first
        const literal = textOf(await handleFastGrep({
            action: "fast_grep",
            query: "alpha|beta",
        }, deps));
        expect(literal).not.toContain('No literal match for "|"');
        expect(literal).toContain("js/union.ts");

        // 3. Unmatched regex syntax gives a clear literal-substring hint
        const regexMiss = textOf(await handleFastGrep({
            action: "fast_grep",
            query: "^\\.missing-[a-z]+$",
        }, deps));
        expect(regexMiss).toContain("Hint: fast_grep matches literal substrings, not regular expressions");
    });

    it("context resolves explicit CSS selectors (.contact-layout, .verify-card) directly to their CSS rules", async () => {
        writeSite();
        const engine = new NrekiEngine({ dbPath: path.join(root, ".nreki.db"), watchPaths: [root] });
        engines.push(engine);
        await engine.ensureIndexed();
        const deps = { engine } as RouterDependencies;

        const text = textOf(await handleContext({
            action: "context",
            query: "Adjust two-column grid in .contact-layout and padding of .verify-card",
        }, deps));

        expect(text).toContain("css/components.css");
        expect(text).toContain("grid-template-columns: minmax(0, 1.15fr) minmax(280px, 0.85fr);");
        expect(text).toContain(".contact-layout > aside");
        expect(text).toContain(".verify-card {");
        expect(text).not.toContain("emitirCertificado");
    });

    it("context couples matched HTML/CSS pages to base rules in linked stylesheets (.contact-layout in components.css)", async () => {
        writeSite();
        const engine = new NrekiEngine({ dbPath: path.join(root, ".nreki.db"), watchPaths: [root] });
        engines.push(engine);
        await engine.ensureIndexed();
        const deps = { engine } as RouterDependencies;

        const text = textOf(await handleContext({
            action: "context",
            query: "diseño de dos columnas de la página de verificación",
        }, deps));

        expect(text).toContain("verificar.css");
        expect(text).toContain("verificar.html");
        expect(text).toContain("css/components.css");
        expect(text).toContain("grid-template-columns: minmax(0, 1.15fr) minmax(280px, 0.85fr);");
        // Unlinked capacitacion.css must not be pulled in by the HTML->CSS bridge
        expect(text).not.toContain("course-layout");
    });

    it("counts duplicate chunks, exclusions, pending chunks and unique live vectors", async () => {
        const db = new NrekiDB(path.join(root, "vectors.db"), root);
        await db.initialize();
        try {
            const insert = (file: string, body: string, line: number) => db.insertChunk(path.resolve(root, file),
                "fn", body, "top_level", line, line, 0, body.length, "");
            const repeated = "export const message = 'This message is long enough to be eligible';";
            insert("code.ts", repeated, 1);
            insert("code.ts", repeated, 2);
            insert("code.ts", "import { thisIsALongImportRatherThanAFunction } from './other';", 3);
            insert(".env", repeated, 1);
            insert("../outside.ts", repeated, 1);
            const index = new VectorIndex(db, { apiKey: "fake", model: "test" }, root);
            db.putEmbeddings("test", [{ hash: "orphan", vec: new Int8Array([1, 0]) }]);
            const getVectors = vi.spyOn(db, "getEmbeddings");
            const getChunks = vi.spyOn(db, "getEmbeddingSources");
            expect(index.inspect()).toMatchObject({ totalChunks: 5, eligibleChunks: 2, embeddedChunks: 0,
                pendingChunks: 2, skippedShort: 1, skippedExcluded: 2, uniqueVectors: 0 });
            index.inspect();
            expect(getVectors).toHaveBeenCalledTimes(1);
            expect(getChunks).toHaveBeenCalledTimes(1);
            vi.stubGlobal("fetch", vi.fn(async () => Response.json({ data: [{ index: 0, embedding: [1, 0] }] })));
            await index.sync();
            expect(index.inspect()).toMatchObject({ totalChunks: 5, eligibleChunks: 2, embeddedChunks: 2,
                pendingChunks: 0, skippedShort: 1, skippedExcluded: 2, uniqueVectors: 1 });
        } finally {
            db.close();
        }
    });

    it.each([false, true])("surfaces actual Voyage provenance in search, context, and status (rerank %s)", async rerank => {
        writeSite();
        fs.writeFileSync(path.join(root, "js", "tiny.js"), "const x = 1;\n");
        fs.writeFileSync(path.join(root, ".env"), "SECRET_TOKEN=super-secret-value-1234567890\n");

        vi.stubEnv("NREKI_SEMANTIC", "voyage");
        vi.stubEnv("NREKI_VOYAGE_API_KEY", "pa-test-voyage-key");
        vi.stubEnv("NREKI_VOYAGE_RERANK", rerank ? "1" : "0");
        const mode = rerank ? "dense+rerank" : "dense";
        const model = rerank ? "voyage-code-4 + rerank-3" : "voyage-code-4";

        let failQuery = false;
        let wrongDim = true;
        vi.stubGlobal("fetch", vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
            const body = JSON.parse(String(init?.body ?? "{}")) as { input?: string[]; input_type?: string; documents?: string[] };
            if (String(url).endsWith("/rerank")) {
                return Response.json({ data: body.documents!.map((_, index) => ({ index, relevance_score: 1 / (index + 1) })) });
            }
            if (body.input?.[0].includes("malformed reply")) return Response.json({ data: {} });
            if (body.input?.[0] === "temporary dimension change" && wrongDim) {
                return Response.json({ data: [{ index: 0, embedding: [1, 0] }] });
            }
            if (body.input_type === "query" && failQuery) {
                return new Response("rate limit", { status: 429, headers: { "retry-after": "5" } });
            }
            const inputs = body.input ?? [];
            const data = inputs.map((text, index) => {
                const vec = new Array<number>(8).fill(0.1);
                if (/grid|column|verific|contact-layout/i.test(text)) vec[0] = 0.95;
                else vec[1] = 0.95;
                return { index, embedding: vec };
            });
            return new Response(JSON.stringify({ data }), {
                status: 200,
                headers: { "Content-Type": "application/json" },
            });
        }));

        const engine = new NrekiEngine({ dbPath: path.join(root, ".nreki.db"), watchPaths: [root] });
        engines.push(engine);
        await engine.syncSemanticIndex();
        const deps = {
            engine,
            monitor: new TokenMonitor(),
        } as unknown as RouterDependencies;

        const searchOk = textOf(await handleSearch({ action: "search", query: "two column verification layout", limit: 3 }, deps));
        expect(searchOk).toContain(`[dense: ${model}]`);

        const ctxOk = textOf(await handleContext({ action: "context", query: "diseño de dos columnas de verificación" }, deps));
        expect(ctxOk.split("\n")[0]).toContain(`[dense: ${model}]`);

        // 3. Status reports active model, dimension, eligible/skipped chunk breakdown, and last query OK
        const statusOk = textOf(await handleStatus(deps));
        expect(statusOk).toContain("Semantic: voyage-code-4 (8d)");
        expect(statusOk).toContain("eligible chunks");
        expect(statusOk).toContain("short/import-only skipped");
        expect(statusOk).toContain(`last query: [dense: ${model}]`);
        const coverage = engine.getSemanticStatus();
        expect(statusOk).toContain(`${coverage.embeddedChunks}/${coverage.eligibleChunks} eligible chunks embedded, ${coverage.uniqueVectors} unique vectors`);
        expect(statusOk).toContain(`${coverage.skippedShort} short/import-only skipped, ${coverage.skippedExcluded} excluded, ${coverage.pendingChunks} pending`);

        // 4. When Voyage fails at query time (e.g. HTTP 429 on uncached query), search & status report BM25 fallback explicitly
        failQuery = true;
        const searchFallback = textOf(await handleSearch({ action: "search", query: "uncached failing query string", limit: 3 }, deps));
        expect(searchFallback).toContain("[BM25 fallback: HTTP 429 (rate limited)]");

        const statusAfterFail = textOf(await handleStatus(deps));
        expect(statusAfterFail).toContain("last query: [BM25 fallback: HTTP 429 (rate limited)]");

        failQuery = false;
        const [cached, malformed] = await Promise.all([
            engine.search("two column verification layout", 3),
            engine.search("malformed reply", 3),
        ]);
        expect(engine.getLastSearchProvenance(cached)).toMatchObject({ mode, fromCache: true });
        expect(engine.getLastSearchProvenance(malformed)).toMatchObject({
            mode: "bm25-fallback", fallbackReason: "response did not match the request",
        });
        const mismatch = await engine.search("temporary dimension change");
        expect(engine.getLastSearchProvenance(mismatch)?.fallbackReason).toBe("vector dimension mismatch");
        wrongDim = false;
        const recovered = await engine.search("temporary dimension change");
        expect(engine.getLastSearchProvenance(recovered)).toMatchObject({ mode, fromCache: false });
        const mixed = textOf(await handleContext({ action: "context", query:
            "1. Review the two column responsive layout\n2. Handle a malformed reply for verification" }, deps));
        expect(mixed.split("\n")[0]).toContain(`[dense: ${model}]`);
        expect(mixed.split("\n")[0]).toContain("[BM25 fallback: response did not match the request]");
        if (!rerank) expect(mixed.split("\n")[0]).not.toContain("+ rerank-3");
        const last = engine.getSemanticStatus().lastQuery;
        const direct = textOf(await handleContext({ action: "context", query: "emitirCertificado" }, deps));
        expect(direct.split("\n")[0]).not.toMatch(/\[dense:|\[BM25/);
        expect(engine.getSemanticStatus().lastQuery).toEqual(last);
    });
});
