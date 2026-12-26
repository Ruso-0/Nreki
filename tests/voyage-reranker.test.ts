import { afterEach, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NrekiDB } from "../src/database.js";
import { formatSearchProvenance, SearchEngine } from "../src/engine/searcher.js";
import { VoyageReranker } from "../src/search/reranker.js";
import { VectorIndex } from "../src/search/vector-index.js";
import { resolveVoyageConfig } from "../src/search/voyage.js";
import { voyageRequest } from "./voyage-request.js";
import { defined } from "./defined.js";
import { gate } from "./gate.js";

const root = path.resolve(os.tmpdir(), "rerank-fixture");
const candidates = ["src/view.tsx", ".env.local", "src/dialog.ts", "../escape.ts", "docs/guide.md"]
    .map((file, i) => ({
        id: i, path: path.resolve(root, file), symbol_name: "show",
        raw_code: 'const password = "canary-private-value";\n' + "x".repeat(1800) + " show certificate",
    }));
const ordered = () => Response.json({ data: [2, 1, 0].map((index, i) => ({ index, relevance_score: 1 - i / 3 })) });
const client = () => new VoyageReranker("dummy-key", "rerank-3", root);

afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
    vi.restoreAllMocks();
});

it("requires semantic and reranking opt-ins, and respects the rerank model override", () => {
    const env = { NREKI_VOYAGE_API_KEY: "key", NREKI_SEMANTIC: "voyage" };
    expect(resolveVoyageConfig({ ...env, NREKI_SEMANTIC: "", NREKI_VOYAGE_RERANK: "1" })).toBeNull();
    for (const flag of ["", "0", "off", "false"]) {
        expect(resolveVoyageConfig({ ...env, NREKI_VOYAGE_RERANK: flag })?.rerankModel).toBeUndefined();
    }
    expect(resolveVoyageConfig({ ...env, NREKI_VOYAGE_RERANK: "1" })?.rerankModel).toBe("rerank-3");
    expect(resolveVoyageConfig({ ...env, NREKI_VOYAGE_RERANK: "on", NREKI_VOYAGE_RERANK_MODEL: "rerank-3-lite" })?.rerankModel).toBe("rerank-3-lite");
});

it("redacts before cutting, drops private/outside paths, maps IDs, coalesces and invalidates changed pools", async () => {
    const fetch = vi.fn(async (_url: string, _init: RequestInit) => ordered());
    vi.stubGlobal("fetch", fetch);
    const c = client();
    const q = 'show certificate\nconst password = "canary-query-value"';
    expect(await c.rank(q, candidates.slice(0, 3), 1)).toBeNull();
    const pending = c.rank(q, candidates, 1);
    expect(await c.rank("different task", candidates, 1)).toBeNull();
    expect(await Promise.all([pending, c.rank(q, candidates, 1)])).toEqual([[4, 2, 0], [4, 2, 0]]);
    expect(await c.rank(q, candidates, 1)).toEqual([4, 2, 0]);
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0];
    expect(url).toBe("https://api.voyageai.com/v1/rerank");
    expect(init.signal).toBeInstanceOf(AbortSignal);
    const body = voyageRequest(init);
    expect(body.model).toBe("rerank-3");
    expect(body.documents).toHaveLength(3);
    expect(body.documents.every(d => d.length <= 1200)).toBe(true);
    for (const secret of ["canary-", ".env.local", "escape.ts", root]) expect(String(init.body)).not.toContain(secret);
    await c.rank(q, candidates, 2);
    await c.rank(q, [...candidates].reverse(), 2);
    expect(fetch).toHaveBeenCalledTimes(3);
});

