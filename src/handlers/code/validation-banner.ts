/**
 * validation-banner.ts — Honest "[Validated: …]" footer for edit responses.
 *
 * NREKI-GAR-01: the footer used to be the constant
 *   "[Validated: AST + Semantic check passed. Do not run bash verification.]"
 * even when no semantic check ran at all (syntax mode, kernel boot failure,
 * Kotlin/Java/C/CSS/JSON/HTML, .js without checkJs, gopls/pyright offline)
 * or when it only covered the edited file (file/hologram mode). Agents are
 * told to trust that footer and skip tsc/tests, so overclaiming shipped
 * broken code. The footer now states exactly what ran.
 */

import path from "path";
import type { SessionOutput } from "../../session-output.js";

export type CoverageFn = (filePath: string) => {
    backend: "typescript" | "lsp" | null;
    languageId?: string;
    /** TS file not selected by the tsconfig: checked itself, importers NOT in the program. */
    outsideProgram?: boolean;
    /** Plain JS file checked under NREKI's implicit checkJs high-confidence mode (no tsconfig.json). */
    implicitJs?: boolean;
    /** TypeScript file checked without a tsconfig.json/jsconfig.json in the project root. */
    unconfiguredTs?: boolean;
};

/** What the handler did about importers of the edited files (file/hologram mode; project mode: notInProgram only). */
export interface DependentsScope {
    /** The dependency graph was queried successfully. */
    lookedUp: boolean;
    /** Importers type-checked together with the edit. */
    checked: number;
    /** Importers known to exist (≥ checked). */
    total: number;
    /** Importers this TypeScript program cannot check (another tsconfig, such as tests; plain JS). */
    notInProgram?: number;
    /** Other tsconfigs that hold such importers or compile the edited files under stricter options. */
    otherConfigs?: string[];
    /** Other tsconfigs that could not be searched in full: what they compile is unknown. */
    unsearchedConfigs?: string[];
    /** Other tsconfigs with stricter options for files that use the edited ones: they matter when the exported API changed. */
    configsOfUsers?: string[];
}

export interface ValidationScope {
    sessionOutput?: SessionOutput;
    /** Layer 2 (kernel) actually validated this edit. */
    kernelRan: boolean;
    /** Why Layer 2 did not run (only when kernelRan is false). */
    reasonNoKernel?: string;
    /** nrekiMode: file | project | hologram. */
    mode?: string;
    /** Files the agent edited (absolute or project-relative). */
    files: string[];
    coverage?: CoverageFn;
    /** LSP languageIds whose sidecar was offline / failed for this edit. */
    degradedLanguages?: string[];
    dependents?: DependentsScope;
    /** Per LSP language: dependents (same package, importers) checked with the edit. */
    lspCoverage?: ReadonlyArray<{ languageId: string; checked: number; skipped: number }>;
    /** The importers of the Go/Python files could not be looked up (dependency graph unavailable). */
    lspImportersUnknown?: boolean;
    /** File mode: the edited files emit the same .d.ts and the program has the same files (NrekiInterceptResult). */
    exportedApiUnchanged?: boolean;
    /** The edit touched global declarations: files that never import the edited ones see it. */
    declaresGlobals?: boolean;
    /** File mode: the edit added or removed files of the program (NrekiInterceptResult). */
    programChanged?: boolean;
    /** Files outside the edit that auto-heal patched: their importers were not checked. */
    healedOthers?: string[];
    /** The tsconfig the TypeScript program was built from (project-relative). */
    validatedConfig?: string;
}

/**
 * The other tsconfigs the agent must compile itself (audit 2026-12-03 F6), and
 * the parts of the project the search for them did not reach; "" when none.
 * An unsearched entry that is not a .json path is such a part.
 */
function otherConfigsNote(d: DependentsScope | undefined, implicitProject: boolean, sameApi: boolean): string {
    const all = [...new Set([...(d?.otherConfigs ?? []), ...(d?.unsearchedConfigs ?? [])])];
    const toCompile = all.filter(c => /\.json$/i.test(c));
    const unreached = all.filter(c => !/\.json$/i.test(c));
    const ofUsers = sameApi ? [] : d?.configsOfUsers ?? [];
    const few = (configs: readonly string[]): string => configs.length > 3 ? `${configs.slice(0, 3).join(", ")} +${configs.length - 3}` : configs.join(", ");
    let note = "";
    if (toCompile.length > 0) {
        const shown = few(toCompile);
        // In an implicit project the enclosing package has also been checked for new diagnostics.
        note += implicitProject
            ? ` Run the full project check for ${shown} (tsc -p <config>).`
            : ` Not checked under ${shown} (another tsconfig) — compile ${toCompile.length > 1 ? "each" : "it"} (tsc -p <config>) before finishing.`;
    }
    if (unreached.length > 0) {
        note += ` Other tsconfigs NOT searched in ${unreached.join("; ")} — compile any there (tsc -p <config>) before finishing.`;
    }
    if (ofUsers.length > 0) {
        note += ` If the exported API changed, compile ${few(ofUsers)} too (tsc -p <config>): stricter for files that use it.`;
    }
    return note;
}

