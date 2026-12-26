import fs from "node:fs";
import path from "node:path";
import { decideProjectRoot, sameDir } from "../project-root.js";
import { safePath } from "../utils/path-jail.js";
import { isInsidePath, nestedGitBoundary } from "../utils/project-filter.js";
import type { McpToolResponse } from "../router.js";
import { messageOf } from "../utils/errors.js";

export interface NavigationScope {
    scopePath?: string;
    acceptsPath?: (file: string) => boolean;
    error?: McpToolResponse;
}

export function nestedRepoHint(root: string, repo: string): string {
    const pinned = decideProjectRoot(process.env.NREKI_PROJECT_ROOT);
    return pinned.kind === "apply" && sameDir(root, pinned.dir)
        ? `NREKI_PROJECT_ROOT pins this session to ${root}. Start a separate session with NREKI_PROJECT_ROOT=${JSON.stringify(repo)}.`
        : `Pass project_root:${JSON.stringify(repo)} to work in it.`;
}

/** Resolve before starting navigation so a partial answer obeys the same scope as the full index. */
export function navigationScope(root: string, requested?: string): NavigationScope {
    const raw = requested?.trim();
    if (!raw || /^\.[\\/]*$/.test(raw) || (path.isAbsolute(raw) && path.relative(root, raw) === "")) return {};
    const fail = (text: string): NavigationScope => ({
        error: { isError: true, content: [{ type: "text", text }] },
    });
    try {
        const target = safePath(root, raw);
        if (!fs.existsSync(target)) return fail(`Error: path "${raw}" not found. Nothing searched.`);
        // Keep index spelling for a symlinked workspace. Recheck the link target against the jail.
        const physical = path.relative(fs.realpathSync(root), fs.realpathSync(target));
        if (!physical) return fail(`Error: path "${raw}" points back to the workspace root. Use "." to search the whole project.`);
        const scopePath = safePath(root, physical);
        // Neither kind of nested checkout is in this index: "no matches" would claim the code is not there.
        const nested = nestedGitBoundary(root, scopePath);
        if (nested) {
            const rel = path.relative(root, nested.root).replace(/\\/g, "/");
            return fail(`Nothing searched in "${raw}": ` + (nested.excluded
                ? `the project's filters leave out the Git checkout "${rel}", so it has no index. Read its files by path; to search it, start NREKI in that folder.`
                : `nested Git repository "${rel}" is excluded from this index. ${nestedRepoHint(root, nested.root)}`));
        }
        return { scopePath, acceptsPath: file => isInsidePath(scopePath, path.resolve(root, file)) };
    } catch (err) {
        return fail(`Security error: ${messageOf(err)}`);
    }
}
