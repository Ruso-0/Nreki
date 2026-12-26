// Second, deliberately simpler count for this corpus only. A different format
// must be inspected if whole files, abbreviated bodies or helper sections appear.
import assert from "node:assert/strict";
import fs from "node:fs";
import { z } from "zod";
import { Gold, Row, score } from "./report.mjs";

const Summary = z.object({ all: z.object({ sameAC: z.number() }) });

const fence = "\x60\x60\x60";
for (const split of ["pilot", "main"]) {
    const prefix = "D:/Nreki/.nreki/plan/context-precision-v2/" + split;
    const rows = fs.readFileSync(prefix + ".ndjson", "utf8").trim().split("\n").map(line => Row.parse(JSON.parse(line)));
    const gold = Gold.parse(JSON.parse(fs.readFileSync(prefix + "-gold.json", "utf8")));
    const summary = Summary.parse(JSON.parse(fs.readFileSync(prefix + "-summary.json", "utf8")));
    assert.equal(rows.length, split === "pilot" ? 8 : 92);
    let responses = 0, different = 0, differentCode = 0, noticeOnly = 0, noCode = 0;
    const code = (/** @type {string} */ text) => text.includes(fence) ? text.slice(0, text.lastIndexOf(fence)) : "";
    const scope = (/** @type {string} */ text) => text.replace(/\n+\[Left out to stay within the time budget: [^\]]*\.\]\s*$/, "")
        .replace(/^not in the (?:files NREKI reads|indexed code): /gm, "not in scope: ");
    for (const row of rows) {
        if (row.A.exception || row.C.exception || row.A.error !== row.C.error || row.A.text !== row.C.text) {
            different++;
            differentCode += Number(code(row.A.text) !== code(row.C.text));
            noticeOnly += Number(!row.A.exception && !row.C.exception && row.A.error === row.C.error &&
                scope(row.A.text) === scope(row.C.text));
        }
        /** @type {("A" | "B" | "C")[]} */
        const arms = ["A", "B", "C"];
        for (const key of arms) {
            const { text, error, exception } = row[key], targets = gold[row.id];
            const response = error || exception ? "" : text;
            const paths = [...new Set([...code(response).matchAll(/^\/\/ (.+?):L\d+-L\d+(?:\s|$)/gm)].map(m => m[1]))];
            if (response.includes(fence)) assert(response.startsWith(fence + "\n// ") && paths.length);
            else noCode++;
            const s = score(row[key], targets, () => 0);
            assert.equal(s.top1, targets.includes(paths[0]));
            assert.equal(s.top3, paths.slice(0, 3).some(f => targets.includes(f)));
            assert.equal(s.anyCode, paths.some(f => targets.includes(f)));
            assert.equal(s.anyNamed, targets.some(f => response.includes(f)));
            assert.equal(s.allNamed, targets.every(f => response.includes(f)));
            responses++;
        }
    }
    assert.equal(rows.length - different, summary.all.sameAC);
    console.log({ split, responses, noCode, different, differentCode, noticeOnly });
}
