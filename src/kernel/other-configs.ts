/**
 * other-configs.ts — The project's other tsconfigs, for an honest [Validated] footer.
 *
 * The kernel type-checks one program: tsconfig.json, or the app config a
 * solution-style root points to. A test or tool config can hold consumers that
 * import the edited file through an alias only that config defines, or compile
 * the same source under stricter options. The dependency graph never sees
 * those consumers, so the footer said "Re-running tsc is redundant" while
 * `tsc -p tsconfig.test.json` broke (audit 2026-12-03 F6).
 *
 * Each other config is parsed by TypeScript itself, and the imports of its
 * files outside the main program are resolved with ITS options (paths,
 * baseUrl, moduleResolution), so an alias import counts like a relative one.
 * A file is affected when it imports an edited one, directly or through others:
 * tests/api.test.ts imports src/index.ts, which does `export * from
 * "./internal.js"`. One of the main program is too, and a config of its own can
 * forbid what the main one lets through.
 * What cannot be searched within the limits is reported, never assumed fine:
 * a config by name, a part of the project the search for configs did not
 * reach by a note (an entry that is not a .json path).
 */
import * as fs from "fs";
import * as path from "path";
import * as ts from "typescript";
import { ProjectConfigs, readProjectConfig } from "./project-config.js";

export interface OtherConfigImpact {
    /** Project-relative POSIX paths of configs to compile too: importers outside the main program, or the edited files under stricter options. */
    configs: string[];
    /** Project-relative POSIX paths of files outside the main program that import an edited file, directly or through others. */
    importers: string[];
    /** Those of the main program that do. Only looked for when another config has files outside it, or stricter options. */
    users: string[];
    /** The other configs with stricter options for some of those `users`, that matter when what the edited files export changes. */
    ofUsers: string[];
    /**
     * Configs that could not be searched in full (unreadable, too many files, time limit): their importers are unknown.
     * An entry that is not a .json path names a part of the project the search for configs did not reach.
     */
    unsearched: string[];
}

/** How far one search goes; the defaults suit an edit's response time. */
export interface OtherConfigLimits {
    /** Folder levels below the project root searched for configs. */
    maxDepth: number;
    /** Folders read while searching for configs. */
    maxDirs: number;
    /** Configs searched; the rest are reported unsearched. */
    maxConfigs: number;
    /** Files outside the main program searched per call, over all configs. */
    maxFiles: number;
    /** Files of the main program whose imports are followed to find the edited files' importers. */
    maxProgramFiles: number;
    /** Time for one call. */
    timeBudgetMs: number;
}

const DEFAULT_LIMITS: OtherConfigLimits = {
    maxDepth: 10,
    maxDirs: 4000,
    maxConfigs: 40,
    maxFiles: 8000,
    maxProgramFiles: 20_000,
    timeBudgetMs: 1500,
};

const CONFIG_NAME = /^(?:tsconfig|jsconfig)(?:\.[\w.-]+)?\.json$/i;
const SKIP_DIRS = new Set(["node_modules", "dist", "build", "out", "coverage", "vendor", "bower_components", "target"]);
const DISCOVERY_TTL_MS = 30_000;
/** Cached import lists past this many are dropped (they are rebuilt on demand). */
const MAX_IMPORT_ENTRIES = 100_000;
/** A file's resolved imports are reused while it is unchanged, for at most this long (new files can change resolution). */
const ENTRY_MAX_AGE_MS = 5 * 60_000;

/** Checks that only add errors when on: a config with one on where the main one has it off is stricter. */
const STRICT_FAMILY: readonly string[] = [
    "noImplicitAny", "noImplicitThis", "strictNullChecks", "strictFunctionTypes", "strictBindCallApply",
    "strictPropertyInitialization", "strictBuiltinIteratorReturn", "alwaysStrict", "useUnknownInCatchVariables",
];
const EXTRA_CHECKS = [
    "exactOptionalPropertyTypes", "noUncheckedIndexedAccess", "noImplicitReturns", "noImplicitOverride",
    "noPropertyAccessFromIndexSignature", "noFallthroughCasesInSwitch", "noUnusedLocals", "noUnusedParameters",
    "isolatedModules", "verbatimModuleSyntax", "erasableSyntaxOnly", "isolatedDeclarations", "checkJs",
    "noUncheckedSideEffectImports", "rewriteRelativeImportExtensions",
] as const;
/** Options under which the same file resolves or type-checks differently whichever way they change. */
const SAME_VALUE_OPTIONS = [
    "target", "module", "moduleResolution", "moduleDetection", "jsx", "jsxImportSource", "paths", "baseUrl", "rootDirs",
    "customConditions", "resolvePackageJsonExports", "resolvePackageJsonImports", "allowImportingTsExtensions",
    "allowArbitraryExtensions", "resolveJsonModule", "esModuleInterop", "allowSyntheticDefaultImports",
    "experimentalDecorators", "emitDecoratorMetadata", "useDefineForClassFields", "noLib",
    "pathsBasePath", "moduleSuffixes", "typeRoots",
] as const;
/** What lets code through that is an error without it. */
const PERMISSIONS = ["allowJs", "allowUmdGlobalAccess"] as const;

