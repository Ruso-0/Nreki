import { Worker } from "node:worker_threads";
import { registerTestResource } from "./test-resource-registry.js";
import { asError } from "./errors.js";
import { isJsonObject, type Json, jsonAt } from "./json.js";
import type { Messages } from "./messages.js";

export type RegexMatch = {
    at: number;
    len: number;
    value?: string;
};

export class RegexExecutionTimeout extends Error {
    constructor() {
        super("regex execution exceeded the safety timeout");
        this.name = "RegexExecutionTimeout";
    }
}

export class RegexMatchLimitExceeded extends Error {
    constructor() {
        super("regex produced too many matches in one source chunk");
        this.name = "RegexMatchLimitExceeded";
    }
}

type WorkerResult = { matches: RegexMatch[][]; truncated: boolean } | { error: string };

const isMatch = (value: Json): value is RegexMatch => isJsonObject(value)
    && typeof value.at === "number" && typeof value.len === "number" && (value.value === undefined || typeof value.value === "string");
const areMatches = (value: Json): value is RegexMatch[] => Array.isArray(value) && value.every(isMatch);

/** What the thread answered, looked at before it counts. */
function resultOf(answer: Json): WorkerResult {
    const matches = jsonAt(answer, "matches"), error = jsonAt(answer, "error");
    if (Array.isArray(matches) && matches.every(areMatches)) return { matches, truncated: jsonAt(answer, "truncated") === true };
    return { error: typeof error === "string" ? error : "Regex worker gave an answer without matches" };
}

/** True when a regex pattern explicitly spans across line breaks (\n, \r, [\s\S]). */
export function isMultilineRegexPattern(source: string): boolean {
    if (source.includes("\n") || source.includes("\r")) return true;
    for (let i = 0; i < source.length - 1; i++) {
        if (source[i] !== "\\") continue;
        const next = source[i + 1];
        if (next === "\\") { i++; continue; }
        if (next === "n" || next === "r") return true;
    }
    return /\[(?:\\s\\S|\\S\\s|\\d\\D|\\D\\d|\\w\\W|\\W\\w)\]/.test(source);
}

/**
 * Evaluate a fast_grep regex against a chunk: line-by-line by default so `^`, `$`,
 * and `\s*` behave like ripgrep/grep inside multi-line CSS/AST chunks and CRLF files,
 * or with `/gm` when the pattern explicitly matches line breaks.
 */
export function findRegexMatchesInChunk(
    source: string,
    flags: string,
    text: string,
    maxMatches = 10000,
): { matches: RegexMatch[]; truncated: boolean } {
    const result: RegexMatch[] = [];
    let truncated = false;
    if (isMultilineRegexPattern(source)) {
        const cleanFlags = [...new Set((flags.replace(/y/g, "") + "gm").split(""))].join("");
        const regex = new RegExp(source, cleanFlags);
        let match: RegExpExecArray | null;
        while ((match = regex.exec(text)) !== null) {
            result.push({ at: match.index, len: Math.max(1, match[0].length), value: match[0] });
            if (match[0].length === 0) {
                if (regex.lastIndex >= text.length) break;
                regex.lastIndex++;
            }
            if (result.length >= maxMatches) { truncated = true; break; }
        }
        return { matches: result, truncated };
    }
    const lineFlags = [...new Set((flags.replace(/[my]/g, "") + "g").split(""))].join("");
    const regex = new RegExp(source, lineFlags);
    let pos = 0;
    while (pos < text.length) {
        const nl = text.indexOf("\n", pos);
        const lineEnd = nl === -1 ? text.length : nl;
        const cleanEnd = lineEnd > pos && text.charCodeAt(lineEnd - 1) === 13 ? lineEnd - 1 : lineEnd;
        const line = text.slice(pos, cleanEnd);
        regex.lastIndex = 0;
        let match: RegExpExecArray | null;
        while ((match = regex.exec(line)) !== null) {
            result.push({ at: pos + match.index, len: Math.max(1, match[0].length), value: match[0] });
            if (match[0].length === 0) {
                if (regex.lastIndex >= line.length) break;
                regex.lastIndex++;
            }
            if (result.length >= maxMatches) { truncated = true; break; }
        }
        if (truncated || nl === -1) break;
        pos = nl + 1;
    }
    return { matches: result, truncated };
}

