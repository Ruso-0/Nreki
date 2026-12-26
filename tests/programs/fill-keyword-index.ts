/**
 * An index of 1.6 million pairs of words, nearly all different, in a process with little memory: prints the row that a
 * question finds and the megabytes of the blocks. Usage: node --max-old-space-size=128 --import tsx fill-keyword-index.ts
 */
import { KeywordIndex } from "../../src/search/keyword-index.js";

const index = new KeywordIndex();
let seed = 7;
const word = (): number => 1000 + ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) >>> 8) % 3000;
for (let i = 1; i <= 16000; i++) {
    index.insert(i, "head", "src/" + i % 500 + ".ts", [Array.from({ length: 100 }, word).join(" ")]);
}
index.insert(20000, "needle", "found.ts", ["1000 2000"]);
// One string: with FORCE_COLOR, console.log colours a number even into a pipe.
console.log(index.searchPassages("needle 1000 2000", 1)[0].rowid + " " + Math.round(process.memoryUsage().arrayBuffers / 2 ** 20));
