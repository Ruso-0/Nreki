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
import { isInsidePath } from "../utils/project-filter.js";
import { toPosix } from "../utils/to-posix.js";

/** What NREKI uses of a tsconfig. */
export interface ProjectConfig {
    options: ts.CompilerOptions;
    fileNames: string[];
    projectReferences: readonly ts.ProjectReference[] | undefined;
    /** What is wrong with its settings. */
    errors: ts.Diagnostic[];
    /** The file cannot be read, or there is a mistake in its JSON. */
    error: ts.Diagnostic | undefined;
    /** Whether what it leaves out has the value of TypeScript 6 or 7: `strict`, and no `@types` package by itself. */
    assumesNew: boolean;
    /** Whether it does not say which packages of types it wants. */
    leavesTypes: boolean;
    /** Whether it would read otherwise now: it changed, one that it extends did, or the project's TypeScript did. */
    isOld: () => boolean;
}

interface Version {
    /** As it is written. */
    text: string;
    major: number;
    minor: number;
}

/** The version that a package.json asks for. */
interface AskedVersion extends Version {
    /** Or a later one: `>=6`, `^6 || ^7`, `6 - 7`. */
    orLater: boolean;
}

interface ProjectTypeScript extends Version {
    /** Where its `lib.*.d.ts` are. Undefined when it is not installed. */
    libraries: string | undefined;
}

/** The value of a property of a JSON object, by its name. */
export function jsonProperty(node: ts.Expression | undefined, name: string): ts.Expression | undefined {
    if (!node || !ts.isObjectLiteralExpression(node)) return undefined;
    for (const item of node.properties) {
        if (ts.isPropertyAssignment(item) && ts.isStringLiteral(item.name) && item.name.text === name) return item.initializer;
    }
    return undefined;
}

/** The value of a JSON file. With `\` in its path, TypeScript throws when there is a mistake in the file. */
export function readJson(file: string): ts.Expression | undefined {
    const text = ts.sys.readFile(file);
    return text === undefined ? undefined : ts.parseJsonText(toPosix(file), text).statements.at(0)?.expression;
}

/** The file cannot be read, or there is a mistake in its JSON. */
export function jsonMistake(file: string, read = (name: string) => ts.sys.readFile(name)): ts.Diagnostic | undefined {
    return ts.readConfigFile(toPosix(file), read).error;
}

function versionIn(node: ts.Expression | undefined): AskedVersion | undefined {
    if (!node || !ts.isStringLiteral(node)) return undefined;
    const range = node.text.replace(/^npm:.*@/, ""), found = /^[\^~>=v\s]*(\d+)(?:\.(\d+))?/.exec(range);
    return found ? { text: node.text, major: Number(found[1]), minor: Number(found[2] ?? 0), orLater: /^\s*>|\|\||\s-\s/.test(range) } : undefined;
}

/** TypeScript 7 keeps its libraries in the package of the platform, that it looks for as Node does: from its folder up. */
function libraryFolder(installed: string): string | undefined {
    let real = installed;
    try { real = fs.realpathSync(installed); } catch { /* the path as it is */ }
    const hasLibraries = (folder: string): boolean => ts.sys.fileExists(path.join(folder, "lib.es5.d.ts"));
    if (hasLibraries(path.join(real, "lib"))) return path.join(real, "lib");
    for (let folder = real; ; folder = path.dirname(folder)) {
        const scope = path.join(folder, "node_modules", "@typescript"), names = ts.sys.directoryExists(scope) ? ts.sys.getDirectories(scope) : [];
        const found = names.filter(name => name.startsWith("typescript-")).map(name => path.join(scope, name, "lib")).find(hasLibraries);
        if (found || path.dirname(folder) === folder) return found;
    }
}

