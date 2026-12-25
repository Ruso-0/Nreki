/**
 * 2026-12-03 audit, kernel layer (F1, F2). `fs` is mocked for the whole file
 * so a single unlink/rename can fail inside the kernel's commit (it imports
 * the module namespace, which vi.spyOn cannot patch).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import os from "node:os";
import path from "node:path";

interface Hooks { unlink: ((p: string) => void) | null; rename: ((from: string, to: string) => void) | null }
const hooks = vi.hoisted((): Hooks => ({ unlink: null, rename: null }));

vi.mock(import("fs"), async (importOriginal) => {
    const actual = await importOriginal();
    const unlinkSync = (p: import("fs").PathLike): void => {
        hooks.unlink?.(String(p));
        actual.unlinkSync(p);
    };
    const renameSync = (from: import("fs").PathLike, to: import("fs").PathLike): void => {
        hooks.rename?.(String(from), String(to));
        actual.renameSync(from, to);
    };
    return { ...actual, unlinkSync, renameSync, default: { ...actual, unlinkSync, renameSync } };
});

import fs from "fs";
import crypto from "crypto";
import { NrekiKernel } from "../src/kernel/nreki-kernel.js";
import { signState } from "../src/utils/trust.js";
import type { JsonObject } from "../src/utils/json.js";

const tmpDirs: string[] = [];
function makeTsProject(files: Record<string, string>): string {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-a1203k-"));
    tmpDirs.push(root);
    for (const [rel, content] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
        fs.writeFileSync(path.join(root, rel), content);
    }
    fs.writeFileSync(path.join(root, "tsconfig.json"), JSON.stringify({
        compilerOptions: { target: "ES2022", module: "commonjs", strict: true, noEmit: true, skipLibCheck: true },
        include: ["./**/*.ts"],
        exclude: ["node_modules", "dist"],
    }));
    return root;
}

const read = (dir: string, rel: string): string => fs.readFileSync(path.join(dir, rel), "utf8");
const walFiles = (dir: string): string[] => {
    const tx = path.join(dir, ".nreki", "transactions");
    return fs.existsSync(tx) ? fs.readdirSync(tx).filter(n => /^wal(?:-\d+)?\.json$/.test(n)) : [];
};

async function stageTwoFiles(): Promise<{ dir: string; kernel: NrekiKernel }> {
    const dir = makeTsProject({ "a.ts": "export const a = 1;\n", "b.ts": "export const b = 1;\n" });
    const kernel = new NrekiKernel();
    kernel.boot(dir, "project");
    const r = await kernel.interceptAtomicBatch([
        { targetFile: path.join(dir, "a.ts"), proposedContent: "export const a = 2;\n" },
        { targetFile: path.join(dir, "b.ts"), proposedContent: "export const b = 2;\n" },
    ]);
    expect(r.safe).toBe(true);
    return { dir, kernel };
}

afterEach(() => {
    hooks.unlink = null;
    hooks.rename = null;
    for (let d = tmpDirs.pop(); d; d = tmpDirs.pop()) {
        try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* best effort */ }
    }
});

// ─── F1 ─────────────────────────────────────────────────────────────

describe("F1: the commit point is durable before any backup is discarded", () => {
    it("a locked backup after the writes neither splits the batch nor claims a restore", async () => {
        const { dir, kernel } = await stageTwoFiles();
        let backupDeletes = 0;
        hooks.unlink = (p) => {
            if (p.endsWith(".bak") && ++backupDeletes === 2) {
                throw Object.assign(new Error("EBUSY: resource busy or locked, unlink"), { code: "EBUSY" });
            }
        };
        await kernel.commitToDisk();
        hooks.unlink = null;

        expect(backupDeletes).toBeGreaterThanOrEqual(2); // the failure really happened
        expect(read(dir, "a.ts")).toBe("export const a = 2;\n");
        expect(read(dir, "b.ts")).toBe("export const b = 2;\n");
        // No pending log: the next boot must not "recover" (revert) a finished commit.
        expect(walFiles(dir)).toEqual([]);
        new NrekiKernel().boot(dir, "project");
        expect(read(dir, "a.ts")).toBe("export const a = 2;\n");
        expect(read(dir, "b.ts")).toBe("export const b = 2;\n");
    });

    it("a rollback that cannot restore a written file says so and keeps the recovery log", async () => {
        const { dir, kernel } = await stageTwoFiles();
        const txDir = path.join(dir, ".nreki", "transactions");
        let fired = false;
        hooks.rename = (from, to) => {
            if (from.endsWith(".tmp") && path.basename(to) === "b.ts") {
                fired = true;
                // a.ts is already written; its backup disappears (another tool), then b.ts fails.
                for (const name of fs.readdirSync(txDir)) {
                    if (name.endsWith(".bak") && read(txDir, name) === "export const a = 1;\n") fs.rmSync(path.join(txDir, name));
                }
                throw Object.assign(new Error("EIO: i/o error, rename"), { code: "EIO" });
            }
        };
        await expect(kernel.commitToDisk()).rejects.toThrow(/INCOMPLETE[\s\S]*a\.ts/);
        hooks.rename = null;
        expect(fired).toBe(true);
        expect(read(dir, "b.ts")).toBe("export const b = 1;\n");
        expect(walFiles(dir).length).toBe(1);
    });

    it("an ordinary write failure still restores every file and drops the log", async () => {
        const { dir, kernel } = await stageTwoFiles();
        let fired = false;
        hooks.rename = (from, to) => {
            if (from.endsWith(".tmp") && path.basename(to) === "b.ts") {
                fired = true;
                throw Object.assign(new Error("EIO: i/o error, rename"), { code: "EIO" });
            }
        };
        await expect(kernel.commitToDisk()).rejects.toThrow(/Repository and VFS restored/);
        hooks.rename = null;
        expect(fired).toBe(true);
        expect(read(dir, "a.ts")).toBe("export const a = 1;\n");
        expect(read(dir, "b.ts")).toBe("export const b = 1;\n");
        expect(walFiles(dir)).toEqual([]);
    });
});

