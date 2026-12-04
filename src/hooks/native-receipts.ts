/**
 * native-receipts.ts — Which native Reads count for this server's client session.
 *
 * Claude Code's Read (or a plain shell dump of one file) gives the agent a
 * file's lines without NREKI seeing them. The enforcer hook (v8) records each
 * one AFTER it succeeded (PostToolUse), for the session that made it, in a file
 * of its own under `.nreki/receipts/<session>/`: two Reads in parallel never
 * overwrite each other. v7 wrote one shared state file in PreToolUse, so a
 * cancelled or failed Read counted, a parallel Read could be lost, and when the
 * session could not be told every live server was credited: another session
 * inherited reads it never made (audit 2026-12-03 F14).
 *
 * Which session is this server's? Claude Code sends each MCP call's id in
 * `_meta["claudecode/toolUseId"]`, and the hook's PreToolUse on NREKI's MCP
 * tools records `tool_use_id -> session_id` under `.nreki/bindings/` before the
 * call is sent. After /clear or a resume the hook's session changes while the
 * server's CLAUDE_CODE_SESSION_ID keeps the first one: the binding follows.
 *
 * Authenticity (S-04): each record carries an HMAC keyed by a live server's
 * read token, a random secret the server wrote to its 0600 session marker at
 * start. A cloned repository cannot ship a record that verifies. Nothing here
 * is read or removed through a link.
 */
import crypto from "crypto";
import fs from "fs";
import path from "path";
import { unsafeWriteTarget } from "../utils/path-jail.js";

export const RECEIPT_TTL_MS = 2 * 60 * 60 * 1000;
export const BINDING_TTL_MS = 10 * 60 * 1000;
const CLOCK_SKEW_MS = 5000;
const MAX_RECORD_BYTES = 4096;
const MAX_RECEIPTS_PER_FILE = 256;
const MAX_SWEEP_ENTRIES = 5000;
const SESSION_ID = /^[A-Za-z0-9_-]{8,128}$/;
const TOOL_USE_ID = /^[A-Za-z0-9_-]{1,200}$/;
const TOKEN = /^[a-f0-9]{64}$/;
const HEX_MAC = /^[a-f0-9]{64}$/;

/** A Claude Code session id as the hook payload and CLAUDE_CODE_SESSION_ID spell it. */
export const isClientSessionId = (value: unknown): value is string => typeof value === "string" && SESSION_ID.test(value);
export const isToolUseId = (value: unknown): value is string => typeof value === "string" && TOOL_USE_ID.test(value);

const sha256 = (text: string): string => crypto.createHash("sha256").update(text).digest("hex");

/** Public name of a read token in a record's `macs` (the token itself stays secret). */
export const tokenId = (token: string): string => sha256(`nreki-token-id:${token}`).slice(0, 16);
/** Folder of one session's receipts. */
export const sessionDirName = (session: string): string => sha256(`nreki-session:${session}`).slice(0, 32);
/** Name prefix of one file's receipts; `key` is the passport key (real path, `/`, folded case on win32/darwin). */
export const receiptFileKey = (key: string): string => sha256(`nreki-file:${key}`).slice(0, 32);
export const bindingFileName = (toolUseId: string): string => `${sha256(`nreki-binding:${toolUseId}`).slice(0, 32)}.json`;

/** HMAC of a record's fields under one server's read token; the hook computes the same. */
export function recordMac(token: string, purpose: "receipt" | "binding", fields: readonly unknown[]): string {
    return crypto.createHmac("sha256", Buffer.from(token, "hex"))
        .update(`nreki:${purpose}:v1\n`)
        .update(JSON.stringify(fields))
        .digest("hex");
}

