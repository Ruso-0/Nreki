import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { it, expect, vi } from "vitest";
import { ProjectFilter } from "../src/utils/project-filter.js";
import { NrekiEngine } from "../src/engine.js";
import { WindowsWatcher } from "../src/engine/windows-watcher.js";
import { asError } from "../src/utils/errors.js";
import { setImmediate as yieldToIO } from "node:timers/promises";
import chokidar from "chokidar";
import { defined } from "./defined.js";

/** It rejects when the watcher fails before that. */
const whenReady = (watcher: WindowsWatcher) => new Promise<void>((resolve, reject) => {
    watcher.once("error", err => reject(asError(err)));
    watcher.once("ready", () => { watcher.removeAllListeners("error"); resolve(); });
});

it.skipIf(process.platform !== "win32")("only suppresses notifications covered by the initial file stamp", async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "watch-order-")));
    const names = Array.from({ length: 384 }, (_, i) => i + ".ts");
    for (const name of names) fs.writeFileSync(path.join(root, name), "export const a = 1;");
    const engine = new NrekiEngine({ watchPaths: [root], dbPath: ":memory:" });
    try {
        await engine.ensureIndexed();
        const index = vi.spyOn(engine, "indexFile");
        const ready = engine.startWatcher();
        // attach() has subscribed but scan() has not yet received the directory listing.
        await yieldToIO();
        const watcher = engine["watcher"];
        if (!(watcher instanceof WindowsWatcher)) throw Error("Expected Windows directory watcher");
        const folder = defined(watcher["folders"].get(root));
        expect(folder.entries.size).toBe(0);
        folder.handle.close();
        for (const name of names) folder.handle.emit("change", "change", name);
        await ready;
        await vi.waitFor(() => expect(watcher["running"]).toBe(false));
        expect(index).not.toHaveBeenCalled();

        // Model a real same-tick edit: the sampled stat looks exactly like the new
        // stat. A later event must still cause a content check, even in one tick.
        const file = path.join(root, names[0]);
        fs.writeFileSync(file, "export const b = 2;");
        const stat = fs.lstatSync(file);
        const stamp = folder.entries.get(names[0]);
        if (!stamp || stamp === "dir") throw Error("Missing file stamp");
        Object.assign(stamp, { atime: stat.atimeMs, mtime: stat.mtimeMs, ctime: stat.ctimeMs });
        folder.handle.emit("change", "change", names[0]);
        await vi.waitFor(() => expect(index).toHaveBeenCalledWith(file, { verifyContent: true }));
        await vi.waitFor(() => expect(engine.fgCache.rawCodes.some(s => s.includes("const b = 2"))).toBe(true));
    } finally {
        vi.restoreAllMocks();
        engine.shutdown();
        fs.rmSync(root, { recursive: true, force: true, maxRetries: 10 });
    }
});

it.skipIf(process.platform !== "win32")("keeps edits, additions and deletions between publication and the first watcher stamp", async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "watch-early-")));
    const edited = path.join(root, "edited.ts");
    const removed = path.join(root, "removed.ts");
    fs.writeFileSync(edited, "export const oldName = 1;");
    fs.writeFileSync(removed, "export const deleted = 1;");
    const engine = new NrekiEngine({ watchPaths: [root], dbPath: ":memory:" });
    try {
        await engine.ensureIndexed();
        const ready = engine.startWatcher();
        await yieldToIO();
        const watcher = engine["watcher"];
        if (!(watcher instanceof WindowsWatcher)) throw Error("Expected Windows directory watcher");
        const folder = defined(watcher["folders"].get(root));
        expect(folder.entries.size).toBe(0);
        folder.handle.close();
        fs.writeFileSync(edited, "export const newName = 2;");
        fs.writeFileSync(path.join(root, "created.ts"), "export const created = 3;");
        fs.unlinkSync(removed);
        folder.handle.emit("change", "change", "edited.ts");
        folder.handle.emit("change", "rename", "created.ts");
        folder.handle.emit("change", "rename", "removed.ts");
        await ready;
        await vi.waitFor(() => {
            expect(engine.fgCache.symbols).toContain("newName");
            expect(engine.fgCache.symbols).toContain("created");
            expect(engine.fgCache.symbols).not.toContain("oldName");
            expect(engine.fgCache.slotsByFile().has(removed)).toBe(false);
        });
    } finally {
        engine.shutdown();
        fs.rmSync(root, { recursive: true, force: true, maxRetries: 10 });
    }
});

