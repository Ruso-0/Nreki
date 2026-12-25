/**
 * trust-db.ts — `nreki trust-db`: a PERSON adopts quarantined NREKI memory.
 *
 * Unsigned state (written by NREKI <= 12.0.0, copied from another machine, or
 * shipped with a repository) is moved to .nreki/quarantine/ and never loaded
 * (utils/trust.ts). This command shows what a quarantined database, memory
 * file or pins file contains and, after "yes" typed in an interactive terminal,
 * copies its engrams, memorize notes and plan pointer into the current memory
 * (.nreki/memory.sqlite, signed per row) and re-signs its pins. Without a TTY it refuses: an agent's shell tool has
 * none, so a planted instruction cannot make the agent trust planted memory.
 */

import fs from "fs";
import path from "path";
import readline from "readline";
import initSqlJs from "sql.js";
import { NrekiDB } from "../database.js";
import { unsignedMemoryIn, type MemoryWrite } from "../memory-store.js";
import { trustKeyProblem } from "../utils/trust.js";
import { adoptPins, type PinnedRule } from "../pin-memory.js";
import { isJsonObject, type Json, jsonAt } from "../utils/json.js";
import { safePath, unsafeWriteTarget } from "../utils/path-jail.js";
import { ENGRAM_MAX_CHARS } from "../utils/engram-identity.js";
import { codeOf, messageOf } from "../utils/errors.js";

export interface QuarantinedEngram { path: string; symbol: string; astHash: string; insight: string }

export interface QuarantinedMemory { file: string; engrams: QuarantinedEngram[]; scratchpad: string | null; plan: string | null }

export interface QuarantineReport {
    /** A .nreki.db whose owner or memory signature failed (its engrams and notes, NREKI 13.5 and earlier). */
    db?: QuarantinedMemory;
    /** A copy of .nreki/memory.sqlite, offering only the rows this user did not sign. */
    memory?: QuarantinedMemory;
    pins?: { file: string; pins: PinToReview[] };
}

/** What the owner reads of a quarantined pin, and what is restored of it. */
type PinToReview = Pick<PinnedRule, "id" | "text">;

function pinToReview(item: Json): PinToReview | null {
    if (!isJsonObject(item) || Object.hasOwn(item, "__proto__")) return null;
    const { id, text } = item;
    return typeof id === "string" && typeof text === "string" ? { id, text } : null;
}

const quarantineDir = (root: string) => path.join(root, ".nreki", "quarantine");

function newest(dir: string, prefix: string): string | null {
    let entries: string[];
    try { entries = fs.readdirSync(dir); } catch { return null; }
    // An alternate spelling can be the same file on this volume. Ask the directory itself,
    // so a case-sensitive project continues to offer only the requested index's backups.
    const hits = entries.filter(name => name.toLowerCase().startsWith(prefix))
        .map(name => prefix + name.slice(prefix.length))
        .filter(name => fs.existsSync(path.join(dir, name))).sort();
    return hits.length > 0 ? path.join(dir, hits[hits.length - 1]) : null;
}

/** What the newest quarantined database and pins file contain (read-only). */
export async function inspectQuarantine(projectRoot: string): Promise<QuarantineReport> {
    const report: QuarantineReport = {};
    const dir = quarantineDir(projectRoot);
    // A quarantine reached through a link is not this project's: nothing to offer.
    if (unsafeWriteTarget(projectRoot, path.join(dir, "x"))) return report;

    const dbFile = newest(dir, ".nreki.db.");
    if (dbFile) {
        const SQL = await initSqlJs();
        const db = new SQL.Database(fs.readFileSync(dbFile));
        try {
            const rows = (sql: string) => { try { return db.exec(sql)[0]?.values ?? []; } catch { return []; } };
            const meta = (key: string): string | null => {
                try {
                    const stmt = db.prepare("SELECT value FROM metadata WHERE key = ?");
                    try {
                        stmt.bind([key]);
                        return stmt.step() ? String(stmt.get()[0]) : null;
                    } finally {
                        stmt.free();
                    }
                } catch { return null; }
            };
            report.db = {
                file: dbFile,
                engrams: rows("SELECT path, symbol_name, ast_hash, insight FROM engrams").map(r => ({
                    path: String(r[0]), symbol: String(r[1]), astHash: String(r[2]), insight: String(r[3]),
                })),
                scratchpad: meta("nreki_scratchpad"),
                plan: meta("nreki_master_plan"),
            };
        } finally {
            db.close();
        }
    }

    const memoryFile = newest(dir, "memory.sqlite.");
    const unsigned = memoryFile ? unsignedMemoryIn(memoryFile) : null;
    if (memoryFile && unsigned) {
        report.memory = {
            file: memoryFile,
            engrams: unsigned.engrams,
            scratchpad: unsigned.notes.get("nreki_scratchpad") ?? null,
            plan: unsigned.notes.get("nreki_master_plan") ?? null,
        };
    }

    const pinsFile = newest(dir, "pins.json.");
    if (pinsFile) {
        try {
            const raw = JSON.parse(fs.readFileSync(pinsFile, "utf-8"));
            const list = Array.isArray(raw) ? raw : jsonAt(raw, "pins");
            if (Array.isArray(list)) report.pins = { file: pinsFile, pins: list.map(pinToReview).filter(pin => pin !== null) };
        } catch { /* unreadable: nothing to offer */ }
    }
    return report;
}