/** The TypeScript that a project uses: the one installed, or else the one its package.json asks for. */
function projectTypeScript(start: string): ProjectTypeScript | undefined {
    let asked: AskedVersion | undefined, peer: AskedVersion | undefined;
    for (let folder = path.resolve(start); ; folder = path.dirname(folder)) {
        const installed = path.join(folder, "node_modules", "typescript");
        const version = versionIn(jsonProperty(readJson(path.join(installed, "package.json")), "version"));
        // Further up it can be the one of another project: it counts when it is what this one asks for.
        if (version && (!asked || version.major === asked.major || (asked.orLater && version.major > asked.major))) {
            return { ...version, libraries: libraryFolder(installed) };
        }
        if (!asked) {
            const manifest = readJson(path.join(folder, "package.json"));
            const range = (group: string): AskedVersion | undefined => versionIn(jsonProperty(jsonProperty(manifest, group), "typescript"));
            asked = range("devDependencies") ?? range("dependencies");
            // This is what it works with, not what checks it: it counts when nothing else says it.
            peer ??= range("peerDependencies");
        }
        if (path.dirname(folder) === folder) {
            const wanted = asked ?? peer;
            return wanted && { ...wanted, libraries: undefined };
        }
    }
}

const isKnownTarget = (name: string): boolean => ts.convertCompilerOptionsFromJson({ target: name }, "").errors.length === 0;

/** The names of libraries, and whether TypeScript 5 has one for them. */
const knownLibraries = new Map<string, boolean>();
function isKnownLibrary(name: string): boolean {
    let known = knownLibraries.get(name);
    if (known === undefined) knownLibraries.set(name, known = ts.convertCompilerOptionsFromJson({ lib: [name] }, "").errors.length === 0);
    return known;
}

/**
 * TypeScript 5 drops a `target` or a `lib` that it does not know. The names travel in two options of text that change no
 * check, `charset` and `mapRoot`, because those follow `extends` as `target` and `lib` do. They are taken out after.
 */
function keepNames(text: string | undefined): string | undefined {
    if (text === undefined) return undefined;
    const file = ts.parseJsonText("tsconfig.json", text), options = jsonProperty(file.statements.at(0)?.expression, "compilerOptions");
    if (!options || !ts.isObjectLiteralExpression(options)) return text;
    let out = text;
    // From the last one to the first: the places of the ones before stay as they are.
    for (const item of [...options.properties].reverse()) {
        if (!ts.isPropertyAssignment(item) || !ts.isStringLiteral(item.name)) continue;
        const { name, initializer: value } = item;
        const replace = (node: ts.Node, by: string): void => { out = out.slice(0, node.getStart(file)) + by + out.slice(node.end); };
        if (name.text === "target") {
            const target = ts.isStringLiteral(value) ? value.text.toLowerCase() : null;
            replace(value, `${target === null || isKnownTarget(target) ? value.getText(file) : '"esnext"'}, "charset": ${JSON.stringify(target)}`);
        } else if (name.text === "lib") {
            const names = ts.isArrayLiteralExpression(value) ? value.elements.filter(ts.isStringLiteral).map(e => e.text.toLowerCase()).join() : null;
            replace(value, `null, "mapRoot": ${JSON.stringify(names)}`);
        } else if (name.text === "charset" || name.text === "mapRoot") {
            // What the project has there is for files that NREKI does not write.
            replace(name, '"sourceRoot"');
        }
    }
    return out;
}

/** The file of a library, by the name that a config or another library gives it. */
function libraryFile(folder: string, name: string): string | undefined {
    if (!/^[a-z][\w.]*$/.test(name)) return undefined;
    // Some names are not those of their files: es7 is es2016.
    const known = ts.convertCompilerOptionsFromJson({ lib: [name] }, "").options.lib?.at(0) ?? `lib.${name}.d.ts`;
    const at = (file: string): string => toPosix(path.join(folder, file));
    if (ts.sys.fileExists(at(known))) return at(known);
    // A part of esnext moves to the edition that adopts it, and TypeScript still takes its old name.
    const part = /^esnext(\..+)$/.exec(name)?.[1];
    const moved = part && fs.readdirSync(folder).filter(file => /^lib\.es\d{4}\./.test(file) && file.slice("lib.es2026".length) === `${part}.d.ts`).sort().at(-1);
    return moved ? at(moved) : undefined;
}

