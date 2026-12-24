// Supplementary analysis of the saved responses. No queries and no selection of new weights.
import fs from "node:fs";
import assert from "node:assert/strict";
import path from "node:path";
import { score, shown } from "./report.mjs";

const lab = "D:/Nreki/.nreki/plan/context-precision-v2";
const group = process.argv[2];
assert(["pilot", "main"].includes(group));
const read = suffix => fs.readFileSync(path.join(lab, group + suffix), "utf8");
const summary = JSON.parse(read("-summary.json"));
const records = read(".ndjson").trim().split("\n").map(JSON.parse);
const gold = JSON.parse(read("-gold.json"));
const keys = ["A", "B", "C"];
const metrics = ["top1", "top3", "anyCode", "anyNamed", "allNamed"];
const rows = records.map(record => {
    const line = { id: record.id, lang: record.lang, order: record.order };
    for (const arm of keys) {
        const answer = record[arm];
        const s = score(answer, gold[record.id], () => 0);
        line[arm] = {
            ...s, graph: answer.text.includes("dependency graph (still building)"),
            textFiles: answer.text.includes("text files that are not code (still being read)"),
            exact: /^Exact search reached .* limit/im.test(answer.text),
            different: arm !== "A" && (!!answer.exception || !!record.A.exception ||
                answer.error !== record.A.error || answer.text !== record.A.text),
            first: shown(answer.text)[0]?.file,
            bodies: answer.text.split("\x60\x60\x60").filter((_, i) => i % 2 === 1),
        };
    }
    return line;
});
assert.equal(rows.length, summary.all.n);
function count(list) {
    const fields = [...metrics, "timeout", "graph", "textFiles", "exact"];
    return Object.fromEntries(keys.map(k => [k, Object.fromEntries(fields.map(f =>
        [f, list.filter(r => r[k][f]).length]))]));
}
const all = count(rows);
for (const arm of keys) for (const m of metrics) assert.equal(all[arm][m], summary.all[arm][m]);
const full = rows.filter(r => keys.every(k => !r[k].timeout));
const control = rows.filter(r => r.C.different);
const deltas = rows.map(r => ({
    id: r.id, lang: r.lang, order: r.order,
    gained: metrics.filter(m => !r.A[m] && r.B[m]), lost: metrics.filter(m => r.A[m] && !r.B[m]),
    timed: keys.filter(k => r[k].timeout),
})).filter(r => r.gained.length || r.lost.length);
const sameBody = r => JSON.stringify(r.A.bodies) === JSON.stringify(r.C.bodies);
const ofInterest = rows.filter(r => r.A.top1 !== r.B.top1);
const changes = Object.fromEntries(["A", "B"].map(winner => {
    const subset = ofInterest.filter(r => r[winner].top1);
    const other = winner === "A" ? "B" : "A";
    return [winner, { firstOnly: subset.filter(r => r[other].anyCode).length,
        candidateOnly: subset.filter(r => !r[other].anyCode && r[other].anyNamed).length,
        absent: subset.filter(r => !r[other].anyNamed).length,
        withAnyDeadline: subset.filter(r => keys.some(k => r[k].timeout)).length }];
}));
const result = {
    group, all, withoutAnyDeadline: { n: full.length, counts: count(full) },
    changedControl: { n: control.length, sameBody: control.filter(sameBody).length,
        order: Object.fromEntries(["ABC","BCA","CAB"].map(o => [o, control.filter(r => r.order === o).length])),
        affectedMetrics: metrics.filter(m => control.some(r => r.A[m] !== r.C[m])) },
    top1ByWinner: changes,
    deltas,
};
console.log(JSON.stringify(result, null, 2));
