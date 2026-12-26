// Synthetic bodies only. Confirm the difference between a path and a delivered source excerpt.
import assert from "node:assert/strict";
import { score, shown } from "./report.mjs";

const fence = "```";
const wrap = (/** @type {string[]} */ ...lines) => [fence, ...lines, fence].join("\n");
const target = "app/cache.ts", code = "// app/cache.ts:L8-L9 in save (L5-L15)";
const evaluate = (/** @type {string} */ text, file = target) => score({ text }, [file], () => 0);
const other = wrap("// app/head.ts:L1-L1", "const s = 1;");
const pathOnly = evaluate(other + "\nmore candidates, best first:\n" + target + ":L8-L9");
assert(pathOnly.anyNamed && !pathOnly.anyCode && !pathOnly.top1 && !pathOnly.top3);
assert(!evaluate(other + "\nmore candidates, best first:\nlib/" + target + ":L8-L9").anyNamed);
assert(!evaluate(other + "\nmore candidates, best first:\n" + target + "x:L8-L9").anyNamed);
assert(!evaluate(wrap(code, "// same code as app/head.ts")).anyCode);
assert(!evaluate(wrap(code, "// full body: compress focus:save")).anyCode);
assert(!evaluate(wrap(code, "// [Engram save]: keep output stable")).anyCode);
const repeated = wrap("// app/head.ts:L1-L1", "a", "", "// app/head.ts:L9-L9", "b", "",
    "// app/next.ts:L1-L1", "c", "", code, "save(item);", "return;");
const third = evaluate(repeated.replaceAll("\n", "\r\n"));
assert(!third.top1 && third.top3 && third.anyCode && third.allNamed);
assert.deepEqual(third.ranges, [{ position: 3, first: 8, last: 9 }]);
assert.equal(shown(wrap("// app/cache.ts (whole file, 2L)", "a", "b"))[0].last, 2);
assert(!evaluate(repeated + "\nmore candidates, best first:\napp/missing.ts", "app/missing.ts").anyCode);
assert(evaluate(other + "\n\n[Left out to stay within the time budget: dependency graph (still building).]").timeout);
assert(evaluate(other + "\nExact search reached its 600 ms limit. Terms left unchecked: entry").timeout);
assert(!score({ text: repeated, error: true }, [target], () => 0).anyCode);
console.log("Scoring assertions passed.");
