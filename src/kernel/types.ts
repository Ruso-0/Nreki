// src/kernel/types.ts
export interface NrekiStructuredError {
    file: string; line: number; column: number; code: string; message: string;
}

export interface NrekiEdit {
    targetFile: string; proposedContent: string | null;
    /**
     * Disk content (BOM-stripped) the edit was computed from; null = file did
     * not exist. commitToDisk() aborts with NrekiConflictError if the file
     * changed on disk in the meantime (NREKI-INT-03). Omitted = captured at
     * intercept time.
     */
    baseContent?: string | null;
}

export interface TypeRegression {
    filePath: string;
    symbol: string;
    oldType: string;
    newType: string;
    /** Facts about the original export, including risks hidden by a named type. */
    before?: PreEditContract;
}

export interface NrekiInterceptResult {
    safe: boolean; exitCode: number; latencyMs?: string;
    structured?: NrekiStructuredError[]; errorText?: string;
    healedFiles?: string[];
    regressions?: TypeRegression[];
    postContracts?: Map<string, Map<string, string>>;
    /** The full contracts behind the short strings in postContracts. */
    postTypes?: Map<string, Map<string, PreEditContract>>;
    warnings?: string[];
    architectureDiff?: string;
    /** LSP languageIds whose semantic check did NOT run (sidecar offline / failed). */
    degradedLanguages?: string[];
    /** Per LSP language: the dependents checked together with the edited files. */
    lspCoverage?: LspDependentsCoverage[];
    /**
     * File mode, accepted without auto-heal: the edited TypeScript files emit the
     * same .d.ts and the program holds the same files as before, so no file beyond
     * the ones checked can type-check differently. false: the .d.ts changed.
     * Absent: not compared.
     */
    exportedApiUnchanged?: boolean;
    /**
     * All pre-existing exported declarations were preserved verbatim and only
     * disjoint new exports (or a brand-new module) were added, without globals.
     */
    exportedApiAdditive?: boolean;
    /** The edit touched global declarations (script file, `declare global`, `declare module "x"`): files that never import the edited ones see it. */
    declaresGlobals?: boolean;
    /** File mode: the program gained or lost files (an import added or removed): other files may see a different program. */
    programChanged?: boolean;
    /** Project-relative POSIX paths of injected dependents actually evaluated by TS or an LSP sidecar. */
    evaluatedDependents?: string[];
}

/**
 * An LSP server only reports the documents that are open. Besides the edited
 * files the kernel opens their dependents (same package, importers): this is
 * how many it opened and how many it left out.
 */
export interface LspDependentsCoverage {
    languageId: string;
    /** Dependents opened and checked with the edit. */
    checked: number;
    /** Dependents known but beyond the per-edit cap: NOT checked. */
    skipped: number;
}

/** The errors of the whole project as `tsc` finds them, or why nobody counted them. */
export type ProjectErrorCount = {
    errors: number;
    /** How many of them `tsc` does not show until others are fixed: the ones of types wait for the ones of syntax. */
    hidden: number;
    /** How many there would be without the edits of the session. Undefined when they changed the tsconfig. */
    before: number | undefined;
    /** How many files the config selects. */
    files: number;
    /** The config, by its path from the root of the project. */
    config: string;
} | { notCounted: string };

export type NrekiMode = "auto" | "syntax" | "file" | "project" | "hologram";

export interface PreEditContract {
    typeStr: string;
    members: Map<string, {
        typeStr: string;
        toxicity: number;
        /** The score from `unknown` and `object` under an optional field. */
        optionalUnknown: number;
        /** Top types at this particular field or method return, independent of sibling fields. */
        outputRisk?: number;
        opaqueReturn?: boolean;
        path?: string;
        branch?: string;
    }>;
    /** Direct inputs the compiler can prove fit `object`, by signature and position. Ambiguous positions hold null. */
    objectInputs?: Map<string, {
        broad: boolean; nullish: number; toxicity: number;
        optionalAt?: { signature: string; position: number };
    } | null>;
    /** Maximum accepted positional arguments of each input signature. Rest parameters accept unbounded arguments. */
    inputArity?: Map<string, number>;
    toxicity: number;
    /** The part of `toxicity` that comes from `any` and `Function`, never from `unknown`, `object` or `{}`. */
    hardToxicity: number;
    /** The type is `any` or `unknown` itself. */
    isUntyped: boolean;
    /** A value typed with a top type, or a function returning one (TsCompilerWrapper.isOpaqueExport). */
    opaque: boolean;
}

// ─── Healer IoC Types ─────────────────────────────────────────────

export interface MicroUndoState {
    content: string | null | undefined;
    time: Date | undefined;
    wasInRoot?: boolean;
}

export interface HealingResult {
    healed: boolean;
    appliedFixes: string[];
    newlyTouchedFiles: Set<string>;
    finalErrors: NrekiStructuredError[];
}

export interface BackendFix {
    description: string;
    changes: Array<{
        filePath: string;
        textChanges: Array<{ start: number; length: number; newText: string }>;
    }>;
}

export interface BaseHealingContext {
    readContent(posixPath: string): string;
    createSavepoint(posixPath: string): MicroUndoState;
    applyMicroPatch(posixPath: string, newContent: string): void;
    recordStat(healed: boolean): void;
    executeRollback(undoLog: Map<string, MicroUndoState>, isMacro: boolean): Promise<void> | void;
}

export interface TsHealingContext extends BaseHealingContext {
    readonly mode: string;
    getAutoFixes(file: string, error: NrekiStructuredError): Promise<BackendFix[]>;
    recompileAndEvaluate(evalSet: Set<string>, editSet: Set<string>): Promise<NrekiStructuredError[]>;
}

// ─── LSP Protocol Shapes (Patch 5 / v10.5.9) ──────────────────────
// The LSP types that healer.ts, lsp-sidecar-base.ts and nreki-kernel.ts share.

export type LspPosition = { line: number; character: number };
export type LspRange = { start: LspPosition; end: LspPosition };

export interface LspDiagnostic {
    range: LspRange;
    message: string;
    code?: number | string;
    source?: string;
}

export interface LspTextEdit {
    filePath: string;
    range: LspRange;
    newText: string;
}

export interface LspCodeAction {
    title: string;
    edits: LspTextEdit[];
}

export interface LspHealingContext extends BaseHealingContext {
    readonly languageId: string;
    isDead(): boolean;
    resolvePath(rawPath: string): string | null;
    getLspOffset(content: string, line: number, character: number): number;
    // AUDIT FIX (Patch 5 / v10.5.9): returns LspCodeAction[] (title + edits[]) so
    // the healer can apply every TextEdit of a chosen action atomically.
    requestCodeActions(file: string, diagnostic: LspDiagnostic): Promise<LspCodeAction[]>;
    validateLspEdits(editedFiles: Set<string>): Promise<NrekiStructuredError[]>;
}
