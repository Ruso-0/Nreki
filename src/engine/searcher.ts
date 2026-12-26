/**
 * searcher.ts - T-RAG (Topology-Aware RAG) search pipeline for NREKI (v8.5+).
 *
 * Read side: BM25, optionally fused with the whole-repository Voyage dense
 * index (BYOK, opt-in; search/vector-index.ts), then calibrated Tectonic
 * Relevance Scoring with per-file diversity.
 * Extracted from engine.ts to enforce Single Responsibility.
 */

import path from "path";
import type { NrekiDB, HybridSearchResult } from "../database.js";
import type { DependencyGraph } from "../repo-map.js";
import type { SearchProvenance, SearchResult } from "../engine-types.js";
import type { DenseHit, VectorIndex } from "../search/vector-index.js";
import { voyageLogOnce } from "../search/voyage.js";
import { expandSpanishContextQuery } from "../utils/spanish-query.js";

export { resolveVoyageConfig, type VoyageConfig } from "../search/voyage.js";
import { auxiliaryStage, DEPENDENCY_GRAPH, VOYAGE_RECALL, VOYAGE_RERANK } from "../utils/navigation-timing.js";

export interface SearchOptions {
    phrase?: string;
    rerank?: boolean;
    unrerankedReason?: string;
    acceptsPath?: (file: string) => boolean;
}

export function formatSearchProvenance(p?: SearchProvenance | null): string {
    if (!p || p.mode === "bm25") return "[BM25 only]";
    if (p.mode === "dense+rerank") {
        const low = p.lowConfidence ? " [no clear match]" : "";
        return `[dense: ${p.model ?? "voyage"} + ${p.rerankModel ?? "rerank"}]${low}`;
    }
    if (p.mode === "dense") {
        const reason = p.rerankFailure
            ? ` [rerank fallback: ${p.rerankFailure}]`
            : p.unrerankedReason
                ? ` [unreranked: ${p.unrerankedReason}]`
                : "";
        const low = p.lowConfidence ? " [no clear match]" : "";
        return `[dense: ${p.model ?? "voyage"}]${reason}${low}`;
    }
    const rerank = p.rerankModel ? ` [rerank: ${p.rerankModel}]`
        : p.rerankFailure ? ` [rerank fallback: ${p.rerankFailure}]` : "";
    return `[BM25 fallback: ${p.fallbackReason ?? "dense unavailable"}]${rerank}${p.lowConfidence ? " [no clear match]" : ""}`;
}

/**
 * Reciprocal-rank-fusion parameters.
 * With RRF_K=60 over 40 candidates, #40 in BM25 + #40 in Dense (2/100 = 0.0200)
 * always beat #1 in Dense alone (1/61 = 0.0164), so files matching a single
 * comment word hijacked cross-lingual/semantic top hits. RRF_K=20 with
 * DENSE_WEIGHT=1.08 prunes weak dense tail noise while still allowing a weak
 * dense vote to corroborate a leading lexical hit whose full compound symbol
 * name matches the query (`matchingSymbolIds`).
 */
const RRF_K = 20;
const DENSE_WEIGHT = 1.08;
const DENSE_CORE_RANKS = 10;
const DENSE_TAIL_COSINE_RATIO = 0.88;
const MIN_DENSE_COSINE = 0.20;
/**
 * Rerank relevance below which a hit counts as "no clear match". Provisional:
 * tuned on mocked scores, not yet calibrated against real Voyage queries. The
 * combined multi-issue rerank (engine.rerankCandidates, context) uses it too.
 */
export const MIN_RERANK_RELEVANCE = 0.16;

export class SearchEngine {
    private lastProvenance: SearchProvenance | undefined;
    private readonly provenanceByResult = new WeakMap<SearchResult[], SearchProvenance>();
    private denseQueries = 0;
    private rerankedQueries = 0;
    private fallbackQueries = 0;

