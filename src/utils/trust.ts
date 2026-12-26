/**
 * trust.ts — Did THIS user, on THIS machine, write this NREKI state file?
 *
 * NREKI keeps memory inside the project (.nreki.db: engrams, `memorize`
 * notes, plan pointer, index; .nreki/pins.json; .nreki/chronos-history.json)
 * and re-injects parts of it into the agent's context AS THE AGENT'S OWN
 * NOTES (outline/search engrams, map pins, the periodic memory payload). A
 * repository can ship those files, so a cloned repo could plant instructions
 * disguised as trusted memory. Every such file is therefore signed with an
 * HMAC whose key lives outside every project (~/.nreki/trust.key, 0600);
 * unsigned or foreign files are never loaded. `nreki trust-db` (interactive
 * terminal only) lets a person adopt a quarantined file after reviewing it.
 */

import crypto from "crypto";
import fs from "fs";
import os from "os";
import path from "path";
import { logger } from "./logger.js";
import { unsafeWriteTarget } from "./path-jail.js";
import { codeOf, messageOf } from "./errors.js";
import type { Json } from "./json.js";

const KEY_HEX = /^[0-9a-f]{64}$/;
const TAG_HEX = /^[0-9a-f]{64}$/;

/** `problem`: why the key is held in memory only (a later process cannot verify what it signs). */
let cached: { dir: string; key: Buffer; problem: string | null } | null = null;

/** Where the per-user key lives. NREKI_TRUST_DIR overrides it (tests, portable installs). */
export function trustDir(): string {
    return process.env.NREKI_TRUST_DIR || path.join(os.homedir(), ".nreki");
}

function loadOrCreateKey(): Buffer {
    const dir = trustDir();
    if (cached && cached.dir === dir) return cached.key;
    const file = path.join(dir, "trust.key");
    let key: Buffer;
    let problem: string | null = null;
    try {
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        try {
            // "wx": exactly one process creates it; everyone else reads the winner's key.
            fs.writeFileSync(file, crypto.randomBytes(32).toString("hex"), { flag: "wx", mode: 0o600 });
        } catch (err) {
            if (codeOf(err) !== "EEXIST") throw err;
        }
        const hex = fs.readFileSync(file, "utf8").trim();
        if (!KEY_HEX.test(hex)) throw new Error(`${file} is not a NREKI trust key`);
        key = Buffer.from(hex, "hex");
    } catch (err) {
        // Read-only home etc.: signatures still protect this process, but files
        // written now will not verify next run (they get quarantined, not trusted).
        problem = `${path.join(dir, "trust.key")} could not be read or created: ${messageOf(err)}`;
        logger.warn(`[NREKI] No persistent trust key (${messageOf(err)}); using a temporary one.`);
        key = crypto.randomBytes(32);
    }
    cached = { dir, key, problem };
    return key;
}

/**
 * Why the trust key is a temporary one, or null when it is the persistent per-user key. What a
 * temporary key signs no later process can verify, and what the persistent key signed cannot be
 * verified with it: callers neither confirm new signed state nor treat old state as foreign.
 */
export function trustKeyProblem(): string | null {
    loadOrCreateKey();
    return cached?.problem ?? null;
}

/** HMAC-SHA256 of `payload`, domain-separated by `purpose` (e.g. "db", "pins"). */
export function signState(purpose: string, payload: string): string {
    return crypto.createHmac("sha256", loadOrCreateKey()).update(`nreki:${purpose}:v1\n`).update(payload).digest("hex");
}

/** `tag`: what a file or a database holds in its place, which can be anything that they hold. */
export function verifyState(purpose: string, payload: string, tag: Json | bigint | Uint8Array | undefined): boolean {
    if (typeof tag !== "string" || !TAG_HEX.test(tag)) return false;
    const expected = Buffer.from(signState(purpose, payload), "hex");
    const got = Buffer.from(tag, "hex");
    return got.length === expected.length && crypto.timingSafeEqual(got, expected);
}

/**
 * `<project>/.nreki/quarantine/<name>.<timestamp>` — where unverified state is
 * moved. Works for files at the project root (.nreki.db) and inside .nreki/.
 */
export function quarantinePathFor(file: string): string {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const parent = path.dirname(file);
    const nrekiDir = path.basename(parent) === ".nreki" ? parent : path.join(parent, ".nreki");
    return path.join(nrekiDir, "quarantine", `${path.basename(file)}.${stamp}`);
}

/**
 * Move an unverified state file aside (never deleted: a person may adopt it
 * with `nreki trust-db`). Returns the new path, or null if it could not move.
 * With `keep`, it is copied instead and the original stays where it is.
 */
export function quarantineFile(file: string, keep = false): string | null {
    const target = quarantinePathFor(file);
    // <root>/.nreki/quarantine/<name>: never move or copy through a link (a
    // `.nreki` shipped as one; the copy fallback read a linked file's target).
    const root = path.dirname(path.dirname(path.dirname(target)));
    if (unsafeWriteTarget(root, target) || unsafeWriteTarget(root, file)) return null;
    try {
        fs.mkdirSync(path.dirname(target), { recursive: true });
    } catch {
        return null;
    }
    try {
        if (keep) fs.copyFileSync(file, target);
        else fs.renameSync(file, target);
        return target;
    } catch {
        // Locked by another process (Windows): keep a copy; the caller stops reading the original.
        try {
            fs.copyFileSync(file, target);
            return target;
        } catch {
            return null;
        }
    }
}

/** Test hook: forget the cached key (e.g. after changing NREKI_TRUST_DIR). */
export function resetTrustKeyCache(): void {
    cached = null;
}
