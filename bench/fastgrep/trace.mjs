// Preload for the sequential MCP benchmark only. Observe the same boundaries in both builds.
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";
const main = pathToFileURL(process.argv[1]).href;
const modules = new Map(["engine.js", "utils/token-estimator.js", "middleware/circuit-breaker.js"]
    .map(name => [new URL(name, main).href, name]));
/**
 * @typedef {{ read: number, scan: number, token: number, search: number, response: number,
 *     indexUsedBytes?: number, indexLimitBytes?: number, rssBytes?: number }} Trace
 */
/** @returns {Trace} */
const start = () => ({ read: 0, scan: 0, token: 0, search: 0, response: 0 });
globalThis.fgTrace = start();
globalThis.fgEnd = () => {
    const trace = globalThis.fgTrace;
    globalThis.fgTrace = start();
    // Let the MCP response flush first. The driver waits for this trace before
    // its next call. RSS covers the whole server process, including its worker.
    setImmediate(() => {
        trace.rssBytes = process.memoryUsage.rss();
        console.error("FGTRACE " + JSON.stringify(trace));
    });
};
registerHooks({
    load(url, context, next) {
        const r = next(url, context);
        const name = modules.get(url);
        if (!name) return r;
        let s = String(r.source);
        /** @param {string} marker @param {string} code */
        function before(marker, code) {
            if (!s.includes(marker)) throw Error("Trace point missing in " + name + ": " + marker);
            s = s.replace(marker, code + "\n" + marker);
        }
        if (name === "engine.js") {
            before(s.includes("const loadWindow = async") ? "if (next >= windowStart + window.length" :
                "const texts = await Promise.all(batch.map(async ({ file, textFile }) => {", "const fgRead=performance.now();");
            before("live = batch.flatMap(", "fgTrace.read+=performance.now()-fgRead;");
            before("await runRegexOverBatches(source, flags, nextBatch,", "const fgScan=performance.now();");
            const end = s.indexOf("return results;", s.indexOf("const fgScan="));
            if (end < 0) throw Error("Missing regex return");
            s = s.slice(0, end) + "fgTrace.scan+=performance.now()-fgScan;\n" + s.slice(end);
            const marker = "recordNavigationMetrics(metrics) {";
            if (!s.includes(marker)) throw Error("Navigation metrics changed");
            s = s.replace(marker, marker + `
                fgTrace.search = metrics.searchMs;
                fgTrace.response = metrics.responseMs;
                const budget = this.regexTexts?.budget;
                if (budget) {
                    fgTrace.indexUsedBytes = budget.usedBytes;
                    fgTrace.indexLimitBytes = budget.limitBytes;
                }`);
        } else if (name === "utils/token-estimator.js") {
            const marker = "export function estimateTokens(";
            if (!s.includes(marker)) throw Error("Estimator changed");
            s = s.replace(marker, "export function estimateTokens(...a){const t=performance.now();try{return count(...a)}finally{fgTrace.token+=performance.now()-t}} function count(");
        } else {
            const marker = "recordCall(toolAction, startedAt, response);";
            if (!s.includes(marker)) throw Error("Missing middleware");
            s = s.replace(marker, marker + " fgEnd();");
        }
        return { ...r, source: s };
    },
});
