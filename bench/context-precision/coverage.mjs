// Extra diagnostics, deliberately not a score. A line range may be very short.
import fs from "node:fs";
import assert from "node:assert/strict";
import { Gold, Row, shown } from "./report.mjs";
const prefix = "D:/Nreki/.nreki/plan/context-precision-v2/main";
const read = (/** @type {string} */ tail) => fs.readFileSync(prefix + tail, "utf8");
const labels = Gold.parse(JSON.parse(read("-gold.json")));
const rows = read(".ndjson").trim().split("\n").map(line => Row.parse(JSON.parse(line)));
assert.equal(rows.length, 92);
const hits = (/** @type {string} */ text, /** @type {string[]} */ paths) => shown(text).filter(r => paths.includes(r.file));
const measures = rows.map(r => {
    const targets = labels[r.id];
    const a = hits(r.A.text, targets), b = hits(r.B.text, targets);
    const commentsOnly = b.length > 0 && b.every(place => {
        if (!place.file.endsWith(".py")) return false;
        const source = r.B.text.split("\n");
        const at = source.findIndex(line => line.startsWith("// " + place.file + ":L" + place.first + "-"));
        const body = source.slice(at + 1, at + 2 + place.last - place.first).filter(s => s.trim());
        return at >= 0 && body.length > 0 && body.every(s => s.trim().startsWith("# "));
    });
    const lines = (/** @type {ReturnType<typeof shown>} */ blocks) => Math.max(0, ...blocks.map(x => x.last - x.first + 1));
    return { id: r.id, lang: r.lang, commentsOnly, A: lines(a), B: lines(b), filesA: new Set(a.map(p => p.file)),
        filesB: new Set(b.map(p => p.file)) };
});
const gained = measures.filter(r => !r.A && r.B), lost = measures.filter(r => r.A && !r.B);
const moved = measures.filter(r => r.A && r.B && ![...r.filesA].some(p => r.filesB.has(p)));
const counts = (/** @type {"A" | "B"} */ key) => [1, 2, 3, 5, 10].map(lines => [lines, measures.filter(r => r[key] >= lines).length]);
console.log(JSON.stringify({
    minimumLines: { A: counts("A"), B: counts("B") },
    gained: gained.map(({ id, lang, B }) => ({ id, lang, B })),
    lost: lost.map(({ id, lang, A }) => ({ id, lang, A })),
    changedTargets: moved.length, gainedOnlyPythonComments: gained.filter(r => r.commentsOnly).map(r => r.id),
}, null, 2));
