/**
 * A second NREKI process for tests/memory-processes.test.ts, run with tsx.
 *
 *   engram <root> <dbPath> <file> <symbol> <text> <clockSkewMs>
 *       Anchors an engram through the engram tool and prints its reply as JSON. A clock skew
 *       makes this process see every lock as that much older, as if the process holding it
 *       had been suspended for that long.
 *   hold-index <root> <dbPath> <marker>
 *       Saves the index and stops just before publishing it, after writing <marker>: it keeps
 *       whatever lock that save holds until the process is killed.
 *   migrate-and-die <root> <dbPath>
 *       Opens the database, importing a 13.5 image's memory, and exits without closing it.
 */
import fs from "node:fs";
import path from "node:path";
import { NrekiDB } from "../src/database.js";
import { NrekiEngine } from "../src/engine.js";
import { handleEngram } from "../src/handlers/guard.js";
import type { RouterDependencies } from "../src/router.js";

async function engram(root: string, dbPath: string, file: string, symbol: string, text: string, skew: number): Promise<void> {
    if (skew) {
        const realNow = Date.now.bind(Date);
        Date.now = () => realNow() + skew;
    }
    // Its final save must not wait 15 s for an index lock the test process holds.
    NrekiDB.LOCK_WAIT_MS = 300;
    const engine = new NrekiEngine({ dbPath, watchPaths: [root] });
    const reply = await handleEngram({ action: "engram", path: file, symbol, text }, { engine } as RouterDependencies);
    try {
        engine.shutdown();
    } catch {
        // The test process holds the index lock: this index is not saved, the engram already was.
    }
    process.stdout.write(JSON.stringify({ text: reply.content[0].text, isError: reply.isError === true }));
}

async function holdIndex(root: string, dbPath: string, marker: string): Promise<void> {
    const db = new NrekiDB(dbPath, root);
    await db.initialize();
    const realRename = fs.renameSync;
    fs.renameSync = (from: fs.PathLike, to: fs.PathLike): void => {
        if (path.resolve(String(to)) === path.resolve(dbPath)) {
            fs.writeFileSync(marker, String(process.pid));
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 120_000);
        }
        realRename(from, to);
    };
    db.save();
}

/** Opens the database (which imports the old memory) and dies without closing it. */
async function migrateAndDie(root: string, dbPath: string): Promise<void> {
    const db = new NrekiDB(dbPath, root);
    await db.initialize();
    process.exit(0);
}

const [command, ...args] = process.argv.slice(2);
if (command === "migrate-and-die") {
    const [root, dbPath] = args;
    await migrateAndDie(root, dbPath);
} else if (command === "engram") {
    const [root, dbPath, file, symbol, text, skew] = args;
    await engram(root, dbPath, file, symbol, text, Number(skew));
} else if (command === "hold-index") {
    const [root, dbPath, marker] = args;
    await holdIndex(root, dbPath, marker);
} else {
    throw new Error(`unknown command: ${command}`);
}
