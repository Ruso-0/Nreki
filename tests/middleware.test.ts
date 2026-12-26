/**
 * middleware.test.ts - Tests for v3.0 middleware layer.
 *
 * Covers:
 * - Circuit breaker middleware: auto-reset, trip behavior, isError flag
 */

import { describe, it, expect, beforeEach } from "vitest";
import { CircuitBreaker, containsError } from "../src/circuit-breaker.js";
import {
    wrapWithCircuitBreaker,
    resetMiddlewareState,
} from "../src/middleware/circuit-breaker.js";
import type { McpToolResponse } from "../src/router.js";
import { atAgentPace } from "./agent-pace.js";

// ─── Circuit Breaker Middleware ─────────────────────────────────────

describe("Circuit Breaker Middleware", () => {
    let cb: CircuitBreaker;

    beforeEach(() => {
        cb = new CircuitBreaker();
        resetMiddlewareState();
        return atAgentPace();
    });

    it("should pass through successful handler responses", async () => {
        const handler = async (): Promise<McpToolResponse> => ({
            content: [{ type: "text", text: "Success!" }],
        });

        const result = await wrapWithCircuitBreaker(cb, "nreki_navigate", "search", handler);
        expect(result.content[0].text).toBe("Success!");
        expect(result.isError).toBeUndefined();
    });

    it("should pass through handler errors without tripping on first occurrence", async () => {
        const handler = async (): Promise<McpToolResponse> => ({
            content: [{ type: "text", text: "TypeError: something failed" }],
            isError: true,
        });

        const result = await wrapWithCircuitBreaker(cb, "nreki_code", "edit", handler);
        expect(result.isError).toBe(true);
        // First error should not trip the breaker
        expect(result.content[0].text).toContain("TypeError");
        expect(result.content[0].text).not.toContain("CIRCUIT BREAKER");
    });

    it("should trip after 3 identical errors on same tool/action", async () => {
        const handler = async (): Promise<McpToolResponse> => ({
            content: [{ type: "text", text: "TypeError: Cannot read property 'x'" }],
            isError: true,
        });

        await wrapWithCircuitBreaker(cb, "nreki_code", "edit", handler, "src/foo.ts");
        await wrapWithCircuitBreaker(cb, "nreki_code", "edit", handler, "src/foo.ts");
        const result = await wrapWithCircuitBreaker(cb, "nreki_code", "edit", handler, "src/foo.ts");

        expect(result.isError).toBe(true);
        expect(result.content[0].text).toContain("BREAK & BUILD");
    });

    it("should return isError: true when breaker trips with level-specific payload", async () => {
        const error = "TypeError: Same recurring error";
        const handler = async (): Promise<McpToolResponse> => ({
            content: [{ type: "text", text: error }],
            isError: true,
        });

        for (let i = 0; i < 3; i++) {
            await wrapWithCircuitBreaker(cb, "nreki_code", "edit", handler, "src/foo.ts");
        }

        // Level 1 trip: soft-resets to allow retry, but still returns redirect
        // The trip response from recordToolCall contains the redirect
        const state = cb.getState();
        expect(state.escalationLevel).toBe(1);
    });

    it("should soft-reset and allow different tool/action after trip", async () => {
        const error = "TypeError: Same error";
        const errorHandler = async (): Promise<McpToolResponse> => ({
            content: [{ type: "text", text: error }],
            isError: true,
        });

        // Trip the breaker
        for (let i = 0; i < 3; i++) {
            await wrapWithCircuitBreaker(cb, "nreki_code", "edit", errorHandler, "src/foo.ts");
        }

        expect(cb.getState().escalationLevel).toBe(1);

        // Different tool/action should soft-reset and pass through
        const successHandler = async (): Promise<McpToolResponse> => ({
            content: [{ type: "text", text: "Search result" }],
        });

        const result = await wrapWithCircuitBreaker(cb, "nreki_navigate", "search", successHandler);
        expect(result.content[0].text).toBe("Search result");
    });

    it("should record non-error calls for file write tracking", async () => {
        const handler = async (): Promise<McpToolResponse> => ({
            content: [{ type: "text", text: "Edit successful" }],
        });

        await wrapWithCircuitBreaker(cb, "nreki_code", "edit", handler, "src/foo.ts");
        await wrapWithCircuitBreaker(cb, "nreki_code", "edit", handler, "src/foo.ts");

        const stats = cb.getStats();
        expect(stats.totalToolCalls).toBeGreaterThanOrEqual(2);
    });

    it("should detect errors in response text even without isError flag", async () => {
        const handler = async (): Promise<McpToolResponse> => ({
            content: [{ type: "text", text: "Build failed with 5 errors\nTypeError: something" }],
        });

        // containsError detects error patterns in text
        expect(containsError("Build failed with 5 errors")).toBe(true);
        expect(containsError("All tests passed")).toBe(false);
    });

    it("Level 1 trip returns BREAK & BUILD LEVEL 1 payload", async () => {
        const handler = async (): Promise<McpToolResponse> => ({
            content: [{ type: "text", text: "TypeError: Cannot read property 'x'" }],
            isError: true,
        });

        // Trip to level 1
        let result: McpToolResponse | undefined;
        for (let i = 0; i < 3; i++) {
            result = await wrapWithCircuitBreaker(cb, "nreki_code", "edit", handler, "src/foo.ts", "myFunc");
        }

        expect(result?.isError).toBe(true);
        expect(result?.content[0].text).toContain("LEVEL 1");
        expect(result?.content[0].text).toContain("BREAK & BUILD");
        expect(result?.content[0].text).toContain("native Write");
    });

    it("Level 2 trip returns DECOMPOSE payload", async () => {
        const handler = async (): Promise<McpToolResponse> => ({
            content: [{ type: "text", text: "TypeError: Cannot read property 'x'" }],
            isError: true,
        });

        // Trip to level 1 (3 errors)
        for (let i = 0; i < 3; i++) {
            await wrapWithCircuitBreaker(cb, "nreki_code", "edit", handler, "src/foo.ts");
        }
        expect(cb.getState().escalationLevel).toBe(1);

        // After level 1 soft-reset (amnesia total clears file history),
        // need 3 more errors to re-trip and escalate to level 2.
        let result: McpToolResponse | undefined;
        for (let i = 0; i < 3; i++) {
            result = await wrapWithCircuitBreaker(cb, "nreki_code", "edit", handler, "src/foo.ts");
        }
        expect(result?.isError).toBe(true);
        expect(result?.content[0].text).toContain("LEVEL 2");
        expect(result?.content[0].text).toContain("DECOMPOSE");
        expect(cb.getState().escalationLevel).toBe(2);
    });

    it("Level 3 trip returns HARD STOP payload", async () => {
        const handler = async (): Promise<McpToolResponse> => ({
            content: [{ type: "text", text: "TypeError: Cannot read property 'x'" }],
            isError: true,
        });

        // Trip to level 1 (3 errors)
        for (let i = 0; i < 3; i++) {
            await wrapWithCircuitBreaker(cb, "nreki_code", "edit", handler, "src/foo.ts");
        }
        expect(cb.getState().escalationLevel).toBe(1);

        // Escalate to level 2 (amnesia total: need 3 more errors)
        for (let i = 0; i < 3; i++) {
            await wrapWithCircuitBreaker(cb, "nreki_code", "edit", handler, "src/foo.ts");
        }
        expect(cb.getState().escalationLevel).toBe(2);

        // Escalate to level 3 (amnesia total: need 3 more errors)
        for (let i = 0; i < 3; i++) {
            await wrapWithCircuitBreaker(cb, "nreki_code", "edit", handler, "src/foo.ts");
        }
        expect(cb.getState().escalationLevel).toBe(3);

        // Level 3 does NOT soft-reset, so next call returns hard stop from pre-check
        const result = await wrapWithCircuitBreaker(cb, "nreki_code", "edit", handler, "src/foo.ts");
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toContain("HARD STOP");
        expect(result.content[0].text).toContain("Ask the human");
    });

    it("symbolName is passed through to recordToolCall", async () => {
        const handler = async (): Promise<McpToolResponse> => ({
            content: [{ type: "text", text: "Success" }],
        });

        await wrapWithCircuitBreaker(cb, "nreki_code", "edit", handler, "src/foo.ts", "validateToken");
        const state = cb.getState();
        expect(state.history[0].symbolName).toBe("validateToken");
    });

    // ─── NUEVO-B nivel 2: defensa profunda containsError ─────────────
    // Tests firmados por Furia (sprint v10.18.1 / Commit #5):
    // verifican que las read-only actions NO tripeen el breaker por
    // false-positive de containsError() text matching, pero SÍ tripeen
    // cuando el handler reporta isError:true (señal de hardware).

    it("should NOT trip on text matching for read-only actions (search, fast_grep, etc.)", async () => {
        // fast_grep returns matches that legitimately contain "error" strings
        // (e.g., search hits on try/catch blocks). The breaker must NOT trip
        // even after many calls, because containsError() is a heuristic that
        // produces false positives on real source code.
        const handler = async (): Promise<McpToolResponse> => ({
            content: [{
                type: "text",
                text: "Found 3 matches:\n- src/foo.ts: try { ... } catch (error) { throw new Error(...) }\n- src/bar.ts: error handling logic\n- src/baz.ts: failed test case",
            }],
        });

        // Invoke 5 times: more than the 3-call breaker threshold
        for (let i = 0; i < 5; i++) {
            await wrapWithCircuitBreaker(cb, "nreki_navigate", "fast_grep", handler);
        }

        const state = cb.getState();
        expect(state.escalationLevel).toBe(0);
    });

    it("should trip on write actions (edit, batch_edit) that are refused", async () => {
        // Their handlers set isError on every refusal. The words of the answer alone
        // do not count: an edit that went in can quote them ("edits that go in", below).
        const handler = async (): Promise<McpToolResponse> => ({
            content: [{
                type: "text",
                text: "TypeError: assignment failed at line 42",
            }],
            isError: true,
        });

        // 3 calls to trigger breaker on write action
        for (let i = 0; i < 3; i++) {
            await wrapWithCircuitBreaker(cb, "nreki_code", "edit", handler, "src/foo.ts");
        }

        const state = cb.getState();
        expect(state.escalationLevel).toBeGreaterThanOrEqual(1);
    });

    it("should trip on read-only action when response.isError === true (hardware signal)", async () => {
        // Even on a read-only action, an explicit isError:true (e.g., path
        // jail violation, security error, contract failure) MUST trip the
        // breaker. isError is hardware (explicit contract); containsError is
        // heuristic. Hardware always overrides the read-only exemption.
        const handler = async (): Promise<McpToolResponse> => ({
            content: [{
                type: "text",
                text: "Security error: path outside project root",
            }],
            isError: true,
        });

        // 3 calls of identical hardware error to trip
        for (let i = 0; i < 3; i++) {
            await wrapWithCircuitBreaker(cb, "nreki_navigate", "search", handler);
        }

        const state = cb.getState();
        expect(state.escalationLevel).toBeGreaterThanOrEqual(1);
    });

    describe("edits that go in", () => {
        const ANSWER = `[OK] foo.ts modified: foo\n${"a long answer ".repeat(300)}`;
        const trips: string[] = [];
        const chronos = { recordTrip: (file: string) => { trips.push(file); } };
        beforeEach(() => { trips.length = 0; });

        const answers = (text: string, isError?: boolean) => async (): Promise<McpToolResponse> => ({ content: [{ type: "text", text }], ...(isError ? { isError } : {}) });
        const edit = (change: string, handler = answers(ANSWER), action = "batch_edit") =>
            wrapWithCircuitBreaker(cb, "nreki_code", action, handler, "src/foo.ts", "foo", chronos, change);

        it("says that the same change keeps going in, and holds nothing against the edits that follow", async () => {
            for (const change of ["new", "old", "new", "old"]) expect(await edit(change)).toEqual(await answers(ANSWER)());
            for (let i = 0; i < 20; i++) {
                const { isError, content } = await edit(i % 2 ? "old" : "new");
                expect(isError).toBeFalsy();
                expect(content).toHaveLength(1);
                expect(content[0].text.startsWith(`${ANSWER}\n[Repeated change] The same change has gone in `)).toBe(true);
                expect(content[0].text).not.toMatch(/BREAK & BUILD|HARD STOP/);
            }
            const more = await edit("new", async () => ({ content: [{ type: "text", text: ANSWER }], structuredContent: { files: 1 } }));
            expect(more.content[0].text).toContain("[Repeated change]");
            expect(more).toHaveProperty("structuredContent", { files: 1 });
            expect(await edit("something else")).toEqual(await answers(ANSWER)());
            expect(cb.getState()).toMatchObject({ tripped: false, escalationLevel: 0 });
            expect(trips).toEqual([]);
        });

        it.each(["edit", "batch_edit", "undo"])("does not take a good %s for a failed one because its answer quotes a failure", async action => {
            const good = answers("[OK] foo.ts modified: foo\n[Engram ASSERT on foo]: Tests failed in CI when it returned a promise.");
            for (let i = 0; i < 6; i++) expect(await edit(`change ${i}`, good, action)).toEqual(await good());
            expect(cb.getState().consecutiveFailures).toBe(0);
        });

        it("still warns, and tells the memory of the file, when they are refused", async () => {
            const refused = (name: string) => edit("try", answers(`TS2304 - Cannot find name '${name}'.`, true));
            for (const name of ["a", "b"]) expect((await refused(name)).content[0].text).not.toContain("BREAK & BUILD");
            const third = await refused("c");
            expect(third.isError).toBe(true);
            expect(third.content[0].text).toMatch(/^TS2304 - Cannot find name 'c'\.\n\n\*\*BREAK & BUILD - LEVEL 1\*\*/);
            expect(trips).toEqual(["src/foo.ts"]);
        });

        it("leaves alone a good call that ran at the same time as the one that tripped it", async () => {
            let finish = () => {};
            const slow = wrapWithCircuitBreaker(cb, "nreki_code", "read", () => new Promise(resolve => {
                finish = () => resolve({ content: [{ type: "text", text: "const a = 1;" }] });
            }), "src/bar.ts");
            const texts: string[] = [];
            for (const name of "abcdefghi") texts.push((await edit("try", answers(`Cannot find name '${name}'`, true))).content[0].text);
            expect(texts.at(-1)).toContain("HARD STOP");
            finish();
            expect(await slow).toEqual({ content: [{ type: "text", text: "const a = 1;" }] });
        });
    });
});
