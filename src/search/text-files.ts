/**
 * text-files.ts - the project's text files NREKI does not index, for fast_grep (14.0).
 *
 * fast_grep searched the indexed code only, so an agent turned to its own grep for the project's
 * documentation, configuration and scripts. Those files are searched as plain text: never parsed,
 * indexed, stored in .nreki.db or sent to Voyage. A file is one when the project's rules admit it
 * (.gitignore, build and dependency folders, nested repositories, sensitive paths, the index's
 * ignore list but for `*.d.ts`), its name says text (TEXT_EXTENSIONS, TEXT_NAMES) or it has an
 * indexed extension where the index does not look (`.d.ts`, the dot-folders of TEXT_DOT_FOLDERS),
 * and the index does not read it. It is read through the gate of the indexed files
 * (utils/safe-read.ts), decoded as UTF-8 or, after a BOM, UTF-16, and left out as binary when its
 * first 8 KB hold a NUL, or when it is over 500 KB, as the index leaves such files out.
 *
 * While the watcher runs, the list and the texts read are kept, and its events keep them current;
 * with no watcher, each search walks the project and reads the files again.
 */
import path from "node:path";
import picomatch from "picomatch";
import { shouldProcess } from "../utils/file-filter.js";
import { isInsidePath, ProjectFilter, walkProjectFiles } from "../utils/project-filter.js";
import { readAdmittedBytes, type ReadChecks, type SkipReason } from "../utils/safe-read.js";

/** Extensions of the text files fast_grep reads besides the indexed code. */
export const TEXT_EXTENSIONS: ReadonlySet<string> = new Set([
    // Documentation.
    ".md", ".mdx", ".markdown", ".txt", ".rst", ".adoc",
    // Configuration and schemas.
    ".yml", ".yaml", ".toml", ".ini", ".cfg", ".conf", ".properties", ".xml", ".jsonc", ".json5",
    ".gradle", ".sql", ".graphql", ".gql", ".proto", ".prisma",
    // Scripts.
    ".sh", ".bash", ".zsh", ".fish", ".ps1", ".psm1", ".psd1", ".bat", ".cmd",
    // Styles and component files NREKI does not parse.
    ".scss", ".sass", ".less", ".vue", ".svelte", ".astro",
    // Languages NREKI does not parse.
    ".rb", ".php", ".swift", ".lua", ".r", ".pl", ".scala", ".dart", ".cs", ".fs", ".vb", ".ex", ".exs",
    ".erl", ".hs", ".ml", ".clj", ".zig", ".nim", ".jl", ".groovy", ".m", ".mm", ".tf", ".hcl", ".cmake",
    ".mk", ".nix",
]);

/** Whole names (lowercase) of text files whose extension says nothing. */
export const TEXT_NAMES: ReadonlySet<string> = new Set([
    "dockerfile", "containerfile", "makefile", "gnumakefile", "rakefile", "gemfile", "procfile", "jenkinsfile",
    "vagrantfile", "codeowners", "license", "readme", ".gitignore", ".gitattributes", ".editorconfig",
    ".dockerignore", ".npmignore", ".prettierrc", ".eslintrc", ".babelrc", ".nvmrc", ".node-version", ".tool-versions",
]);

/** Dot-folders of project configuration (lowercase) whose files are read; the index walks no dot-folder. */
export const TEXT_DOT_FOLDERS: ReadonlySet<string> = new Set([
    ".github", ".gitlab", ".circleci", ".devcontainer", ".vscode", ".husky", ".changeset", ".storybook",
]);

/** Texts kept in RAM at most, in UTF-16 code units; past it, a text is read again for each search. */
const KEPT_TEXT_BUDGET = 32 * 1024 * 1024;

/** A text file read: its text, why it could not be read now, or why it is left out. */
export type TextRead = { text: string } | { skipped: SkipReason } | { excluded: "binary" | "too large" };

/** The text of a file's bytes, UTF-16 after its BOM and UTF-8 otherwise; null when a NUL in its first 8 KB marks it binary. */
export function decodeText(bytes: Buffer): string | null {
    let text: string;
    if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
        text = bytes.toString("utf16le", 2);
    } else if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
        text = Buffer.from(bytes.subarray(2, bytes.length - (bytes.length % 2))).swap16().toString("utf16le");
    } else {
        text = bytes.toString("utf8");
        if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    }
    return text.slice(0, 8192).includes("\0") ? null : text;
}

