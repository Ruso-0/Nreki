/**
 * project-config.ts - reads a tsconfig as the TypeScript of its project does.
 *
 * NREKI checks with its own TypeScript 5. TypeScript 6 and 7 changed what an absent option means (`strict` is on, no
 * `@types` package comes in by itself) and added targets and libraries that version 5 does not know, so it left them
 * out and refused correct code (`target: es2026` had no `Map`). For those projects the options are written out here,
 * and the libraries are the ones of the project's own TypeScript. Its files are read as text and never run.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import * as ts from "typescript";
import { toPosix } from "../utils/to-posix.js";

interface Version {
    /** As it is written. */
    text: string;
    major: number;
    minor: number;
}

interface ProjectTypeScript extends Version {
    /** Where its `lib.*.d.ts` are. Undefined when it is not installed. */
    libraries: string | undefined;
}

/** What `target` means when nobody writes it. */
const defaultTarget = (version: ProjectTypeScript): string => version.major > 7 || (version.major === 7 && version.minor > 0) ? "es2026" : "es2025";

/** The first target that TypeScript 5 does not know is es2025. */
const isNewer = (name: string): boolean => /^es20(?:2[5-9]|[3-9]\d)$/.test(name);

function isFolder(folder: string): boolean {
    return ts.sys.directoryExists(folder);
}

/** A property of a JSON object, by its name. */
function property(node: ts.Expression | undefined, name: string): ts.PropertyAssignment | undefined {
    if (!node || !ts.isObjectLiteralExpression(node)) return undefined;
    return node.properties.filter(ts.isPropertyAssignment).find(item => ts.isStringLiteral(item.name) && item.name.text === name);
}

function readJson(file: string): ts.Expression | undefined {
    const text = ts.sys.readFile(file);
    return text === undefined ? undefined : ts.parseJsonText(file, text).statements.at(0)?.expression;
}

function versionIn(item: ts.PropertyAssignment | undefined): Version | undefined {
    if (!item || !ts.isStringLiteral(item.initializer)) return undefined;
    const { text } = item.initializer, found = /^(?:npm:.*@)?[\^~>=v\s]*(\d+)(?:\.(\d+))?/.exec(text);
    return found ? { text, major: Number(found[1]), minor: Number(found[2] ?? 0) } : undefined;
}

/** TypeScript 7 keeps its libraries in the package of the platform, beside its own. */
function libraryFolder(installed: string): string | undefined {
    let real = installed;
    try { real = fs.realpathSync(installed); } catch { /* the path as it is */ }
    const folders = [path.join(real, "lib")];
    const beside = [path.join(real, "node_modules", "@typescript"), path.join(path.dirname(real), "@typescript")];
    for (const scope of beside) {
        if (!isFolder(scope)) continue;
        for (const name of ts.sys.getDirectories(scope)) {
            if (name.startsWith("typescript-")) folders.push(path.join(scope, name, "lib"));
        }
    }
    return folders.find(folder => ts.sys.fileExists(path.join(folder, "lib.es5.d.ts")));
}

/** The TypeScript that a project uses: the one installed, or else the one its package.json asks for. */
function projectTypeScript(start: string): ProjectTypeScript | undefined {
    let asked: ProjectTypeScript | undefined;
    for (let folder = path.resolve(start); ; folder = path.dirname(folder)) {
        const installed = path.join(folder, "node_modules", "typescript");
        const version = versionIn(property(readJson(path.join(installed, "package.json")), "version"));
        if (version) return { ...version, libraries: libraryFolder(installed) };
        if (!asked) {
            const manifest = readJson(path.join(folder, "package.json"));
            for (const group of ["devDependencies", "dependencies", "peerDependencies"]) {
                const range = versionIn(property(property(manifest, group)?.initializer, "typescript"));
                if (range) { asked = { ...range, libraries: undefined }; break; }
            }
        }
        if (path.dirname(folder) === folder) return asked;
    }
}

