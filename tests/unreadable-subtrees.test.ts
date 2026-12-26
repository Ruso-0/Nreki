import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NrekiEngine } from "../src/engine.js";
import { NrekiDB } from "../src/database.js";
import { detectMode, detectModeAsync } from "../src/detect-mode.js";
import { isPermissionError } from "../src/utils/errors.js";
import { ProjectFilter, walkProjectFiles } from "../src/utils/project-filter.js";
import { handleContext } from "../src/handlers/context-pack.js";
import { handleFastGrep, handleSearch } from "../src/handlers/navigate.js";
import { partsOf } from "./router-parts.js";

const user = os.userInfo().username;
const denied: Array<{ target: string; mode: number }> = [];

function denyRead(target: string): void {
    const stat = fs.statSync(target);
    denied.push({ target, mode: stat.mode & 0o777 });
    if (process.platform === "win32") {
        const rights = stat.isDirectory() ? "(OI)(CI)(RD)" : "(RD)";
        execFileSync("icacls", [target, "/deny", `${user}:${rights}`], { stdio: "ignore", windowsHide: true });
    } else {
        fs.chmodSync(target, 0o000);
    }
}

function restoreRead(): void {
    for (const { target, mode } of denied.splice(0).reverse()) {
        if (process.platform === "win32") execFileSync("icacls", [target, "/remove:d", user], { stdio: "ignore", windowsHide: true });
        else fs.chmodSync(target, mode);
    }
}

// A real loss of access: an ACL deny on Windows, mode bits elsewhere. Root ignores mode bits and
// a sandboxed process (a Windows AppContainer) can ignore the deny, so it is measured, not assumed.
const canDenyRead = (() => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-deny-probe-"));
    const file = path.join(dir, "probe.txt");
    const readDenied = () => {
        try {
            fs.readFileSync(file);
            return false;
        } catch (error) {
            return isPermissionError(error);
        }
    };
    try {
        fs.writeFileSync(file, "probe");
        denyRead(file);
        return readDenied();
    } catch {
        return false; // the deny itself failed
    } finally {
        try { restoreRead(); } catch { /* the deny itself failed */ }
        fs.rmSync(dir, { recursive: true, force: true });
    }
})();

const permissionError = (code: "EACCES" | "EPERM", syscall: string, file: string): NodeJS.ErrnoException =>
    Object.assign(new Error(`${code}: permission denied, ${syscall} '${file}'`), { code, syscall, path: file });