it("centers on translated HTTP terms and exact references after redaction, within the existing cap", async () => {
    const fetch = vi.fn(async (_url: string, _init: RequestInit) => ordered());
    vi.stubGlobal("fetch", fetch);
    const apiKey = "pa-" + "a".repeat(48);
    const rawCode = [
        "// prefix-marker",
        "function redirected() { return header; }",
        "res.clearCookieBackup = logger.clearCookie;",
        "// Ver completa constancia",
        " ".repeat(1600),
        "res.redirect = function redirect() {",
        `    const apiKey = "${apiKey}";`,
        '    response.setHeader("Location", url);',
        "};",
        " ".repeat(1600),
        "res.clearCookie = function clearCookie() {};",
        'const label = "Ver constancia completa";',
        "archivo: { datos: unaFuncion; }",
    ].join("\n");
    const pool = candidates.map(row => ({ ...row, raw_code: rawCode }));
    const reranker = client();
    const localized = "¿Dónde se redirige con una cabecera?";
    const literal = "¿Dónde se muestra «Ver constancia completa»?";
    const symbol = "¿Dónde se usa res.clearCookie?";
    const noise = "¿Dónde se hace esto con los datos en el archivo?";
    for (const query of [localized, literal, symbol, noise]) await reranker.rank(query, pool, 1);
    const requests = fetch.mock.calls.map(([, init]) => voyageRequest(init));
    expect(requests.map(({ query }) => query)).toEqual([localized, literal, symbol, noise]);
    for (const { documents } of requests) {
        expect(documents.every(doc => doc.length <= 1200 && !doc.includes(apiKey))).toBe(true);
    }
    expect(requests[0].documents[0]).toContain("res.redirect = function redirect");
    expect(requests[0].documents[0]).toContain("<redacted>");
    expect(requests[0].documents[0]).not.toContain("prefix-marker");
    expect(requests[1].documents[0]).toContain('const label = "Ver constancia completa"');
    expect(requests[2].documents[0]).toContain("res.clearCookie = function clearCookie");
    expect(requests[3].documents[0]).toContain("prefix-marker");
});

it("honors both Retry-After and the RPM/TPM quota without queueing a retry", async () => {
    vi.useFakeTimers();
    const fetch = vi.fn<typeof globalThis.fetch>()
        .mockResolvedValueOnce(new Response("3 RPM and 1K TPM", { status: 429, headers: { "retry-after": "70" } }))
        .mockImplementation(async () => ordered());
    vi.stubGlobal("fetch", fetch);
    const c = client();
    expect(await c.rank("query", candidates, 1)).toBeNull();
    vi.advanceTimersByTime(65_000);
    const tiny = candidates.map(r => ({ ...r, raw_code: "tiny" }));
    expect(await c.rank("query", tiny, 2)).toBeNull();
    vi.advanceTimersByTime(5001);
    expect(await c.rank("query", candidates, 2)).toBeNull(); // exceeds 1K TPM
    expect(await c.rank("query", tiny, 2)).toEqual([4, 2, 0]);
    expect(fetch).toHaveBeenCalledTimes(2);
});

it("keeps rerank diagnostics with each request, including callers sharing a failed HTTP response", async () => {
    const answer = gate<Response>();
    const fetch = vi.fn(() => answer.opened);
    vi.stubGlobal("fetch", fetch);
    const reranker = client();
    const first: { reason?: string } = {}, same: { reason?: string } = {}, busy: { reason?: string } = {};
    const pending = reranker.rank("request", candidates, 1, first);
    const shared = reranker.rank("request", candidates, 1, same);
    expect(await reranker.rank("other request", candidates, 1, busy)).toBeNull();
    answer.open(new Response(null, { status: 503 }));
    expect(await Promise.all([pending, shared])).toEqual([null, null]);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(first.reason).toBe("HTTP 503");
    expect(same).toEqual(first);
    expect(busy.reason).toBe("another rerank is in progress");
});

it("ignores invalid rankings and falls back after a timeout", async () => {
    const deadline = new DOMException("deadline", "TimeoutError");
    const fetch = vi.fn<typeof globalThis.fetch>()
        .mockResolvedValueOnce(Response.json({ data: [0, 0, 0].map(index => ({ index, relevance_score: 1 })) }))
        .mockImplementationOnce(async (_url, init) => {
            return new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(deadline)));
        });
    vi.stubGlobal("fetch", fetch);
    const c = client();
    expect(await c.rank("query", candidates, 1)).toBeNull();
    const controller = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(controller.signal);
    const pending = c.rank("query", candidates, 1);
    expect(timeout).toHaveBeenCalledWith(1800);
    controller.abort(deadline);
    expect(await pending).toBeNull();
    expect(await c.rank("another query", candidates, 1)).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(2);
});

