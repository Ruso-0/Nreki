// node bench/fastgrep/recall.mjs after prepare.mjs, extract.mjs and npm run build.
// Only rejected files can be lost to a prefilter. Give *all* of them, unabridged,
// to the old JS worker, ignoring paths, globs, result limits and early exits.
import { readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const local = path.resolve(".nreki/fgv2");
const root = readFileSync(path.join(local, "root.txt"), "utf8").trim();
const calls = readFileSync(path.join(local, "queries.jsonl"), "utf8").trimEnd()
    .split("\n").map(line => JSON.parse(line)).filter(q => q.regex === true);
if (!calls.length) throw Error("No regex calls in corpus");
process.env.NREKI_NATIVE = "0";
process.env.NREKI_SEMANTIC = "off";
process.env.NREKI_PROJECT_ROOT = root;
const reference = name => import(pathToFileURL(path.join(local, "reference/dist", name)));
const { NrekiEngine } = await reference("engine.js");
const { ReadChecks } = await reference("utils/safe-read.js");
const { logger } = await reference("utils/logger.js");
logger.info = () => {};
const { hasCatastrophicBacktracking } = await reference("handlers/navigate.js");
const { runRegexOverBatches, RegexExecutionTimeout, RegexMatchLimitExceeded } = await reference("utils/regex-worker.js");
const { regexCandidate } = await import("../../dist/search/regex-prefilter.js");

// The reference engine owns admission and decoding, independent of the new cache.
const engine = new NrekiEngine({ dbPath: ":memory:", watchPaths: [root], wasmDir: path.resolve("wasm") });
const corpus = new Map();
const keep = (file, text) => {
    if (typeof text !== "string" || corpus.has(file)) throw Error("Unreadable or duplicate source");
    corpus.set(file, text);
    return false;
};
let indexed;
try {
    await engine.ensureIndexed();
    const checks = new ReadChecks();
    await engine.eachIndexedText([...engine.fgCache.slotsByFile().keys()], checks, (file, entry) => keep(file, entry?.text));
    indexed = corpus.size;
    await engine.textFiles.eachText(await engine.textFiles.list(), checks, keep);
} finally {
    engine.shutdown();
}
if (corpus.size !== 534) throw Error("Expected 534 admitted files in the pinned fixture, got " + corpus.size);
const texts = [...corpus.values()];
const counts = () => ({ plans: 0, filtered: 0, fullScan: 0, pairs: 0, discarded: 0, verified: 0, misses: 0 });
const summary = {
    files: corpus.size, indexed, text: corpus.size - indexed, bytes: texts.reduce((n, t) => n + Buffer.byteLength(t), 0),
    regexCalls: calls.length, invalid: 0, unsafe: 0, lengthRejected: 0,
    m: counts(), im: counts(), total: counts(), timeouts: 0, matchLimits: 0, otherErrors: 0,
};
for (const { query } of calls) {
    if (typeof query !== "string" || query.length < 2 || query.length > 400) { summary.lengthRejected++; continue; }
    if (hasCatastrophicBacktracking(query)) { summary.unsafe++; continue; }
    let patterns;
    try { patterns = [new RegExp(query, "m"), new RegExp(query, "im")]; }
    catch { summary.invalid++; continue; }
    for (const { source, flags } of patterns) {
        const candidate = regexCandidate(source, flags);
        const discarded = candidate ? texts.filter(t => !candidate(t)) : [];
        const stats = summary[flags];
        stats.plans++;
        stats[candidate ? "filtered" : "fullScan"]++;
        stats.pairs += texts.length;
        stats.discarded += discarded.length;
        if (!discarded.length) continue;
        let start = 0;
        try {
            // The unmodified reference worker gets 1.5 s per batch, 15 s per pattern.
            await runRegexOverBatches(source, flags, async () => {
                if (start >= discarded.length) return null;
                const batch = discarded.slice(start, start + 64);
                start += batch.length;
                return batch;
            }, matches => {
                stats.verified += matches.length;
                stats.misses += matches.filter(hits => hits.length > 0).length;
                return false;
            }, 1500);
        } catch (err) {
            if (err instanceof RegexExecutionTimeout) summary.timeouts++;
            else if (err instanceof RegexMatchLimitExceeded) summary.matchLimits++;
            else summary.otherErrors++;
        }
    }
}
for (const key of Object.keys(summary.total)) summary.total[key] = summary.m[key] + summary.im[key];
console.log(JSON.stringify(summary));
const { discarded, verified, misses, plans } = summary.total;
if (!plans || !discarded || discarded !== verified || misses || summary.timeouts || summary.matchLimits || summary.otherErrors) {
    process.exitCode = 1;
}
