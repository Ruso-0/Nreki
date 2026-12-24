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
import * as crypto from "crypto";
import picomatch from "picomatch";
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

/** The name a declaration gives its scope ("Class", "method", "CONFIG"), or null. */
function declarationName(node: ts.Node): string | null {
    const name = (node as ts.NamedDeclaration).name;
    if (!name || !(ts.isIdentifier(name) || ts.isPrivateIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name))) return null;
    return ts.isFunctionLike(node) || ts.isClassLike(node) || ts.isVariableDeclaration(node)
        || ts.isPropertyDeclaration(node) || ts.isPropertyAssignment(node) || ts.isInterfaceDeclaration(node)
        || ts.isTypeAliasDeclaration(node) || ts.isEnumDeclaration(node) || ts.isModuleDeclaration(node)
        ? name.text : null;
}

/** A function or class value with no name of its own: arrow functions, function and class expressions, constructors, static blocks, computed-name methods. */
function isAnonymousScope(node: ts.Node): boolean {
    if (ts.isArrowFunction(node) || ts.isConstructorDeclaration(node) || ts.isClassStaticBlockDeclaration(node)) return true;
    if (ts.isFunctionExpression(node) || ts.isClassExpression(node) || ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) {
        return node.name === undefined;
    }
    return (ts.isMethodDeclaration(node) || ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node))
        && declarationName(node) === null;
}

/**
 * How an anonymous scope is told from its siblings: `it("lists")`, `then()`,
 * `[1]` (array element), `onClick`, `default`, `constructor`. null when the
 * declaration holding it names it (`const f = () => …`, `{ key: () => … }`).
 * `ancestors` ends with its parent (syntactic diagnostics come from files the
 * binder may not have given parent pointers yet).
 */
function anonymousLabel(node: ts.Node, ancestors: readonly ts.Node[], sf: ts.SourceFile): string | null {
    if (ts.isConstructorDeclaration(node)) return "constructor";
    if (ts.isClassStaticBlockDeclaration(node)) return "static";
    if (ts.isMethodDeclaration(node) || ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node)) {
        return `[${node.name.getText(sf).slice(0, 60)}]`;
    }
    if (ts.canHaveModifiers(node) && (ts.getModifiers(node) ?? []).some(m => m.kind === ts.SyntaxKind.DefaultKeyword)) return "default";
    let child: ts.Node = node;
    let i = ancestors.length - 1;
    // Look through (…), `as T`, `satisfies T`, `<T>x`, `x!`.
    while (i >= 0 && (ts.isParenthesizedExpression(ancestors[i]) || ts.isAsExpression(ancestors[i]) || ts.isSatisfiesExpression(ancestors[i])
        || ts.isTypeAssertionExpression(ancestors[i]) || ts.isNonNullExpression(ancestors[i]))) {
        child = ancestors[i--];
    }
    const parent = ancestors[i];
    if (!parent) return "fn";
    if (declarationName(parent) !== null) return null;
    if (ts.isExportAssignment(parent)) return "default";
    if (ts.isCallExpression(parent) || ts.isNewExpression(parent)) {
        const args = parent.arguments ?? [];
        if (!args.some(a => a === child)) return "fn"; // the callee: an IIFE
        const callee = ts.isPropertyAccessExpression(parent.expression) ? parent.expression.name.text
            : ts.isIdentifier(parent.expression) ? parent.expression.text : "call";
        const first = args[0];
        const tag = first && first !== child && (ts.isStringLiteral(first) || ts.isNoSubstitutionTemplateLiteral(first))
            ? JSON.stringify(first.text.slice(0, 60)) : "";
        return `${callee}(${tag})`;
    }
    if (ts.isArrayLiteralExpression(parent)) return `[${parent.elements.findIndex(e => e === child)}]`;
    if (ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken && parent.right === child) {
        return ts.isPropertyAccessExpression(parent.left) ? parent.left.name.text
            : ts.isIdentifier(parent.left) ? parent.left.text : "fn";
    }
    const attribute = ancestors[i - 1];
    if (ts.isJsxExpression(parent) && attribute && ts.isJsxAttribute(attribute)) return attribute.name.getText(sf);
    return "fn";
}

/** What a position belongs to, for the error baseline (see baselineEntry). */
interface DiagnosticSite {
    /** "Class.method", "CONFIG", "handlers.[1]#1.count", `describe("api")#1.it("lists")#1`. */
    owners: string;
    /**
     * The same chain without what an insertion shifts (`#k`, an array index):
     * "handlers.[].count", `describe("api").it("lists")`. A test's name stays:
     * the body of `it("adds")` moved into `it("subtracts")` is a new error.
     */
    shape: string;
    /** Source of the innermost anonymous scope in `owners`, or null. */
    anonymousText: string | null;
}

/**
 * "Class.method", "fn", "CONFIG": the declarations that hold a position. A
 * baseline error is tied to its declaration, not to its line (lines move with
 * every edit above them). Keyed by file + code + message only, fixing an old
 * error in one function and adding the same one in another function of the
 * file kept the count, and the new error was accepted.
 *
 * Anonymous scopes (callbacks, array elements) count too, as their label and
 * place among same-label siblings of their scope: two callbacks of a
 * `handlers` array that each declared `count` both read "handlers.count", and
 * moving an error from the first to the second was accepted (audit of 0d48ca4).
 */
