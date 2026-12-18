import { describe, expect, it, vi } from "vitest";
import { CircuitBreaker } from "../src/circuit-breaker.js";
import { recordTerminalResponse, wrapWithCircuitBreaker } from "../src/middleware/circuit-breaker.js";
import { filterTerminalOutput } from "../src/terminal-filter.js";

describe("terminal recovery", () => {
    it.each([
        "npm error code ELIFECYCLE",
        'Traceback (most recent call last):\n  File "example.py", line 3\n    return 1 / x\nZeroDivisionError: division by zero',
    ])("a successful run cannot repeat the previous pathless trip (case %#)", async output => {
        const cb = new CircuitBreaker();
        const run = (log: string) => {
            const { firstError, failureFile } = filterTerminalOutput(log).error_summary;
            return wrapWithCircuitBreaker(cb, "nreki_code", "filter_output", async () =>
                recordTerminalResponse(cb, log, firstError, failureFile));
        };
        cb.recordToolCall("nreki_code:edit", "TypeError: unrelated", "keep.ts");
        for (const level of [1, 2]) {
            expect((await run(output)).isError).toBeFalsy();
            expect((await run(output)).isError).toBeFalsy();
            expect((await run(output)).isError).toBe(true);
            expect((await run("all tests passed")).isError).toBeFalsy();
            expect(cb.getState().tripped).toBe(false);
            expect(cb.getState().escalationLevel).toBe(level);
        }
        expect([...cb.getState().perFileFailures.values()]).toEqual([1]);
    });

    it("counts only live attempts when a file recurs after partial expiry", () => {
        vi.useFakeTimers();
        try {
            const cb = new CircuitBreaker();
            const fail = (id: number) => cb.recordToolCall("nreki_code:filter_output", "failure " + id, "run.ts", undefined, true);
            fail(1);
            vi.advanceTimersByTime(120_000);
            fail(2);
            vi.advanceTimersByTime(181_000);
            expect(fail(3).tripped).toBe(false);
            expect([...cb.getState().perFileFailures.values()]).toEqual([2]);
            expect(fail(4).tripped).toBe(true);
        } finally {
            vi.useRealTimers();
        }
    });

    it("a bare Python assertion keeps its frame even between unrelated lines", () => {
        const noise = Array.from({ length: 120 }, (_, i) => "processed invoice " + i);
        const trace = ['  File "/app/cart.py", line 7, in pay', "    assert total > 0", "AssertionError"];
        const log = [...noise.slice(0, 60), "Traceback (most recent call last):", ...trace, ...noise.slice(60)].join("\n");
        const result = filterTerminalOutput(log, 8);
        expect(result.filtered_text).toContain(trace.join("\n"));
        expect(result.filtered_text.split("\n").length).toBeLessThanOrEqual(8);
        expect(result.error_summary.firstError).toBeNull();
    });
});

it("credits only one recovery per issued redirect", () => {
    const cb = new CircuitBreaker();
    for (const round of [1, 2]) {
        for (let i = 0; i < 3; i++) cb.recordToolCall("bash", "TypeError: fail", "app.ts");
        cb.softReset();
        for (let i = 0; i < 10; i++) cb.recordToolCall("bash", "ok");
        expect(cb.getStats()).toMatchObject({ redirectsIssued: round, redirectsSuccessful: round });
    }
});

it("does not credit the next session with the previous session's pending redirect", () => {
    const cb = new CircuitBreaker();
    for (let i = 0; i < 3; i++) cb.recordToolCall("bash", "TypeError: fail", "app.ts");
    cb.reset();
    cb.recordToolCall("bash", "ok");
    expect(cb.getStats()).toMatchObject({ redirectsIssued: 1, redirectsSuccessful: 0 });
});
