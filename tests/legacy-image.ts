/**
 * Test helper: a .nreki.db as NREKI 13.5 and earlier left it, with memory (engrams, memorize
 * notes, the plan pointer) inside the image, its owner signed and its memory signed by digest.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import initSqlJs, { type SqlValue } from "sql.js";
import { NrekiDB } from "../src/database.js";
import { signState } from "../src/utils/trust.js";

const LEGACY_KEYS = ["nreki_scratchpad", "nreki_master_plan"];
export type LegacyEngram = [path: string, symbol: string, astHash: string, insight: string];

export async function writeLegacyImage(dbPath: string, root: string | undefined, engrams: LegacyEngram[], notes: Record<string, string>): Promise<void> {
    const seed = new NrekiDB(dbPath, root);
    await seed.initialize();
    seed.close();
    const SQL = await initSqlJs();
    const image = new SQL.Database(fs.readFileSync(dbPath));
    try {
        for (const row of engrams) image.run("INSERT INTO engrams (path, symbol_name, ast_hash, insight) VALUES (?, ?, ?, ?)", row);
        for (const [key, value] of Object.entries(notes)) image.run("INSERT OR REPLACE INTO metadata (key, value) VALUES (?, ?)", [key, value]);
        const digest = crypto.createHash("sha256");
        for (const r of image.exec("SELECT path, symbol_name, ast_hash, insight FROM engrams ORDER BY path, symbol_name")[0]?.values ?? []) {
            digest.update(`E\u0000${r.map(String).join("\u0000")}\n`);
        }
        for (const key of LEGACY_KEYS) digest.update(`M\u0000${key}\u0000${notes[key] ?? "\u0001absent"}\n`);
        image.run("INSERT OR REPLACE INTO metadata (key, value) VALUES ('memory_tag', ?)", [signState("memory", digest.digest("hex"))]);
        fs.writeFileSync(dbPath, image.export());
    } finally {
        image.close();
    }
}

/** The image's own memory rows, as a NREKI 13.5 process would load them. */
export async function legacyMemoryIn(dbPath: string): Promise<{ engrams: SqlValue[][]; notes: SqlValue[][] }> {
    const SQL = await initSqlJs();
    const image = new SQL.Database(fs.readFileSync(dbPath));
    try {
        return {
            engrams: image.exec("SELECT path, symbol_name, ast_hash, insight FROM engrams ORDER BY path")[0]?.values ?? [],
            notes: image.exec("SELECT key, value FROM metadata WHERE key IN ('nreki_scratchpad', 'nreki_master_plan') ORDER BY key")[0]?.values ?? [],
        };
    } finally {
        image.close();
    }
}
