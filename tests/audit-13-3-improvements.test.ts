import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AstSandbox } from "../src/ast-sandbox.js";
import { CircuitBreaker } from "../src/circuit-breaker.js";
import { NrekiDB } from "../src/database.js";
import { NrekiEngine } from "../src/engine.js";
import { SearchEngine } from "../src/engine/searcher.js";
import { handleEdit } from "../src/handlers/code/edit.js";
import { handleContext } from "../src/handlers/context-pack.js";
import {
    handleFastGrep,
    handleOrphanOracle,
    handlePrepareRefactor,
    handleReferences,
    handleSearch,
} from "../src/handlers/navigate.js";
import { TokenMonitor } from "../src/monitor.js";
import { ASTParser } from "../src/parser.js";
import type { DependencyGraph } from "../src/repo-map.js";
import type { VectorIndex } from "../src/search/vector-index.js";
import { VoyageReranker } from "../src/search/reranker.js";

let root: string;
let engine: NrekiEngine | undefined;

beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-audit-13-3-"));
    vi.stubEnv("NREKI_SEMANTIC", "");
    vi.stubEnv("NREKI_VOYAGE_API_KEY", "");
    vi.stubEnv("VOYAGE_API_KEY", "");
});

afterEach(() => {
    engine?.shutdown();
    engine = undefined;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true });
});

function write(rel: string, content: string | Buffer): string {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
    return full;
}

function openDeps(dbPath = path.join(root, ".nreki.db")) {
    engine = new NrekiEngine({ dbPath, watchPaths: [root] });
    return {
        engine,
        monitor: new TokenMonitor(),
        sandbox: new AstSandbox(),
        circuitBreaker: new CircuitBreaker(root),
    };
}

const emptyGraph: DependencyGraph = {
    importedBy: new Map(),
    inDegree: new Map(),
    tiers: new Map(),
};

