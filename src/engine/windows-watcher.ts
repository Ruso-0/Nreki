import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { setImmediate as yieldToIO, setTimeout as delay } from "node:timers/promises";
import type { FSWatcherEventMap } from "chokidar";
import { onDiskCase } from "../utils/path-case.js";

type FileStamp = { ino: number; size: number; mtime: number; ctime: number; atime: number; seenThrough: number };
type Folder = {
    handle: fs.FSWatcher;
    entries: Map<string, FileStamp | "dir">;
    overflow?: { first: number; last: number };
};
type Event = "add" | "change" | "unlink" | "addDir" | "unlinkDir";
type ConfirmContent = (file: string, stat: fs.Stats) => boolean;

/**
 * ReadDirectoryChangesW supplies the affected child. Watching every file as
 * well as its parent fans each access notification out to all sibling handles.
 * Keep one non-recursive handle per admitted directory. Never follow a link.
 */
export class WindowsWatcher extends EventEmitter<FSWatcherEventMap> {
    private readonly folders = new Map<string, Folder>();
    // Order by delivery, not wall-clock time. Two callbacks and an lstat can
    // all fall in one clock tick. A later callback supersedes an earlier one.
    private sequence = 0;
    private readonly pending = new Map<string, Map<string, number>>();
    private readonly policies = new Map<string, Buffer>();
    private closed = false;
    private running = true;

    constructor(
        private readonly roots: string[],
        private readonly ignored: (file: string, stat?: fs.Stats) => boolean,
        private readonly differsFromIndex?: (file: string, stat?: fs.Stats) => boolean,
        private readonly confirmIn?: (dir: string) => ConfirmContent,
    ) {
        super();
        void this.reportFailure(this.initialize());
    }

    private async initialize(): Promise<void> {
        await yieldToIO();
        for (const root of this.roots) {
            const dir = onDiskCase(root);
            if (fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) await this.attach(dir, true);
        }
        if (!this.closed) this.emit("ready");
        this.running = false;
        this.schedule();
    }

    private async reportFailure(work: Promise<void>): Promise<void> {
        try {
            await work;
        } catch (error) {
            if (!this.closed && this.listenerCount("error")) this.emit("error", error instanceof Error ? error : new Error(String(error)));
        }
    }

    private notify(event: Event, file: string): void {
        if (this.closed) return;
        this.emit("all", event, file);
        if (!this.closed) this.emit(event, file);
    }

    private async attach(dir: string, initial: boolean): Promise<void> {
        if (this.closed || this.folders.has(dir)) return;
        let handle: fs.FSWatcher;
        try {
            handle = fs.watch(dir, { recursive: false }, (event, name) => {
                if (this.closed || this.folders.get(dir)?.handle !== handle) return;
                this.emit("raw", event, name ?? "", { watchedPath: dir });
                let batch = this.pending.get(dir);
                if (!batch) this.pending.set(dir, batch = new Map());
                // A missing filename (including buffer overflow) requires reconciliation.
                if (name && name !== "." && name !== ".." && path.basename(name) === name) {
                    batch.set(name, ++this.sequence);
                } else {
                    const now = performance.now();
                    folder.overflow ??= { first: now, last: now };
                    folder.overflow.last = now;
                }
                this.schedule();
            });
        } catch (error) {
            if (initial && this.roots.some(root => path.relative(root, dir) === "")) throw error;
            return;
        }
        handle.on("error", () => {
            if (this.folders.get(dir)?.handle !== handle) return;
            this.detach(dir);
            if (!this.closed) this.notify("unlinkDir", dir);
        });
        const folder: Folder = { handle, entries: new Map() };
        this.folders.set(dir, folder);
        if (!initial) this.notify("addDir", dir);
        await this.scan(dir, folder, initial);
    }

    private async scan(dir: string, folder: Folder, initial: boolean): Promise<void> {
        let names: string[];
        try { names = await fs.promises.readdir(dir); }
        catch { return; }
        const removed = new Set(folder.entries.keys());
        for (const [i, name] of names.entries()) {
            if (i % 128 === 0) await yieldToIO();
            if (this.folders.get(dir) !== folder) return;
            removed.delete(name);
            await this.check(dir, folder, name, initial, true);
        }
        for (const name of removed) this.remove(dir, folder, name);
    }