/**
 * A search owns its worker until its last batch. The first batch always sets
 * the pattern, including when the worker just served another search.
 */
const WORKER_SOURCE = `
    const { parentPort } = require("node:worker_threads");
    let multiline, regex;
    /** The matches of one text, or null past 10 000 (an inventory that would be incomplete). */
    function scanText(text) {
        const result = [];
        let match;
        if (multiline) {
            regex.lastIndex = 0;
            while ((match = regex.exec(text)) !== null) {
                result.push({ at: match.index, len: Math.max(1, match[0].length), value: match[0] });
                if (match[0].length === 0) {
                    if (regex.lastIndex >= text.length) break;
                    regex.lastIndex++;
                }
                if (result.length >= 10000) return null;
            }
            return result;
        }
        let pos = 0;
        while (pos < text.length) {
            const nl = text.indexOf("\\n", pos);
            const lineEnd = nl === -1 ? text.length : nl;
            const cleanEnd = lineEnd > pos && text.charCodeAt(lineEnd - 1) === 13 ? lineEnd - 1 : lineEnd;
            const line = text.slice(pos, cleanEnd);
            regex.lastIndex = 0;
            while ((match = regex.exec(line)) !== null) {
                result.push({ at: pos + match.index, len: Math.max(1, match[0].length), value: match[0] });
                if (match[0].length === 0) {
                    if (regex.lastIndex >= line.length) break;
                    regex.lastIndex++;
                }
                if (result.length >= 10000) return null;
            }
            if (nl === -1) break;
            pos = nl + 1;
        }
        return result;
    }
    parentPort.on("message", ({ texts, pattern }) => {
        try {
            if (pattern) {
                multiline = pattern.multiline;
                const flags = multiline ? pattern.flags.replace(/y/g, "") + "gm" : pattern.flags.replace(/[my]/g, "") + "g";
                regex = new RegExp(pattern.source, [...new Set(flags)].join(""));
            }
            const matches = [];
            for (const text of texts) {
                const found = scanText(text);
                if (found === null) return parentPort.postMessage({ matches: [], truncated: true });
                matches.push(found);
            }
            parentPort.postMessage({ matches, truncated: false });
        } catch (error) {
            parentPort.postMessage({ error: error instanceof Error ? error.message : String(error) });
        }
    });
`;

// Keep one thread warm. Concurrent searches get independent threads as before:
// a stalled regex cannot delay another search or consume its timeout.
const IDLE_MS = 60_000;
let idle: { worker: Worker; timer: NodeJS.Timeout } | undefined;

function takeIdle(): Worker | undefined {
    const parked = idle;
    if (!parked) return;
    idle = undefined;
    clearTimeout(parked.timer);
    return parked.worker;
}

async function closeIdle(): Promise<void> {
    await takeIdle()?.terminate();
}
registerTestResource({ shutdown: closeIdle });

function acquireWorker(): Worker {
    const worker = new Worker(WORKER_SOURCE, { eval: true, execArgv: [] });
    // Also handle death between requests, when no batch has listeners.
    const forget = (): void => { if (idle?.worker === worker) takeIdle(); };
    worker.once("error", forget);
    worker.once("exit", forget);
    return worker;
}

function parkWorker(worker: Worker): void {
    if (worker.threadId === -1) return;
    if (idle) {
        void worker.terminate();
        return;
    }
    worker.unref();
    idle = { worker, timer: setTimeout(closeIdle, IDLE_MS).unref() };
}

class WorkerDied extends Error {}