/** PIDs of NREKI servers alive for this project (they hold the DB in RAM and would overwrite it). */
export function liveServers(projectRoot: string): number[] {
    const dir = path.join(projectRoot, ".nreki", "sessions");
    let entries: string[];
    try { entries = fs.readdirSync(dir); } catch { return []; }
    return entries.map(e => Number.parseInt(e, 10)).filter(pid => {
        if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return false;
        try { process.kill(pid, 0); return true; } catch (err) { return codeOf(err) === "EPERM"; }
    });
}

/**
 * What a restoration did. `rejected`: entries the normal tools would refuse, never restored.
 * `failed`: entries whose write failed (a locked file, a full disk); their source stays in the
 * quarantine, so the next run offers it again.
 */
export interface AdoptionResult { engrams: number; notes: boolean; plan: boolean; pins: number; rejected: string[]; failed: string[] }

/** Copy the reviewed quarantined memory into the current signed state. Existing entries win. */
export async function adoptQuarantine(
    projectRoot: string,
    report: QuarantineReport,
    dbPath: string = path.join(projectRoot, ".nreki.db"),
): Promise<AdoptionResult> {
    const live = liveServers(projectRoot);
    if (live.length > 0) {
        throw new Error(`a NREKI server is running for this project (pid ${live.join(", ")}); close the agent session first`);
    }
    const keyProblem = trustKeyProblem();
    if (keyProblem) throw new Error(`the trust key is unavailable (${keyProblem}): restored memory could not be verified later`);
    const result: AdoptionResult = { engrams: 0, notes: false, plan: false, pins: 0, rejected: [], failed: [] };

    // Everything adopted must be something the normal tools would have accepted
    // (S-03): inside the project, within the same size limits, no control chars.
    const sources = [report.db, report.memory].filter((source): source is QuarantinedMemory => source !== undefined);
    const restored: string[] = [];
    if (sources.length > 0) {
        const db = new NrekiDB(dbPath, projectRoot);
        await db.initialize();
        try {
            for (const source of sources) {
                const failures = result.failed.length;
                adoptMemory(db, projectRoot, source, result);
                if (result.failed.length === failures) restored.push(source.file);
            }
        } finally {
            db.close();
        }
    }

    if (report.pins) {
        const r = adoptPins(projectRoot, report.pins.pins);
        result.pins = r.adopted;
        result.rejected.push(...r.rejected.map(reason => `pin: ${reason}`));
    }

    // Restored files leave the quarantine so they are not offered again (never through a link).
    // A source with a failed write stays there, and the next run offers it again.
    const adopted = path.join(quarantineDir(projectRoot), "adopted");
    if (!unsafeWriteTarget(projectRoot, path.join(adopted, "x"))) {
        fs.mkdirSync(adopted, { recursive: true });
        for (const f of [...restored, report.pins?.file]) {
            if (f) try { fs.renameSync(f, path.join(adopted, path.basename(f))); } catch { /* best effort */ }
        }
    }
    return result;
}

const CONTROL_EXCEPT_NEWLINE = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/;
const SCRATCHPAD_MAX_CHARS = 5000;