describe("Step 1: calibrated rerank scores, low-confidence floor & warm stat reconciliation", () => {
    it("parses calibrated relevance_score in VoyageReranker.rankScored", async () => {
        const fetchMock = vi.fn(async () => new Response(JSON.stringify({
            data: [
                { index: 2, relevance_score: 0.84 },
                { index: 0, relevance_score: 0.31 },
                { index: 1, relevance_score: 0.04 },
            ],
        }), { status: 200, headers: { "content-type": "application/json" } }));
        vi.stubGlobal("fetch", fetchMock);

        const reranker = new VoyageReranker("pa-test-key", "rerank-3", root);
        const ranked = await reranker.rankScored("validate certificate code", [
            { id: 10, path: path.join(root, "src/a.ts"), raw_code: "export const a = 1;", symbol_name: "a" },
            { id: 20, path: path.join(root, "src/b.ts"), raw_code: "export const b = 2;", symbol_name: "b" },
            { id: 30, path: path.join(root, "src/c.ts"), raw_code: "export function verifyCode() {}", symbol_name: "verifyCode" },
        ], 1);

        expect(ranked).toEqual([
            { id: 30, score: 0.84 },
            { id: 10, score: 0.31 },
            { id: 20, score: 0.04 },
        ]);
    });

    it("returns low-confidence 'no clear match' instead of padding unrelated dense hits", async () => {
        const db = new NrekiDB(path.join(root, ".lowconf.db"));
        await db.initialize();
        const p1 = write("css/cards.css", ".service-card { display: grid; }\n");
        const p2 = write("css/grid.css", ".service-grid { gap: 16px; }\n");
        const p3 = write("css/footer.css", ".site-footer { padding: 24px; }\n");
        const id1 = db.insertChunk(p1, ".service-card", ".service-card { display: grid; }", "css_rule", 1, 1, 0, 32, ".service-card");
        const id2 = db.insertChunk(p2, ".service-grid", ".service-grid { gap: 16px; }", "css_rule", 1, 1, 0, 28, ".service-grid");
        const id3 = db.insertChunk(p3, ".site-footer", ".site-footer { padding: 24px; }", "css_rule", 1, 1, 0, 31, ".site-footer");

        class LowScoreReranker extends VoyageReranker {
            override async rank(): Promise<number[] | null> {
                return [id1, id2, id3];
            }
            override async rankScored() {
                return [
                    { id: id1, score: 0.07 },
                    { id: id2, score: 0.05 },
                    { id: id3, score: 0.02 },
                ];
            }
        }

        const fakeVectors: Pick<VectorIndex, "model" | "rerankModel" | "searchQuery" | "reranker"> = {
            model: "voyage-code-4",
            rerankModel: "rerank-3",
            searchQuery: async () => [
                { id: id1, score: 0.42 },
                { id: id2, score: 0.39 },
                { id: id3, score: 0.35 },
            ],
            reranker: new LowScoreReranker("pa-test", "rerank-3", root),
        };

        const searcher = new SearchEngine(
            db,
            async () => emptyGraph,
            () => root,
            async () => {},
            () => fakeVectors as VectorIndex,
        );

        const hits = await searcher.search("per-service color theme overrides", 5);
        expect(hits).toEqual([]);
        const prov = searcher.getLastProvenance(hits);
        expect(prov).toMatchObject({
            mode: "dense+rerank",
            lowConfidence: true,
            bestRerankScore: 0.07,
        });
        db.close();

        // End-to-end through handleSearch: verify user-facing [no clear match] message
        const deps = openDeps();
        await deps.engine.ensureIndexed();
        vi.spyOn(deps.engine, "search").mockResolvedValue(hits);
        vi.spyOn(deps.engine, "getLastSearchProvenance").mockReturnValue(prov);
        const res = await handleSearch({ action: "search", query: "per-service color theme overrides" }, deps);
        expect(res.content[0].text).toContain("no clear match");
        expect(res.content[0].text).toContain("0.07");
        expect(res.content[0].text).toContain("[no clear match]");
        // The threshold is provisional: the note must not claim the code is absent.
        expect(res.content[0].text).toContain("does not prove absence");
        expect(res.content[0].text).not.toContain("may not exist");
    });

    it("skips AST re-parsing on warm reload when mtime_ms and size match", async () => {
        const dbFile = path.join(root, ".warm.db");
        const untouched = write("src/stable.ts", "export function stableCalc(x: number): number {\n  return x * 2;\n}\n");
        const changed = write("src/changing.ts", "export function stepOne(): number {\n  return 1;\n}\n");

        const first = new NrekiEngine({ dbPath: dbFile, watchPaths: [root] });
        await first.ensureIndexed();
        expect(first.getStats().filesIndexed).toBe(2);
        first.shutdown();

        // Advance mtime and size on changing.ts only; keep stable.ts untouched.
        const updatedBody = "export function stepOne(): number {\n  return 42;\n}\nexport const extraFlag = true;\n";
        fs.writeFileSync(changed, updatedBody);
        const future = new Date(Date.now() + 5_000);
        fs.utimesSync(changed, future, future);

        const parseSpy = vi.spyOn(ASTParser.prototype, "parse");
        engine = new NrekiEngine({ dbPath: dbFile, watchPaths: [root] });
        await engine.ensureIndexed();

        const parsedPaths = parseSpy.mock.calls.map(call => path.resolve(call[0]));
        expect(parsedPaths).toContain(path.resolve(changed));
        expect(parsedPaths).not.toContain(path.resolve(untouched));
    });
});