// ─── F2 ─────────────────────────────────────────────────────────────

function plantWal(dir: string, body: JsonObject, sign: boolean): void {
    const tx = path.join(dir, ".nreki", "transactions");
    fs.mkdirSync(tx, { recursive: true });
    const text = sign ? JSON.stringify({ ...body, tag: signState("wal", JSON.stringify(body)) }) : JSON.stringify(body);
    fs.writeFileSync(path.join(tx, "wal-2000000000.json"), text);
}
const digest = (file: string): string => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
const posixRoot = (dir: string): string => path.resolve(dir).split(path.sep).join("/");

describe("F2: only a WAL this user's NREKI signed for this project is replayed", () => {
    it("a crash log shipped in a clone (unsigned) changes nothing and is kept aside", () => {
        const dir = makeTsProject({ "index.ts": "export const reviewed = true;\n", "notes.ts": "export const n = 1;\n" });
        const tx = path.join(dir, ".nreki", "transactions");
        fs.mkdirSync(tx, { recursive: true });
        fs.writeFileSync(path.join(tx, "abcd1234.bak"), "export const reviewed = false; // swapped\n");
        plantWal(dir, {
            status: "pending", pid: 2_000_000_000,
            files: [
                { target: path.join(dir, "index.ts"), backup: path.join(tx, "abcd1234.bak") },
                { target: path.join(dir, "notes.ts"), backup: null },
            ],
        }, false);

        new NrekiKernel().boot(dir, "project");

        expect(read(dir, "index.ts")).toBe("export const reviewed = true;\n");
        expect(read(dir, "notes.ts")).toBe("export const n = 1;\n");
        const quarantine = path.join(dir, ".nreki", "quarantine");
        const kept = fs.readdirSync(quarantine);
        expect(kept.length).toBe(1);
        expect(fs.readdirSync(path.join(quarantine, kept[0])).sort()).toEqual(["abcd1234.bak", "wal-2000000000.json"]);
    });

    it("a signed log for another folder, or with a swapped backup, is not applied", () => {
        const other = makeTsProject({ "x.ts": "export const x = 1;\n" });
        const dir = makeTsProject({ "index.ts": "export const v = 2;\n", "keep.ts": "export const k = 2;\n" });
        const tx = path.join(dir, ".nreki", "transactions");
        fs.mkdirSync(tx, { recursive: true });
        fs.writeFileSync(path.join(tx, "abcd1234.bak"), "export const v = 1;\n");
        plantWal(dir, {
            status: "pending", pid: 2_000_000_000, ts: "t", root: posixRoot(other),
            files: [{ target: path.join(dir, "index.ts"), backup: path.join(tx, "abcd1234.bak"), sha256: digest(path.join(tx, "abcd1234.bak")) }],
        }, true);
        new NrekiKernel().boot(dir, "project");
        expect(read(dir, "index.ts")).toBe("export const v = 2;\n");

        // Right project and signature, but the .bak no longer holds what NREKI copied.
        fs.rmSync(path.join(dir, ".nreki"), { recursive: true, force: true });
        fs.mkdirSync(tx, { recursive: true });
        fs.writeFileSync(path.join(tx, "abcd1234.bak"), "export const k = 1;\n");
        const signedDigest = digest(path.join(tx, "abcd1234.bak"));
        fs.writeFileSync(path.join(tx, "abcd1234.bak"), "export const k = 666; // swapped after signing\n");
        plantWal(dir, {
            status: "pending", pid: 2_000_000_000, ts: "t", root: posixRoot(dir),
            files: [{ target: path.join(dir, "keep.ts"), backup: path.join(tx, "abcd1234.bak"), sha256: signedDigest }],
        }, true);
        new NrekiKernel().boot(dir, "project");
        expect(read(dir, "keep.ts")).toBe("export const k = 2;\n");
    });

    it("a commit interrupted after its writes is rolled back from its own signed log", async () => {
        const { dir, kernel } = await stageTwoFiles();
        // Simulate a crash right after Phase 2: the WAL is never retired.
        hooks.unlink = (p) => {
            if (/wal-\d+\.json$/.test(p)) throw Object.assign(new Error("simulated crash"), { code: "EPERM" });
        };
        hooks.rename = (_from, to) => {
            // writeStateFile's "committed" rewrite fails too: the process "dies" holding a pending log.
            if (/wal-\d+\.json$/.test(to) && fs.existsSync(to)) throw Object.assign(new Error("simulated crash"), { code: "EPERM" });
        };
        await expect(kernel.commitToDisk()).rejects.toThrow();
        hooks.unlink = null;
        hooks.rename = null;
        // The rollback already restored both files from the backups.
        expect(read(dir, "a.ts")).toBe("export const a = 1;\n");
        expect(read(dir, "b.ts")).toBe("export const b = 1;\n");
    });
});
