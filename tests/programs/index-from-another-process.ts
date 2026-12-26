/**
 * Another NREKI over the same project and the same shared.db: it writes some files, indexes them and saves.
 * Usage: tsx index-from-another-process.ts <root> [<file name> <text>]...
 */
import fs from "node:fs";
import path from "node:path";
import { NrekiEngine } from "../../src/engine.js";

const [root, ...files] = process.argv.slice(2);
const engine = new NrekiEngine({ watchPaths: [root], dbPath: path.join(root, "shared.db") });
try {
    await engine.ensureIndexed();
    for (let i = 0; i < files.length; i += 2) {
        const file = path.join(root, files[i]);
        fs.writeFileSync(file, files[i + 1]);
        await engine.indexFile(file);
    }
} finally {
    engine.shutdown();
}