describe("Step 2: multi-issue combined reranking & context token-savings accounting", () => {
    it("fuses 4+ sub-issues via a single combined rerankCandidates pass and logs positive savedTokens", async () => {
        const pad = (label: string) =>
            Array.from({ length: 140 }, (_, i) => `export const ${label}Line${i} = ${i};`).join("\n");

        write("src/auth.ts", `export function verifyAuthSessionToken(tok: string): boolean {\n  return tok.startsWith("ok_");\n}\n${pad("auth")}\n`);
        write("src/billing.ts", `export function computeInvoiceTaxCents(amount: number): number {\n  return Math.round(amount * 0.19);\n}\n${pad("billing")}\n`);
        write("src/mailer.ts", `export function dispatchReceiptEmail(to: string): string {\n  return "sent:" + to;\n}\n${pad("mailer")}\n`);
        write("src/audit.ts", `export function recordSecurityAuditTrail(actor: string): string {\n  return "audit:" + actor;\n}\n${pad("audit")}\n`);
        write("src/decoy.ts", `export function unrelatedServiceCardGrid(): string {\n  return "noise";\n}\n${pad("decoy")}\n`);

        const deps = openDeps();
        await deps.engine.ensureIndexed();

        const searchSpy = vi.spyOn(deps.engine, "search");
        const rerankSpy = vi.spyOn(deps.engine, "rerankCandidates").mockImplementation(async (_query, candidates) => {
            const scores = new Map<number, number>();
            for (const c of candidates) {
                const isNoise = c.path.endsWith("decoy.ts");
                scores.set(c.id, isNoise ? 0.04 : 0.82);
            }
            return {
                scores,
                modes: [{ mode: "dense+rerank", model: "voyage-code-4", rerankModel: "rerank-3", fromCache: false }],
            };
        });

        const res = await handleContext({
            action: "context",
            query: [
                "1. session token verification logic in authentication",
                "2. invoice tax rounding calculation in billing",
                "3. receipt email delivery formatting in mailer",
                "4. security trail logging entry in audit",
            ].join("\n"),
        }, deps);

        expect(searchSpy).toHaveBeenCalledTimes(4);
        for (const call of searchSpy.mock.calls) {
            expect(call[2]).toMatchObject({ rerank: false, unrerankedReason: "4 sub-issues" });
        }
        expect(rerankSpy).toHaveBeenCalledTimes(1);
        expect(res.content[0].text).toContain("[dense: voyage-code-4 + rerank-3]");
        expect(res.content[0].text).not.toContain("unrelatedServiceCardGrid");
        expect(deps.engine.getUsageStats().total_saved).toBeGreaterThan(200);
    });
});

describe("Step 3: cross-layer HTML ↔ CSS ↔ JS web graph, <section> landmarks & edit warnings", () => {
    it("chunks <section> landmarks, links HTML/CSS/JS assets in orphan_oracle, resolves .gallery__button across layers, and warns on destructive web edits", async () => {
        write("index.html", [
            "<!doctype html>",
            "<html>",
            "<head>",
            '  <link rel="stylesheet" href="css/gallery.css">',
            "</head>",
            "<body>",
            "  <section class=\"showcase-band\">",
            "    <h2>Galería Institucional</h2>",
            '    <button class="gallery__button" data-gallery-open="main">Ver fotos</button>',
            '    <img src="assets/used-banner.png" alt="Banner">',
            "  </section>",
            '  <script type="module" src="js/gallery.js"></script>',
            "</body>",
            "</html>",
        ].join("\n"));

        write("convenio.html", [
            "<!doctype html>",
            "<html>",
            "<head><link rel=\"stylesheet\" href=\"css/gallery.css\"></head>",
            "<body>",
            "  <section>",
            "    <h2>Convenio Educativo</h2>",
            '    <a class="gallery__button" href="#afiche">Ver afiche</a>',
            "  </section>",
            "</body>",
            "</html>",
        ].join("\n"));

        write("css/tokens.css", ":root { --brand-navy: #0f172a; }\n");
        write("css/gallery.css", [
            '@import "./tokens.css";',
            ".gallery__button {",
            "  background: var(--brand-navy);",
            "  color: #ffffff;",
            "}",
        ].join("\n"));
        write("css/hero.css", ".unused-hero-banner {\n  color: #dc2626;\n}\n");

        write("js/gallery.js", [
            "export function initGalleryModal() {",
            '  const triggers = document.querySelectorAll(".gallery__button");',
            "  return triggers.length;",
            "}",
        ].join("\n"));

        write("assets/used-banner.png", Buffer.alloc(512, 1));
        write("assets/unused-video.mp4", Buffer.alloc(4096, 2));

        const deps = openDeps();
        await deps.engine.ensureIndexed();

        // 1. HTML <section> landmarks without id are indexed whole by class or heading slug instead of <top-level>
        const showcaseChunks = await deps.engine.getChunksBySymbolExact("showcase-band", true);
        expect(showcaseChunks.length).toBe(1);
        expect(showcaseChunks[0].raw_code).toContain("Galería Institucional");
        const headingSectionChunks = await deps.engine.getChunksBySymbolExact("section:convenio-educativo", true);
        expect(headingSectionChunks.length).toBe(1);
        expect(headingSectionChunks[0].raw_code).toContain("Ver afiche");

        // 2. orphan_oracle flags unused css/hero.css + assets/unused-video.mp4, while keeping linked gallery.css, tokens.css & gallery.js
        const orphans = await handleOrphanOracle({ action: "orphan_oracle" }, deps);
        const orphanText = orphans.content[0].text;
        expect(orphanText).toContain("css/hero.css");
        expect(orphanText).toContain("assets/unused-video.mp4");
        expect(orphanText).not.toContain("css/gallery.css");
        expect(orphanText).not.toContain("css/tokens.css");
        expect(orphanText).not.toContain("js/gallery.js");
        expect(orphanText).not.toContain("assets/used-banner.png");

        // 3. references & prepare_refactor enumerate .gallery__button across HTML, CSS, and JS
        const refs = await handleReferences({ action: "references", symbol: ".gallery__button" }, deps);
        expect(refs.content[0].text).toContain("index.html");
        expect(refs.content[0].text).toContain("convenio.html");
        expect(refs.content[0].text).toContain("css/gallery.css");
        expect(refs.content[0].text).toContain("js/gallery.js");

        const prep = await handlePrepareRefactor({ action: "prepare_refactor", symbol: "gallery__button" }, deps);
        expect(prep.content[0].text).toContain("convenio.html");
        expect(prep.content[0].text).toContain("css/gallery.css");
        expect(prep.content[0].text).toContain("js/gallery.js");

        // 4. Removing .gallery__button from css/gallery.css warns about remaining HTML/JS consumers
        const cssEdit = await handleEdit({
            action: "edit",
            path: "css/gallery.css",
            symbol: "<top-level>",
            mode: "patch",
            search_text: ".gallery__button {\n  background: var(--brand-navy);\n  color: #ffffff;\n}",
            replace_text: ".gallery__cta {\n  background: var(--brand-navy);\n  color: #ffffff;\n}",
        }, deps);
        expect(cssEdit.isError).not.toBe(true);
        expect(cssEdit.content[0].text).toContain("[WEB BLAST RADIUS]");
        expect(cssEdit.content[0].text).toContain("convenio.html");
        expect(cssEdit.content[0].text).toContain("js/gallery.js");

        // 5. Introducing a broken local <img src> emits [WEB ASSET WARNING]
        const htmlEdit = await handleEdit({
            action: "edit",
            path: "index.html",
            symbol: "<top-level>",
            mode: "patch",
            search_text: '<img src="assets/used-banner.png" alt="Banner">',
            replace_text: '<img src="assets/missing-logo.svg" alt="Banner">',
        }, deps);
        expect(htmlEdit.isError).not.toBe(true);
        expect(htmlEdit.content[0].text).toContain("[WEB ASSET WARNING]");
        expect(htmlEdit.content[0].text).toContain("assets/missing-logo.svg");
    });
});