/**
 * TypeScript 5 drops a `target` or a `lib` that it does not know. The names travel in two options of text that change no
 * check, `charset` and `mapRoot`, because those follow `extends` as `target` and `lib` do. They are taken out after. What
 * the project says in those two goes to `sourceRoot`, which changes no check either.
 */
function keepNames(text: string | undefined): string | undefined {
    if (text === undefined) return undefined;
    const file = ts.parseJsonText("tsconfig.json", text), options = property(file.statements.at(0)?.expression, "compilerOptions")?.initializer;
    const target = property(options, "target")?.initializer, lib = property(options, "lib")?.initializer;
    const changes: Array<{ node: ts.Node; text: string }> = ["charset", "mapRoot"].flatMap(name => property(options, name) ?? [])
        .map(({ name }) => ({ node: name, text: '"sourceRoot"' }));
    if (target) {
        const name = ts.isStringLiteral(target) ? target.text.toLowerCase() : undefined;
        changes.push({ node: target, text: `${name && isNewer(name) ? '"esnext"' : target.getText(file)}, "charset": ${name ? JSON.stringify(name) : "null"}` });
    }
    if (lib) {
        const names = ts.isArrayLiteralExpression(lib) ? lib.elements.filter(ts.isStringLiteral).map(e => e.text.toLowerCase()).join(",") : undefined;
        changes.push({ node: lib, text: `null, "mapRoot": ${names === undefined ? "null" : JSON.stringify(names)}` });
    }
    let out = text;
    for (const { node, text: replacement } of changes.sort((a, b) => b.node.pos - a.node.pos)) {
        out = out.slice(0, node.getStart(file)) + replacement + out.slice(node.end);
    }
    return out;
}

const expanded = new Map<string, string[]>();

/** Those libraries and the ones they bring in, by path: TypeScript 5 does not find the new ones by their name. */
function libraryFiles(folder: string, version: string, names: readonly string[]): string[] {
    const id = `${folder}\0${version}\0${names.join()}`, known = expanded.get(id);
    if (known) return known;
    const files = new Set<string>();
    const at = (name: string): string => toPosix(path.join(folder, `lib${name && `.${name}`}.d.ts`));
    const add = (name: string): void => {
        let file = at(name);
        // A part of esnext moves to the edition that adopts it, and TypeScript still takes its old name.
        if (name.startsWith("esnext.") && !ts.sys.fileExists(file)) {
            for (let year = 2040; year > 2014; year--) {
                const moved = at(name.replace("esnext", `es${year}`));
                if (ts.sys.fileExists(moved)) { file = moved; break; }
            }
        }
        if (files.has(file)) return;
        const text = ts.sys.readFile(file);
        if (text === undefined) return;
        files.add(file);
        for (const inner of ts.preProcessFile(text, false).libReferenceDirectives) add(inner.fileName.toLowerCase());
    };
    names.forEach(add);
    const list = [...files];
    expanded.set(id, list);
    return list;
}

/** What `lib` calls by another name than its file. */
const LIBRARY_NAMES: ReadonlyMap<string, string> = new Map([["es6", "es2015"], ["es7", "es2016"], ["esnext.regexp", "es2024.regexp"]]);

/** The libraries that a target brings when there is no `lib`. */
function targetLibrary(target: string): string {
    if (target === "es3" || target === "es5") return "";
    return target === "es6" || target === "es2015" ? "es6" : `${target}.full`;
}

/** The nearest that TypeScript 5 has, for a project whose own TypeScript is not installed. */
function olderLibrary(name: string): string {
    const [edition, ...rest] = name.split(".");
    if (isNewer(edition)) return rest[0] === "full" ? "esnext.full" : "esnext";
    return edition === "esnext" && rest.length > 0 && rest[0] !== "full" ? "esnext" : name;
}