function scanBatch(
    active: Worker, texts: readonly string[],
    pattern: { source: string; flags: string; multiline: boolean } | undefined, deadline: number,
): Promise<WorkerResult> {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new RegexExecutionTimeout();
    if (active.threadId === -1) throw new WorkerDied("Regex worker exited between batches");
    return new Promise<WorkerResult>((resolve, reject) => {
        const answers: Messages = active;
        const done = (): void => {
            clearTimeout(timer);
            answers.off("message", onMessage);
            active.off("error", onWorkerError);
            active.off("messageerror", onError);
            active.off("exit", onExit);
        };
        const onMessage = (answer: Json): void => { done(); resolve(resultOf(answer)); };
        const onError = (error: Error): void => { done(); reject(error); };
        // An uncaught worker exception terminates its thread. A malformed
        // response or a normal reply carrying a regex error does not.
        const onWorkerError = (error: Error): void => onError(new WorkerDied(error.message, { cause: error }));
        const onExit = (code: number): void => onError(new WorkerDied(`Regex worker exited during batch (code ${code})`));
        const timer = setTimeout(() => onError(new RegexExecutionTimeout()), remaining);
        answers.on("message", onMessage);
        active.on("error", onWorkerError);
        active.on("messageerror", onError);
        active.on("exit", onExit);
        try { active.postMessage({ texts, pattern }); }
        catch (error) {
            done();
            const dead = active.threadId === -1 ||
                (error instanceof Error && "code" in error && error.code === "ERR_WORKER_NOT_RUNNING");
            reject(dead ? new WorkerDied("Regex worker exited before batch", { cause: error }) : asError(error));
        }
    });
}

/**
 * Run one fast_grep regex over texts that come in batches, in a single worker
 * that never runs on the MCP event loop. `onBatch` gets each batch's matches
 * (one list per text) and returns true to stop: the next batch is then never
 * asked for. The deadline applies to each batch, so a catastrophic pattern
 * still stops there, and all batches together get ten deadlines (audit
 * 2026-12-04 M2: one 1.5 s deadline over every file of a large project failed
 * benign patterns, after reading and copying the whole project).
 */
export async function runRegexOverBatches(
    source: string,
    flags: string,
    nextBatch: () => Promise<readonly string[] | null>,
    onBatch: (matches: RegexMatch[][]) => boolean,
    timeoutMs = 1500,
): Promise<void> {
    // Started on the first batch it has to scan: a search whose texts the native
    // accelerator took (src/native/accelerator.ts) never pays for a worker.
    let worker: Worker | null = null;
    const deadline = Date.now() + timeoutMs * 10;
    try {
        for (;;) {
            const texts = await nextBatch();
            // A native scan can reach the match limit and return null itself.
            if (Date.now() > deadline) throw new RegexExecutionTimeout();
            if (texts === null) break;
            if (texts.length === 0) continue;
            const pattern = worker ? undefined : { source, flags, multiline: isMultilineRegexPattern(source) };
            const batchDeadline = Math.min(deadline, Date.now() + timeoutMs);
            const parked: Worker | undefined = worker ? undefined : takeIdle();
            worker ??= parked ?? acquireWorker();
            if (parked && parked.threadId !== -1) parked.ref();
            let result: WorkerResult;
            try {
                result = await scanBatch(worker, texts, pattern, batchDeadline);
            } catch (error) {
                // A parked thread can die before its exit event is delivered.
                // Retry its first dispatch once, with the original input and budget.
                if (!parked || !(error instanceof WorkerDied)) throw error;
                if (Date.now() >= batchDeadline) throw new RegexExecutionTimeout();
                void parked.terminate();
                worker = acquireWorker();
                result = await scanBatch(worker, texts, pattern, batchDeadline);
            }
            if ("error" in result) throw new Error(result.error);
            if (result.truncated) throw new RegexMatchLimitExceeded();
            if (onBatch(result.matches)) break;
        }
    } catch (error) {
        // Never hand a timed-out thread or an orphaned response to another search.
        if (worker) void worker.terminate();
        throw error;
    }
    if (worker) parkWorker(worker);
}

/** Execute untrusted patterns away from the MCP event loop with a hard deadline (one batch). */
export async function runRegexInWorker(
    source: string,
    flags: string,
    texts: readonly string[],
    timeoutMs = 1500,
): Promise<RegexMatch[][]> {
    let found: RegexMatch[][] = [];
    let sent = false;
    await runRegexOverBatches(source, flags, async () => (sent ? null : (sent = true, texts)), matches => {
        found = matches;
        return true;
    }, timeoutMs);
    return found;
}
