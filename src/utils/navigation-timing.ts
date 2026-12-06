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

interface NavigationScope {
    started: number;
    deadline: number;
    metrics: NavigationMetrics;
}

export const navigationScope = new AsyncLocalStorage<NavigationScope>();
export class NavigationTimeout extends Error {}

export function checkNavigationDeadline(): void {
    const scope = navigationScope.getStore();
    if (scope && performance.now() >= scope.deadline) throw new NavigationTimeout();
}

/** Also interrupts async stages of the rich response, so a late Voyage/graph reply
 * cannot restart rendering or record symbols the caller never saw. */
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

export async function navigationStage<T>(
    key: "symbolLookupMs" | "searchMs" | "rerankMs",
    work: () => Promise<T>,
): Promise<T> {
    const scope = navigationScope.getStore();
    if (!scope) return work();
    if (performance.now() >= scope.deadline) throw new NavigationTimeout();
    const start = performance.now();
    try {
        const result = await beforeDeadline(work(), scope.deadline);
        if (Array.isArray(result) && result.length) noteNavigationMatch();
        return result;
    } finally {
        scope.metrics[key] += performance.now() - start;
    }
}