/** Reason string when Layer 2 is unavailable. */
export function describeKernelUnavailable(hasKernel: boolean, nrekiMode: string | undefined): string {
    if (!hasKernel || nrekiMode === "syntax") {
        return "kernel disabled (syntax mode: no tsconfig.json/jsconfig.json/pyproject/requirements/go.mod in the project root)";
    }
    return "kernel failed to boot (see NREKI logs)";
}

function names(files: string[]): string {
    const shown = files.slice(0, 4).map(f => path.basename(f));
    return files.length > 4 ? `${shown.join(", ")} +${files.length - 4}` : shown.join(", ");
}

export function buildValidationBanner(scope: ValidationScope): string {
    if (!scope.kernelRan) {
        if (scope.sessionOutput && !scope.sessionOutput.changed("syntax-only", scope.reasonNoKernel ?? "kernel unavailable")) {
            return "[Validated: syntax only. Run the compiler/tests.]";
        }
        return `[Validated: syntax only (tree-sitter AST) — NO type/semantic check ran: ${scope.reasonNoKernel ?? "kernel unavailable"}. ` +
            `Run the compiler/tests before relying on this edit.]`;
    }

    const degraded = new Set(scope.degradedLanguages ?? []);
    let tsCount = 0;
    let implicitJsCount = 0;
    let unconfiguredTsCount = 0;
    const lspLangs = new Set<string>();
    const syntaxOnly: string[] = [];
    const offline: string[] = [];
    const outsideProgram: string[] = [];

    for (const f of scope.files) {
        // The edit is already on disk when the banner is built: a failing lookup
        // must never turn success into an error. Unknown coverage = syntax only.
        let cov: ReturnType<CoverageFn> = { backend: null };
        try { if (scope.coverage) cov = scope.coverage(f); } catch { /* conservative default */ }
        if (cov.backend === "typescript" && cov.implicitJs) {
            implicitJsCount++;
        } else if (cov.backend === "typescript") {
            tsCount++;
            if (cov.unconfiguredTs) unconfiguredTsCount++;
            if (cov.outsideProgram) outsideProgram.push(f);
        }
        else if (cov.backend === "lsp" && cov.languageId && !degraded.has(cov.languageId)) lspLangs.add(cov.languageId);
        else if (cov.backend === "lsp") offline.push(f);
        else syntaxOnly.push(f);
    }

    const checked: string[] = [];
    let complete = false;
    let caveat = "";
    if (implicitJsCount > 0) {
        const d = scope.dependents;
        const jsImp = d?.lookedUp && d.checked > 0 ? ` + ${d.checked} importer(s)` : "";
        checked.push(`JS semantics (undefined names, arity, const/redeclare, local imports) on edited file(s)${jsImp}`);
    }
    if (tsCount > 0) {
        // The config the program came from, named in every mode: "this tsconfig"
        // told the agent nothing when a second one compiles the tests (F6).
        const config = scope.validatedConfig;
        const under = config ? `, under ${config}` : unconfiguredTsCount > 0 ? ", no tsconfig.json at the workspace root" : "";
        if (outsideProgram.length > 0) {
            const modeTag = scope.mode && scope.mode !== "project" ? ` (${scope.mode} mode)` : "";
            checked.push(
                `TypeScript types on ${names(outsideProgram)} in isolation${modeTag} (not selected by ${config ?? "tsconfig.json"}: ` +
                `excluded, or a root config that only lists project references)`,
            );
            caveat = " Importers NOT checked — run your build (e.g. tsc -b) before finishing.";
        } else if (scope.mode === "project") {
            checked.push(`TypeScript types, cross-file (project mode)${config ? ` under ${config}` : ""}`);
            const outside = scope.dependents?.notInProgram ?? 0;
            if (outside > 0) {
                // Tests under another tsconfig, plain JS: the program never sees them.
                caveat = ` ${outside} importer(s) outside the tsconfig program (another tsconfig, plain JS) NOT checked — run their build/tests before finishing.`;
            } else {
                complete = true;
            }
        } else {
            const mode = scope.mode ?? "file";
            const d = scope.dependents;
            const importers = d?.lookedUp && d.checked > 0
                ? ` + ${d.checked < d.total ? `${d.checked} of ${d.total}` : d.checked} direct importer(s)`
                : "";
            const healedOthers = scope.healedOthers ?? [];
            if (scope.exportedApiUnchanged === true && healedOthers.length === 0 && d?.notInProgram) {
                // The same .d.ts under THIS tsconfig's options: an importer compiled by another
                // one (strict where this one is not) still broke, and the footer said
                // "no other file affected" (audit of 0d48ca4).
                checked.push(`TypeScript types on edited file(s)${importers} (${mode} mode; exported API unchanged under ${config ?? "this tsconfig"}'s options)`);
                caveat = ` ${d.notInProgram} importer(s) outside the tsconfig program (another tsconfig, plain JS) NOT checked — they may compile with other options: run their build/tests before finishing.`;
            } else if (scope.exportedApiUnchanged === true && healedOthers.length === 0) {
                // Same .d.ts, same program files: no other file of the program can type-check differently.
                checked.push(`TypeScript types on edited file(s)${importers} (${mode} mode${under}; exported API unchanged, no other file affected)`);
                complete = true;
            } else if (scope.declaresGlobals) {
                // Files that use a global never import it: no importer count covers them.
                checked.push(`TypeScript types on edited file(s)${importers} (${mode} mode${under})`);
                caveat = " It changes global declarations: files using them were NOT checked — run tsc before finishing.";
            } else if (scope.programChanged) {
                checked.push(`TypeScript types on edited file(s)${importers} (${mode} mode${under})`);
                caveat = " It adds or removes files of the program: the other files were NOT checked against it — run tsc before finishing.";
            } else if (healedOthers.length > 0) {
                checked.push(`TypeScript types on edited file(s)${importers} (${mode} mode${under})`);
                caveat = ` NREKI also auto-fixed ${names(healedOthers)}: their importers were NOT checked — run tsc before finishing.`;
            } else if (d?.notInProgram) {
                checked.push(`TypeScript types on edited file(s)${importers} (${mode} mode${under})`);
                caveat = ` ${d.notInProgram} importer(s) outside the tsconfig program (another tsconfig, plain JS) NOT checked — run their build/tests before finishing.`;
            } else if (!d || !d.lookedUp) {
                checked.push(`TypeScript types on edited file(s) only (${mode} mode${under}; dependency graph unavailable)`);
                caveat = " Importers NOT checked — run tsc before finishing.";
            } else if (d.total === 0) {
                checked.push(`TypeScript types on edited file(s) (${mode} mode${under}; no importers)`);
                complete = true;
            } else if (d.checked === 0) {
                checked.push(`TypeScript types on edited file(s) only (${mode} mode${under})`);
                caveat = ` ${d.total} importer(s) NOT checked — run tsc before finishing.`;
            } else {
                const reach = d.checked < d.total ? `${d.checked} of ${d.total}` : `${d.checked}`;
                checked.push(`TypeScript types on edited file(s) + ${reach} direct importer(s) (${mode} mode${under})`);
                caveat = d.checked < d.total
                    ? ` ${d.total - d.checked} importer(s) and transitive importers NOT checked — run tsc before finishing.`
                    : scope.exportedApiUnchanged === false
                        ? " Exported API changed: transitive importers (e.g. via re-exports) NOT checked — run tsc before finishing."
                        : " Transitive importers (e.g. via re-exports) not checked — run tsc if the exported API changed.";
            }
        }
        if (unconfiguredTsCount > 0) complete = false;
        const others = otherConfigsNote(scope.dependents, unconfiguredTsCount > 0, scope.exportedApiUnchanged === true);
        if (others) {
            complete = false;
            caveat += others;
        }
    }
    // "new errors only": errors that were there before the edit are not reported.
    // The server reports open documents only: say which ones were open — the
    // edited files plus the dependents NREKI opened — instead of "open files",
    // which the agent has no way to enumerate.
    for (const lang of lspLangs) {
        const cov = scope.lspCoverage?.find(c => c.languageId === lang);
        const dependents = cov && cov.checked > 0
            ? ` + ${cov.checked} dependent file(s) (same package / importers)`
            : "";
        checked.push(`${lang} LSP diagnostics on the edited file(s)${dependents} (new errors only)`);
        if (cov && cov.skipped > 0) {
            caveat += ` ${cov.skipped} more ${lang} dependent(s) NOT checked (per-edit cap) — run the compiler/tests before finishing.`;
        } else if (scope.lspImportersUnknown) {
            caveat += ` ${lang} importers NOT looked up (dependency graph unavailable) — run the compiler/tests before finishing.`;
        }
    }

    if (checked.length === 0) {
        const why = offline.length > 0 && syntaxOnly.length === 0
            ? "the LSP checker was offline"
            : "no semantic checker exists for this file type";
        if (scope.sessionOutput && !scope.sessionOutput.changed("syntax-only", why)) {
            return `[Validated: syntax only for ${names(scope.files)}${offline.length ? " (LSP offline)" : ""}. Run the compiler/tests.]`;
        }
        return `[Validated: syntax only (tree-sitter AST) for ${names(scope.files)} — ${why}. ` +
            `Run the compiler/tests before relying on this edit.]`;
    }

    let banner = `[Validated: syntax + ${checked.join("; ")}.`;
    if (offline.length > 0) banner += ` Semantic check did NOT run for ${names(offline)} (LSP offline).`;
    if (syntaxOnly.length > 0) banner += ` Syntax only for ${names(syntaxOnly)}.`;
    banner += caveat;

    const fullyCovered = complete && offline.length === 0 && syntaxOnly.length === 0 && lspLangs.size === 0;
    banner += fullyCovered
        ? " Re-running tsc is redundant; run tests for runtime behavior.]"
        : (caveat ? "]" : " Run the compiler/tests for anything not listed.]");
    return banner;
}
