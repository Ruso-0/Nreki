/**
 * Opt-in Voyage whole-repository index (mocked fetch, no network):
 *  - off unless NREKI_SEMANTIC=voyage (a VOYAGE_API_KEY alone never sends code)
 *  - every eligible chunk embedded once as "document"; sensitive files never sent
 *  - vectors persist (restart = no API calls) and unchanged chunks are reused
 *  - finds a chunk that shares NO words with the query (BM25 cannot)
 *  - invalid key stops indexing, 429 is retried, search always falls back to BM25
 */
import { describe, it, expect, afterEach, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { NrekiEngine } from "../src/engine.js";
import { NrekiDB } from "../src/database.js";
import { VectorIndex } from "../src/search/vector-index.js";
import { resolveVoyageConfig } from "../src/search/voyage.js";
import { voyageRequest, type VoyageRequest } from "./voyage-request.js";
import { defined } from "./defined.js";

const FILES: Record<string, string> = {
    "src/guard/limits.ts":
        "export function ensureContained(root: string, target: string): string {\n" +
        "    if (target.startsWith(\"..\")) { throw new Error(\"traversal\"); }\n" +
        "    return target;\n" +
        "}\n",
    "src/format/counts.ts":
        "export function formatTokenCount(n: number): string {\n" +
        "    return `${n} tokens consumed so far in this run`;\n" +
        "}\n",
    "src/.env.ts": "export const API_KEY = \"xyz-secret-value-do-not-send-abcdefghijklmnopqrstuvwxyz\";\n",
};
const CONCEPT_QUERY = "how do we keep paths inside the workspace boundary";

/** Deterministic fake embeddings: one axis per concept. */
function conceptVector(text: string): number[] {
    const t = text.toLowerCase();
    const v = [0, 0, 0, 0.05];
    if (/traversal|contained|inside the workspace/.test(t)) v[0] = 1;
    if (/token/.test(t)) v[1] = 1;
    if (/api_key/.test(t)) v[2] = 1;
    return v;
}

function voyageMock(status = 200) {
    const calls: VoyageRequest[] = [];
    const fn = vi.fn(async (_url: string, init: { body: string }) => {
        const body = voyageRequest(init);
        calls.push(body);
        if (status !== 200) return { ok: false, status, headers: new Headers(), json: async () => ({}) };
        return {
            ok: true, status: 200, headers: new Headers(),
            json: async () => ({ data: body.input.map((text, index) => ({ index, embedding: conceptVector(text) })) }),
        };
    });
    const docTexts = () => calls.filter(c => c.input_type === "document").flatMap(c => c.input);
    return { fn, calls, docTexts };
}

const cleanups: Array<() => void> = [];
afterEach(() => {
    for (let clean = cleanups.pop(); clean; clean = cleanups.pop()) clean();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
});

function makeProject(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-voyage-"));
    for (const [rel, content] of Object.entries(FILES)) {
        fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
        fs.writeFileSync(path.join(dir, rel), content);
    }
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
}

async function openEngine(dir: string): Promise<NrekiEngine> {
    const engine = new NrekiEngine({ dbPath: path.join(dir, ".nreki-test.db"), watchPaths: [dir] });
    await engine.initialize();
    cleanups.push(() => engine.shutdown());
    return engine;
}

const optIn = () => {
    vi.stubEnv("NREKI_SEMANTIC", "voyage");
    vi.stubEnv("VOYAGE_API_KEY", "pa-test");
};

it("distinguishes qualifiers and short identifier components in a lexical symbol match", async () => {
    const dir = makeProject();
    const db = new NrekiDB(path.join(dir, "names.db"), dir);
    await db.initialize();
    cleanups.push(() => db.close());
    const candidates = ["creditsBeforeTax", "creditsAfterTax", "applyCredits", "doNotApplyCredits", "applyCreditsV2"]
        .map((symbol_name, id) => ({ id, symbol_name }));
    expect([...db.matchingSymbolIds("credits before tax", candidates)]).toEqual([0]);
    expect([...db.matchingSymbolIds("apply credit", candidates)]).toEqual([2]);
});

it("keeps a weak dense vote only for a strong lexical match to the compound symbol name", async () => {
    const dir = makeProject();
    const head = Array.from({ length: 10 }, (_, i) => `worker${i}`);
    const tail = ["applyDeadlines", "credit", "applyCredits"];
    for (const name of [...head, ...tail]) {
        fs.writeFileSync(path.join(dir, "src", `${name}.ts`),
            `export function ${name}(amount: number) { return amount + 1; }\n`);
    }

    optIn();
    vi.stubGlobal("fetch", voyageMock().fn);
    const engine = await openEngine(dir);
    await engine.indexDirectory(dir);
    await engine.syncSemanticIndex();
    const ids = await Promise.all([...head, ...tail].map(async name =>
        (await engine.getChunksBySymbolExact(name, true))[0].id));
    const dense = vi.spyOn(VectorIndex.prototype, "searchQuery");
    try {
        const search = async (tailScores: number[]) => {
            const scores = [...head.map(() => 0.9), ...tailScores];
            dense.mockResolvedValue(ids.map((id, i) => ({ id, score: scores[i] })));
            return engine.search("apply credit", 20);
        };
        const without = await search([0, 0, 0]);
        const withTail = await search([0.3, 0.2, 0.1]);
        const score = (hits: typeof withTail, name: string) => defined(hits.find(r => r.symbolName === name)).score;

        // A lower path prior can sort a strong dense hit behind pruned source chunks.
        // Its established vote must survive both pruning and a new name-based vote.
        const pathBoost = vi.spyOn(NrekiDB.prototype, "pathBoost")
            .mockImplementation(file => path.basename(file) === "credit.ts" ? 0.5 : 1.35);
        try {
            const strong = await search([0, 0.9, 0]);
            const withInterveningHits = await search([0.5, 0.9, 0.4]);
            expect(score(withInterveningHits, "credit")).toBe(score(strong, "credit"));
        } finally {
            pathBoost.mockRestore();
        }
        expect(withTail[0]?.symbolName).toBe("applyCredits");
        expect(score(withTail, "applyCredits")).toBeGreaterThan(score(without, "applyCredits"));
        for (const partial of ["applyDeadlines", "credit"]) {
            expect(score(withTail, partial)).toBe(score(without, partial));
        }
    } finally {
        dense.mockRestore();
    }
});

describe("Voyage semantic index (opt-in)", () => {
    it("is off with only VOYAGE_API_KEY set: no vectors, no network", async () => {
        vi.stubEnv("NREKI_SEMANTIC", "");
        vi.stubEnv("VOYAGE_API_KEY", "pa-test");
        const mock = voyageMock();
        vi.stubGlobal("fetch", mock.fn);
        expect(resolveVoyageConfig()).toBeNull();

        const engine = await openEngine(makeProject());
        await engine.indexDirectory(engine.getProjectRoot());
        expect(await engine.syncSemanticIndex()).toBeNull();
        await engine.search(CONCEPT_QUERY, 5);
        expect(mock.fn).not.toHaveBeenCalled();
    });

    it("embeds each eligible chunk once, never sensitive files, and reuses stored vectors", async () => {
        optIn();
        const mock = voyageMock();
        vi.stubGlobal("fetch", mock.fn);
        const dir = makeProject();

        const engine = await openEngine(dir);
        await engine.indexDirectory(dir);
        const coverage = await engine.syncSemanticIndex();
        expect(coverage).not.toBeNull();
        expect(defined(coverage).embedded).toBe(defined(coverage).total);
        expect(defined(coverage).total).toBeGreaterThanOrEqual(2);

        const sent = mock.docTexts();
        expect(sent.length).toBe(defined(coverage).total);
        expect(sent.join("\n")).not.toContain("xyz-secret");
        expect(mock.calls.every(c => c.model === "voyage-code-4")).toBe(true);

        // Same process, nothing changed → no calls.
        await engine.syncSemanticIndex();
        expect(mock.docTexts().length).toBe(sent.length);

        // Restart on the same DB → vectors come from disk.
        engine.shutdown();
        const reopened = await openEngine(dir);
        await reopened.syncSemanticIndex();
        expect(mock.docTexts().length).toBe(sent.length);

        // One file changes → only its chunk is embedded again.
        const file = path.join(dir, "src/format/counts.ts");
        fs.writeFileSync(file, FILES["src/format/counts.ts"].replace("so far", "until now"));
        await reopened.indexFile(file);
        await reopened.syncSemanticIndex();
        const fresh = mock.docTexts().slice(sent.length);
        expect(fresh.length).toBeGreaterThan(0);
        expect(fresh.every(t => t.includes("counts.ts"))).toBe(true);
    });

    it("finds a chunk that shares no words with the query, which BM25 alone cannot", async () => {
        const dir = makeProject();

        vi.stubEnv("NREKI_SEMANTIC", "");
        const lexical = await openEngine(dir);
        await lexical.indexDirectory(dir);
        const bm25 = await lexical.search(CONCEPT_QUERY, 5);
        expect(bm25.some(r => r.path.endsWith("limits.ts"))).toBe(false);
        lexical.shutdown();

        optIn();
        vi.stubGlobal("fetch", voyageMock().fn);
        const semantic = await openEngine(dir);
        await semantic.syncSemanticIndex();
        const hits = await semantic.search(CONCEPT_QUERY, 5);
        expect(hits[0]?.path.endsWith("limits.ts")).toBe(true);
    });

    it("does not let weak BM25 Spanish-comment matches in the dense tail outrank the #1 semantic hit", async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-voyage-rrf-"));
        cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));

        fs.mkdirSync(path.join(dir, "src/utils"), { recursive: true });
        fs.writeFileSync(
            path.join(dir, "src/utils/suppression-guard.ts"),
            "// Blocks edits that add comments silencing compiler or linter checks.\n" +
            "export function findNewSuppressions(before: string, after: string): string[] {\n" +
            "    return after === before ? [] : ['blocked'];\n" +
            "}\n",
        );
        // 20 distractor files with Spanish comments sharing words with the Spanish query
        for (let i = 0; i < 20; i++) {
            fs.writeFileSync(
                path.join(dir, `src/orchestrator-${i}.ts`),
                `// Cuando el agente tiene errores del compilador antes de validar comentarios (${i})\n` +
                `export function runStep${i}(input: number): number {\n    return input + ${i};\n}\n`,
            );
        }

        optIn();
        vi.stubGlobal("fetch", vi.fn(async (_url: string, init: { body: string }) => {
            const body = voyageRequest(init);
            const vecFor = (text: string): number[] => {
                if (body.input_type === "query") return [1, 0, 0, 0];
                if (text.includes("suppression-guard.ts")) return [0.98, 0.20, 0, 0];
                // Distractors sit in the noisy dense tail (~0.30 cosine)
                return [0.30, 0.95, 0, 0];
            };
            return {
                ok: true,
                status: 200,
                headers: new Headers(),
                json: async () => ({ data: body.input.map((text, index) => ({ index, embedding: vecFor(text) })) }),
            };
        }));

        const engine = await openEngine(dir);
        await engine.indexDirectory(dir);
        await engine.syncSemanticIndex();

        const hits = await engine.search(
            "Impide que el agente silencie errores del compilador añadiendo comentarios especiales",
            4,
        );
        expect(hits.some(h => h.path.endsWith("suppression-guard.ts"))).toBe(true);
        expect(hits[0]?.path.endsWith("suppression-guard.ts")).toBe(true);
        // And the strongest lexical hit still retains a top-4 slot when dense hits are disjoint
        expect(hits.some(h => h.path.includes("orchestrator-"))).toBe(true);
    });

    it("stops on an invalid key without retrying, and search still answers from BM25", async () => {
        optIn();
        const mock = voyageMock(401);
        vi.stubGlobal("fetch", mock.fn);
        const engine = await openEngine(makeProject());
        await engine.indexDirectory(engine.getProjectRoot());
        const coverage = await engine.syncSemanticIndex();
        expect(coverage?.embedded).toBe(0);
        expect(mock.calls.filter(c => c.input_type === "document").length).toBe(1);
        const res = await engine.search("formatTokenCount tokens", 5);
        expect(res[0]?.path.endsWith("counts.ts")).toBe(true);
    });

    it("applies a scope before dense top-k even when the query vector is cached", async () => {
        const dir = makeProject();
        const db = new NrekiDB(path.join(dir, "scoped.db"), dir);
        await db.initialize();
        cleanups.push(() => db.close());
        for (const file of ["src/guard/limits.ts", "src/format/counts.ts"]) {
            db.insertChunk(path.join(dir, file), "fn", FILES[file], "function", 1, 4, 0, 10, path.basename(file));
        }
        vi.stubGlobal("fetch", voyageMock().fn);
        const index = new VectorIndex(db, { apiKey: "k", model: "voyage-code-4" }, dir);
        await index.sync();
        const guard = db.chunkScope(f => f.endsWith("limits.ts"));
        const format = db.chunkScope(f => f.endsWith("counts.ts"));
        const best = await index.searchQuery(CONCEPT_QUERY, 1);
        expect(best).toHaveLength(1);
        expect(guard(defined(best)[0].id)).toBe(true);
        const diagnostic = { fromCache: false };
        const scoped = await index.searchQuery(CONCEPT_QUERY, 1, diagnostic, format);
        expect(diagnostic.fromCache).toBe(true);
        expect(scoped).toHaveLength(1);
        expect(format(defined(scoped)[0].id)).toBe(true);
        expect(await index.searchQuery(CONCEPT_QUERY, 1, diagnostic, () => false)).toEqual([]);
    });

    it("retries a 429 and then stores the vectors", async () => {
        const dir = makeProject();
        const db = new NrekiDB(path.join(dir, "direct.db"), dir);
        await db.initialize();
        cleanups.push(() => db.close());
        db.insertChunk(path.join(dir, "src/guard/limits.ts"), "fn", FILES["src/guard/limits.ts"], "function", 1, 4, 0, 10, "ensureContained");

        let first = true;
        vi.stubGlobal("fetch", vi.fn(async (_u: string, init: { body: string }) => {
            if (first) {
                first = false;
                return { ok: false, status: 429, headers: new Headers(), json: async () => ({}) };
            }
            const body = voyageRequest(init);
            return { ok: true, status: 200, headers: new Headers(), json: async () => ({ data: body.input.map((t, index) => ({ index, embedding: conceptVector(t) })) }) };
        }));
        const index = new VectorIndex(db, { apiKey: "k", model: "voyage-code-4" }, dir, { retryBaseMs: 1 });
        await index.sync();
        expect(index.coverage()).toEqual({ embedded: 1, total: 1 });
        expect(index.inspect().lastIndexFailure).toBeUndefined();

        db.insertChunk(path.join(dir, "large.ts"), "fn", FILES["src/guard/limits.ts"], "function", 1, 4, 0, 10, "large");
        const limited = new VectorIndex(db, { apiKey: "k", model: "voyage-code-4" }, dir, { env: { NREKI_VOYAGE_MAX_TOKENS: "1" } });
        await limited.sync();
        expect(limited.inspect()).toMatchObject({ lastIndexFailure: "embedding token budget exceeded", pendingChunks: 1 });
    });

    it("adapts to an account limited to 3 RPM / 10K TPM: smaller batches, paced, everything embedded", async () => {
        const dir = makeProject();
        const db = new NrekiDB(path.join(dir, "limited.db"), dir);
        await db.initialize();
        cleanups.push(() => db.close());
        // 40 chunks of ~1,700 chars (~490 tokens each, ~19.5K in all): one default
        // batch (≤ 64 texts, ≤ 60K tokens) is twice the per-minute token limit.
        for (let i = 0; i < 40; i++) {
            const body = `export function helper${i}(x: number): number {\n` + `    x = x + ${i}; // padding line for size\n`.repeat(45) + "    return x;\n}\n";
            db.insertChunk(path.join(dir, `src/h${i}.ts`), "fn", body, "function", 1, 48, 0, body.length, `helper${i}`);
        }

        // A Voyage that enforces what its 429 says, per 40 ms "minute".
        const WINDOW = 40;
        const detail = "You have not yet added your payment method in the billing page and will have reduced rate limits of 3 RPM and 10K TPM.";
        const accepted: number[] = [];
        let recent: Array<{ at: number; tokens: number }> = [];
        vi.stubGlobal("fetch", vi.fn(async (_u: string, init: { body: string }) => {
            const body = voyageRequest(init);
            const tokens = Math.ceil(body.input.reduce((n, t) => n + t.length, 0) / 3.5);
            const now = Date.now();
            recent = recent.filter(r => now - r.at < WINDOW);
            const used = recent.reduce((n, r) => n + r.tokens, 0);
            if (recent.length >= 3 || used + tokens > 10_000) {
                recent.push({ at: now, tokens: 0 });
                return { ok: false, status: 429, headers: new Headers(), text: async () => JSON.stringify({ detail }), json: async () => ({ detail }) };
            }
            recent.push({ at: now, tokens });
            accepted.push(tokens);
            return { ok: true, status: 200, headers: new Headers(), json: async () => ({ data: body.input.map((t, index) => ({ index, embedding: conceptVector(t) })) }) };
        }));

        const index = new VectorIndex(db, { apiKey: "k", model: "voyage-code-4" }, dir, { retryBaseMs: 1, rateWindowMs: WINDOW });
        await index.sync();
        expect(index.coverage()).toEqual({ embedded: 40, total: 40 });
        expect(Math.max(...accepted)).toBeLessThanOrEqual(8_000); // 80 % of the stated TPM
    });
});

describe("parseRateLimits", () => {
    it("reads the limits Voyage states for an account without a payment method", async () => {
        const { parseRateLimits } = await import("../src/search/voyage.js");
        expect(parseRateLimits("reduced rate limits of 3 RPM and 10K TPM. To unlock")).toEqual({ rpm: 3, tpm: 10_000 });
        expect(parseRateLimits("limits of 2000 RPM and 3M TPM")).toEqual({ rpm: 2000, tpm: 3_000_000 });
        expect(parseRateLimits("rate limited")).toBeNull();
    });
});
