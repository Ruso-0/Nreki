/**
 * circuit-breaker.test.ts - Tests for infinite loop detection.
 *
 * Covers:
 * - Same error 3x → trips
 * - Different errors → does NOT trip
 * - Edits of one file that get nowhere (refused 5x, same change 3x) → trips; edits that go in → do NOT
 * - Write→test→fail pattern 3x → trips
 * - Reset clears state
 * - Stats returns correct counts
 * - History ring buffer caps at 50
 * - Error hashing and detection
 */

import { describe, it, expect, beforeEach, vi } from "vitest";
import path from "path";
import {
    CircuitBreaker,
    hashError,
    containsError,
} from "../src/circuit-breaker.js";

// ─── Error Hashing ──────────────────────────────────────────────────

describe("hashError", () => {
    it("should produce a 16-char hex hash", () => {
        const hash = hashError("TypeError: Cannot read property 'foo'");
        expect(hash).toMatch(/^[a-f0-9]{16}$/);
    });

    it("should produce the same hash for errors differing only in line numbers", () => {
        const a = hashError("Error at src/foo.ts:42:10 - something broke");
        const b = hashError("Error at src/foo.ts:99:3 - something broke");
        expect(a).toBe(b);
    });

    it("should produce different hashes for genuinely different errors", () => {
        const a = hashError("TypeError: Cannot read property 'foo'");
        const b = hashError("ReferenceError: bar is not defined");
        expect(a).not.toBe(b);
    });

    it("should normalize ANSI codes", () => {
        const plain = hashError("Error: something failed");
        const ansi = hashError("\x1b[31mError: something failed\x1b[0m");
        expect(plain).toBe(ansi);
    });

    it("should normalize memory addresses", () => {
        const a = hashError("Segfault at 0xDEADBEEF");
        const b = hashError("Segfault at 0x12345678");
        expect(a).toBe(b);
    });

    it("should normalize ISO timestamps", () => {
        const a = hashError("Error at 2024-01-01T12:00:00.000Z: connection failed");
        const b = hashError("Error at 2026-03-10T15:42:33.789Z: connection failed");
        expect(a).toBe(b);
    });
});

// ─── Error Detection ────────────────────────────────────────────────

describe("containsError", () => {
    it("should detect TypeScript errors", () => {
        expect(containsError("error TS2345: Argument of type...")).toBe(true);
    });

    it("should detect Node errors", () => {
        expect(containsError("TypeError: Cannot read properties of undefined")).toBe(true);
    });

    it("should detect npm errors", () => {
        expect(containsError("npm ERR! code ELIFECYCLE")).toBe(true);
    });

    it("should detect test failures", () => {
        expect(containsError("FAIL tests/foo.test.ts")).toBe(true);
    });

    it("should detect build failures", () => {
        expect(containsError("Build failed with 3 errors")).toBe(true);
    });

    it("should NOT detect clean output", () => {
        expect(containsError("All tests passed\n214 tests, 0 failures")).toBe(false);
    });

    it("should NOT detect normal log output", () => {
        expect(containsError("Server started on port 3000\nReady")).toBe(false);
    });
});

// ─── Circuit Breaker ────────────────────────────────────────────────

