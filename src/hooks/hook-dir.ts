/**
 * hook-dir.ts — Where Claude Code's enforcer hook looks for NREKI (audit 2026-12-04 A3).
 *
 * The hook (templates/hooks/nreki-enforcer.mjs) finds live servers, and writes
 * its native-Read receipts and MCP-call bindings, under `.nreki/` of
 * CLAUDE_PROJECT_DIR. The server publishes itself under `.nreki/` of its
 * workspace, which can be another folder: NREKI_PROJECT_ROOT on a sub-package,
 * project_root, an absolute path in another project, MCP roots. The hook then
 * saw no server: it stopped sizing Reads, and wrote no receipts or bindings, so
 * a /clear went unnoticed. The server now also publishes its read token in the
 * hook's folder and reads the hook's records there (cognitive-enforcer.ts).
 */
import fs from "fs";
import path from "path";
import { isNonProjectLaunchDir, launchDir, sameDir } from "../project-root.js";
import { writeStateFile } from "../utils/path-jail.js";
import { isClientSessionId } from "./native-receipts.js";

/**
 * The folder the hook reads when it is not `root`, else null. Only under Claude
 * Code, which gives its MCP servers CLAUDE_CODE_SESSION_ID: the hook's folder is
 * CLAUDE_PROJECT_DIR, else the folder Claude Code started NREKI in. Never a
 * home, hidden or system folder.
 */
export function hookDirFor(root: string, env: NodeJS.ProcessEnv = process.env, startedIn: string = launchDir): string | null {
    if (!isClientSessionId(env.CLAUDE_CODE_SESSION_ID)) return null;
    const dir = path.resolve(env.CLAUDE_PROJECT_DIR || startedIn);
    if (sameDir(dir, root) || isNonProjectLaunchDir(dir)) return null;
    try {
        return fs.statSync(dir).isDirectory() ? dir : null;
    } catch {
        return null;
    }
}

/**
 * Publish this server's read token in the hook's folder (a session marker, 0600)
 * and return what removes it. No native-edit endpoint: it validates the files
 * of its own workspace only, and would deny every other file of that folder.
 * Throws, writing nothing, through a `.nreki` link (writeStateFile).
 */
export function publishHookMarker(hookDir: string, readToken: string, pid: number = process.pid): () => void {
    const marker = path.join(hookDir, ".nreki", "sessions", String(pid));
    writeStateFile(hookDir, marker, JSON.stringify({ startedAt: new Date().toISOString(), readToken }), 0o600);
    return () => {
        try { fs.unlinkSync(marker); } catch { /* already gone */ }
    };
}