const expanded = new Map<string, string[]>();
/** The library files of projects of TypeScript 6 or 7, and the folders of the TypeScript that they have installed. */
const projectLibraries = new Set<string>();
const projectFolders = new Set<string>();

/** Some libraries and the ones they bring in, by path: TypeScript 5 does not find the new ones by their name. */
function withInnerLibraries(folder: string, version: Version, roots: readonly string[]): string[] {
    // With the time of the folder: an install can be still writing it.
    const id = [folder, ts.sys.getModifiedTime?.(folder)?.getTime(), version.text, ...roots].join("\0"), known = expanded.get(id);
    if (known) return known;
    const files = new Set<string>();
    const add = (file: string | undefined): void => {
        const text = file === undefined || files.has(file) ? undefined : ts.sys.readFile(file);
        if (file === undefined || text === undefined) return;
        files.add(file);
        projectLibraries.add(file);
        for (const inner of ts.preProcessFile(text, false).libReferenceDirectives) add(libraryFile(folder, inner.fileName.toLowerCase()));
    };
    roots.forEach(add);
    const list = [...files];
    expanded.set(id, list);
    return list;
}

/** The library that a target brings when there is no `lib`. */
function targetLibrary(folder: string, target: string): string | undefined {
    const name = target === "es3" || target === "es5" ? "lib.d.ts" : target === "es6" || target === "es2015" ? "lib.es6.d.ts" : `lib.${target}.full.d.ts`;
    const file = toPosix(path.join(folder, name));
    return /^\w+$/.test(target) && ts.sys.fileExists(file) ? file : undefined;
}

/** With `libReplacement`, a package of the project takes the place of a library: `@typescript/lib-dom` for lib.dom.d.ts. */
function replaceLibrary(file: string, base: string): string {
    const [, name, ...parts] = path.posix.basename(file, ".d.ts").split("."), at = path.join(base, "tsconfig.json");
    const packaged = `@typescript/lib-${name}${parts.length > 0 ? `/${parts.join("-")}` : ""}`;
    const found = ts.resolveModuleName(packaged, at, { moduleResolution: ts.ModuleResolutionKind.Node10 }, ts.sys).resolvedModule;
    if (!found) return file;
    projectLibraries.add(found.resolvedFileName);
    return found.resolvedFileName;
}

function projectLibraryFiles(version: ProjectTypeScript, target: string, names: string | undefined): string[] {
    const folder = version.libraries ?? path.dirname(ts.sys.getExecutingFilePath());
    if (version.libraries) projectFolders.add(toPosix(folder));
    if (names === undefined) {
        // With a target that it does not know, TypeScript goes on with its default one.
        const file = targetLibrary(folder, target) ?? targetLibrary(folder, defaultTarget(version)) ?? targetLibrary(folder, "esnext");
        return withInnerLibraries(folder, version, file ? [file] : []);
    }
    const roots = new Set<string>();
    for (const name of names.split(",")) {
        // The nearest that there is, when the project's TypeScript is not installed or is older than its config.
        const file = libraryFile(folder, name) ?? (/^es(?:next|20(?:2[5-9]|[3-9]\d))\b/.test(name) ? libraryFile(folder, "esnext") : undefined);
        if (file) roots.add(file);
        // From version 6 these two have their iterables inside.
        if (!version.libraries && (name === "dom" || name === "webworker")) {
            for (const inner of [libraryFile(folder, `${name}.iterable`), libraryFile(folder, `${name}.asynciterable`)]) if (inner) roots.add(inner);
        }
    }
    return withInnerLibraries(folder, version, [...roots]);
}

/** What `target` means when nobody writes it. */
const defaultTarget = (version: Version): string => version.major > 7 || (version.major === 7 && version.minor > 0) ? "es2026" : "es2025";

function defaultModule(target: ts.ScriptTarget): ts.ModuleKind {
    if (target === ts.ScriptTarget.ESNext) return ts.ModuleKind.ESNext;
    if (target >= ts.ScriptTarget.ES2022) return ts.ModuleKind.ES2022;
    if (target >= ts.ScriptTarget.ES2020) return ts.ModuleKind.ES2020;
    return target >= ts.ScriptTarget.ES2015 ? ts.ModuleKind.ES2015 : ts.ModuleKind.CommonJS;
}

