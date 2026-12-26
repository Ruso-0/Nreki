// Analyze saved answers, including the price of lists and hints. Keep code and queries private.
import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { get_encoding } from "tiktoken";
import { z } from "zod";
import { Gold, Row, score, shown } from "./report.mjs";

// The first lab saved the same rows, without relations.
/** @typedef {z.infer<typeof Row>["A"]} Answer */
/** @typedef {"top1" | "top3" | "anyCode" | "anyNamed" | "allNamed"} Quality */

const group = process.argv[2];
assert(["pilot", "main"].includes(group));
const root = "D:/Nreki/.nreki/plan";
const read = (/** @type {string} */ file, previous = false) => fs.readFileSync(path.join(root, previous ? "context-precision" : "context-precision-v2", group + file), "utf8");
const rows = read(".ndjson").trim().split("\n").map(line => Row.parse(JSON.parse(line)));
const old = new Map(read(".ndjson", true).trim().split("\n").map(line => Row.parse(JSON.parse(line))).map(r => [r.id, r]));
const gold = Gold.parse(JSON.parse(read("-gold.json")));
assert.equal(rows.length, group === "main" ? 92 : 8);
const totals = (/** @type {number[]} */ values) => {
    const sorted = values.toSorted((a,b) => a-b);
    const quantile = (/** @type {number} */ p) => +sorted[Math.ceil(p*sorted.length)-1].toFixed(4);
    return { n: values.length, p50: quantile(.5), p95: quantile(.95), max: quantile(1),
        total: +sorted.reduce((a,b) => a+b, 0).toFixed(4) };
};
const encoder = get_encoding("o200k_base");
const cost = (/** @type {string} */ text) => encoder.encode_ordinary(text).length;
try {
    const metrics = rows.map(row => {
        const first = old.get(row.id);
        assert(first?.input === row.input);
        const evaluate = (/** @type {Answer} */ response) => score(response, gold[row.id], cost);
        const a = evaluate(row.A), b = evaluate(row.B), prevA = evaluate(first.A), prevB = evaluate(first.B);
        const timings = row.B.relations;
        assert(row.A.relations && row.C.relations && timings, "Row without relations: " + row.id);
        assert.equal(row.A.relations.length + row.C.relations.length, 0);
        const text = row.B.text, fence = "\x60\x60\x60";
        const code = text.startsWith(fence) && text.lastIndexOf(fence) > 0
            ? text.slice(0, text.lastIndexOf(fence) + fence.length) : "";
        const raw = code.split("\n").filter(s => s !== fence && !/^\/\/ .+?:L\d+-L\d+\b/.test(s)).join("\n");
        return { id: row.id, lang: row.lang, a, b, prevA, prevB, code: cost(code), raw: cost(raw),
            passes: timings.length, ms: timings.reduce((sum, t) => sum+t[0], 0),
            passages: timings[0]?.[1], boosts: timings.reduce((sum,t) => sum+t[2], 0),
            eligible: shown(text).map(place => ({ hit: gold[row.id].includes(place.file), first: place.first, last: place.last })),
            graph: text.includes("dependency graph (still building)") };
    });
    /** @type {Quality[]} */
    const quality = ["top1","top3","anyCode","anyNamed","allNamed"];
    const wins = Object.fromEntries(quality.map(k => [k, {
        baseChanged: metrics.filter(r => r.prevA[k] !== r.a[k]).length,
        winVsV1: metrics.filter(r => !r.prevB[k] && r.b[k]).length,
        lossVsV1: metrics.filter(r => r.prevB[k] && !r.b[k]).length,
    }]));
    /** @type {{ group: string, wins: typeof wins, lostFirstInV1: number, recoveredFirst: number,
     *   full: ReturnType<typeof totals>, fenced: ReturnType<typeof totals>, bodyEstimate: ReturnType<typeof totals>,
     *   ramMs: ReturnType<typeof totals>, noRamPass: number, overOrEqual1ms: number, rewarded: number, graph: number,
     *   pilot?: { id: string, positions: (typeof metrics)[number]["eligible"], tokens: number, fenced: number,
     *     raw: number, ramMs: number, passages: number | undefined, boosts: number }[] }} */
    const result = {
        group, wins,
        lostFirstInV1: metrics.filter(r => r.prevA.top1 && !r.prevB.top1).length,
        recoveredFirst: metrics.filter(r => r.prevA.top1 && !r.prevB.top1 && r.b.top1).length,
        full: totals(metrics.map(r => r.b.tokens)), fenced: totals(metrics.map(r => r.code)),
        bodyEstimate: totals(metrics.map(r => r.raw)), ramMs: totals(metrics.map(r => r.ms)),
        noRamPass: metrics.filter(r => !r.passes).length,
        overOrEqual1ms: metrics.filter(r => r.ms >= 1).length,
        rewarded: metrics.filter(r => r.boosts).length, graph: metrics.filter(r => r.graph).length,
    };
    if (group === "pilot") result.pilot = metrics.map(r => ({
        id:r.id, positions:r.eligible, tokens:r.b.tokens, fenced:r.code, raw:r.raw,
        ramMs: +r.ms.toFixed(4), passages:r.passages, boosts:r.boosts,
    }));
    console.log(JSON.stringify(result, null, 2));
} finally { encoder.free(); }
