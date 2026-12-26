import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Parser from "web-tree-sitter";
import { afterEach, expect, it, vi } from "vitest";
import { ChronosMemory } from "../src/chronos-memory.js";
import { NrekiKernel } from "../src/kernel/nreki-kernel.js";
import { ensureHologramReady, ensureKernelBooted, processKernelResult } from "../src/handlers/code/kernel-bridge.js";
import { handleReport } from "../src/handlers/guard.js";
import { NrekiEngine } from "../src/engine.js";
import * as shadows from "../src/hologram/shadow-generator.js";
import { partsOf } from "./router-parts.js";

const cleanup: Array<() => void> = [];
afterEach(() => {
    vi.restoreAllMocks();
    for (const close of cleanup.splice(0).reverse()) close();
});

function workspace() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-bridge-"));
    const file = path.join(root, "total.ts");
    fs.writeFileSync(file, "export const total = 1;\n");
    const engine = new NrekiEngine({ watchPaths: [root], dbPath: path.join(root, ".nreki.db") });
    const kernel = new NrekiKernel();
    const chronos = new ChronosMemory(root);
    const deps = partsOf(engine, { chronos, kernel, nrekiMode: "project" });
    cleanup.push(() => {
        chronos.forcePersist();
        engine.shutdown();
        deps.sandbox.shutdown();
        fs.rmSync(root, { recursive: true, force: true, maxRetries: 10 });
    });
    vi.spyOn(kernel, "getInitialErrorCount").mockReturnValue(7);
    vi.spyOn(kernel, "getCurrentErrorCount").mockReturnValue(3);
    vi.spyOn(kernel, "resolvePosixPath").mockImplementation(source => source.replaceAll("\\", "/"));
    return { root, file, kernel, deps, chronos };
}

it("records both error counts in the guard report for a running kernel", async () => {
    const { kernel, deps } = workspace();
    vi.spyOn(kernel, "isBooted").mockReturnValue(true);
    const report = await handleReport(deps);
    expect(report.content[0].text).toMatch(/Initial Boot Errors:\s+7/);
    expect(report.content[0].text).toMatch(/Current Project Errors:\s+3/);
});

it("synchronizes debt after a commit with or without extracted contracts", async () => {
    const { kernel, deps, chronos, file } = workspace();
    vi.spyOn(kernel, "commitToDisk").mockResolvedValue(undefined);
    const sync = vi.spyOn(chronos, "syncTechDebt");
    const assess = vi.spyOn(chronos, "assessDebtPayments");
    const contracts = new Map([["total", "number"]]);
    const postContracts = new Map([[kernel.resolvePosixPath(file), contracts]]);
    for (const current of [postContracts, undefined]) {
        sync.mockClear();
        const result = await processKernelResult(kernel, {
            safe: true, exitCode: 0, postContracts: current,
        }, [file], deps, "");
        expect(result.committed).toBe(true);
        expect(sync).toHaveBeenCalledExactlyOnceWith(7, 3);
    }
    expect(assess).toHaveBeenCalledExactlyOnceWith(file, contracts);
});

it("rolls back before reporting either a contract violation or the edited file's errors first", async () => {
    const { file, deps, kernel, root } = workspace();
    const rollback = vi.spyOn(kernel, "rollbackAll").mockResolvedValue(undefined);
    const commit = vi.spyOn(kernel, "commitToDisk");
    const rejected = await processKernelResult(kernel, {
        safe: false, exitCode: 1,
        structured: [path.join(root, "consumer.ts"), file].map(source => ({
            file: source, line: 1, column: 1, code: "TS2322", message: "Invalid type",
        })),
    }, [file], deps, "");
    const text = rejected.response?.content[0].text ?? "";
    expect(text).toMatch(/total\.ts[\s\S]*consumer\.ts/);
    expect(rollback).toHaveBeenCalledOnce();
    const weaker = await processKernelResult(kernel, {
        safe: true, exitCode: 0,
        regressions: [{ filePath: file, symbol: "total", oldType: "number", newType: "number | null" }],
    }, [file], deps, "");
    expect(weaker.response?.content[0].text).toContain("total");
    expect(rollback).toHaveBeenCalledTimes(2);
    expect(commit).not.toHaveBeenCalled();
});

it("skips cold-start preparation on a booted kernel or a preloaded hologram", async () => {
    const { root, kernel, deps } = workspace();
    vi.spyOn(kernel, "isBooted").mockReturnValue(true);
    const readRoot = vi.spyOn(deps.engine, "getProjectRoot");
    expect(await ensureKernelBooted(deps)).toBe(true);
    expect(readRoot).not.toHaveBeenCalled();
    const load = vi.spyOn(Parser, "init");
    vi.spyOn(kernel, "hasJitHologram").mockReturnValue(true);
    await ensureHologramReady(kernel, "hologram", root);
    expect(load).not.toHaveBeenCalled();
    const second = new NrekiKernel();
    second.setShadows(new Map([["total.ts", "export declare const total: number;"]]), new Set(), []);
    await ensureHologramReady(second, "hologram", root);
    expect(load).not.toHaveBeenCalled();
});

it("installs eager shadows when the JIT parser cannot load", async () => {
    const { root, kernel, file } = workspace();
    vi.spyOn(Parser, "init").mockRejectedValueOnce(new Error("JIT unavailable"));
    vi.spyOn(shadows, "scanProject").mockResolvedValueOnce({
        prunable: new Map([[file, "export declare const total: number;"]]),
        unprunable: new Set<string>(), ambientFiles: [],
        stats: { total: 1, pruned: 1, unpruned: 0, noExports: 0 },
    });
    await ensureHologramReady(kernel, "hologram", root);
    expect(kernel.hasShadows()).toBe(true);
    expect(kernel.hasJitHologram()).toBe(false);
});
