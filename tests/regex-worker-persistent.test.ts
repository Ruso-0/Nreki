import { Worker } from "node:worker_threads";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
    findRegexMatchesInChunk, RegexExecutionTimeout, RegexMatchLimitExceeded,
    runRegexInWorker, runRegexOverBatches, type RegexMatch,
} from "../src/utils/regex-worker.js";

afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
});

describe("persistent regex worker", () => {
    it("reuses one unreferenced thread and resets pattern, flags, offsets and multiline mode", async () => {
        const sent = vi.spyOn(Worker.prototype, "postMessage");
        const parked = vi.spyOn(Worker.prototype, "unref");
        const texts = ["", "😀\r\n\r\nfoo\r\nFoo", "foo\nbar\n", "ÁRBOL\r\nárbol", "foo\u2028x"];
        const queries = [
            ["^foo$", "im"], ["^$", ""], ["foo\\nbar", ""], ["^foo$", ""],
            ["árbol", "i"], ["(?=o)", ""], ["[\\s\\S]{2}", ""], ["^.", "g"],
        ];
        for (const [source, flags] of queries) {
            const expected = texts.map(text => findRegexMatchesInChunk(source, flags, text).matches);
            expect(await runRegexInWorker(source, flags, texts)).toEqual(expected);
        }
        expect(sent).toHaveBeenCalledTimes(queries.length);
        expect(new Set(sent.mock.contexts).size).toBe(1);
        expect(parked.mock.contexts).toContain(sent.mock.contexts[0]);
        const worker = sent.mock.contexts[0] as Worker;
        expect(worker.listenerCount("message")).toBe(0);
        expect(worker.listenerCount("messageerror")).toBe(0);
    });

    it("keeps a scan exclusive while its next batch awaits another regex search", async () => {
        const sent = vi.spyOn(Worker.prototype, "postMessage");
        const stopped = vi.spyOn(Worker.prototype, "terminate");
        const matches: RegexMatch[][] = [];
        let call = 0;
        await runRegexOverBatches("foo", "", async () => {
            call++;
            if (call === 1) return []; // fully native batch
            if (call === 2) return ["foo"];
            expect(await runRegexInWorker("BAR", "i", ["foo bar"])).toEqual([[{ at: 4, len: 3, value: "bar" }]]);
            return ["bar foo"];
        }, batch => { matches.push(...batch); return matches.length === 2; });
        expect(matches).toEqual([[{ at: 0, len: 3, value: "foo" }], [{ at: 4, len: 3, value: "foo" }]]);
        const [first, other, last] = sent.mock.contexts;
        expect(first).toBe(last);
        expect(first).not.toBe(other);
        expect(stopped.mock.contexts).toContain(first);
        expect(stopped.mock.contexts).not.toContain(other);
    });

    it("discards a timed-out worker, without canceling a concurrent scan or leaking a reply", async () => {
        const sent = vi.spyOn(Worker.prototype, "postMessage");
        const stopped = vi.spyOn(Worker.prototype, "terminate");
        const slow = runRegexInWorker("(\\w+){2,40}!", "", ["a".repeat(90)], 100);
        const fast = runRegexInWorker("ok", "", ["ok"]);
        await Promise.all([
            expect(slow).rejects.toBeInstanceOf(RegexExecutionTimeout),
            expect(fast).resolves.toEqual([[{ at: 0, len: 2, value: "ok" }]]),
        ]);
        expect(stopped.mock.contexts).toContain(sent.mock.contexts[0]);
        expect(await runRegexInWorker("new", "", ["new"])).toEqual([[{ at: 0, len: 3, value: "new" }]]);
        expect(sent.mock.contexts[2]).toBe(sent.mock.contexts[1]);
    });

    it("recovers after compilation failure, a truncated result and unexpected thread exit", async () => {
        await expect(runRegexInWorker("[", "", ["bad"])).rejects.toThrow("Invalid regular expression");
        await expect(runRegexInWorker("x", "", ["x".repeat(10_001)])).rejects.toBeInstanceOf(RegexMatchLimitExceeded);
        vi.spyOn(Worker.prototype, "postMessage").mockImplementationOnce(function (this: Worker) {
            void this.terminate();
        });
        await expect(runRegexInWorker("x", "", ["x"])).rejects.toThrow("Regex worker exited during batch");
        expect(await runRegexInWorker("y", "", ["xyz"])).toEqual([[{ at: 1, len: 1, value: "y" }]]);
    });

    it("retires an idle thread and starts another only when a JS batch needs it", async () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const sent = vi.spyOn(Worker.prototype, "postMessage");
        const stopped = vi.spyOn(Worker.prototype, "terminate");
        await runRegexInWorker("ok", "", ["ok"]);
        vi.advanceTimersByTime(60_000);
        expect(stopped.mock.contexts).toContain(sent.mock.contexts[0]);
        await runRegexInWorker("unused", "", []);
        expect(sent).toHaveBeenCalledTimes(1);
        expect(await runRegexInWorker("yes", "", ["no"])).toEqual([[]]);
        expect(sent.mock.contexts[1]).not.toBe(sent.mock.contexts[0]);
    });
});