it("fuses a rerank vote with the path prior, skips symbol consensus and preserves scores on failure", async () => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-ranks-"));
    const db = new NrekiDB(path.join(temp, "fixture.db"), temp);
    const fetch = vi.fn(async () => ordered());
    vi.stubGlobal("fetch", fetch);
    try {
        await db.initialize();
        const rows = ["src/view.ts", "src/widget.ts", "docs/note.ts"].map((rel, i) => {
            const name = ["showDialog", "renderCard", "addNote"][i];
            return db.insertChunk(path.join(temp, rel), "", "common word " + name, "function", 1, 1, 0, 50, name);
        });
        const vectors = new VectorIndex(db, { model: "voyage-code-4", apiKey: "dummy", rerankModel: "rerank-3" }, temp);
        vi.spyOn(vectors, "searchQuery").mockResolvedValue(rows.map((id, i) => ({ id, score: 1 - .01 * i })));
        const engine = new SearchEngine(db, async () => ({ tiers: new Map(), inDegree: new Map(), importedBy: new Map() }),
            () => temp, async () => {}, () => vectors);
        expect((await engine.search("showDialog"))[0].symbolName).toBe("showDialog");
        expect(fetch).not.toHaveBeenCalled();
        const closeScores = db.getChunksByIds(rows).map(row =>
            ({ ...row, rrf_score: row.id === rows[0] ? 1.05 : 1 }));
        vi.spyOn(db, "searchKeywordOnly").mockReturnValueOnce(closeScores);
        await engine.search("showDialog");
        expect(fetch).toHaveBeenCalledTimes(1);
        fetch.mockClear();
        const baseline = await engine.search("common word", 3, { rerank: false });
        const reranked = await engine.search("common word", 3);
        expect(engine.getLastProvenance(reranked)).toMatchObject({ mode: "dense+rerank", model: "voyage-code-4", rerankModel: "rerank-3" });
        expect(fetch).toHaveBeenCalledTimes(1);
        expect(reranked[0].path).toContain(path.sep + "src" + path.sep);
        expect(reranked[0].score).toBeGreaterThan(baseline[0].score);
        fetch.mockResolvedValueOnce(new Response(null, { status: 503 }));
        const fallback = await engine.search("COMMON WORD", 3);
        expect(engine.getLastProvenance(fallback)?.mode).toBe("dense");
        expect(formatSearchProvenance(engine.getLastProvenance(fallback))).toBe("[dense: voyage-code-4] [rerank fallback: HTTP 503]");
        expect(formatSearchProvenance(engine.getTelemetry().lastQuery)).toBe(formatSearchProvenance(engine.getLastProvenance(fallback)));
        expect(formatSearchProvenance(engine.getLastProvenance(baseline))).toBe("[dense: voyage-code-4]");
        expect(engine.getTelemetry().rerankedQueries).toBe(2);
        expect(fetch).toHaveBeenCalledTimes(2);
        expect(fallback).toEqual(baseline);
    } finally {
        db.close();
        fs.rmSync(temp, { recursive: true, force: true });
    }
});

it("promotes exact visible text, attribute and JSX expression over an equally frequent prose literal", async () => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-phrases-"));
    const db = new NrekiDB(path.join(temp, "fixture.db"), temp);
    try {
        await db.initialize();
        const q = "Ver constancia completa";
        const code = [
            '<button title="Ver constancia completa" />',
            "<button>{expanded ? 'Cerrar' : 'Ver constancia completa'}</button>",
            "<button>Ver constancia completa</button>",
            "'Ver constancia completa';",
        ];
        const ids = code.map((s, i) => db.insertChunk(path.join(temp, i + ".tsx"), "", s, "function", 1, 1));
        const neutral = new Map(db.searchKeywordOnly(q, 5, "").map(r => [r.id, r.rrf_score]));
        expect([...neutral.keys()][0]).toBe(ids[3]);
        const scored = db.searchKeywordOnly(q, 5);
        for (const row of scored) {
            const factor = row.id === ids[3] ? 1.30 : 1.65;
            expect(row.rrf_score / defined(neutral.get(row.id))).toBeCloseTo(factor);
        }
        expect(scored[0].id).not.toBe(ids[3]);
        expect(db.searchKeywordOnly("expanded", 5)).toEqual(db.searchKeywordOnly("expanded", 5, ""));
    } finally {
        db.close();
        fs.rmSync(temp, { recursive: true, force: true });
    }
});