    constructor(
        private db: NrekiDB,
        private getGraphFn: () => Promise<DependencyGraph>,
        private getProjectRootFn: () => string,
        private initCore: () => Promise<void>,
        private getVectors: () => VectorIndex | null = () => null,
        /** Rows of paths the index could not read are never ranked or returned. */
        private isUnreadable: (file: string) => boolean = () => false,
    ) {}

    getLastProvenance(results?: SearchResult[]): SearchProvenance | undefined {
        return results ? this.provenanceByResult.get(results) : this.lastProvenance;
    }

    recordExternalRerank(provenance: SearchProvenance, succeeded: boolean): void {
        if (succeeded) this.rerankedQueries++;
        this.lastProvenance = provenance;
    }

    getTelemetry(): {
        denseQueries: number;
        rerankedQueries: number;
        fallbackQueries: number;
        lastQuery?: SearchProvenance;
    } {
        return {
            denseQueries: this.denseQueries,
            rerankedQueries: this.rerankedQueries,
            fallbackQueries: this.fallbackQueries,
            ...(this.lastProvenance ? { lastQuery: this.lastProvenance } : {}),
        };
    }

    async search(
        query: string,
        limit: number = 10,
        options?: SearchOptions,
    ): Promise<SearchResult[]> {
        // 1. Fetch deep pool (5x limit, min 40) to overcome Semantic Dilution
        const fetchLimit = Math.max(limit * 5, 40);
        await this.initCore();
        const vectors = this.getVectors();
        // Expand Spanish hints on the lexical BM25 side (even without Voyage) so
        // English source files compete fairly with Spanish queries/comments.
        const lexicalQuery = expandSpanishContextQuery(query);
        const accepts = options?.acceptsPath ? this.db.chunkScope(options.acceptsPath) : undefined;
        const visible = (row: { path: string }) =>
            !this.isUnreadable(row.path) && (!options?.acceptsPath || options.acceptsPath(row.path));
        let rawResults = this.db.searchKeywordOnly(lexicalQuery, fetchLimit, options?.phrase ?? query, accepts)
            .filter(visible);

        // Opt-in dense recall (NREKI_SEMANTIC=voyage): finds chunks that share no
        // words with the query. Any failure (no vectors yet, offline) keeps BM25.
        let provenance: SearchProvenance;
        if (vectors) {
            const diag: { fromCache: boolean; reason?: string } = { fromCache: false };
            const dense = await auxiliaryStage(VOYAGE_RECALL, () => vectors.searchQuery(query, fetchLimit, diag, accepts), null);
            // searchQuery always gives the reason of a null; none means the stage ran out of time.
            if (!dense) diag.reason ??= "no answer in time";
            if (dense?.length) {
                const lexicalHead = rawResults[0];
                const consensus = lexicalHead && lexicalHead.id === dense[0].id;
                const reranker = options?.rerank === false ? undefined : vectors.reranker;
                // Even matching symbol names can have two equally plausible definitions.
                const clearSymbol = reranker && consensus && lexicalHead.rrf_score > 1.1 * (rawResults[1]?.rrf_score ?? 0) &&
                    this.db.matchingSymbolIds(query, [lexicalHead]).has(lexicalHead.id);
                rawResults = this.fuseDense(rawResults, dense, lexicalQuery, fetchLimit).filter(visible);
                let didRerank = false;
                let lowConfidence = false;
                let bestRerankScore: number | undefined;
                const rerankDiag: { reason?: string } = {};
                if (reranker && !clearSymbol && rawResults.length > 2) {
                    const ranked = await auxiliaryStage(VOYAGE_RERANK, async () => typeof reranker.rankScored === "function"
                        ? reranker.rankScored(query, rawResults, this.db.chunkGeneration, rerankDiag)
                        : (await reranker.rank(query, rawResults, this.db.chunkGeneration, rerankDiag))
                            ?.map((id, i, arr) => ({ id, score: 1 - i / Math.max(1, arr.length) })) ?? null, null, "rerankMs");
                    // A rerank's null always comes with its reason; none means it ran out of time.
                    if (!ranked) rerankDiag.reason ??= "no answer in time";
                    if (ranked) {
                        didRerank = true;
                        bestRerankScore = ranked.reduce((max, r) => (r.score > max ? r.score : max), 0);
                        const namedIds = this.db.matchingSymbolIds(lexicalQuery, rawResults);
                        if (bestRerankScore < MIN_RERANK_RELEVANCE && namedIds.size === 0) {
                            lowConfidence = true;
                            rawResults = [];
                        } else {
                            const votes = new Map(ranked.map((item, i) => [item.id, { rank: i, score: item.score }]));
                            for (const row of rawResults) {
                                const vote = votes.get(row.id);
                                if (!vote) continue;
                                if (bestRerankScore >= 0.28 && vote.score < MIN_RERANK_RELEVANCE && !namedIds.has(row.id)) {
                                    row.rrf_score *= 0.15;
                                } else {
                                    const bonus = (0.8 / (RRF_K + vote.rank + 1)) + 0.08 * Math.max(0, vote.score);
                                    row.rrf_score += bonus * this.db.pathBoost(row.path, row.node_type);
                                }
                            }
                            rawResults.sort((a, b) => b.rrf_score - a.rrf_score);
                            if (bestRerankScore >= 0.28) {
                                rawResults = rawResults.filter(r => {
                                    const vote = votes.get(r.id);
                                    return !vote || vote.score >= MIN_RERANK_RELEVANCE || namedIds.has(r.id);
                                });
                            }
                        }
                    }
                }
                if (!didRerank && rawResults.length === 0) {
                    lowConfidence = true;
                }
                this.denseQueries++;
                if (didRerank) {
                    this.rerankedQueries++;
                    provenance = {
                        mode: "dense+rerank",
                        model: vectors.model,
                        rerankModel: vectors.rerankModel ?? "rerank-3",
                        fromCache: diag.fromCache,
                        ...(lowConfidence ? { lowConfidence: true } : {}),
                        ...(bestRerankScore !== undefined ? { bestRerankScore } : {}),
                    };
                } else {
                    provenance = {
                        mode: "dense",
                        model: vectors.model,
                        fromCache: diag.fromCache,
                        ...(rerankDiag.reason ? { rerankFailure: rerankDiag.reason } : {}),
                        ...(options?.rerank === false && options.unrerankedReason && vectors.reranker
                            ? { unrerankedReason: options.unrerankedReason } : {}),
                        ...(lowConfidence ? { lowConfidence: true } : {}),
                    };
                }
            } else {
                this.fallbackQueries++;
                provenance = {
                    mode: "bm25-fallback",
                    model: vectors.model,
                    fallbackReason: diag.reason ?? "0 dense matches",
                };
            }
        } else if ((process.env.NREKI_SEMANTIC ?? "").trim().toLowerCase() === "voyage") {
            this.fallbackQueries++;
            provenance = { mode: "bm25-fallback", fallbackReason: "missing Voyage API key" };
        } else {
            provenance = { mode: "bm25" };
            if (process.env.VOYAGE_API_KEY && !process.env.NREKI_SEMANTIC) {
                voyageLogOnce("hint", "info",
                    "[NREKI] VOYAGE_API_KEY is set but the Voyage semantic index is OFF. Set NREKI_SEMANTIC=voyage to opt in.");
            }
        }

        const finish = (results: SearchResult[]): SearchResult[] => {
            this.provenanceByResult.set(results, provenance);
            this.lastProvenance = provenance;
            return results;
        };
        // An identifier alone can refer to a qualified definition or a persisted
        // alias that tokenization never retrieved. Keep prose on its usual path.
        const name = (options?.phrase ?? query).trim();
        const exact = /^[\p{ID_Start}_$][\p{ID_Continue}$]*(?:\.[\p{ID_Start}_$][\p{ID_Continue}$]*|\["(?:[^"\\]|\\.)*"\])*$/u.test(name)
            ? this.db.getChunksBySymbolExact(name).filter(visible) : [];
        const exactRows = new Set<HybridSearchResult>();
        if (exact.length) {
            const candidates = new Map(rawResults.map(row => [row.id, row]));
            for (const definition of exact) {
                let row = candidates.get(definition.id);
                if (!row) {
                    row = { ...definition, rrf_score: 0 };
                    rawResults.push(row);
                }
                exactRows.add(row);
            }
        }
        if (rawResults.length === 0) return finish([]);

        // 2. Load Topological Graph (cached after first call). A navigation answer that cannot
        //    wait for it ranks without the graph's boost and says so.
        const graphless: DependencyGraph = { importedBy: new Map(), inDegree: new Map(), tiers: new Map() };
        const graph = await auxiliaryStage(DEPENDENCY_GRAPH, () => this.getGraphFn(), graphless);
        const projectRoot = this.getProjectRootFn();

        // 3. Identify Epicenters (Top 3 pure semantic matches)
        const epicenters = new Set<string>();
        for (const r of rawResults.slice(0, 3)) {
            epicenters.add(path.relative(projectRoot, r.path).replace(/\\/g, "/"));
        }

        // 4. Apply Tectonic Relevance Scoring + per-file diversity
        const scoredResults = this.applyTectonicRelevanceScoring(rawResults, graph, epicenters, projectRoot);
        const exactResults = scoredResults.filter((_, i) => exactRows.has(rawResults[i]));
        scoredResults.sort((a, b) => b.score - a.score);

        // Per-file diminishing returns so a single large file with many methods
        // does not monopolize the top-K results. At 0.55/0.30 the function a question
        // describes often lost its place to weaker files: on 1,025 questions taken from doc
        // comments (5 projects), 0.7/0.5 puts it in the top 10 409 times instead of 360.
        // 0.8/0.6 reached 439, but asked with the messages of 337 real commits it left out a
        // changed file 11 times, against 4. Measured on BM25 alone: Voyage keeps its old factors.
        const [second, later] = provenance.mode.startsWith("bm25") ? [0.7, 0.5] : [0.55, 0.30];
        const fileCounts = new Map<string, number>();
        for (const item of scoredResults) {
            const count = fileCounts.get(item.path) || 0;
            fileCounts.set(item.path, count + 1);
            if (count === 1) item.score *= second;
            else if (count >= 2) item.score *= later;
        }
        scoredResults.sort((a, b) => b.score - a.score);

        if (exactResults.length) {
            const priority = scoredResults[0].score + 1;
            for (const definition of exactResults) definition.score += priority;
            scoredResults.sort((a, b) => b.score - a.score);
        }
        return finish(scoredResults.slice(0, limit));
    }