function diagnosticSite(sf: ts.SourceFile, pos: number): DiagnosticSite {
    const owners: string[] = [];
    const shape: string[] = [];
    let anonymousText: string | null = null;
    const ancestors: ts.Node[] = [];
    /** Anonymous scopes of each label seen before `pos` in the current scope. */
    let before = new Map<string, number>();
    const countBefore = (node: ts.Node): void => {
        if (isAnonymousScope(node)) {
            const label = anonymousLabel(node, ancestors, sf);
            if (label !== null) before.set(label, (before.get(label) ?? 0) + 1);
            return;
        }
        if (declarationName(node) !== null) return; // a scope of its own
        ancestors.push(node);
        ts.forEachChild(node, countBefore);
        ancestors.pop();
    };
    let node: ts.Node = sf;
    for (;;) {
        ancestors.push(node);
        // The child holding `pos`; the ones before it are counted on the way.
        const next = ts.forEachChild(node, (child): ts.Node | undefined => {
            if (child.end <= pos) { countBefore(child); return undefined; }
            return pos >= child.pos ? child : undefined;
        });
        if (!next) break;
        const name = declarationName(next);
        if (name !== null) {
            owners.push(name);
            shape.push(name);
            before = new Map();
        } else if (isAnonymousScope(next)) {
            const label = anonymousLabel(next, ancestors, sf);
            if (label !== null) {
                owners.push(`${label}#${(before.get(label) ?? 0) + 1}`);
                shape.push(/^\[\d+\]$/.test(label) ? "[]" : label);
                anonymousText = sf.text.slice(next.getStart(sf), next.end);
            }
            before = new Map();
        }
        node = next;
    }
    return { owners: owners.join("."), shape: shape.join("."), anonymousText };
}

/** Member names of lib.dom's concrete element and event interfaces, by lib.dom's source file (programs share it). */
const domMembersOf = new WeakMap<ts.SourceFile, ReadonlySet<string>>();

/** One error of the baseline, findable by either key (see getDiagnostics). */
interface BaselineEntry {
    /** File, owner chain (anonymous scopes by label and place), code, message. */
    fine: string;
    /** File, shape (owner chain minus what an insertion shifts), code, message and the innermost anonymous scope's source; null outside one. */
    content: string | null;
}