    private async check(dir: string, folder: Folder, name: string, initial: boolean, scan = false,
        confirmed?: ConfirmContent): Promise<void> {
        const file = path.join(dir, name);
        const before = folder.entries.get(name);
        let stat: fs.Stats | undefined;
        try { stat = fs.lstatSync(file, { throwIfNoEntry: false }); }
        catch { stat = undefined; }
        if (!stat || stat.isSymbolicLink() || (!stat.isFile() && !stat.isDirectory())) {
            // A file can disappear after indexing but before the first readdir.
            if (!before && !scan && !stat && this.differsFromIndex?.(file)) this.notify("unlink", file);
            this.remove(dir, folder, name);
            return;
        }
        if (stat.isDirectory()) {
            if (before === "dir" && this.folders.has(file)) return;
            if (this.ignored(file, stat)) return;
            this.remove(dir, folder, name);
            folder.entries.set(name, "dir");
            return this.attach(file, initial);
        }
        const next = { ino: stat.ino, size: stat.size, mtime: stat.mtimeMs, ctime: stat.ctimeMs,
            atime: stat.atimeMs, seenThrough: this.sequence };
        if (name !== ".gitignore" && before && before !== "dir" && before.ino === next.ino && before.size === next.size &&
            before.mtime === next.mtime && before.ctime === next.ctime) {
            if (before.atime !== next.atime) {
                folder.entries.set(name, next);
                return;
            }
            // Equal stamps can hide a same-tick edit. Check the actual content
            // before dropping a named notification, even during reconciliation.
            if (scan || confirmed?.(file, stat)) return;
        }
        if (this.ignored(file, stat)) {
            this.remove(dir, folder, name);
            return;
        }
        // Loading the rules during the initial walk can itself queue an
        // access notification. Do not restart reconciliation for unchanged
        // policy bytes, even if that event arrived before the first stat.
        if (name === ".gitignore" && stat.size <= 500_000) {
            const previous = this.policies.get(file);
            this.policies.delete(file);
            try {
                const policy = fs.readFileSync(file);
                this.policies.set(file, policy);
                if (previous?.equals(policy)) {
                    folder.entries.set(name, next);
                    return;
                }
            } catch { /* The engine must re-evaluate the policy on read failure. */ }
        }
        if (before === "dir") this.remove(dir, folder, name);
        folder.entries.set(name, next);
        if (!initial) this.notify(before && before !== "dir" ? "change" : "add", file);
        // The watcher and the index walk concurrently. The first stamp covers
        // an earlier notice only if the index hasn't already published older bytes.
        else if (this.pending.get(dir)?.has(name) && this.differsFromIndex?.(file, stat)) {
            this.notify("change", file);
        }
    }

    private remove(dir: string, folder: Folder, name: string): void {
        const before = folder.entries.get(name);
        if (!folder.entries.delete(name)) return;
        const file = path.join(dir, name);
        this.policies.delete(file);
        if (before === "dir") this.detach(file);
        this.notify(before === "dir" ? "unlinkDir" : "unlink", file);
    }

    private detach(dir: string): void {
        const folder = this.folders.get(dir);
        if (!folder) return;
        this.folders.delete(dir);
        this.pending.delete(dir);
        folder.handle.close();
        for (const name of folder.entries.keys()) this.remove(dir, folder, name);
    }

    private schedule(): void {
        if (this.running || this.closed || !this.pending.size) return;
        this.running = true;
        void this.reportFailure(this.drain()).finally(() => {
            this.running = false;
            this.schedule();
        });
    }

    private async drain(): Promise<void> {
        await yieldToIO();
        let wait = Infinity;
        for (const dir of [...this.pending.keys()]) {
            const names = this.pending.get(dir);
            const folder = this.folders.get(dir);
            if (!names || !folder) continue;
            // NTFS can report many overflows in one burst. Let the directory
            // settle, but put a bound on the wait even under sustained writes.
            if (folder.overflow) {
                const { first, last } = folder.overflow;
                const remaining = Math.min(last + 80, first + 400) - performance.now();
                if (remaining > 0) {
                    wait = Math.min(wait, remaining);
                    continue;
                }
            }
            const rescan = !!folder.overflow;
            folder.overflow = undefined;
            this.pending.delete(dir);
            let stat: fs.Stats | undefined;
            try { stat = fs.lstatSync(dir, { throwIfNoEntry: false }); }
            catch { continue; }
            if (!stat?.isDirectory() || this.ignored(dir, stat)) continue;
            let i = 0;
            let confirm: ConfirmContent | undefined;
            const confirmed: ConfirmContent = (file, stat) => {
                confirm ??= this.confirmIn?.(dir);
                return confirm?.(file, stat) ?? false;
            };
            for (const [name, queued] of names) {
                if (++i % 128 === 0) {
                    await yieldToIO();
                    confirm = undefined;
                }
                if (this.folders.get(dir) !== folder) break;
                // A scan already sampled this entry after the notification arrived.
                // A later named event still requires check(), even for equal stats.
                const stamp = folder.entries.get(name);
                if (stamp && stamp !== "dir" && stamp.seenThrough >= queued) continue;
                await this.check(dir, folder, name, false, false, confirmed);
            }
            // Check named events against the old stamps before a scan can
            // consume the atime change and make them look like same-tick edits.
            if (rescan && this.folders.get(dir) === folder) await this.scan(dir, folder, false);
        }
        if (Number.isFinite(wait) && !this.closed) await delay(wait);
    }

    async close(): Promise<void> {
        this.closed = true;
        this.pending.clear();
        this.policies.clear();
        for (const folder of this.folders.values()) folder.handle.close();
        this.folders.clear();
        this.removeAllListeners();
    }
}
