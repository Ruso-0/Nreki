/**
 * git-tracked.ts - what git tracks below a folder, read from the index of its checkout.
 *
 * git applies .gitignore only to files it does not track yet, and a folder named build or coverage
 * can hold sources. The project filter took both rules literally, so files of the repository itself
 * were never read: src/jsonata.js under JSONata's rule `jsonata.js`, hono's build/build.ts (some
 * file in 10 of 59 public projects). The index is parsed here, never through `git`, which a
 * repository's own configuration can make run a program (see state-hygiene.ts). An index this parser
 * does not read (version 4, SHA-256 names) tracks nothing: the rules then decide alone.
 */
import fs from "node:fs";
import path from "node:path";
import { indexedPaths, MAX_INDEX_BYTES } from "./state-hygiene.js";

interface Tracked { stamp: string; files: ReadonlySet<string>; folders: ReadonlySet<string> }

const NOTHING: Tracked = { stamp: "", files: new Set(), folders: new Set() };
/** By index file, shared by the filters of a project (one is made per file event); the oldest goes first. */
const kept = new Map<string, Tracked>();
const MAX_KEPT = 8;

/** Any case on Windows, as the filter's .gitignore rules. */
const fold = (name: string): string => process.platform === "win32" ? name.toLowerCase() : name;

function readTracked(index: string, previous?: Tracked): Tracked {
    try {
        const stat = fs.lstatSync(index, { bigint: true, throwIfNoEntry: false });
        if (!stat?.isFile() || stat.size > MAX_INDEX_BYTES) return NOTHING;
        // Git replaces the index on every change. NTFS file identifiers need all 64 bits.
        const stamp = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
        if (previous?.stamp === stamp) return previous;
        const known = kept.get(index);
        if (known?.stamp === stamp) return known;
        const files = new Set<string>(), folders = new Set<string>();
        for (const name of indexedPaths(fs.readFileSync(index), () => true) ?? []) {
            const file = fold(name);
            files.add(file);
            for (let end = file.lastIndexOf("/"); end > 0; end = file.lastIndexOf("/", end - 1)) {
                const folder = file.slice(0, end);
                if (folders.has(folder)) break;
                folders.add(folder);
            }
        }
        const read = { stamp, files, folders };
        kept.delete(index);
        kept.set(index, read);
        const oldest = kept.keys().next().value;
        if (kept.size > MAX_KEPT && oldest !== undefined) kept.delete(oldest);
        return read;
    } catch {
        return NOTHING;
    }
}

/** The index of the checkout around a folder, and the folder's place in it. */
export class GitIndex {
    private constructor(private readonly file: string, private readonly prefix: string) {}

    /** null when no checkout holds `root`, or its .git file names a network share, which is never opened. */
    static around(root: string): GitIndex | null {
        try {
            let prefix = "";
            for (let dir = path.resolve(root); ; dir = path.dirname(dir)) {
                const marker = path.join(dir, ".git");
                const stat = fs.lstatSync(marker, { throwIfNoEntry: false });
                if (stat?.isDirectory()) return new GitIndex(path.join(marker, "index"), prefix);
                if (stat?.isFile()) {
                    // A linked worktree or a submodule: one line that names its folder.
                    const target = stat.size < 4096 ? /^gitdir: (.+?)\s*$/.exec(fs.readFileSync(marker, "utf8"))?.[1] : undefined;
                    return target && !/^[\\/]{2}/.test(target) ? new GitIndex(path.resolve(dir, target, "index"), prefix) : null;
                }
                if (path.dirname(dir) === dir) return null;
                prefix = `${path.basename(dir)}/${prefix}`;
            }
        } catch {
            return null;
        }
    }

    /** git tracks the file `relative` (with `/`), or something below it when it is a folder. */
    tracks(relative: string, directory: boolean): boolean {
        const { files, folders } = readTracked(this.file);
        return (directory ? folders : files).has(fold(this.prefix + relative));
    }

    /** Git can stage or untrack an ignored file without touching the working tree.
     * Rewriting the same set of paths (e.g. git status) changes no admission rule, and neither does a name that is
     * read, or left out, whether Git tracks it or not: `rules` is asked on each change which names depend on it. */
    membershipCheck(rules: () => (relative: string) => boolean): () => boolean {
        let previous = readTracked(this.file);
        const prefix = fold(this.prefix);
        return () => {
            const before = previous;
            previous = readTracked(this.file, before);
            if (before === previous) return false;
            let matters: ((relative: string) => boolean) | undefined;
            const added = (a: Tracked, b: Tracked) => {
                for (const file of a.files) {
                    if (file.startsWith(prefix) && !b.files.has(file) && (matters ??= rules())(file.slice(prefix.length))) return true;
                }
                return false;
            };
            return added(previous, before) || added(before, previous);
        };
    }
}
