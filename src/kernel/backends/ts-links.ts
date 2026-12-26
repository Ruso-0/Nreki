import * as path from "node:path";
import * as ts from "typescript";
import { isInsidePath } from "../../utils/project-filter.js";
import { toPosix } from "../../utils/to-posix.js";

const IS_INSTALLED = /[\\/]node_modules[\\/]/;

/** What a program reads. */
export type ReadHost = Pick<ts.System, "readFile" | "fileExists" | "directoryExists">;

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

    public open(root: string): void {
        this.root = root;
        this.realRoot = realPath(root);
        this.isLink = path.relative(root, this.realRoot) !== "";
        this.folders.clear();
    }

    /** For another edit, or another look at the same one: they can have changed. */
    public readAgain(): void {
        this.folders.clear();
    }

    /** Where a link leads, below the root of the project when it is there. */
    public placeOf(name: string): string {
        const real = realPath(name);
        return this.isLink && isInsidePath(this.realRoot, real) ? toPosix(path.join(this.root, path.relative(this.realRoot, real))) : real;
    }

    /** With `preserveSymlinks` a file keeps the name that it has in `node_modules`: it is read by the other one. */
    public follow(read: ReadHost): ReadHost {
        return {
            readFile: file => read.readFile(this.nameOf(file)), fileExists: file => read.fileExists(this.nameOf(file)),
            directoryExists: folder => read.directoryExists(this.nameOf(folder)),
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
