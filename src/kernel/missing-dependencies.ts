/**
 * missing-dependencies.ts — errors TypeScript gives because packages are not installed, not because of the edit.
 *
 * In a fresh clone every type of a library is `any` or missing. A new `import { z } from "zod"`, declared in
 * package.json, was then a new error and batch_edit refused it; so was a callback given to a function of the library.
 */
import fs from "fs";
import path from "path";
import type { NrekiStructuredError } from "./types.js";

/** Missing packages, ambient globals, namespaces and JSX declarations. */
const ENVIRONMENT_CODES = new Set([
    "TS2307", "TS2792", "TS2882", "TS2875", "TS7016", "TS2688",
    "TS2503", "TS2580", "TS2582", "TS2584", "TS2591", "TS2593",
    // TS7006/TS7031 depend on whether a callback lost its contextual type.
    // The TypeScript backend still has the source tree and checks those there.
    "TS7026",
]);

/** An error that asks for a package, by its TypeScript code. */
export const asksForPackage = (code: number): boolean => ENVIRONMENT_CODES.has(`TS${code}`);

/** The package `file` belongs to declares dependencies, and no node_modules from there up holds any. */
export function dependenciesMissing(file: string, root: string): boolean {
    const top = path.resolve(root);
    let declares = false;
    for (let dir = path.dirname(path.resolve(file)); ; dir = path.dirname(dir)) {
        if (fs.existsSync(path.join(dir, "node_modules"))) return false;
        if (!declares) {
            try {
                const manifest: unknown = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
                if (manifest && typeof manifest === "object") {
                    declares = Object.entries(manifest).some(([key, value]) => /dependencies$/i.test(key)
                        && !!value && typeof value === "object" && Object.keys(value).length > 0);
                }
            } catch { /* no manifest here */ }
        }
        // node_modules above the project still serves it (a monorepo opened at one package).
        if (path.dirname(dir) === dir) return declares;
        if (dir === top && !declares) return false;
    }
}

/** `errors` without the ones an installed node_modules would not give. A missing local module is always the edit's. */
export function withoutEnvironmentErrors(errors: readonly NrekiStructuredError[], root: string): NrekiStructuredError[] {
    const missing = new Map<string, boolean>();
    return errors.filter(e => {
        if (!ENVIRONMENT_CODES.has(e.code) || /'\.{1,2}\//.test(e.message)) return true;
        const file = path.resolve(root, e.file);
        const dir = path.dirname(file);
        let answer = missing.get(dir);
        if (answer === undefined) missing.set(dir, answer = dependenciesMissing(file, root));
        return !answer;
    });
}
