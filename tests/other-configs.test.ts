/**
 * What another tsconfig can find that the main one does not, in the edited files or in who uses them. The hook and the footer
 * of batch_edit go by it before they say that nobody has to run tsc: in a monorepo they said it with an error left (found
 * 2026-12-26, in every version since 13.4.0).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as ts from "typescript";
import { afterEach, describe, expect, it } from "vitest";
import { buildValidationBanner } from "../src/handlers/code/validation-banner.js";
import { OtherConfigScanner, checksDifferently, type OtherConfigImpact, type OtherConfigLimits } from "../src/kernel/other-configs.js";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }); });

function project(files: Readonly<Record<string, string>>): string {
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "nreki-other-configs-")));
    dirs.push(root);
    for (const [name, text] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
        fs.writeFileSync(path.join(root, name), text);
    }
    return root;
}

describe("whether another tsconfig can find what the main one does not", () => {
    it.each<[string, ts.CompilerOptions, ts.CompilerOptions]>([
        ["checks types of JavaScript", {}, { checkJs: true }],
        ["asks for a type in all that is exported", {}, { isolatedDeclarations: true }],
        ["looks for the files of the imports without names", {}, { noUncheckedSideEffectImports: true }],
        ["changes the extensions of the imports", {}, { rewriteRelativeImportExtensions: true }],
        ["looks for the files with another ending", {}, { moduleSuffixes: [".web", ""] }],
        ["has its aliases from another folder", { paths: { "@/*": ["./*"] }, pathsBasePath: "/x" }, { paths: { "@/*": ["./*"] }, pathsBasePath: "/x/a" }],
        ["takes the types of another folder", { typeRoots: ["/x/types"] }, { typeRoots: ["/x/a/types"] }],
        ["does not take JavaScript", { allowJs: true }, {}],
        ["does not take the globals of a module", { allowUmdGlobalAccess: true }, {}],
        ["takes fewer types", { types: ["node", "vitest/globals"] }, { types: ["node"] }],
    ])("one that %s can", (_what, main, other) => {
        expect(checksDifferently(main, other)).toBe(true);
        expect(checksDifferently(main, { ...main })).toBe(false);
        expect(checksDifferently(other, { ...other })).toBe(false);
    });

    it("one that only lets more through cannot", () => {
        expect(checksDifferently({ checkJs: true, isolatedDeclarations: true, types: ["node"] }, { allowJs: true, allowUmdGlobalAccess: true, types: ["node", "jest"] })).toBe(false);
    });

    it("without a list, the main one takes the types of all the installed packages", () => {
        const root = project({ "types/node/package.json": '{"name":"@types/node","types":"index.d.ts"}', "types/node/index.d.ts": "", "types/jest/index.d.ts": "" });
        const main: ts.CompilerOptions = { typeRoots: [path.join(root, "types")] };
        expect(checksDifferently(main, { ...main, types: ["node"] })).toBe(true);
        expect(checksDifferently(main, { ...main, types: ["node", "jest", "vitest"] })).toBe(false);
    });
});

describe("which tsconfigs hold an edited file or who uses it", () => {
    const OPTIONS = { strict: true, target: "es2022", module: "esnext", moduleResolution: "bundler", types: [] };
    const config = (more: Readonly<Record<string, boolean>>, of: Readonly<Record<string, string[]>> = { include: ["src"] }): string => JSON.stringify({ compilerOptions: { ...OPTIONS, ...more }, ...of });
    const FILES = {
        "tsconfig.json": config({}, { include: ["packages/*/src"] }),
        "packages/a/src/list.ts": "export const list = [1];\n", "packages/a/src/index.ts": 'export * from "./list";\n', "packages/a/src/main.ts": 'import "./index";\n',
        "packages/b/src/uses.ts": 'import { list } from "../../a/src/index";\nexport const first = list[0];\n',
    };
    /** The kernel reads the main tsconfig again for each native edit, and gives its options in another object. */
    function search(root: string, scanner: OtherConfigScanner): OtherConfigImpact {
        const main = path.join(root, "tsconfig.json"), parsed = ts.getParsedCommandLineOfConfigFile(main, {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic: () => {} });
        if (!parsed) throw new Error("no tsconfig");
        const found = scanner.impact(main, parsed.options, parsed.fileNames, [path.join(root, "packages/a/src/list.ts")]);
        return { ...found, importers: found.importers.sort(), users: found.users.sort() };
    }
    function impactOf(files: Readonly<Record<string, string>>, limits: Partial<OtherConfigLimits> = {}, prepare = (_root: string): void => {}): OtherConfigImpact {
        const root = project({ ...FILES, ...files });
        prepare(root);
        return search(root, new OtherConfigScanner(root, limits));
    }
    const NONE: OtherConfigImpact = { configs: [], importers: [], users: [], ofUsers: [], unsearched: [] };
    const USERS = ["packages/a/src/index.ts", "packages/a/src/main.ts", "packages/b/src/uses.ts"];

    it("one that forbids the same matters to nobody", () => {
        expect(impactOf({ "packages/b/tsconfig.json": config({}) })).toEqual(NONE);
    });

    it("a stricter one of who uses the file, through others too, matters when what it exports changes", () => {
        expect(impactOf({ "packages/b/tsconfig.json": config({ noUncheckedIndexedAccess: true }) })).toEqual({ ...NONE, users: USERS, ofUsers: ["packages/b/tsconfig.json"] });
    });

    it("a stricter one that only names its entry holds all that is below it", () => {
        expect(impactOf({ "packages/a/tsconfig.json": config({ noUncheckedIndexedAccess: true }, { files: ["src/main.ts"] }) }))
            .toEqual({ ...NONE, users: USERS, configs: ["packages/a/tsconfig.json"] });
    });

    it("finds who uses the file by the name of its package, and who uses those", () => {
        const found = impactOf({
            "packages/a/package.json": '{"name":"@x/a","exports":{".":"./src/index.ts"}}', "tools/tsconfig.json": config({}),
            "tools/src/first.ts": 'import { list } from "@x/a";\nexport const first = list[0];\n', "tools/src/second.ts": 'export { first } from "./first";\n', "tools/src/other.ts": "export {};\n",
        }, {}, root => {
            fs.mkdirSync(path.join(root, "node_modules/@x"), { recursive: true });
            fs.symlinkSync(path.join(root, "packages/a"), path.join(root, "node_modules/@x/a"), "junction");
        });
        expect(found).toEqual({ ...NONE, configs: ["tools/tsconfig.json"], importers: ["tools/src/first.ts", "tools/src/second.ts"], users: USERS });
    });

    it("reads a file again only when it changed, until one comes or goes", () => {
        const root = project({ ...FILES, "packages/b/tsconfig.json": config({ noUncheckedIndexedAccess: true }) }), scanner = new OtherConfigScanner(root);
        const index = path.join(root, "packages/a/src/index.ts"), when = new Date(1_700_000_000_000);
        fs.utimesSync(index, when, when);
        expect(search(root, scanner).users).toEqual(USERS);
        // Another text of the same length and time: whoever reads the file again sees it.
        fs.writeFileSync(index, 'export * from "./lost";\n');
        fs.utimesSync(index, when, when);
        expect(search(root, scanner).users).toEqual(USERS);
        scanner.forgetFiles();
        expect(search(root, scanner).users).toEqual([]);
    });

    it("a stricter one is named as not searched when the limits do not let it look for who uses the file", () => {
        expect(impactOf({ "packages/b/tsconfig.json": config({ noUncheckedIndexedAccess: true }) }, { maxProgramFiles: 1 }).unsearched).toEqual(["packages/b/tsconfig.json"]);
    });
});

describe("the footer of batch_edit", () => {
    const footer = (exportedApiUnchanged: boolean | undefined, configsOfUsers: string[]): string => buildValidationBanner({
        kernelRan: true, mode: "project", files: ["packages/a/src/list.ts"], coverage: () => ({ backend: "typescript" }), exportedApiUnchanged,
        dependents: { lookedUp: true, checked: 0, total: 0, configsOfUsers },
    });

    it("says which tsconfigs forbid more to who uses the file, unless the exported API is the same", () => {
        expect(footer(undefined, [])).toContain("Re-running tsc is redundant");
        const said = footer(undefined, ["packages/b/tsconfig.json"]);
        expect(said).toContain("If the exported API changed, compile packages/b/tsconfig.json too (tsc -p <config>): stricter for files that use it.");
        expect(said).not.toContain("Re-running tsc is redundant");
        expect(footer(true, ["packages/b/tsconfig.json"])).toContain("Re-running tsc is redundant");
        expect(footer(undefined, ["a.json", "b.json", "c.json", "d.json", "e.json"])).toContain("compile a.json, b.json, c.json +2 too");
    });
});