function macVerifies(token: string, purpose: "receipt" | "binding", fields: readonly unknown[], macs: unknown): boolean {
    if (!macs || typeof macs !== "object" || Array.isArray(macs)) return false;
    const id = tokenId(token);
    if (!Object.prototype.hasOwnProperty.call(macs, id)) return false;
    const got = (macs as Record<string, unknown>)[id];
    if (typeof got !== "string" || !HEX_MAC.test(got)) return false;
    const a = Buffer.from(got, "hex");
    const b = Buffer.from(recordMac(token, purpose, fields), "hex");
    return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** A small regular file's JSON object; null for anything else (a link, a folder, a big or broken file). */
function readRecord(file: string): Record<string, unknown> | null {
    try {
        const st = fs.lstatSync(file);
        if (!st.isFile() || st.size > MAX_RECORD_BYTES) return null;
        const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
        return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
    } catch {
        return null;
    }
}

const fresh = (at: unknown, ttl: number, now: number): at is number =>
    typeof at === "number" && Number.isFinite(at) && at <= now + CLOCK_SKEW_MS && now - at <= ttl;

function lineRange(value: unknown): [number, number] | null {
    if (!Array.isArray(value) || value.length !== 2) return null;
    const [s, e] = value as unknown[];
    return Number.isSafeInteger(s) && Number.isSafeInteger(e) && (s as number) >= 1 && (e as number) >= (s as number)
        ? [s as number, e as number] : null;
}

export function mergeRanges(ranges: ReadonlyArray<[number, number]>): Array<[number, number]> {
    const merged: Array<[number, number]> = [];
    for (const [s, e] of [...ranges].sort((a, b) => a[0] - b[0] || a[1] - b[1])) {
        const last = merged[merged.length - 1];
        if (last && s <= last[1] + 1) last[1] = Math.max(last[1], e);
        else merged.push([s, e]);
    }
    return merged;
}

export interface NativeReadReceipt {
    whole: boolean;
    ranges: Array<[number, number]>;
}

/**
 * What `session` read natively of the file spelled `keys` (passport keys of
 * one file: its path and real path), merged over every receipt that verifies
 * under `token`; null when nothing does.
 */
export function readNativeReceipts(
    root: string, session: string, keys: readonly string[], token: string, now: number = Date.now(),
): NativeReadReceipt | null {
    if (!isClientSessionId(session) || !TOKEN.test(token)) return null;
    const dir = path.join(root, ".nreki", "receipts", sessionDirName(session));
    if (unsafeWriteTarget(root, dir)) return null;
    let names: string[];
    try { names = fs.readdirSync(dir); } catch { return null; }
    let whole = false;
    const ranges: Array<[number, number]> = [];
    for (const key of new Set(keys)) {
        const prefix = `${receiptFileKey(key)}.`;
        let seen = 0;
        for (const name of names) {
            if (!name.startsWith(prefix) || !name.endsWith(".json")) continue;
            if (++seen > MAX_RECEIPTS_PER_FILE) break;
            const rec = readRecord(path.join(dir, name));
            if (!rec || rec.v !== 1 || rec.session !== session || rec.file !== key || typeof rec.whole !== "boolean") continue;
            if (!fresh(rec.at, RECEIPT_TTL_MS, now)) continue;
            const range = rec.range === null ? null : lineRange(rec.range);
            if (rec.range !== null && !range) continue;
            if (!macVerifies(token, "receipt", [session, key, rec.whole, rec.range, rec.at], rec.macs)) continue;
            if (rec.whole) whole = true;
            else if (range) ranges.push(range);
        }
    }
    if (!whole && ranges.length === 0) return null;
    return { whole, ranges: mergeRanges(ranges) };
}

/**
 * The session the hook recorded for this MCP call (`tool_use_id`), when the
 * record verifies under `token`. A record is used once: it is removed here.
 */
export function consumeToolUseBinding(root: string, toolUseId: string, token: string, now: number = Date.now()): string | null {
    if (!isToolUseId(toolUseId) || !TOKEN.test(token)) return null;
    const file = path.join(root, ".nreki", "bindings", bindingFileName(toolUseId));
    if (unsafeWriteTarget(root, file)) return null;
    const rec = readRecord(file);
    if (!rec) return null;
    try { fs.unlinkSync(file); } catch { /* another reader got it, or it is gone */ }
    const ok = rec.v === 1 && rec.toolUseId === toolUseId && isClientSessionId(rec.session)
        && fresh(rec.at, BINDING_TTL_MS, now)
        && macVerifies(token, "binding", [toolUseId, rec.session, rec.at], rec.macs);
    return ok ? rec.session as string : null;
}

/**
 * Remove expired receipts (and the folders they leave empty) and bindings.
 * Run at server start; the hook sweeps too. Never follows a link: a link found
 * in these folders is removed itself, its target is not touched.
 */
export function sweepNativeReceipts(root: string, now: number = Date.now()): number {
    let removed = 0;
    let budget = MAX_SWEEP_ENTRIES;
    const sweepFiles = (dir: string, ttl: number): number => {
        let names: string[];
        try { names = fs.readdirSync(dir); } catch { return 0; }
        let left = names.length;
        for (const name of names) {
            if (--budget < 0) return left;
            const file = path.join(dir, name);
            try {
                const st = fs.lstatSync(file);
                if (st.isDirectory()) continue;
                if (st.isFile() && now - st.mtimeMs <= ttl) continue;
                fs.unlinkSync(file);
                removed++;
                left--;
            } catch { /* raced */ }
        }
        return left;
    };
    const receipts = path.join(root, ".nreki", "receipts");
    if (!unsafeWriteTarget(root, receipts)) {
        let sessions: fs.Dirent[] = [];
        try { sessions = fs.readdirSync(receipts, { withFileTypes: true }); } catch { /* none yet */ }
        for (const entry of sessions) {
            const dir = path.join(receipts, entry.name);
            if (!entry.isDirectory()) {
                try { fs.unlinkSync(dir); removed++; } catch { /* raced */ }
                continue;
            }
            if (sweepFiles(dir, RECEIPT_TTL_MS) === 0) {
                try { fs.rmdirSync(dir); } catch { /* a receipt arrived meanwhile */ }
            }
        }
    }
    const bindings = path.join(root, ".nreki", "bindings");
    if (!unsafeWriteTarget(root, bindings)) sweepFiles(bindings, BINDING_TTL_MS);
    return removed;
}