const typesOf = new WeakMap<ts.CompilerOptions, readonly string[]>();
/** The packages of types that a config brings in by itself: those that it names, or else all the installed. */
function automaticTypes(options: ts.CompilerOptions): readonly string[] {
    const found = options.types ?? typesOf.get(options) ?? ts.getAutomaticTypeDirectiveNames(options, ts.sys);
    typesOf.set(options, found);
    return found;
}

/** True when `other` can report an error `main` does not for the same file. */
export function checksDifferently(main: ts.CompilerOptions, other: ts.CompilerOptions): boolean {
    const on = (o: ts.CompilerOptions, k: string): boolean => (o[k] ?? (STRICT_FAMILY.includes(k) ? o.strict : undefined)) === true;
    for (const k of [...STRICT_FAMILY, ...EXTRA_CHECKS]) if (on(other, k) && !on(main, k)) return true;
    // Unreachable code / unused labels are errors only when explicitly false.
    for (const k of ["allowUnreachableCode", "allowUnusedLabels"]) if (other[k] === false && main[k] !== false) return true;
    for (const k of SAME_VALUE_OPTIONS) if (JSON.stringify(other[k] ?? null) !== JSON.stringify(main[k] ?? null)) return true;
    for (const k of PERMISSIONS) if (main[k] === true && other[k] !== true) return true;
    // Fewer types can remove a name that the file uses.
    const { types } = other;
    if (types && automaticTypes(main).some(name => !types.includes(name))) return true;
    // More libraries add declarations; fewer can remove one the file uses.
    if (JSON.stringify(other.lib ?? null) !== JSON.stringify(main.lib ?? null)) {
        const mainLibs = new Set((main.lib ?? []).map(l => l.toLowerCase()));
        const otherLibs = new Set((other.lib ?? []).map(l => l.toLowerCase()));
        if (main.lib === undefined || other.lib === undefined || [...mainLibs].some(l => !otherLibs.has(l))) return true;
    }
    return false;
}

/** The config is read again after each native edit, and says the same nearly always. */
const sameOptions = (one: ts.CompilerOptions, other: ts.CompilerOptions): boolean => one === other || textOf(one) === textOf(other);
const textOf = (options: ts.CompilerOptions): string => JSON.stringify({ ...options, configFile: undefined });

interface ParsedConfig {
    mtimeMs: number;
    options: ts.CompilerOptions;
    /** Root files, as keys. */
    fileKeys: Map<string, string>;
    cache: ts.ModuleResolutionCache;
    error: boolean;
}

interface ResolvedImport {
    key: string;
    file: string;
}

interface FileImports {
    mtimeMs: number;
    size: number;
    at: number;
    /** Files its imports and re-exports resolve to. */
    resolved: ResolvedImport[];
}

interface Discovery {
    at: number;
    configs: string[];
    /** Configs past maxConfigs. */
    overflow: string[];
    /** Notes on the parts of the project the search did not reach. */
    partial: string[];
}

export class OtherConfigScanner {
    private discovered: Discovery | null = null;
    private parsed = new Map<string, ParsedConfig>();
    private imports = new Map<string, FileImports>();
    /** The main config's options as a ParsedConfig, rebuilt when they change. */
    private mainResolution: { file: string; options: ts.CompilerOptions; entry: ParsedConfig } | null = null;
    private mainGeneration = 0;
    private readonly limits: OtherConfigLimits;

    constructor(private readonly projectRoot: string, limits: Partial<OtherConfigLimits> = {}) {
        this.limits = { ...DEFAULT_LIMITS, ...limits };
    }

    /** Whether some other config selects a file, by what was read of them. */
    selects(file: string): boolean {
        const key = this.key(file);
        return [...this.parsed.values()].some(config => config.fileKeys.has(key));
    }