function writeOutDefaults(options: ts.CompilerOptions, version: ProjectTypeScript, folder: string): void {
    const target = options.charset || defaultTarget(version), names = options.mapRoot;
    delete options.charset;
    delete options.mapRoot;
    options.strict ??= true;
    options.alwaysStrict ??= true; // also with `strict: false`
    options.esModuleInterop ??= true;
    options.allowSyntheticDefaultImports ??= true;
    options.noUncheckedSideEffectImports ??= true;
    options.libReplacement ??= false;
    if (options.module === undefined && isNewer(target)) options.module = ts.ModuleKind.ES2022;
    options.target ??= ts.ScriptTarget.ESNext;
    if (options.module === undefined) {
        options.module = options.target === ts.ScriptTarget.ESNext ? ts.ModuleKind.ESNext
            : options.target >= ts.ScriptTarget.ES2022 ? ts.ModuleKind.ES2022
                : options.target >= ts.ScriptTarget.ES2020 ? ts.ModuleKind.ES2020
                    : options.target >= ts.ScriptTarget.ES2015 ? ts.ModuleKind.ES2015 : ts.ModuleKind.CommonJS;
    }
    const { module } = options, isNode = module >= ts.ModuleKind.Node16 && module <= ts.ModuleKind.NodeNext;
    const isOld = module === ts.ModuleKind.None || module === ts.ModuleKind.AMD || module === ts.ModuleKind.UMD || module === ts.ModuleKind.System;
    if (!isNode && !isOld) options.moduleResolution ??= ts.ModuleResolutionKind.Bundler;

    // `"*"` asks for what every absent `types` used to bring in.
    if (options.types?.includes("*")) {
        const all = ts.getAutomaticTypeDirectiveNames({ ...options, types: undefined }, ts.sys);
        options.types = [...new Set([...all, ...options.types.filter(name => name !== "*")])];
    }
    options.types ??= [];

    if (options.noLib) return;
    const wanted = names === undefined ? [targetLibrary(target)] : names.split(",").filter(Boolean).map(name => LIBRARY_NAMES.get(name) ?? name);
    // In these versions `dom` and `webworker` have their iterables inside.
    const asked = version.libraries ? wanted
        : wanted.flatMap(name => name === "dom" || name === "webworker" ? [name, `${name}.iterable`, `${name}.asynciterable`] : [olderLibrary(name)]);
    options.lib = libraryFiles(folder, version.text, asked);
    // Its files name libraries that TypeScript 5 does not know, which it would report in them.
    options.skipDefaultLibCheck ??= true;
}

/** The options and the files of a tsconfig, with what its project's TypeScript understands. */
export function readProjectConfig(file: string, base: string, host: ts.ParseConfigHost = ts.sys): { parsed: ts.ParsedCommandLine; error: ts.Diagnostic | undefined } {
    const version = projectTypeScript(path.dirname(file)), isNew = version !== undefined && version.major >= 6;
    const readFile = isNew ? (name: string) => keepNames(ts.sys.readFile(name)) : (name: string) => ts.sys.readFile(name);
    const raw = ts.readConfigFile(file, readFile);
    const parsed = ts.parseJsonConfigFileContent(raw.config, { ...host, readFile: isNew ? readFile : host.readFile }, base, undefined, file);
    if (isNew) writeOutDefaults(parsed.options, version, version.libraries ?? path.dirname(ts.sys.getExecutingFilePath()));
    return { parsed, error: raw.error };
}

/** The library folder that goes with some options, which can be the project's. */
export function defaultLibrary(options: ts.CompilerOptions): string {
    const first = options.lib?.at(0);
    return first !== undefined && path.isAbsolute(first) ? path.posix.join(path.posix.dirname(first), "lib.d.ts") : ts.getDefaultLibFilePath(options);
}

/** As TypeScript's own host, with the libraries that go with the options of each program. */
export function createProjectHost(options: ts.CompilerOptions, system: ts.System): ts.CompilerHost {
    const host = ts.createIncrementalCompilerHost(options, system);
    host.getDefaultLibFileName = defaultLibrary;
    host.getDefaultLibLocation = undefined; // the folder of that file
    return host;
}
