/**
 * safe-read.ts - read a file the index admitted, at search time, under the rules that admitted it.
 *
 * fast_grep, references and prepare_refactor read indexed files again when they run. The path is
 * the one the index stored; since then a folder on the way or the file itself may have become a
 * link (a checkout, a planted link), the file may have grown past the index limit, or it may be
 * gone. Opening that path blindly read files outside the project (audit 2026-12-07).
 */
import fs from "node:fs";
import path from "node:path";
import { isSensitivePath } from "./path-jail.js";
import { MAX_FILE_SIZE } from "./file-filter.js";

/** Refuses a link as the last part of the path where the platform has the flag (not Windows). */
const NO_FOLLOW: number = fs.constants.O_NOFOLLOW ?? 0;
/** A FIFO put where a source file was must not block the open (POSIX; no effect on regular files). */
const NO_BLOCK: number = fs.constants.O_NONBLOCK ?? 0;

// Trust only stamps observed outside the filesystem's write window at READ time.
// A same-tick rewrite can leave every field equal. Waiting before the next query
// must never turn this ambiguous observation into proof of absence.
const stableStamps = new WeakSet<fs.BigIntStats>();

/** Why a file the index admitted was not read. */
export type SkipReason = "outside" | "sensitive" | "link" | "gone" | "not a file" | "too large" | "unreadable";

/** A folder on the way to a file: a real directory (null), or why a file below it is not read. */
async function folderCheck(folder: string): Promise<SkipReason | null> {
    try {
        const stat = await fs.promises.lstat(folder);
        return stat.isSymbolicLink() ? "link" : stat.isDirectory() ? null : "gone";
    } catch (err) {
        return (err as NodeJS.ErrnoException).code === "ENOENT" ? "gone" : "unreadable";
    }
}

/**
 * `file` relative to `root`, and the folders between them from the root down; null when `file` is
 * not below `root`. Index paths carry the root's spelling, so a prefix cut is the common case
 * (path.relative costs microseconds per call on Windows, for every file of every search).
 */
function locate(root: string, file: string): { rel: string; folders: string[] } | null {
    let base = root.endsWith(path.sep) ? root : root + path.sep;
    if (!file.startsWith(base)) {
        const rel = path.relative(root, file);
        if (!rel || rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel)) return null;
        file = path.join(root, rel);
        base = path.join(root, path.sep);
    }
    const folders: string[] = [];
    for (let i = file.indexOf(path.sep, base.length); i !== -1; i = file.indexOf(path.sep, i + 1)) folders.push(file.slice(0, i));
    const rel = file.slice(base.length);
    return rel ? { rel, folders } : null;
}

/** Each folder's check during one search, shared by the files below it (read at the same time or not). */
/**
 * One search's checks, shared by the files it reads: each folder's check (for the files below it,
 * read at the same time or not) and each root's real path, under which a file opened must lie.
 */
export class ReadChecks {
    /** Optional observation of the handle that actually supplied the bytes (never a later path stat). */
    observed?: (file: string, opened: fs.BigIntStats) => void;

    /** A cached negative may skip opening the file only after rechecking its admission and identity. */
    async unchanged(root: string, file: string, prior: fs.BigIntStats): Promise<boolean> {
        const where = locate(root, file);
        if (!where || isSensitivePath(where.rel) || prior.ino === 0n || !stableStamps.has(prior)) return false;
        // Whole-second dates on both fields are common on coarse filesystems.
        // Reopen rather than trusting two writes in the same clock tick.
        if (prior.ctimeNs % 1_000_000_000n === 0n && prior.mtimeNs % 1_000_000_000n === 0n) return false;
        for (const folder of where.folders) {
            if (this.approved.has(folder)) continue;
            if (await this.folder(folder)) return false;
            this.approved.add(folder);
        }
        try {
            const now = await fs.promises.lstat(file, { bigint: true });
            return now.isFile() && now.dev === prior.dev && now.ino === prior.ino &&
                now.size === prior.size && now.mtimeNs === prior.mtimeNs &&
                now.ctimeNs === prior.ctimeNs && now.birthtimeNs === prior.birthtimeNs &&
                now.mode === prior.mode && now.uid === prior.uid && now.gid === prior.gid;
        } catch { return false; }
    }

    private readonly approved = new Set<string>();
    private readonly folders = new Map<string, Promise<SkipReason | null>>();
    private readonly realRoots = new Map<string, Promise<string | null>>();

    folder(dir: string): Promise<SkipReason | null> {
        let check = this.folders.get(dir);
        if (!check) this.folders.set(dir, check = folderCheck(dir));
        return check;
    }

    /** null when the root cannot be resolved: then no file under it can be checked, nor read. */
    realRoot(root: string): Promise<string | null> {
        let real = this.realRoots.get(root);
        if (!real) this.realRoots.set(root, real = fs.promises.realpath(root).catch(() => null));
        return real;
    }
}

/**
 * The text of `file` (BOM stripped, as readSource), or why it was not read. `file` must lie inside
 * `root` with no link between them, itself included; it must not be sensitive, and it must be a
 * regular file within the index size limit. The handle read must be the file the path names (same
 * device and inode), so a link planted between the checks and the open is not followed where
 * O_NOFOLLOW does not exist (Windows). Its folders are checked before it is opened (nothing is
 * opened through a link, not even a slow network share), each check shared across one search.
 */