describe("Step 4: fast_grep regex, group_by:'match' inventory, group_by:'count' & ReDoS guard", () => {
    it("inventories all hardcoded colors in one regex + group_by:'match' call and blocks ReDoS patterns", async () => {
        write("css/a.css", ".btn { color: #0f172a; border-color: #0f172a; background: #dc2626; }\n");
        write("css/b.css", ".card { color: #0f172a; box-shadow: 0 2px 6px rgb(15, 23, 42); }\n");

        const deps = openDeps();
        await deps.engine.ensureIndexed();

        const inventory = await handleFastGrep({
            action: "fast_grep",
            query: "#[0-9a-fA-F]{6}|rgb\\([^)]+\\)",
            regex: true,
            group_by: "match",
        }, deps);
        const invText = inventory.content[0].text;
        expect(inventory.isError).not.toBe(true);
        expect(invText).toContain("Exact inventory: 5 occurrence(s), 3 distinct value(s) across 2 file(s) (complete).");
        expect(invText).toContain('"#0f172a" — 3× in 2 file(s)');
        expect(invText).toContain('"#dc2626" — 1× in 1 file(s)');
        expect(invText).toContain('"rgb(15, 23, 42)" — 1× in 1 file(s)');

        const counted = await handleFastGrep({
            action: "fast_grep",
            query: "#0f172a",
            group_by: "count",
        }, deps);
        expect(counted.content[0].text).toContain("Exact total: 3 occurrence(s) on 2 line(s) across 2 file(s) (complete).");

        const redos = await handleFastGrep({
            action: "fast_grep",
            query: "(a+)+$",
            regex: true,
        }, deps);
        expect(redos.isError).toBe(true);
        expect(redos.content[0].text).toContain("nested quantifiers");
    });
});
