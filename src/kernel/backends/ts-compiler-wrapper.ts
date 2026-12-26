/**
 * ts-compiler-wrapper.ts - TypeScript Compiler Wrapper
 *
 * Private wrapper encapsulating TypeScript compiler infrastructure.
 * Uses the "Strada" pattern: Build -> LanguageService -> CompilerHost.
 *
 * The wrapper is a pure computation slave: it computes diagnostics
 * but has no authority over the VFS or disk. The NrekiKernel
 * orchestrates all state transitions.
 *
 * @author Jherson Eddie Tintaya Holguin (Ruso-0)
 *
 * Compiler Architecture:
 *   CompilerHost → BuilderProgram → LanguageService
 *   One DocumentRegistry shared across all instances.
 */

import * as ts from "typescript";
import * as path from "path";
// ─── Inlined Types (formerly in language-backend.ts) ────────────────

export interface BackendCapabilities {
    supportsAutoHealing: boolean;
    supportsTTRD: boolean;
}

export interface BackendFix {
    description: string;
    changes: Array<{
        filePath: string;
        textChanges: Array<{ start: number; length: number; newText: string }>;
    }>;
}

export interface VfsAdapter {
    readFile(fileName: string): string | undefined;
    fileExists(fileName: string): boolean;
    getModifiedTime(fileName: string): Date;
    directoryExists(dirName: string): boolean;
    getScriptVersion(fileName: string): string;
    getScriptSnapshot(fileName: string): ts.IScriptSnapshot | undefined;
    /** Whether a file is there and what it declares is shown in its place. Only a big project hides files. */
    readonly hides?: (fileName: string) => boolean;
    /** What the edit has of each file, `null` for one that it deletes. */
    readonly texts?: ReadonlyMap<string, string | null>;
}

/** What files that never import some edited files can still see of them. */
export interface DeclarationSurface {
    /** The .d.ts TypeScript emits for each file; null when one could not be emitted cleanly (a .d.ts, a file outside the program, an emit diagnostic). */
    declarations: string | null;
    /** Every file of the program: a new import can bring global declarations in. */
    programFiles: string;
    /** One of the files is a script (its top-level names are global), or has `declare global` / `declare module "x"`. */
    globalScope: boolean;
    /** Per-file emitted .d.ts ("" when absent before creation, null on emit error / .d.ts). */
    perFile?: ReadonlyMap<string, string | null>;
    /** Set of non-default-lib SourceFile paths in the program. */
    programFileSet?: ReadonlySet<string>;
    /** True when any non-default-lib file in the program declares globals. */
    anyGlobalInProgram?: boolean;
}

function collectDeclaredExportNames(stmt: ts.Statement): string[] {
    const hasDefault = ts.canHaveModifiers(stmt)
        && (ts.getModifiers(stmt)?.some(m => m.kind === ts.SyntaxKind.DefaultKeyword) ?? false);
    if (ts.isVariableStatement(stmt)) {
        const names: string[] = [];
        for (const decl of stmt.declarationList.declarations) {
            if (ts.isIdentifier(decl.name)) names.push(decl.name.text);
        }
        return names;
    }
    if (
        ts.isFunctionDeclaration(stmt)
        || ts.isClassDeclaration(stmt)
        || ts.isInterfaceDeclaration(stmt)
        || ts.isTypeAliasDeclaration(stmt)
        || ts.isEnumDeclaration(stmt)
        || ts.isModuleDeclaration(stmt)
    ) {
        const names: string[] = [];
        if (hasDefault) names.push("default");
        if (stmt.name && (ts.isIdentifier(stmt.name) || ts.isStringLiteral(stmt.name))) {
            names.push(stmt.name.text);
        }
        return names;
    }
    if (ts.isExportDeclaration(stmt) && stmt.exportClause) {
        if (ts.isNamedExports(stmt.exportClause)) {
            return stmt.exportClause.elements.map(el => el.name.text);
        }
        if (ts.isNamespaceExport(stmt.exportClause)) {
            return [stmt.exportClause.name.text];
        }
    }
    if (ts.isExportAssignment(stmt) && !stmt.isExportEquals) {
        return ["default"];
    }
    if (ts.isImportDeclaration(stmt) && stmt.importClause) {
        const names: string[] = [];
        if (stmt.importClause.name) names.push(stmt.importClause.name.text);
        const bindings = stmt.importClause.namedBindings;
        if (bindings) {
            if (ts.isNamespaceImport(bindings)) names.push(bindings.name.text);
            else for (const el of bindings.elements) names.push(el.name.text);
        }
        return names;
    }
    return [];
}

const dtsCommentStripPrinter = ts.createPrinter({
    removeComments: true,
    newLine: ts.NewLineKind.LineFeed,
});

/** Strip JSDoc/line/block comments from emitted .d.ts while preserving triple-slash directives. */
function stripDtsComments(dts: string): string {
    if (dts === "") return "";
    const sf = ts.createSourceFile("surface.d.ts", dts, ts.ScriptTarget.Latest, false, ts.ScriptKind.TS);
    const refs = [
        ...sf.referencedFiles.map(r => `/// <reference path=${JSON.stringify(r.fileName)} />`),
        ...sf.typeReferenceDirectives.map(r => {
            const mode = r.resolutionMode === ts.ModuleKind.ESNext
                ? ' resolution-mode="import"'
                : r.resolutionMode === ts.ModuleKind.CommonJS
                    ? ' resolution-mode="require"'
                    : "";
            return `/// <reference types=${JSON.stringify(r.fileName)}${mode} />`;
        }),
        ...sf.libReferenceDirectives.map(r => `/// <reference lib=${JSON.stringify(r.fileName)} />`),
    ];
    const body = dtsCommentStripPrinter.printFile(sf);
    return refs.length > 0 ? `${refs.join("\n")}\n${body}` : body;
}

/**
 * True when `postDts` keeps every top-level declaration from `preDts` verbatim
 * and only adds disjoint new named declarations (no wildcard `export *`, no
 * `export =`, and no overload/interface/namespace merging onto existing names).
 */
