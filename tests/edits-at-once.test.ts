/**
 * Edits that an agent sends together are one decision, not a loop: each waits its turn and is looked at.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { NrekiEngine } from "../src/engine.js";
import { AstSandbox } from "../src/ast-sandbox.js";
import { CircuitBreaker } from "../src/circuit-breaker.js";
import { TokenMonitor } from "../src/monitor.js";
import { handleCode, type CodeParams, type McpToolResponse, type RouterDependencies } from "../src/router.js";
import { wrapWithCircuitBreaker } from "../src/middleware/circuit-breaker.js";

const FILES = 18;
const range = (n: number): number[] => Array.from({ length: n }, (_, i) => i);
const said = (r: McpToolResponse): string => r.content.map(c => c.text).join("\n");

describe("edits sent at once", () => {
    let dir: string, deps: RouterDependencies, engine: NrekiEngine;

    const read = (name: string): string => fs.readFileSync(path.join(dir, name), "utf8");
    /** As the server sends a call: through the circuit breaker. */
    const send = (params: CodeParams, signal?: AbortSignal): Promise<McpToolResponse> =>
        wrapWithCircuitBreaker(deps.circuitBreaker, "nreki_code", params.action,
            () => handleCode(params.action, params, deps, signal), params.path, params.symbol);
    const good = (i: number): CodeParams =>
        ({ action: "edit", path: `m${i}.ts`, symbol: `m${i}`, new_code: `export function m${i}() {\n    return ${i} * 2;\n}` });
    const broken = (i: number): CodeParams => ({ ...good(i), new_code: `export function m${i}() { return (` });
    const refused = (answers: McpToolResponse[]): string[] => answers.filter(r => r.isError).map(said);

    beforeEach(async () => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-at-once-"));
        for (const i of range(FILES)) fs.writeFileSync(path.join(dir, `m${i}.ts`), `export function m${i}() {\n    return ${i};\n}\n`);
        fs.writeFileSync(path.join(dir, "list.ts"), "export const sent = [\n];\n");
        engine = new NrekiEngine({ dbPath: path.join(dir, "test.db"), watchPaths: [dir] });
        await engine.initialize();
        const sandbox = new AstSandbox();
        await sandbox.initialize();
        deps = { engine, sandbox, circuitBreaker: new CircuitBreaker(dir), monitor: new TokenMonitor() };
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.restoreAllMocks();
        engine.shutdown();
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    });

    it("all go in, however many they are", async () => {
        const answers = await Promise.all(range(FILES).map(i => send(good(i))));
        expect(refused(answers)).toEqual([]);
        for (const i of range(FILES)) expect(read(`m${i}.ts`)).toContain(`return ${i} * 2;`);
        expect(deps.circuitBreaker.getState().escalationLevel).toBe(0);
    });

    it("all go in when they are of one file, in the order they were sent", async () => {
        const answers = await Promise.all(range(7).map(i =>
            send({ action: "edit", path: "list.ts", mode: "patch", search_text: "];", replace_text: `    ${i},\n];` })));
        expect(refused(answers)).toEqual([]);
        expect(read("list.ts")).toBe(`export const sent = [\n${range(7).map(i => `    ${i},\n`).join("")}];\n`);
    });

    it("are not written once the agent has cancelled them", async () => {
        const stop = new AbortController();
        const first = send(good(0));
        const second = send(good(1), stop.signal);
        stop.abort();
        expect((await first).isError).toBeFalsy();
        expect((await second).isError).toBe(true);
        expect(read("m1.ts")).toContain("return 1;");
    });

    it("are told that nothing was looked at when their turn does not come, and the breaker does not count it", async () => {
        const start = engine.initialize.bind(engine);
        let end = (): void => {};
        // The router and the handler of the first edit both wait for the engine: it stays in its handler until `end`.
        vi.spyOn(engine, "initialize").mockImplementationOnce(start)
            .mockImplementationOnce(() => new Promise(resolve => { end = resolve; }));
        const long = send(good(0));
        await vi.waitFor(() => expect(engine.initialize).toHaveBeenCalledTimes(2));

        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const waiting = range(6).map(i => send(good(i + 1)));
        await vi.advanceTimersByTimeAsync(60_000);
        vi.useRealTimers();
        for (const answer of await Promise.all(waiting)) {
            expect(answer.isError).toBe(true);
            expect(said(answer)).toMatch(/not started.*Nothing was checked or written/is);
            expect(said(answer)).not.toMatch(/BREAK & BUILD|HARD STOP/);
        }
        end();
        expect((await long).isError).toBeFalsy();
        expect((await send(good(1))).isError).toBeFalsy();
    });

    it.each([
        ["at the same time", (edits: CodeParams[]) => Promise.all(edits.map(e => send(e)))],
        ["one after another without a pause", async (edits: CodeParams[]) => {
            const answers: McpToolResponse[] = [];
            for (const edit of edits) answers.push(await send(edit));
            return answers;
        }],
    ])("are one failure when all are wrong: %s", async (_, sendAll) => {
        const answers = await sendAll(range(12).map(broken));
        expect(refused(answers)).toHaveLength(12);
        for (const answer of answers) expect(said(answer)).not.toMatch(/BREAK & BUILD|HARD STOP/);
        const next = await send(good(15));
        expect(next.isError, said(next)).toBeFalsy();
    });

    it("still stop an agent that sends the same mistake again after it was told", async () => {
        let now = Date.now();
        vi.spyOn(Date, "now").mockImplementation(() => now);
        const answers: string[] = [];
        for (let turn = 0; turn < 3; turn++) {
            answers.push(...(await Promise.all([broken(0), broken(1)].map(e => send(e)))).map(said));
            now += 2_000; // The agent reads the answers and decides again.
        }
        expect(answers.slice(0, 4).join("\n")).not.toContain("BREAK & BUILD");
        expect(answers.slice(4).join("\n")).toContain("BREAK & BUILD");
    });
});
