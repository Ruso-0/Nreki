import { Worker } from "node:worker_threads";

export interface RegexMatch {
    at: number;
    len: number;
    value?: string;
}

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
 * The worker: compiles the pattern once, then answers each batch of texts with
 * one match list per text (the same rules as findRegexMatchesInChunk).
 */
const WORKER_SOURCE = `
    const { parentPort, workerData } = require("node:worker_threads");
    const multiline = workerData.multiline;
    let regex;
    let compileError;
    try {
        regex = multiline
            ? new RegExp(workerData.source, [...new Set((workerData.flags.replace(/y/g, "") + "gm").split(""))].join(""))
            : new RegExp(workerData.source, [...new Set((workerData.flags.replace(/[my]/g, "") + "g").split(""))].join(""));
    } catch (error) {
        compileError = error instanceof Error ? error.message : String(error);
    }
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
    parentPort.on("message", texts => {
        if (compileError !== undefined) return parentPort.postMessage({ error: compileError });
        try {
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

/** Execute untrusted patterns away from the MCP event loop with a hard deadline. */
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
            if (texts === null) return;
            if (texts.length === 0) continue;
            const active = worker ?? (worker = new Worker(WORKER_SOURCE, {
                eval: true, workerData: { source, flags, multiline: isMultilineRegexPattern(source) },
            }));
            const result = await new Promise<WorkerResult>((resolve, reject) => {
                const done = (): void => {
                    clearTimeout(timer);
                    active.off("message", onMessage);
                    active.off("error", onError);
                };
                const onMessage = (r: WorkerResult): void => { done(); resolve(r); };
                const onError = (error: Error): void => { done(); reject(error); };
                const timer = setTimeout(() => { done(); reject(new RegexExecutionTimeout()); }, timeoutMs);
                active.on("message", onMessage);
                active.on("error", onError);
                active.postMessage(texts);
            });
            if ("error" in result) throw new Error(result.error);
            if (result.truncated) throw new RegexMatchLimitExceeded();
            if (onBatch(result.matches)) return;
        }
    } finally {
        if (worker) void worker.terminate();
    }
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