export function isAdditiveDeclarationChange(preDts: string, postDts: string): boolean {
    const postSf = ts.createSourceFile("post.d.ts", postDts, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    if (preDts === "") {
        for (const st of postSf.statements) {
            if (ts.isExportDeclaration(st) && !st.exportClause) return false;
            if (ts.isExportAssignment(st) && st.isExportEquals) return false;
        }
        return true;
    }
    const preSf = ts.createSourceFile("pre.d.ts", preDts, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const preCounts = new Map<string, number>();
    const preNames = new Set<string>();
    for (const st of preSf.statements) {
        if (ts.isExportDeclaration(st) && !st.exportClause) return false;
        if (ts.isExportAssignment(st) && st.isExportEquals) return false;
        const text = st.getText(preSf).trim();
        preCounts.set(text, (preCounts.get(text) ?? 0) + 1);
        for (const name of collectDeclaredExportNames(st)) preNames.add(name);
    }
    let addedCount = 0;
    for (const st of postSf.statements) {
        const text = st.getText(postSf).trim();
        const remaining = preCounts.get(text) ?? 0;
        if (remaining > 0) {
            preCounts.set(text, remaining - 1);
            continue;
        }
        if (ts.isExportDeclaration(st) && !st.exportClause) return false;
        if (ts.isExportAssignment(st) && st.isExportEquals) return false;
        if (ts.isImportEqualsDeclaration(st)) return false;
        const names = collectDeclaredExportNames(st);
        if (names.length === 0 || names.some(name => preNames.has(name))) return false;
        addedCount++;
    }
    for (const remaining of preCounts.values()) {
        if (remaining !== 0) return false;
    }
    return addedCount > 0;
}

/** Member names of lib.dom's concrete element and event interfaces, by lib.dom's source file (programs share it). */
const domMembersOf = new WeakMap<ts.SourceFile, ReadonlySet<string>>();

/** What reaches files that never import this one: a script's top-level declarations, `declare global` and `declare module "x"`. */
function reachOf(sf: ts.SourceFile): string[] {
    const names = sf.statements.filter(ts.isModuleDeclaration)
        .filter(s => (s.flags & ts.NodeFlags.GlobalAugmentation) !== 0 || ts.isStringLiteral(s.name)).map(s => s.name.text);
    return ts.isExternalModule(sf) ? names : ["global", ...names];
}
const declaresGlobals = (sf: ts.SourceFile): boolean => reachOf(sf).length > 0;
/** Whether some file no longer declares globals, or no longer adds to a module. */
function losesReach(before: ts.Program, now: ts.Program): boolean {
    return before.getSourceFiles().some(old => {
        const current = now.getSourceFile(old.fileName);
        if (current === old) return false;
        const names = current ? reachOf(current) : [];
        return reachOf(old).some(name => !names.includes(name));
    });
}
/** Whether a file that came takes the place of another, or one that was there has it once a file is gone. */
function changesPlaces(before: ts.Program, now: ts.Program): boolean {
    const only = (one: ts.Program, other: ts.Program): string[] =>
        one.getSourceFiles().map(sf => sf.fileName).filter(name => !other.getSourceFile(name) && !NODE_MODULES_PATH.test(name));
    const moved = [...only(before, now), ...only(now, before)];
    if (moved.length === 0) return false;
    const { paths = {}, rootDirs = [], moduleSuffixes = [] } = now.getCompilerOptions();
    /** What an import writes for a file: `src/price` is src/price.ts and src/price/index.ts. */
    const written = (name: string): string => {
        const file = name.replace(/(?:\.d)?\.[cm]?[jt]sx?$/i, ""), ending = moduleSuffixes.find(one => one !== "" && file.endsWith(one)) ?? "";
        return file.slice(0, file.length - ending.length).replace(/\/index$/i, "");
    };
    /** The folders where an import looks for the same name: those of an alias that has several, and `rootDirs`. */
    const folders = [
        ...Object.entries(paths).filter(([, targets]) => targets.length > 1)
            .flatMap(([alias, targets]) => targets.map(target => ({ alias, folder: `/${written(target).replace(/^(?:\.{1,2}\/)+/, "").split("*")[0]}` }))),
        ...rootDirs.map(folder => ({ alias: "", folder: `${folder.replace(/\/$/, "")}/` })),
    ];
    const placesOf = (name: string): Set<string> => {
        const place = written(name), places = new Set([place]);
        for (const { alias, folder } of folders) {
            for (let at = place.indexOf(folder); at >= 0; at = place.indexOf(folder, at + 1)) places.add(`${alias}\0${place.slice(at + folder.length)}`);
        }
        return places;
    };
    const times = new Map<string, number>();
    for (const name of new Set([...before.getSourceFiles(), ...now.getSourceFiles()].map(sf => sf.fileName))) {
        for (const place of placesOf(name)) times.set(place, (times.get(place) ?? 0) + 1);
    }
    return moved.some(name => [...placesOf(name)].some(place => (times.get(place) ?? 0) > 1));
}
/** ES module or CommonJS file: its names come from imports or require, not from other page scripts. */
function isModuleSource(sf: ts.SourceFile): boolean {
    return ts.isExternalModule(sf) || /\brequire\s*\(|\bmodule\.exports\b|\bexports\.[A-Za-z_$]/.test(sf.text);
}
import type { NrekiStructuredError, PreEditContract, TypeRegression } from "../nreki-kernel.js";
type ContractMember = PreEditContract["members"] extends Map<string, infer M> ? M : never;

interface ContractWalk {
    members: Map<string, ContractMember>;
    objectInputs: NonNullable<PreEditContract["objectInputs"]>;
    inputArity: Map<string, number>;
    path: string;
    branch?: string;
    input: boolean;
    optional?: ContractMember;
    field?: ContractMember;
    unresolvedDependency: (type: ts.Type) => boolean;
}

import { detectFileSignatureRegressions } from "../ttrd.js";
import { isInsidePath } from "../../utils/project-filter.js";
import { dependenciesMissing, withoutEnvironmentErrors } from "../missing-dependencies.js";
import { TsErrorBaseline, errorText, withoutSuggestion } from "./ts-error-baseline.js";
import { countHidden, noteFile } from "./ts-hidden-changes.js";
import { lookBehind } from "./ts-hidden-files.js";
import { InstalledFiles, shareable } from "./ts-installed-files.js";
import { LinkedFiles, type ReadHost } from "./ts-links.js";
import { MissingTypes, isErrorType } from "./ts-missing-types.js";
import { toPosix as toPosixUtil } from "../../utils/to-posix.js";
import { isFlowSource } from "../../utils/syntax-second-opinion.js";
import { logger } from "../../utils/logger.js";
import {
    createProjectHost, defaultLibrary, haveOwnConfig, inNewPackages, keyOf as fileKey, ProjectConfigs, readProjectConfig, type Judge, type ProjectConfig,
} from "../project-config.js";
import { checksDifferently, OtherConfigScanner, type OtherConfigImpact } from "../other-configs.js";
import { messageOf } from "../../utils/errors.js";
import { present } from "../../utils/present.js";
import { nameOf } from "../../utils/ts-nodes.js";

/** Compare exports before a syntax-only write using the same contract rules as the project kernel. */
export async function standaloneContractError(
    projectRoot: string, original: ReadonlyMap<string, string | null>, proposed: ReadonlyMap<string, string>,
): Promise<string | null> {
    // Standalone Python and Go files use the same signature checks as sidecar-backed edits.
    for (const [file, proposedText] of proposed) {
        const ext = path.extname(file).toLowerCase();
        if (ext !== ".py" && ext !== ".pyi" && ext !== ".go") continue;
        const originalText = original.get(file);
        if (!originalText) continue;
        const regs = detectFileSignatureRegressions(originalText, proposedText, ext);
        if (regs.length > 0) {
            return "NREKI: edit weakens exported type safety for " + regs.map(r => `${r.symbol} (${r.reason})`).join(", ");
        }
    }
    const describeContractChange = (r: TypeRegression): string => `${r.symbol}: ${r.oldType} -> ${r.newType}`;
    const typed = [...proposed.keys()].filter(file => /\.(?:d\.[cm]?ts|[cm]?ts|tsx)$/i.test(file)).map(toPosixUtil);
    if (!typed.length) return null;
    const backend = new TsCompilerWrapper();
    backend.projectRoot = toPosixUtil(path.resolve(projectRoot));
    backend.initConfig(projectRoot);
    const subEdits = [...proposed.entries()].map(([targetFile, proposedContent]) => ({
        targetFile,
        proposedContent,
        baseContent: original.get(targetFile) ?? null,
    }));
    const sub = await backend.validateEnclosingSubconfigs(subEdits), errors = withoutEnvironmentErrors(sub.errors, projectRoot);
    if (errors.length > 0) {
        return `NREKI: ${errors.map(e => `${e.file}:${e.line}:${e.column} ${e.code} - ${e.message}`).join("; ")}`;
    }
    if (sub.regressions.length > 0) {
        return "NREKI: edit weakens exported type safety for " + sub.regressions.map(describeContractChange).join("\n");
    }
    const files = new Set(typed.filter(file => !sub.judged.has(toPosixUtil(path.resolve(projectRoot, file)))));
    if (!files.size) return null;
    const dtsFiles = [...files].filter(file => /\.d\.[cm]?ts$/i.test(file));
    const roots = [...new Set([...backend.rootNames, ...files])];
    // A standalone TS file can use installed ambient types even without a tsconfig;
    // an edited .d.ts must not be skipped by skipLibCheck.
    const baseOptions = backend.implicitJsMode ? { ...backend.compilerOptions, types: undefined } : backend.compilerOptions;
    const options = dtsFiles.length > 0 && baseOptions.skipLibCheck
        ? { ...baseOptions, skipLibCheck: false, skipDefaultLibCheck: true }
        : baseOptions;
    // Both programs read the same libraries and, but for the edit, the same project: a file is parsed once for the two,
    // while its text and its module format stay. The first one is done with when the second is built.
    const parsed = new Map<string, ts.SourceFile>();
    const buildProgram = (texts: ReadonlyMap<string, string | null>) => {
        const overlay = new Map([...texts].map(([file, text]) => [toPosixUtil(file), text]));
        const host = createProjectHost(options, {
            ...ts.sys,
            getCurrentDirectory: () => projectRoot,
            readFile(file) {
                const content = overlay.get(toPosixUtil(file));
                return content === undefined ? ts.sys.readFile(file) : content ?? undefined;
            },
            fileExists(file) {
                const content = overlay.get(toPosixUtil(file));
                return content === undefined ? ts.sys.fileExists(file) : content !== null;
            },
        });
        const parse = host.getSourceFile.bind(host);
        host.getSourceFile = (fileName, how, ...rest) => {
            const known = parsed.get(fileName), format = typeof how === "object" ? how.impliedNodeFormat : undefined;
            if (known && known.impliedNodeFormat === format && known.text === host.readFile(fileName)) return known;
            const file = parse(fileName, how, ...rest);
            if (file) parsed.set(fileName, file);
            return file;
        };
        return ts.createEmitAndSemanticDiagnosticsBuilderProgram(roots, options, host);
    };
    const preProg = buildProgram(original);
    backend._injectBuilderProgram(preProg);
    const before = await backend.extractCanonicalTypes(files);
    const preDtsErrors = new Set<string>();
    for (const dts of dtsFiles) {
        const sf = preProg.getProgram().getSourceFile(dts);
        if (!sf) continue;
        for (const d of [...preProg.getProgram().getSyntacticDiagnostics(sf), ...preProg.getProgram().getSemanticDiagnostics(sf)]) {
            preDtsErrors.add(errorText(d));
        }
    }
    const postProg = buildProgram(proposed);
    backend._injectBuilderProgram(postProg);
    for (const dts of dtsFiles) {
        const sf = postProg.getProgram().getSourceFile(dts);
        if (!sf) continue;
        for (const d of [...postProg.getProgram().getSyntacticDiagnostics(sf), ...postProg.getProgram().getSemanticDiagnostics(sf)]) {
            if (!preDtsErrors.has(errorText(d))) {
                return `NREKI: ${path.basename(dts)} has declaration error TS${d.code}: ${ts.flattenDiagnosticMessageText(d.messageText, " ")}`;
            }
        }
    }
    const after = await backend.extractCanonicalTypes(files);
    const weakened = backend.computeTypeRegressions(before, after);
    if (!weakened.length) return null;
    return "NREKI: edit weakens exported type safety for " + weakened.map(describeContractChange).join("\n");
}

// ─── Environment file classifier (copied from kernel) ─────────────
const ENV_FILE_BASENAMES = new Set([
    "tsconfig.json", "jsconfig.json", "package.json",
    "jest.config.ts", "jest.config.js", "jest.config.mjs",
    "vitest.config.ts", "vitest.config.js", "vitest.config.mts",
    "webpack.config.js", "webpack.config.ts",
    "vite.config.ts", "vite.config.js", "vite.config.mts",
    "rollup.config.js", "rollup.config.ts", "rollup.config.mjs",
    "eslint.config.js", "eslint.config.mjs",
    ".eslintrc.json", ".eslintrc.js",
    "prettier.config.js", ".prettierrc.json",
    "babel.config.js", "babel.config.json",
    "next.config.js", "next.config.mjs", "next.config.ts",
    "tailwind.config.js", "tailwind.config.ts",
]);

const isEnvironmentFile = (filePath: string): boolean => {
    const base = path.basename(filePath).toLowerCase();
    return base.endsWith(".d.ts") || base.startsWith(".") || ENV_FILE_BASENAMES.has(base);
};

/**
 * Diagnostics inside third-party code (root-level or nested node_modules)
 * are never the agent's fault and must not abort its transaction. Filtering
 * HERE — before the kernel decides safe/unsafe and rolls back — is what makes
 * "ignore node_modules errors" actually commit the edit (NREKI-INT-01: the
 * old post-hoc filter in processKernelResult ran after the rollback, so it
 * "committed" an empty VFS and answered [OK] with zero bytes written).
 */
const NODE_MODULES_PATH = /(?:^|[\\/])node_modules[\\/]/i;
const isThirdPartyDiagnostic = (diag: ts.Diagnostic): boolean =>
    !!diag.file && NODE_MODULES_PATH.test(diag.file.fileName);

const flowFiles = new WeakMap<ts.SourceFile, boolean>();
const isFlowFile = (file: ts.SourceFile | undefined): boolean => {
    if (!file || !/\.(?:jsx?|mjs|cjs)$/i.test(file.fileName)) return false;
    let flow = flowFiles.get(file);
    if (flow === undefined) flowFiles.set(file, flow = isFlowSource(file.text));
    return flow;
};
/**
 * An error the edit may answer for. TypeScript misreads a Flow file (`// @flow`): a type in a .js file is an error to
 * it, and `mixed` a name nobody declared, so a correct batch_edit was refused (measured 2026-12-23). The baseline does
 * keep those errors: a file that leaves Flow is compared with what it was.
 */
const countsForEdit = (diag: ts.Diagnostic): boolean => !isThirdPartyDiagnostic(diag) && !isFlowFile(diag.file);

/** The edited files as they were: `null` when there was none, `undefined` for what the disk has. */
type TextsBefore = ReadonlyMap<string, string | null | undefined>;

/** What the packages below a root say of an edit. `judged`: the files that the program of the root has nothing to say of. */
export interface PackageCheck {
    errors: NrekiStructuredError[];
    regressions: TypeRegression[];
    judged: ReadonlySet<string>;
}

const isSameJudge = (one: Judge, other: Judge): boolean => one.file === other.file && one.governs === other.governs;

/** Whether a config checks the types of a file. One of JavaScript can ask for it, or for none, in its first comments. */
function checksTypes({ allowJs, checkJs = false }: ts.CompilerOptions, file: string, text: string): boolean {
    if (/\.[cm]?tsx?$/i.test(file)) return true;
    const asks = (ts.getLeadingCommentRanges(text, 0) ?? []).flatMap(({ pos, end }) => /^\/\/\/?\s*@ts-(?:no)?check(?![^\s:])/.exec(text.slice(pos, end)) ?? []);
    return (allowJs ?? checkJs) && (asks.length > 0 ? !asks[asks.length - 1].includes("@ts-no") : checkJs);
}

/** With more files than these, a program takes seconds to make. */
const MANY_FILES = 1000;

/** What TypeScript 5 has against the options of a config, and 6 and 7 do not: `bundler` with CommonJS, and `ignoreDeprecations: "6.0"`. */
const ONLY_IN_5 = new Set([5095, 5103]);
/** "Cannot find module", in the ways that TypeScript says it. */
const MISSING_MODULE = new Set([2307, 2792, 2882]);

interface CachedSourceFile {
    file: ts.SourceFile;
    languageVersion: ts.ScriptTarget;
    impliedNodeFormat: ts.ResolutionMode;
    /** Program build that last asked for this file. */
    lastUsed: number;
}

/**
 * A parsed file is forgotten once this many program builds have not asked for
 * it. More than one, so a file that leaves and re-enters the program (hologram
 * unveiling, a rejected edit followed by a retry) is not parsed again.
 */
const SOURCE_FILE_GRACE_BUILDS = 8;

/** Module specifier of an auto-import fix ("node:fs" and "fs" are the same module). */
const importFixModule = (description: string): string => {
    const m = /from ["']([^"']+)["']/.exec(description);
    return (m ? m[1] : description).replace(/^node:/, "");
};
/** Errors for which TypeScript 5.9 looks for a missing import and for other fixes too. */
const IMPORT_AMONG_OTHERS = new Set([2304, 2311, 2552, 2662, 2663, 2689, 2833, 18004]);
/** "Cannot find namespace": it looks for the same import, and for nothing else. */
const IMPORT_ALONE = 2503;

/** TypeScript looks for it, and its type of the host does not have it. */
type CompilerHostWithMtime = ts.CompilerHost & { getModifiedTime?: (fileName: string) => Date };

/** Which kind of type it is, by its flags, as TypeScript tells them apart. */
const isObjectType = (type: ts.Type): type is ts.ObjectType => (type.flags & ts.TypeFlags.Object) !== 0;
const isReference = (type: ts.Type): type is ts.TypeReference => isObjectType(type) && (type.objectFlags & ts.ObjectFlags.Reference) !== 0;

export class TsCompilerWrapper {
    readonly name = "TypeScript-Strada";

    readonly capabilities: BackendCapabilities = {
        supportsAutoHealing: true,
        supportsTTRD: true,
    };

    // ─── Compiler State (owned by backend, referenced by kernel) ───
    /** These three are empty until initConfig() reads the project's config. */
    public compilerOptions: ts.CompilerOptions = {};
    public rootNames = new Set<string>();
    public tsBuildInfoPath = "";
    /** Files the tsconfig itself selects (include/files minus exclude), for honest coverage claims. */
    private configuredFileNames = new Set<string>();
    private configFile: string | undefined;
    private configBase: string | undefined;
    private config?: ProjectConfig;
    /** Whether this program has the types that are installed, and not the ones that the config asks for. */
    private hasAllTypes = false;
    /** The parsed sources and the diagnostics of the last two packages that were checked whole. */
    private packages: { judge: Judge; backend: TsCompilerWrapper }[] = [];
    /** The same for the last configs that were asked about files that are not of this one. `asked`: with this edit already, about `files`. */
    private judges: { judge: Judge; backend: TsCompilerWrapper; asked?: { files: ReadonlySet<string>; old: ts.Program; now: ts.Program } }[] = [];
    /** What the programs of the other configs read of the installed packages, the same for all. */
    private installed = new InstalledFiles();
    private links = new LinkedFiles();
    private readonly configs = new ProjectConfigs();
    /** The nearest config of some files that none has, until the next edit. */
    private readonly looseConfigs = new Map<string, ProjectConfig>();
    /** See filesOfProject. */
    private ofProject?: ReadonlySet<string>;
    public implicitJsMode = false;
    public projectRoot = "";
    private dtsBaseline = new TsErrorBaseline("");

    // ─── Compiler Infrastructure (owned by backend, referenced by kernel) ───
    private compilerHost?: ts.CompilerHost;
    /** What createCompilerInfra() makes, or programUnder() for a backend that only judges an edit. */
    public get host(): ts.CompilerHost {
        return present(this.compilerHost, "The compiler is used before it has a host");
    }
    /** A backend that only judges an edit has none. It keeps its own count of the documents: nobody else may release one. */
    private language?: ts.LanguageService;

    // Disk fallbacks for the kernel's VFS closures. Straight from ts.sys, NOT
    // from the host: createIncrementalCompilerHost is built for ONE
    // compilation and caches every fileExists() answer and the text of every
    // .json file for its whole life. In this long-lived server a module
    // created after a failed import stayed "missing" (TS2307 until restart)
    // and a JSON module stayed at its first content after being edited.
    public readonly originalReadFile = (fileName: string): string | undefined => ts.sys.readFile(fileName);
    public readonly originalFileExists = (fileName: string): boolean => ts.sys.fileExists(fileName);

    // ─── Stored from createCompilerInfra for recovery paths ───
    private vfsAdapter?: VfsAdapter;

    // ─── Compiler Lifecycle (moved from kernel) ───
    private builderProgram?: ts.EmitAndSemanticDiagnosticsBuilderProgram;
    /** What the last session left on disk, until the first build goes on from it. It has no program. */
    private savedBuilder?: ts.EmitAndSemanticDiagnosticsBuilderProgram;
    private usesSavedErrors = false;
    private editCount = 0;
    private gcThreshold = 100;
    private isStateCorrupted = false;

    // ─── Parsed files kept across program builds (see installSourceFileCache) ───
    private sourceFiles = new Map<string, CachedSourceFile>();
    /** Options object / value the cached files were parsed and bound under. */
    private sourceFilesOptionsRef?: ts.CompilerOptions;
    private sourceFilesOptionsDigest = "";
    private programGeneration = 0;

    // ─── Diagnostic State (moved from kernel) ───
    /** The errors before the edit. */
    private baseline = new TsErrorBaseline("");
    /** Those that implicit JS mode does not report. A similar name that the edit declares can bring one out. */
    private unreported = new TsErrorBaseline("");
    private lastRawDiagnostics: ts.Diagnostic[] = [];

    // POSIX normalization — delegates to shared utility
    private toPosix(p: string): string { return toPosixUtil(p); }

    /**
     * Read tsconfig.json and initialize compilerOptions + rootNames.
     * Extracted from NrekiKernel.initConfig().
     *
     * Called by kernel.boot() and kernel.rollbackAll().
     * The kernel copies references after this call.
     */
    private parseEffectiveConfig(configPath: string, governs = true): { effectiveConfig: string; configDir: string; parsed: ProjectConfig } {
        let effectiveConfig = configPath;
        const configDir = path.resolve(path.dirname(configPath));
        let parsed = readProjectConfig(configPath, configDir, ts.sys, governs);
        const references = parsed.projectReferences ?? [];
        if (parsed.fileNames.length === 0 && references.length > 0) {
            const normDir = (d: string): string => {
                const p = this.toPosix(path.resolve(d));
                return ts.sys.useCaseSensitiveFileNames ? p : p.toLowerCase();
            };
            const rootDirKey = normDir(configDir);
            const isAuxConfig = (name: string): boolean =>
                /\.(?:node|test|tests|spec|specs|vitest|jest|cypress|playwright|e2e|storybook|eslint)\./i.test(name);
            const isPrimaryApp = (name: string): boolean =>
                /\.(?:app|web|client|src|browser|dom)\./i.test(name);
            const candidates: Array<{ file: string; parsed: ProjectConfig; tier: number }> = [];
            for (const ref of references) {
                const refFile = path.resolve(ts.resolveProjectReferencePath(ref));
                if (normDir(path.dirname(refFile)) !== rootDirKey || !ts.sys.fileExists(refFile)) continue;
                const base = path.basename(refFile);
                if (isAuxConfig(base)) continue;
                const refParsed = readProjectConfig(refFile, configDir, ts.sys, governs);
                if (refParsed.error) continue;
                candidates.push({ file: refFile, parsed: refParsed, tier: isPrimaryApp(base) ? 2 : 1 });
            }
            candidates.sort((a, b) => b.tier - a.tier || b.parsed.fileNames.length - a.parsed.fileNames.length);
            if (candidates.length > 0) {
                effectiveConfig = candidates[0].file;
                parsed = candidates[0].parsed;
            }
        }
        return { effectiveConfig, configDir, parsed };
    }

    public initConfig(projectRoot: string): void {
        this.projectRoot = this.toPosix(path.resolve(projectRoot));
        this.links.open(this.projectRoot);
        // Never climb above projectRoot: a parent ../tsconfig.json must not hijack a child workspace or override local jsconfig.json.
        const localTs = path.join(projectRoot, "tsconfig.json");
        const localJs = path.join(projectRoot, "jsconfig.json");
        const configPath = ts.sys.fileExists(localTs) ? localTs : ts.sys.fileExists(localJs) ? localJs : undefined;

        const nrekiDir = path.join(projectRoot, ".nreki");
        this.tsBuildInfoPath = this.toPosix(path.join(nrekiDir, "cache.tsbuildinfo"));

        if (!configPath) {
            // Implicit high-confidence JS semantic mode (when JS files are edited without
            // tsconfig.json/jsconfig.json) + polyglot VFS host for Python/Go-only projects.
            this.implicitJsMode = true;
            this.config = undefined;
            this.hasAllTypes = false;
            this.configFile = undefined;
            this.configBase = projectRoot;
            this.configuredFileNames = new Set<string>();
            this.compilerOptions = {
                noEmit: true,
                allowJs: true,
                checkJs: true,
                strict: false,
                noImplicitAny: false,
                target: ts.ScriptTarget.ESNext,
                module: ts.ModuleKind.ESNext,
                jsx: ts.JsxEmit.Preserve,
                moduleResolution: ts.ModuleResolutionKind.Bundler,
                noUncheckedSideEffectImports: true,
                lib: ["lib.esnext.d.ts", "lib.dom.d.ts", "lib.dom.iterable.d.ts"],
                skipLibCheck: true,
                // No automatic @types: with no root files TypeScript still loaded
                // every @types package visible from the cwd on alternate builds
                // (121 files here: 489 ms per Go/Python edit, 6 ms without them).
                types: [],
                tsBuildInfoFile: this.tsBuildInfoPath,
                incremental: true,
            };
            this.rootNames = new Set<string>();
            return;
        }
        this.implicitJsMode = false;

        const { effectiveConfig, configDir, parsed } = this.parseEffectiveConfig(configPath);
        this.config = parsed;
        this.compilerOptions = parsed.options;
        // With TypeScript 6 and 7 the packages of a monorepo ask for theirs, and the root for none. Without them, all that
        // comes from `process` would be right here, also in the files that only use what another one gets from it.
        this.hasAllTypes = parsed.assumesNew && parsed.leavesTypes && haveOwnConfig(parsed.fileNames, configDir);
        if (this.hasAllTypes) this.compilerOptions.types = undefined;
        this.rootNames = new Set(
            parsed.fileNames.map((f) => this.toPosix(path.resolve(configDir, f)))
        );
        this.configFile = effectiveConfig;
        this.configBase = configDir; // same base parseJsonConfigFileContent used above
        this.configuredFileNames = new Set(this.rootNames);
        this.compilerOptions.tsBuildInfoFile = this.tsBuildInfoPath;
        this.compilerOptions.incremental = true;
        // It is for `tsc --watch` to be quicker. Here a change would not reach who sees it through another file.
        this.compilerOptions.assumeChangesOnlyAffectDirectDependencies = false;
    }

    /**
     * Does the tsconfig select this file? False for excluded files and for a
     * solution-style root config (`"files": []` + `references`), where the
     * importers of the file are NOT in the program, so a "project-wide" check
     * did not happen. Files created after boot are re-evaluated once; when
     * `treatAsExisting` is true, non-existent candidate files are matched in O(1)
     * against the parsed tsconfig without touching disk or mutating cached state.
     */
    public isInConfiguredProgram(posixPath: string, treatAsExisting = false): boolean {
        const nocase = !ts.sys.useCaseSensitiveFileNames;
        const normKey = (p: string): string => nocase ? p.toLowerCase() : p;
        if (this.configuredFileNames.has(posixPath)) return true;
        if (nocase) {
            const targetKey = normKey(posixPath);
            for (const f of this.configuredFileNames) {
                if (normKey(f) === targetKey) return true;
            }
        }
        const { configFile, configBase } = this;
        if (!configFile || !configBase) return false;
        if (ts.sys.fileExists(posixPath)) {
            try {
                const parsed = readProjectConfig(configFile, configBase);
                this.configuredFileNames = new Set(
                    parsed.fileNames.map((f) => this.toPosix(path.resolve(configBase, f))),
                );
            } catch { return false; }
            if (this.configuredFileNames.has(posixPath)) return true;
            if (!nocase) return false;
            const targetKey = normKey(posixPath);
            for (const f of this.configuredFileNames) {
                if (normKey(f) === targetKey) return true;
            }
            return false;
        }
        if (!treatAsExisting) return false;
        try { return this.configs.selects(configFile, posixPath); } catch { return false; }
    }

    /** The config of the project, if it has to be read again. */
    public changedConfig(): string | undefined {
        return this.configFile && this.config?.isOld() ? this.toPosix(path.resolve(this.configFile)) : undefined;
    }

    /**
     * Create the TypeScript CompilerHost with VFS overrides.
     * The VfsAdapter callbacks are owned by the kernel — the backend
     * only READS through them. The kernel's VFS, hologram state,
     * and JIT cache stay in the kernel.
     *
     * Also creates DocumentRegistry and LanguageService.
     *
     * Extracted from NrekiKernel.boot().
     */
    public createCompilerInfra(
        projectRoot: string,
        vfsAdapter: VfsAdapter,
    ): void {
        this.projectRoot = projectRoot;
        this.links.open(projectRoot);
        this.vfsAdapter = vfsAdapter;

        // Create base host from TS, pinned to projectRoot (never process.cwd(), which M5 switches).
        const host: CompilerHostWithMtime = createProjectHost(this.compilerOptions, {
            ...ts.sys,
            getCurrentDirectory: () => projectRoot,
            realpath: name => this.links.placeOf(name),
        });
        this.compilerHost = host;

        const files = this.links.follow({
            readFile: file => vfsAdapter.readFile(file), fileExists: file => vfsAdapter.fileExists(file), directoryExists: folder => vfsAdapter.directoryExists(folder),
            hides: vfsAdapter.hides,
        }, () => this.compilerOptions.preserveSymlinks);
        // Override with VfsAdapter (kernel's eyes)
        host.readFile = (fileName: string): string | undefined => {
            // .tsbuildinfo bypasses VFS — it's infrastructure
            if (fileName.endsWith(".tsbuildinfo")) {
                return this.originalReadFile(fileName);
            }
            return files.readFile(fileName);
        };

        host.fileExists = (fileName: string): boolean => {
            return files.fileExists(fileName);
        };

        host.getModifiedTime = (fileName: string): Date => {
            return vfsAdapter.getModifiedTime(fileName);
        };

        host.directoryExists = (dirName: string): boolean => {
            return files.directoryExists(dirName);
        };

        if (files.hides) lookBehind(host, files.hides);
        countHidden(host);
        this.installSourceFileCache();

        const documents = ts.createDocumentRegistry(
            ts.sys.useCaseSensitiveFileNames,
            projectRoot,
        );
        this.language = ts.createLanguageService(this.createLSHost(), documents);
    }

    /**
     * Keep parsed files across program builds.
     *
     * The stock host re-reads AND re-parses every file for each new program,
     * and updateProgram() runs at least twice per accepted edit: editing one
     * file of a 48-file program cost 96 parses (~200 ms), growing with the
     * project. Handing back the SAME SourceFile while its text is unchanged
     * also lets TypeScript reuse the old program's structure.
     *
     * Exact by construction: an entry is served only if the text the host
     * reads right now (VFS first, then disk) equals the text it was parsed
     * from, under the same parse options. No mtime, no version counter.
     */
    private installSourceFileCache(): void {
        const parse = this.host.getSourceFile.bind(this.host);
        this.host.getSourceFile = (fileName, languageVersionOrOptions, onError, shouldCreateNewSourceFile) => {
            this.dropSourceFilesIfOptionsChanged();
            const options: ts.CreateSourceFileOptions = typeof languageVersionOrOptions === "object"
                ? languageVersionOrOptions
                : { languageVersion: languageVersionOrOptions };
            const key = this.host.getCanonicalFileName(this.toPosix(path.resolve(fileName)));
            const cached = this.sourceFiles.get(key);
            if (
                cached && !shouldCreateNewSourceFile &&
                cached.languageVersion === options.languageVersion &&
                cached.impliedNodeFormat === options.impliedNodeFormat
            ) {
                let current: string | undefined;
                // A read error is left to the stock implementation below.
                try { current = this.host.readFile(fileName); } catch { current = undefined; }
                if (current !== undefined && current === cached.file.text) {
                    cached.lastUsed = this.programGeneration;
                    return cached.file;
                }
            }
            const file = parse(fileName, languageVersionOrOptions, onError, shouldCreateNewSourceFile);
            if (file) {
                this.sourceFiles.set(key, {
                    file,
                    languageVersion: options.languageVersion,
                    impliedNodeFormat: options.impliedNodeFormat,
                    lastUsed: this.programGeneration,
                });
            } else {
                this.sourceFiles.delete(key);
            }
            return file;
        };
    }

    /**
     * Options decide how a file is parsed and bound. initConfig() builds a new
     * options object on every rollback, so only a change of VALUE empties the
     * cache; TypeScript's own shouldCreateNewSourceFile covers the case where
     * an old program exists, this covers a build from scratch after a purge.
     */
    private dropSourceFilesIfOptionsChanged(): void {
        if (this.sourceFilesOptionsRef === this.compilerOptions) return;
        let digest: string;
        try { digest = JSON.stringify(this.compilerOptions); } catch { digest = `unserializable:${this.programGeneration}`; }
        if (digest !== this.sourceFilesOptionsDigest) this.sourceFiles.clear();
        this.sourceFilesOptionsRef = this.compilerOptions;
        this.sourceFilesOptionsDigest = digest;
    }

    /** Forget parsed files no program build has asked for in a while. */
    private releaseUnusedSourceFiles(): void {
        this.programGeneration++;
        for (const [key, entry] of this.sourceFiles) {
            if (this.programGeneration - entry.lastUsed > SOURCE_FILE_GRACE_BUILDS) this.sourceFiles.delete(key);
        }
    }

    /**
     * Create a LanguageServiceHost using the stored VfsAdapter.
     * Used at boot, and by updateProgram() during recovery (recreate after corruption).
     * Extracted from NrekiKernel.createLSHost().
     */
    public createLSHost(): ts.LanguageServiceHost & Pick<ts.CompilerHost, "getModuleResolutionCache"> {
        const files = present(this.vfsAdapter, "Cannot create LSHost: VfsAdapter not initialized. Call createCompilerInfra first.");
        const { resolveModuleNameLiterals, getModuleResolutionCache, realpath } = this.host;
        return {
            getCompilationSettings: () => this.compilerOptions,
            getScriptFileNames: () => Array.from(this.rootNames),
            getScriptVersion: (fileName: string) => files.getScriptVersion(fileName),
            getScriptSnapshot: (fileName: string) => files.getScriptSnapshot(fileName),
            getCurrentDirectory: () => this.projectRoot,
            getDefaultLibFileName: defaultLibrary,
            fileExists: this.host.fileExists,
            readFile: this.host.readFile,
            directoryExists: this.host.directoryExists,
            readDirectory: ts.sys.readDirectory,
            // Where files are hidden, it finds them as the programs do. By the name of a link too, one file was two for it, and it failed.
            ...(resolveModuleNameLiterals && { resolveModuleNameLiterals, getModuleResolutionCache, realpath }),
        };
    }

    /** Ensure automatic `@types/*` loading matches whether a real TS file is in play under implicitJsMode. */
    public ensureImplicitTsTypes(hasTsRoot: boolean): boolean {
        if (!this.implicitJsMode) return false;
        const hasEmptyTypes = Array.isArray(this.compilerOptions.types) && this.compilerOptions.types.length === 0;
        if (hasTsRoot ? hasEmptyTypes : this.compilerOptions.types === undefined) {
            // In place so the kernel's reference stays current; reset builder so TS re-evaluates `types`.
            this.compilerOptions.types = hasTsRoot ? undefined : [];
            this.builderProgram = undefined;
            return true;
        }
        return false;
    }

    /** Every root that there has been, for one that comes back to go to its place. */
    private readonly knownRoots = new Set<string>();

    /**
     * The files to check, always in the same order. Of two declarations that do not match, TypeScript tells of the second
     * one: in another order the same old error is in another file, and the next edit was refused for it.
     */
    private roots(): string[] {
        for (const name of this.rootNames) this.knownRoots.add(name);
        return [...this.knownRoots].filter(name => this.rootNames.has(name));
    }

    /**
     * Rebuild the incremental TypeScript program.
     * Handles corruption recovery (recreate DocumentRegistry + LanguageService)
     * and periodic GC (kill builder every N edits).
     *
     * Extracted from NrekiKernel.updateProgram().
     *
     * `from`: the build to go on from. After an edit that does not go in, it is the one before that edit, which remembers
     * the errors of every file as they are again.
     * `findsAgain`: look for every import again. TypeScript does not, while the files say the same: a file that came
     * without notice stays missing for the ones that wait for it.
     */
    public updateProgram(from = this.builderProgram, findsAgain = false): void {
        const goesBack = from !== this.builderProgram;
        this.lookAgain();
        this.builderProgram = from;
        if (this.implicitJsMode) {
            const hasTsRoot = Array.from(this.rootNames).some(f => /\.(?:d\.ts|d\.mts|d\.cts|tsx?|mts|cts)$/i.test(f));
            this.ensureImplicitTsTypes(hasTsRoot);
        }
        if (this.isStateCorrupted) {
            logger.warn("Purging builder and LanguageService after early exit. Warm rebuild ~2-5s.");
            this.builderProgram = undefined;

            const documents = ts.createDocumentRegistry(
                ts.sys.useCaseSensitiveFileNames,
                this.projectRoot
            );
            this.language = ts.createLanguageService(this.createLSHost(), documents);
            // A full rebuild trusts nothing parsed before the corruption.
            this.sourceFiles.clear();

            this.isStateCorrupted = false;
        } else if (!goesBack && ++this.editCount >= this.gcThreshold) {
            // Not when it goes back to an older build: it would forget what that one knows, and check all of it each time.
            this.builderProgram = undefined;
            this.editCount = 0;
        }
        const before = this.builderProgram; // undefined after purge = fresh rebuild with cached files
        this.usesSavedErrors = before ? this.usesSavedErrors : this.savedBuilder !== undefined;
        // Into a program without files TypeScript would bring the types of the one before, without the libraries, and fail.
        const roots = this.roots(), old = findsAgain || roots.length === 0 ? undefined : before?.getProgram();
        const program = ts.createProgram(roots, this.compilerOptions, this.host, old);
        this.builderProgram = this.buildOf(program, before, this.savedBuilder);
        this.savedBuilder = undefined;
        this.releaseUnusedSourceFiles();
    }

    /** For another edit, or another look at the same one: what the disk said can have changed. */
    private lookAgain(edit = this.vfsAdapter?.texts): void {
        this.installed.readAgain();
        this.links.readAgain(edit);
        this.configs.readAgain(edit);
        this.looseConfigs.clear();
        this.ofProject = undefined;
        // Between edits, a few of them: the one of the edited file, the one of who imports it, and those that turned out not to have it.
        this.judges = this.judges.slice(0, 4).map(known => ({ ...known, asked: undefined }));
    }

    /**
     * The build of a program, that keeps what the one before knows of the files that the changes do not reach. TypeScript
     * finds whom a change reaches by what the files import now. Whoever saw the globals or the additions that are gone would
     * keep the errors it had, and so would whoever gets from another file (`export * from "./a"`) what is now in a third
     * one. Nothing that it remembers is good then. `saved`: what another session wrote, that has no program.
     */
    private buildOf(
        program: ts.Program, before?: ts.EmitAndSemanticDiagnosticsBuilderProgram, saved?: ts.EmitAndSemanticDiagnosticsBuilderProgram,
    ): ts.EmitAndSemanticDiagnosticsBuilderProgram {
        noteFile(program, this.host);
        const old = before?.getProgram(), isTrue = !old || !(losesReach(old, program) || changesPlaces(old, program));
        return ts.createEmitAndSemanticDiagnosticsBuilderProgram(program, this.host, isTrue ? before ?? saved : undefined);
    }

    /**
     * Kill the compiler cache. Called by the Orchestrator when a transaction
     * fails or times out.
     *
     * markCorrupted=false: warm rebuild (just kill incremental cache)
     * markCorrupted=true: full rebuild (recreate DR + LS on next updateProgram)
     */
    public purgeCache(markCorrupted: boolean = false): void {
        this.builderProgram = undefined;
        this.isStateCorrupted = markCorrupted;
    }

    // ─── Diagnostic Methods (moved from kernel) ───

    private toStructured(diag: ts.Diagnostic): NrekiStructuredError {
        const pos = diag.file && diag.start != null
            ? ts.getLineAndCharacterOfPosition(diag.file, diag.start)
            : { line: 0, character: 0 };
        return {
            file: diag.file
                ? this.toPosix(path.relative(this.projectRoot, diag.file.fileName))
                : "global",
            line: pos.line + 1,
            column: pos.character + 1,
            code: `TS${diag.code}`,
            message: ts.flattenDiagnosticMessageText(diag.messageText, "\n"),
        };
    }

    public captureBaseline(targetFiles: Set<string> | undefined, mode: string): void {
        const builder = this.builderProgram;
        const program = builder?.getProgram();
        const baseline = this.baseline = new TsErrorBaseline(this.projectRoot, program);
        const unreported = this.unreported = new TsErrorBaseline(this.projectRoot, program);
        if (!builder || !program) return;

        const filesToScan = mode !== "project" && targetFiles
            ? Array.from(targetFiles)
                .map(p => program.getSourceFile(p))
                .filter((sf): sf is ts.SourceFile => sf !== undefined)
            : Array.from(program.getSourceFiles());

        // Project mode asks the builder, which keeps each file's diagnostics across
        // programs: after an outside change only the files it can affect are
        // checked again, not the whole project (audit 2026-12-04 M3). The affected
        // files go first: until then the builder still holds an importer's old
        // diagnostics. getDiagnostics reads this mode's errors from the builder too.
        if (mode === "project") while (builder.getSemanticDiagnosticsOfNextAffectedFile()) { /* drain */ }
        const semanticOf = (sf: ts.SourceFile): readonly ts.Diagnostic[] =>
            mode === "project" ? builder.getSemanticDiagnostics(sf) : program.getSemanticDiagnostics(sf);

        for (const sf of filesToScan) {
            for (const diag of program.getSyntacticDiagnostics(sf)) baseline.add(diag);
            for (const diag of semanticOf(sf)) (this.keepSemanticDiagnostic(diag, sf) ? baseline : unreported).add(diag);
        }
        // getDiagnostics checks both kinds when an environment file is edited: an
        // options error that was already there must not count as the edit's.
        for (const diag of program.getGlobalDiagnostics()) baseline.add(diag);
        for (const diag of program.getOptionsDiagnostics()) baseline.add(diag);
    }

    /**
     * In implicit JS mode (no tsconfig/jsconfig, and no `// @ts-check` pragma in the file),
     * report only high-confidence semantic bugs (undefined identifiers in modules, typos of
     * visible names in classic scripts, arity mismatches,
     * const/redeclare errors, non-callable expressions, typoed properties on concrete types,
     * and broken relative imports), filtering out heuristic JS inference noise (`const x = {}; x.a = 1`).
     */
    private keepSemanticDiagnostic(diag: ts.Diagnostic, sf?: ts.SourceFile): boolean {
        const file = sf ?? diag.file;
        if (!this.implicitJsMode || !file || !/\.(?:jsx?|mjs|cjs)$/i.test(file.fileName)) return true;
        const code = diag.code;
        // types:[] keeps optional Node typings out of browser projects. TS already
        // identifies most Node globals with a separate (missing typings) code.
        if ((code === 2304 || code === 2552) && diag.start !== undefined &&
            /^(?:process|Buffer|require|module|exports|__dirname|__filename|global|setImmediate|clearImmediate)$/
                .test(file.text.slice(diag.start, diag.start + (diag.length ?? 0)))) return false;
        if (ts.getLeadingCommentRanges(file.text, 0)?.some(range =>
            /^\/\/[ \t]*@ts-check\b/.test(file.text.slice(range.pos, range.end)))) return true;
        // A classic script (no import/export, no require) shares one global
        // scope with the page's other scripts, inline <script> blocks and CDN
        // libraries, none of which this program sees: `FPForms.validate()`
        // works once forms.js ran `window.FPForms = …`. There an unknown name
        // (TS2304) is no evidence of a bug. TS2552 still names a likely typo of
        // a visible declaration, and modules keep TS2304 (a missing import).
        if (code === 2304 && !isModuleSource(file)) return false;
        if (code < 2000) return true; // syntax
        if (
            code === 2304 || code === 2552 || // Cannot find name / Did you mean?
            code === 2448 || code === 2454 || // Used before declaration / assignment
            code === 2554 || code === 2555 || code === 2556 || // Wrong number of arguments
            code === 2588 || // Cannot assign to constant
            code === 2451 || code === 2300 // Duplicate / redeclared identifier
        ) {
            return true;
        }
        const msg = ts.flattenDiagnosticMessageText(diag.messageText, " ");
        if (code === 2551) {
            // Property does not exist — Did you mean? A typo, unless the type is the generic one the DOM hands out
            // (getElementById: HTMLElement; querySelector: Element; an event: Event) and the property belongs to a
            // concrete element or event: `audio.error` on HTMLElement is not a typo of `onerror` (field report 2026-12-19).
            const m = /^Property '([^']+)' does not exist on type '(?:HTML|SVG|MathML)?Element(?: \| null)?'|^Property '([^']+)' does not exist on type '(?:Node|ChildNode|ParentNode|EventTarget|Event|UIEvent)(?: \| null)?'/.exec(msg);
            const name = m?.[1] ?? m?.[2];
            return name === undefined || !this.concreteDomMember(name);
        }
        if (code === 2349 || code === 2350 || code === 2351) {
            return !/\btype '(?:never|\{\}|object|unknown|Function)'/.test(msg);
        }
        if (code === 2339) {
            // Allow on primitives (including literal types), arrays, built-in value containers, and resolved module namespaces; skip `{}` / generic DOM Element casts.
            return /on type '(?:string|number|boolean|bigint|symbol|"(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?|-?\d+n|true|false|RegExp|Date|Math|JSON|typeof import\([^)]+\)|(?:Readonly)?Array<[^>]+>|[^'{}\s]+\[\])'/.test(msg);
        }
        if (code === 2307 || code === 2792 || code === 2882) {
            // Catch missing local relative modules (`./foo.js`), skip untyped npm packages lacking `.d.ts`.
            const specifier = /'(\.\.?\/[^']+)'/.exec(msg)?.[1];
            return !!specifier && !this.host.fileExists(path.resolve(path.dirname(file.fileName), specifier));
        }
        return false;
    }

    /** Whether a concrete element or event interface of lib.dom declares `name` (HTMLMediaElement's `error`, …). */
    private concreteDomMember(name: string): boolean {
        const lib = this.builderProgram?.getProgram().getSourceFiles().find(sf => /[\\/]lib\.dom\.d\.ts$/.test(sf.fileName));
        if (!lib) return false;
        let names = domMembersOf.get(lib);
        if (!names) {
            const found = new Set<string>();
            for (const statement of lib.statements) {
                if (!ts.isInterfaceDeclaration(statement) || !/^(?:HTML|SVG|MathML)\w*Element$|^\w+Event$/.test(statement.name.text)) continue;
                for (const member of statement.members) {
                    if (member.name && (ts.isIdentifier(member.name) || ts.isStringLiteral(member.name))) found.add(member.name.text);
                }
            }
            domMembersOf.set(lib, names = found);
        }
        return names.has(name);
    }

    public getBaselineErrorCount(): number {
        return this.baseline.size;
    }

    /**
     * How many errors `tsc -p` finds in the project, and how many of them it does not show until others are fixed. What an
     * edit is compared with does not say it: that program has the files that the edits bring besides, and of the rest it
     * knows the errors of some. This is another program, with the files that the config selects now. `from`: a build that
     * can know a part of them. Undefined when the project has no config, or one without files.
     */
    public projectErrors(
        from = this.usesSavedErrors ? undefined : this.builderProgram,
    ): { errors: number; hidden: number; files: number; build: ts.EmitAndSemanticDiagnosticsBuilderProgram } | undefined {
        const { configFile, configBase } = this;
        if (!configFile || !configBase) return undefined;
        this.lookAgain();
        const config = readProjectConfig(configFile, configBase), selected = config.fileNames.map(name => this.toPosix(path.resolve(configBase, name)));
        // One that is on the disk, and not for the host, is not in what is counted. The ones that nobody finds are an error.
        const roots = [...new Set([...selected, ...this.newFilesOf(configFile, this.vfsAdapter?.texts?.keys() ?? [])])]
            .filter(name => this.host.fileExists(name) || !ts.sys.fileExists(name));
        if (roots.length === 0) return undefined;
        // The types that the config asks for, that here can be all the installed ones.
        const build = this.buildOf(ts.createProgram(roots, { ...this.compilerOptions, types: config.options.types }, this.host), from);
        const counts = (diag: ts.Diagnostic): boolean => diag.category === ts.DiagnosticCategory.Error
            && !(config.assumesNew && ONLY_IN_5.has(diag.code)) && !this.isMissingForNreki(diag)
            // Of the projects that it sends to, `tsc` reads what they emit.
            && !this.isAboutReference(configFile, diag) && !(diag.file && this.configs.isOfReference(configFile, diag.file.fileName));
        const { noEmit, noEmitOnError, declaration, composite } = config.options;
        const steps = [
            [...config.error ? [config.error] : [], ...config.errors], build.getSyntacticDiagnostics(),
            [...build.getOptionsDiagnostics(), ...build.getGlobalDiagnostics()], build.getSemanticDiagnostics(),
            declaration || composite ? build.getDeclarationDiagnostics() : [],
        ].map(step => step.filter(counts));
        // `tsc` shows the ones of a step when the steps before it have none. If it writes files, that shows more: the ones of the
        // declarations, or with `noEmitOnError` all but them.
        const shown = steps.filter((_, i) => i < 2 || steps.slice(1, i).every(step => step.length === 0) || !noEmit && !!noEmitOnError === (i < 4));
        const numberOf = (some: readonly ts.Diagnostic[][]): number => ts.sortAndDeduplicateDiagnostics(some.flat()).length, errors = numberOf(steps);
        return { errors, hidden: errors - numberOf(shown), files: roots.length, build };
    }

    /** Whether an error says that a module is missing, and it is one that NREKI does not give to TypeScript: a file of secrets. */
    private isMissingForNreki(diag: ts.Diagnostic): boolean {
        const name = MISSING_MODULE.has(diag.code) ? /'([^']+)'/.exec(errorText(diag))?.[1] : undefined;
        if (name === undefined || !diag.file) return false;
        const file = ts.resolveModuleName(name, diag.file.fileName, this.compilerOptions, ts.sys).resolvedModule?.resolvedFileName;
        return file !== undefined && !this.host.fileExists(file) && !this.vfsAdapter?.texts?.has(this.toPosix(file));
    }

    // ─── TTRD Methods (moved from kernel) ───

    /**
     * Toxicity of a contract: any = 10, Function = 5, unknown, object, {} and
     * Object = 2, summed over its parameters, return types, properties, index
     * signatures, type arguments and union members (3 levels deep). `hard`: the
     * any and Function part. What a library declares is not the edit's (audit
     * 2026-12-04 M1): its signatures, members and index signatures are not
     * walked (Set.forEach's thisArg, an Express router's handlers), nor a type
     * argument that is its type parameter's default (`ResBody = any`); a library
     * alias counts its arguments instead of what it expands to
     * (`Record<string, unknown>` holds the edit's `unknown`). The project's type
     * arguments count: `Promise<any>` holds the any the edit chose. A class's
     * private members are not its contract, and a top type in an intersection
     * (`T & {}`) only narrows.
     */
    private getToxicityScoreFromType(
        type: ts.Type,
        checker: ts.TypeChecker,
        context: ContractWalk,
        depth: number = 0,
        visited: Set<ts.Type> = new Set()
    ): { total: number; hard: number } {
        const score = { total: 0, hard: 0 };
        if (depth > 3 || context.unresolvedDependency(type)) return score;
        if (type.flags & ts.TypeFlags.Object) {
            if (visited.has(type)) return score;
            visited = new Set(visited).add(type);
        }
        const add = (part: { total: number; hard: number }): void => {
            score.total += part.total;
            score.hard += part.hard;
        };
        const walked = new Set<ts.Type>();
        const walk = (inner: ts.Type, next = context): number => {
            walked.add(inner);
            const part = this.getToxicityScoreFromType(inner, checker, next, depth + 1, visited);
            add(part);
            return part.total;
        };
        // A symbol TypeScript made (a class's `prototype`, a mapped type's members)
        // has no declaration: getDeclaredTypeOfSymbol gave it the error type, an `any`.
        const typeOf = (symbol: ts.Symbol, decl: ts.Declaration | undefined): ts.Type =>
            decl ? checker.getTypeOfSymbolAtLocation(symbol, decl) : checker.getTypeOfSymbol(symbol);
        const walkArguments = (args: readonly ts.Type[], defaults: ReadonlyArray<ts.Type | undefined>): void => {
            args.forEach((arg, i) => { if (arg !== defaults[i] && !walked.has(arg)) walk(arg); });
        };

        if (type.flags & ts.TypeFlags.Any) add({ total: 10, hard: 10 });
        else if (type.flags & (ts.TypeFlags.Unknown | ts.TypeFlags.NonPrimitive)) {
            if (!context.input || type.flags & ts.TypeFlags.NonPrimitive) {
                score.total += 2;
                if (context.optional) context.optional.optionalUnknown += 2;
            }
        } else if (this.isEmptyObjectType(type, checker)) add({ total: 2, hard: 0 });

        if (type.symbol?.name === "Function" && this.declaredByStandardLibrary(type.symbol)) add({ total: 5, hard: 5 });
        else if (type.symbol?.name === "Object" && this.declaredByStandardLibrary(type.symbol)) add({ total: 2, hard: 0 });

        // A library alias (Record, Partial...): the edit chose its arguments, the
        // library what it expands to.
        if (type.aliasSymbol && type.aliasTypeArguments?.length && this.declaredByLibrary(type.aliasSymbol.declarations?.[0])) {
            walkArguments(type.aliasTypeArguments, this.libraryDefaults(type.aliasSymbol, checker));
            return score;
        }

        for (const [i, sig] of type.getCallSignatures().entries()) {
            if (this.declaredByLibrary(sig.getDeclaration())) continue;
            const sigPath = context.path + (i === 0 ? "" : `[overload ${i + 1}]`);
            const signature = context.branch ? JSON.stringify([context.branch, sigPath]) : sigPath;
            if (!context.input) {
                const decl = sig.getDeclaration();
                const maxArgs = decl && ts.hasRestParameter(decl) ? Infinity : sig.parameters.length;
                context.inputArity.set(signature, Math.max(context.inputArity.get(signature) ?? 0, maxArgs));
            }
            for (const [j, param] of sig.parameters.entries()) {
                const decl = param.valueDeclaration || param.declarations?.[0];
                const value = typeOf(param, decl);
                const path = `${sigPath}(arg${j})`;
                const toxicity = walk(value, { ...context, path, input: !context.input, optional: undefined });
                if (!context.input) {
                    const key = context.branch ? JSON.stringify([context.branch, path]) : path;
                    // Without a unique matching input, retain the ordinary object score.
                    const nullableFlags = ts.TypeFlags.Null | ts.TypeFlags.Undefined;
                    const nullish = value.isUnion() ? value.types.reduce((flags, part) => flags | (part.flags & nullableFlags), 0)
                        : value.flags & nullableFlags;
                    const present = nullish ? checker.getNonNullableType(value) : value;
                    const fits = !context.objectInputs.has(key) && checker.isTypeAssignableTo(present, checker.getNonPrimitiveType());
                    const broad = !!(present.flags & ts.TypeFlags.NonPrimitive);
                    const optionalAt = broad && decl && ts.isParameter(decl) && checker.isOptionalParameter(decl)
                        ? { signature, position: j } : undefined;
                    context.objectInputs.set(key, fits ? { broad, nullish, toxicity, optionalAt } : null);
                }
            }
            const result = sig.getReturnType();
            const field = context.field;
            if (field?.path === context.path && !context.input) {
                // A class's public methods sit under its synthetic prototype. Even
                // awaitable results can reach the general walk's depth limit there.
                const value = checker.getAwaitedType(result) ?? result;
                if (!context.unresolvedDependency(value) && this.isTopType(value, checker)) {
                    field.outputRisk = Math.max(field.outputRisk ?? 0, value.flags & ts.TypeFlags.Any ? 10 : 2);
                    field.opaqueReturn = true;
                }
            }
            walk(result, { ...context, path: sigPath + "()", optional: undefined });
        }

        if (type.flags & ts.TypeFlags.Object) {
            for (const prop of type.getProperties()) {
                const propDecl = prop.valueDeclaration || prop.declarations?.[0];
                if (this.declaredByLibrary(propDecl) || this.isPrivateMember(propDecl)) continue;
                // A class's `prototype` is typed as its instances with every type parameter set to `any`.
                const value = prop.flags & ts.SymbolFlags.Prototype
                    ? checker.getDeclaredTypeOfSymbol(type.symbol) : typeOf(prop, propDecl);
                const name = prop.getName();
                const path = /^[\w$]+$/.test(name)
                    ? (context.path ? context.path + "." + name : name)
                    : context.path + "[" + JSON.stringify(name) + "]";
                const member: ContractMember = { path, branch: context.branch, typeStr: checker.typeToString(value, propDecl), toxicity: 0, optionalUnknown: 0 };
                if (!context.input && !context.unresolvedDependency(value)) {
                    if (value.flags & ts.TypeFlags.Any) member.outputRisk = 10;
                    else if (value.flags & ts.TypeFlags.Unknown) member.outputRisk = 2;
                }
                member.toxicity = walk(value, { ...context, path, field: member, optional: prop.flags & ts.SymbolFlags.Optional ? member : context.optional });
                const key = context.branch ? JSON.stringify([context.branch, path]) : path;
                const prior = context.members.get(key);
                if (prior) {
                    // Untagged arms can still share a path. Their credits must sum just as the contract score does.
                    if (prior.toxicity && !member.toxicity) member.typeStr = prior.typeStr;
                    member.toxicity += prior.toxicity;
                    member.optionalUnknown += prior.optionalUnknown;
                    member.outputRisk = Math.max(prior.outputRisk ?? 0, member.outputRisk ?? 0);
                    member.opaqueReturn ||= prior.opaqueReturn;
                }
                context.members.set(key, member);
            }
            for (const info of checker.getIndexInfosOfType(type)) {
                if (!this.declaredByLibrary(info.declaration)) walk(info.type);
            }
            if (isReference(type)) walkArguments(checker.getTypeArguments(type), this.libraryDefaults(type.target.symbol, checker));
        }

        if (type.isUnion()) {
            const hasVariants = type.types.filter(sub => sub.flags & ts.TypeFlags.Object).length > 1;
            for (const sub of type.types) {
                const branch = hasVariants && this.unionBranch(sub, checker, context);
                walk(sub, branch ? { ...context, branch } : context);
            }
        } else if (type.isIntersection()) {
            for (const sub of type.types) {
                if (!(sub.flags & ts.TypeFlags.NonPrimitive) && !this.isEmptyObjectType(sub, checker)) walk(sub);
            }
        }

        // A project alias expands to the members, indices or reference arguments
        // above. Its source arguments can be erased (e.g. { [K in keyof T]: boolean }).
        // Library aliases have already been checked separately.
        return score;
    }

    /** A branch's required literal fields identify it across edits and union reordering. */
    private unionBranch(type: ts.Type, checker: ts.TypeChecker, context: ContractWalk): string | undefined {
        if (!(type.flags & ts.TypeFlags.Object)) return;
        const tags: string[] = [];
        for (const prop of type.getProperties()) {
            const decl = prop.valueDeclaration ?? prop.declarations?.[0];
            if (!decl || prop.flags & ts.SymbolFlags.Optional || this.declaredByLibrary(decl) || this.isPrivateMember(decl)) continue;
            const value = checker.getTypeOfSymbolAtLocation(prop, decl);
            if (value.flags & ts.TypeFlags.Literal) tags.push(JSON.stringify([prop.name, checker.typeToString(value)]));
        }
        return tags.length ? JSON.stringify([context.branch, context.path, tags.sort()]) : undefined;
    }

    /** Declared by the standard library or by an external package (node_modules). */
    private declaredByLibrary(decl: ts.Declaration | undefined): boolean {
        const program = this.builderProgram?.getProgram();
        if (!decl || !program) return false;
        const sf = decl.getSourceFile();
        return program.isSourceFileDefaultLibrary(sf) || program.isSourceFileFromExternalLibrary(sf);
    }

    /** Declared by TypeScript's own lib files (the global Object and Function). */
    private declaredByStandardLibrary(symbol: ts.Symbol): boolean {
        const program = this.builderProgram?.getProgram();
        const decl = symbol.declarations?.[0];
        return !!program && !!decl && program.isSourceFileDefaultLibrary(decl.getSourceFile());
    }

    /** By position, the defaults of a library declaration's type parameters; none for the project's own code. */
    private libraryDefaults(symbol: ts.Symbol | undefined, checker: ts.TypeChecker): Array<ts.Type | undefined> {
        const decl = symbol?.declarations?.[0];
        if (!decl || !this.declaredByLibrary(decl)) return [];
        const params = ts.isInterfaceDeclaration(decl) || ts.isClassDeclaration(decl) || ts.isTypeAliasDeclaration(decl)
            ? decl.typeParameters ?? [] : [];
        return params.map(param => checker.getDefaultFromTypeParameter(checker.getTypeAtLocation(param)));
    }

    /** A `private` or `#private` class member: not part of the contract. */
    private isPrivateMember(decl: ts.Declaration | undefined): boolean {
        if (!decl) return false;
        if ((ts.getCombinedModifierFlags(decl) & ts.ModifierFlags.Private) !== 0) return true;
        const name = ts.getNameOfDeclaration(decl);
        return name !== undefined && ts.isPrivateIdentifier(name);
    }

    /**
     * `{}` under any name: an object type with no member, signature or index
     * signature (`{}`, `Pick<T, never>`). Named interfaces and class instances
     * can deliberately serve as markers.
     */
    private isEmptyObjectType(type: ts.Type, checker: ts.TypeChecker): boolean {
        if (!isObjectType(type)) return false;
        const declared = isReference(type) ? type.target : type;
        // A library can publish an empty marker interface. A mapped type such as
        // Pick<User, never> is instantiated with the edit's own arguments.
        if (!type.aliasTypeArguments?.length && this.declaredByLibrary((type.aliasSymbol ?? declared.symbol)?.declarations?.[0])) return false;
        return (declared.objectFlags & ts.ObjectFlags.ClassOrInterface) === 0
            && type.getProperties().length === 0
            && type.getCallSignatures().length === 0
            && type.getConstructSignatures().length === 0
            && checker.getIndexInfosOfType(type).length === 0;
    }

    /**
     * A type every value but null and undefined fits, so it tells the caller
     * nothing: any, unknown, object, {} under any name, Object, Function, and an
     * object of top-type index signatures only (`Record<string, unknown>`). A
     * library's own index signature (Express's ParsedQs) is the library's choice.
     */
    private isTopType(type: ts.Type, checker: ts.TypeChecker): boolean {
        const top = ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.NonPrimitive;
        if (type.flags & top) return true;
        if (!(type.flags & ts.TypeFlags.Object)) return false;
        const name = type.symbol?.name;
        if ((name === "Object" || name === "Function") && this.declaredByStandardLibrary(type.symbol)) return true;
        if (this.isEmptyObjectType(type, checker)) return true;
        if (type.getProperties().length > 0 || type.getCallSignatures().length > 0 || type.getConstructSignatures().length > 0) return false;
        const indices = checker.getIndexInfosOfType(type);
        return indices.length > 0 && indices.every(info => !this.declaredByLibrary(info.declaration)
            && ((info.type.flags & top) !== 0 || this.isEmptyObjectType(info.type, checker)));
    }

    /**
     * An export that tells its callers nothing: a value typed with a top type,
     * or a function one of whose own signatures returns one (awaited:
     * `Promise<unknown>`). A type predicate returns boolean, and an `unknown`
     * parameter is an input to narrow: neither counts.
     */
    private isOpaqueExport(exp: ts.Symbol, type: ts.Type, checker: ts.TypeChecker, context: ContractWalk): boolean {
        if (!(exp.flags & (ts.SymbolFlags.Function | ts.SymbolFlags.Variable)) &&
            !(exp.valueDeclaration && ts.isExportAssignment(exp.valueDeclaration))) return false;
        const signatures = type.getCallSignatures();
        if (signatures.length === 0) return !context.unresolvedDependency(type) && this.isTopType(type, checker);
        return signatures.some(sig => {
            if (this.declaredByLibrary(sig.getDeclaration())) return false;
            const result = checker.getAwaitedType(sig.getReturnType()) ?? sig.getReturnType();
            return !context.unresolvedDependency(result) && this.isTopType(result, checker);
        });
    }

    async extractCanonicalTypes(files: ReadonlySet<string>, program = this.builderProgram?.getProgram()): Promise<Map<string, Map<string, PreEditContract>>> {
        const contracts = new Map<string, Map<string, PreEditContract>>();
        if (!program) return contracts;

        const checker = program.getTypeChecker();

        for (const posixPath of files) {
            if (this.implicitJsMode && /\.(?:jsx?|mjs|cjs)$/i.test(posixPath)) continue;
            const sf = program.getSourceFile(posixPath);
            if (!sf) continue;

            const fileSymbol = checker.getSymbolAtLocation(sf);
            if (!fileSymbol || !fileSymbol.exports) continue;

            // TS displays its error sentinel as "any" too. Only that sentinel can
            // be discounted on a fresh clone. JSON.parse and real anys still count.
            let missing: boolean | undefined;
            const unresolvedDependency = (value: ts.Type): boolean => isErrorType(value)
                && (missing ??= dependenciesMissing(posixPath, this.projectRoot));
            const fileContracts = new Map<string, PreEditContract>();
            const exports = checker.getExportsOfModule(fileSymbol);

            for (const exp of exports) {
                const decl = exp.valueDeclaration || exp.declarations?.[0];
                if (!decl || decl.getSourceFile().fileName !== posixPath) continue;

                const target = exp.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(exp) : exp;
                let type: ts.Type;
                if (target.flags & (ts.SymbolFlags.TypeAlias | ts.SymbolFlags.Interface)) {
                    type = checker.getDeclaredTypeOfSymbol(target);
                } else {
                    type = checker.getTypeOfSymbolAtLocation(target, decl);
                }

                const members = new Map<string, ContractMember>();
                const objectInputs: NonNullable<PreEditContract["objectInputs"]> = new Map();
                const inputArity = new Map<string, number>();
                const context: ContractWalk = { members, objectInputs, inputArity, path: "", input: false, unresolvedDependency };
                const { total: toxicity, hard: hardToxicity } = this.getToxicityScoreFromType(type, checker, context);
                const isUntyped = (type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) !== 0 && !unresolvedDependency(type);
                const opaque = this.isOpaqueExport(target, type, checker, context)
                    || [...members.values()].some(member => member.opaqueReturn);

                let typeStr = checker.typeToString(type, undefined, ts.TypeFormatFlags.UseFullyQualifiedType);
                const cleanType = typeStr.replace(/\s+/g, " ");
                const safeType = cleanType.length > 150 ? cleanType.substring(0, 147) + "..." : cleanType;

                fileContracts.set(exp.getName(), { typeStr: safeType, members, objectInputs, inputArity, toxicity, hardToxicity, isUntyped, opaque });
            }
            if (fileContracts.size > 0) contracts.set(posixPath, fileContracts);
        }
        return contracts;
    }

    /**
     * The contracts an edit weakened, all refused (audit 2026-12-04 M1; no bypass
     * since 2026-12-05). An existing export: its toxicity grew, it became
     * `any`/`unknown`, or it became opaque (a top type as its value or result:
     * `object`, `{}`, `Record<string, unknown>`). A new export, also in a new
     * file: when it holds `any` or `Function` or is opaque, so a rename cannot
     * dodge the check; an `unknown` it takes as input is the safe choice.
     */
    public computeTypeRegressions(
        preContracts: Map<string, Map<string, PreEditContract>>,
        postContracts: Map<string, Map<string, PreEditContract>>
    ): TypeRegression[] {
        // A Flow file has none: TypeScript takes its `mixed`, and its exact objects, for any.
        const program = this.builderProgram?.getProgram();
        postContracts = new Map([...postContracts].filter(([file]) => !isFlowFile(program?.getSourceFile(file))));
        const regressions: TypeRegression[] = [];
        const flagNew = (filePath: string, symbol: string, newData: PreEditContract, oldType: string): void => {
            if (newData.hardToxicity > 0 || newData.opaque) regressions.push({ filePath, symbol, oldType, newType: newData.typeStr });
        };

        for (const [filePath, preSymbols] of preContracts.entries()) {
            const postSymbols = postContracts.get(filePath);
            if (!postSymbols) continue;

            for (const [symbol, oldData] of preSymbols.entries()) {
                const newData = postSymbols.get(symbol);
                if (!newData) continue;
                // Removing an old any/unknown must not mask a different member's
                // loss of type, even when the export's aggregate score improved.
                let newlyUnsafe = newData.hardToxicity > oldData.hardToxicity ||
                    (newData.isUntyped && !oldData.isUntyped) || (newData.opaque && !oldData.opaque);
                if (!newlyUnsafe) for (const [name, member] of newData.members) {
                    if (!member.outputRisk) continue;
                    const before = oldData.members.get(name);
                    if ((before || member.opaqueReturn) && member.outputRisk > (before?.outputRisk ?? 0)) {
                        newlyUnsafe = true;
                        break;
                    }
                }
                if (!newlyUnsafe && newData.toxicity <= oldData.toxicity) continue;

                // If a discriminant itself changed, fall back to the old field path.
                // Only a branch we can match proves that its optional field is genuinely new.
                const oldFields = new Map<string, ContractMember>();
                const oldBranches = new Set<string>();
                for (const [key, member] of oldData.members) {
                    oldFields.set(member.path ?? key, member);
                    if (member.branch) oldBranches.add(member.branch);
                }
                const previousMember = (key: string, member: ContractMember): ContractMember | undefined =>
                    oldData.members.get(key) ?? (member.branch && oldBranches.has(member.branch) ? undefined : oldFields.get(member.path ?? key));
                let allowedIncrease = 0;
                for (const [key, input] of newData.objectInputs ?? []) {
                    const before = oldData.objectInputs?.get(key);
                    if (input?.broad && before && (before.nullish & ~input.nullish) === 0) {
                        allowedIncrease += Math.max(0, input.toxicity - before.toxicity);
                    } else if (input?.optionalAt && before === undefined) {
                        const oldArity = oldData.inputArity?.get(input.optionalAt.signature);
                        if (oldArity !== undefined && input.optionalAt.position >= oldArity) allowedIncrease += input.toxicity;
                    }
                }
                for (const [name, member] of newData.members) {
                    if (member.optionalUnknown && !previousMember(name, member)) allowedIncrease += member.optionalUnknown;
                }
                if (newlyUnsafe || newData.toxicity - allowedIncrease > oldData.toxicity) {
                    let oldType = oldData.typeStr;
                    let newType = newData.typeStr;
                    if (oldType === newType) {
                        for (const [name, member] of newData.members) {
                            const before = previousMember(name, member);
                            if (member.toxicity - (before ? 0 : member.optionalUnknown) <= (before?.toxicity ?? 0)
                                && (member.outputRisk ?? 0) <= (before?.outputRisk ?? 0)) continue;
                            oldType = `${member.path ?? name}: ${before?.typeStr ?? "(new member)"}`;
                            newType = `${member.path ?? name}: ${member.typeStr}`;
                            break;
                        }
                    }
                    regressions.push({ filePath, symbol, oldType, newType });
                }
            }

            for (const [symbol, newData] of postSymbols.entries()) {
                if (!preSymbols.has(symbol)) flagNew(filePath, symbol, newData, "(new export)");
            }
        }

        for (const [filePath, postSymbols] of postContracts.entries()) {
            if (preContracts.has(filePath)) continue;
            for (const [symbol, newData] of postSymbols.entries()) flagNew(filePath, symbol, newData, "(new file)");
        }

        return regressions;
    }

    /**
     * File mode checks the edited files and their direct importers. Taken before
     * and after an edit: the same declarations and program files mean no other
     * file can type-check differently. extractCanonicalTypes is not enough for
     * that: it prints `() => Totals` whatever a local `Totals` holds.
     * `withDeclarations: false` only looks for globals (declarations stay null).
     * null: no program yet.
     */
    public declarationSurface(files: ReadonlySet<string>, withDeclarations = true, allowMissing = false): DeclarationSurface | null {
        if (!this.builderProgram) return null;
        const program = this.builderProgram.getProgram();
        // Program.emit's 6th parameter, forceDtsEmit (public as LanguageService.getEmitOutput's
        // 3rd): emits the .d.ts in memory even under noEmit or without `declaration`.
        const emit: (
            targetSourceFile: ts.SourceFile,
            writeFile: ts.WriteFileCallback,
            cancellationToken: ts.CancellationToken | undefined,
            emitOnlyDtsFiles: boolean,
            customTransformers: ts.CustomTransformers | undefined,
            forceDtsEmit: boolean,
        ) => ts.EmitResult = program.emit.bind(program);

        let declarations: string | null = withDeclarations ? "" : null;
        let globalScope = false;
        const perFile = withDeclarations ? new Map<string, string | null>() : undefined;
        for (const file of [...files].sort()) {
            const sf = program.getSourceFile(file);
            if (!sf) {
                if (allowMissing) {
                    perFile?.set(file, "");
                } else {
                    perFile?.set(file, null);
                    declarations = null;
                }
                continue;
            }
            if (declaresGlobals(sf)) globalScope = true;
            if (declarations === null || sf.isDeclarationFile) {
                perFile?.set(file, null);
                declarations = null;
                continue;
            }
            let dts: string | undefined;
            try {
                const result = emit(sf, (name, text) => { if (/\.d\.[cm]?ts$/i.test(name)) dts = text; }, undefined, true, undefined, true);
                if (result.diagnostics.length > 0) dts = undefined;
            } catch {
                dts = undefined;
            }
            const normalizedDts = dts === undefined ? undefined : stripDtsComments(dts);
            perFile?.set(file, normalizedDts ?? null);
            declarations = normalizedDts === undefined ? null : `${declarations}// ${file}\n${normalizedDts}\n`;
        }
        const nonLibFiles = withDeclarations
            ? program.getSourceFiles().filter(sf => !program.isSourceFileDefaultLibrary(sf))
            : [];
        const sourceFileNames = nonLibFiles.map(sf => sf.fileName).sort();
        const anyGlobalInProgram = withDeclarations
            ? nonLibFiles.some(sf => !NODE_MODULES_PATH.test(sf.fileName) && declaresGlobals(sf))
            : undefined;
        return {
            declarations,
            programFiles: withDeclarations ? sourceFileNames.join("\n") : "",
            globalScope,
            perFile,
            programFileSet: withDeclarations ? new Set(sourceFileNames) : undefined,
            anyGlobalInProgram,
        };
    }

    /**
     * The program's files that import one of `targets` (absolute paths), resolved
     * as the compiler resolves them: tsconfig `paths`/`baseUrl`, `.js` → `.ts`,
     * `.mjs` → `.mts`, index files. repo-map's import graph only resolves
     * relative specifiers and "@/", so an importer through an alias was neither
     * checked with the edit nor counted, and the footer said "no importers".
     * Absolute POSIX paths; null: no program.
     */
    public importersOf(targets: ReadonlySet<string>): string[] | null {
        if (!this.builderProgram || targets.size === 0) return null;
        const program = this.builderProgram.getProgram();
        const options = program.getCompilerOptions();
        const key = (p: string): string => {
            const posix = this.toPosix(path.resolve(p));
            return ts.sys.useCaseSensitiveFileNames ? posix : posix.toLowerCase();
        };
        const wanted = new Set([...targets].map(key));
        const cache = ts.createModuleResolutionCache(
            this.projectRoot, f => (ts.sys.useCaseSensitiveFileNames ? f : f.toLowerCase()), options,
        );
        const importers: string[] = [];
        for (const sf of program.getSourceFiles()) {
            if (sf.isDeclarationFile || /[/\\]node_modules[/\\]/.test(sf.fileName) || wanted.has(key(sf.fileName))) continue;
            for (const spec of ts.preProcessFile(sf.text, true, true).importedFiles) {
                const resolved = ts.resolveModuleName(spec.fileName, sf.fileName, options, this.host, cache).resolvedModule;
                if (resolved && wanted.has(key(resolved.resolvedFileName))) {
                    importers.push(this.toPosix(path.resolve(sf.fileName)));
                    break;
                }
            }
        }
        return importers;
    }

    private otherConfigs?: OtherConfigScanner;

    /** Files that changed outside: one that nobody knew is new. What the other configs had looked up before one came or went does not hold. */
    public otherConfigsSaw(files: readonly string[], areNew = false): void {
        const isKnown = (file: string): boolean => this.builderProgram?.getProgram().getSourceFile(file) !== undefined || this.otherConfigs?.selects(file) === true;
        if (areNew || files.some(file => !ts.sys.fileExists(file) || !isKnown(file))) this.otherConfigs?.forgetFiles();
    }

    /**
     * The project's other tsconfigs that compile `targets` under stricter
     * options or hold their importers outside this program (audit 2026-12-03 F6).
     */
    public otherConfigImpact(targets: ReadonlySet<string>): OtherConfigImpact {
        const mainConfig = this.configFile ?? path.join(this.projectRoot, "__no_root_tsconfig__.json");
        this.otherConfigs ??= new OtherConfigScanner(this.projectRoot);
        const mainFiles = new Set<string>(this.configuredFileNames);
        for (const sf of this.builderProgram?.getProgram().getSourceFiles() ?? []) mainFiles.add(sf.fileName);
        return this.otherConfigs.impact(mainConfig, this.compilerOptions, mainFiles, targets);
    }

    /** Capture pre-edit semantic diagnostics on edited `.d.ts` files when `skipLibCheck` would hide them. */
    public captureDtsBaseline(dtsFiles: readonly string[]): void {
        this.dtsBaseline = new TsErrorBaseline(this.projectRoot);
        if (dtsFiles.length === 0 || !this.compilerOptions?.skipLibCheck || !this.builderProgram) return;
        const baseProg = this.builderProgram.getProgram();
        const checkProg = ts.createProgram(
            this.roots(),
            { ...this.compilerOptions, skipLibCheck: false, skipDefaultLibCheck: true },
            this.host,
            baseProg,
        );
        this.dtsBaseline = new TsErrorBaseline(this.projectRoot, checkProg);
        for (const file of dtsFiles) {
            const sf = checkProg.getSourceFile(file);
            if (!sf) continue;
            for (const diag of checkProg.getSemanticDiagnostics(sf)) {
                if (!isThirdPartyDiagnostic(diag)) this.dtsBaseline.add(diag);
            }
        }
    }

    private collectDtsNewDiagnostics(dtsFiles: readonly string[], program: ts.Program): ts.Diagnostic[] {
        if (dtsFiles.length === 0 || !this.compilerOptions?.skipLibCheck) return [];
        const checkProg = ts.createProgram(
            this.roots(),
            { ...this.compilerOptions, skipLibCheck: false, skipDefaultLibCheck: true },
            this.host,
            program,
        );
        const added = this.dtsBaseline.compare(checkProg);
        const out: ts.Diagnostic[] = [];
        for (const file of dtsFiles) {
            const sf = checkProg.getSourceFile(file);
            if (sf) out.push(...added(checkProg.getSemanticDiagnostics(sf).filter(d => !isThirdPartyDiagnostic(d))));
        }
        return out;
    }

    /**
     * The configs that answer for a file, when this program does not. The project's does for the files that it names, and the
     * nearest one that has them for the others. For a file that is of both, and has a new error here (`isBroken`), both.
     */
    private judgesFor(file: string, isBroken: boolean, brings: (config: string) => boolean): Judge[] {
        const { configFile } = this;
        if (!configFile) {
            const judge = this.judgeBelow(file, brings);
            return judge ? [judge] : [];
        }
        const isNamed = this.configs.isNamedBy(configFile, file);
        if (isNamed && !this.hasAllTypes) return [];
        const own = this.configs.configOf(file, this.projectRoot, brings), project: Judge = { file: configFile, governs: true };
        if (!own) return [];
        if (own.governs && this.isProject(own.file)) return this.hasAllTypes ? [project] : [];
        return isNamed && isBroken ? [project, own] : [own];
    }

    /**
     * The config that a file goes by when the project has none at its root, or when the file is of a separate Git checkout
     * (for instance an unindexed worktree), which never goes by one above it.
     */
    private judgeBelow(file: string, brings: (config: string) => boolean): Judge | undefined {
        const root = path.resolve(this.projectRoot);
        let top = this.implicitJsMode ? root : undefined;
        for (let dir = path.dirname(path.resolve(file)); path.relative(root, dir) !== "" && isInsidePath(root, dir); dir = path.dirname(dir)) {
            const marker = path.join(dir, ".git");
            if (ts.sys.fileExists(marker) || ts.sys.directoryExists(marker)) {
                top = dir;
                break;
            }
        }
        return top === undefined ? undefined : this.configs.configOf(file, top, brings);
    }

    /**
     * The config that is asked about a file besides this program. `undefined`: this program is enough. `null`: its config
     * forbids more, and nobody asks it while there is no error here.
     */
    private judgeBesides(file: string): Judge | null | undefined {
        // A config has too what its own files import. Nobody makes a program here to know it: the nearest one with files counts.
        const brings = (config: string): boolean => !this.isProject(config);
        if (!this.configFile) return this.judgeBelow(file, brings);
        const own = this.configs.configOf(file, this.projectRoot, brings)?.file;
        if (own === undefined || this.isProject(own)) return undefined;
        const isNew = this.config?.assumesNew || inNewPackages(new Set([file]), this.projectRoot).length > 0;
        const judge = isNew ? this.judgesFor(file, false, brings).find(one => one.file === own) : undefined;
        return judge ?? (this.forbidsMore(own) ? null : undefined);
    }

    /** Whether the config of a package can forbid what the one of the project lets through. */
    private forbidsMore(config: string): boolean {
        return checksDifferently(this.compilerOptions, this.configs.project(config).options);
    }

    /**
     * Whether nobody else has to be asked about an edit: its files were held to all that their own configs forbid, and `others`,
     * the configs that can find something in them or in who uses them, are the same ones.
     */
    public isAllAsked(edited: readonly string[], others: readonly string[]): boolean {
        const judges = edited.map(file => this.judgeBesides(file));
        return !judges.includes(null) && others.every(config => judges.some(judge => judge && path.relative(judge.file, config) === ""));
    }

    /** Whether a file that this program does not have is of the package of an edited one. Without a config at the root, the whole package is checked. */
    public isOfTheirPackage(file: string, edited: readonly string[]): boolean {
        const own = this.configFile ? undefined : this.judgeBesides(file)?.file;
        return own !== undefined && edited.some(one => this.judgeBesides(one)?.file === own);
    }

    /**
     * Those of some files that have an error now for the config of an edited one, when it forbids more than this program.
     * Without a config at the root nobody needs to ask: the whole package is checked.
     */
    public wrongInTheirPackage(edited: readonly string[], files: readonly string[]): ReadonlySet<string> {
        const asks = new Map<string, { judge: Judge; theirs: Set<string> }>(), wrong = new Set<string>();
        for (const file of this.configFile ? edited : []) {
            const judge = this.judgeBesides(file);
            if (judge && this.forbidsMore(judge.file)) asks.set(judge.file, { judge, theirs: new Set() });
        }
        for (const file of asks.size > 0 ? files : []) asks.get(this.judgeBesides(file)?.file ?? "")?.theirs.add(file);
        for (const { judge, theirs } of asks.values()) {
            if (theirs.size === 0) continue;
            const { now } = this.programsUnder(judge, theirs, new Map());
            for (const name of theirs) {
                const source = now.getSourceFile(name);
                if (!source || now.getSemanticDiagnostics(source).length > 0) wrong.add(name);
            }
        }
        return wrong;
    }

    /**
     * Whether an error says that a file is outside `rootDir`, or in no list, and the file is of a project that the config
     * references. These programs read its sources. TypeScript reads what it emits, and does not say it.
     */
    private isAboutReference(config: string | undefined, diag: ts.Diagnostic): boolean {
        const file = diag.code === 6059 || diag.code === 6307 ? /^File '(.+?)' is not (?:under|listed)/.exec(errorText(diag))?.[1] : undefined;
        return config !== undefined && file !== undefined && this.configs.isOfReference(path.resolve(config), file);
    }

    /** The options of a config that is asked about some files, and the ones that it has. */
    private configFor({ file, governs }: Judge): ProjectConfig {
        if (governs) return this.configs.project(file);
        const found = this.looseConfigs.get(file) ?? this.parseEffectiveConfig(file, false).parsed;
        this.looseConfigs.set(file, found);
        return found;
    }

    private isProject(config: string): boolean {
        return this.configFile !== undefined && path.relative(path.resolve(this.configFile), config) === "";
    }

    /** Whether a config has a file that it does not select, because its files import it. A file that the edit takes out was there before. */
    private brings(config: string, file: string, before: TextsBefore, read = this.withEdit()): boolean {
        const isProject = this.isProject(config), { fileNames } = this.configs.project(config);
        // One that imports it is enough then, though it can come through others.
        if (fileNames.length > MANY_FILES) return (this.importersOf(new Set([file])) ?? []).some(name => this.configs.selects(config, name));
        if (isProject) return this.filesOfProject(fileNames).has(fileKey(file));
        const { old, now } = this.programsUnder({ file: config, governs: true }, new Set(), before, read);
        return (read.fileExists(file) ? now : old).getSourceFile(file) !== undefined;
    }

    /** What the program of the project would have with only the files that its config selects. This one has the edited files besides. */
    private filesOfProject(selected: readonly string[]): ReadonlySet<string> {
        const { host, tsProgram } = this;
        return this.ofProject ??= new Set(ts.createProgram(selected, this.compilerOptions, {
            ...host, getSourceFile: (name, ...how) => shareable(tsProgram?.getSourceFile(name)) ?? host.getSourceFile(name, ...how),
        }).getSourceFiles().map(source => fileKey(source.fileName)));
    }

    /** Whether a file uses a global name, or a module, that only an installed package declares for everybody: `process`, "node:fs". */
    private usesInstalledGlobals(file: ts.SourceFile, program: ts.Program): boolean {
        const checker = program.getTypeChecker();
        const isInstalled = (from: ts.Declaration): boolean => {
            const source = from.getSourceFile();
            return program.isSourceFileFromExternalLibrary(source)
                && (!ts.isExternalModule(source) || !!ts.findAncestor(from, one => (one.flags & ts.NodeFlags.GlobalAugmentation) !== 0));
        };
        const visit = (node: ts.Node): boolean => {
            const said = ts.isIdentifier(node) || ts.isStringLiteral(node) ? checker.getSymbolAtLocation(node)?.declarations : undefined;
            return !!said?.length && said.every(isInstalled) || !!ts.forEachChild(node, visit);
        };
        return visit(file);
    }

    /**
     * The errors of an edit in the files of `evaluated`, those of each file as its own tsconfig gives them. This program has
     * the options of the project's, which are not for the files of others: with TypeScript 6 or 7, a package of a monorepo
     * that asks for the types of Node had `process` refused because the config of the root does not. `isRefused`: whether
     * the edit has an error already. Then only the configs of the edited files are asked, which takes a program for each.
     * `isHealed`: whether something was added to them for the errors that they had. It can be what their config forbids.
     */
    public errorsAsEachConfigSays(
        errors: NrekiStructuredError[], evaluated: ReadonlySet<string>, edited: ReadonlySet<string>, before: TextsBefore, isRefused: boolean, isHealed: boolean,
    ): NrekiStructuredError[] {
        const nameOf = (e: NrekiStructuredError): string => this.toPosix(path.resolve(this.projectRoot, e.file));
        const healed = isHealed ? [...edited].filter(name => evaluated.has(name)) : [];
        const { judges, judged } = this.judgesOf(new Set([...errors.map(nameOf), ...healed]), evaluated, edited, before);
        const out = errors.filter(e => !judged.has(nameOf(e)));
        for (const { judge, files } of judges) {
            if ((isRefused || out.length > 0) && ![...files].some(name => edited.has(name))) {
                out.push(...errors.filter(e => files.has(nameOf(e)) && !out.includes(e)));
                continue;
            }
            const { backend, old, now } = this.programsUnder(judge, files, before), baseline = new TsErrorBaseline(this.projectRoot, old);
            const errorsIn = (program: ts.Program): ts.Diagnostic[][] => program.getSourceFiles()
                .filter(sf => files.has(this.toPosix(sf.fileName)))
                .map(sf => [...program.getSyntacticDiagnostics(sf), ...program.getSemanticDiagnostics(sf)].filter(d => countsForEdit(d) && !this.isAboutReference(judge.file, d)));
            const found = errorsIn(now);
            if (found.flat().length === 0) continue; // none can be new
            for (const diag of errorsIn(old).flat()) baseline.add(diag);
            const added = found.flatMap(baseline.compare(now));
            const left = new MissingTypes(now, backend.host, this.projectRoot, baseline).without(added).map(d => this.toStructured(d));
            out.push(...withoutEnvironmentErrors(left, this.projectRoot)
                .filter(e => !out.some(one => one.file === e.file && one.line === e.line && one.column === e.column && one.code === e.code)));
        }
        return out;
    }

    /** The same with the exported types that it weakens in some files: `process.env` is `any` for a config without the types of Node. */
    public async regressionsAsEachConfigSays(regressions: TypeRegression[], edited: ReadonlySet<string>, before: TextsBefore): Promise<TypeRegression[]> {
        const { judges, judged } = this.judgesOf(new Set(regressions.map(r => r.filePath)), edited, edited, before);
        const out = regressions.filter(r => !judged.has(r.filePath));
        // From the last one that was asked for the errors: of many, only a few programs are kept.
        for (const { judge, files } of judges.reverse()) {
            const { backend, old, now } = this.programsUnder(judge, files, before);
            out.push(...backend.computeTypeRegressions(await backend.extractCanonicalTypes(files, old), await backend.extractCanonicalTypes(files, now))
                .filter(r => !out.some(one => one.filePath === r.filePath && one.symbol === r.symbol)));
        }
        return out;
    }

    /**
     * The configs to ask about the files that have a new error here (`broken`), and about others that can have one that this
     * program does not see, each with its files. In a file with an error, one can hide others. It can be of another config,
     * too, or use types that the one of the project does not ask for. The ones of the edited files go first.
     * Those of who imports them from other packages are not asked while there is no error: it would take a program for each.
     * In a project of TypeScript 5, neither are the ones of the edited files. Once one is asked, it is about all of its files.
     */
    private judgesOf(
        broken: ReadonlySet<string>, others: ReadonlySet<string>, edited: ReadonlySet<string>, before: TextsBefore,
    ): { judges: { judge: Judge; files: Set<string> }[]; judged: ReadonlySet<string> } {
        const judges: { judge: Judge; files: Set<string> }[] = [], judged = new Set<string>(), build = this.builderProgram;
        if (!build) return { judges, judged };
        const program = build.getProgram(), first = new Set([...broken, ...this.config?.assumesNew ? others : inNewPackages(others, this.projectRoot)]);
        const placeOf = (name: string): number => first.has(name) && edited.has(name) ? 0 : broken.has(name) ? 1 : 2;
        /** Without asking its config, that takes a while. The files of one in `.nuxt` are outside its folder. */
        const canBeOf = ({ judge: { file: config }, files }: { judge: Judge; files: ReadonlySet<string> }, name: string): boolean =>
            isInsidePath(path.dirname(config), name) || ![...files].some(file => isInsidePath(path.dirname(config), file));
        for (const name of [...new Set([...first, ...others])].sort((one, other) => placeOf(one) - placeOf(other))) {
            const source = program.getSourceFile(name);
            if (!source || placeOf(name) === 2 && !judges.some(one => canBeOf(one, name))) continue;
            let uses: boolean | undefined;
            const usesTypes = (): boolean => uses ??= this.usesInstalledGlobals(source, program);
            // The config of the project says nothing new of a file that is right here, unless this program has types that it does not ask for.
            const canTell = (config: string): boolean => broken.has(name) || !this.isProject(config) || this.hasAllTypes && usesTypes();
            // Without a config at the root, this program looks at plain JavaScript, which that of a package does not have to do.
            const asked = this.judgesFor(name, broken.has(name), config => canTell(config) && this.brings(config, name, before))
                .filter(judge => !this.implicitJsMode || checksTypes(this.configFor(judge).options, name, source.text));
            const isOfOther = ({ file, governs }: Judge): boolean => governs && (file !== this.configFile || usesTypes());
            if (!broken.has(name) && build.getSemanticDiagnostics(source).length === 0 && !asked.some(isOfOther)) continue;
            for (const judge of asked) {
                const known = judges.find(one => isSameJudge(one.judge, judge));
                if (!known && placeOf(name) === 2) continue;
                judged.add(name);
                if (known) known.files.add(name); else judges.push({ judge, files: new Set([name]) });
            }
        }
        return { judges, judged };
    }

    /** The files of a config that the edit makes: they are not in its folders yet. */
    private newFilesOf(config: string, edited: Iterable<string, void, void>): string[] {
        return [...edited].filter(name => !ts.sys.fileExists(name) && this.configs.selects(config, name));
    }

    /** What there is with the edit, that the host of this program reads. */
    private withEdit(): ReadHost {
        return {
            readFile: name => this.host.readFile(name), fileExists: name => this.host.fileExists(name),
            directoryExists: name => this.host.directoryExists?.(name) ?? ts.sys.directoryExists(name), hides: this.vfsAdapter?.hides,
        };
    }

    /** The program from before an edit and the one with it, under another config, to ask about some files besides its own. */
    private programsUnder(
        judge: Judge, asks: ReadonlySet<string>, before: TextsBefore, edit = this.withEdit(),
    ): { backend: TsCompilerWrapper; old: ts.Program; now: ts.Program } {
        const known = this.judges.find(one => isSameJudge(one.judge, judge)), asked = known?.asked, isDeclaration = /\.d\.[cm]?ts$/i;
        const isThere = (name: string): boolean => asked?.files.has(name) || !isDeclaration.test(name) && asked?.now.getSourceFile(name) !== undefined;
        if (known && asked && [...asks].every(isThere)) return { backend: known.backend, ...asked };
        const { file } = judge, base = path.dirname(file), files = new Set([...asked?.files ?? [], ...asks]), config = this.configFor(judge);
        const options: ts.CompilerOptions = {
            ...config.options, noEmit: true, incremental: false,
            ...([...files].some(name => isDeclaration.test(name)) ? { skipLibCheck: false, skipDefaultLibCheck: true } : {}),
        };
        const { backend } = known ?? { backend: this.backendOf() };
        // All of them, for what they declare for the others. Of a big config, those that only declare: the rest come in by their imports.
        const selected = config.fileNames.map(name => this.toPosix(path.resolve(base, name)));
        const roots = [...new Set([
            ...selected.length > MANY_FILES ? selected.filter(name => isDeclaration.test(name)) : selected,
            ...files, ...this.newFilesOf(file, before.keys()),
        ])];
        const read: ReadHost = { ...edit, readFile: name => this.installed.read(name, edit.readFile) };
        const keyOf = (name: string): string => ts.sys.useCaseSensitiveFileNames ? name : name.toLowerCase();
        const texts = new Map([...before].map(([name, text]) => [keyOf(name), text === undefined ? ts.sys.readFile(name) ?? null : text]));
        const old = backend.programUnder(base, options, roots, {
            ...read,
            readFile: name => {
                const text = texts.get(keyOf(name));
                return text === undefined ? read.readFile(name) : text ?? undefined;
            },
            fileExists: name => {
                const text = texts.get(keyOf(name));
                return text === undefined ? read.fileExists(name) : text !== null;
            },
        });
        // With another set of files or a new package.json, an import of one that did not change can be of another file: none is taken from before.
        const areSame = [...before.keys()].every(name => path.posix.basename(name) !== "package.json" && read.fileExists(name) === (texts.get(keyOf(name)) !== null));
        const now = backend.programUnder(base, options, roots, read, areSame ? old : undefined);
        backend.builderProgram = backend.buildOf(now);
        backend.releaseUnusedSourceFiles();
        // They are asked whether they have a file, for the errors of an edit, and again for the types that it weakens.
        this.judges = [{ judge, backend, asked: { files, old, now } }, ...this.judges.filter(one => one !== known)].slice(0, 8);
        return { backend, old, now };
    }

    /** One for the programs of another config. */
    private backendOf(): TsCompilerWrapper {
        const backend = new TsCompilerWrapper();
        backend.projectRoot = this.projectRoot;
        backend.installed = this.installed;
        backend.links = this.links;
        return backend;
    }

    /** A program with the options of another config, that reads the files through `read` and parses again only what changed. */
    private programUnder(folder: string, options: ts.CompilerOptions, roots: readonly string[], read: ReadHost, old?: ts.Program): ts.Program {
        this.compilerOptions = options;
        const files = this.links.follow(read, () => options.preserveSymlinks);
        this.compilerHost = createProjectHost(options, { ...ts.sys, getCurrentDirectory: () => folder, realpath: name => this.links.placeOf(name), ...files });
        this.installed.shareWith(this.compilerHost, options);
        if (files.hides) lookBehind(this.compilerHost, files.hides);
        countHidden(this.compilerHost);
        this.installSourceFileCache();
        return ts.createProgram(roots.filter(read.fileExists), options, this.host, old);
    }

    /**
     * Check the package of each edited file when no root config exists, or when it belongs to a separate Git checkout.
     * Without a config at the root, this program goes by nobody's rules: those files are judged here.
     */
    public async validateEnclosingSubconfigs(
        edits: ReadonlyArray<{ targetFile: string; proposedContent: string | null; baseContent?: string | null }>,
    ): Promise<PackageCheck> {
        const errors: NrekiStructuredError[] = [], regressions: TypeRegression[] = [], judged = new Set<string>();
        if (edits.length === 0) return { errors, regressions, judged };
        const norm = (p: string): string => {
            const posix = this.toPosix(path.resolve(p));
            return ts.sys.useCaseSensitiveFileNames ? posix : posix.toLowerCase();
        };
        const before = new Map<string, string | null>(), beforeOverlay = new Map<string, string | null>(), afterOverlay = new Map<string, string | null>();
        for (const edit of edits) {
            const abs = path.resolve(this.projectRoot, edit.targetFile);
            const pre = edit.baseContent !== undefined ? edit.baseContent : (ts.sys.readFile(abs) ?? null);
            before.set(this.toPosix(abs), pre);
            beforeOverlay.set(norm(abs), pre);
            afterOverlay.set(norm(abs), edit.proposedContent);
        }
        if (!this.builderProgram) this.lookAgain(afterOverlay); // without a program here, nobody did it for this edit

        const groups: { judge: Judge; targetSet: Set<string> }[] = [], after = this.overDisk(afterOverlay, norm);
        for (const abs of before.keys()) {
            if (!/\.(?:d\.[cm]?ts|[cm]?[jt]sx?)$/i.test(abs)) continue;
            const judge = this.judgeBelow(abs, config => this.brings(config, abs, before, after));
            if (!judge) continue;
            const known = groups.find(one => isSameJudge(one.judge, judge));
            if (known) known.targetSet.add(abs); else groups.push({ judge, targetSet: new Set([abs]) });
        }

        for (const { judge, targetSet } of groups) {
            const { file: cfgPath, governs } = judge, configDir = path.dirname(cfgPath), parsed = this.configFor(judge);
            if (![...targetSet].some(file => checksTypes(parsed.options, file, after.readFile(file) ?? ""))) continue;
            const hasEditedDts = [...targetSet].some(f => /\.d\.[cm]?ts$/i.test(f));
            const options: ts.CompilerOptions = {
                ...parsed.options,
                noEmit: true,
                incremental: false,
                ...(hasEditedDts && parsed.options.skipLibCheck ? { skipLibCheck: false, skipDefaultLibCheck: true } : {}),
            };
            const configured = [...parsed.fileNames.map(f => this.toPosix(path.resolve(configDir, f))), ...this.newFilesOf(cfgPath, before.keys())];
            const known = this.packages.find(one => isSameJudge(one.judge, judge)) ?? { judge, backend: this.backendOf() };
            this.packages = [known, ...this.packages.filter(one => one !== known)].slice(0, 2);
            const subWrapper = known.backend;
            const everyone = [...new Set([...configured, ...targetSet])];
            // One that it has because its files import it is not in its list, and TypeScript tells of it.
            const snapshot = (overlay: ReadonlyMap<string, string | null>, roots = governs ? configured : everyone) =>
                subWrapper.buildSubconfigSnapshot(configDir, options, roots, overlay, norm);
            let preBuilder = snapshot(beforeOverlay);
            // Until the edit imports it, it is not there: the errors that it has are old.
            if ([...targetSet].some(file => before.get(file) !== null && !preBuilder.getProgram().getSourceFile(file))) preBuilder = snapshot(beforeOverlay, everyone);
            const preContracts = await subWrapper.extractCanonicalTypes(targetSet);
            const preProg = preBuilder.getProgram();
            const baseline = new TsErrorBaseline(this.projectRoot, preProg);
            const targetKeys = new Set([...targetSet].map(norm));
            /** The whole package, or only the edited files when it is of others: its own are not checked with all the types. */
            const isAsked = (sf: ts.SourceFile, program: ts.Program): boolean => targetKeys.has(norm(sf.fileName))
                || governs && !(program.isSourceFileDefaultLibrary(sf) || NODE_MODULES_PATH.test(sf.fileName) || sf.isDeclarationFile && parsed.options.skipLibCheck);
            for (const sf of preProg.getSourceFiles().filter(one => isAsked(one, preProg))) {
                for (const d of [...preProg.getSyntacticDiagnostics(sf), ...preBuilder.getSemanticDiagnostics(sf)]) {
                    if (!isThirdPartyDiagnostic(d)) baseline.add(d);
                }
            }

            const postBuilder = snapshot(afterOverlay);
            const postProg = postBuilder.getProgram();
            for (const file of this.implicitJsMode ? [...governs ? configured : [], ...targetSet] : []) {
                if (checksTypes(parsed.options, file, postProg.getSourceFile(file)?.text ?? "")) judged.add(file);
            }
            const added = baseline.compare(postProg), left: ts.Diagnostic[] = [];
            for (const sf of postProg.getSourceFiles().filter(one => isAsked(one, postProg))) {
                left.push(...added([...postProg.getSyntacticDiagnostics(sf), ...postBuilder.getSemanticDiagnostics(sf)].filter(countsForEdit)));
            }
            // The sources of a project that it references are not checked with it.
            const own = left.filter(d => !this.isAboutReference(cfgPath, d) && !(d.file && this.configs.isOfReference(cfgPath, d.file.fileName)));
            errors.push(...new MissingTypes(postProg, subWrapper.host, this.projectRoot, baseline).without(own).map(d => this.toStructured(d)));

            const postContracts = await subWrapper.extractCanonicalTypes(targetSet);
            regressions.push(...subWrapper.computeTypeRegressions(preContracts, postContracts));
        }

        return { errors, regressions, judged };
    }

    /** The disk with some files as an edit has them: `null` for one that is not there. */
    private overDisk(overlay: ReadonlyMap<string, string | null>, norm: (file: string) => string): ReadHost {
        const directories = new Set<string>();
        for (const [file, text] of overlay) {
            if (text === null) continue;
            let dir = path.posix.dirname(file);
            while (!directories.has(dir)) {
                directories.add(dir);
                const parent = path.posix.dirname(dir);
                if (parent === dir) break;
                dir = parent;
            }
        }
        return {
            readFile: file => {
                const text = overlay.get(norm(file));
                return text === undefined ? this.installed.read(file, ts.sys.readFile) : text ?? undefined;
            },
            fileExists: file => {
                const text = overlay.get(norm(file));
                return text === undefined ? ts.sys.fileExists(file) : text !== null;
            },
            directoryExists: dir => directories.has(norm(dir)) || ts.sys.directoryExists(dir),
        };
    }

    /** Re-resolve imports from the current disk/overlay, while retaining unchanged ASTs and semantic diagnostics. */
    private buildSubconfigSnapshot(
        configDir: string, options: ts.CompilerOptions, roots: string[], overlay: ReadonlyMap<string, string | null>,
        norm: (file: string) => string,
    ): ts.EmitAndSemanticDiagnosticsBuilderProgram {
        const program = this.programUnder(configDir, options, roots.filter(f => overlay.get(norm(f)) !== null), this.overDisk(overlay, norm));
        const builder = this.buildOf(program, this.builderProgram);
        this.builderProgram = builder;
        while (builder.getSemanticDiagnosticsOfNextAffectedFile()) { /* refresh affected importers */ }
        this.releaseUnusedSourceFiles();
        return builder;
    }

    /** The config this program was built from, relative to the project (POSIX). */
    public validatedConfigName(): string | undefined {
        return this.configFile ? this.toPosix(path.relative(this.projectRoot, this.configFile)) : undefined;
    }

    /**
     * An outside change to this file can change compilerOptions or the root
     * files: any tsconfig/jsconfig by name (also an extends base, or a config
     * that does not exist yet), or the config this program was built from (A1).
     */
    public isConfigFile(posixPath: string): boolean {
        if (/^[jt]sconfig(?:\..+)?\.json$/i.test(path.posix.basename(posixPath))) return true;
        if (!this.configFile) return false;
        const config = this.toPosix(path.resolve(this.configFile));
        return ts.sys.useCaseSensitiveFileNames ? config === posixPath : config.toLowerCase() === posixPath.toLowerCase();
    }

    /** @internal Strangler Fig bridge */
    public _injectBuilderProgram(program: ts.EmitAndSemanticDiagnosticsBuilderProgram): void {
        this.builderProgram = program;
    }

    /** The first build goes on from what the last session saved. */
    public startFrom(saved: ts.EmitAndSemanticDiagnosticsBuilderProgram): void {
        this.savedBuilder = saved;
    }

    /** Whether some of the errors from before the edit are still the ones that another session saved. */
    public get hasSavedErrors(): boolean {
        return this.usesSavedErrors;
    }

    /** Whether a file of the program reads otherwise now. */
    public isBehind(posixPath: string): boolean {
        const known = this.tsProgram?.getSourceFile(posixPath);
        return known !== undefined && known.text !== this.host.readFile(posixPath);
    }

    /** Whether a file of the project names one that the program does not have. */
    public waitsFor(posixPath: string): boolean {
        const program = this.tsProgram, name = path.posix.basename(posixPath);
        return program !== undefined && !program.getSourceFile(posixPath)
            && program.getSourceFiles().some(sf => sf.text.includes(name) && !NODE_MODULES_PATH.test(sf.fileName));
    }

    /** Whether something besides `edited` changed since the errors from before the edit were noted. */
    public isBaselineOld(edited: ReadonlySet<string>): boolean {
        const program = this.tsProgram;
        return program !== undefined && this.baseline.isOld(program, edited);
    }

    // ─── Temporary Bridge Getters (Strangler Fig) ───
    // These exist ONLY so the kernel can access compiler state
    // for methods not yet migrated (captureBaseline, getFatalErrors,
    // extractCanonicalTypes, attemptAutoHealing, predictBlastRadius).
    // They will be DELETED when those methods move to the backend.

    get tsBuilder(): ts.EmitAndSemanticDiagnosticsBuilderProgram | undefined {
        return this.builderProgram;
    }

    get tsProgram(): ts.Program | undefined {
        return this.builderProgram?.getProgram();
    }

    get tsLanguageService(): ts.LanguageService | undefined {
        return this.language;
    }

    get isCorrupted(): boolean {
        return this.isStateCorrupted;
    }

    get baselineCount(): number {
        return this.baseline.size;
    }



    async getDiagnostics(
        filesToEvaluate: Set<string>,
        explicitlyEditedFiles?: Set<string>,
        mode?: string,
    ): Promise<NrekiStructuredError[]> {
        if (!this.builderProgram) return [];

        const editedFiles = explicitlyEditedFiles || filesToEvaluate;
        const currentMode = mode || "project";

        const fatalErrors: ts.Diagnostic[] = [];
        const program = this.builderProgram.getProgram();

        const errorThreshold = Math.min(500, 50 + (editedFiles.size * 20));
        const touchedEnvironment = Array.from(editedFiles).some(isEnvironmentFile);

        const added = this.baseline.compare(program), broughtOut = this.unreported.compare(program);
        /** A name that another script of the page may declare is a missing import once the file is a module. */
        const isMissingImport = (d: ts.Diagnostic): boolean =>
            d.file !== undefined && withoutSuggestion(d).code === 2304 && isModuleSource(d.file);
        /** The diagnostics of one file (or the global ones) the baseline does not account for. */
        const newDiagnostics = (diags: readonly ts.Diagnostic[]): ts.Diagnostic[] => {
            const left = added(diags.filter(d => (d.file !== undefined || touchedEnvironment) && countsForEdit(d) && !this.isAboutReference(this.configFile, d)));
            if (this.unreported.size === 0) return left;
            const news = new Set(broughtOut(left.filter(d => !isMissingImport(d))));
            return left.filter(d => news.has(d) || isMissingImport(d));
        };

        // Shield 1: Global diagnostics
        if (touchedEnvironment) {
            fatalErrors.push(...newDiagnostics([...program.getGlobalDiagnostics(), ...program.getOptionsDiagnostics()]));
        }

        // Shield 2: Syntactic + Semantic
        for (const posixPath of filesToEvaluate) {
            const sf = program.getSourceFile(posixPath);
            if (sf) {
                const diags: ts.Diagnostic[] = [];
                if (editedFiles.has(posixPath)) diags.push(...program.getSyntacticDiagnostics(sf));
                if (currentMode === "file" || currentMode === "hologram") {
                    for (const sd of program.getSemanticDiagnostics(sf)) {
                        if (this.keepSemanticDiagnostic(sd, sf)) diags.push(sd);
                    }
                }
                fatalErrors.push(...newDiagnostics(diags));
            }
        }

        // Shield 3: PROJECT mode cascade
        if (currentMode === "project") {
            const builder = this.builderProgram;
            let cascadeCount = 0;
            /** Takes the errors that the edit added to one file. Only once per file: an old error accounts for a single new one. */
            const judge = (diags: readonly ts.Diagnostic[]): void => {
                // Only errors the edit added: the first pass after boot visits
                // every file, and 71 errors already in the project used to trip
                // this limit on a valid edit (then "auto-healed" with no fix).
                for (const diag of newDiagnostics(diags.filter(d => this.keepSemanticDiagnostic(d)))) {
                    fatalErrors.push(diag);
                    if (diag.file && !editedFiles.has(this.toPosix(diag.file.fileName))) cascadeCount++;
                }
            };
            const judged = new Set<ts.SourceFile | ts.Program>();
            let nextAffected: ts.AffectedFileResult<readonly ts.Diagnostic[]>;
            while (cascadeCount <= errorThreshold && (nextAffected = builder.getSemanticDiagnosticsOfNextAffectedFile())) {
                judged.add(nextAffected.affected);
                judge(nextAffected.result);
            }
            // The affected files are not all the files that the edit can break. TypeScript forgets what it knew of the others
            // without naming them, and tsc then asks for every file: with isolatedModules or verbatimModuleSyntax it only
            // names the edited one, and in any project it leaves out who sees the change through a file whose own .d.ts
            // reads the same, or a file it checked in an edit that was refused. Where nothing changed it answers from memory.
            if (!judged.has(program)) {
                for (const sf of program.getSourceFiles()) {
                    if (cascadeCount > errorThreshold) break;
                    if (!judged.has(sf)) judge(builder.getSemanticDiagnostics(sf));
                }
            }
            if (cascadeCount > errorThreshold) {
                this.isStateCorrupted = true;
                // Include first 5 cascade errors so the LLM can diagnose the root cause
                const cascadeSample = fatalErrors
                    .filter(d => d.file && !editedFiles.has(this.toPosix(d.file.fileName)))
                    .slice(0, 5)
                    .map(d => this.toStructured(d));
                const sampleText = cascadeSample.length > 0
                    ? `\nSample: ${cascadeSample.map(e => `${e.file}:${e.line} ${e.code} ${e.message.slice(0, 80)}`).join(" | ")}`
                    : "";
                fatalErrors.push({
                    file: undefined,
                    start: undefined,
                    length: undefined,
                    category: ts.DiagnosticCategory.Error,
                    code: 9999,
                    messageText:
                        `Cascade exceeded threshold (${errorThreshold}). ` +
                        `${cascadeCount} errors in non-edited files. Edit rejected.${sampleText}`,
                });
            }
        }

        // Edited .d.ts files: checked even when skipLibCheck is true in tsconfig or implicit mode.
        const editedDts = Array.from(editedFiles).filter(f => /\.d\.[cm]?ts$/i.test(f));
        if (editedDts.length > 0 && this.compilerOptions?.skipLibCheck) {
            fatalErrors.push(...this.collectDtsNewDiagnostics(editedDts, program));
        }

        // Store raw diagnostics for attemptAutoHealing bridge (until Act 5)
        this.lastRawDiagnostics = fatalErrors;

        return new MissingTypes(program, this.host, this.projectRoot, this.baseline).without(fatalErrors).map(d => this.toStructured(d));
    }

    // Safe fix whitelist: only 100% structural fixes that don't mutate business logic.
    // REMOVED: fixClassDoesntImplementInheritedAbstractMember — inserts throw stubs
    // REMOVED: fixAddMissingMember — inserts throw stubs
    // Both generate `throw new Error("Method not implemented.")` which compiles
    // but crashes unconditionally at runtime. Better to return the error to the LLM.
    // REMOVED (NREKI-GAR-04): fixMissingProperties — fabricates values for missing
    // required fields (0, "", false, and `throw new Error("Function not implemented.")`
    // for methods): it compiles and silently changes business data.
    // The same TS action also offers to remove an override or widen an explicit
    // Promise<T> to Promise<T | void>. Only accept the two missing annotations.
    private static readonly SAFE_FIXES = new Set([
        "import",
        "fixMissingImport",
        "addVoidToPromise",
        "fixOverrideModifier",
    ]);

    async getAutoFixes(filePath: string, error: NrekiStructuredError): Promise<BackendFix[]> {
        if (!this.language) return [];

        // Find the matching raw diagnostic (need byte offsets for TS API)
        const errorCode = Number(error.code.replace("TS", ""));
        // FIX: Match by line+column too. Without this, duplicate error codes
        // (e.g., two TS2304 in the same file) always return the first diagnostic,
        // causing the healer to apply the wrong fix in an infinite micro-rollback loop.
        const rawDiag = this.lastRawDiagnostics.find(d => {
            if (!d.file || d.code !== errorCode || d.start === undefined || d.length === undefined) return false;
            const matchPath = this.toPosix(d.file.fileName) === filePath || this.toPosix(d.file.fileName).endsWith("/" + filePath);
            if (!matchPath) return false;
            const pos = ts.getLineAndCharacterOfPosition(d.file, d.start);
            return (pos.line + 1) === error.line && (pos.character + 1) === error.column;
        });

        if (!rawDiag || rawDiag.start === undefined || rawDiag.length === undefined || !rawDiag.file) {
            return [];
        }

        const posixPath = this.toPosix(rawDiag.file.fileName);
        const formatOptions = ts.getDefaultFormatCodeSettings();
        const preferences: ts.UserPreferences = {};

        const service = this.language, start = rawDiag.start, end = start + rawDiag.length;
        const fixesFor = (code: number): readonly ts.CodeFixAction[] | undefined => {
            try {
                return service.getCodeFixesAtPosition(posixPath, start, end, [code], formatOptions, preferences);
            } catch (err) {
                // The kernel has failed, and not a fix, when the service cannot read the texts of the edit (then this
                // fails again) or has an old text of the file.
                const known = service.getProgram()?.getSourceFile(posixPath);
                if (known && known.text !== this.host.readFile(posixPath)) throw err;
                // For one argument too many in a call to a union of functions, for instance, or in a file that the
                // service knows by the path of a link. The edit still has its errors to tell.
                logger.warn(`TypeScript failed while it looked for a fix of ${error.code} in ${filePath}: ${messageOf(err)}`);
                return undefined;
            }
        };
        // TypeScript looks for all the fixes of an error at once, and one that fails takes the import with it.
        const tsFixes = fixesFor(errorCode) ?? (IMPORT_AMONG_OTHERS.has(errorCode) ? fixesFor(IMPORT_ALONE) : undefined) ?? [];

        // NREKI-GAR-04: when several modules export the missing name (e.g. two
        // `parseConfig` in ./a and ./b), TS offers one import per module and
        // fixes[0] would pick one blindly — compiling fine while wiring the wrong
        // implementation. Only auto-import when the candidate module is unique.
        const importModules = new Set(
            tsFixes.filter(f => f.fixName === "import").map(f => importFixModule(f.description)),
        );
        const ambiguousImport = importModules.size > 1;

        const results: BackendFix[] = [];
        for (const fix of tsFixes) {
            if (!TsCompilerWrapper.SAFE_FIXES.has(fix.fixName)) continue;
            if (fix.fixName === "fixOverrideModifier" || fix.fixName === "addVoidToPromise") {
                const insert = fix.fixName === "fixOverrideModifier" ? "override" : "<void>";
                const [file] = fix.changes;
                if (fix.changes.length !== 1 || this.toPosix(file.fileName) !== posixPath ||
                    file.textChanges.length !== 1 || file.textChanges[0].span.length !== 0 ||
                    file.textChanges[0].newText.trim() !== insert) continue;
            }
            if (ambiguousImport && fix.fixName === "import") continue;

            results.push({
                description: fix.description,
                changes: fix.changes.map(change => ({
                    filePath: this.toPosix(change.fileName),
                    textChanges: change.textChanges.map(tc => ({
                        start: tc.span.start,
                        length: tc.span.length,
                        newText: tc.newText,
                    })),
                })),
            });
        }

        return results;
    }

    /**
     * The declaration of `symbolName` as the checker resolves it, ready to print:
     * `function f(a: number): string`, `const x: 5`, `interface I { … }`,
     * `type T = …`, `class C { … }`, `enum E { … }`.
     *
     * A symbol has a declared type only when it NAMES a type. Asking for the
     * declared type of a function or a const (as this did for every symbol)
     * answers the error type, printed as `any`: a false contract. Values are
     * resolved with getTypeOfSymbolAtLocation instead.
     */
    public getTypeShape(posixPath: string, symbolName: string, hologram = false): string | null {
        if (!this.builderProgram) throw new Error("TypeScript program unavailable.");
        let program = this.builderProgram.getProgram();
        // A package can use different paths or ambient declarations even when
        // the root also includes its files. Keep the edit's config caches intact.
        const configs = new ProjectConfigs();
        const inspect = (options: ts.CompilerOptions, roots: readonly string[], folder: string): ts.Program => {
            // The edit host deliberately hides sources and may serve shadow declarations.
            // Ask about the disk file, its real imports and the ambient roots in isolation.
            // Never unveil a file or replace the builder used for the next transaction.
            const host = createProjectHost(options, {
                ...ts.sys, getCurrentDirectory: () => folder,
                realpath: name => this.links.placeOf(name),
            });
            return ts.createProgram(roots, options, host);
        };
        let imported: ts.Program | undefined;
        const own = configs.configOf(posixPath, this.projectRoot, file => {
            if (this.isProject(file)) return program.getSourceFile(posixPath) !== undefined;
            const { options, fileNames } = configs.project(file);
            if (fileNames.length > MANY_FILES) {
                return (this.importersOf(new Set([posixPath])) ?? []).some(name => configs.selects(file, name));
            }
            const candidate = inspect(options, fileNames, path.dirname(file));
            if (candidate.getSourceFile(posixPath) === undefined) return false;
            imported = candidate;
            return true;
        });
        if (imported) {
            program = imported;
        } else if (own?.governs && this.isProject(own.file) === false) {
            const { options, fileNames } = configs.project(own.file);
            const roots = fileNames.length > MANY_FILES ? fileNames.filter(name => /\.d\.[cm]?ts$/i.test(name)) : fileNames;
            program = inspect(options, [...roots, posixPath], path.dirname(own.file));
        } else if (hologram) {
            program = inspect(this.compilerOptions, [...this.rootNames, posixPath], this.projectRoot);
        }
        const sourceFile = program.getSourceFile(posixPath);
        if (!sourceFile) throw new Error("File unavailable in the TypeScript program.");
        const checker = program.getTypeChecker();

        const unalias = (s: ts.Symbol): ts.Symbol =>
            s.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(s) : s;

        // Try exports first
        const fileSymbol = checker.getSymbolAtLocation(sourceFile);
        const exported = fileSymbol?.exports?.get(ts.escapeLeadingUnderscores(symbolName));
        if (exported) return this.describeSymbol(checker, unalias(exported), symbolName);

        // Fallback: top-level declarations that are not exported
        for (const node of sourceFile.statements) {
            const names: ts.Node[] = [];
            if (ts.isVariableStatement(node)) {
                for (const d of node.declarationList.declarations) names.push(d.name);
            } else if (
                (ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node) ||
                 ts.isClassDeclaration(node) || ts.isFunctionDeclaration(node) ||
                 ts.isEnumDeclaration(node) || ts.isModuleDeclaration(node)) && node.name
            ) {
                names.push(node.name);
            }
            for (const nameNode of names) {
                if (nameNode.getText(sourceFile) !== symbolName) continue;
                const sym = checker.getSymbolAtLocation(nameNode);
                if (sym) return this.describeSymbol(checker, unalias(sym), symbolName);
            }
        }

        return null;
    }

    /** Members shown for one class/interface before the list is cut (token bound). */
    private static readonly SHAPE_MEMBER_CAP = 60;

    private describeSymbol(checker: ts.TypeChecker, symbol: ts.Symbol, name: string): string | null {
        const F = ts.SymbolFlags;
        const full = ts.TypeFormatFlags.NoTruncation;
        const decl = symbol.valueDeclaration ?? symbol.declarations?.[0];
        if (!decl) return null;
        const typeParams = (d: ts.Declaration & { readonly typeParameters?: ts.NodeArray<ts.TypeParameterDeclaration> } | undefined): string => {
            const tps = d?.typeParameters;
            return tps && tps.length > 0 ? `<${tps.map(p => p.getText()).join(", ")}>` : "";
        };
        const typeDecl = (kind: ts.SyntaxKind): ts.Declaration | undefined =>
            symbol.declarations?.find(d => d.kind === kind);
        const parts: string[] = [];

        if (symbol.flags & F.Class) {
            const classDecl = typeDecl(ts.SyntaxKind.ClassDeclaration) ?? decl;
            const members = this.describeMembers(checker, checker.getDeclaredTypeOfSymbol(symbol), classDecl);
            const ctorType = checker.getTypeOfSymbolAtLocation(symbol, classDecl);
            for (const sig of ctorType.getConstructSignatures()) {
                members.push(checker.signatureToString(sig, classDecl, full, ts.SignatureKind.Construct));
            }
            for (const prop of ctorType.getProperties()) {
                if (prop.getName() === "prototype" || this.isHiddenMember(prop)) continue;
                members.push(`static ${this.describeMember(checker, prop, classDecl)}`);
            }
            parts.push(`class ${name}${typeParams(classDecl)} ${this.braces(members)}`);
        } else if (symbol.flags & F.Interface) {
            const ifaceDecl = typeDecl(ts.SyntaxKind.InterfaceDeclaration) ?? decl;
            const members = this.describeMembers(checker, checker.getDeclaredTypeOfSymbol(symbol), ifaceDecl);
            parts.push(`interface ${name}${typeParams(ifaceDecl)} ${this.braces(members)}`);
        }
        if (symbol.flags & F.TypeAlias) {
            const aliasDecl = typeDecl(ts.SyntaxKind.TypeAliasDeclaration);
            const shape = checker.typeToString(checker.getDeclaredTypeOfSymbol(symbol), undefined,
                full | ts.TypeFormatFlags.InTypeAlias);
            parts.push(`type ${name}${typeParams(aliasDecl)} = ${shape}`);
        }
        if (symbol.flags & F.Enum) {
            const members: string[] = [];
            symbol.exports?.forEach((member) => {
                const d = member.valueDeclaration;
                const value = d && ts.isEnumMember(d) ? checker.getConstantValue(d) : undefined;
                members.push(value === undefined ? member.getName() : `${member.getName()} = ${JSON.stringify(value)}`);
            });
            const keyword = symbol.flags & F.ConstEnum ? "const enum" : "enum";
            parts.push(`${keyword} ${name} { ${members.join(", ")} }`);
        }
        if (symbol.flags & F.Function) {
            const signatures = checker.getTypeOfSymbolAtLocation(symbol, decl).getCallSignatures();
            for (const sig of signatures) {
                parts.push(`function ${name}${checker.signatureToString(sig, decl, full, ts.SignatureKind.Call)}`);
            }
        }
        if (symbol.flags & F.Variable) {
            const varDecl = typeDecl(ts.SyntaxKind.VariableDeclaration) ?? decl;
            const list = varDecl.parent;
            const keyword = ts.isVariableDeclarationList(list)
                ? (list.flags & ts.NodeFlags.Const ? "const" : list.flags & ts.NodeFlags.Let ? "let" : "var")
                : "const";
            const type = checker.getTypeOfSymbolAtLocation(symbol, varDecl);
            parts.push(`${keyword} ${name}: ${checker.typeToString(type, varDecl, full)}`);
        }
        if (parts.length === 0 && symbol.flags & (F.ValueModule | F.NamespaceModule)) {
            const names = checker.getExportsOfModule(symbol).map(e => e.getName());
            parts.push(`namespace ${name} ${this.braces(names)}`);
        }
        return parts.length > 0 ? parts.join("\n") : null;
    }

    private braces(members: string[]): string {
        const cap = TsCompilerWrapper.SHAPE_MEMBER_CAP;
        const shown = members.length > cap
            ? [...members.slice(0, cap), `/* +${members.length - cap} more */`]
            : members;
        return shown.length > 0 ? `{ ${shown.join("; ")}; }` : "{}";
    }

    /** Private/protected members are not part of the shape a consumer can use. */
    private isHiddenMember(member: ts.Symbol): boolean {
        const d = member.valueDeclaration ?? member.declarations?.[0];
        if (!d) return false;
        if (ts.isPrivateIdentifier(nameOf(d) ?? d)) return true;
        return (ts.getCombinedModifierFlags(d) & (ts.ModifierFlags.Private | ts.ModifierFlags.Protected)) !== 0;
    }

    private describeMember(checker: ts.TypeChecker, member: ts.Symbol, location: ts.Node): string {
        const full = ts.TypeFormatFlags.NoTruncation;
        const d = member.valueDeclaration ?? member.declarations?.[0];
        const type = checker.getTypeOfSymbolAtLocation(member, d ?? location);
        const optional = member.flags & ts.SymbolFlags.Optional ? "?" : "";
        if (member.flags & ts.SymbolFlags.Method) {
            const sigs = type.getCallSignatures();
            if (sigs.length > 0) {
                return sigs
                    .map(sig => `${member.getName()}${optional}${checker.signatureToString(sig, location, full, ts.SignatureKind.Call)}`)
                    .join("; ");
            }
        }
        const readonly = d && (ts.getCombinedModifierFlags(d) & ts.ModifierFlags.Readonly) ? "readonly " : "";
        return `${readonly}${member.getName()}${optional}: ${checker.typeToString(type, location, full)}`;
    }

    /** Properties, methods, call/construct and index signatures of an object type. */
    private describeMembers(checker: ts.TypeChecker, type: ts.Type, location: ts.Node): string[] {
        const full = ts.TypeFormatFlags.NoTruncation;
        const out: string[] = [];
        for (const prop of checker.getPropertiesOfType(type)) {
            if (!this.isHiddenMember(prop)) out.push(this.describeMember(checker, prop, location));
        }
        for (const sig of type.getCallSignatures()) {
            out.push(checker.signatureToString(sig, location, full, ts.SignatureKind.Call));
        }
        for (const sig of type.getConstructSignatures()) {
            out.push(`new ${checker.signatureToString(sig, location, full, ts.SignatureKind.Construct)}`);
        }
        for (const info of checker.getIndexInfosOfType(type)) {
            const key = checker.typeToString(info.keyType, location, full);
            out.push(`${info.isReadonly ? "readonly " : ""}[key: ${key}]: ${checker.typeToString(info.type, location, full)}`);
        }
        return out;
    }
}
