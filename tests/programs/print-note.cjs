/** Prints the note of the agent as it is on disk now. Usage: node print-note.cjs <memory.sqlite> */
const { DatabaseSync } = require("node:sqlite");

const db = new DatabaseSync(process.argv[2], { readOnly: true });
const row = db.prepare("SELECT value FROM notes WHERE key = 'nreki_scratchpad'").get();
if (!row) throw new Error("There is no note");
process.stdout.write(String(row.value));