/**
 * The project's text files and, while the watcher runs (`setLive`), their texts: the list is
 * walked once and each text read once, and the watcher's events (`onEvent`) keep them current.
 */
export class ProjectTextFiles {
    private readonly roots: string[];
    private readonly ignorePaths: string[];
    private readonly indexIgnore: (name: string) => boolean;
    private readonly indexedExtensions: ReadonlySet<string>;
    private filters: ProjectFilter[] | null = null;
    private live = false;
    /** While live: the files listed; null until walked, and after an event on a folder. */
    private files: Set<string> | null = null;
    private listed: string[] | null = null;
    /** Bumped by each event that adds or removes files: a walk across one answers once, unkept. */
    private listGeneration = 0;
    private readonly kept = new Map<string, string>();
    private keptLength = 0;
    /** Bumped per file by each of its events: a read across one answers once, unkept. */
    private readonly revisions = new Map<string, number>();
    /** Bumped when the watcher starts or stops: a read across that is not kept. */
    private epoch = 0;

    constructor(roots: readonly string[], ignorePaths: readonly string[], indexedExtensions: readonly string[]) {
        this.roots = roots.map(root => path.resolve(root));
        // The index leaves `.d.ts` files out; a text search does not.
        this.ignorePaths = ignorePaths.filter(pattern => pattern !== "**/*.d.ts");
        this.indexIgnore = picomatch([...ignorePaths]);
        this.indexedExtensions = new Set(indexedExtensions.map(ext => ext.toLowerCase()));
    }

    /** The watcher is running and ready, or stopped: what was kept is dropped either way. */
    setLive(live: boolean): void {
        // A .gitignore change restarts the watcher: the rules are read again by new filters.
        if (live) for (const filter of this.filters ?? []) filter.finishInitialScan();
        else this.filters = null;
        this.live = live;
        this.epoch++;
        this.files = null;
        this.listed = null;
        this.kept.clear();
        this.keptLength = 0;
    }

    /** The text files' rules admit `file` (or the folder): the watcher watches it for them. */
    admits(file: string, directory: boolean | undefined, initialScan: boolean): boolean {
        return this.filtersFor().some(filter => filter.allowsPath(file, directory, initialScan));
    }

    /** The text files, production folders first; kept while the watcher runs. */
    async list(): Promise<readonly string[]> {
        if (this.live && this.files) return this.listed ??= [...this.files];
        const generation = this.listGeneration;
        const epoch = this.epoch;
        const files = await this.walk();
        if (this.live && epoch === this.epoch && generation === this.listGeneration) {
            this.files = new Set(files);
            this.listed = files;
        }
        return files;
    }

    /** A watcher event: `add`, `change` or `unlink` of a file, `addDir` or `unlinkDir` of a folder. */
    onEvent(event: string, file: string): void {
        if (!this.live) return;
        const target = path.resolve(file);
        if (event === "addDir" || event === "unlinkDir") {
            // The files of a folder are walked again; the texts kept below a folder removed go.
            if (event === "unlinkDir") for (const known of [...this.kept.keys()]) if (isInsidePath(target, known)) this.drop(known);
            this.files = null;
            this.listed = null;
            this.listGeneration++;
            return;
        }
        if (event !== "add" && event !== "change" && event !== "unlink") return;
        this.drop(target);
        if (event === "change") return;
        this.listGeneration++;
        this.listed = null;
        if (!this.files) return;
        if (event === "unlink") {
            this.files.delete(target);
            return;
        }
        const root = this.roots.find(r => isInsidePath(r, target));
        if (root !== undefined && this.textName(target) && !this.indexTakes(root, target) &&
            this.filtersFor().some(filter => filter.allowsPath(target, false))) this.files.add(target);
    }

