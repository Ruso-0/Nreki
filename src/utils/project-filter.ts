import fs from "node:fs";
import path from "node:path";
import { setImmediate as yieldToIO } from "node:timers/promises";
import ignore, { type Ignore } from "ignore";
import picomatch from "picomatch";
import { SECONDARY_DIRS } from "./file-filter.js";
import { GitIndex } from "./git-tracked.js";
import { isSensitivePath } from "./path-jail.js";
import { readSource } from "./read-source.js";
import { codeOf } from "./errors.js";

export const DEFAULT_EXTENSIONS = [
    ".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs",
    ".py", ".pyi", ".go", ".rs", ".css", ".json", ".html", ".htm",
    ".kt", ".kts", ".java", ".cpp", ".cc", ".cxx", ".hpp", ".hh", ".hxx", ".c", ".h",
];

export const DEFAULT_IGNORE = [
    "**/*.min.js", "**/*.d.ts", "**/package-lock.json", "**/yarn.lock",
    "**/pnpm-lock.yaml", "**/repomix*.txt", "**/repomix*.json", "**/.nreki.db*",
];
/** Dependencies and bundles, also when committed: no fix in 2,208 public issues changed a file under dist/. */
const BUILD_DIRS = new Set(["node_modules", "dist", "__pycache__"]);
/** Git may track a build script beside generated output. Admit only the tracked paths below it. */
const OUTPUT_DIR = /(?:^|\/)(?:build|coverage)\//i;
/**
 * Folder names that hold a tool's output or dependency copies only where the tool puts them:
 * beside its manifest or, for `target`, at the project root. Elsewhere they are code
 * (`src/modules/target`, `src/vendor`), and a .gitignore negation of the folder admits them.
 */
const TOOL_DIRS: ReadonlyMap<string, { atRoot: boolean; manifests: readonly string[] }> = new Map([
    ["target", { atRoot: true, manifests: ["Cargo.toml", "pom.xml", "build.gradle", "build.gradle.kts"] }],
    // cargo vendor; Go modules, dep and glide; Composer.
    ["vendor", { atRoot: false, manifests: ["Cargo.toml", "go.mod", "Gopkg.toml", "glide.yaml", "composer.json"] }],
]);
const DATA_DIRS = new Set(["evidence", "runs", "artifacts", "__snapshots__", "snapshots", "test-results"]);
const PRODUCTION_DIRS = new Set(["crates", "src", "lib", "core"]);
const slash = (p: string) => p.split(path.sep).join("/");

/** EACCES/EPERM: the entry exists, but this process may not list, probe or read it. */
export function isPermissionError(error: unknown): boolean {
    return error instanceof Error && "code" in error && (error.code === "EACCES" || error.code === "EPERM");
}

/** `child` is `parent` itself or lies below it. */
export function isInsidePath(parent: string, child: string): boolean {
    const rel = path.relative(parent, child);
    return rel === "" || (rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel));
}

/**
 * The innermost Git checkout between `parentRoot` and `targetPath`. `excluded`: the filters leave it out
 * (a dot folder such as a Claude Code worktree, an ignore rule), so it gets no index of its own and its
 * files belong to `within`, the closest root that has one.
 */
export function nestedGitBoundary(parentRoot: string, targetPath: string, ignorePaths = DEFAULT_IGNORE):
    { root: string; excluded: boolean; within: string } | null {
    const parent = path.resolve(parentRoot);
    const target = path.resolve(targetPath);
    const rel = path.relative(parent, target);
    if (!rel || rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel)) return null;
    const parts = rel.split(path.sep);
    let current = parent;
    let found: { root: string; excluded: boolean; within: string } | null = null;
    for (const part of parts) {
        if (!part || part === ".git") return found;
        current = path.join(current, part);
        let stat: fs.Stats | undefined;
        try {
            stat = fs.lstatSync(current, { throwIfNoEntry: false });
        } catch {
            return found;
        }
        if (!stat) return found;
        if (stat.isSymbolicLink()) return found;
        if (!stat.isDirectory()) return found;
        try {
            const marker = fs.lstatSync(path.join(current, ".git"), { throwIfNoEntry: false });
            if (!marker) continue;
            // An excluded checkout can itself contain a submodule. Keep the index owner
            // outside the exclusion, but track the deepest physical owner for atomic writes.
            if (found?.excluded) {
                found = { root: current, excluded: true, within: found.within };
                continue;
            }
            // Reuse the indexer's policy, including nested ignore files and tool-specific
            // vendor folders. Load ignore rules only when we actually meet a Git boundary.
            const owner: string = found?.root ?? parent;
            const filter = new ProjectFilter(owner, ignorePaths);
            filter.allowsPath(current, true);
            if (!filter.nestedGitRepos.has(slash(path.relative(owner, current)))) {
                found = { root: current, excluded: true, within: owner };
                continue;
            }
            found = { root: current, excluded: false, within: current };
        } catch {
            return { root: current, excluded: true, within: found?.root ?? parent };
        }
    }
    return found;
}

