import type { NrekiEngine } from "../engine.js";
import type { PartialQuery } from "../engine/partial-navigation.js";
import { estimateTokens } from "../utils/token-estimator.js";
import type { McpToolResponse } from "../router.js";
import { beforeDeadline, NavigationTimeout, navigationScope, type NavigationMetrics } from "../utils/navigation-timing.js";
import { RegexExecutionTimeout, RegexMatchLimitExceeded } from "../utils/regex-worker.js";

/** The files a warming index has verified (a snapshot), out of all it walked. */
export interface WarmingCoverage { files: ReadonlySet<string>; total: number | null }

/**
 * A navigation answer within ~2.5 s. From a reconciled index it is `complete()`, whatever its
 * local stages take: only its auxiliary stages (dependency graph, Voyage) are bounded, and
 * the answer says what they left out. While the index warms it is `partial(coverage)` when the
 * caller has one (grouped counts over the verified files) and it found something; otherwise
 * lines found on disk.
 */
/** An engine that another program brings: it answers whole queries, and does not say how its index goes. */
export interface WholeAnswers { getIndexProgress?: undefined }

export async function boundedNavigation(
    engine: NrekiEngine | WholeAnswers, action: NavigationMetrics["action"], started: number,
    query: PartialQuery & { outputBudget?: number }, complete: () => Promise<McpToolResponse>,
    partial?: (coverage: WarmingCoverage) => Promise<McpToolResponse | null>,
): Promise<McpToolResponse> {
    if (!engine.getIndexProgress) return complete();
    const metrics: NavigationMetrics = {
        action, symbolLookupMs: 0, searchMs: 0, rerankMs: 0,
        timeToFirstMatchMs: null, responseMs: 0, partial: false,
    };
    const deadline = started + 2350;
    const richDeadline = deadline - 400; // reserve time for disk evidence, even on a slow graph or rerank
    const hits: string[] = [];
    let firstEvidence: number | null = null;
    let detail = "";
    let scanning: Promise<void> | undefined;
    let scanBudgeMs = 0;
    const runScan = (untilPerf: number) => {
        const from = performance.now();
        const remainingMs = Math.max(0, untilPerf - from);
        scanBudgeMs = Math.max(scanBudgeMs, remainingMs);
        return (async () => {
            try {
                await beforeDeadline(engine.scanPartialNavigation({
                    ...query,
                    onMatch: line => {
                        if (performance.now() >= untilPerf) return;
                        firstEvidence ??= Math.round(performance.now() - started);
                        hits.push(line);
                    },
                }, Date.now() + remainingMs), untilPerf);
            } catch (err) {
                if (err instanceof RegexExecutionTimeout || err instanceof RegexMatchLimitExceeded) detail = err.message;
                else if (!(err instanceof NavigationTimeout)) throw err;
            } finally { metrics.searchMs += performance.now() - from; }
        })();
    };
    const scan = () => {
        scanning ??= runScan(deadline);
        return scanning;
    };
    try {
        if (!engine.hasFreshIndex()) {
            engine.ensureIndexedBackground();
            try {
                await beforeDeadline(engine.initialize(), richDeadline);
                // A transient disk/reconciliation error still permits a bounded read of current source.
                const reconcile = engine.ensureIndexed().catch(() => undefined);
                // Give small repositories the full response first. On a large cold tree,
                // begin collecting evidence while the watcher and indexer are still walking.
                try { await beforeDeadline(reconcile, Math.min(richDeadline, started + 300)); }
                catch (err) { if (!(err instanceof NavigationTimeout)) throw err; }
                if (!engine.hasFreshIndex()) {
                    // A hit on a generic word can discard an almost ready ranked context.
                    // Wait within the existing cold-start limit when measured file progress supports it.
                    const coldWaitMs = 1650;
                    const progress = engine.getIndexProgress();
                    const elapsed = performance.now() - started;
                    const nearReady = action === "context" && progress.filesVerified > 0 && !!progress.totalFiles
                        && elapsed * progress.totalFiles / progress.filesVerified <= coldWaitMs;
                    const waitUntil = Math.min(richDeadline, started + (nearReady || !engine.hasIndexedFiles() ? coldWaitMs : 600));
                    const found = scan().then(() => hits.length && !nearReady ? undefined : reconcile);
                    await beforeDeadline(Promise.race([reconcile, found]), waitUntil);
                }
            } catch (err) {
                if (!(err instanceof NavigationTimeout) && !String(err).includes("Index reconciliation failed")) throw err;
            }
        }
        if (engine.hasFreshIndex()) {
            const skipped = new Set<string>();
            try {
                const answer = await navigationScope.run({ metrics, started, deadline: richDeadline, skipped }, complete);
                if (skipped.size === 0) return answer;
                const note = `[Left out to stay within the time budget: ${[...skipped].join("; ")}.]`;
                const [first, ...rest] = answer.content;
                return { ...answer, content: first ? [{ ...first, text: `${first.text}\n\n${note}` }, ...rest] : [{ type: "text", text: note }] };
            } catch (err) {
                // The index went stale during the answer and did not reconcile within the budget.
                if (!(err instanceof NavigationTimeout)) throw err;
            }
        }
        metrics.partial = true;
        if (partial && engine.verifiedFiles) {
            const coverage = { files: engine.verifiedFiles(), total: engine.getIndexProgress().totalFiles ?? null };
            try {
                const answer = await beforeDeadline(partial(coverage), deadline);
                if (answer) {
                    metrics.timeToFirstMatchMs = Math.round(performance.now() - started);
                    return answer;
                }
            } catch (err) {
                if (!(err instanceof NavigationTimeout)) throw err;
            }
        }
        // Discard any provisional hit from the abandoned rich answer. Only evidence
        // actually included in the partial response counts as its first match.
        await scan();
        if (hits.length === 0 && scanBudgeMs < 50) {
            await runScan(Math.max(deadline, performance.now() + 150));
        }
        metrics.timeToFirstMatchMs = firstEvidence;
        const progress = engine.getIndexProgress();
        const fresh = engine.hasFreshIndex();
        const label = fresh ? "Query budget reached" : "Index warming";
        const state = fresh ? "Partial local matches" : "Index pending";
        const lines = [
            `[${label}: ${progress.filesVerified}/${progress.totalFiles ?? "?"} files verified — partial coverage, absence not proven]`,
            `${state}. Voyage: ${engine.navigationVoyageState()}; results below use local source.`,
        ];
        const footer = detail ? [detail] : [];
        const budget = query.outputBudget;
        let text = [...lines, ...hits, ...footer].join("\n");
        if (budget !== undefined && estimateTokens(text) > budget) {
            // A warming index only supplies individual lines, without read receipts.
            // Keep complete matches and the coverage warning within the same budget.
            const note = "[More matches omitted to fit the token budget.]";
            for (const hit of hits) {
                if (estimateTokens([...lines, hit, note].join("\n")) <= budget) lines.push(hit);
            }
            if (lines.length === 2) metrics.timeToFirstMatchMs = null;
            text = [...lines, note].join("\n");
        }
        return { content: [{ type: "text", text }] };
    } finally {
        metrics.responseMs = Math.round(performance.now() - started);
        engine.recordNavigationMetrics(metrics);
    }
}