describe("CircuitBreaker", () => {
    let cb: CircuitBreaker;

    beforeEach(() => {
        cb = new CircuitBreaker();
    });

    // ── Pattern 1: Same error repeated ──

    describe("Pattern 1: same error repeated", () => {
        it("should trip after 3 identical errors", () => {
            const error = "TypeError: Cannot read property 'foo' of undefined";

            const r1 = cb.recordToolCall("bash", error, "src/auth.ts");
            expect(r1.tripped).toBe(false);

            const r2 = cb.recordToolCall("bash", error, "src/auth.ts");
            expect(r2.tripped).toBe(false);

            const r3 = cb.recordToolCall("bash", error, "src/auth.ts");
            expect(r3.tripped).toBe(true);
            expect(r3.reason).toContain("Same error repeated");
            expect(r3.reason).toContain("src/auth.ts");
            expect(r3.reason).toContain("ask the human");
        });

        it("should NOT trip with 3 different errors", () => {
            cb.recordToolCall("bash", "TypeError: foo is undefined");
            cb.recordToolCall("bash", "ReferenceError: bar is not defined");
            const r = cb.recordToolCall("bash", "SyntaxError: unexpected token");
            expect(r.tripped).toBe(false);
        });

        it("should trip even when same error has different line numbers", () => {
            cb.recordToolCall("bash", "TypeError: Cannot read 'x' at file.ts:10:5");
            cb.recordToolCall("bash", "TypeError: Cannot read 'x' at file.ts:20:8");
            const r = cb.recordToolCall("bash", "TypeError: Cannot read 'x' at file.ts:35:2");
            expect(r.tripped).toBe(true);
        });
    });

    // ── Pattern 2: Edits of one file that get nowhere ──

    describe("Pattern 2: edits of one file that get nowhere", () => {
        const FILE = "src/utils.ts";
        const edit = (change: string, file = FILE) => cb.recordToolCall("nreki_code:edit", "", file, "format", false, change);
        const refused = (error: string, file = FILE) => cb.recordToolCall("nreki_code:batch_edit", error, file, "format", true, "try");
        const read = (file = FILE) => cb.recordToolCall("nreki_code:read", "", file);
        const undo = () => cb.recordToolCall("nreki_code:undo", "", FILE);

        it("lets in twenty edits in a row that each change something new", () => {
            for (let i = 0; i < 20; i++) expect(edit(`change ${i}`).tripped).toBe(false);
            expect(cb.getState().escalationLevel).toBe(0);
            expect(cb.getStats()).toMatchObject({ loopsDetected: 0, estimatedTokensSaved: 0 });
        });

        it("trips at the fifth refused edit, with a read and another error each time", () => {
            // The read clears the count of Pattern 4, and Pattern 1 never sees the same error twice.
            for (const name of ["a", "b", "c", "d"]) {
                expect(refused(`Cannot find name '${name}'`).tripped).toBe(false);
                read();
            }
            const fifth = refused("Cannot find name 'e'");
            expect(fifth.tripped).toBe(true);
            expect(fifth.reason).toMatch(/^5 edits of .*src\/utils\.ts were refused in the last 15 calls/);
            expect(fifth.reason).toContain("ask the human");
        });

        it("does not add the edits that went in to the refused ones", () => {
            for (const name of ["a", "b", "c", "d"]) {
                expect(refused(`Cannot find name '${name}'`).tripped).toBe(false);
                expect(edit(`change ${name}`).tripped).toBe(false);
            }
        });

        it("trips the third time that the same change is made", () => {
            for (const change of ["new", "old", "new", "old"]) expect(edit(change).tripped).toBe(false);
            const third = edit("new");
            expect(third.tripped).toBe(true);
            expect(third.reason).toMatch(/^The same change was made 3 times in .*src\/utils\.ts in the last 15 calls/);
        });

        it("trips the same when each time it is taken out with undo", () => {
            for (let i = 0; i < 2; i++) {
                expect(edit("attempt").tripped).toBe(false);
                expect(undo().tripped).toBe(false);
            }
            expect(edit("attempt").tripped).toBe(true);
        });

        it("counts a change as made only when it went in", () => {
            refused("Cannot find name 'a'");
            refused("Cannot find name 'b'");
            expect(edit("try").tripped).toBe(false);
        });

        it.each(["by hand", "with undo"])("lets a test be checked by breaking the code and putting it back %s", how => {
            for (let i = 0; i < 7; i++) {
                expect(edit(`break guard ${i}`).tripped).toBe(false);
                expect((how === "with undo" ? undo() : edit(`put guard ${i} back`)).tripped).toBe(false);
            }
        });

        it("counts each file on its own", () => {
            for (const name of ["a", "b", "c", "d"]) {
                for (const file of ["src/a.ts", "src/b.ts"]) {
                    expect(refused(`Cannot find ${file} '${name}'`, file).tripped).toBe(false);
                    read(file);
                }
            }
        });

        it.each([[10, true], [11, false]])("looks at the last 15 calls: with %i others in between, trips = %s", (others, trips) => {
            for (const name of ["a", "b"]) {
                refused(`Cannot find name '${name}'`);
                refused(`Cannot find type '${name}'`);
                read();
            }
            for (let i = 2; i < others; i++) read("src/other.ts");
            expect(refused("Cannot find name 'c'").tripped).toBe(trips);
        });

        it("counts refused edits, not failed reads of the file", () => {
            for (const name of ["a", "b", "c", "d"]) {
                cb.recordToolCall("nreki_code:read", `Cannot read '${name}'`, FILE, undefined, true);
                expect(refused(`Cannot find name '${name}'`).tripped).toBe(false);
                read();
            }
        });

        it("does not mix up edits whose change is not known", () => {
            for (let i = 0; i < 20; i++) expect(cb.recordToolCall("nreki_code:edit", "", FILE).tripped).toBe(false);
        });
    });

    // ── Pattern 3: Write→Test→Fail cycle ──

    describe("Pattern 3: write→test→fail cycle", () => {
        it("should trip after 3 write→test→fail cycles", () => {
            // Use different errors each cycle so Pattern 1 doesn't trigger first
            for (let i = 0; i < 3; i++) {
                cb.recordToolCall("nreki_code:edit", "ok", `src/file${i}.ts`);
                cb.recordToolCall("bash", "running tests...");
                cb.recordToolCall("bash", `FAIL tests/auth.test.ts\nTypeError: variant ${i}`);
            }

            const state = cb.getState();
            expect(state.tripped).toBe(true);
            expect(state.tripReason).toContain("cycle detected");
        });

        it("should NOT trip with successful test runs between writes", () => {
            // Use different files so Pattern 2 doesn't trigger
            for (let i = 0; i < 5; i++) {
                cb.recordToolCall("nreki_code:edit", "ok", `src/module${i}.ts`);
                cb.recordToolCall("bash", "All tests passed. 214 tests, 0 failures");
            }
            const state = cb.getState();
            expect(state.tripped).toBe(false);
        });
    });

    // ── Reset ──

    describe("reset", () => {
        it("should clear tripped state", () => {
            const error = "TypeError: same error";
            cb.recordToolCall("bash", error);
            cb.recordToolCall("bash", error);
            cb.recordToolCall("bash", error);

            expect(cb.getState().tripped).toBe(true);

            cb.reset();

            expect(cb.getState().tripped).toBe(false);
            expect(cb.getState().tripReason).toBe(null);
            expect(cb.getState().consecutiveFailures).toBe(0);
        });

        it("should allow recording new calls after reset", () => {
            const error = "TypeError: same error";
            cb.recordToolCall("bash", error);
            cb.recordToolCall("bash", error);
            cb.recordToolCall("bash", error);

            cb.reset();

            // Should be able to record without immediately tripping
            const r = cb.recordToolCall("bash", "All tests passed");
            expect(r.tripped).toBe(false);
        });
    });

    // ── Stats ──

    describe("getStats", () => {
        it("should track total tool calls", () => {
            cb.recordToolCall("bash", "ok");
            cb.recordToolCall("write", "ok", "src/foo.ts");
            cb.recordToolCall("bash", "ok");

            const stats = cb.getStats();
            expect(stats.totalToolCalls).toBe(3);
        });

        it("should track loops detected", () => {
            const error = "TypeError: same error";
            cb.recordToolCall("bash", error);
            cb.recordToolCall("bash", error);
            cb.recordToolCall("bash", error);

            const stats = cb.getStats();
            expect(stats.loopsDetected).toBe(1);
        });

        it("should estimate tokens saved when loop is detected", () => {
            const error = "TypeError: same error";
            cb.recordToolCall("bash", error);
            cb.recordToolCall("bash", error);
            cb.recordToolCall("bash", error);

            const stats = cb.getStats();
            expect(stats.estimatedTokensSaved).toBeGreaterThan(0);
        });

        it("should have a session start time", () => {
            const stats = cb.getStats();
            expect(stats.sessionStartTime).toBeLessThanOrEqual(Date.now());
            expect(stats.sessionStartTime).toBeGreaterThan(Date.now() - 60_000);
        });
    });

    // ── Ring Buffer ──

    describe("history ring buffer", () => {
        it("should not grow beyond 50 entries", () => {
            for (let i = 0; i < 80; i++) {
                cb.recordToolCall("bash", `output ${i}`);
            }

            expect(cb.getHistoryLength()).toBe(50);
        });

        it("should keep the most recent entries", () => {
            for (let i = 0; i < 60; i++) {
                cb.recordToolCall("bash", `output ${i}`);
            }

            const state = cb.getState();
            expect(state.history.length).toBe(50);
            // Total calls tracked in stats should still be 60
            expect(cb.getStats().totalToolCalls).toBe(60);
        });
    });

    // ── Consecutive Failures ──

    describe("consecutive failures tracking", () => {
        it("should count consecutive failures", () => {
            cb.recordToolCall("bash", "TypeError: foo");
            cb.recordToolCall("bash", "ReferenceError: bar");
            expect(cb.getState().consecutiveFailures).toBe(2);
        });

        it("should reset consecutive count on success", () => {
            cb.recordToolCall("bash", "TypeError: foo");
            cb.recordToolCall("bash", "TypeError: bar");
            cb.recordToolCall("bash", "All tests passed");
            expect(cb.getState().consecutiveFailures).toBe(0);
        });
    });

    // ── Stay tripped ──

    describe("tripped state persistence", () => {
        it("should stay tripped on subsequent checks", () => {
            const error = "TypeError: same error";
            cb.recordToolCall("bash", error);
            cb.recordToolCall("bash", error);
            cb.recordToolCall("bash", error);

            // Further calls should still return tripped
            const r = cb.recordToolCall("bash", "some other thing");
            expect(r.tripped).toBe(true);
        });
    });

    // ── v2.2: Normalized error detection ──

    describe("normalized error detection", () => {
        it("detects same error with different memory addresses", () => {
            cb.recordToolCall("bash", "TypeError: Segfault at 0x1234");
            cb.recordToolCall("bash", "TypeError: Segfault at 0xABCD");
            const result = cb.recordToolCall("bash", "TypeError: Segfault at 0x9999");
            expect(result.tripped).toBe(true);
        });

        it("detects same error with different ISO timestamps", () => {
            cb.recordToolCall("bash", "TypeError: failed at 2024-01-01T12:00:00Z: timeout");
            cb.recordToolCall("bash", "TypeError: failed at 2026-03-10T15:42:33Z: timeout");
            const result = cb.recordToolCall("bash", "TypeError: failed at 2026-06-01T00:00:00Z: timeout");
            expect(result.tripped).toBe(true);
        });
    });

    // ── v2.2: TTL eviction ──

    describe("TTL eviction", () => {
        it("cleans up old entries after 5 minutes", () => {
            // The previous version never aged anything (it recorded 3 fresh
            // errors and expected a trip), so it could not fail on a TTL bug.
            vi.useFakeTimers();
            try {
                const cb2 = new CircuitBreaker();
                cb2.recordToolCall("bash", "TypeError: stale error");
                cb2.recordToolCall("bash", "TypeError: stale error");
                vi.advanceTimersByTime(301_000); // past HISTORY_TTL_MS (300 s)

                expect(cb2.recordToolCall("bash", "TypeError: stale error").tripped).toBe(false); // 2 old ones expired
                expect(cb2.recordToolCall("bash", "TypeError: stale error").tripped).toBe(false); // 2 fresh
                expect(cb2.recordToolCall("bash", "TypeError: stale error").tripped).toBe(true);  // 3 fresh → loop
            } finally {
                vi.useRealTimers();
            }
        });
    });

    describe("Escalation Levels", () => {
        it("first trip should set escalation level to 1", () => {
            const cb = new CircuitBreaker();
            for (let i = 0; i < 3; i++) {
                cb.recordToolCall("nreki_code:edit", "TypeError: x is not defined", "src/foo.ts", "myFunction");
            }
            const state = cb.getState();
            expect(state.escalationLevel).toBe(1);
            expect(state.lastTrippedFile).toBe(path.resolve(process.cwd(), "src/foo.ts").replace(/\\/g, "/"));
            expect(state.lastTrippedSymbol).toBe("myFunction");
        });

        it("second trip after soft reset escalates to level 2", () => {
            const cb = new CircuitBreaker();
            for (let i = 0; i < 3; i++) {
                cb.recordToolCall("nreki_code:edit", "TypeError: x is not defined", "src/foo.ts");
            }
            expect(cb.getState().escalationLevel).toBe(1);
            cb.softReset();

            for (let i = 0; i < 3; i++) {
                cb.recordToolCall("nreki_code:edit", "SyntaxError: unexpected token", "src/foo.ts");
            }
            expect(cb.getState().escalationLevel).toBe(2);
        });

        it("third trip caps at level 3 (MAX_ESCALATION_LEVEL)", () => {
            const cb = new CircuitBreaker();
            const errors = ["TypeError: fail A", "TypeError: fail B", "TypeError: fail C", "TypeError: fail D"];
            for (let round = 0; round < 4; round++) {
                for (let i = 0; i < 3; i++) {
                    cb.recordToolCall("nreki_code:edit", errors[round], "src/foo.ts");
                }
                if (round < 3) cb.softReset();
            }
            expect(cb.getState().escalationLevel).toBe(3);
        });

        it("full reset clears escalation level to 0", () => {
            const cb = new CircuitBreaker();
            for (let i = 0; i < 3; i++) {
                cb.recordToolCall("nreki_code:edit", "TypeError: fail", "src/foo.ts");
            }
            expect(cb.getState().escalationLevel).toBe(1);
            cb.reset();
            expect(cb.getState().escalationLevel).toBe(0);
            expect(cb.getState().lastTrippedFile).toBeNull();
            expect(cb.getState().lastTrippedSymbol).toBeNull();
            expect(cb.getState().lastErrorPattern).toBeNull();
        });

        it("soft reset preserves escalation level", () => {
            const cb = new CircuitBreaker();
            for (let i = 0; i < 3; i++) {
                cb.recordToolCall("nreki_code:edit", "TypeError: fail", "src/foo.ts");
            }
            cb.softReset();
            expect(cb.getState().escalationLevel).toBe(1);
            expect(cb.getState().tripped).toBe(false);
        });

        it("symbolName is stored in ToolCallRecord", () => {
            const cb = new CircuitBreaker();
            cb.recordToolCall("nreki_code:edit", "", "src/foo.ts", "validateToken");
            const state = cb.getState();
            expect(state.history[0].symbolName).toBe("validateToken");
        });

        it("LoopCheckResult includes correct level on trip", () => {
            const cb = new CircuitBreaker();
            let result;
            for (let i = 0; i < 3; i++) {
                result = cb.recordToolCall("nreki_code:edit", "TypeError: fail", "src/foo.ts");
            }
            expect(result!.tripped).toBe(true);
            expect(result!.level).toBe(1);
        });

        it("LoopCheckResult level is 0 when not tripped", () => {
            const cb = new CircuitBreaker();
            const result = cb.recordToolCall("nreki_code:edit", "", "src/foo.ts");
            expect(result.tripped).toBe(false);
            expect(result.level).toBe(0);
        });

        it("lastErrorPattern captures the trip reason", () => {
            const cb = new CircuitBreaker();
            for (let i = 0; i < 3; i++) {
                cb.recordToolCall("nreki_code:edit", "TypeError: x is not defined", "src/foo.ts");
            }
            const state = cb.getState();
            expect(state.lastErrorPattern).toContain("Same error repeated");
        });

        it("redirectsIssued increments on each trip", () => {
            const cb = new CircuitBreaker();
            for (let i = 0; i < 3; i++) {
                cb.recordToolCall("nreki_code:edit", "TypeError: fail", "src/foo.ts");
            }
            expect(cb.getStats().redirectsIssued).toBe(1);
            cb.softReset();
            for (let i = 0; i < 3; i++) {
                cb.recordToolCall("nreki_code:edit", "SyntaxError: fail", "src/foo.ts");
            }
            expect(cb.getStats().redirectsIssued).toBe(2);
        });

        it("redirectsSuccessful increments on success after escalation", () => {
            const cb = new CircuitBreaker();
            for (let i = 0; i < 3; i++) {
                cb.recordToolCall("nreki_code:edit", "TypeError: fail", "src/foo.ts");
            }
            cb.softReset();
            // Success on next call while escalationLevel > 0
            cb.recordToolCall("nreki_code:edit", "", "src/foo.ts");
            expect(cb.getStats().redirectsSuccessful).toBe(1);
        });
    });
});