    /**
     * `file`'s text through the read gate, or why it was not read. While the watcher runs, a text
     * read is kept until an event for its file; `fresh` reads it again all the same.
     */
    async read(file: string, checks: ReadChecks, fresh = false): Promise<TextRead> {
        const known = fresh ? undefined : this.kept.get(file);
        if (known !== undefined) return { text: known };
        const root = this.roots.find(r => isInsidePath(r, file));
        if (root === undefined) return { skipped: "outside" };
        const epoch = this.epoch;
        const revision = this.revisions.get(file) ?? 0;
        const read = await readAdmittedBytes(root, file, checks);
        if (!("bytes" in read)) return read.skipped === "too large" ? { excluded: "too large" } : read;
        const text = decodeText(read.bytes);
        if (text === null) return { excluded: "binary" };
        if (this.live && epoch === this.epoch && revision === (this.revisions.get(file) ?? 0) &&
            !this.kept.has(file) && this.keptLength + text.length <= KEPT_TEXT_BUDGET) {
            this.kept.set(file, text);
            this.keptLength += text.length;
        }
        return { text };
    }

    /**
     * Each of `files` with its text, read 64 at a time: null for one that could not be read now.
     * A file left out (binary, over 500 KB) is not visited. `visit` returns true to stop.
     */
    async eachText(files: readonly string[], checks: ReadChecks, visit: (file: string, text: string | null) => boolean): Promise<void> {
        for (let k = 0; k < files.length; k += 64) {
            const batch = files.slice(k, k + 64);
            const reads = await Promise.all(batch.map(file => this.read(file, checks)));
            for (let i = 0; i < batch.length; i++) {
                const read = reads[i];
                if ("excluded" in read) continue;
                if (visit(batch[i], "text" in read ? read.text : null)) return;
            }
        }
    }

    /** Reads ahead, while the watcher runs, the texts it keeps: the first search finds them in RAM. */
    async load(checks: ReadChecks): Promise<void> {
        const files = await this.list();
        await this.eachText(files, checks, () => !this.live || this.keptLength > KEPT_TEXT_BUDGET * 0.95);
    }

    private filtersFor(): ProjectFilter[] {
        return this.filters ??= this.newFilters();
    }

    private newFilters(tracked?: boolean): ProjectFilter[] {
        return this.roots.map(root => new ProjectFilter(root, this.ignorePaths, { dotFolders: TEXT_DOT_FOLDERS, tracked }));
    }

    /**
     * Tells the files, code or text, that are read only while Git tracks them, under the rules of this moment. The
     * text files' rules admit every file that the index's own do. For one use: it keeps what it learns of folders.
     */
    dependsOnGit(): (file: string) => boolean {
        const whenTracked = this.newFilters(true), otherwise = this.newFilters(false);
        return file => this.textName(file) && whenTracked.some((filter, i) =>
            !otherwise[i].allowsPath(file, false, true) && filter.allowsPath(file, false, true));
    }

    /** Every root walked for the text files (with no watcher, under rules read afresh). */
    private async walk(): Promise<string[]> {
        const found = new Set<string>();
        for (const filter of this.live ? this.filtersFor() : this.newFilters()) {
            const accept = (file: string) => this.textName(file) && !this.indexTakes(filter.root, file);
            for await (const file of walkProjectFiles(filter.root, filter, { accept })) found.add(file);
        }
        return [...found];
    }

    /** A text file by its name; indexTakes leaves out the files the index reads. */
    private textName(file: string): boolean {
        const base = path.basename(file).toLowerCase();
        const ext = path.extname(base);
        return (TEXT_EXTENSIONS.has(ext) || TEXT_NAMES.has(base) || base.startsWith("dockerfile.") ||
            ext === ".dockerfile" || this.indexedExtensions.has(ext)) && shouldProcess(file, 0).process;
    }

    /** The index reads `file`, which the text rules admit: an indexed extension outside every dot-folder, off the index's ignore list. */
    private indexTakes(root: string, file: string): boolean {
        if (!this.indexedExtensions.has(path.extname(file).toLowerCase())) return false;
        const parts = path.relative(root, file).split(path.sep);
        if (parts.slice(0, -1).some(part => part.startsWith("."))) return false;
        return !this.indexIgnore(parts[parts.length - 1]) && !this.indexIgnore(parts.join("/"));
    }

    private drop(file: string): void {
        this.revisions.set(file, (this.revisions.get(file) ?? 0) + 1);
        const text = this.kept.get(file);
        if (text === undefined) return;
        this.kept.delete(file);
        this.keptLength -= text.length;
    }
}
