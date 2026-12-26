import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { ChronosMemory } from "../src/chronos-memory.js";
import { NrekiEngine } from "../src/engine.js";
import { NrekiKernel } from "../src/kernel/nreki-kernel.js";
import { handleHostHook } from "../src/hooks/host-hooks.js";
import { handleBatchEdit, handleEdit } from "../src/handlers/code/edit.js";
import { partsOf } from "./router-parts.js";

const cleanups: Array<() => void> = [];
afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    for (const close of cleanups.splice(0).reverse()) close();
});

const initial = "export const size: number = 3;\n";
const degraded = "export const size = JSON.parse('3');\n";
const repaired = "export const size: string = '3';\n";

function project(first = initial) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-debt-"));
    const file = path.join(root, "size.ts");
    fs.writeFileSync(file, first);
    fs.writeFileSync(path.join(root, "tsconfig.json"), JSON.stringify({
        compilerOptions: { strict: true, types: [], target: "ES2022", skipLibCheck: true },
        include: ["*.ts"],
    }));
    const engine = new NrekiEngine({ watchPaths: [root], dbPath: path.join(root, ".nreki.db") });
    const kernel = new NrekiKernel();
    const history = new ChronosMemory(root);
    const deps = partsOf(engine, { chronos: history, kernel, nrekiMode: "file" });
    cleanups.push(() => {
        history.forcePersist();
        engine.shutdown();
        deps.sandbox.shutdown();
        fs.rmSync(root, { recursive: true, force: true, maxRetries: 10 });
    });
    const review = async (next: string) => {
        const before = fs.readFileSync(file, "utf8");
        fs.writeFileSync(file, next);
        await handleHostHook({ event: "edited", session: "debt", file, before, old: before, new: next, all: "false", kind: "" }, deps);
        return handleHostHook({ event: "batch", session: "debt" }, deps);
    };
    return { root, file, deps, history, review, kernel };
}

it.each(["native", "edit", "batch_edit"])("settles a different safe type via %s even in the next session", async route => {
    const { root, file, history, deps, review } = project();
    await review(degraded);
    expect(history.hasTypeDebt(file)).toBe(true);
    if (route === "native") {
        await review(repaired);
    } else {
        const change = { path: "size.ts", symbol: "size", new_code: repaired };
        const answer = route === "edit" ? await handleEdit({ ...change, action: "edit" }, deps)
            : await handleBatchEdit({ action: "batch_edit", edits: [change] }, deps);
        expect(answer.content[0].text).toContain("[TTRD BOUNTY]");
    }
    expect(fs.readFileSync(file, "utf8").trim()).toBe(repaired.trim());
    expect(history.hasTypeDebt(file)).toBe(false);
    history.forcePersist();
    expect(new ChronosMemory(root).hasTypeDebt(file)).toBe(false);
});

it("a still opaque value stays in debt under its latest type across sessions", async () => {
    const { root, file, history, deps, review } = project();
    history.recordTrip(file, "one");
    history.recordTrip(file, "two");
    await review(degraded);
    history.forcePersist();
    const next = new ChronosMemory(root);
    deps.chronos = next;
    cleanups.push(() => next.forcePersist());
    await review("export const size: object = {};\n");
    expect(next.hasTypeDebt(file)).toBe(true);
    expect(next.getContextWarnings(file)).toContain("currently `object`");
    await review(repaired);
    expect(next.hasTypeDebt(file)).toBe(false);
});

it("uses whole existing exports only, for the right file and a real change", async () => {
    const { root, file, history, kernel, review } = project();
    const other = path.join(root, "other.ts");
    fs.writeFileSync(other, "export const size: object = {};\n");
    const entries = new Map([["size", "object"], ["same", "string"], ["added", "{}"], ["config", "Config"]]);
    vi.spyOn(kernel, "reviewAppliedEdits").mockResolvedValue({
        safe: true, exitCode: 0,
        postContracts: new Map([[file, entries], [other, entries]]),
        regressions: [
            { filePath: file, symbol: "size", oldType: "number", newType: "object" },
            { filePath: file, symbol: "same", oldType: "string", newType: "string" },
            { filePath: file, symbol: "added", oldType: "(new export)", newType: "{}" },
            { filePath: file, symbol: "config", oldType: "id: string", newType: "id: object" },
        ],
    });
    await review("export const size: object = {};\n");
    expect(history.hasTypeDebt(other)).toBe(false);
    expect(history.assessDebtPayments(file, new Map<string, string>())).toEqual(["size (removed)"]);
});