    /** Selection by the configs on disk, including the main one. Share the parsed patterns across a batch. */
    projectSelection(): (file: string) => boolean {
        const selection = new ProjectConfigs();
        return file => {
            if (selection.configOf(file, this.projectRoot, () => false)?.governs) return true;
            // A sibling folder can select this file too, for example checks/tsconfig.tools.json.
            const { configs, overflow } = this.discover(Date.now());
            const includes = (config: string) => selection.selects(config, file);
            return configs.some(includes) || overflow.some(includes);
        };
    }

    /** A file came or went: the files that each config selects, and where the imports led, are looked for again. */
    forgetFiles(): void {
        this.parsed.clear();
        this.imports.clear();
        this.mainResolution = null;
    }

    private key(p: string): string {
        const posix = path.resolve(p).replace(/\\/g, "/");
        return ts.sys.useCaseSensitiveFileNames ? posix : posix.toLowerCase();
    }

    private rel(p: string): string {
        return path.relative(this.projectRoot, p).replace(/\\/g, "/");
    }

    /**
     * tsconfig*.json / jsconfig*.json under the project (dependency, output and
     * hidden folders skipped). A folder the limits kept it from reading is
     * reported in `partial`: a config there would go unseen.
     */
    private discover(now: number): Discovery {
        if (this.discovered && now - this.discovered.at < DISCOVERY_TTL_MS) return this.discovered;
        const { maxDepth, maxDirs, maxConfigs } = this.limits;
        const configs: string[] = [];
        const overflow: string[] = [];
        const partial: string[] = [];
        const queue: Array<{ dir: string; depth: number }> = [{ dir: this.projectRoot, depth: 0 }];
        let tooDeep: string | null = null;
        let visited = 0;
        while (visited < maxDirs) {
            const next = queue.shift();
            if (!next) break;
            const { dir, depth } = next;
            visited++;
            let entries: fs.Dirent[];
            try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
            for (const e of entries) {
                if (e.isDirectory()) {
                    if (e.name.startsWith(".") || SKIP_DIRS.has(e.name)) continue;
                    if (depth < maxDepth) queue.push({ dir: path.join(dir, e.name), depth: depth + 1 });
                    else tooDeep ??= path.join(dir, e.name);
                } else if (e.isFile() && CONFIG_NAME.test(e.name)) {
                    (configs.length < maxConfigs ? configs : overflow).push(path.join(dir, e.name));
                }
            }
        }
        if (queue.length > 0) {
            partial.push(`folders past the first ${maxDirs} searched (such as ${this.rel(queue[0].dir)}/)`);
        }
        if (tooDeep) partial.push(`folders below depth ${maxDepth} (such as ${this.rel(tooDeep)}/)`);
        this.discovered = { at: now, configs, overflow, partial };
        return this.discovered;
    }

    private parse(file: string): ParsedConfig | null {
        let mtimeMs: number;
        try { mtimeMs = fs.statSync(file).mtimeMs; } catch { return null; }
        const known = this.parsed.get(file);
        if (known && known.mtimeMs === mtimeMs) return known;
        const parsed = readProjectConfig(file, path.dirname(file));
        let entry: ParsedConfig;
        if (parsed.error) {
            entry = { mtimeMs, options: {}, fileKeys: new Map(), cache: ts.createModuleResolutionCache(this.projectRoot, f => f), error: true };
        } else {
            const fileKeys = new Map<string, string>();
            for (const f of parsed.fileNames) fileKeys.set(this.key(f), path.resolve(f));
            entry = {
                mtimeMs,
                options: parsed.options,
                fileKeys,
                cache: ts.createModuleResolutionCache(path.dirname(file), f => (ts.sys.useCaseSensitiveFileNames ? f : f.toLowerCase()), parsed.options),
                // A config whose own settings fail to parse is not something to vouch for.
                error: parsed.errors.some(d => d.category === ts.DiagnosticCategory.Error && d.code !== 18003),
            };
        }
        this.parsed.set(file, entry);
        return entry;
    }