/** Copies one quarantined memory into the current one. Existing entries win; each write is checked. */
function adoptMemory(
    db: NrekiDB,
    projectRoot: string,
    source: QuarantinedMemory,
    result: AdoptionResult,
): void {
    const saved = (label: string, written: MemoryWrite): boolean => {
        if (written.state === "saved") return true;
        result.failed.push(`${label}: not written (${written.reason})`);
        return false;
    };
    for (const e of source.engrams) {
        const label = `engram ${e.path} :: ${e.symbol}`;
        let abs: string;
        try { abs = safePath(projectRoot, e.path); } catch { result.rejected.push(`${label}: outside the project`); continue; }
        if (e.insight.length > ENGRAM_MAX_CHARS) { result.rejected.push(`${label}: longer than ${ENGRAM_MAX_CHARS} chars`); continue; }
        if (CONTROL_EXCEPT_NEWLINE.test(e.insight) || CONTROL_EXCEPT_NEWLINE.test(e.symbol)) {
            result.rejected.push(`${label}: control characters`);
            continue;
        }
        if (db.getEngramsForFile(abs).has(e.symbol)) continue;
        if (saved(label, db.upsertEngram(abs, e.symbol, e.astHash, e.insight))) result.engrams++;
    }
    const notes = source.scratchpad;
    if (notes !== null && db.getMemoryNote("nreki_scratchpad") === null) {
        if (notes.length > SCRATCHPAD_MAX_CHARS || CONTROL_EXCEPT_NEWLINE.test(notes)) {
            result.rejected.push(`memorize notes: over ${SCRATCHPAD_MAX_CHARS} chars or control characters`);
        } else if (saved("memorize notes", db.writeMemory({ notes: [["nreki_scratchpad", notes]] }))) {
            result.notes = true;
        }
    }
    const plan = source.plan;
    if (plan !== null && db.getMemoryNote("nreki_master_plan") === null) {
        let inside = false;
        try { safePath(projectRoot, plan); inside = true; } catch { /* rejected below */ }
        if (!inside) {
            result.rejected.push(`plan pointer ${plan}: outside the project or a sensitive file`);
        } else if (saved(`plan pointer ${plan}`, db.writeMemory({ notes: [["nreki_master_plan", plan]] }))) {
            result.plan = true;
        }
    }
}

/**
 * Untrusted text for the terminal: nothing is truncated (the person approves
 * exactly what they read) and every control character is made visible, so an
 * ESC/CR sequence cannot rewrite or hide part of the preview (S-03).
 */
export function showUntrusted(s: string): string {
    return s
        .replace(/\r\n|\n/g, "⏎ ")
        .replace(/[\u0000-\u001f\u007f-\u009f]/g, ch => `\\x${ch.charCodeAt(0).toString(16).padStart(2, "0")}`);
}

/** CLI entry. Returns the process exit code. */
export async function runTrustDbCli(projectRoot: string): Promise<number> {
    const out = (s: string) => process.stdout.write(s + "\n");
    if (!process.stdin.isTTY || !process.stdout.isTTY) {
        process.stderr.write(
            "nreki trust-db must be run by a person in an interactive terminal: it restores memory that the agent " +
            "will treat as its own notes.\n",
        );
        return 2;
    }
    const report = await inspectQuarantine(projectRoot);
    if (!report.db && !report.memory && !report.pins) {
        out("Nothing in .nreki/quarantine to restore.");
        return 0;
    }
    for (const [label, source] of [["Quarantined database", report.db], ["Quarantined memory file", report.memory]] as const) {
        if (!source) continue;
        out(`${label}: ${source.file}`);
        out(`  ${source.engrams.length} engram(s):`);
        for (const e of source.engrams) out(`    ${showUntrusted(e.path)} :: ${showUntrusted(e.symbol)} — ${showUntrusted(e.insight)}`);
        if (source.scratchpad) out(`  memorize notes: ${showUntrusted(source.scratchpad)}`);
        if (source.plan) out(`  plan file: ${showUntrusted(source.plan)}`);
    }
    if (report.pins) {
        out(`Quarantined pins: ${report.pins.file}`);
        for (const p of report.pins.pins) out(`    • ${showUntrusted(p.text)}`);
    }
    out("\nRestore ONLY if you (or your own agent sessions) wrote ALL of the above.");
    out("Anything the normal tools would refuse (too long, outside the project, control characters) is skipped.");
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const answer = await new Promise<string>(resolve => rl.question("Type yes to restore: ", resolve));
    rl.close();
    if (answer.trim().toLowerCase() !== "yes") {
        out("Nothing restored.");
        return 0;
    }
    try {
        const r = await adoptQuarantine(projectRoot, report);
        out(`Restored ${r.engrams} engram(s)${r.notes ? ", memorize notes" : ""}${r.plan ? ", plan pointer" : ""}` +
            `${report.pins ? `, ${r.pins} pin(s)` : ""}.`);
        for (const why of r.rejected) out(`  skipped — ${showUntrusted(why)}`);
        for (const why of r.failed) out(`  NOT restored — ${showUntrusted(why)}`);
        if (r.failed.length > 0) {
            out("Some entries could not be written. They stay in .nreki/quarantine; run nreki trust-db again once that is fixed.");
            return 1;
        }
        return 0;
    } catch (err) {
        process.stderr.write(`nreki trust-db: ${messageOf(err)}\n`);
        return 1;
    }
}