    /**
     * Reciprocal-rank fusion of the BM25 ranking and the dense ranking. The
     * dense ranking gets the same path prior BM25 already carries (src/ up,
     * tests/scripts down) before fusing.
     */
    private fuseDense(bm25: HybridSearchResult[], dense: DenseHit[], lexicalQuery: string, limit: number): HybridSearchResult[] {
        const denseRows = this.db.getChunksByIds(dense.map(d => d.id));
        const cosine = new Map(dense.map(d => [d.id, d.score]));
        const bestRawCosine = dense.reduce((max, d) => (d.score > max ? d.score : max), 0);
        const denseRanked = denseRows
            .map(c => {
                const rawCos = cosine.get(c.id) ?? 0;
                return { c, rawCos, s: rawCos * this.db.pathBoost(c.path, c.node_type) };
            })
            .sort((a, b) => b.s - a.s);

        const fused = new Map<number, number>();
        bm25.forEach((r, i) => fused.set(r.id, (fused.get(r.id) ?? 0) + 1 / (RRF_K + i + 1)));
        const byId = new Map<number, HybridSearchResult>(bm25.map(r => [r.id, r]));
        const namedLexicalHits = this.db.matchingSymbolIds(lexicalQuery, bm25.slice(0, DENSE_CORE_RANKS));
        let retainedCount = 0;
        const denseUsable = bestRawCosine >= MIN_DENSE_COSINE;
        denseRanked.forEach(({ c, rawCos }, i) => {
            // A weak tail hit can corroborate a leading lexical definition whose
            // whole compound name matches. Its vote keeps its original dense rank.
            const strongCosine = denseUsable && rawCos >= bestRawCosine * DENSE_TAIL_COSINE_RATIO;
            let rank: number;
            if (denseUsable && rawCos >= MIN_DENSE_COSINE && (i < DENSE_CORE_RANKS || strongCosine)) {
                rank = ++retainedCount; // keep the existing rank among retained dense hits
            } else if (rawCos > 0 && namedLexicalHits.has(c.id)) {
                rank = i + 1;
            } else {
                return;
            }
            fused.set(c.id, (fused.get(c.id) ?? 0) + DENSE_WEIGHT / (RRF_K + rank));
            if (!byId.has(c.id)) byId.set(c.id, { ...c, rrf_score: 0 });
        });
        return [...fused]
            .flatMap(([id, rrf_score]) => {
                const row = byId.get(id);
                return row ? [{ ...row, rrf_score }] : [];
            })
            .sort((a, b) => b.rrf_score - a.rrf_score)
            .slice(0, limit);
    }

