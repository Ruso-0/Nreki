import fs from "fs";
import path from "path";
import type { RouterDependencies } from "../router.js";
import { safePath } from "../utils/path-jail.js";
import { isTestFile } from "../utils/file-filter.js";
import { checkGeneratedEdit } from "../utils/generated-guard.js";
import { antiSweepMessage, findNewSuppressions } from "../utils/suppression-guard.js";
import { explicitAnyMessage, findNewAny } from "../utils/any-guard.js";
import { newReactViolations } from "../eslint-sidecar.js";
import { standaloneContractError } from "../kernel/backends/ts-compiler-wrapper.js";
import { ensureKernelBooted } from "../handlers/code/kernel-bridge.js";
import { errorText } from "../ast-sandbox.js";
import { isJsonObject, type JsonObject } from "../utils/json.js";
import type { NativeEditRequest, NativeEditResponse } from "./native-edit-ipc.js";
import { codeOf } from "../utils/errors.js";

const MAX_SOURCE_BYTES = 4 * 1024 * 1024;
/** One line at a wrong level leaves out of place all those of its block. */
const ERRORS_SHOWN = 10;

const deny = (error: string): NativeEditResponse => ({ status: "deny", error });

function replaceExact(source: string, input: JsonObject): string {
    const { old_string: oldText, new_string: newText, replace_all: all } = input;
    if (typeof oldText !== "string" || typeof newText !== "string" || oldText.length === 0
        || (all !== undefined && typeof all !== "boolean")) {
        throw new Error("NREKI: cannot validate this native edit shape. Use batch_edit.");
    }
    let needle = oldText;
    let replacement = newText;
    let first = source.indexOf(needle);
    let matchedCrlf = false;
    if (first < 0 && source.includes("\r\n") && needle.includes("\n") && !needle.includes("\r\n")) {
        const crlfNeedle = needle.replace(/\n/g, "\r\n");
        const crlfFirst = source.indexOf(crlfNeedle);
        if (crlfFirst >= 0) {
            needle = crlfNeedle;
            first = crlfFirst;
            matchedCrlf = true;
        }
    }
    if (first < 0 || (!all && source.indexOf(needle, first + 1) >= 0)) {
        throw new Error("NREKI: old_string must match the current file exactly and uniquely (or use replace_all).");
    }
    const pureCrlf = source.includes("\r\n") && !/(?:^|[^\r])\n/.test(source);
    if ((matchedCrlf || pureCrlf) && replacement.includes("\n")) {
        replacement = replacement.replace(/\r?\n/g, "\r\n");
    }
    // A function replacement avoids interpreting $&, $1 and $$ in generated code.
    return all ? source.split(needle).join(replacement) : source.replace(needle, () => replacement);
}

/** Reconstruct only documented Claude native edit shapes, against current disk text. */
export function nativeEditContent(request: NativeEditRequest, original: string | null): string | null {
    const input = request.tool_input;
    if (/^Write(File)?$/i.test(request.tool_name)) {
        if (typeof input.content !== "string") return null;
        return input.content;
    }
    if (/^Edit(File)?$/i.test(request.tool_name)) {
        if ((original === null || original === "") && input.old_string === "" && typeof input.new_string === "string") {
            return input.new_string;
        }
        if (original === null) throw new Error("NREKI: edit target no longer exists. Read it again or use Write.");
        return replaceExact(original, input);
    }
    if (/^MultiEdit(File)?$/i.test(request.tool_name)) {
        if (!Array.isArray(input.edits) || input.edits.length === 0 || input.edits.length > 100) {
            throw new Error("NREKI: MultiEdit requires 1–100 sequential edits. Use batch_edit.");
        }
        let content = original ?? "";
        for (const edit of input.edits) {
            if (!isJsonObject(edit)) throw new Error("NREKI: invalid MultiEdit entry.");
            content = replaceExact(content, edit);
        }
        return content;
    }
    return null;
}

/**
 * The lint and type-check suppressions `proposed` adds, read in its comments when the parser can,
 * so a string that merely mentions one does not count. A test file may add `@ts-expect-error`.
 * The native-edit hooks (host-hooks.ts) use this too: both paths refuse the same ones.
 */
export async function addedSuppressions(sandbox: Pick<RouterDependencies["sandbox"], "extractCommentText">, file: string,
    relative: string, language: string, original: string | null, proposed: string): Promise<string[]> {
    let added = findNewSuppressions(file, original ?? "", proposed);
    if (added.length > 0 && typeof sandbox.extractCommentText === "function") {
        const [beforeComments, afterComments] = await Promise.all([
            original ? sandbox.extractCommentText(original, language) : Promise.resolve(""),
            sandbox.extractCommentText(proposed, language),
        ]);
        if (beforeComments !== null && afterComments !== null) {
            added = findNewSuppressions(file, beforeComments, afterComments);
        }
    }
    return isTestFile(relative) ? added.filter(s => !s.startsWith("@ts-expect-error")) : added;
}

function diskText(file: string): string | null {
    try {
        if (fs.statSync(file).size > MAX_SOURCE_BYTES) throw new Error("NREKI: native edit target exceeds 4 MiB. Use batch_edit.");
        return fs.readFileSync(file, "utf8");
    } catch (err) {
        if (codeOf(err) === "ENOENT") return null;
        throw err;
    }
}

