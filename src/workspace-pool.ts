/**
 * workspace-pool.ts — Workspaces kept warm after a switch (audit 2026-12-04 M5).
 *
 * Switching NREKI from project A to project B closed A: its index, its kernel
 * (TypeScript program, gopls/pyright), Chronos and the session's receipts.
 * Coming back to A rebuilt all of it. A switch now parks A, and the next switch
 * to A takes it back as it was. A parked workspace is warm, not live: its file
 * watcher keeps the index and the kernel current, but it has no session marker
 * and no native-edit endpoint. Only the current workspace has those, as before.
 *
 * At most `max` workspaces are open, the current one included: parking one more
 * closes the least recently used. One left parked for `idleMs` is closed too.
 */
import { sameDir } from "./project-root.js";

/** Open workspaces at most, the current one included, when NREKI_MAX_WORKSPACES is unset or invalid. */
export const MAX_WARM_WORKSPACES = 3;
/** A parked workspace unused this long is closed. */
export const IDLE_TTL_MS = 10 * 60_000;

/** NREKI_MAX_WORKSPACES: 1 (nothing stays warm, the old behavior) to 10. */
export function maxWorkspaces(env: NodeJS.ProcessEnv = process.env): number {
    const raw = env.NREKI_MAX_WORKSPACES?.trim();
    if (!raw || !/^\d+$/.test(raw)) return MAX_WARM_WORKSPACES;
    const n = Number(raw);
    return n >= 1 && n <= 10 ? n : MAX_WARM_WORKSPACES;
}

export interface WorkspacePoolOptions<R> {
    /** Open workspaces at most, the current one included (at least 1). */
    max: number;
    idleMs: number;
    /** A workspace stayed parked for idleMs: its owner removes and closes it, in its own queue. */
    onIdle: (runtime: R) => void;
}

interface Parked<R> {
    runtime: R;
    timer: NodeJS.Timeout;
}

export class WorkspacePool<R extends { readonly root: string }> {
    /** Least recently used first. */
    private parked: Parked<R>[] = [];

    constructor(private readonly options: WorkspacePoolOptions<R>) {}

    get size(): number {
        return this.parked.length;
    }

    /** The parked workspace for `dir`, taken out of the pool, or null. */
    take(dir: string): R | null {
        const entry = this.parked.find(p => sameDir(p.runtime.root, dir));
        if (!entry) return null;
        this.remove(entry.runtime);
        return entry.runtime;
    }

    /**
     * Park the workspace a switch left. Returns the workspaces this pushes out,
     * least recently used first: the caller closes them. With max 1 that is the
     * workspace itself, so nothing stays warm.
     */
    park(runtime: R): R[] {
        this.remove(runtime);
        const timer = setTimeout(() => this.options.onIdle(runtime), this.options.idleMs);
        timer.unref();
        this.parked.push({ runtime, timer });
        const evicted: R[] = [];
        while (this.parked.length > Math.max(0, this.options.max - 1)) {
            const oldest = this.parked.shift();
            if (!oldest) break;
            clearTimeout(oldest.timer);
            evicted.push(oldest.runtime);
        }
        return evicted;
    }

    /** Take `runtime` out of the pool. False when it is not parked (taken back, or closed already). */
    remove(runtime: R): boolean {
        const i = this.parked.findIndex(p => p.runtime === runtime);
        if (i < 0) return false;
        clearTimeout(this.parked[i].timer);
        this.parked.splice(i, 1);
        return true;
    }

    /** Take out every parked workspace `drop` selects, such as a folder the client stopped sharing. */
    removeWhere(drop: (runtime: R) => boolean): R[] {
        const out = this.parked.filter(p => drop(p.runtime)).map(p => p.runtime);
        for (const runtime of out) this.remove(runtime);
        return out;
    }

    /** Take out every parked workspace, for the process shutdown. */
    drain(): R[] {
        return this.removeWhere(() => true);
    }
}
