import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { ChronosMemory } from "../src/chronos-memory.js";

const cleanups: Array<() => void> = [];
afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    for (const close of cleanups.splice(0).reverse()) close();
});


function project() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-debt-"));
    const file = path.join(root, "size.ts");
    fs.writeFileSync(file, "export const size: number = 3;\n");
    const history = new ChronosMemory(root);
    cleanups.push(() => {
        history.forcePersist();
        fs.rmSync(root, { recursive: true, force: true, maxRetries: 10 });
    });
    return { root, file, history };
}


it("a successful unrelated edit can discount friction but cannot erase unpaid debt", () => {
    const { file, history } = project();
    history.recordRegressions(file, [{ symbol: "size", oldType: "number", newType: "object" }]);
    for (let i = 0; i < 5; i++) history.recordSuccess(file);
    expect(history.getFileCFI(file)).toBeLessThan(1);
    expect(history.hasTypeDebt(file)).toBe(true);
    expect(history.assessDebtPayments(file, undefined)).toEqual([]);
    expect(history.hasTypeDebt(file)).toBe(true);
});

it("stores an updated warning even when no further debt was added", () => {
    const { root, file, history } = project();
    vi.useFakeTimers();
    history.recordTrip(file, "one");
    history.recordTrip(file, "two");
    history.recordRegressions(file, [{ symbol: "size", oldType: "number", newType: "object" }]);
    history.forcePersist();
    history.recordRegressions(file, [{ symbol: "size", oldType: "object", newType: "{}" }]);
    expect(history.getContextWarnings(file)).toContain("currently `{}`");
    vi.advanceTimersByTime(2000);
    const next = new ChronosMemory(root);
    expect(next.getContextWarnings(file)).toContain("currently `{}`");
    expect(next.getContextWarnings(file)).toContain("`number`");
});

it("charges all sixty exports once even after reloading history", () => {
    const { root, file, history } = project();
    const changes: Array<{ symbol: string; oldType: string; newType: string }> = [];
    for (let i = 0; i < 60; i++) changes.push({ symbol: "item" + i, oldType: "string", newType: "object" });
    history.recordRegressions(file, changes);
    const score = history.getFileCFI(file);
    expect(score).toBeGreaterThan(0);
    for (let i = 0; i < 4; i++) history.recordRegressions(file, changes);
    expect(history.getFileCFI(file)).toBe(score);
    history.forcePersist();
    const next = new ChronosMemory(root);
    const decayed = next.getFileCFI(file);
    next.recordRegressions(file, changes);
    expect(next.getFileCFI(file)).toBe(decayed);
    expect(next.assessDebtPayments(file, new Map<string, string>())).toHaveLength(60);
    next.forcePersist();
});