/** A script's top-level declarations are global; `declare global` and `declare module "x"` reach files that never import this one. */
function declaresGlobals(sf: ts.SourceFile): boolean {
    if (!ts.isExternalModule(sf)) return true;
    return sf.statements.some(s => ts.isModuleDeclaration(s)
        && ((s.flags & ts.NodeFlags.GlobalAugmentation) !== 0 || ts.isStringLiteral(s.name)));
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
import { dependenciesMissing } from "../missing-dependencies.js";
import { escapeRegExp } from "../../utils/imports.js";
import { toPosix as toPosixUtil } from "../../utils/to-posix.js";
import { isFlowSource } from "../../utils/syntax-second-opinion.js";
import { logger } from "../../utils/logger.js";
import { OtherConfigScanner, type OtherConfigImpact } from "../other-configs.js";

/** An unresolved symbol has the Any flag too, but isn't the type of JSON.parse or an explicit any. */
function isErrorType(value: ts.Type): boolean {
    return !!(value.flags & ts.TypeFlags.Any) && "intrinsicName" in value && value.intrinsicName === "error";
}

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
    const files = new Set([...proposed.keys()].filter(file => /\.(?:d\.[cm]?ts|[cm]?ts|tsx)$/i.test(file)).map(toPosixUtil));
    if (!files.size) return null;
    const backend = new TsCompilerWrapper();
    backend.projectRoot = toPosixUtil(path.resolve(projectRoot));
    backend.initConfig(projectRoot);
    const subEdits = [...proposed.entries()].map(([targetFile, proposedContent]) => ({
        targetFile,
        proposedContent,
        baseContent: original.get(targetFile) ?? null,
    }));
    const sub = await backend.validateEnclosingSubconfigs(subEdits);
    if (sub.errors.length > 0) {
        return `NREKI: ${sub.errors.map(e => `${e.file}:${e.line}:${e.column} ${e.code} - ${e.message}`).join("; ")}`;
    }
    if (sub.regressions.length > 0) {
        return "NREKI: edit weakens exported type safety for " + sub.regressions.map(describeContractChange).join("\n");
    }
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
        const host = ts.createIncrementalCompilerHost(options, {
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
            preDtsErrors.add(`TS${d.code}|${ts.flattenDiagnosticMessageText(d.messageText, "\n")}`);
        }
    }
    const postProg = buildProgram(proposed);
    backend._injectBuilderProgram(postProg);
    for (const dts of dtsFiles) {
        const sf = postProg.getProgram().getSourceFile(dts);
        if (!sf) continue;
        for (const d of [...postProg.getProgram().getSyntacticDiagnostics(sf), ...postProg.getProgram().getSemanticDiagnostics(sf)]) {
            const key = `TS${d.code}|${ts.flattenDiagnosticMessageText(d.messageText, "\n")}`;
            if (!preDtsErrors.has(key)) {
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

export class TsCompilerWrapper {
    readonly name = "TypeScript-Strada";

    readonly capabilities: BackendCapabilities = {
        supportsAutoHealing: true,
        supportsTTRD: true,
    };

    // ─── Compiler State (owned by backend, referenced by kernel) ───
    public compilerOptions!: ts.CompilerOptions;
    public rootNames!: Set<string>;
    public tsBuildInfoPath!: string;
    /** Files the tsconfig itself selects (include/files minus exclude), for honest coverage claims. */
    private configuredFileNames = new Set<string>();
    private configFile: string | undefined;
    private configBase: string | undefined;
    /** Reuse the active package's parsed sources and diagnostics. Switching packages releases it. */
    private activeSubconfig?: { path: string; backend: TsCompilerWrapper };
    public implicitJsMode = false;
    public projectRoot = "";
    private dtsBaseline = { byFine: new Map<string, BaselineEntry[]>(), byContent: new Map<string, BaselineEntry[]>() };

    // ─── Compiler Infrastructure (owned by backend, referenced by kernel) ───
    public host!: ts.CompilerHost;
    public originalReadFile!: (fileName: string) => string | undefined;
    public originalFileExists!: (fileName: string) => boolean;
    public documentRegistry!: ts.DocumentRegistry;
    public languageService!: ts.LanguageService;

    // ─── Stored from createCompilerInfra for recovery paths ───
    private vfsAdapter?: VfsAdapter;

    // ─── Compiler Lifecycle (moved from kernel) ───
    private builderProgram?: ts.EmitAndSemanticDiagnosticsBuilderProgram;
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
    /** The errors before the edit, by each of their keys (see BaselineEntry). */
    private baseline = { byFine: new Map<string, BaselineEntry[]>(), byContent: new Map<string, BaselineEntry[]>(), size: 0 };
    private lastRawDiagnostics: ts.Diagnostic[] = [];

    // POSIX normalization — delegates to shared utility
    private toPosix(p: string): string { return toPosixUtil(p); }

    // Pre-compiled regexes for baselineEntry (avoids 3 RegExp per diagnostic)
    private rootRegex?: RegExp;
    private nativeRootRegex?: RegExp;
    private nativePosixRegex?: RegExp;

    /**
     * Read tsconfig.json and initialize compilerOptions + rootNames.
     * Extracted from NrekiKernel.initConfig().
     *
     * Called by kernel.boot() and kernel.rollbackAll().
     * The kernel copies references after this call.
     */
    private parseEffectiveConfig(configPath: string): { effectiveConfig: string; configDir: string; parsed: ts.ParsedCommandLine } {
        let effectiveConfig = configPath;
        const configDir = path.resolve(path.dirname(configPath));
        let parsed = ts.parseJsonConfigFileContent(
            ts.readConfigFile(configPath, ts.sys.readFile).config, ts.sys, configDir, undefined, configPath,
        );
        if (parsed.fileNames.length === 0 && (parsed.projectReferences?.length ?? 0) > 0) {
            const normDir = (d: string): string => {
                const p = this.toPosix(path.resolve(d));
                return ts.sys.useCaseSensitiveFileNames ? p : p.toLowerCase();
            };
            const rootDirKey = normDir(configDir);
            const isAuxConfig = (name: string): boolean =>
                /\.(?:node|test|tests|spec|specs|vitest|jest|cypress|playwright|e2e|storybook|eslint)\./i.test(name);
            const isPrimaryApp = (name: string): boolean =>
                /\.(?:app|web|client|src|browser|dom)\./i.test(name);
            const candidates: Array<{ file: string; parsed: ts.ParsedCommandLine; tier: number }> = [];
            for (const ref of parsed.projectReferences!) {
                const refFile = path.resolve(ts.resolveProjectReferencePath(ref));
                if (normDir(path.dirname(refFile)) !== rootDirKey || !ts.sys.fileExists(refFile)) continue;
                const base = path.basename(refFile);
                if (isAuxConfig(base)) continue;
                const refRaw = ts.readConfigFile(refFile, ts.sys.readFile);
                if (refRaw.error) continue;
                const refParsed = ts.parseJsonConfigFileContent(refRaw.config, ts.sys, configDir, undefined, refFile);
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
        this.compilerOptions = parsed.options;
        this.rootNames = new Set(
            parsed.fileNames.map((f) => this.toPosix(path.resolve(configDir, f)))
        );
        this.configFile = effectiveConfig;
        this.configBase = configDir; // same base parseJsonConfigFileContent used above
        this.configuredFileNames = new Set(this.rootNames);
        this.compilerOptions.tsBuildInfoFile = this.tsBuildInfoPath;
        this.compilerOptions.incremental = true;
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
        if (!this.configFile || !this.configBase) return false;
        if (ts.sys.fileExists(posixPath)) {
            try {
                const parsed = ts.parseJsonConfigFileContent(
                    ts.readConfigFile(this.configFile, ts.sys.readFile).config, ts.sys, this.configBase, undefined, this.configFile,
                );
                this.configuredFileNames = new Set(
                    parsed.fileNames.map((f) => this.toPosix(path.resolve(this.configBase!, f))),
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
        try {
            const candidatePosix = this.toPosix(path.resolve(posixPath));
            const candidateKey = normKey(candidatePosix);
            const configBase = this.configBase;
            const virtualHost: ts.ParseConfigHost = {
                useCaseSensitiveFileNames: ts.sys.useCaseSensitiveFileNames,
                readFile: (filePath: string) => ts.sys.readFile(filePath),
                fileExists: (filePath: string) => {
                    if (normKey(this.toPosix(path.resolve(filePath))) === candidateKey) return true;
                    return ts.sys.fileExists(filePath);
                },
                readDirectory: (rootDir, extensions, excludes, includes) => {
                    if (extensions.length > 0 && !extensions.some(ext => candidateKey.endsWith(ext.toLowerCase()))) {
                        return [];
                    }
                    const rootKey = normKey(this.toPosix(path.resolve(rootDir))).replace(/\/+$/, "");
                    const relCandidate = path.posix.relative(rootKey, candidateKey);
                    if (!relCandidate || path.posix.isAbsolute(relCandidate)) return [];
                    const matchesSpec = (spec: string): boolean => {
                        const rawTrimmed = spec.replace(/[\\/]+$/, "");
                        const resolvedKey = normKey(this.toPosix(path.resolve(rootDir, rawTrimmed || ".")));
                        const relSpec = path.posix.relative(rootKey, resolvedKey);
                        const lastSeg = path.posix.basename(relSpec);
                        const isDirPattern = /[\\/]$/.test(spec)
                            || relSpec === ""
                            || (!lastSeg.includes("*") && !lastSeg.includes("?") && !/\.[^.]+$/.test(lastSeg));
                        const pattern = relSpec === ""
                            ? "**/*"
                            : isDirPattern
                                ? `${relSpec}/**/*`
                                : relSpec;
                        return picomatch.isMatch(relCandidate, pattern, { dot: false });
                    };
                    if (!includes.some(matchesSpec)) return [];
                    if ((excludes ?? []).some(matchesSpec)) return [];
                    return [candidatePosix];
                },
            };
            const raw = ts.readConfigFile(this.configFile, ts.sys.readFile);
            if (raw.error) return false;
            const parsed = ts.parseJsonConfigFileContent(raw.config, virtualHost, configBase, undefined, this.configFile);
            return parsed.fileNames.some(f => normKey(this.toPosix(path.resolve(configBase, f))) === candidateKey);
        } catch {
            return false;
        }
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
        this.vfsAdapter = vfsAdapter;

        // Create base host from TS, pinned to projectRoot (never process.cwd(), which M5 switches).
        this.host = ts.createIncrementalCompilerHost(this.compilerOptions, {
            ...ts.sys,
            getCurrentDirectory: () => projectRoot,
        });

        // Disk fallbacks for the kernel's VFS closures. Straight from ts.sys, NOT
        // from the host: createIncrementalCompilerHost is built for ONE
        // compilation and caches every fileExists() answer and the text of every
        // .json file for its whole life. In this long-lived server a module
        // created after a failed import stayed "missing" (TS2307 until restart)
        // and a JSON module stayed at its first content after being edited.
        this.originalReadFile = (fileName: string) => ts.sys.readFile(fileName);
        this.originalFileExists = (fileName: string) => ts.sys.fileExists(fileName);

        // Override with VfsAdapter (kernel's eyes)
        this.host.readFile = (fileName: string): string | undefined => {
            // .tsbuildinfo bypasses VFS — it's infrastructure
            if (fileName.endsWith(".tsbuildinfo")) {
                return this.originalReadFile.call(this.host, fileName);
            }
            return vfsAdapter.readFile(fileName);
        };

        this.host.fileExists = (fileName: string): boolean => {
            return vfsAdapter.fileExists(fileName);
        };

        // Patch 7 (v10.6.1): ts.CompilerHost doesn't declare getModifiedTime
        // (it's on ts.ModuleResolutionHost). Type-explicit cast via local alias
        // replaces `as any`.
        type CompilerHostWithMtime = ts.CompilerHost & {
            getModifiedTime?: (fileName: string) => Date;
        };
        (this.host as CompilerHostWithMtime).getModifiedTime = (fileName: string): Date => {
            return vfsAdapter.getModifiedTime(fileName);
        };

        this.host.directoryExists = (dirName: string): boolean => {
            return vfsAdapter.directoryExists(dirName);
        };

        this.installSourceFileCache();

        // DocumentRegistry
        this.documentRegistry = ts.createDocumentRegistry(
            ts.sys.useCaseSensitiveFileNames,
            projectRoot,
        );

        // LanguageService
        this.languageService = ts.createLanguageService({
            getCompilationSettings: () => this.compilerOptions,
            getScriptFileNames: () => Array.from(this.rootNames),
            getScriptVersion: (fileName: string) => vfsAdapter.getScriptVersion(fileName),
            getScriptSnapshot: (fileName: string) => vfsAdapter.getScriptSnapshot(fileName),
            getCurrentDirectory: () => projectRoot,
            getDefaultLibFileName: (options: ts.CompilerOptions) => ts.getDefaultLibFilePath(options),
            fileExists: this.host.fileExists,
            readFile: this.host.readFile,
            directoryExists: this.host.directoryExists,
            readDirectory: ts.sys.readDirectory,
        }, this.documentRegistry);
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
     * Used by updateProgram() during recovery (recreate after corruption).
     * Extracted from NrekiKernel.createLSHost().
     */
    public createLSHost(): ts.LanguageServiceHost {
        if (!this.vfsAdapter) {
            throw new Error("[NREKI] Cannot create LSHost: VfsAdapter not initialized. Call createCompilerInfra first.");
        }
        return {
            getCompilationSettings: () => this.compilerOptions,
            getScriptFileNames: () => Array.from(this.rootNames),
            getScriptVersion: (fileName: string) => this.vfsAdapter!.getScriptVersion(fileName),
            getScriptSnapshot: (fileName: string) => this.vfsAdapter!.getScriptSnapshot(fileName),
            getCurrentDirectory: () => this.projectRoot,
            getDefaultLibFileName: (options: ts.CompilerOptions) => ts.getDefaultLibFilePath(options),
            fileExists: this.host.fileExists,
            readFile: this.host.readFile,
            directoryExists: this.host.directoryExists,
            readDirectory: ts.sys.readDirectory,
        };
    }

    /**
     * Rebuild the incremental TypeScript program.
     * Handles corruption recovery (recreate DocumentRegistry + LanguageService)
     * and periodic GC (kill builder every N edits).
     *
     * Extracted from NrekiKernel.updateProgram().
     */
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

    public updateProgram(): void {
        if (this.implicitJsMode) {
            const hasTsRoot = Array.from(this.rootNames).some(f => /\.(?:d\.ts|d\.mts|d\.cts|tsx?|mts|cts)$/i.test(f));
            this.ensureImplicitTsTypes(hasTsRoot);
        }
        if (this.isStateCorrupted) {
            logger.warn("Purging builder and LanguageService after early exit. Warm rebuild ~2-5s.");
            this.builderProgram = undefined;

            this.documentRegistry = ts.createDocumentRegistry(
                ts.sys.useCaseSensitiveFileNames,
                this.projectRoot
            );
            this.languageService = ts.createLanguageService(this.createLSHost(), this.documentRegistry);
            // A full rebuild trusts nothing parsed before the corruption.
            this.sourceFiles.clear();

            this.isStateCorrupted = false;
        } else if (++this.editCount >= this.gcThreshold) {
            this.builderProgram = undefined;
            this.editCount = 0;
        }
        this.builderProgram = ts.createEmitAndSemanticDiagnosticsBuilderProgram(
            Array.from(this.rootNames), this.compilerOptions, this.host,
            this.builderProgram // undefined after purge = fresh rebuild with cached files
        );
        this.releaseUnusedSourceFiles();
    }

    /**
     * Release cached AST data for files that have been mutated.
     * mutatedFiles is owned by the kernel — passed as parameter.
     *
     * Extracted from NrekiKernel.releaseMutatedDocuments().
     */
    public releaseMutatedDocuments(mutatedFiles: Set<string>): void {
        if (!this.documentRegistry || mutatedFiles.size === 0) return;

        const registryKey = this.documentRegistry.getKeyForCompilationSettings(
            this.compilerOptions
        );

        for (const file of mutatedFiles) {
            try {
                const scriptKind =
                    file.endsWith(".tsx") ? ts.ScriptKind.TSX :
                    file.endsWith(".jsx") ? ts.ScriptKind.JSX :
                    file.endsWith(".js") || file.endsWith(".mjs") || file.endsWith(".cjs") ? ts.ScriptKind.JS :
                    ts.ScriptKind.TS;
                this.documentRegistry.releaseDocumentWithKey(
                    file as ts.Path,
                    registryKey,
                    scriptKind,
                    undefined,
                );
            } catch { /* Best effort: version may already be released */ }
        }
        mutatedFiles.clear();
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

    private baselineEntry(diag: ts.Diagnostic): BaselineEntry {
        const file = diag.file
            ? this.toPosix(path.resolve(this.projectRoot, diag.file.fileName))
            : "GLOBAL";
        let msg = ts.flattenDiagnosticMessageText(diag.messageText, "\n");
        // FIX: Use pre-compiled regexes instead of creating 3 new RegExp per diagnostic.
        if (!this.rootRegex) {
            const nativeRoot = path.resolve(this.projectRoot);
            const nativePosix = nativeRoot.replace(/\\/g, "/");
            this.rootRegex = new RegExp(escapeRegExp(this.projectRoot), "ig");
            this.nativeRootRegex = new RegExp(escapeRegExp(nativeRoot), "ig");
            this.nativePosixRegex = new RegExp(escapeRegExp(nativePosix), "ig");
        }
        msg = msg.replace(this.rootRegex, "<ROOT>");
        msg = msg.replace(this.nativeRootRegex!, "<ROOT>");
        msg = msg.replace(this.nativePosixRegex!, "<ROOT>");
        const site = diag.file && diag.start !== undefined ? diagnosticSite(diag.file, diag.start) : null;
        const hash = (s: string): string => crypto.createHash("sha256").update(s).digest("hex");
        const tail = `TS${diag.code}|${msg}`;
        return {
            fine: hash(`${file}|${site?.owners ?? ""}|${tail}`),
            content: site && site.anonymousText !== null ? hash(`${file}|${site.shape}|${tail}|${site.anonymousText}`) : null,
        };
    }

    /** The installation can deprive a callback of its contextual type. It cannot
     * justify dropping unrelated untyped parameters, even in the same file. */
    private lostCallbackContext(diag: ts.Diagnostic, program: ts.Program): boolean {
        if ((diag.code !== 7006 && diag.code !== 7031) || !diag.file || diag.start === undefined) return false;
        const pos = diag.start;
        const checker = program.getTypeChecker();
        let node: ts.Node | undefined = diag.file;
        let unresolved = false;
        while (node) {
            // A local declaration starts its own context. A callback inside that
            // declaration can in turn get its parameter types from a missing API.
            if (ts.isFunctionDeclaration(node) || ts.isVariableDeclaration(node)) unresolved = false;
            const source = ts.isCallExpression(node) || ts.isNewExpression(node) ? node.expression
                : ts.isVariableDeclaration(node) || ts.isPropertyDeclaration(node) ? node.type : undefined;
            if (source && isErrorType(checker.getTypeAtLocation(source))) unresolved = true;
            node = ts.forEachChild(node, child => child.pos <= pos && pos < child.end ? child : undefined);
        }
        return unresolved && dependenciesMissing(diag.file.fileName, this.projectRoot);
    }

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
        const baseline = { byFine: new Map<string, BaselineEntry[]>(), byContent: new Map<string, BaselineEntry[]>(), size: 0 };
        this.baseline = baseline;
        if (!this.builderProgram) return;
        const program = this.builderProgram.getProgram();
        const add = (map: Map<string, BaselineEntry[]>, key: string, entry: BaselineEntry): void => {
            const list = map.get(key);
            if (list) list.push(entry); else map.set(key, [entry]);
        };
        const processDiag = (diag: ts.Diagnostic) => {
            const entry = this.baselineEntry(diag);
            add(baseline.byFine, entry.fine, entry);
            if (entry.content !== null) add(baseline.byContent, entry.content, entry);
            baseline.size++;
        };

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
        const builder = this.builderProgram;
        if (mode === "project") while (builder.getSemanticDiagnosticsOfNextAffectedFile()) { /* drain */ }
        const semanticOf = (sf: ts.SourceFile): readonly ts.Diagnostic[] =>
            mode === "project" ? builder.getSemanticDiagnostics(sf) : program.getSemanticDiagnostics(sf);

        for (const sf of filesToScan) {
            for (const diag of program.getSyntacticDiagnostics(sf)) processDiag(diag);
            for (const diag of semanticOf(sf)) {
                if (this.keepSemanticDiagnostic(diag, sf)) processDiag(diag);
            }
        }
        // getDiagnostics checks both kinds when an environment file is edited: an
        // options error that was already there must not count as the edit's.
        for (const diag of program.getGlobalDiagnostics()) processDiag(diag);
        for (const diag of program.getOptionsDiagnostics()) processDiag(diag);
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
            if ((type as ts.ObjectType).objectFlags & ts.ObjectFlags.Reference) {
                const ref = type as ts.TypeReference;
                walkArguments(checker.getTypeArguments(ref), this.libraryDefaults(ref.target.symbol, checker));
            }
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
        if (!(type.flags & ts.TypeFlags.Object)) return false;
        const objectType = type as ts.ObjectType;
        const declared = objectType.objectFlags & ts.ObjectFlags.Reference ? (type as ts.TypeReference).target : objectType;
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

    async extractCanonicalTypes(files: Set<string>): Promise<Map<string, Map<string, PreEditContract>>> {
        const contracts = new Map<string, Map<string, PreEditContract>>();
        if (!this.builderProgram) return contracts;

        const program = this.builderProgram.getProgram();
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
        const emit = program.emit.bind(program) as (
            targetSourceFile: ts.SourceFile,
            writeFile: ts.WriteFileCallback,
            cancellationToken: ts.CancellationToken | undefined,
            emitOnlyDtsFiles: boolean,
            customTransformers: ts.CustomTransformers | undefined,
            forceDtsEmit: boolean,
        ) => ts.EmitResult;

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
        const byFine = new Map<string, BaselineEntry[]>();
        const byContent = new Map<string, BaselineEntry[]>();
        this.dtsBaseline = { byFine, byContent };
        if (dtsFiles.length === 0 || !this.compilerOptions?.skipLibCheck || !this.builderProgram) return;
        const baseProg = this.builderProgram.getProgram();
        const checkProg = ts.createProgram(
            Array.from(this.rootNames),
            { ...this.compilerOptions, skipLibCheck: false, skipDefaultLibCheck: true },
            this.host,
            baseProg,
        );
        const add = (map: Map<string, BaselineEntry[]>, key: string, entry: BaselineEntry): void => {
            const list = map.get(key);
            if (list) list.push(entry); else map.set(key, [entry]);
        };
        for (const file of dtsFiles) {
            const sf = checkProg.getSourceFile(file);
            if (!sf) continue;
            for (const diag of checkProg.getSemanticDiagnostics(sf)) {
                if (isThirdPartyDiagnostic(diag)) continue;
                const entry = this.baselineEntry(diag);
                add(byFine, entry.fine, entry);
                if (entry.content !== null) add(byContent, entry.content, entry);
            }
        }
    }

    private collectDtsNewDiagnostics(dtsFiles: readonly string[], program: ts.Program): ts.Diagnostic[] {
        if (dtsFiles.length === 0 || !this.compilerOptions?.skipLibCheck) return [];
        const checkProg = ts.createProgram(
            Array.from(this.rootNames),
            { ...this.compilerOptions, skipLibCheck: false, skipDefaultLibCheck: true },
            this.host,
            program,
        );
        const used = new Set<BaselineEntry>();
        const free = (list: BaselineEntry[] | undefined): BaselineEntry | undefined => list?.find(b => !used.has(b));
        const take = (hit: BaselineEntry | undefined): boolean => {
            if (hit) used.add(hit);
            return hit !== undefined;
        };
        const out: ts.Diagnostic[] = [];
        for (const file of dtsFiles) {
            const sf = checkProg.getSourceFile(file);
            if (!sf) continue;
            for (const diag of checkProg.getSemanticDiagnostics(sf)) {
                if (isThirdPartyDiagnostic(diag)) continue;
                const entry = this.baselineEntry(diag);
                if (entry.content !== null && take(free(this.dtsBaseline.byContent.get(entry.content)))) continue;
                if (take(free(this.dtsBaseline.byFine.get(entry.fine)))) continue;
                out.push(diag);
            }
        }
        return out;
    }

    /**
     * Check the nearest subproject when no root config exists, or when a file
     * belongs to a separate Git checkout (for instance an unindexed worktree).
     * Never inherit a subproject above that checkout for this extra check.
     */
    public async validateEnclosingSubconfigs(
        edits: ReadonlyArray<{ targetFile: string; proposedContent: string | null; baseContent?: string | null }>,
    ): Promise<{ errors: NrekiStructuredError[]; regressions: TypeRegression[] }> {
        if (edits.length === 0) return { errors: [], regressions: [] };
        const norm = (p: string): string => {
            const posix = this.toPosix(path.resolve(p));
            return ts.sys.useCaseSensitiveFileNames ? posix : posix.toLowerCase();
        };
        const rootAbs = path.resolve(this.projectRoot);
        const rootKey = norm(rootAbs);

        const findSubconfig = (absTarget: string): string | null => {
            let dir = path.dirname(absTarget);
            let nearest: string | null = null;
            while (norm(dir) !== rootKey && norm(dir).startsWith(rootKey + "/")) {
                if (!nearest) {
                    const tsFile = path.join(dir, "tsconfig.json");
                    const jsFile = path.join(dir, "jsconfig.json");
                    if (ts.sys.fileExists(tsFile)) nearest = tsFile;
                    else if (ts.sys.fileExists(jsFile)) nearest = jsFile;
                    if (nearest && this.implicitJsMode) return nearest;
                }
                const marker = path.join(dir, ".git");
                if (ts.sys.fileExists(marker) || ts.sys.directoryExists(marker)) return nearest;
                const parent = path.dirname(dir);
                if (parent === dir) break;
                dir = parent;
            }
            return null;
        };

        const byConfig = new Map<string, Set<string>>();
        for (const edit of edits) {
            const abs = path.resolve(this.projectRoot, edit.targetFile);
            if (!/\.(?:d\.[cm]?ts|[cm]?[jt]sx?)$/i.test(abs)) continue;
            const cfg = findSubconfig(abs);
            if (!cfg) continue;
            let group = byConfig.get(cfg);
            if (!group) { group = new Set(); byConfig.set(cfg, group); }
            group.add(this.toPosix(abs));
        }
        if (byConfig.size === 0) return { errors: [], regressions: [] };

        const beforeOverlay = new Map<string, string | null>();
        const afterOverlay = new Map<string, string | null>();
        for (const edit of edits) {
            const abs = path.resolve(this.projectRoot, edit.targetFile);
            const pre = edit.baseContent !== undefined ? edit.baseContent : (ts.sys.readFile(abs) ?? null);
            beforeOverlay.set(norm(abs), pre);
            afterOverlay.set(norm(abs), edit.proposedContent);
        }

        const errors: NrekiStructuredError[] = [];
        const regressions: TypeRegression[] = [];

        for (const [cfgPath, targetSet] of byConfig) {
            const { configDir, parsed } = this.parseEffectiveConfig(cfgPath);
            if (![...targetSet].some(f => /\.(?:d\.[cm]?ts|[cm]?tsx?)$/i.test(f)) && !(parsed.options.allowJs && parsed.options.checkJs)) {
                continue;
            }
            const hasEditedDts = [...targetSet].some(f => /\.d\.[cm]?ts$/i.test(f));
            const options: ts.CompilerOptions = {
                ...parsed.options,
                noEmit: true,
                incremental: false,
                ...(hasEditedDts && parsed.options.skipLibCheck ? { skipLibCheck: false, skipDefaultLibCheck: true } : {}),
            };
            const configured = parsed.fileNames.map(f => this.toPosix(path.resolve(configDir, f)));
            if (this.activeSubconfig?.path !== cfgPath) {
                this.activeSubconfig = { path: cfgPath, backend: new TsCompilerWrapper() };
                this.activeSubconfig.backend.projectRoot = this.projectRoot;
            }
            const subWrapper = this.activeSubconfig.backend;
            const roots = [...new Set([...configured, ...targetSet])];
            const snapshot = (overlay: ReadonlyMap<string, string | null>) =>
                subWrapper.buildSubconfigSnapshot(configDir, options, roots, overlay, norm);
            const preBuilder = snapshot(beforeOverlay);
            const preContracts = await subWrapper.extractCanonicalTypes(targetSet);
            const preProg = preBuilder.getProgram();
            const baselineFine = new Map<string, BaselineEntry[]>();
            const baselineContent = new Map<string, BaselineEntry[]>();
            const addBase = (map: Map<string, BaselineEntry[]>, k: string, e: BaselineEntry): void => {
                const list = map.get(k);
                if (list) list.push(e); else map.set(k, [e]);
            };
            const targetKeys = new Set([...targetSet].map(norm));
            for (const sf of preProg.getSourceFiles()) {
                if (preProg.isSourceFileDefaultLibrary(sf) || NODE_MODULES_PATH.test(sf.fileName)) continue;
                if (sf.isDeclarationFile && !targetKeys.has(norm(sf.fileName)) && parsed.options.skipLibCheck) continue;
                for (const d of [...preProg.getSyntacticDiagnostics(sf), ...preBuilder.getSemanticDiagnostics(sf)]) {
                    if (isThirdPartyDiagnostic(d)) continue;
                    const entry = this.baselineEntry(d);
                    addBase(baselineFine, entry.fine, entry);
                    if (entry.content !== null) addBase(baselineContent, entry.content, entry);
                }
            }

            const postBuilder = snapshot(afterOverlay);
            const postProg = postBuilder.getProgram();
            const used = new Set<BaselineEntry>();
            const free = (list: BaselineEntry[] | undefined): BaselineEntry | undefined => list?.find(b => !used.has(b));
            const take = (hit: BaselineEntry | undefined): boolean => {
                if (hit) used.add(hit);
                return hit !== undefined;
            };
            for (const sf of postProg.getSourceFiles()) {
                if (postProg.isSourceFileDefaultLibrary(sf) || NODE_MODULES_PATH.test(sf.fileName)) continue;
                if (sf.isDeclarationFile && !targetKeys.has(norm(sf.fileName)) && parsed.options.skipLibCheck) continue;
                for (const d of [...postProg.getSyntacticDiagnostics(sf), ...postBuilder.getSemanticDiagnostics(sf)]) {
                    if (!countsForEdit(d)) continue;
                    const entry = this.baselineEntry(d);
                    if (entry.content !== null && take(free(baselineContent.get(entry.content)))) continue;
                    if (take(free(baselineFine.get(entry.fine)))) continue;
                    if (!this.lostCallbackContext(d, postProg)) errors.push(this.toStructured(d));
                }
            }

            const postContracts = await subWrapper.extractCanonicalTypes(targetSet);
            regressions.push(...subWrapper.computeTypeRegressions(preContracts, postContracts));
        }

        return { errors, regressions };
    }

    /** Re-resolve imports from the current disk/overlay, while retaining unchanged ASTs and semantic diagnostics. */
    private buildSubconfigSnapshot(
        configDir: string, options: ts.CompilerOptions, roots: string[], overlay: ReadonlyMap<string, string | null>,
        norm: (file: string) => string,
    ): ts.EmitAndSemanticDiagnosticsBuilderProgram {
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
        this.compilerOptions = options;
        this.host = ts.createIncrementalCompilerHost(options, {
            ...ts.sys,
            getCurrentDirectory: () => configDir,
            readFile: file => {
                const text = overlay.get(norm(file));
                return text === undefined ? ts.sys.readFile(file) : text ?? undefined;
            },
            fileExists: file => {
                const text = overlay.get(norm(file));
                return text === undefined ? ts.sys.fileExists(file) : text !== null;
            },
            directoryExists: dir => directories.has(norm(dir)) || ts.sys.directoryExists(dir),
        });
        this.installSourceFileCache();
        const program = ts.createProgram(roots.filter(f => overlay.get(norm(f)) !== null), options, this.host);
        const builder = ts.createEmitAndSemanticDiagnosticsBuilderProgram(program, this.host, this.builderProgram);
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

    /** @internal Strangler Fig bridge: inject pre-loaded builderProgram from cache */
    public _injectBuilderProgram(program: ts.EmitAndSemanticDiagnosticsBuilderProgram): void {
        this.builderProgram = program;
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

    get tsLanguageService(): ts.LanguageService {
        return this.languageService;
    }

    get isCorrupted(): boolean {
        return this.isStateCorrupted;
    }

    // ─── Bridge for attemptAutoHealing (deleted in Act 5) ───
    get tsLastDiagnostics(): ts.Diagnostic[] {
        return this.lastRawDiagnostics;
    }

    get baselineCount(): number {
        return this.baseline.byFine.size;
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

        /** Baseline errors already matched by a diagnostic of this check. */
        const used = new Set<BaselineEntry>();
        const free = (list: BaselineEntry[] | undefined): BaselineEntry | undefined => list?.find(b => !used.has(b));
        /**
         * The diagnostics of one file (or the global ones) the baseline does not
         * account for: each old error accounts for one. Matched first by the source
         * of their anonymous scope (a callback that only moved, or got a sibling
         * inserted before it, keeps its old error), then by their owner chain.
         */
        const newDiagnostics = (diags: readonly ts.Diagnostic[]): ts.Diagnostic[] => {
            const keyed = diags
                .filter(d => (d.file !== undefined || touchedEnvironment) && countsForEdit(d))
                .map(d => ({ d, entry: this.baselineEntry(d) }));
            const take = (hit: BaselineEntry | undefined): boolean => {
                if (hit) used.add(hit);
                return hit !== undefined;
            };
            return keyed
                .filter(x => !(x.entry.content !== null && take(free(this.baseline.byContent.get(x.entry.content)))))
                .filter(x => !take(free(this.baseline.byFine.get(x.entry.fine))))
                .map(x => x.d);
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
            let cascadeCount = 0;
            let nextAffected: ts.AffectedFileResult<readonly ts.Diagnostic[]>;

            while ((nextAffected = this.builderProgram!.getSemanticDiagnosticsOfNextAffectedFile())) {
                // Only errors the edit added: the first pass after boot visits
                // every file, and 71 errors already in the project used to trip
                // this limit on a valid edit (then "auto-healed" with no fix).
                for (const diag of newDiagnostics(nextAffected.result.filter(d => this.keepSemanticDiagnostic(d)))) {
                    fatalErrors.push(diag);
                    if (diag.file && !editedFiles.has(this.toPosix(diag.file.fileName))) cascadeCount++;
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
                    break;
                }
            }
        }

        // Edited .d.ts files: checked even when skipLibCheck is true in tsconfig or implicit mode.
        const editedDts = Array.from(editedFiles).filter(f => /\.d\.[cm]?ts$/i.test(f));
        if (editedDts.length > 0 && this.compilerOptions?.skipLibCheck) {
            fatalErrors.push(...this.collectDtsNewDiagnostics(editedDts, program));
        }

        // Store raw diagnostics for attemptAutoHealing bridge (until Act 5)
        this.lastRawDiagnostics = fatalErrors;

        return fatalErrors.filter(d => !this.lostCallbackContext(d, program)).map(d => this.toStructured(d));
    }

    // Safe fix whitelist: only 100% structural fixes that don't mutate business logic.
    // REMOVED: fixClassDoesntImplementInheritedAbstractMember — inserts throw stubs
    // REMOVED: fixAddMissingMember — inserts throw stubs
    // Both generate `throw new Error("Method not implemented.")` which compiles
    // but crashes unconditionally at runtime. Better to return the error to the LLM.
    // REMOVED (NREKI-GAR-04): fixMissingProperties — fabricates values for missing
    // required fields (0, "", false, and `throw new Error("Function not implemented.")`
    // for methods): it compiles and silently changes business data.
    // KEPT: fixPromiseResolve only adds a `<void>` type argument; fixAddOverrideModifier
    // only adds the `override` keyword. Neither changes runtime behavior.
    private static readonly SAFE_FIXES = new Set([
        "import",
        "fixMissingImport",
        "fixPromiseResolve",
        "fixAddOverrideModifier",
    ]);

    async getAutoFixes(filePath: string, error: NrekiStructuredError): Promise<BackendFix[]> {
        if (!this.languageService) return [];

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

        const tsFixes = this.languageService.getCodeFixesAtPosition(
            posixPath, rawDiag.start, rawDiag.start + rawDiag.length,
            [errorCode], formatOptions, preferences
        );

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
    public getTypeShape(posixPath: string, symbolName: string): string | null {
        if (!this.builderProgram) return null;
        const program = this.builderProgram.getProgram();
        const checker = program.getTypeChecker();
        const sourceFile = program.getSourceFile(posixPath);
        if (!sourceFile) return null;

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
        const typeParams = (d: ts.Declaration | undefined): string => {
            const tps = (d as ts.DeclarationWithTypeParameterChildren | undefined)?.typeParameters;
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
                members.push(`new ${checker.signatureToString(sig, classDecl, full, ts.SignatureKind.Construct)}`);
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
        if (ts.isPrivateIdentifier((d as ts.NamedDeclaration).name ?? d)) return true;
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
