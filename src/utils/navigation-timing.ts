import { AsyncLocalStorage } from "node:async_hooks";

export interface NavigationMetrics {
    action: "context" | "search" | "fast_grep";
    symbolLookupMs: number;
    searchMs: number;
    rerankMs: number;
    timeToFirstMatchMs: number | null;
    responseMs: number;
    partial: boolean;
}

/**
 * A navigation answer from a reconciled index. Its local stages (symbols, BM25, grep over the
 * index) always finish; only auxiliary stages give up at `deadline`, and the answer goes on
 * without them.
 */
interface NavigationScope {
    started: number;
    deadline: number;
    metrics: NavigationMetrics;
    /** What auxiliary stages left out of this answer to stay within the budget. */
    skipped: Set<string>;
}

export const navigationScope = new AsyncLocalStorage<NavigationScope>();
export class NavigationTimeout extends Error {}

/** Rejects with NavigationTimeout at `deadline`; `work` itself is not cancelled. */
export async function beforeDeadline<T>(work: Promise<T>, deadline: number): Promise<T> {
    const remaining = deadline - performance.now();
    if (remaining <= 0) {
        void work.catch(() => {});
        throw new NavigationTimeout();
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        return await Promise.race([
            work,
            new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new NavigationTimeout()), remaining); }),
        ]);
    } finally {
        clearTimeout(timer);
    }
}

export function noteNavigationMatch(): void {
    const scope = navigationScope.getStore();
    if (scope && !scope.metrics.partial && scope.metrics.timeToFirstMatchMs === null) {
        scope.metrics.timeToFirstMatchMs = Math.round(performance.now() - scope.started);
    }
}

type StageKey = "symbolLookupMs" | "searchMs" | "rerankMs";

/** Auxiliary stages, as a navigation answer names what they left out. */
export const DEPENDENCY_GRAPH = "dependency graph (still building)";
export const VOYAGE_RECALL = "Voyage semantic recall";
export const VOYAGE_RERANK = "Voyage rerank";
export const TEXT_FILES = "text files that are not code (still being read)";

/** Times a local stage of a navigation answer. It is never cut short: the index's own answer
 *  is what the caller asked for. */
export async function navigationStage<T>(key: StageKey, work: () => Promise<T>): Promise<T> {
    const scope = navigationScope.getStore();
    if (!scope) return work();
    const start = performance.now();
    try {
        const result = await work();
        if (Array.isArray(result) && result.length) noteNavigationMatch();
        return result;
    } finally {
        scope.metrics[key] += performance.now() - start;
    }
}

/**
 * Runs an auxiliary stage of a navigation answer (the dependency graph, a Voyage embedding or
 * rerank) within the answer's budget. Past it, the answer goes on with `fallback` and notes
 * `what` it left out; the work keeps going for later answers, unless it stops once `late()`.
 * Once the budget is spent, work already done (a built graph, a cached result) still counts.
 * `limitMs` is the part of the budget a stage gets. Outside a navigation answer it just runs.
 */
export async function auxiliaryStage<T, F>(
    what: string, work: (late: () => boolean) => Promise<T>, fallback: F, key?: StageKey, limitMs = Infinity,
): Promise<T | F> {
    const scope = navigationScope.getStore();
    let late = false;
    if (!scope) return work(() => late);
    const start = performance.now();
    try {
        const pending = work(() => late);
        // A finished promise settles before a 1 ms timer: only pending work is left out.
        return await beforeDeadline(pending, Math.max(Math.min(scope.deadline, start + limitMs), performance.now() + 1));
    } catch (err) {
        if (!(err instanceof NavigationTimeout)) throw err;
        late = true;
        scope.skipped.add(what);
        return fallback;
    } finally {
        if (key) scope.metrics[key] += performance.now() - start;
    }
}
