import { describe, expect, it, vi } from "vitest";
import { AstSandbox } from "../src/ast-sandbox.js";
import { CircuitBreaker } from "../src/circuit-breaker.js";
import { NrekiEngine } from "../src/engine.js";
import { handleFilterOutput } from "../src/handlers/code/utils.js";
import { wrapWithCircuitBreaker } from "../src/middleware/circuit-breaker.js";
import { TokenMonitor } from "../src/monitor.js";
import { extractErrorSummary, filterTerminalOutput, stripAnsiCodes } from "../src/terminal-filter.js";
import { estimateTokens } from "../src/utils/token-estimator.js";

function fixture() {
    const circuitBreaker = new CircuitBreaker();
    const engine = new NrekiEngine();
    const usage = vi.spyOn(engine, "logUsage").mockImplementation(() => {});
    const deps = { engine, circuitBreaker, sandbox: new AstSandbox(), monitor: new TokenMonitor() };
    const filter = (output: string, max_lines?: number) => wrapWithCircuitBreaker(
        circuitBreaker, "nreki_code", "filter_output",
        () => handleFilterOutput({ action: "filter_output", output, max_lines }, deps),
    );
    return { circuitBreaker, usage, filter };
}

describe("filter_output on the MCP response path", () => {
    it.each(["PASS one.ts", "abc", "\x1b[31mTypeError: wrong value\x1b[0m", " abc".repeat(974)])(
        "never grows clean output, including at a token digit boundary (case %#)", async output => {
            const { filter, usage } = fixture();
            const text = (await filter(output)).content[0].text;
            const clean = stripAnsiCodes(output);
            expect(text).toBe(clean);
            expect(usage).toHaveBeenCalledWith("nreki_filter_output", estimateTokens(clean), estimateTokens(text), 0);
        },
    );

    it("reports the final measured payload and a bounded failure list", async () => {
        const { filter, usage } = fixture();
        const log = Array.from({ length: 500 }, (_, i) =>
            i % 25 === 0 ? `FAIL tests/bug${i}.ts:8 bad` : `PASS tests/ok${i}.ts (45 ms)`,
        ).join("\n");
        const text = (await filter(log)).content[0].text;
        const before = estimateTokens(log);
        const after = estimateTokens(text);
        expect(text).toContain(`${before} → ${after} tokens`);
        expect(text).toContain("(+5 more)");
        expect(text).not.toContain("tests/ok");
        expect(usage).toHaveBeenCalledWith("nreki_filter_output", before, after, before - after);
    });

    it("reserves each failure line before spending the budget on context", async () => {
        const lines = Array.from({ length: 160 }, (_, i) =>
            i < 90 && i % 9 === 0 ? `FAIL tests/unit${i}.ts:1` : `progress ${i}`,
        );
        lines[159] = "FAIL tests/example.ts:75 Expected 8, received 9";
        const log = lines.join("\n");
        const { filter } = fixture();
        const text = (await filter(log)).content[0].text;
        for (const line of lines.filter(line => line.startsWith("FAIL"))) expect(text).toContain(line);
        expect((await filter(log, 1)).content[0].text).toBe(lines[159]);
        expect(filterTerminalOutput(log + "\nnot ok 1 - mobile checkout", 1).filtered_text)
            .toBe("not ok 1 - mobile checkout");
    });

    it("extracts intact file names from test runners and stack frames in diagnostic order", () => {
        const report = extractErrorSummary([
            "PASS tests/aaa.ts", "FAIL tests/z.tsx:23", "FAIL tests/a.jsx",
            "    at go (src/uno.ts:1:2)", "    at foo (node_modules/a.js:1)",
            "    at fn (D:\\My Projects\\web\\ação.js:4:5)", "    at bar (D:\\node_modules\\a.js:4)",
        ].join("\n"));
        expect(report.firstError).toBe("FAIL: tests/z.tsx");
        expect(report.affectedFiles).toEqual(["tests/z.tsx", "tests/a.jsx", "src/uno.ts", "D:\\My Projects\\web\\ação.js"]);
    });

    it("records one diagnostic per call and charges the actual mandatory redirect", async () => {
        const { circuitBreaker, filter, usage } = fixture();
        const output = "PASS src/a.ts\nFAIL src/z.test.ts:1";
        await filter(output);
        const { history } = circuitBreaker.getState();
        expect(history).toHaveLength(1);
        expect(history[0].filePath).toMatch(/src\/z\.test\.ts$/);
        expect(history[0].errorHash).toBeTruthy();
        expect((await filter(output)).isError).toBeFalsy();
        const trip = await filter(output);
        expect(trip.isError).toBe(true);
        expect(trip.content[0].text).toContain("FAIL: src/z.test.ts");
        expect(usage).toHaveBeenLastCalledWith(
            "nreki_filter_output", estimateTokens(output), estimateTokens(trip.content[0].text), 0,
        );
    });

    it("lists the Python call sites without charging unrelated exceptions to a common runner", async () => {
        const { circuitBreaker, filter } = fixture();
        const trace = [
            "Traceback (most recent call last):",
            '  File "tools/runner.py", line 4, in main',
            "    calculate()",
            '  File "src/order total.py", line 12, in calculate',
            "    total = price(value)",
            '  File "/env/lib/python3.12/site-packages/prices.py", line 20, in price',
            "    raise ValueError(reason)",
        ];
        for (const reason of ["bad price", "missing currency", "negative tax"]) {
            const text = [...trace, "ValueError: " + reason].join("\n");
            const summary = extractErrorSummary(text);
            expect(summary.affectedFiles).toEqual(["src/order total.py", "tools/runner.py"]);
            expect(summary.failureFile).toBeUndefined();
            const log = "PASS tests/passing.ts\n".repeat(100) + text;
            const result = await filter(log);
            expect(result.isError).toBeFalsy();
            expect(result.content[0].text).toContain("**Affected files:** src/order total.py, tools/runner.py");
        }
        expect(circuitBreaker.getState().perFileFailures.size).toBe(0);
        expect(circuitBreaker.getState().history.every(call => call.errorHash && !call.filePath)).toBe(true);
    });

    it("does not charge the first error to a file named by a later failure", () => {
        const summary = extractErrorSummary("npm error code ELIFECYCLE\nFAIL tests/elsewhere.test.ts");
        expect(summary.affectedFiles).toEqual(["tests/elsewhere.test.ts"]);
        expect(summary.failureFile).toBeUndefined();
    });

    it("does not treat zero failed tests as an error", async () => {
        const { circuitBreaker, filter } = fixture();
        await filter("0 tests failed");
        expect(circuitBreaker.getState().history[0].errorHash).toBeNull();
    });
});