/**
 * The bytes of `file`, or why they were not read. `file` must lie inside `root` with no link
 * between them, itself included; it must not be sensitive, and it must be a regular file within
 * the supplied byte limit (index size limit by default). Its folders are checked before it is opened (nothing is opened through a
 * link, not even a slow network share), each check shared across one search; the file opened must
 * then be the one they lead to (see openedElsewhere).
 */
export async function readAdmittedBytes(
    root: string, file: string, checks: ReadChecks = new ReadChecks(),
    maxBytes = MAX_FILE_SIZE,
): Promise<{ bytes: Buffer } | { skipped: SkipReason }> {
    const where = locate(root, file);
    if (where === null) return { skipped: "outside" };
    if (isSensitivePath(where.rel)) return { skipped: "sensitive" };
    for (const why of await Promise.all(where.folders.map(dir => checks.folder(dir)))) if (why) return { skipped: why };
    const realRoot = await checks.realRoot(root);
    return realRoot === null ? { skipped: "unreadable" } : readRegularFile(file, realRoot, maxBytes, checks);
}

/** The text of `file` read by readAdmittedBytes, as UTF-8 with its BOM stripped (as readSource). */
export async function readAdmittedSource(
    root: string, file: string, checks: ReadChecks = new ReadChecks(),
): Promise<{ text: string } | { skipped: SkipReason }> {
    const read = await readAdmittedBytes(root, file, checks);
    if (!("bytes" in read)) return read;
    const text = read.bytes.toString("utf8");
    return { text: text.charCodeAt(0) === 0xfeff ? text.slice(1) : text };
}

/** The file the path names, if it is a regular file within the size limit (never through a final link). */
/** The file the path names, if it is a regular file within the size limit (never through a final link). */
async function readRegularFile(file: string, realRoot: string, maxBytes: number, checks: ReadChecks): Promise<{ bytes: Buffer } | { skipped: SkipReason }> {
    let handle: fs.promises.FileHandle;
    try {
        handle = await fs.promises.open(file, fs.constants.O_RDONLY | NO_FOLLOW | NO_BLOCK);
    } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        return { skipped: code === "ENOENT" || code === "ENOTDIR" ? "gone" : code === "ELOOP" ? "link" : "unreadable" };
    }
    try {
        const cutoff = checks.observed ? BigInt(Date.now() - 2000) : undefined;
        const opened = await handle.stat({ bigint: true });
        const elsewhere = await openedElsewhere(handle, file, opened, realRoot);
        if (elsewhere) return { skipped: elsewhere };
        if (!opened.isFile()) return { skipped: "not a file" };
        if (opened.size > BigInt(maxBytes)) return { skipped: "too large" };
        // The size just checked bounds the read (readFile would stat the file again).
        const buffer = Buffer.allocUnsafe(Number(opened.size));
        let length = 0;
        while (length < buffer.length) {
            const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
            if (bytesRead === 0) break;
            length += bytesRead;
        }
        if (length === buffer.length && checks.observed) {
            if (cutoff !== undefined && opened.mtimeMs < cutoff && opened.ctimeMs < cutoff) stableStamps.add(opened);
            checks.observed(file, opened);
        }
        return { bytes: buffer.subarray(0, length) };
    } catch (err) {
        return { skipped: (err as NodeJS.ErrnoException).code === "ENOENT" ? "gone" : "unreadable" };
    } finally {
        await handle.close().catch(() => undefined);
    }
}

/**
 * Why the file opened is not one the checks admit, or null. The folders were checked before the
 * open, so a folder swapped for a link in between was followed by the open itself (O_NOFOLLOW
 * guards the last name only). Linux names the open file (/proc/self/fd), which no later swap
 * changes. Elsewhere the path, resolved after the open, must lead under the root's real path and
 * then name the very file opened, not through a link of its own: a folder swapped back before
 * that check leaves another file (another inode) there. Only a folder swapped once more, between
 * those two calls, would pass.
 */
async function openedElsewhere(
    handle: fs.promises.FileHandle, file: string, opened: fs.BigIntStats, realRoot: string,
): Promise<SkipReason | null> {
    const named = await openFileName(handle);
    if (named !== null) return named.endsWith(" (deleted)") ? "gone" : placeUnder(realRoot, named);
    const why = placeUnder(realRoot, await fs.promises.realpath(file));
    if (why) return why;
    const now = await fs.promises.lstat(file, { bigint: true });
    return now.isSymbolicLink() || now.ino !== opened.ino || now.dev !== opened.dev ? "link" : null;
}

/** The path the kernel gives an open file (Linux), or null where it gives none. */
async function openFileName(handle: fs.promises.FileHandle): Promise<string | null> {
    if (process.platform !== "linux") return null;
    try {
        return await fs.promises.readlink(`/proc/self/fd/${handle.fd}`);
    } catch {
        return null;
    }
}

/** Why a file whose real path is `real` is not read: outside `realRoot` ("link") or sensitive; else null. */
function placeUnder(realRoot: string, real: string): SkipReason | null {
    const rel = path.relative(realRoot, real);
    if (!rel || rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel)) return "link";
    return isSensitivePath(rel) ? "sensitive" : null;
}