describe("subtrees and files the process cannot read", () => {
    let root: string;
    let dbPath: string;
    const engines: NrekiEngine[] = [];
    const write = (file: string, text = "export const present = true;\n") => {
        const absolute = path.join(root, file);
        fs.mkdirSync(path.dirname(absolute), { recursive: true });
        fs.writeFileSync(absolute, text);
    };
    const open = () => {
        const engine = new NrekiEngine({ dbPath, watchPaths: [root] });
        engines.push(engine);
        return engine;
    };
    const rowsOf = async (symbol: string) => {
        const db = new NrekiDB(dbPath, root);
        await db.initialize();
        try { return db.getChunksBySymbolExact(symbol).map(row => path.relative(root, row.path).split(path.sep).join("/")); }
        finally { db.close(); }
    };
    const answers = async (engine: NrekiEngine, query: string) => {
        const deps = partsOf(engine);
        return [
            (await handleContext({ action: "context", query }, deps)).content[0].text,
            (await handleSearch({ action: "search", query }, deps)).content[0].text,
            (await handleFastGrep({ action: "fast_grep", query }, deps)).content[0].text,
        ];
    };

    beforeEach(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-unreadable-"));
        dbPath = path.join(root, ".nreki.db");
    });
    afterEach(() => {
        vi.restoreAllMocks();
        for (const engine of engines.splice(0)) engine.shutdown();
        restoreRead();
        fs.rmSync(root, { recursive: true, force: true });
    });

    it("skips and records a folder whose nested .git probe or .gitignore read is denied", async () => {
        write("tsconfig.json", "{}");
        write("src/a.ts");
        write("locked/inner.ts");
        write("rules/.gitignore", "*.tmp\n");
        write("rules/kept.ts");
        // POSIX: a folder without search permission fails even an lstat of <dir>/.git.
        const probe = path.join(root, "locked", ".git");
        const rules = path.join(root, "rules", ".gitignore");
        const realLstat = fs.lstatSync;
        const realRead = fs.readFileSync;
        vi.spyOn(fs, "lstatSync").mockImplementation((p, options) => {
            if (path.resolve(String(p)) === probe) throw permissionError("EACCES", "lstat", probe);
            return realLstat(p, options);
        });
        vi.spyOn(fs, "readFileSync").mockImplementation((p, options) => {
            if (path.resolve(String(p)) === rules) throw permissionError("EACCES", "open", rules);
            return realRead(p, options);
        });
        expect(() => detectMode(root)).not.toThrow();
        await expect(detectModeAsync(root)).resolves.toBeTypeOf("string");
        const filter = new ProjectFilter(root);
        const files: string[] = [];
        for await (const file of walkProjectFiles(root, filter)) files.push(path.relative(root, file).split(path.sep).join("/"));
        expect(files.filter(f => f.endsWith(".ts"))).toEqual(["src/a.ts"]);
        expect([...filter.unreadable].map(p => path.relative(root, p)).sort()).toEqual(["locked", "rules"]);
        expect(filter.allowsPath(path.join(root, "locked", "inner.ts"))).toBe(false);
    });

    it.skipIf(!canDenyRead)("starts mode detection and the walk when a folder cannot be listed", async () => {
        write("tsconfig.json", "{}");
        write("src/a.ts");
        write("pgdata/base.ts");
        denyRead(path.join(root, "pgdata"));
        expect(() => detectMode(root)).not.toThrow();
        await expect(detectModeAsync(root)).resolves.toBe("file");
        const filter = new ProjectFilter(root);
        const files: string[] = [];
        for await (const file of walkProjectFiles(root, filter)) files.push(path.relative(root, file).split(path.sep).join("/"));
        expect(files).toContain("src/a.ts");
        expect(files.some(f => f.startsWith("pgdata"))).toBe(false);
        expect([...filter.unreadable].map(p => path.relative(root, p))).toEqual(["pgdata"]);
    });

    it.skipIf(!canDenyRead)("keeps the SQLite rows of a folder that became unreadable and serves none of them", async () => {
        write("src/live.ts", "export function liveSymbol() { return 'LIVE_BODY'; }\n");
        write("pgdata/old.ts", "export function hiddenSymbol() { return 'HIDDEN_BODY'; }\n");
        const first = open();
        await first.ensureIndexed();
        expect((await first.getChunksBySymbolExact("hiddenSymbol")).length).toBe(1);
        first.shutdown();

        denyRead(path.join(root, "pgdata"));
        const engine = open();
        await expect(engine.ensureIndexed()).resolves.toBeUndefined();
        expect(engine.hasFreshIndex()).toBe(true);
        expect(engine.getIndexProgress().unreadable).toBe(1);
        expect(await engine.getChunksBySymbolExact("hiddenSymbol")).toEqual([]);
        expect(await engine.fastGrep("HIDDEN_BODY")).toEqual([]);
        expect((await engine.search("hiddenSymbol")).some(r => r.path.includes("pgdata"))).toBe(false);
        for (const text of await answers(engine, "hiddenSymbol")) expect(text).not.toContain("HIDDEN_BODY");
        expect((await answers(engine, "liveSymbol"))[0]).toContain("LIVE_BODY");
        engine.shutdown();
        expect(await rowsOf("hiddenSymbol")).toEqual(["pgdata/old.ts"]);
    });

    it.skipIf(!canDenyRead)("serves the folder again once access returns", async () => {
        write("src/live.ts", "export function liveSymbol() { return 1; }\n");
        write("pgdata/old.ts", "export function hiddenSymbol() { return 'HIDDEN_BODY'; }\n");
        denyRead(path.join(root, "pgdata"));
        const engine = open();
        await engine.ensureIndexed();
        expect(await engine.fastGrep("HIDDEN_BODY")).toEqual([]);
        restoreRead();
        const recheck = NrekiEngine.UNREADABLE_RECHECK_MS;
        NrekiEngine.UNREADABLE_RECHECK_MS = 0;
        try {
            expect(engine.hasFreshIndex()).toBe(false);
        } finally {
            NrekiEngine.UNREADABLE_RECHECK_MS = recheck;
        }
        await engine.ensureIndexed();
        expect(engine.hasFreshIndex()).toBe(true);
        expect((await engine.fastGrep("HIDDEN_BODY")).map(hit => path.basename(hit.path))).toEqual(["old.ts"]);
    });

    /** Checks the index while a folder listed as unreadable stays so, then once `regain` runs. */
    const staysFreshUntil = async (engine: NrekiEngine, regain: () => void) => {
        await engine.ensureIndexed();
        expect(engine.hasFreshIndex()).toBe(true);
        const recheck = NrekiEngine.UNREADABLE_RECHECK_MS;
        NrekiEngine.UNREADABLE_RECHECK_MS = 0; // every lookup re-probes, as one 5 s later would
        try {
            expect(engine.hasFreshIndex()).toBe(true);
            expect(engine.hasFreshIndex()).toBe(true);
            regain();
            expect(engine.hasFreshIndex()).toBe(false);
        } finally {
            NrekiEngine.UNREADABLE_RECHECK_MS = recheck;
        }
        await engine.ensureIndexed();
        expect(engine.hasFreshIndex()).toBe(true);
    };

    it.skipIf(!canDenyRead)("keeps the index fresh while a listable folder's .gitignore stays unreadable", async () => {
        write("src/live.ts", "export function liveSymbol() { return 1; }\n");
        write("rules/kept.ts", "export function ruledSymbol() { return 'RULED_BODY'; }\n");
        write("rules/.gitignore", "*.tmp\n");
        denyRead(path.join(root, "rules", ".gitignore"));
        const engine = open();
        await staysFreshUntil(engine, restoreRead);
        expect((await engine.fastGrep("RULED_BODY")).map(hit => path.basename(hit.path))).toEqual(["kept.ts"]);
    });

    it("keeps the index fresh while a listable folder's .git cannot be probed (POSIX: no search permission)", async () => {
        write("src/live.ts", "export function liveSymbol() { return 1; }\n");
        write("locked/inner.ts", "export function lockedSymbol() { return 'LOCKED_BODY'; }\n");
        const probe = path.join(root, "locked", ".git");
        const realLstat = fs.lstatSync;
        let searchable = false;
        vi.spyOn(fs, "lstatSync").mockImplementation((p, options) => {
            if (!searchable && path.resolve(String(p)) === probe) throw permissionError("EACCES", "lstat", probe);
            return realLstat(p, options);
        });
        const engine = open();
        await staysFreshUntil(engine, () => { searchable = true; });
        expect((await engine.fastGrep("LOCKED_BODY")).map(hit => path.basename(hit.path))).toEqual(["inner.ts"]);
    });

    it("merges a peer's image without throwing on, or purging, a path this process cannot stat", async () => {
        write("src/a.ts", "export function alphaSymbol() { return 1; }\n");
        write("locked/b.ts", "export function betaSymbol() { return 2; }\n");
        write("locked/c.ts", "export function gammaSymbol() { return 3; }\n");
        const first = open();
        await first.ensureIndexed();
        first.shutdown();
        const own = new NrekiDB(dbPath, root);
        await own.initialize();
        const peer = new NrekiDB(dbPath, root);
        await peer.initialize();
        const onlyLocal = path.join(root, "locked", "b.ts");
        const differs = path.join(root, "locked", "c.ts");
        peer.clearChunks(onlyLocal);                     // absent from the peer's image
        peer.upsertFile(differs, "another-revision", 0, 0, ""); // a different revision in the peer's image
        peer.save(); // `own` now merges the peer's image before it publishes
        peer.close();
        const realLstat = fs.lstatSync;
        vi.spyOn(fs, "lstatSync").mockImplementation((p, options) => {
            const target = path.resolve(String(p));
            if (target === onlyLocal || target === differs) throw permissionError("EACCES", "lstat", target);
            return realLstat(p, options);
        });
        own.setMetadata("own_write", "1");
        expect(() => own.save()).not.toThrow();
        vi.restoreAllMocks();
        own.close();
        expect(await rowsOf("betaSymbol")).toEqual(["locked/b.ts"]);
        expect(await rowsOf("gammaSymbol")).toEqual(["locked/c.ts"]);
    });

    it.skipIf(!canDenyRead)("reconciles around one unreadable file instead of failing every lookup, and keeps its rows", async () => {
        write("src/live.ts", "export function liveSymbol() { return 'LIVE_BODY'; }\n");
        write("src/secret.ts", "export function secretSymbol() { return 'SECRET_BODY'; }\n");
        write("src/later.ts", "export function laterSymbol() { return 'LATER_BODY'; }\n");
        const first = open();
        await first.ensureIndexed();
        first.shutdown();

        const secret = path.join(root, "src", "secret.ts");
        const future = new Date(Date.now() + 60_000);
        fs.utimesSync(secret, future, future); // a changed stat makes reconciliation read it again
        denyRead(secret);
        const engine = open();
        await expect(engine.ensureIndexed()).resolves.toBeUndefined();
        expect(engine.hasFreshIndex()).toBe(true);
        expect(await engine.getChunksBySymbolExact("secretSymbol")).toEqual([]);
        expect(await engine.fastGrep("SECRET_BODY")).toEqual([]);
        for (const text of await answers(engine, "secretSymbol")) {
            expect(text).not.toContain("SECRET_BODY");
            expect(text).not.toContain("Index warming");
        }

        // Access lost after reconciliation: context drops the file without throwing or purging it.
        denyRead(path.join(root, "src", "later.ts"));
        const [context] = await answers(engine, "laterSymbol");
        expect(context).not.toContain("LATER_BODY");
        expect(await engine.getChunksBySymbolExact("laterSymbol")).toEqual([]);
        expect((await answers(engine, "liveSymbol"))[0]).toContain("LIVE_BODY");
        engine.shutdown();
        expect(await rowsOf("secretSymbol")).toEqual(["src/secret.ts"]);
        expect(await rowsOf("laterSymbol")).toEqual(["src/later.ts"]);
    });
});
