import { Worker } from "node:worker_threads";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
    findRegexMatchesInChunk, RegexExecutionTimeout, RegexMatchLimitExceeded,
    runRegexInWorker, runRegexOverBatches, type RegexMatch,
} from "../src/utils/regex-worker.js";
import { defined } from "./defined.js";
import type { Json } from "../src/utils/json.js";

/** What these tests see of a thread: which one a message went to, and that it ends. Node says `any` of what a message holds. */
interface Thread {
    postMessage(this: Thread, message: { texts: string[]; pattern?: { source: string; flags: string; multiline: boolean } }): void;
    terminate(this: Thread): Promise<number>;
    unref(this: Thread): void;
    listenerCount(event: "message" | "messageerror"): number;
    emit(event: "message", answer: Json): boolean;
}
const threads: Thread = Worker.prototype;
const watchMessages = () => vi.spyOn(threads, "postMessage");

afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
});

describe("persistent regex worker", () => {
    it("refuses sparse text batches before the worker scans an absent value", async () => {
        await expect(runRegexInWorker("x", "", new Array<string>(1))).rejects.toThrow(/without texts/);
    });

    it("rejects incomplete replies instead of reporting a successful empty or partial search", async () => {
        const sent = watchMessages();
        const malformed: Json[] = [
            { matches: [[]] },
            { matches: [[]], truncated: "yes" },
            { matches: [], truncated: false },
            { matches: [new Array<Json>(1)], truncated: false },
            { matches: [[{ at: -1, len: 1 }]], truncated: false },
            { matches: [[{ at: 0, len: 0 }]], truncated: false },
        ];
        for (const reply of malformed) {
            sent.mockImplementationOnce(() => { defined(sent.mock.contexts.at(-1)).emit("message", reply); });
            await expect(runRegexInWorker("x", "", ["x"])).rejects.toThrow(/Regex worker/);
        }
    });

    it("reuses one unreferenced thread and resets pattern, flags, offsets and multiline mode", async () => {
        const sent = watchMessages();
        const parked = vi.spyOn(threads, "unref");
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
        const worker = sent.mock.contexts[0];
        expect(worker.listenerCount("message")).toBe(0);
        expect(worker.listenerCount("messageerror")).toBe(0);
    });

    it("keeps a scan exclusive while its next batch awaits another regex search", async () => {
        const sent = watchMessages();
        const stopped = vi.spyOn(threads, "terminate");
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
        await runRegexInWorker("warm", "", ["warm"]);
        const sent = watchMessages();
        const stopped = vi.spyOn(threads, "terminate");
        const slow = runRegexInWorker("(\\w+){2,40}!", "", ["a".repeat(90)], 100);
        const fast = runRegexInWorker("ok", "", ["ok"]);
        await Promise.all([
            expect(slow).rejects.toBeInstanceOf(RegexExecutionTimeout),
            expect(fast).resolves.toEqual([[{ at: 0, len: 2, value: "ok" }]]),
        ]);
        expect(sent).toHaveBeenCalledTimes(2);
        expect(stopped.mock.contexts).toContain(sent.mock.contexts[0]);
        expect(await runRegexInWorker("new", "", ["new"])).toEqual([[{ at: 0, len: 3, value: "new" }]]);
        expect(sent.mock.contexts[2]).toBe(sent.mock.contexts[1]);
    });

    it("replaces a dead idle thread once without pulling or reporting a batch twice", async () => {
        const sent = watchMessages();
        await runRegexInWorker("warm", "", ["warm"]);
        sent.mockImplementationOnce(() => { void defined(sent.mock.contexts.at(-1)).terminate(); });
        const inputs = [[], ["FOO"], ["x foo"]];
        const outputs: RegexMatch[][] = [];
        let pulls = 0;
        await runRegexOverBatches("foo", "i", async () => inputs[pulls++] ?? null, batch => {
            outputs.push(...batch);
            return false;
        });
        expect(pulls).toBe(4);
        expect(outputs).toEqual([[{ at: 0, len: 3, value: "FOO" }], [{ at: 2, len: 3, value: "foo" }]]);
        expect(sent).toHaveBeenCalledTimes(4);
        const [warm, dead, replacement, next] = sent.mock.contexts;
        expect(dead).toBe(warm);
        expect(replacement).not.toBe(dead);
        expect(next).toBe(replacement);
        expect(sent.mock.calls[2]).toEqual(sent.mock.calls[1]);
    });

    it("stops after one replacement even when the new worker dies too", async () => {
        await runRegexInWorker("warm", "", ["warm"]);
        const sent = watchMessages();
        sent.mockImplementation(() => { void defined(sent.mock.contexts.at(-1)).terminate(); });
        await expect(runRegexInWorker("x", "", ["x"])).rejects.toThrow("Regex worker exited during batch");
        expect(sent).toHaveBeenCalledTimes(2);
        expect(sent.mock.contexts[1]).not.toBe(sent.mock.contexts[0]);
    });

    it("does not renew the first batch deadline when a parked thread dies", async () => {
        await runRegexInWorker("warm", "", ["warm"]);
        const now = vi.spyOn(Date, "now").mockReturnValue(1000);
        const sent = watchMessages();
        sent.mockImplementationOnce(() => {
            now.mockReturnValue(1600);
            void defined(sent.mock.contexts.at(-1)).terminate();
        });
        await expect(runRegexInWorker("x", "", ["x"], 500)).rejects.toBeInstanceOf(RegexExecutionTimeout);
        expect(sent).toHaveBeenCalledTimes(1);
    });

    it("recovers after compilation failure, a truncated result and unexpected thread exit", async () => {
        const sent = watchMessages();
        await runRegexInWorker("warm", "", ["warm"]);
        await expect(runRegexInWorker("[", "", ["bad"])).rejects.toThrow("Invalid regular expression");
        expect(sent).toHaveBeenCalledTimes(2);
        await runRegexInWorker("warm", "", ["warm"]);
        await expect(runRegexInWorker("x", "", ["x".repeat(10_001)])).rejects.toBeInstanceOf(RegexMatchLimitExceeded);
        expect(sent).toHaveBeenCalledTimes(4);
        sent.mockImplementationOnce(() => { void defined(sent.mock.contexts.at(-1)).terminate(); });
        await expect(runRegexInWorker("x", "", ["x"])).rejects.toThrow("Regex worker exited during batch");
        expect(await runRegexInWorker("y", "", ["xyz"])).toEqual([[{ at: 1, len: 1, value: "y" }]]);
    });

    it("retires an idle thread and starts another only when a JS batch needs it", async () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const sent = watchMessages();
        const stopped = vi.spyOn(threads, "terminate");
        await runRegexInWorker("ok", "", ["ok"]);
        vi.advanceTimersByTime(60_000);
        expect(stopped.mock.contexts).toContain(sent.mock.contexts[0]);
        await runRegexInWorker("unused", "", []);
        expect(sent).toHaveBeenCalledTimes(1);
        expect(await runRegexInWorker("yes", "", ["no"])).toEqual([[]]);
        expect(sent.mock.contexts[1]).not.toBe(sent.mock.contexts[0]);
    });
});