it.skipIf(process.platform !== "win32")("checks a directory once per burst without reindexing identical files", async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "watch-admit-")));
    const parent = path.join(root, "src");
    const dir = path.join(parent, "cases");
    fs.mkdirSync(dir, { recursive: true });
    const names = Array.from({ length: 96 }, (_, i) => i + ".ts");
    for (const name of names) fs.writeFileSync(path.join(dir, name), "export const a = 1;");
    fs.writeFileSync(path.join(parent, ".gitignore"), "cases/hidden.ts\n");
    fs.writeFileSync(path.join(dir, "hidden.ts"), "export const hidden = 1;");
    const engine = new NrekiEngine({ watchPaths: [root], dbPath: ":memory:" });
    try {
        await engine.ensureIndexed();
        await engine.startWatcher();
        const watcher = engine["watcher"];
        if (!(watcher instanceof WindowsWatcher)) throw Error("Expected Windows directory watcher");
        const folder = defined(watcher["folders"].get(dir));
        folder.handle.close();
        const index = vi.spyOn(engine, "indexFile");
        const stat = vi.spyOn(fs, "lstatSync");
        for (const name of [...names, "hidden.ts"]) folder.handle.emit("change", "change", name);
        await vi.waitFor(() => expect(watcher["running"]).toBe(false));
        expect(stat.mock.calls.filter(([file]) => file === parent).length).toBeLessThanOrEqual(4);
        expect(index).not.toHaveBeenCalled();
        expect(folder.entries.has("hidden.ts")).toBe(false);
        expect(engine.fgCache.symbols).not.toContain("hidden");
    } finally {
        vi.restoreAllMocks();
        engine.shutdown();
        fs.rmSync(root, { recursive: true, force: true, maxRetries: 10 });
    }
});

it.each(["linux", "darwin"])("keeps the chokidar backend on %s", async platform => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "watch-backend-"));
    const engine = new NrekiEngine({ watchPaths: [root], dbPath: ":memory:" });
    const start = vi.spyOn(chokidar, "watch");
    try {
        const { platform: own } = process;
        let ready: Promise<void>;
        try {
            Object.defineProperty(process, "platform", { value: platform });
            ready = engine.startWatcher();
        } finally {
            Object.defineProperty(process, "platform", { value: own });
        }
        await ready;
        const [watched, options] = start.mock.calls[0];
        expect(watched).toEqual([root]);
        expect(options).toMatchObject({ persistent: true, ignoreInitial: true, followSymlinks: false });
    } finally {
        start.mockRestore();
        engine.shutdown();
        fs.rmSync(root, { recursive: true, force: true, maxRetries: 10 });
    }
});

it("coalesces overflow signals and consumes named access notices covered by that scan", async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "watch-rescan-")));
    const file = path.join(root, "a.ts");
    fs.writeFileSync(file, "before");
    const watcher = new WindowsWatcher([root], () => false);
    try {
        await whenReady(watcher);
        const folder = defined(watcher["folders"].get(root));
        folder.handle.close();
        const before = folder.entries.get("a.ts");
        if (!before || before === "dir") throw Error("Missing file stamp");
        before.atime -= 3600000;
        const changed = vi.fn<(file: string) => void>();
        watcher.on("change", changed);
        const reads = vi.spyOn(fs.promises, "readdir");
        for (let i = 0; i < 6; ++i) {
            folder.handle.emit("change", "rename", "");
            if (!i) folder.handle.emit("change", "change", "a.ts");
            await new Promise(resolve => setTimeout(resolve, 5));
        }
        fs.writeFileSync(path.join(root, "late.ts"), "after");
        folder.handle.emit("change", "rename", "");
        await vi.waitFor(() => expect(watcher["running"]).toBe(false));
        expect(folder.entries.has("late.ts")).toBe(true);
        expect(changed).not.toHaveBeenCalled();
        expect(reads.mock.calls.filter(([dir]) => dir === root)).toHaveLength(1);
    } finally {
        vi.restoreAllMocks();
        await watcher.close();
        fs.rmSync(root, { recursive: true, force: true, maxRetries: 10 });
    }
});

