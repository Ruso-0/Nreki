import * as ts from "typescript";

/**
 * Of most files of a big project, a program reads only what they declare, in a `.d.ts` that is not on the disk, and the
 * `.ts` is hidden from it. Here it looks for every import as if none was, and takes then the `.d.ts` of the file that it
 * finds. By itself, TypeScript does not look for one where the project names the `.ts`. With an alias of `paths` it failed,
 * and no edit of a file with that import could be written. With the `exports` of a package, the import was left without
 * types, and any mistake went in.
 */
export function lookBehind(host: ts.CompilerHost, hides: (name: string) => boolean): void {
    let cache: ts.ModuleResolutionCache | undefined;
    // TypeScript asks for it once for each program, before the first import.
    host.getModuleResolutionCache = () => cache = ts.createModuleResolutionCache(host.getCurrentDirectory(), host.getCanonicalFileName);
    // `this` is the host of that program, which can be a copy of this one with other files.
    host.resolveModuleNameLiterals = function (this: ts.ModuleResolutionHost, names, from, redirect, options, source) {
        const all: ts.ModuleResolutionHost = { ...this, fileExists: name => this.fileExists(name) || hides(name) };
        return names.map(name => {
            const found = ts.resolveModuleName(name.text, from, options, all, cache, redirect, ts.getModeForUsageLocation(source, name, options));
            const file = found.resolvedModule;
            if (!file || !hides(file.resolvedFileName)) return found;
            const resolvedFileName = file.resolvedFileName.replace(/\.([cm]?)tsx?$/i, ".d.$1ts");
            return { ...found, resolvedModule: { ...file, resolvedFileName, extension: resolvedFileName.slice(resolvedFileName.lastIndexOf(".d.")) } };
        });
    };
}
