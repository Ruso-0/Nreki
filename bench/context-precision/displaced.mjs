// Descriptive checks of saved text. These are not additional experimental arms.
import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { Gold, Row, shown, score } from "./report.mjs";
const lab = "D:/Nreki/.nreki/plan/context-precision-v2";
const records = fs.readFileSync(path.join(lab, "main.ndjson"), "utf8").trim().split("\n").map(line => Row.parse(JSON.parse(line)));
const gold = Gold.parse(JSON.parse(fs.readFileSync(path.join(lab, "main-gold.json"), "utf8")));
assert.equal(records.length, 92);
const rows = records.map(record => {
    const targets = gold[record.id];
    const evidence = (/** @type {typeof record.A} */ answer) => score(answer, targets, () => 0);
    const A = evidence(record.A), B = evidence(record.B);
    const [before, list = ""] = record.B.text.split("more candidates, best first:");
    const beforeList = evidence({ ...record.B, text: before });
    const listedRange = list.split("\n").some(item => targets.some(f => item.startsWith(f + ":L")));
    const [firstA, firstB] = [record.A, record.B].map(r => shown(r.text)[0]);
    const masked = (/** @type {string} */ text) => text.replace(/\n+\[Left out to stay within the time budget: [^\]]*\.\]\s*$/, "")
        .replace(/^not in the (?:files NREKI reads|indexed code): /gm, "not in scope: ");
    return {
        lang: record.lang, A, B, beforeList, listedRange,
        sameFirst: firstA?.file === firstB?.file,
        afterLines: firstB ? firstB.last - firstB.first + 1 : NaN,
        sameExceptNotice: masked(record.A.text) === masked(record.C.text),
        stageRecorded: [record.A, record.B, record.C].map(({ stages }) =>
            (stages?.searchMs ?? 0) > 0 || (stages?.symbolLookupMs ?? 0) > 0),
    };
});
/** @param {typeof rows} data */
function totals(data) {
    const plus = data.filter(r => !r.A.anyNamed && r.B.anyNamed);
    const loss = data.filter(r => r.A.top1 && !r.B.top1);
    return {
        n: data.length, sameFirst: data.filter(r => r.sameFirst).length,
        newlyNamed: plus.length, inCode: plus.filter(r => r.B.anyCode).length,
        newlyNamedWithoutCodeOrListedRange: plus.filter(r => !r.B.anyCode && !r.listedRange).length,
        onlyFollowingListHeading: plus.filter(r => !r.beforeList.anyNamed).length,
        firstLost: loss.length, firstLostStillInCode: loss.filter(r => r.B.anyCode).length,
        firstLostStillNamed: loss.filter(r => !r.B.anyCode && r.B.anyNamed).length,
        firstLostTo18Lines: loss.filter(r => r.afterLines === 18).length,
        sameExceptNoticeAC: data.filter(r => r.sameExceptNotice).length,
        internalSearchOrLookup: [0, 1, 2].map(i => data.filter(r => r.stageRecorded[i]).length),
    };
}
console.log(JSON.stringify({ all: totals(rows), es: totals(rows.filter(r => r.lang === "es")),
    en: totals(rows.filter(r => r.lang === "en")) }, null, 2));