it("reconciles a whole burst of writes, creates and renames after a missing filename", async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "watch-burst-")));
    const count = 1024;
    const mirror = new Map<string, string>();
    const expected = new Map<string, string>();
    const file = (stem: string, i: number) => path.join(root, stem + i + ".ts");
    for (let i = 0; i < count; i++) {
        mirror.set(file("edit", i), "old");
        mirror.set(file("old", i), "move" + i);
    }
    for (const [name, value] of mirror) fs.writeFileSync(name, value);
    const watcher = new WindowsWatcher([root], () => false);
    try {
        await whenReady(watcher);
        const handle = defined(watcher["folders"].get(root)).handle;
        // No named notifications can rescue the test. Deliver only the kernel's
        // overflow signal through the very listener used in production.
        handle.close();
        watcher.on("all", (event, name) => {
            if (event === "unlink") mirror.delete(name);
            if (event === "change" || event === "add") mirror.set(name, fs.readFileSync(name, "utf8"));
        });
        for (let i = 0; i < count; i++) {
            fs.writeFileSync(file("edit", i), "edited" + i);
            fs.writeFileSync(file("new", i), "added" + i);
            fs.renameSync(file("old", i), file("moved", i));
            expected.set(file("edit", i), "edited" + i);
            expected.set(file("new", i), "added" + i);
            expected.set(file("moved", i), "move" + i);
        }
        handle.emit("change", "rename", "");
        await vi.waitFor(() => expect(watcher["running"]).toBe(false), { timeout: 10_000 });
        expect(mirror).toEqual(expected);
    } finally {
        await watcher.close();
        fs.rmSync(root, { recursive: true, force: true, maxRetries: 10 });
    }
}, 30_000);

it.skipIf(process.platform !== "win32")("does not recheck every sibling on a last-access notification", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "grep-watch-"));
    const dir = path.join(root, "src", "cases");
    fs.mkdirSync(dir, { recursive: true });
    const old = Math.floor(Date.now() / 1000) - 10800;
    const file = path.join(dir, "one.md");
    const other = path.join(dir, "other.md");
    for (const name of [file, other, ...Array.from({ length: 254 }, (_, i) => path.join(dir, i + ".md"))]) {
        fs.writeFileSync(name, "before\n");
        fs.utimesSync(name, old, old);
    }
    const engine = new NrekiEngine({ watchPaths: [root], dbPath: ":memory:" });
    try {
        await engine.startWatcher();
        const filter = vi.spyOn(ProjectFilter.prototype, "allowsPath");
        let observed = false;
        defined(engine["watcher"]).on("raw", (_event, name) => { if (name === "one.md") observed = true; });
        // Set only the access time, even on hosts with automatic NTFS updates disabled.
        for (let i = 0; i < 6; i++) {
            await new Promise(resolve => setTimeout(resolve, 60));
            fs.utimesSync(file, old + 3600 + i, old);
        }
        await vi.waitFor(() => expect(observed).toBe(true));
        await new Promise(resolve => setTimeout(resolve, 300));
        expect(filter.mock.calls.filter(([f]) => path.basename(f) === "other.md").length).toBe(0);
        filter.mockRestore();

        const search = async (token: string) => (await engine.fastGrep(token, 10, { text: true })).map(h => h.path);
        expect(await search("changed")).toEqual([]);
        fs.writeFileSync(file, "changed\n");
        await vi.waitFor(async () => expect(await search("changed")).toContain(file));
        const added = path.join(dir, "child");
        fs.mkdirSync(added);
        const nested = path.join(added, "nested.md");
        fs.writeFileSync(nested, "nested-marker\n");
        await vi.waitFor(async () => expect(await search("nested-marker")).toContain(nested));
        fs.renameSync(nested, path.join(added, "moved.md"));
        await vi.waitFor(async () => expect(await search("nested-marker")).toEqual([path.join(added, "moved.md")]));
    } finally {
        vi.restoreAllMocks();
        engine.shutdown();
        fs.rmSync(root, { recursive: true, force: true, maxRetries: 10 });
    }
}, 15_000);
