// node bench/fastgrep/recall.mjs [--g5] after preparing builds and the pinned corpus.
// Only rejected files can be lost to a prefilter. Give *all* of them, unabridged,
// to the old JS worker, ignoring paths, globs, result limits and early exits.
import assert from "node:assert/strict";
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { Socket } from "node:net";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { load } from "../built.mjs";
import { readCorpus } from "./extract.mjs";
import { builds } from "./candidate-builds.mjs";
import { isolatedEnv, reserveMachine } from "./candidate-session.mjs";
import { checkPower } from "./candidate-windows.mjs";

/**
 * @typedef {Record<string, number>} Counts
 * @typedef {{ regexCalls: number, invalid: number, unsafe: number, lengthRejected: number, m: Counts, im: Counts,
 *     total: Counts, timeouts: number, matchLimits: number, otherErrors: number }} Group
 */

const { values: { g5 } } = parseArgs({ options: { g5: { type: "boolean", default: false } } });
const local = realpathSync(".nreki/fgv2");
const release = reserveMachine(local);
const root = readFileSync(path.join(local, "root.txt"), "utf8").trim();
const queries = readCorpus(local);
if (g5) assert.equal(queries.length, 372, "Expected the complete G5 corpus");
const calls = queries.filter(({ args }) => args.regex === true);
if (!calls.length) throw Error("No regex calls in corpus");
// Recall runs the engine in this process. Apply the same profile and allowlist
// as the stdio driver before importing either build or creating any worker.
const env = isolatedEnv(local, root);
for (const key of Object.keys(process.env)) if (!Object.hasOwn(env, key)) delete process.env[key];
Object.assign(process.env, env, { NREKI_NATIVE: "0" });
let networkAttempts = 0;
/** @returns {never} */
function offline() {
    networkAttempts++;
    throw Error("The local benchmark cannot make network requests");
}
Socket.prototype.connect = offline;
globalThis.fetch = offline;
const reference = pathToFileURL(path.join(local, g5 ? builds.base.dir : "reference", "dist") + path.sep);
const { NrekiEngine } = await load(reference, "engine.js");
const { ReadChecks } = await load(reference, "utils/safe-read.js");
const { logger } = await load(reference, "utils/logger.js");
logger.info = () => {};
const { hasCatastrophicBacktracking } = await load(reference, "handlers/navigate.js");
const { runRegexOverBatches, RegexExecutionTimeout, RegexMatchLimitExceeded } = await load(reference, "utils/regex-worker.js");
const { regexCandidate } = await import("../../dist/search/regex-prefilter.js");

// The reference engine owns admission and decoding, independent of the new cache.
const engine = new NrekiEngine({ dbPath: ":memory:", watchPaths: [root], wasmDir: path.resolve("wasm") });
/** @type {Map<string, string>} */
const corpus = new Map();
const keep = (/** @type {string} */ file, /** @type {string | null | undefined} */ text) => {
    if (typeof text !== "string" || corpus.has(file)) throw Error("Unreadable or duplicate source");
    corpus.set(file, text);
    return false;
};
/** @type {number} */
let indexed;
/** @type {string} */
let semantic;
try {
    await engine.ensureIndexed();
    semantic = engine.navigationVoyageState();
    assert.equal(semantic, "off");
    const checks = new ReadChecks();
    await engine["eachIndexedText"]([...engine.fgCache.slotsByFile().keys()], checks, (file, entry) => keep(file, entry?.text));
    indexed = corpus.size;
    await engine["textFiles"].eachText(await engine["textFiles"].list(), checks, keep);
} finally {
    engine.shutdown();
}
if (corpus.size !== 534) throw Error("Expected 534 admitted files in the pinned fixture, got " + corpus.size);
const texts = [...corpus.values()];
/** @returns {Counts} */
const counts = () => ({ plans: 0, filtered: 0, fullScan: 0, pairs: 0, discarded: 0, verified: 0, misses: 0 });
/** @returns {Group} */
const counters = () => ({
    regexCalls: 0, invalid: 0, unsafe: 0, lengthRejected: 0,
    m: counts(), im: counts(), total: counts(), timeouts: 0, matchLimits: 0, otherErrors: 0,
});
/** @type {Record<string, Group>} */
const bySource = { claude: counters(), codex: counters() };
for (const { args: { query }, source: origin } of calls) {
    const group = bySource[origin];
    group.regexCalls++;
    if (typeof query !== "string" || query.length < 2 || query.length > 400) { group.lengthRejected++; continue; }
    if (hasCatastrophicBacktracking(query)) { group.unsafe++; continue; }
    /** @type {RegExp[]} */
    let patterns;
    try { patterns = [new RegExp(query, "m"), new RegExp(query, "im")]; }
    catch { group.invalid++; continue; }
    for (const { source, flags } of patterns) {
        const candidate = regexCandidate(source, flags);
        const discarded = candidate ? texts.filter(t => !candidate(t)) : [];
        const stats = flags === "m" ? group.m : group.im;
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
            if (err instanceof RegexExecutionTimeout) group.timeouts++;
            else if (err instanceof RegexMatchLimitExceeded) group.matchLimits++;
            else group.otherErrors++;
        }
    }
}
const summary = { files: corpus.size, indexed, text: corpus.size - indexed, semantic, networkAttempts,
    bytes: texts.reduce((n, t) => n + Buffer.byteLength(t), 0), ...counters(), bySource };
/** @type {("regexCalls" | "invalid" | "unsafe" | "lengthRejected" | "timeouts" | "matchLimits" | "otherErrors")[]} */
const tallies = ["regexCalls", "invalid", "unsafe", "lengthRejected", "timeouts", "matchLimits", "otherErrors"];
/** @type {("m" | "im" | "total")[]} */
const plans = ["m", "im", "total"];
for (const group of Object.values(bySource)) {
    for (const key of Object.keys(group.total)) group.total[key] = group.m[key] + group.im[key];
    for (const key of tallies) summary[key] += group[key];
    for (const key of plans) for (const metric of Object.keys(group[key])) summary[key][metric] += group[key][metric];
}
checkPower();
const output = JSON.stringify(summary);
console.log(output);
if (g5) writeFileSync(path.join(local, "g5-recall.json"), output + "\n");
const { discarded, verified, misses, plans: planned } = summary.total;
if (!planned || !discarded || discarded !== verified || misses || summary.timeouts || summary.matchLimits || summary.otherErrors || networkAttempts) {
    process.exitCode = 1;
}
release();