/** The options as TypeScript 6 or 7 understands them, for TypeScript 5. */
function writeOutDefaults(options: ts.CompilerOptions, version: ProjectTypeScript, base: string, governs: boolean): void {
    const target = options.charset, names = options.mapRoot;
    delete options.charset;
    delete options.mapRoot;
    if (governs) {
        options.strict ??= true;
        options.alwaysStrict ??= true;
        options.noUncheckedSideEffectImports ??= true;
    }
    options.esModuleInterop ??= true;
    options.allowSyntheticDefaultImports ??= true;
    // For a target that TypeScript 5 does not know, `esnext` takes its place and this one keeps what it means for `module`.
    options.module ??= options.target !== undefined && target && isKnownTarget(target) ? defaultModule(options.target) : ts.ModuleKind.ES2022;
    options.target ??= ts.ScriptTarget.ESNext;
    const { module } = options, isNode = module >= ts.ModuleKind.Node16 && module <= ts.ModuleKind.NodeNext;
    const isOld = module === ts.ModuleKind.None || module === ts.ModuleKind.AMD || module === ts.ModuleKind.UMD || module === ts.ModuleKind.System;
    if (!isNode && !isOld) options.moduleResolution ??= ts.ModuleResolutionKind.Bundler;

    // `"*"` asks for what every absent `types` used to bring in.
    if (options.types?.includes("*")) {
        const all = ts.getAutomaticTypeDirectiveNames({ ...options, types: undefined }, ts.sys);
        options.types = [...new Set([...all, ...options.types.filter(name => name !== "*")])];
    }
    if (governs) options.types ??= [];

    // Its libraries name others that TypeScript 5 does not know, which it would report in them.
    options.skipDefaultLibCheck ??= true;
    if (!options.noLib) {
        const files = projectLibraryFiles(version, target || defaultTarget(version), names);
        options.lib = options.libReplacement ? files.map(file => replaceLibrary(file, base)) : files;
    }
    options.libReplacement = false; // done here: TypeScript 5 does not find them by a path
}

/**
 * What a config says of its own files does not bind the others: where they are, that they are all listed, the types that
 * they ask for. And what TypeScript 5 takes when nobody writes it is a language without `Promise`.
 */
function leaveOutItsFiles(options: ts.CompilerOptions): void {
    delete options.types;
    delete options.rootDir;
    delete options.composite;
    options.target ??= ts.ScriptTarget.ESNext;
    if (options.module === undefined) options.moduleResolution ??= ts.ModuleResolutionKind.Bundler;
    options.module ??= ts.ModuleKind.ESNext;
}

const parseConfig = (file: string, text: string | undefined, base: string, host: ts.ParseConfigHost): ts.ParsedCommandLine =>
    ts.parseJsonSourceFileConfigFileContent(ts.parseJsonText(toPosix(file), text ?? "{}"), host, base, undefined, file);

/** "Unknown compiler option", with a similar name and without one. */
const UNKNOWN_OPTION = new Set([5023, 5025]);

/**
 * The options and the files of a tsconfig, with what its project's TypeScript understands. `governs`: whether it is the
 * one of the files that are checked with it. When it is of others, what it leaves out forbids them nothing, nor does what
 * it says of its own files.
 */
