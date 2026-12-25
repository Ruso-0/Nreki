/** WorkspacePool: warm workspaces kept after a switch (audit 2026-12-04 M5). */
import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { IDLE_TTL_MS, MAX_WARM_WORKSPACES, WorkspacePool, maxWorkspaces } from "../src/workspace-pool.js";
import { CognitiveEnforcer } from "../src/hooks/cognitive-enforcer.js";
import { firstReturned } from "./first-returned.js";

interface Fake { readonly root: string }
const base = path.join(os.tmpdir(), "nreki-pool");
const ws = (name: string): Fake => ({ root: path.join(base, name) });
const at = (name: string): string => path.join(base, name);
const pool = (max = MAX_WARM_WORKSPACES, onIdle: (r: Fake) => void = () => {}) =>
    new WorkspacePool<Fake>({ max, idleMs: IDLE_TTL_MS, onIdle });

afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
});

describe("WorkspacePool", () => {
    it("keeps max - 1 parked workspaces and pushes out the least recently used", () => {
        const p = pool(3);
        const [a, b, c] = [ws("a"), ws("b"), ws("c")];
        expect(p.park(a)).toEqual([]);
        expect(p.park(b)).toEqual([]);
        expect(p.park(c)).toEqual([a]);
        expect(p.size).toBe(2);
        expect(p.take(at("a"))).toBeNull();
        expect(p.take(at("b"))).toBe(b);
        expect(p.size).toBe(1);
        p.drain();
    });

    it("a workspace taken back and parked again counts as the most recent", () => {
        const p = pool(3);
        const [a, b, c] = [ws("a"), ws("b"), ws("c")];
        p.park(a);
        p.park(b);
        expect(p.take(at("a"))).toBe(a);
        expect(p.park(a)).toEqual([]);
        expect(p.park(c)).toEqual([b]);
        expect(p.take(at("a"))).toBe(a);
        p.drain();
    });

    it("max 1 keeps nothing warm: parking hands the workspace straight back to close", () => {
        const p = pool(1);
        const a = ws("a");
        expect(p.park(a)).toEqual([a]);
        expect(p.size).toBe(0);
        expect(p.take(at("a"))).toBeNull();
    });

    it("finds a folder the way sameDir does: trailing separator, and case on Windows and macOS", () => {
        const p = pool();
        const a = ws("Alpha");
        p.park(a);
        const spelled = process.platform === "win32" || process.platform === "darwin"
            ? at("alpha").toUpperCase() + path.sep : at("Alpha") + path.sep;
        expect(p.take(spelled)).toBe(a);
    });

    it("a workspace parked for the idle time goes to onIdle; one taken back first does not", () => {
        vi.useFakeTimers();
        const idle: Fake[] = [];
        const p = pool(3, r => idle.push(r));
        const [a, b] = [ws("a"), ws("b")];
        p.park(a);
        p.park(b);
        vi.advanceTimersByTime(IDLE_TTL_MS - 1);
        expect(p.take(at("b"))).toBe(b);
        vi.advanceTimersByTime(1);
        expect(idle).toEqual([a]);
        // onIdle only reports: the owner takes it out (in its queue) and closes it.
        expect(p.remove(a)).toBe(true);
        expect(p.remove(a)).toBe(false);
        vi.advanceTimersByTime(IDLE_TTL_MS);
        expect(idle).toEqual([a]);
    });

    it("its idle timers never keep the process alive", () => {
        const clock: { setTimeout(run: () => void, ms?: number): NodeJS.Timeout } = globalThis;
        const spy = vi.spyOn(clock, "setTimeout");
        const p = pool();
        p.park(ws("a"));
        expect(firstReturned(spy).hasRef()).toBe(false);
        p.drain();
    });

    it("removeWhere and drain take workspaces out and cancel their timers", () => {
        vi.useFakeTimers();
        const idle: Fake[] = [];
        const p = pool(5, r => idle.push(r));
        const [a, b, c] = [ws("a"), ws("b"), ws("c")];
        p.park(a);
        p.park(b);
        p.park(c);
        expect(p.removeWhere(r => r === b)).toEqual([b]);
        expect(p.drain()).toEqual([a, c]);
        expect(p.size).toBe(0);
        vi.advanceTimersByTime(IDLE_TTL_MS * 2);
        expect(idle).toEqual([]);
    });

    it("NREKI_MAX_WORKSPACES: a whole number from 1 to 10, else 3", () => {
        expect(MAX_WARM_WORKSPACES).toBe(3);
        expect(IDLE_TTL_MS).toBe(10 * 60_000);
        expect(maxWorkspaces({})).toBe(3);
        expect(maxWorkspaces({ NREKI_MAX_WORKSPACES: "1" })).toBe(1);
        expect(maxWorkspaces({ NREKI_MAX_WORKSPACES: " 5 " })).toBe(5);
        expect(maxWorkspaces({ NREKI_MAX_WORKSPACES: "10" })).toBe(10);
        for (const bad of ["0", "11", "-1", "2.5", "abc", "", "1e1"]) {
            expect(maxWorkspaces({ NREKI_MAX_WORKSPACES: bad })).toBe(3);
        }
    });
});

describe("CognitiveEnforcer.adoptClientSession: a workspace back from the pool after a /clear elsewhere", () => {
    it("drops the old session's read passports once, and only for a new session id", () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-m5-adopt-"));
        try {
            const file = path.join(dir, "big.ts");
            fs.writeFileSync(file, Array.from({ length: 300 }, (_, i) => `export function f${i}(): number { return ${i}; }`).join("\n") + "\n");
            const enforcer = new CognitiveEnforcer(dir, "new-session");
            enforcer.configureNativeReads({ launchSession: "session-m5-pool-0001" });
            enforcer.bindToolUse(undefined, "claude-code");
            expect(enforcer.activeClientSession()).toBe("session-m5-pool-0001");

            enforcer.registerRawRead(file);
            const edit = { path: "big.ts", symbol: "f1" };
            expect(enforcer.evaluate("nreki_code", "edit", edit).blocked).toBe(false);

            expect(enforcer.adoptClientSession("session-m5-pool-0001")).toBe(false);
            expect(enforcer.adoptClientSession(null)).toBe(false);
            expect(enforcer.adoptClientSession("bad id!")).toBe(false);
            expect(enforcer.evaluate("nreki_code", "edit", edit).blocked).toBe(false);

            expect(enforcer.adoptClientSession("session-m5-pool-0002")).toBe(true);
            expect(enforcer.activeClientSession()).toBe("session-m5-pool-0002");
            expect(enforcer.evaluate("nreki_code", "edit", edit).blocked).toBe(true);
            expect(enforcer.adoptClientSession("session-m5-pool-0002")).toBe(false);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });
});
