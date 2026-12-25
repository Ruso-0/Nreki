import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { ProjectFilter, walkProjectFiles } from "../utils/project-filter.js";
import { safePath } from "../utils/path-jail.js";
import { isSecondaryPath, shouldProcess } from "../utils/file-filter.js";
import { readSource } from "../utils/read-source.js";
import { runRegexInWorker } from "../utils/regex-worker.js";
import { addGrepContext } from "../utils/grep-options.js";
import { shownText } from "../utils/settings-secrets.js";

export interface PartialQuery {
    terms: string[];
    regex?: boolean;
    ignoreCase?: boolean;
    scopePath?: string;
    accepts?: (file: string) => boolean;
    contextLines?: number;
    limit?: number;
    onMatch?: (line: string) => void;
    pathHints?: string[];
    definitionOffsets?: (file: string, source: string) => Promise<number[]>;
}

const pendingTracked = new Map<string, Promise<string[]>>();

function trackedPaths(root: string, timeout: number): Promise<string[]> {
    let pending = pendingTracked.get(root);
    if (!pending) {
        pending = new Promise<string[]>(resolve => {
            execFile("git", ["--no-optional-locks", "ls-files", "-z", "--cached", "--", "."],
                { cwd: root, timeout, windowsHide: true, maxBuffer: 2_000_000, encoding: "utf8" },
                (err, stdout) => resolve(err ? [] : stdout.split("\0").filter(Boolean)));
        }).catch((): string[] => []).finally(() => pendingTracked.delete(root));
        pendingTracked.set(root, pending);
    }
    return pending;
}

/** Return evidence from current disk bytes. Old RAM/SQLite chunks are never
 * candidates on their own, including when the index is being reopened. */
export async function partialNavigation(
    root: string, ignorePaths: string[], extensions: string[], priority: Iterable<string, void, void>, verified: Iterable<string, void, void>,
    query: PartialQuery, deadline: number,
): Promise<string[]> {
    const filter = new ProjectFilter(root, ignorePaths);
    const terms = query.terms.filter(Boolean).slice(0, 16);
    if (!terms.length) return [];
    const folded = query.ignoreCase ? terms.map(t => t.toLowerCase()) : terms;
    const seen = new Set<string>();
    const matches: string[] = [];
    const limit = Math.min(20, Math.max(1, query.limit ?? 8));
    const scope = query.scopePath;
    let contextLeft = 80;
    const accepts = (file: string): boolean => {
        const rel = scope ? path.relative(scope, file) : "";
        return (!scope || (rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel))) &&
            (query.accepts?.(file) ?? true);
    };
    const withinBudget = () => matches.length < limit && seen.size < 2048 && Date.now() < deadline;
    const isCommentLine = (text: string) => /^(?:\/\/|\/\*|\*(?:\s|$)|#(?![!\[])|--)/.test(text);
    const visit = async (file: string): Promise<void> => {
        if (seen.has(file) || !accepts(file)) return;
        seen.add(file);
        let source: string;
        try {
            if (!filter.allowsPath(file)) return;
            const safe = safePath(root, file);
            const stat = fs.lstatSync(safe);
            if (!stat.isFile() || !shouldProcess(safe, stat.size).process) return;
            source = readSource(safe);
        } catch { return; } // removed or no longer readable
        let positions: number[];
        if (query.definitionOffsets && file.toLowerCase().endsWith(".rs")) {
            positions = await query.definitionOffsets(file, source);
        } else if (query.regex) {
            const timeout = deadline - Date.now();
            if (timeout <= 0) return;
            const [found] = await runRegexInWorker(terms[0], query.ignoreCase ? "i" : "", [source], timeout);
            positions = found.slice(0, Math.max(limit, 32)).map(hit => hit.at);
        } else {
            const haystack = query.ignoreCase ? source.toLowerCase() : source;
            const foundOffsets: number[] = [];
            for (const term of folded) {
                let from = 0;
                while (foundOffsets.length < 64) {
                    const idx = haystack.indexOf(term, from);
                    if (idx < 0) break;
                    foundOffsets.push(idx);
                    from = idx + Math.max(1, term.length);
                }
            }
            positions = foundOffsets;
        }
        const seenLineStarts = new Set<number>(), shown = shownText(file, source);
        const candidates: Array<{ start: number; from: number; to: number; comment: boolean }> = [];
        for (const pos of positions) {
            const start = source.lastIndexOf("\n", pos - 1) + 1;
            if (seenLineStarts.has(start)) continue;
            seenLineStarts.add(start);
            const end = source.indexOf("\n", pos);
            const raw = source.slice(start, end < 0 ? undefined : end), from = start + raw.length - raw.trimStart().length;
            const to = from + Math.min(320, raw.trim().length);
            candidates.push({ start, from, to, comment: isCommentLine(source.slice(from, to)) });
        }
        candidates.sort((a, b) => Number(a.comment) - Number(b.comment) || a.start - b.start);
        const relFile = path.relative(root, file).replace(/\\/g, "/");
        const selected = candidates.slice(0, limit - matches.length).map(({ start, from, to }) => {
            const line = 1 + (source.slice(0, start).match(/\n/g)?.length ?? 0);
            return { line, text: () => `${relFile}:L${line}  ${shown.slice(from, to)}` };
        });
        if (query.contextLines) {
            selected.sort((a, b) => a.line - b.line);
            contextLeft = addGrepContext(shown, selected, query.contextLines, contextLeft).remaining;
        }
        for (const { text } of selected) {
            const evidence = text();
            matches.push(evidence);
            query.onMatch?.(evidence);
            if (matches.length >= limit) break;
        }
    };

    // A caller with a narrow path should never spend its window walking unrelated crates.
    if (scope && fs.lstatSync(scope, { throwIfNoEntry: false })?.isFile() && extensions.includes(path.extname(scope).toLowerCase())) {
        await visit(scope);
        return matches;
    }
    for (const hint of query.pathHints ?? []) {
        if (!withinBudget()) break;
        if (extensions.includes(path.extname(hint).toLowerCase())) await visit(path.resolve(root, hint));
    }
    for (const file of priority) {
        if (!withinBudget()) break;
        await visit(file);
    }
    // Prefer checked-in source over a large untracked test corpus. Git is an
    // optional ordering hint only: the same filter and jail guard every read.
    const timeout = Math.min(140, deadline - Date.now());
    if (withinBudget() && timeout > 0) {
        const tracked = await trackedPaths(root, timeout);
        const primary: string[] = [], secondary: string[] = [];
        for (const rel of tracked) {
            if (Date.now() >= deadline) break;
            const ext = path.extname(rel).toLowerCase();
            if (!extensions.includes(ext)) continue;
            (ext === ".json" || isSecondaryPath(rel) ? secondary : primary).push(path.resolve(root, rel));
        }
        for (const files of [primary, secondary]) {
            for (const file of files) {
                if (!withinBudget()) break;
                await visit(file);
                if (seen.size > 0 && seen.size % 32 === 0) await new Promise<void>(r => setImmediate(r));
            }
        }
    }
    for (const file of verified) {
        if (!withinBudget()) break;
        await visit(file);
        if (seen.size > 0 && seen.size % 16 === 0) await new Promise<void>(r => setImmediate(r));
    }
    if (withinBudget()) {
        for await (const file of walkProjectFiles(scope ?? root, filter, {
            accept: file => extensions.includes(path.extname(file).toLowerCase()), deadline,
        })) {
            if (!withinBudget()) break;
            await visit(file);
            if (seen.size > 0 && seen.size % 32 === 0) await new Promise<void>(r => setImmediate(r));
        }
    }
    return matches;
}