export function readProjectConfig(file: string, base: string, host: ts.ParseConfigHost = ts.sys, governs = true): ProjectConfig {
    const folder = path.dirname(file), version = projectTypeScript(folder), isNew = version !== undefined && version.major >= 6;
    const texts = new Map<string, string | undefined>();
    const read = (name: string): string | undefined => {
        const text = host.readFile(name);
        texts.set(name, text);
        return isNew ? keepNames(text) : text;
    };
    const text = read(file), { options, fileNames, projectReferences, errors } = parseConfig(file, text, base, { ...host, readFile: read });
    const config: ProjectConfig = {
        // A copy: TypeScript hides the text of the file in the options, and with it reports their errors in another way.
        options: { ...options }, fileNames, projectReferences, errors, error: jsonMistake(file, () => text),
        assumesNew: isNew && governs, leavesTypes: options.types === undefined,
        isOld: () => [...texts].some(([name, was]) => host.readFile(name) !== was)
            || JSON.stringify(projectTypeScript(folder)) !== JSON.stringify(version),
    };
    if (isNew) {
        writeOutDefaults(config.options, version, base, governs);
        config.errors = errors.filter(e => !UNKNOWN_OPTION.has(e.code)); // it can be an option that came after TypeScript 5
    }
    if (!governs) leaveOutItsFiles(config.options);
    return config;
}

/** Not a folder of packages, that a wildcard does not enter: only a path that names it does. */
const NO_PACKAGES = "(?!(?:node_modules|bower_components|jspm_packages)(?:/|$))";
/** What `*` takes of a name in `include`: not the end of `a.min.js`. */
const OF_A_NAME = "(?:[^./]|(?:\\.(?!min\\.js$))?)*";

/** A path of `include` or `exclude` as TypeScript reads it. What is excluded takes with it all that is below. */
function patternOf(spec: string, folder: string, isExcluded: boolean): string {
    const parts = toPosix(path.resolve(folder, toPosix(spec))).split("/");
    if (!/[.*?]/.test(parts.at(-1) ?? "")) parts.push("**", "*");
    const star = isExcluded ? "[^/]*" : OF_A_NAME;
    const textOf = (part: string): string => part.replace(/[^\w\s]/g, char => char === "*" ? star : char === "?" ? "[^/]" : `\\${char}`);
    return parts.map((part, i) => {
        if (part === "**") return isExcluded ? "(?:/.+?)?" : `(?:/${NO_PACKAGES}[^/.][^/]*)*?`;
        // At the start of a name, a wildcard does not take a dot.
        const start = isExcluded ? "" : part.startsWith("*") ? `(?:[^./]${OF_A_NAME})?` : part.startsWith("?") ? "[^./]" : "";
        const text = start + textOf(start ? part.slice(1) : part);
        return `${i === 0 ? "" : "/"}${isExcluded || text === part ? "" : NO_PACKAGES}${text}`;
    }).join("");
}

/** Whether `include` and `exclude` take a file. TypeScript looks for the files on the disk, and here it can be not there yet. */
function takerOf(folder: string, extensions: readonly string[], excludes: readonly string[], includes: readonly string[]): (file: string) => boolean {
    const anyOf = (specs: readonly string[], isExcluded: boolean): RegExp | undefined => specs.length === 0 ? undefined
        : new RegExp(`^(?:${specs.map(spec => patternOf(spec, folder, isExcluded)).join("|")})(?:$${isExcluded ? "|/" : ""})`, ts.sys.useCaseSensitiveFileNames ? "" : "i");
    const included = anyOf(includes, false), excluded = anyOf(excludes, true);
    return file => extensions.some(one => file.toLowerCase().endsWith(one)) && included?.test(file) === true && !excluded?.test(file);
}

/** The same for all the ways in which a file can be named. */
export const keyOf = (name: string): string => {
    const posix = toPosix(path.resolve(name));
    return ts.sys.useCaseSensitiveFileNames ? posix : posix.toLowerCase();
};

/** A config that is asked about a file. `governs`: whether it has the file. When it has not, only what it writes counts. */
export interface Judge {
    file: string;
    governs: boolean;
}

/** What a config says of which files are its own. */
interface Selection {
    /** It and those that it extends, as they were read, and in which edit. */
    texts: ReadonlyMap<string, string | undefined>;
    edit: number;
    /** Whether it says itself which files are its own. When it does not, they are all the ones below it. */
    namesFiles: boolean;
    /** Whether it can have any. The ones that only send to others have none. */
    hasFiles: boolean;
    /** Those that it names one by one. */
    files: ReadonlySet<string>;
    /** Whether `include` and `exclude` take a file. */
    takes: (file: string) => boolean;
    /** The configs that it sends to. */
    references: readonly string[];
}

