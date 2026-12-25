/**
 * Audit 2026-12-03, F9: a reconcile skipped reading a file whose size and mtime
 * matched the index row, so a same-length rewrite with its mtime set back (or one
 * inside a coarse clock tick) kept serving the old text.
 */
import { afterEach, describe, expect, it, vi, type MockInstance } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { NrekiEngine } from "../src/engine.js";

const ALPHA = 'export function word(): string { return "alpha"; }\n';
const OMEGA = 'export function word(): string { return "omega"; }\n';

const roots: string[] = [];
const engines: NrekiEngine[] = [];

afterEach(() => {
    vi.restoreAllMocks();
    for (const engine of engines.splice(0)) engine.shutdown();
    for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function project(): { root: string; file: string } {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-stat-"));
    roots.push(root);
    const file = path.join(root, "word.ts");
    fs.writeFileSync(file, ALPHA);
    return { root, file };
}

function open(root: string): NrekiEngine {
    const engine = new NrekiEngine({ dbPath: path.join(root, ".nreki.db"), watchPaths: [root] });
    engines.push(engine);
    return engine;
}

/** Runs `fn` with the clock a minute ahead, so files written by the test count as settled. */
async function later<T>(fn: () => Promise<T>): Promise<T> {
    const realNow = Date.now.bind(Date);
    const clock = vi.spyOn(Date, "now").mockImplementation(() => realNow() + 60_000);
    try { return await fn(); } finally { clock.mockRestore(); }
}

/** Same length, mtime set back: only the change time and the bytes differ. */
function rewriteKeepingMtime(file: string, text: string): void {
    const before = fs.statSync(file);
    fs.writeFileSync(file, text);
    expect(fs.statSync(file).size).toBe(before.size);
    fs.utimesSync(file, before.atimeMs / 1000, before.mtimeMs / 1000);
}

/** A file-system clock coarser than the write interval (1 s on ext3/HFS+, 2 s on FAT):
 *  every stat field of `file` stays what it was at `tick`. */
function freezeStat(file: string, tick: fs.Stats): void {
    const realStat = fs.statSync;
    vi.spyOn(fs, "statSync").mockImplementation((p, options) =>
        path.resolve(String(p)) === path.resolve(file) ? tick : realStat(p, options));
}

function readsOf(spy: MockInstance<typeof fs.readFileSync>, file: string): number {
    return spy.mock.calls.filter(([p]) => typeof p === "string" && path.resolve(p) === path.resolve(file)).length;
}

describe("F9: reconcile skips a file only when its change time and identity also match", () => {
    it("re-reads a file rewritten with the same size and mtime, live and after a restart", async () => {
        const { root, file } = project();
        const first = open(root);
        await later(() => first.indexDirectory(root));
        rewriteKeepingMtime(file, OMEGA);
        expect(await first.indexDirectory(root)).toEqual({ indexed: 1, skipped: 0, errors: 0 });
        expect(await first.fastGrep("omega", 10)).toHaveLength(1);
        expect(await first.fastGrep("alpha", 10)).toHaveLength(0);

        await later(() => first.indexDirectory(root));
        first.shutdown();
        rewriteKeepingMtime(file, ALPHA); // while no server runs
        const second = open(root);
        expect(await second.indexDirectory(root)).toEqual({ indexed: 1, skipped: 0, errors: 0 });
        expect(await second.fastGrep("alpha", 10)).toHaveLength(1);
        expect(await second.fastGrep("omega", 10)).toHaveLength(0);
    });

    it("re-reads a file indexed within seconds of its last change, whose next rewrite may leave every stat field equal", async () => {
        const { root, file } = project();
        const engine = open(root);
        await engine.indexDirectory(root); // real clock: the file changed just now
        const tick = fs.statSync(file);
        fs.writeFileSync(file, OMEGA);
        freezeStat(file, tick);
        expect(await engine.indexDirectory(root)).toEqual({ indexed: 1, skipped: 0, errors: 0 });
        expect(await engine.fastGrep("omega", 10)).toHaveLength(1);
        expect(await engine.fastGrep("alpha", 10)).toHaveLength(0);
    });

    it("a watcher event re-reads the file even when its stat still matches the index", async () => {
        const { root, file } = project();
        const engine = open(root);
        await later(() => engine.indexDirectory(root));
        const tick = fs.statSync(file);
        fs.writeFileSync(file, OMEGA);
        freezeStat(file, tick);
        // A reconcile that only sees stat cannot tell; the change event can.
        expect(await engine.indexDirectory(root)).toEqual({ indexed: 0, skipped: 1, errors: 0 });
        engine["indexingQueue"].add(file);
        await engine["processQueue"]();
        expect(await engine.fastGrep("omega", 10)).toHaveLength(1);
        expect(await engine.fastGrep("alpha", 10)).toHaveLength(0);
    });

    it("records the settled stat of a re-read unchanged file, so the next start skips reading it", async () => {
        const { root, file } = project();
        const first = open(root);
        await first.indexDirectory(root); // just written: no skip yet
        await later(() => first.indexDirectory(root)); // re-read, unchanged, now settled
        first.shutdown();
        const reads = vi.spyOn(fs, "readFileSync");
        const second = open(root);
        expect(await second.indexDirectory(root)).toEqual({ indexed: 0, skipped: 1, errors: 0 });
        expect(readsOf(reads, file)).toBe(0);
    });
});