/** Only repositories pruned specifically for a regular Git directory or gitfile are activatable. */
export function findNestedGitRoot(parentRoot: string, targetPath: string, ignorePaths = DEFAULT_IGNORE): string | null {
    const boundary = nestedGitBoundary(parentRoot, targetPath, ignorePaths);
    return boundary && !boundary.excluded ? boundary.root : null;
}

/** Immediate child directories of `root` skipped because they hold their own `.git`. */
export function listImmediateNestedGitRepos(root: string, ignorePaths = DEFAULT_IGNORE): string[] {
    const resolved = path.resolve(root);
    let entries: fs.Dirent[];
    try {
        entries = fs.readdirSync(resolved, { withFileTypes: true });
    } catch {
        return [];
    }
    const filter = new ProjectFilter(resolved, ignorePaths);
    for (const entry of entries) {
        if (entry.isDirectory()) filter.allowsEntry(resolved, entry);
    }
    return [...filter.nestedGitRepos].sort();
}

type IgnoreRule = { dir: string; matcher: Ignore };

/** One traversal's view of nested ignore files. Parent directory exclusions are final,
 * while a deeper ignore file can reverse an inherited pattern on a file. */
export class ProjectFilter {
    readonly root: string;
    /** Number of skipped entries. A pruned directory counts once; its contents are never enumerated. */
    filesSkippedGitignore = 0;
    /** Paths this process may not list, probe or read (EACCES/EPERM). Nothing below them is
     * admitted, and callers must not take their absence from a walk as a deletion. */
    readonly unreadable = new Set<string>();
    /** Child directories pruned because they hold their own `.git` (project-relative POSIX paths). */
    readonly nestedGitRepos = new Set<string>();
    private readonly custom;
    /** Dot-folders admitted like any other folder (lowercase); every other dot-folder stays out. */
    private readonly dotFolders: ReadonlySet<string>;
    private readonly ruleCache = new Map<string, IgnoreRule[] | null>();
    private directoryCache = new Map<string, boolean>();
    /** undefined until a rule would leave something out. */
    private gitIndex: GitIndex | null | undefined;
    /** Every path counts as tracked, or none does, whatever Git's index says. */
    private readonly tracked: boolean | undefined;
    constructor(
        root: string, ignorePaths: string[] = DEFAULT_IGNORE,
        options: { dotFolders?: ReadonlySet<string>; tracked?: boolean } = {},
    ) {
        this.root = path.resolve(root);
        this.custom = picomatch(ignorePaths);
        this.dotFolders = options.dotFolders ?? new Set();
        this.tracked = options.tracked;
    }

    /** The rules in force for entries of `dir`, or null when an ignore file on the way cannot be read. */
    private rules(dir: string): IgnoreRule[] | null {
        const cached = this.ruleCache.get(dir);
        if (cached !== undefined) return cached;
        let rules = path.relative(this.root, dir) === "" ? [] : this.rules(path.dirname(dir));
        const name = path.join(dir, ".gitignore");
        try {
            if (rules && fs.lstatSync(name, { throwIfNoEntry: false })?.isFile()) {
                const text = readSource(name);
                const matcher = ignore.default({ ignorecase: process.platform === "win32" }).add(text);
                rules = [...rules, { dir, matcher }];
            }
        } catch (error) {
            if (!isPermissionError(error)) throw error;
            this.unreadable.add(dir);
            rules = null;
        }
        this.ruleCache.set(dir, rules);
        return rules;
    }

    /** `file` lies inside a path this filter could not read. */
    isUnreadable(file: string): boolean {
        for (const entry of this.unreadable) if (isInsidePath(entry, path.resolve(file))) return true;
        return false;
    }

    /** The walk has already admitted the parent; the caller supplies the Dirent. */
    allowsEntry(parent: string, entry: fs.Dirent): boolean {
        return (entry.isDirectory() || entry.isFile()) &&
            this.allowsChild(path.join(parent, entry.name), entry.isDirectory());
    }

    /** One batch of direct children already lstat'ed as regular files by the
     * directory watcher. Never carry the parent decision into a later batch. */
    regularFilesIn(dir: string): (file: string) => boolean {
        const admitted = this.allowsPath(dir, true);
        return file => admitted && path.dirname(file) === dir && this.allowsChild(file, false);
    }