/** The config of a folder. */
const MAIN_CONFIGS = ["tsconfig.json", "jsconfig.json"];

/** The ends that a file of code can have. */
const ENDS = [".ts", ".tsx", ".d.ts", ".mts", ".d.mts", ".cts", ".d.cts", ".js", ".jsx", ".mjs", ".cjs"];

/** Which files the configs of a project have, without listing any folder. An edit asks it of many files, and of the same configs. */
export class ProjectConfigs {
    private readonly known = new Map<string, Selection>();
    private readonly folders = new Map<string, readonly string[]>();
    private readonly projects = new Map<string, ProjectConfig>();
    private edit = 0;
    /** Whether a file is there with the edit, of those that this one has. */
    private there: ReadonlyMap<string, boolean> = new Map();

    /** For another edit, or another look at the same one: they can have changed. `texts`: what it has of each file, `null` for one that it deletes. */
    public readAgain(texts: ReadonlyMap<string, string | null> = new Map()): void {
        this.there = new Map([...texts].map(([file, text]) => [keyOf(file), text !== null]));
        this.edit++;
        this.folders.clear();
        this.projects.clear();
    }

    /** A config with the list of its files, that it looks for in its folders once per edit. */
    public project(config: string): ProjectConfig {
        const found = this.projects.get(config) ?? readProjectConfig(config, path.dirname(config));
        this.projects.set(config, found);
        return found;
    }

    private read(config: string): Selection {
        const known = this.known.get(config);
        if (known && (known.edit === this.edit || [...known.texts].every(([name, text]) => ts.sys.readFile(name) === text))) {
            known.edit = this.edit;
            return known;
        }
        const texts = new Map<string, string | undefined>();
        const readFile = (name: string): string | undefined => {
            const text = ts.sys.readFile(name);
            texts.set(name, text);
            return text;
        };
        const text = readFile(config), written = text === undefined ? undefined : ts.parseJsonText(toPosix(config), text).statements.at(0)?.expression;
        let takes: ((file: string) => boolean) | undefined;
        const { fileNames, projectReferences = [] } = parseConfig(config, text, path.dirname(config), {
            useCaseSensitiveFileNames: ts.sys.useCaseSensitiveFileNames, readFile, fileExists: name => ts.sys.fileExists(name),
            readDirectory: (folder, extensions, excludes, includes) => {
                takes = takerOf(folder, extensions, excludes ?? [], includes);
                return [];
            },
        });
        const isRead = jsonMistake(config, () => text) === undefined;
        const found: Selection = {
            texts, edit: this.edit, namesFiles: (jsonProperty(written, "include") ?? jsonProperty(written, "files")) !== undefined,
            hasFiles: isRead && (takes !== undefined || fileNames.length > 0),
            files: new Set(isRead ? fileNames.map(keyOf) : []), takes: isRead && takes || (() => false),
            references: isRead ? projectReferences.map(one => path.resolve(ts.resolveProjectReferencePath(one))) : [],
        };
        this.known.set(config, found);
        return found;
    }

    /** Whether a config selects a file, that does not need to be there yet. */
    public selects(config: string, file: string): boolean {
        const { files, takes } = this.read(config), wanted = toPosix(path.resolve(file)), key = keyOf(file);
        if (files.has(key)) return true;
        if (!takes(wanted)) return false;
        // Of `a.ts`, `a.d.ts` and `a.js` TypeScript takes one, and a `.json` only when `include` asks for it.
        const name = wanted.replace(/(?:\.d)?\.[^./]+$/i, "");
        const isThere = (one: string): boolean => this.there.get(keyOf(one)) ?? ts.sys.fileExists(one);
        const others = ENDS.map(end => name + end).filter(one => keyOf(one) !== key && isThere(one) && takes(one));
        if (others.length === 0 && !/\.json$/i.test(wanted)) return true;
        const { fileNames } = parseConfig(config, ts.sys.readFile(config), path.dirname(config), {
            useCaseSensitiveFileNames: ts.sys.useCaseSensitiveFileNames, readFile: one => ts.sys.readFile(one), fileExists: one => ts.sys.fileExists(one),
            readDirectory: () => [wanted, ...others].sort(), // which one it takes depends on the order
        });
        return fileNames.some(one => keyOf(one) === key);
    }