/** No source writes, undo history, auto-healing or token telemetry on this path. */
export async function validateNativeEdit(request: NativeEditRequest, deps: RouterDependencies): Promise<NativeEditResponse> {
    const input = request.tool_input;
    const target = input.file_path ?? input.path ?? input.file ?? input.target_file ?? input.absolute_path;
    if (typeof target !== "string" || target.length === 0) return { status: "skip" };
    try {
        const file = safePath(deps.engine.getProjectRoot(), target);
        const language = deps.sandbox.detectLanguage(file);
        if (!language) return { status: "skip" };
        const original = diskText(file);
        const proposed = nativeEditContent(request, original);
        if (proposed === null) return { status: "skip" };
        if (Buffer.byteLength(proposed) > MAX_SOURCE_BYTES) return deny("NREKI: native edit exceeds 4 MiB. Use batch_edit.");
        if (original !== null) {
            const generated = checkGeneratedEdit(deps.engine.getProjectRoot(), file, original, proposed);
            if (generated?.shouldRedirect) return deny(generated.message);
        }
        const syntax = await deps.sandbox.validateCode(proposed, language, original ?? undefined);
        if (!syntax.valid) {
            const shown = syntax.errors.slice(0, ERRORS_SHOWN).map(e => `${target}:${e.line}:${e.column}: syntax error: ${errorText(e)}`);
            if (syntax.errors.length > ERRORS_SHOWN) shown.push(`... and ${syntax.errors.length - ERRORS_SHOWN} more.`);
            return deny(shown.join("\n") || syntax.suggestion);
        }
        const relative = path.relative(deps.engine.getProjectRoot(), file).replace(/\\/g, "/");
        const suppressions = await addedSuppressions(deps.sandbox, file, relative, language, original, proposed);
        if (suppressions.length > 0) {
            return deny(antiSweepMessage(relative, suppressions));
        }
        const addedAny = await findNewAny(file, original, proposed, deps.sandbox, { relPath: relative });
        if (addedAny) return deny(explicitAnyMessage(relative, addedAny));
        const lintErrors = await newReactViolations(file, original, proposed);
        if (lintErrors) return deny(`React/JSX Rule Violation in ${relative}:\n${lintErrors}`);
        let checkedByKernel = false;
        let lspOffline = false;
        const { kernel } = deps;
        if (kernel && deps.nrekiMode !== "syntax") {
            if (!await ensureKernelBooted(deps)) return deny("NREKI: semantic kernel unavailable. Use batch_edit to retry.");
            const coverage = kernel.getSemanticCoverage(file, { treatAsExisting: original === null });
            // Match batch_edit's language coverage: Java/C/etc. and unchecked JS are syntax-only.
            if (coverage.backend !== null) {
                if (coverage.outsideProgram) {
                    if (original !== null) {
                        if (!isTestFile(relative)) {
                            return deny("NREKI: this file is outside the active tsconfig program. Use batch_edit and run its package/project compiler.");
                        }
                        await deps.engine.initialize();
                        if ((await deps.engine.findDependents(relative)).length > 0) {
                            return deny("NREKI: this file is outside the active tsconfig program and has importers. Use batch_edit and run its package/project compiler.");
                        }
                    }
                } else {
                    await deps.engine.initialize();
                    const graphDependents = await deps.engine.findDependents(relative);
                    const compilerDependents = coverage.backend === "typescript"
                        ? await kernel.findTypeScriptImporters([file]) ?? [] : [];
                    const allDependents = [...new Set([...graphDependents, ...compilerDependents])];
                    if (coverage.backend === "lsp" && coverage.languageId === "python" && original === null && allDependents.length > 0) {
                        const hasCompanionPy = file.toLowerCase().endsWith(".pyi") && fs.existsSync(file.slice(0, -1));
                        if (!hasCompanionPy) {
                            return deny("NREKI: Pyright cannot resolve existing importers against a new Python file before it exists on disk. Write it and run pyright/tests to verify callers.");
                        }
                    }
                    let checkedDependents = allDependents;
                    let hasOutsideDependents = false;
                    if (coverage.backend === "typescript") {
                        checkedDependents = allDependents.filter(dependent => {
                            const c = kernel.getSemanticCoverage(dependent);
                            const inside = c.backend === "typescript" && !c.outsideProgram;
                            if (!inside) hasOutsideDependents = true;
                            return inside;
                        });
                    }
                    const result = await kernel.previewAtomicBatch([{
                        targetFile: file,
                        proposedContent: proposed.replace(/^\uFEFF/, ""),
                        baseContent: original?.replace(/^\uFEFF/, "") ?? null,
                    }], checkedDependents);
                    if (!result.safe) return deny(result.errorText ?? "NREKI: native edit rejected by the kernel.");
                    checkedByKernel = true;
                    lspOffline = (result.degradedLanguages?.length ?? 0) > 0;
                    const ttrdWarning = result.warnings?.find(w => w.includes("TTRD WARNING"));
                    if (ttrdWarning) return deny(`NREKI: ${ttrdWarning}`);
                    if (hasOutsideDependents) {
                        const apiPreserved = (result.exportedApiUnchanged === true || result.exportedApiAdditive === true)
                            && !result.declaresGlobals;
                        if (!apiPreserved) {
                            return deny("NREKI: importers outside the active TypeScript program cannot be checked silently when exported declarations change. Use batch_edit and run their build/tests.");
                        }
                    }
                }
            }
        }
        if (!checkedByKernel) {
            const error = await standaloneContractError(deps.engine.getProjectRoot(), new Map([[file, original]]), new Map([[file, proposed]]));
            if (error) return deny(error);
        }
        // Detect IDE saves/other agents during validation. Native tools still own the final write.
        safePath(deps.engine.getProjectRoot(), target);
        if (diskText(file) !== original) return deny(`NREKI: ${path.basename(file)} changed during validation. Read it again before editing.`);
        return lspOffline ? { status: "allow", lspOffline } : { status: "allow" };
    } catch (err) {
        return deny(err instanceof Error ? err.message : "NREKI: native edit validation failed.");
    }
}
