import type { NrekiEngine } from "../engine.js";
import type { PartialQuery } from "../engine/partial-navigation.js";
import type { McpToolResponse } from "../router.js";
import { beforeDeadline, NavigationTimeout, navigationScope, type NavigationMetrics } from "../utils/navigation-timing.js";
import { RegexExecutionTimeout, RegexMatchLimitExceeded } from "../utils/regex-worker.js";

export async function boundedNavigation(
    engine: NrekiEngine, action: NavigationMetrics["action"], started: number,
    query: PartialQuery, complete: () => Promise<McpToolResponse>,
): Promise<McpToolResponse> {
    // Older engine adapters implement only the complete query operations.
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
                    const waitUntil = Math.min(richDeadline, started + (engine.hasIndexedFiles() ? 600 : 1650));
                    const found = scan().then(() => hits.length ? undefined : reconcile);
                    await beforeDeadline(Promise.race([reconcile, found]), waitUntil);
                }
            } catch (err) {
                if (!(err instanceof NavigationTimeout) && !String(err).includes("Index reconciliation failed")) throw err;
            }
        }
        if (engine.hasFreshIndex() && performance.now() < richDeadline) {
            try {
                return await navigationScope.run({ metrics, started, deadline: richDeadline },
                    () => beforeDeadline(complete(), richDeadline));
            } catch (err) {
                if (!(err instanceof NavigationTimeout)) throw err;
            }
        }
        metrics.partial = true;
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
        const text = [
            `[${label}: ${progress.filesVerified}/${progress.totalFiles ?? "?"} files verified — partial coverage, absence not proven]`,
            `${state}. Voyage: ${engine.navigationVoyageState()}; results below use local source.`,
            ...hits,
            ...(detail ? [detail] : []),
        ].join("\n");
        return { content: [{ type: "text", text }] };
    } finally {
        metrics.responseMs = Math.round(performance.now() - started);
        engine.recordNavigationMetrics(metrics);
    }
}
