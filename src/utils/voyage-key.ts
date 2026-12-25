/**
 * voyage-key.ts — the user's Voyage API key, saved by `nreki init`.
 *
 * Stored outside every project, next to the trust key (~/.nreki/voyage.key,
 * 0600), so it is never committed and reaches NREKI whatever environment an MCP
 * host passes to its servers (Codex, for one, forwards only listed variables).
 * NREKI_VOYAGE_API_KEY overrides the saved key. An explicitly enabled client
 * can also use VOYAGE_API_KEY when neither NREKI-specific key is present.
 */

import fs from "fs";
import path from "path";
import { trustDir } from "./trust.js";
import { codeOf, messageOf } from "./errors.js";

const VOYAGE_URL = "https://api.voyageai.com/v1/embeddings";
/** Printable ASCII without spaces: what a Voyage key ("pa-…") looks like. */
const KEY_SHAPE = /^[\x21-\x7e]{8,256}$/;

export function voyageKeyFile(): string {
    return path.join(trustDir(), "voyage.key");
}

/** The saved key, or null (missing, unreadable, linked, or not key-shaped). Never throws. */
export function readSavedVoyageKey(): string | null {
    const file = voyageKeyFile();
    try {
        if (fs.lstatSync(file).isSymbolicLink()) return null;
        const key = fs.readFileSync(file, "utf8").trim();
        return KEY_SHAPE.test(key) ? key : null;
    } catch {
        return null;
    }
}

/** Save the key (0600, written to a fresh temp file then renamed; never through a link). */
export function saveVoyageKey(key: string): string {
    const value = key.trim();
    if (!KEY_SHAPE.test(value)) throw new Error("that does not look like a Voyage API key");
    const dir = trustDir();
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (fs.lstatSync(dir).isSymbolicLink()) throw new Error(`${dir} is a link: not writing a key through it`);
    const file = voyageKeyFile();
    try {
        if (fs.lstatSync(file).isSymbolicLink()) throw new Error(`${file} is a link: not writing a key through it`);
    } catch (err) {
        if (codeOf(err) !== "ENOENT") throw err;
    }
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, value + "\n", { flag: "wx", mode: 0o600 });
    try {
        fs.renameSync(tmp, file);
    } catch (err) {
        fs.rmSync(tmp, { force: true });
        throw err;
    }
    return file;
}

/** Prefer the environment or saved key dedicated to NREKI before a generic key. */
export function availableVoyageKey(env: NodeJS.ProcessEnv = process.env): { key: string; source: "env" | "file" } | null {
    const owned = env.NREKI_VOYAGE_API_KEY?.trim();
    if (owned) return { key: owned, source: "env" };
    const saved = readSavedVoyageKey();
    if (saved) return { key: saved, source: "file" };
    const generic = env.VOYAGE_API_KEY?.trim();
    return generic ? { key: generic, source: "env" } : null;
}

export type VoyageKeyCheck = { status: "valid" } | { status: "invalid"; httpStatus: number } | { status: "unreachable"; reason: string };

/** Ask Voyage whether the key works (one tiny embedding request). Never throws. */
export async function checkVoyageKey(
    key: string,
    model: string = (process.env.NREKI_VOYAGE_MODEL || "voyage-code-4").trim(),
    fetchImpl: typeof fetch = fetch,
): Promise<VoyageKeyCheck> {
    try {
        const res = await fetchImpl(VOYAGE_URL, {
            method: "POST",
            headers: { Authorization: `Bearer ${key.trim()}`, "Content-Type": "application/json" },
            body: JSON.stringify({ input: ["ping"], model }),
            signal: AbortSignal.timeout(15_000),
        });
        if (res.ok) return { status: "valid" };
        if (res.status === 401 || res.status === 403) return { status: "invalid", httpStatus: res.status };
        return { status: "unreachable", reason: `HTTP ${res.status}` };
    } catch (err) {
        return { status: "unreachable", reason: messageOf(err) };
    }
}
