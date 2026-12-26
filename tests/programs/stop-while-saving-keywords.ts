/** Starts to save a keyword index and ends before it is published. Usage: tsx stop-while-saving-keywords.ts <file> */
import { KeywordIndex } from "../../src/search/keyword-index.js";
import { writeKeywords } from "../../src/search/keyword-snapshot.js";

const index = new KeywordIndex();
index.insert(1, "interrupted", "pending.ts");
const writer = writeKeywords(process.argv[2], {
    root: "test", owner: "test", schema: "test", generation: "test", rows: "test",
}, index.freeze(), () => true, () => false);
if (writer.next().done) process.exit(1);
process.exit(0); // Do not unwind the generator or publish the signature.