    /** Whether a config says itself that a file is its own. */
    public isNamedBy(config: string, file: string): boolean {
        return this.read(config).namesFiles && this.selects(config, file);
    }

    /** The configs that one sends to with `references`, and those that they send to. */
    public referencesOf(config: string, found = new Set<string>()): ReadonlySet<string> {
        for (const one of this.read(config).references) if (!found.has(one)) this.referencesOf(one, found.add(one));
        return found;
    }

    /**
     * The configs of a folder in the order that an editor asks them, with those that they send to. Besides `tsconfig.json`
     * the others (`tsconfig.spec.json`) count when they name their files, which the base of others does not. The one of
     * ESLint is not to check types with. A `tsconfig.json` can send to others, in any folder.
     */
    private configsIn(folder: string): readonly string[] {
        const known = this.folders.get(folder);
        if (known) return known;
        const others = ts.sys.readDirectory(folder, [".json"], undefined, ["tsconfig.*.json", "jsconfig.*.json"], 1).map(name => path.join(folder, path.basename(name)))
            .filter(config => !/\beslint\b/i.test(path.basename(config)) && this.read(config).namesFiles).sort();
        const main = MAIN_CONFIGS.map(name => path.join(folder, name)).filter(config => ts.sys.fileExists(config));
        const found = [...new Set([...main, ...others, ...main.flatMap(config => [...this.referencesOf(config)])])];
        this.folders.set(folder, found);
        return found;
    }

    /** Whether a file is of a project that a config sends to. Of that one, TypeScript reads what it emits. */
    public isOfReference(config: string, file: string): boolean {
        return [...this.referencesOf(config)].some(one => this.selects(one, file));
    }

    /**
     * The config that answers for a file, up to the root of the project: of the nearest folder where one has it. A config has
     * the files that it selects, and those that they import: the one of an Angular application only names `src/main.ts`.
     * `brings` says whether one has the file so. When none has it, the nearest `tsconfig.json`, that does not govern it.
     */
    public configOf(file: string, root: string, brings: (config: string) => boolean): Judge | undefined {
        const top = path.resolve(root), asked = new Set<string>();
        let nearest: string | undefined;
        for (let folder = path.dirname(path.resolve(file)); ; folder = path.dirname(folder)) {
            const configs = this.configsIn(folder), own = configs.find(config => this.selects(config, file));
            // Of a file that it sends to another one, TypeScript reads there what that one emits.
            if (own !== undefined) return { file: [...this.referencesOf(own)].find(config => this.selects(config, file)) ?? own, governs: true };
            for (const config of configs) {
                if (asked.has(config) || !this.read(config).hasFiles || !isInsidePath(path.dirname(config), file)) continue;
                asked.add(config);
                if (brings(config)) return { file: config, governs: true };
            }
            nearest ??= configs.find(config => MAIN_CONFIGS.some(name => config === path.join(folder, name)));
            if (path.relative(top, folder) === "" || path.dirname(folder) === folder) return nearest === undefined ? undefined : { file: nearest, governs: false };
        }
    }
}

const hasConfig = (folder: string): boolean => MAIN_CONFIGS.some(name => ts.sys.fileExists(path.posix.join(folder, name)));

/** Whether some files are below a config of their own, as the packages of a monorepo. The config of a project that has no files points to others. */
export function haveOwnConfig(files: readonly string[], base: string): boolean {
    const seen = new Set([toPosix(path.resolve(base))]);
    return files.length === 0 || files.some(file => {
        for (let folder = path.posix.dirname(file); !seen.has(folder); folder = path.posix.dirname(folder)) {
            if (hasConfig(folder)) return true;
            seen.add(folder);
        }
        return false;
    });
}

