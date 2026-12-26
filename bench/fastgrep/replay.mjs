// Compare complete handler responses, including errors, on one fixed tree.
// Usage after prepare.mjs and extract.mjs:
//   node bench/fastgrep/replay.mjs base
//   node bench/fastgrep/replay.mjs check [include_ranges=false]
// All source patterns, returned snippets and mismatching row numbers stay local.
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { isJsonObject } from "../../dist/utils/json.js";
import { load } from "../built.mjs";

/**
 * @typedef {import("../../src/utils/json.js").JsonObject} JsonObject
 * @typedef {{ original: boolean, regex: boolean, error: boolean, calls: number, scanned: number, ms: number,
 *     equal: boolean, bytes: number }} Row
 */
// What fast_grep reads of a recorded call. A switch that is not true or false counts for nothing, there as here.
const flag = z.boolean().optional().catch(undefined);
const Call = z.object({
    action: z.string(), query: z.string().optional(), path: z.string().optional(), glob: z.string().optional(),
    limit: z.number().optional(), context_lines: z.number().optional(), group_by: z.string().optional(),
    regex: flag, ignore_case: flag, symbol_ranges: flag,
}).catchall(z.json());

const [mode, ...switches] = process.argv.slice(2);
if (!["base", "check"].includes(mode)) throw Error("Specify base or check");
/** @type {Record<string, boolean>} */
const extra = {};
for (const option of switches) {
    const m = /^(?:--)?((?:include_|show_)?(?:symbol_)?ranges?)=(true|false)$/.exec(option);
    if (mode !== "check" || !m) throw Error("Only a boolean range option is supported in check mode");
    extra[m[1]] = m[2] === "true";
}
const local = path.resolve(".nreki/fgv2");
// Private calls can request inclusive ranges. The first compatible reference is ac0d3a3.
const dist = mode === "base" ? path.join(local, "phase1/dist") : path.resolve("dist");
const root = readFileSync(path.join(local, "root.txt"), "utf8").trim();
const input = readFileSync(path.join(local, "queries.jsonl"), "utf8");
const digest = createHash("sha256").update(root).update("\0").update(input).digest("hex");
const recorded = input.trimEnd().split("\n").map(line => {
    const query = JSON.parse(line);
    if (!isJsonObject(query)) throw Error("queries.jsonl holds a line that is not an object");
    return query;
});
// The server refuses a call with a value of another type, such as limit: "20", so there is no answer to repeat.
const original = recorded.filter(query => Call.safeParse(query).success);
const expanded = original.filter(q => q.path || q.glob).map(({ path, glob, ...query }) => query);
const queries = original.concat(expanded);
const baseFile = path.join(local, "replay-base.jsonl");
const expected = mode === "check" ? readFileSync(baseFile, "utf8").trimEnd().split("\n") : null;
if (expected && (expected.shift() !== JSON.stringify({ digest }) || expected.length !== queries.length)) {
    throw Error("Different corpus or root. Run base again.");
}
/** @param {string} file @param {string} body */
function save(file, body) {
    const prior = lstatSync(file, { throwIfNoEntry: false });
    if (prior && (!prior.isFile() || prior.nlink !== 1)) throw Error("Refusing linked output");
    writeFileSync(file, body, { mode: 0o600 });
}

process.env.NREKI_SEMANTIC = "off";
process.env.NREKI_NATIVE = "0";
process.env.NREKI_PROJECT_ROOT = root;
const built = pathToFileURL(dist + path.sep);
const { NrekiEngine } = await load(built, "engine.js");
const { handleFastGrep } = await load(built, "handlers/navigate.js");
const { logger } = await load(built, "utils/logger.js");
logger.info = () => {}; // Engine usage logs can include per-query details.
const engine = new NrekiEngine({ dbPath: ":memory:", watchPaths: [root], wasmDir: path.resolve("wasm") });
/** @type {Row[]} */
const rows = [];
const output = [JSON.stringify({ digest })];
// Count actual searches separately from path errors and results requiring a
// case-insensitive retry. A scoped query with no files does not scan any text.
const grep = engine.fastGrep.bind(engine);
let calls = 0, scanned = 0;
/** @type {typeof grep} */
const counting = async (term, limit, opts) => {
    calls++;
    const hits = await grep(term, limit, opts);
    if (!opts?.coverage) throw Error("fast_grep was called without coverage");
    scanned += opts.coverage.examined + opts.coverage.text;
    return hits;
};
engine.fastGrep = counting;
try {
    await engine.ensureIndexed();
    await engine.startWatcher();
    if (!engine.hasFreshIndex() || !engine.hasIndexedFiles()) throw Error("Index did not reconcile");
    for (const [i, params] of queries.entries()) {
        calls = scanned = 0;
        // project_root belongs to the MCP router. Only this fixed root is
        // available. Keep path verbatim so absolute paths hit the normal jail.
        const { project_root, ...args } = params;
        const call = Call.parse({ ...args, ...extra });
        const start = performance.now();
        const result = await handleFastGrep(call, { engine }).catch(() => {
            throw Error("Handler exception at replay row " + (i + 1));
        });
        const ms = performance.now() - start;
        const bytes = Buffer.from(JSON.stringify({ isError: !!result.isError, content: result.content }));
        const equal = expected === null || bytes.equals(Buffer.from(expected[i]));
        if (mode === "base") output.push(bytes.toString());
        rows.push({ original: i < original.length, regex: params.regex === true, error: !!result.isError,
            calls, scanned, ms, equal, bytes: bytes.length });
    }
} finally {
    engine.shutdown();
}
if (mode === "base") save(baseFile, output.join("\n") + "\n");
/** @param {Row[]} group */
function percentiles(group) {
    const times = group.map(row => row.ms).sort((a, b) => a - b);
    return times.length ? [0.50, 0.95].map(p => +times[Math.ceil(times.length * p) - 1].toFixed(3)) : null;
}
/** @param {Row[]} group */
function summarize(group) {
    const scanned = group.filter(r => r.scanned > 0);
    return { n: group.length, errors: group.filter(r => r.error).length, mismatches: group.filter(r => !r.equal).length,
        engineCalls: group.reduce((sum, row) => sum + row.calls, 0),
        p50p95Ms: percentiles(group), scanned: scanned.length, scannedP50p95Ms: percentiles(scanned) };
}
/** @type {Record<string, string | number | Record<string, boolean> | Record<"regex" | "literal", ReturnType<typeof summarize>>>} */
const summary = { mode, extra, refused: recorded.length - original.length };
/** @type {[string, Row[]][]} */
const blocks = [["original", rows.slice(0, original.length)], ["expanded", rows.slice(original.length)], ["all", rows]];
for (const [label, group] of blocks) {
    summary[label] = { regex: summarize(group.filter(r => r.regex)), literal: summarize(group.filter(r => !r.regex)) };
}
save(path.join(local, "replay-" + mode + ".json"), JSON.stringify({ summary, rows }) + "\n");
console.log(JSON.stringify(summary));
if (rows.some(r => !r.equal)) process.exitCode = 1;
