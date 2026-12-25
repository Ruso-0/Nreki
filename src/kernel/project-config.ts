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

/** What NREKI uses of a tsconfig. */
export interface ProjectConfig {
    options: ts.CompilerOptions;
    fileNames: string[];
    projectReferences: readonly ts.ProjectReference[] | undefined;
    /** What is wrong with its settings. */
    errors: ts.Diagnostic[];
    /** The file cannot be read, or there is a mistake in its JSON. */
    error: ts.Diagnostic | undefined;
}

interface Version {
    /** As it is written. */
    text: string;
    major: number;
    minor: number;
}

/** The version that a package.json asks for. */
interface AskedVersion extends Version {
    /** Or a later one: `>=6`, `^6 || ^7`. */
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
    return found ? { text: node.text, major: Number(found[1]), minor: Number(found[2] ?? 0), orLater: /^\s*>|\|\|/.test(range) } : undefined;
}

/** TypeScript 7 keeps its libraries in the package of the platform, beside its own. */
function libraryFolder(installed: string): string | undefined {
    let real = installed;
    try { real = fs.realpathSync(installed); } catch { /* the path as it is */ }
    const folders = [path.join(real, "lib")];
    for (const scope of [path.join(real, "node_modules", "@typescript"), path.join(path.dirname(real), "@typescript")]) {
        if (!ts.sys.directoryExists(scope)) continue;
        for (const name of ts.sys.getDirectories(scope)) {
            if (name.startsWith("typescript-")) folders.push(path.join(scope, name, "lib"));
        }
    }
    return folders.find(folder => ts.sys.fileExists(path.join(folder, "lib.es5.d.ts")));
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
/** The library files of projects of TypeScript 6 or 7. */
const projectLibraries = new Set<string>();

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

function projectLibraryFiles(version: ProjectTypeScript, target: string, names: string | undefined): string[] {
    const folder = version.libraries ?? path.dirname(ts.sys.getExecutingFilePath());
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
function writeOutDefaults(options: ts.CompilerOptions, version: ProjectTypeScript): void {
    const target = options.charset, names = options.mapRoot;
    delete options.charset;
    delete options.mapRoot;
    options.strict ??= true;
    options.alwaysStrict ??= true;
    options.esModuleInterop ??= true;
    options.allowSyntheticDefaultImports ??= true;
    options.noUncheckedSideEffectImports ??= true;
    options.libReplacement ??= false;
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
    options.types ??= [];

    // Its libraries name others that TypeScript 5 does not know, which it would report in them.
    options.skipDefaultLibCheck ??= true;
    if (!options.noLib) options.lib = projectLibraryFiles(version, target || defaultTarget(version), names);
}

/** "Unknown compiler option", with a similar name and without one. */
const UNKNOWN_OPTION = new Set([5023, 5025]);

/** The options and the files of a tsconfig, with what its project's TypeScript understands. */
export function readProjectConfig(file: string, base: string, host: ts.ParseConfigHost = ts.sys): ProjectConfig {
    const version = projectTypeScript(path.dirname(file)), isNew = version !== undefined && version.major >= 6;
    const read = (name: string): string | undefined => isNew ? keepNames(ts.sys.readFile(name)) : ts.sys.readFile(name), text = read(file);
    const { options, fileNames, projectReferences, errors } = ts.parseJsonSourceFileConfigFileContent(
        ts.parseJsonText(toPosix(file), text ?? "{}"), { ...host, readFile: isNew ? read : host.readFile }, base, undefined, file,
    );
    // A copy: TypeScript hides the text of the file in the options, and with it reports their errors in another way.
    const config: ProjectConfig = { options: { ...options }, fileNames, projectReferences, errors, error: jsonMistake(file, () => text) };
    if (isNew) {
        writeOutDefaults(config.options, version);
        config.errors = errors.filter(e => !UNKNOWN_OPTION.has(e.code)); // it can be an option that came after TypeScript 5
    }
    return config;
}

/** The library file that goes with some options. The others are looked for in its folder, which can be the project's. */
export function defaultLibrary(options: ts.CompilerOptions): string {
    const first = options.lib?.at(0);
    return first !== undefined && path.isAbsolute(first) ? path.posix.join(path.posix.dirname(first), "lib.d.ts") : ts.getDefaultLibFilePath(options);
}

/** As TypeScript's own host, with the libraries that go with the options of each program. */
export function createProjectHost(options: ts.CompilerOptions, system: ts.System): ts.CompilerHost {
    const host = ts.createIncrementalCompilerHost(options, system), parse = host.getSourceFile.bind(host);
    host.getDefaultLibFileName = defaultLibrary;
    // Without it TypeScript asks for the file above each time. This one stays as it was when the config changes.
    host.getDefaultLibLocation = undefined;
    host.getSourceFile = (name, ...how) => {
        const file = parse(name, ...how);
        // Versions 6 and 7 no longer mark their libraries, and TypeScript 5 would check them like files of the project.
        if (file && projectLibraries.has(name)) file.hasNoDefaultLib = true;
        return file;
    };
    return host;
}