    private applyTectonicRelevanceScoring(
        rawResults: HybridSearchResult[],
        graph: DependencyGraph,
        epicenters: Set<string>,
        projectRoot: string,
    ): SearchResult[] {
        return rawResults.map(r => {
            const relPath = path.relative(projectRoot, r.path).replace(/\\/g, "/");

            const isTracked = graph.inDegree.has(relPath);
            const tier = graph.tiers.get(relPath);
            const inDegree = graph.inDegree.get(relPath) || 0;

            let isBlastRadius = false;
            for (const epi of epicenters) {
                if (epi !== relPath && graph.importedBy.get(epi)?.has(relPath)) {
                    isBlastRadius = true;
                    break;
                }
            }

            // Calibrated topological tie-breaker: rewards architectural hubs slightly
            // without letting god-object orchestrators override strong lexical matches
            // in focused leaf/utility modules.
            let gravity = 1.0;
            if (isTracked && tier) {
                const wTier = tier === "core" ? 0.12 : (tier === "logic" ? 0.06 : 0.0);
                gravity = 1.0 + wTier + (0.04 * Math.log2(1 + inDegree));
            }

            const blastBoost = isBlastRadius ? 1.03 : 1.0;
            const trs = r.rrf_score * gravity * blastBoost;

            let topDependents: string[] = [];
            if (epicenters.has(relPath) && inDegree > 0) {
                const deps = graph.importedBy.get(relPath);
                if (deps) {
                    topDependents = Array.from(deps)
                        .sort((a, b) => (graph.inDegree.get(b) || 0) - (graph.inDegree.get(a) || 0))
                        .slice(0, 3)
                        .map(d => path.basename(d));
                }
            }

            return {
                path: r.path,
                shorthand: r.shorthand,
                chunkId: r.id,
                rawCode: r.raw_code,
                nodeType: r.node_type,
                startLine: r.start_line,
                endLine: r.end_line,
                score: trs,
                symbolName: r.symbol_name,
                qualifiedName: r.qualified_name,
                topology: {
                    tier: tier ?? "orphan",
                    inDegree,
                    isEpicenter: epicenters.has(relPath),
                    isBlastRadius,
                    dependents: topDependents,
                },
            };
        });
    }
}
