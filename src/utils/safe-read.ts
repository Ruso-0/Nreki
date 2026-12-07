/**
 * safe-read.ts - read a file the index admitted, at search time, under the rules that admitted it.
 *
 * fast_grep's regex mode reads every indexed file again when it runs. The path is the one the
 * index stored; since then a folder on the way or the file itself may have become a link (a
 * checkout, a planted link), the file may have grown past the index limit, or it may be gone.
 * Opening that path blindly read files outside the project (audit 2026-12-07).
 */
import fs from "node:fs";
import path from "node:path";
import { isSensitivePath } from "./path-jail.js";
import { MAX_FILE_SIZE } from "./file-filter.js";

/** Refuses a link as the last part of the path where the platform has the flag (not Windows). */
const NO_FOLLOW: number = fs.constants.O_NOFOLLOW ?? 0;
/** A FIFO put where a source file was must not block the open (POSIX; no effect on regular files). */
const NO_BLOCK: number = fs.constants.O_NONBLOCK ?? 0;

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
export type FolderChecks = Map<string, Promise<SkipReason | null>>;

/**
 * The text of `file` (BOM stripped, as readSource), or why it was not read. `file` must lie inside
 * `root` with no link between them, itself included; it must not be sensitive, and it must be a
 * regular file within the index size limit. The handle read must be the file the path names (same
 * device and inode), so a link planted between the checks and the open is not followed where
 * O_NOFOLLOW does not exist (Windows). Its folders are checked before it is opened (nothing is
 * opened through a link, not even a slow network share), each check shared across one search.
 */
export async function readAdmittedSource(
    root: string, file: string, folders: FolderChecks = new Map(),
): Promise<{ text: string } | { skipped: SkipReason }> {
    const where = locate(root, file);
    if (where === null) return { skipped: "outside" };
    if (isSensitivePath(where.rel)) return { skipped: "sensitive" };
    const checks = where.folders.map(dir => {
        let check = folders.get(dir);
        if (!check) folders.set(dir, check = folderCheck(dir));
        return check;
    });
    for (const why of await Promise.all(checks)) if (why) return { skipped: why };
    return readRegularFile(file);
}

/** The file the path names, if it is a regular file within the size limit (never through a final link). */
async function readRegularFile(file: string): Promise<{ text: string } | { skipped: SkipReason }> {
    let handle: fs.promises.FileHandle;
    try {
        handle = await fs.promises.open(file, fs.constants.O_RDONLY | NO_FOLLOW | NO_BLOCK);
    } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        return { skipped: code === "ENOENT" || code === "ENOTDIR" ? "gone" : code === "ELOOP" ? "link" : "unreadable" };
    }
    try {
        const opened = await handle.stat({ bigint: true });
        if (!NO_FOLLOW) {
            // No O_NOFOLLOW (Windows): the path must still name the file that was opened.
            const named = await fs.promises.lstat(file, { bigint: true });
            if (named.isSymbolicLink() || named.ino !== opened.ino || named.dev !== opened.dev) return { skipped: "link" };
        }
        if (!opened.isFile()) return { skipped: "not a file" };
        if (opened.size > BigInt(MAX_FILE_SIZE)) return { skipped: "too large" };
        // The size just checked bounds the read (readFile would stat the file again).
        const buffer = Buffer.allocUnsafe(Number(opened.size));
        let length = 0;
        while (length < buffer.length) {
            const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
            if (bytesRead === 0) break;
            length += bytesRead;
        }
        const text = buffer.toString("utf8", 0, length);
        return { text: text.charCodeAt(0) === 0xfeff ? text.slice(1) : text };
    } catch (err) {
        return { skipped: (err as NodeJS.ErrnoException).code === "ENOENT" ? "gone" : "unreadable" };
    } finally {
        await handle.close().catch(() => undefined);
    }
}
