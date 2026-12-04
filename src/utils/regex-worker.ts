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

/** Execute untrusted patterns away from the MCP event loop with a hard deadline. */
export function runRegexInWorker(
    source: string,
    flags: string,
    texts: readonly string[],
    timeoutMs = 1500,
): Promise<RegexMatch[][]> {
    if (texts.length === 0) return Promise.resolve([]);
    const multiline = isMultilineRegexPattern(source);
    const workerSource = `
        const { parentPort, workerData } = require("node:worker_threads");
        try {
            let truncated = false;
            let matches;
            if (workerData.multiline) {
                const flags = [...new Set((workerData.flags.replace(/y/g, "") + "gm").split(""))].join("");
                const regex = new RegExp(workerData.source, flags);
                matches = workerData.texts.map(text => {
                    const result = [];
                    let match;
                    while ((match = regex.exec(text)) !== null) {
                        result.push({ at: match.index, len: Math.max(1, match[0].length), value: match[0] });
                        if (match[0].length === 0) {
                            if (regex.lastIndex >= text.length) break;
                            regex.lastIndex++;
                        }
                        if (result.length >= 10000) { truncated = true; break; }
                    }
                    regex.lastIndex = 0;
                    return result;
                });
            } else {
                const flags = [...new Set((workerData.flags.replace(/[my]/g, "") + "g").split(""))].join("");
                const regex = new RegExp(workerData.source, flags);
                matches = workerData.texts.map(text => {
                    const result = [];
                    let pos = 0;
                    while (pos < text.length) {
                        const nl = text.indexOf("\\n", pos);
                        const lineEnd = nl === -1 ? text.length : nl;
                        const cleanEnd = lineEnd > pos && text.charCodeAt(lineEnd - 1) === 13 ? lineEnd - 1 : lineEnd;
                        const line = text.slice(pos, cleanEnd);
                        regex.lastIndex = 0;
                        let match;
                        while ((match = regex.exec(line)) !== null) {
                            result.push({ at: pos + match.index, len: Math.max(1, match[0].length), value: match[0] });
                            if (match[0].length === 0) {
                                if (regex.lastIndex >= line.length) break;
                                regex.lastIndex++;
                            }
                            if (result.length >= 10000) { truncated = true; break; }
                        }
                        if (truncated || nl === -1) break;
                        pos = nl + 1;
                    }
                    return result;
                });
            }
            parentPort.postMessage({ matches, truncated });
        } catch (error) {
            parentPort.postMessage({ error: error instanceof Error ? error.message : String(error) });
        }
    `;
    return new Promise((resolve, reject) => {
        const worker = new Worker(workerSource, { eval: true, workerData: { source, flags, texts, multiline } });
        let settled = false;
        const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            void worker.terminate();
            reject(new RegexExecutionTimeout());
        }, timeoutMs);
        worker.once("message", (result: WorkerResult) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            void worker.terminate();
            if ("error" in result) reject(new Error(result.error));
            else if (result.truncated) reject(new RegexMatchLimitExceeded());
            else resolve(result.matches);
        });
        worker.once("error", error => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            void worker.terminate();
            reject(error);
        });
    });
}