/** Those of some files that are of a package with a config of its own and TypeScript 6 or 7, whatever the root of the project has. */
export function inNewPackages(files: ReadonlySet<string>, root: string): string[] {
    const known = new Map<string, boolean>();
    const isNew = (folder: string): boolean => {
        const said = known.get(folder), above = path.posix.dirname(folder);
        if (said !== undefined) return said;
        const found = path.relative(root, folder) !== "" && above !== folder
            && (hasConfig(folder) ? (projectTypeScript(folder)?.major ?? 0) >= 6 : isNew(above));
        known.set(folder, found);
        return found;
    };
    return [...files].filter(file => isNew(path.posix.dirname(file)));
}

/** The library file that goes with some options. The others are looked for in its folder, which can be the project's. */
export function defaultLibrary(options: ts.CompilerOptions): string {
    const own = options.lib?.find(file => path.isAbsolute(file) && /^lib\..+\.d\.ts$/.test(path.posix.basename(file)));
    return own === undefined ? ts.getDefaultLibFilePath(options) : path.posix.join(path.posix.dirname(own), "lib.d.ts");
}

/**
 * As TypeScript's own host, with the libraries that go with the options of each program. A file can ask for one too: the
 * types of Node do, for `esnext.float16`. TypeScript 5 does not know the names that versions 6 and 7 brought, nor that
 * some of its own are in another file there. Without the file, the types that use it are `any` and let any mistake in.
 */
export function createProjectHost(options: ts.CompilerOptions, system: ts.System): ts.CompilerHost {
    const host = ts.createIncrementalCompilerHost(options, system), parse = host.getSourceFile.bind(host);
    // Those of the program that is being made: this host stays when the config changes.
    let folder = "", listed: ReadonlySet<string> = new Set();
    host.getDefaultLibFileName = now => {
        const file = defaultLibrary(now);
        folder = path.posix.dirname(file);
        listed = new Set(now.lib);
        return file;
    };
    // Without it TypeScript asks for the file above each time.
    host.getDefaultLibLocation = undefined;

    const pointers = new Map<string, ts.SourceFile>();
    /** In the place where TypeScript 5 has a library, a file that sends to where it is. */
    const pointTo = (name: string, how: ts.ScriptTarget | ts.CreateSourceFileOptions): ts.SourceFile | undefined => {
        const at = libraryFile(folder, path.posix.basename(name).slice("lib.".length, -".d.ts".length));
        if (at === undefined) return undefined;
        const text = listed.has(at) ? "" : `/// <reference path=${JSON.stringify(at)} />`, known = pointers.get(name);
        if (known?.text === text) return known;
        const file = Object.assign(ts.createSourceFile(name, text, how), { version: text }); // TypeScript asks for one
        pointers.set(name, file);
        return file;
    };
    /** The names that TypeScript 5 does not have, by the path of their file. */
    const nameByPath = (file: ts.SourceFile): void => {
        const found = new Map<ts.FileReference, string>();
        for (const asked of file.libReferenceDirectives) {
            const name = asked.fileName.toLowerCase(), at = isKnownLibrary(name) ? undefined : libraryFile(folder, name);
            if (at !== undefined) found.set(asked, at);
        }
        if (found.size === 0) return;
        file.libReferenceDirectives = file.libReferenceDirectives.filter(asked => !found.has(asked));
        file.referencedFiles = [...file.referencedFiles, ...[...found].filter(([, at]) => !listed.has(at)).map(([asked, at]) => ({ ...asked, fileName: at }))];
    };
    host.getSourceFile = (name, how, ...rest) => {
        const isOfProject = projectFolders.has(folder), isListed = listed.has(name);
        if (isOfProject && !isListed && path.posix.dirname(name) === folder && !ts.sys.fileExists(name)) return pointTo(name, how);
        const file = parse(name, how, ...rest);
        // Versions 6 and 7 no longer mark their libraries, and TypeScript 5 would check them like files of the project.
        // Not one that a file asks for by its path: with the mark, TypeScript would leave out the ones of the options.
        if (file && isListed && projectLibraries.has(name)) file.hasNoDefaultLib = true;
        else if (file && isOfProject) nameByPath(file);
        return file;
    };
    return host;
}