    private allowsChild(file: string, directory: boolean): boolean {
        const base = path.basename(file);
        const relative = slash(path.relative(this.root, file));
        if (directory) {
            const name = base.toLowerCase();
            if ((name.startsWith(".") && !this.dotFolders.has(name)) || BUILD_DIRS.has(name)) return false;
        }
        if (OUTPUT_DIR.test(directory ? relative + "/" : relative) && !this.isTracked(relative, directory)) return false;
        if (!directory && (isSensitivePath(file) || (base.toLowerCase().endsWith(".json") &&
            relative.split("/").slice(0, -1).some(p => DATA_DIRS.has(p.toLowerCase()))))) return false;
        if (this.custom(base) || this.custom(relative) || (directory && this.custom(relative + "/"))) return false;
        const rules = this.rules(path.dirname(file));
        if (!rules) return false;
        let ignored = false, named = false;
        for (const rule of rules) {
            const match = rule.matcher.test(slash(path.relative(rule.dir, file)) + (directory ? "/" : ""));
            if (match.ignored || match.unignored) {
                ignored = match.ignored;
                named = true;
            }
        }
        // git applies its rules only to what it does not track yet. No rule named a tool's folder, then.
        if (ignored && this.isTracked(relative, directory)) ignored = named = false;
        if (ignored) this.filesSkippedGitignore++;
        if (ignored || !directory) return !ignored;
        if (!named && this.isToolFolder(file, base)) return false;
        try {
            const marker = fs.lstatSync(path.join(file, ".git"), { throwIfNoEntry: false });
            if (relative && (marker?.isFile() || marker?.isDirectory())) this.nestedGitRepos.add(relative);
            return !marker;
        } catch (error) {
            // POSIX: without search permission even <dir>/.git cannot be probed.
            if (!isPermissionError(error)) throw error;
            this.unreadable.add(file);
            return false;
        }
    }

    /** git tracks this file, or something below this folder. */
    private isTracked(relative: string, directory: boolean): boolean {
        if (this.tracked !== undefined) return this.tracked;
        if (this.gitIndex === undefined) this.gitIndex = GitIndex.around(this.root);
        return this.gitIndex?.tracks(relative, directory) ?? false;
    }

    /** `dir` is where a build tool writes or copies dependencies (see TOOL_DIRS). */
    private isToolFolder(dir: string, name: string): boolean {
        const tool = TOOL_DIRS.get(name);
        if (!tool) return false;
        const parent = path.dirname(dir);
        if (tool.atRoot && path.relative(this.root, parent) === "") return true;
        return tool.manifests.some(manifest => {
            try {
                const entry = fs.lstatSync(path.join(parent, manifest), { throwIfNoEntry: false });
                return entry !== undefined && !entry.isDirectory();
            } catch (error) {
                if (!isPermissionError(error)) throw error;
                return false;
            }
        });
    }

    /** For watcher events and individual reads without a previously admitted parent. */
    allowsPath(file: string, isDirectory?: boolean, initialScan = false): boolean {
        const relative = path.relative(this.root, path.resolve(file));
        if (!relative) return true;
        if (relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) return false;
        const parts = relative.split(path.sep);
        let current = this.root;
        for (let i = 0; i < parts.length; i++) {
            current = path.join(current, parts[i]);
            const cached = initialScan ? this.directoryCache.get(current) : undefined;
            if (cached === false) return false;
            if (cached === true) continue;
            let stat: fs.Stats | undefined;
            try {
                stat = fs.lstatSync(current, { throwIfNoEntry: false });
            } catch (error) {
                if (!isPermissionError(error)) throw error;
                this.unreadable.add(current);
                return false;
            }
            if (stat?.isSymbolicLink()) return false;
            const directory = i < parts.length - 1 || (isDirectory ?? stat?.isDirectory() ?? false);
            const admitted = this.allowsChild(current, directory);
            if (initialScan && directory) this.directoryCache.set(current, admitted);
            if (!admitted) return false;
        }
        return true;
    }

    finishInitialScan(): void { this.directoryCache.clear(); }
}

/** Deterministic DFS which lets a query stop before visiting the rest of a monorepo. */
export async function* walkProjectFiles(root: string, filter: ProjectFilter, options: {
    accept?: (file: string) => boolean;
    deadline?: number;
} = {}): AsyncGenerator<string, void, void> {
    const deadline = options.deadline ?? Infinity;
    const rank = (entry: fs.Dirent) => {
        if (!entry.isDirectory()) return 1;
        const name = entry.name.toLowerCase();
        return PRODUCTION_DIRS.has(name) ? 0 : SECONDARY_DIRS.has(name) ? 2 : 1;
    };
    let inspected = 0;
    async function* visit(dir: string): AsyncGenerator<string, void, void> {
        if (Date.now() >= deadline) return;
        let entries: fs.Dirent[];
        try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); }
        catch (error) {
            if (isPermissionError(error)) filter.unreadable.add(dir);
            else if (!["ENOENT", "ENOTDIR"].includes(codeOf(error) ?? "")) throw error;
            return;
        }
        entries.sort((a, b) => rank(a) - rank(b) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
        for (const entry of entries) {
            if (++inspected % 64 === 0) await yieldToIO();
            if (Date.now() >= deadline) return;
            const file = path.join(dir, entry.name);
            if (entry.isFile() && options.accept && !options.accept(file)) continue;
            if (!filter.allowsEntry(dir, entry)) continue;
            if (entry.isDirectory()) yield* visit(file);
            else yield file;
        }
    }
    root = path.resolve(root);
    if (filter.allowsPath(root, true)) yield* visit(root);
}
