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

/** Execute untrusted patterns away from the MCP event loop with a hard deadline. */
export function runRegexInWorker(
    source: string,
    flags: string,
    texts: readonly string[],
    timeoutMs = 1500,
): Promise<RegexMatch[][]> {
    if (texts.length === 0) return Promise.resolve([]);
    const workerSource = `
        const { parentPort, workerData } = require("node:worker_threads");
        try {
            const flags = [...new Set((workerData.flags + "g").split(""))].join("");
            const regex = new RegExp(workerData.source, flags);
            let truncated = false;
            const matches = workerData.texts.map(text => {
                const result = [];
                let match;
                while ((match = regex.exec(text)) !== null) {
                    result.push({ at: match.index, len: Math.max(1, match[0].length), value: match[0] });
                    if (match[0].length === 0) regex.lastIndex++;
                    if (result.length >= 10000) {
                        truncated = true;
                        break;
                    }
                }
                regex.lastIndex = 0;
                return result;
            });
            parentPort.postMessage({ matches, truncated });
        } catch (error) {
            parentPort.postMessage({ error: error instanceof Error ? error.message : String(error) });
        }
    `;
    return new Promise((resolve, reject) => {
        const worker = new Worker(workerSource, { eval: true, workerData: { source, flags, texts } });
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
