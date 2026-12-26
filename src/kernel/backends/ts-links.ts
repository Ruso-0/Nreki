import * as path from "node:path";
import * as ts from "typescript";
import { isInsidePath } from "../../utils/project-filter.js";
import { toPosix } from "../../utils/to-posix.js";

const IS_INSTALLED = /[\\/]node_modules[\\/]/;

/** What a program reads. */
export interface ReadHost extends Pick<ts.System, "readFile" | "fileExists" | "directoryExists"> {
    /** Whether a file is there and `fileExists` says that it is not: what it declares is shown in its place. */
    hides?: (name: string) => boolean;
}

const realPath = (name: string): string => toPosix(ts.sys.realpath?.(name) ?? name);

/**
 * The name of a file of the project that a link leads to. An edit has each file by its path below the root. A package of the
 * monorepo is a link in `node_modules`, and the project itself can be open through one: with another name, a program would
 * read the file as it is on the disk, without the edit.
 */
export class LinkedFiles {
    private readonly folders = new Map<string, string>();
    private root = "";
    private realRoot = "";
    private isLink = false;
    private movesImports = false;

    public open(root: string): void {
        this.root = root;
        this.realRoot = realPath(root);
        this.isLink = path.relative(root, this.realRoot) !== "";
        this.folders.clear();
    }

    /**
     * For another edit, or another look at the same one: they can have changed. `edit`: what it has of each file, `null`
     * for one that it deletes.
     */
    public readAgain(edit: ReadonlyMap<string, string | null> = new Map()): void {
        this.folders.clear();
        this.movesImports = [...edit].some(([file, text]) => text === null || path.basename(file) === "package.json" || !ts.sys.fileExists(file));
    }

    /** Where a link leads, below the root of the project when it is there. */
    public placeOf(name: string): string {
        // Of a file that only the edit has, the disk gives back the name that it was asked for.
        if (this.movesImports && IS_INSTALLED.test(name) && !ts.sys.fileExists(name) && !ts.sys.directoryExists(name)) return this.nameOf(name);
        const real = realPath(name);
        return this.isLink && isInsidePath(this.realRoot, real) ? toPosix(path.join(this.root, path.relative(this.realRoot, real))) : real;
    }

    /**
     * Reads by its path below the root what is asked for by a link. TypeScript looks for an import by the link, and takes the
     * file that it finds by the other name. So this only matters while the edit can lead an import elsewhere, or with
     * `preserveSymlinks` (`keepsLinks`), that leaves the file the name that it has in `node_modules`.
     */
    public follow(read: ReadHost, keepsLinks: () => boolean | undefined): ReadHost {
        const nameOf = (name: string): string => this.movesImports || keepsLinks() ? this.nameOf(name) : name, { hides } = read;
        return {
            readFile: file => read.readFile(nameOf(file)), fileExists: file => read.fileExists(nameOf(file)),
            directoryExists: folder => read.directoryExists(nameOf(folder)), hides: hides && (file => hides(nameOf(file))),
        };
    }

    private nameOf(name: string): string {
        return IS_INSTALLED.test(name) ? toPosix(path.join(this.folderOf(path.dirname(name)), path.basename(name))) : name;
    }

    private folderOf(folder: string): string {
        const above = path.dirname(folder), known = this.folders.get(folder);
        if (known !== undefined) return known;
        const isThere = above === folder || ts.sys.directoryExists(folder);
        const found = isThere ? this.placeOf(folder) : toPosix(path.join(this.folderOf(above), path.basename(folder))); // the edit can make it
        this.folders.set(folder, found);
        return found;
    }
}
