import fs from "node:fs";
import path from "node:path";
import { setImmediate as yieldToIO } from "node:timers/promises";
import ignore, { type Ignore } from "ignore";
import picomatch from "picomatch";
import { SECONDARY_DIRS } from "./file-filter.js";
import { isSensitivePath } from "./path-jail.js";

export const DEFAULT_EXTENSIONS = [
    ".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs",
    ".py", ".pyi", ".go", ".rs", ".css", ".json", ".html", ".htm",
    ".kt", ".kts", ".java", ".cpp", ".cc", ".cxx", ".hpp", ".hh", ".hxx", ".c", ".h",
];

export const DEFAULT_IGNORE = [
    "**/*.min.js", "**/*.d.ts", "**/package-lock.json", "**/yarn.lock",
    "**/pnpm-lock.yaml", "**/repomix*.txt", "**/repomix*.json", "**/.nreki.db*",
];
const BUILD_DIRS = new Set(["node_modules", "dist", "build", "coverage", "__pycache__", "target", "out", "vendor", "third_party"]);
const DATA_DIRS = new Set(["evidence", "runs", "artifacts", "__snapshots__", "snapshots", "test-results"]);
const PRODUCTION_DIRS = new Set(["crates", "src", "lib", "core"]);
const slash = (p: string) => p.split(path.sep).join("/");

/** One traversal's view of nested ignore files. Parent directory exclusions are final,
 * while a deeper ignore file can reverse an inherited pattern on a file. */
export class ProjectFilter {
    readonly root: string;
    /** Number of skipped entries. A pruned directory counts once; its contents are never enumerated. */
    filesSkippedGitignore = 0;
    private readonly custom;
    private readonly ruleCache = new Map<string, { dir: string; matcher: Ignore }[]>();
    private directoryCache = new Map<string, boolean>();
    constructor(root: string, ignorePaths: string[] = DEFAULT_IGNORE) {
        this.root = path.resolve(root);
        this.custom = picomatch(ignorePaths);
    }

    private rules(dir: string): { dir: string; matcher: Ignore }[] {
        const cached = this.ruleCache.get(dir);
        if (cached) return cached;
        let rules = path.relative(this.root, dir) === "" ? [] : this.rules(path.dirname(dir));
        const name = path.join(dir, ".gitignore");
        if (fs.lstatSync(name, { throwIfNoEntry: false })?.isFile()) {
            const text = fs.readFileSync(name, "utf8").replace(/^\uFEFF/, "");
            const matcher = ignore.default({ ignorecase: process.platform === "win32" }).add(text);
            rules = [...rules, { dir, matcher }];
        }
        this.ruleCache.set(dir, rules);
        return rules;
    }

    /** The walk has already admitted the parent; the caller supplies the Dirent. */
    allowsEntry(parent: string, entry: fs.Dirent): boolean {
        return (entry.isDirectory() || entry.isFile()) &&
            this.allowsChild(path.join(parent, entry.name), entry.isDirectory());
    }

    private allowsChild(file: string, directory: boolean): boolean {
        const base = path.basename(file);
        const relative = slash(path.relative(this.root, file));
        if (directory && (base.startsWith(".") || BUILD_DIRS.has(base.toLowerCase()))) return false;
        if (!directory && (isSensitivePath(file) || (base.toLowerCase().endsWith(".json") &&
            relative.split("/").slice(0, -1).some(p => DATA_DIRS.has(p.toLowerCase()))))) return false;
        if (this.custom(base) || this.custom(relative) || (directory && this.custom(relative + "/"))) return false;
        let ignored = false;
        for (const rule of this.rules(path.dirname(file))) {
            const match = rule.matcher.test(slash(path.relative(rule.dir, file)) + (directory ? "/" : ""));
            if (match.ignored || match.unignored) ignored = match.ignored;
        }
        if (ignored) this.filesSkippedGitignore++;
        return !ignored && !(directory && fs.lstatSync(path.join(file, ".git"), { throwIfNoEntry: false }));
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
            const stat = fs.lstatSync(current, { throwIfNoEntry: false });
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
} = {}): AsyncGenerator<string> {
    const deadline = options.deadline ?? Infinity;
    const rank = (entry: fs.Dirent) => {
        if (!entry.isDirectory()) return 1;
        const name = entry.name.toLowerCase();
        return PRODUCTION_DIRS.has(name) ? 0 : SECONDARY_DIRS.has(name) ? 2 : 1;
    };
    let inspected = 0;
    async function* visit(dir: string): AsyncGenerator<string> {
        if (Date.now() >= deadline) return;
        let entries: fs.Dirent[];
        try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); }
        catch (error) {
            if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return;
            throw error;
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