    /** Files `file`'s imports/re-exports resolve to under `config`; `cacheId` names the config and its version. */
    private resolvedImports(cacheId: string, config: ParsedConfig, file: string, now: number): ResolvedImport[] | null {
        let stat: fs.Stats;
        try { stat = fs.statSync(file); } catch { return []; }
        const id = `${cacheId}\0${file}`;
        const known = this.imports.get(id);
        if (known && known.mtimeMs === stat.mtimeMs && known.size === stat.size && now - known.at < ENTRY_MAX_AGE_MS) {
            return known.resolved;
        }
        let text: string;
        try { text = fs.readFileSync(file, "utf-8"); } catch { return null; }
        const info = ts.preProcessFile(text, true, true);
        const specifiers = new Set<string>(info.importedFiles.map(s => s.fileName));
        // ts.preProcessFile misses `export * as ns from "…"` and `import defer * as ns from "…"`.
        if (/(?:export\s+(?:type\s+)?\*\s+as|import\s+defer)\b/.test(text)) {
            // Script kind from the extension, as tsc does: parsed as TSX, `<T>x` in a .ts file opens JSX that hides what follows.
            const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, false);
            for (const st of sf.statements) {
                if ((ts.isImportDeclaration(st) || ts.isExportDeclaration(st)) && st.moduleSpecifier && ts.isStringLiteralLike(st.moduleSpecifier)) {
                    specifiers.add(st.moduleSpecifier.text);
                }
            }
        }
        const resolved: ResolvedImport[] = [];
        for (const spec of specifiers) {
            const r = ts.resolveModuleName(spec, file, config.options, ts.sys, config.cache).resolvedModule;
            if (r) {
                const abs = path.resolve(r.resolvedFileName);
                resolved.push({ key: this.key(abs), file: abs });
            }
        }
        for (const ref of info.referencedFiles) {
            const abs = path.resolve(path.dirname(file), ref.fileName);
            resolved.push({ key: this.key(abs), file: abs });
        }
        if (this.imports.size >= MAX_IMPORT_ENTRIES) this.imports.clear();
        this.imports.set(id, { mtimeMs: stat.mtimeMs, size: stat.size, at: now, resolved });
        return resolved;
    }

    /** The main config's options and resolution cache, as the other configs have theirs. */
    private mainEntry(mainConfig: string, mainOptions: ts.CompilerOptions): { cacheId: string; entry: ParsedConfig } {
        let main = this.mainResolution;
        if (!main || main.file !== mainConfig || !sameOptions(main.options, mainOptions)) {
            this.mainGeneration++;
            const entry: ParsedConfig = {
                mtimeMs: 0,
                options: mainOptions,
                fileKeys: new Map(),
                cache: ts.createModuleResolutionCache(path.dirname(mainConfig), f => (ts.sys.useCaseSensitiveFileNames ? f : f.toLowerCase()), mainOptions),
                error: false,
            };
            this.mainResolution = main = { file: mainConfig, options: mainOptions, entry };
        }
        return { cacheId: `main:${this.mainGeneration}:${mainConfig}`, entry: main.entry };
    }

    /**
     * The edited files plus every file of the main program that imports one of
     * them, directly or through other files (re-exports included), resolved
     * with the main config's options. `complete` is false when a limit cut the
     * walk short: an importer of the edited files may be missing.
     */
    private importerClosure(
        mainConfig: string,
        mainOptions: ts.CompilerOptions,
        mainFiles: ReadonlyMap<string, string>,
        targetKeys: ReadonlySet<string>,
        started: number,
    ): { keys: Set<string>; complete: boolean } {
        const { cacheId, entry } = this.mainEntry(mainConfig, mainOptions);
        const importedBy = new Map<string, string[]>();
        const seenMain = new Set<string>(mainFiles.keys());
        const queue: Array<[string, string]> = [...mainFiles.entries()];
        let complete = true;
        let followed = 0;
        for (let qi = 0; qi < queue.length; qi++) {
            const [fileKey, file] = queue[qi];
            // What an edited file imports is not affected by the edit.
            if (targetKeys.has(fileKey) || /\/node_modules\//.test(fileKey)) continue;
            if (followed >= this.limits.maxProgramFiles || Date.now() - started > this.limits.timeBudgetMs) {
                complete = false;
                break;
            }
            followed++;
            const resolved = this.resolvedImports(cacheId, entry, file, started);
            if (resolved === null) {
                complete = false;
                continue;
            }
            for (const dep of resolved) {
                const list = importedBy.get(dep.key);
                if (list) list.push(fileKey);
                else importedBy.set(dep.key, [fileKey]);
                // A package of the project that `node_modules` links to has here its real path.
                if (!seenMain.has(dep.key) && !/\/node_modules\//.test(dep.key)) {
                    seenMain.add(dep.key);
                    queue.push([dep.key, dep.file]);
                }
            }
        }
        const keys = new Set(targetKeys);
        const pending = [...targetKeys];
        for (let file = pending.pop(); file !== undefined; file = pending.pop()) {
            for (const importer of importedBy.get(file) ?? []) {
                if (keys.has(importer)) continue;
                keys.add(importer);
                pending.push(importer);
            }
        }
        return { keys, complete };
    }

    /**
     * The other configs that compile `targets` (absolute paths) or hold their
     * importers outside the main program. `mainFiles`: files the main program
     * checks (its roots and every file it loaded).
     */
    impact(
        mainConfig: string,
        mainOptions: ts.CompilerOptions,
        mainFiles: Iterable<string, void, void>,
        targets: Iterable<string, void, void>,
    ): OtherConfigImpact {
        const started = Date.now();
        const overBudget = (): boolean => Date.now() - started > this.limits.timeBudgetMs;
        const mainByKey = new Map<string, string>();
        for (const f of mainFiles) mainByKey.set(this.key(f), path.resolve(f));
        const targetKeys = new Set([...targets].map(t => this.key(t)));
        const mainKey = this.key(mainConfig);
        const { configs, overflow, partial } = this.discover(started);
        const out: OtherConfigImpact = { configs: [], importers: [], users: [], ofUsers: [], unsearched: [...partial, ...overflow.map(f => this.rel(f))] };

        const others: Array<{ name: string; folder: string; cacheId: string; config: ParsedConfig; outside: string[]; isStricter: boolean }> = [];
        for (const configFile of configs) {
            if (this.key(configFile) === mainKey) continue;
            const name = this.rel(configFile);
            const config = this.parse(configFile);
            if (!config || config.error) {
                out.unsearched.push(name);
                continue;
            }
            if (config.fileKeys.size === 0) continue; // a solution-style root: its references are configs of their own
            const outside: string[] = [];
            for (const [fileKey, file] of config.fileKeys) {
                if (!mainByKey.has(fileKey) && !targetKeys.has(fileKey) && !/\/node_modules\//.test(fileKey)) outside.push(file);
            }
            others.push({
                name, folder: this.key(path.dirname(configFile)), cacheId: `${configFile}:${config.mtimeMs}`, config, outside,
                isStricter: checksDifferently(mainOptions, config.options),
            });
        }

        // A file is affected through any file of the main program that imports an edited one:
        // only worth following when some config has files outside it, or stricter options.
        let affected: ReadonlySet<string> = targetKeys;
        let closureComplete = true;
        if (others.some(o => o.outside.length > 0 || o.isStricter)) {
            const closure = this.importerClosure(mainConfig, mainOptions, mainByKey, targetKeys, started);
            affected = closure.keys;
            closureComplete = closure.complete;
        }

        const importers = new Set<string>(), userKeys = [...affected].filter(k => !targetKeys.has(k));
        let searched = 0;
        for (const { name, folder, cacheId, config, outside, isStricter } of others) {
            // Its options hold who uses the edited files, and those too when they are below it: it can name only its entry.
            const holdsUsers = isStricter && userKeys.some(k => config.fileKeys.has(k));
            const needed = [...targetKeys].some(k => config.fileKeys.has(k) ? isStricter || !mainByKey.has(k) : holdsUsers && k.startsWith(`${folder}/`));
            let complete = closureComplete;
            const seenOutside = new Set<string>(outside.map(f => this.key(f)));
            const queue = [...outside];
            const reached = new Set<string>(), usersOf = new Map<string, string[]>();
            for (let qi = 0; qi < queue.length; qi++) {
                const file = queue[qi];
                if (searched >= this.limits.maxFiles || overBudget()) {
                    complete = false;
                    break;
                }
                searched++;
                const resolved = this.resolvedImports(cacheId, config, file, started);
                if (resolved === null) {
                    complete = false;
                    continue;
                }
                for (const dep of resolved) {
                    if (affected.has(dep.key)) {
                        reached.add(file);
                    } else if (!mainByKey.has(dep.key) && !/\/node_modules\//.test(dep.key)) {
                        const users = usersOf.get(dep.key);
                        if (users) users.push(file);
                        else usersOf.set(dep.key, [file]);
                        if (seenOutside.has(dep.key)) continue;
                        seenOutside.add(dep.key);
                        queue.push(dep.file);
                    }
                }
            }
            for (const file of reached) for (const user of usersOf.get(this.key(file)) ?? []) reached.add(user);
            for (const file of reached) importers.add(this.rel(file));
            if (needed || reached.size > 0) out.configs.push(name);
            else if (!complete && (queue.length > 0 || isStricter)) out.unsearched.push(name);
            else if (holdsUsers) out.ofUsers.push(name);
        }
        out.importers = [...importers];
        for (const key of userKeys) {
            const file = mainByKey.get(key);
            if (file !== undefined) out.users.push(this.rel(file));
        }
        return out;
    }
}
