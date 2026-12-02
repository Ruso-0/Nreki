/**
 * code/edit.ts - handleEdit + handleBatchEdit handlers.
 */

import path from "path";
import { TOP_LEVEL } from "../../patch-target.js";
import type { McpToolResponse, CodeParams, RouterDependencies } from "../../router.js";
import type { NrekiInterceptResult } from "../../kernel/nreki-kernel.js";
import { estimateTokens } from "../../utils/token-estimator.js";
import { safePath } from "../../utils/path-jail.js";
import { validatePath } from "../../utils/path-guard.js";
import { checkGeneratedEdit } from "../../utils/generated-guard.js";
import { semanticEdit, batchSemanticEdit, detectSignatureChange, type EditMode, type BatchEditOp } from "../../semantic-edit.js";
import { acquireFileLock, releaseFileLock } from "../../middleware/file-lock.js";
import { logger } from "../../utils/logger.js";
import { ensureKernelBooted, processKernelResult } from "./kernel-bridge.js";
import { buildValidationBanner, describeKernelUnavailable, type DependentsScope } from "./validation-banner.js";
import { formatBlastRadius, verifiedImporters } from "./blast-radius.js";
import { isImmortalEngram, visibleEngramsForFile } from "../../utils/engram-identity.js";
import {
    checkBrokenWebAssets,
    extractCssDefinedSelectors,
    extractHtmlDefinedIds,
    findWebSelectorReferences,
    formatWebHitLocation,
} from "../../utils/web-graph.js";

async function collectWebEditWarnings(
    engine: RouterDependencies["engine"],
    edits: Array<{ absPath: string; before?: string; after?: string }>,
): Promise<string[]> {
    const warnings: string[] = [];
    const root = engine.getProjectRoot();
    const editedPaths = new Set(edits.map(e => e.absPath));
    const removedSelectors = new Set<string>();

    for (const { absPath, before, after } of edits) {
        if (after === undefined) continue;
        if (before !== undefined && before !== after) {
            const genWarn = checkGeneratedEdit(root, absPath, before, after);
            if (genWarn && !genWarn.shouldRedirect) {
                warnings.push(genWarn.message);
            }
        }
        const ext = path.extname(absPath).toLowerCase();
        if (ext !== ".css" && ext !== ".html" && ext !== ".htm") continue;

        if (before !== undefined && before !== after) {
            const oldDefs = ext === ".css" ? extractCssDefinedSelectors(before) : extractHtmlDefinedIds(before);
            const newDefs = ext === ".css" ? extractCssDefinedSelectors(after) : extractHtmlDefinedIds(after);
            for (const tok of oldDefs) {
                if (!newDefs.has(tok)) removedSelectors.add(tok);
            }
        }

        // Only report NEW broken local asset references introduced or touched by this edit.
        const beforeBroken = new Set(
            before ? checkBrokenWebAssets(root, absPath, before).map(b => `${b.resolvedRel}\0${b.tag}`) : [],
        );
        const afterBroken = checkBrokenWebAssets(root, absPath, after)
            .filter(b => !beforeBroken.has(`${b.resolvedRel}\0${b.tag}`));
        if (afterBroken.length > 0) {
            const relFile = path.relative(root, absPath).replace(/\\/g, "/");
            const list = afterBroken.slice(0, 5).map(b => `${b.tag} "${b.ref}" (L${b.line})`).join(", ");
            warnings.push(`[WEB ASSET WARNING] ${relFile}: broken local asset path (404 on disk): ${list}`);
        }
    }

    for (const sel of [...removedSelectors].slice(0, 6)) {
        const refs = await findWebSelectorReferences(engine, root, sel, { excludePaths: editedPaths, maxHits: 12 });
        const crossLayer = refs.filter(r => r.layer === "html" || r.layer === "js" || r.layer === "css");
        if (crossLayer.length > 0) {
            const locs = crossLayer.slice(0, 6).map(formatWebHitLocation).join(", ");
            const weak = crossLayer.slice(0, 6).some(r => r.confidence === "review");
            warnings.push(
                `[WEB BLAST RADIUS] Selector "${sel}" was removed/renamed, but is still referenced in ${crossLayer.length} place(s): ` +
                `${locs}${crossLayer.length > 6 ? ", …" : ""}${weak ? " (? = word in a JS string, may be data)" : ""}`,
            );
        }
    }

    return warnings;
}

/** Surface ASSERT invariants or stale-engram notices when an edited symbol had an anchored engram. */
async function collectEditedEngramNotices(
    engine: RouterDependencies["engine"],
    file: string,
    before?: string,
    after?: string,
): Promise<string[]> {
    if (before === undefined || after === undefined || before === after) return [];
    // An enclosing class edit can also change a method. Compare actual owners once per file.
    try {
        const original = await visibleEngramsForFile(engine, file, before);
        if (!original.length) return [];
        const current = await visibleEngramsForFile(engine, file, after);
        return original.filter(old => !current.some(note => note.qualified === old.qualified && note.body === old.body))
            .map(({ qualified, insight }) => isImmortalEngram(insight)
                ? `[Engram ASSERT on ${qualified}]: ${insight}`
                : `[Engram stale on ${qualified}]: "${insight}" — code changed; re-anchor with nreki_guard action:"engram" if still applicable.`);
    } catch (err) {
        logger.warn(`[ENGRAM] Could not compare edits for ${file}: ${(err as Error).message}`);
        return ["[Engram] Could not verify anchored notes for this edit."];
    }
}

/** Max importers type-checked per edit in file/hologram mode (unveil/check cost bound). */
const DEPENDENT_CHECK_CAP = 50;

const isConflictError = (err: unknown): boolean => (err as Error)?.name === "NrekiConflictError";

/** True when the file's semantic checker is an LSP sidecar (Go, Python). A failing lookup means "no". */
function isLspCovered(kernel: NonNullable<RouterDependencies["kernel"]>, file: string): boolean {
    try {
        return kernel.getSemanticCoverage(file).backend === "lsp";
    } catch {
        return false;
    }
}

/** The TypeScript program can type-check this importer: not a test under another tsconfig, not plain JS. */
function inTypeScriptProgram(kernel: NonNullable<RouterDependencies["kernel"]>, file: string): boolean {
    try {
        const cov = kernel.getSemanticCoverage(file);
        return cov.backend === "typescript" && !cov.outsideProgram;
    } catch {
        return false;
    }
}

/**
 * File mode, TypeScript: the importers of `files`, from the import graph and from
 * the compiler's own resolution (tsconfig aliases, which the graph misses), split
 * into those the program checks and those it cannot. The kernel used to be
 * handed importers outside the program: it skipped them, and they were counted
 * as checked.
 */
async function typeScriptImporters(
    deps: RouterDependencies, files: string[], graphImporters: Iterable<string>,
): Promise<{ inside: string[]; outside: number }> {
    const found = new Set<string>(graphImporters);
    for (const d of (await deps.kernel!.findTypeScriptImporters(files)) ?? []) found.add(d);
    for (const f of files) found.delete(f.replace(/\\/g, "/"));
    const inside = [...found].filter(d => inTypeScriptProgram(deps.kernel!, d));
    return { inside, outside: found.size - inside.length };
}

/** Project mode, TypeScript: importers of `files` (dependency graph) the program does not check. */
async function importersOutsideProgram(deps: RouterDependencies, files: string[]): Promise<number> {
    const found = new Set<string>();
    for (const f of files) for (const d of await deps.engine.findDependents(f)) found.add(d);
    for (const f of files) found.delete(f.replace(/\\/g, "/"));
    return [...found].filter(d => !inTypeScriptProgram(deps.kernel!, d)).length;
}

/** Files auto-heal patched beyond the ones edited: their importers were not checked. */
function healedOthers(result: NrekiInterceptResult | undefined, edited: string[]): string[] {
    const norm = (p: string) => {
        const posix = path.resolve(p).replace(/\\/g, "/");
        return process.platform === "win32" ? posix.toLowerCase() : posix;
    };
    const mine = new Set(edited.map(norm));
    return (result?.healedFiles ?? []).filter(f => !mine.has(norm(f)));
}

/** Copy-pasteable recovery call. JSON.stringify escapes quotes/backslashes in paths. */
function chronosRecoveryCall(filePath: string): string {
    return JSON.stringify({
        name: "nreki_code",
        arguments: { action: "read", path: filePath, compress: false, _nreki_bypass: "chronos_recovery" },
    });
}

// ─── Edit ───────────────────────────────────────────────────────────

export async function handleEdit(
    params: CodeParams,
    deps: RouterDependencies,
): Promise<McpToolResponse> {
    const { engine, sandbox } = deps;
    await engine.initialize();

    const file = params.path ?? "";
    const symbol = typeof params.symbol === "string" ? params.symbol : "";
    const hasNewCode = typeof params.new_code === "string";
    const new_code = hasNewCode ? params.new_code! : "";
    const search_text = typeof params.search_text === "string" ? params.search_text : undefined;
    const replace_text = typeof params.replace_text === "string" ? params.replace_text : undefined;

    const mode = (typeof params.mode === "string" && ["replace", "insert_before", "insert_after", "patch"].includes(params.mode))
        ? params.mode as EditMode
        : "replace";

    if (!symbol) {
        return { content: [{ type: "text" as const, text: `Error: "symbol" is required.` }], isError: true };
    }
    if (mode === "replace" && !hasNewCode) {
        return { content: [{ type: "text" as const, text: `Error: "new_code" is required for mode "replace" (pass "" to delete the symbol).` }], isError: true };
    }
    if ((mode === "insert_before" || mode === "insert_after") && !new_code) {
        return { content: [{ type: "text" as const, text: `Error: "new_code" (non-empty) is required for mode "${mode}".` }], isError: true };
    }
    if (mode === "patch" && (!search_text || search_text.length < 2)) {
        return { content: [{ type: "text" as const, text: `Error: "search_text" (min 2 chars) is required for patch mode.` }], isError: true };
    }

    let resolvedPath: string;
    try {
        resolvedPath = safePath(engine.getProjectRoot(), file);
    } catch (err) {
        return {
            content: [{
                type: "text" as const,
                text: `Security error: ${(err as Error).message}`,
            }],
            isError: true,
        };
    }
    const guard = validatePath({ absolutePath: resolvedPath, projectRoot: engine.getProjectRoot(), toolName: "edit" });
    if (!guard.ok) {
        return { content: [{ type: "text" as const, text: `${guard.error}\nHint: ${guard.hint}` }], isError: true };
    }

    const lockResult = acquireFileLock(resolvedPath, "nreki_code:edit");
    if (!lockResult.acquired) {
        return {
            content: [{
                type: "text" as const,
                text:
                    `## Semantic Edit: BLOCKED\n\n` +
                    `File is currently locked by a concurrent edit (${lockResult.heldBy}, ${lockResult.heldForMs}ms ago).\n` +
                    `Wait for the current edit to complete and retry.`,
            }],
            isError: true,
        };
    }

    // A patch is matched against the current source: it needs no full read first
    // (the block cost a read turn for an edit that cannot touch unseen code).
    if (mode !== "patch" && deps.chronos && deps.chronos.isHighFriction(resolvedPath)) {
        if (!deps.chronos.hasReadUncompressed(resolvedPath, symbol)) {
            releaseFileLock(resolvedPath);
            return {
                content: [{
                    type: "text" as const,
                    text:
                        `## Edit Blocked - High Friction File\n\n` +
                        `File \`${path.basename(resolvedPath)}\` has high historical error rate.\n` +
                        `Required: read the full file before editing, with chronos recovery bypass.\n\n` +
                        `**Emit this exact JSON-RPC tool call:**\n` +
                        `\`\`\`json\n` +
                        `${chronosRecoveryCall(file)}\n` +
                        `\`\`\`\n\n` +
                        `After NREKI returns the file content, retry your edit.`,
                }],
                isError: true,
            };
        }
    }

    try {
        const parser = engine.getParser();

        const useKernel = await ensureKernelBooted(deps);

        const bypassGenerated = params._nreki_bypass === "generated_ok";
        const result = await semanticEdit(
            resolvedPath,
            symbol,
            hasNewCode ? new_code : undefined,
            parser,
            sandbox,
            engine.getProjectRoot(),
            mode,
            useKernel,
            search_text,
            replace_text,
            bypassGenerated,
        );

        if (!result.success || (useKernel && result.newContent === undefined)) {
            return {
                content: [{
                    type: "text" as const,
                    text:
                        `## Semantic Edit: FAILED\n\n` +
                        `**Symbol:** ${symbol}\n` +
                        `**File:** ${file}\n\n` +
                        `${result.error}`,
                }],
                isError: true,
            };
        }

        const kernelTracksStaged = useKernel && typeof deps.kernel?.getStagedWrites === "function";
        if (result.newContent !== undefined && !kernelTracksStaged) {
            engine.expectInternalEdit(resolvedPath, result.newContent);
        }

        // ─── NREKI Layer 2: Cross-file semantic verification ─────────
        let kernelResult: NrekiInterceptResult | undefined;
        let ttrdFeedback = "";
        const depScope: DependentsScope = { lookedUp: false, checked: 0, total: 0 };
        // Importers handed to the kernel with the edit: TypeScript ones are
        // type-checked, Go/Python ones are opened in their LSP sidecar.
        let dependentsToInject: string[] = [];
        let lspImportersUnknown = false;
        if (useKernel && deps.kernel) {
            const relPath = path.relative(engine.getProjectRoot(), resolvedPath).replace(/\\/g, "/");
            if (isLspCovered(deps.kernel, resolvedPath)) {
                // Go/Python, in every mode: gopls/pyright only report OPEN documents,
                // so the kernel opens the importers (plus the files of the same Go
                // package) before it measures the edit. It caps them and reports
                // how many it left out.
                try {
                    dependentsToInject = await engine.findDependents(relPath);
                } catch {
                    lspImportersUnknown = true;
                }
            } else if (deps.nrekiMode === "file") {
                // NREKI-INT-06: file mode used to type-check ONLY the edited file, so a
                // signature change breaking every importer was committed as [OK].
                try {
                    const { inside, outside } = await typeScriptImporters(deps, [relPath], await engine.findDependents(relPath));
                    dependentsToInject = inside.slice(0, DEPENDENT_CHECK_CAP);
                    Object.assign(depScope, { lookedUp: true, total: inside.length, notInProgram: outside });
                } catch {
                    dependentsToInject = [];
                }
            } else if (deps.nrekiMode === "hologram") {
                try {
                    const allDependents = await engine.findDependents(relPath);
                    Object.assign(depScope, { lookedUp: true, total: allDependents.length });
                    if (allDependents.length <= DEPENDENT_CHECK_CAP) {
                        dependentsToInject = allDependents;
                    } else {
                        // O(1) AST-based signature diff. The old split("\n")
                        // approach missed multiline exports (Prettier formatting) entirely.
                        // detectSignatureChange (already used at L206) + oldRawCode/newRawCode
                        // (already in semanticEdit result) = zero extra I/O, zero parser.
                        let sigChanged = symbol === TOP_LEVEL;
                        if (!sigChanged && (mode === "replace" || mode === "patch")) {
                            if (result.oldRawCode && result.newRawCode !== undefined) {
                                const oldExported = result.oldRawCode.trim().startsWith("export");
                                const mayExport = oldExported || /\bexport\b/.test(result.newRawCode);
                                if (mayExport && detectSignatureChange(result.oldRawCode, result.newRawCode)) {
                                    sigChanged = true;
                                }
                            }
                        } else if (result.newRawCode && result.newRawCode.trim().startsWith("export")) {
                            sigChanged = true;
                        }

                        if (sigChanged) {
                            releaseFileLock(resolvedPath);
                            return {
                                content: [{
                                    type: "text" as const,
                                    text: `Edit blocked: ${symbol === TOP_LEVEL ? "file-scope patch" : "signature change"} affects ${allDependents.length} files. ` +
                                        `Validating this cascade exceeds safe limits. ` +
                                        `Use batch_edit to migrate callers explicitly.`
                                }],
                                isError: true
                            };
                        }
                        dependentsToInject = [];
                    }
                } catch {
                    dependentsToInject = [];
                }
            } else if (deps.nrekiMode === "project") {
                // The program checks every file it has; the footer must not imply it
                // checked tests under another tsconfig, or plain JS.
                try {
                    depScope.notInProgram = await importersOutsideProgram(deps, [relPath]);
                } catch { /* graph unavailable: none known */ }
            }
            depScope.checked = dependentsToInject.length;

            try {
                kernelResult = await deps.kernel.interceptAtomicBatch([
                    { targetFile: resolvedPath, proposedContent: result.newContent!, baseContent: result.baseContent },
                ], dependentsToInject, params.compute_diff === true);

                const verifyResult = await processKernelResult(
                    kernelResult,
                    [resolvedPath],
                    deps,
                    `## Semantic Edit: BLOCKED BY NREKI (Layer 2)\n\n` +
                    `**Symbol:** ${symbol}\n` +
                    `**File:** ${file}\n\n`,
                );
                if (verifyResult.response) {
                    if (!kernelTracksStaged && result.newContent !== undefined) engine.cancelInternalEdit(resolvedPath, result.newContent);
                    return verifyResult.response;
                }
                ttrdFeedback = verifyResult.ttrdFeedback;

            } catch (kernelError) {
                if (!kernelTracksStaged && result.newContent !== undefined) engine.cancelInternalEdit(resolvedPath, result.newContent);
                logger.error(`Kernel error during edit verification: ${kernelError}`);
                try { await deps.kernel.rollbackAll(); } catch (e) {
                    logger.error(`Rollback after kernel crash also failed: ${e}`);
                }
                if (isConflictError(kernelError)) {
                    return {
                        content: [{ type: "text" as const, text: `## Edit: CONFLICT\n\n${(kernelError as Error).message}` }],
                        isError: true,
                    };
                }
                return {
                    content: [{
                        type: "text" as const,
                        text:
                            `## Edit: KERNEL ERROR\n\n` +
                            `The edit passed AST validation (Layer 1) but the kernel crashed during ` +
                            `cross-file semantic verification (Layer 2).\n\n` +
                            `**Error:** ${kernelError}\n\n` +
                            `The file was NOT modified. The kernel has been reset.\n` +
                            `Retry the edit, or apply manually if you trust the change.`,
                    }],
                    isError: true,
                };
            }
        }
        // ─── End NREKI Layer 2 ───────────────────────────────────────

        {
            const healerActed = useKernel && kernelResult?.healedFiles && kernelResult.healedFiles.length > 0;
            if (result.topologyChanged || healerActed) {
                engine.invalidateCachedGraph();
            }
        }

        engine.logUsage(
            "nreki_code:edit",
            estimateTokens(result.newRawCode ?? new_code),
            estimateTokens(result.newRawCode ?? new_code),
            result.tokensAvoided,
        );

        let blastRadiusWarning = "";
        if (symbol !== TOP_LEVEL && result.oldRawCode && result.newRawCode !== undefined && (mode === "replace" || mode === "patch")) {
            try {
                const sigChanged = result.newRawCode === ""
                    ? result.oldRawCode.trim().startsWith("export")
                    : detectSignatureChange(result.oldRawCode, result.newRawCode);
                if (sigChanged) {
                    const relPath = path.relative(engine.getProjectRoot(), resolvedPath).replace(/\\/g, "/");
                    const dependents = await engine.findDependents(relPath);
                    if (dependents.length > 0) {
                        blastRadiusWarning = formatBlastRadius(
                            `Signature of "${symbol}" changed`,
                            dependents,
                            verifiedImporters(dependents, {
                                kernelRan: useKernel && !!kernelResult,
                                kernel: deps.kernel,
                                mode: deps.nrekiMode,
                                injected: dependentsToInject,
                                degradedLanguages: kernelResult?.degradedLanguages,
                                lspCoverage: kernelResult?.lspCoverage,
                            }),
                        );
                    }
                }
            } catch { /* non-fatal */ }
        }

        // ─── FIEDLER BRIDGE GUARD (v₂ ≈ 0 detection) ────────────────
        let bridgeGuard = "";
        try {
            const graph = await engine.getDependencyGraph();
            if (graph.clusters) {
                const relPath = path.relative(engine.getProjectRoot(), resolvedPath).replace(/\\/g, "/");
                const cluster = graph.clusters.get(relPath);
                if (cluster === "bridge") {
                    const v2 = graph.v2Score?.get(relPath) || 0;
                    const inDeg = graph.inDegree.get(relPath) || 0;
                    bridgeGuard =
                        `\n[BRIDGE GUARD] ${relPath} (v2=${v2.toFixed(4)}) is a critical structural bridge ` +
                        `with ${inDeg} dependent(s). Fix dependents via batch_edit if signature changed.`;
                }
            }
        } catch { /* non-fatal: graph may not be available */ }

        // Dense M2M telemetry
        logger.info(`[EDIT] ${file}::${symbol} — saved ~${result.tokensAvoided} tokens`);

        const engramNotices = await collectEditedEngramNotices(engine, resolvedPath, result.baseContent, result.newContent);
        const webWarnings = await collectWebEditWarnings(engine, [{
            absPath: resolvedPath,
            before: result.baseContent,
            after: result.newContent,
        }]);
        let feedback = `[OK] ${file} modified: ${symbol} (${result.oldLines}→${result.newLines} lines)`;
        if (kernelResult?.errorText) feedback += `\n${kernelResult.errorText}`;
        if (kernelResult?.warnings?.length) feedback += `\n${kernelResult.warnings.join("\n")}`;
        if (ttrdFeedback) feedback += `\n[TTRD] ${ttrdFeedback.replace(/\n/g, " ").trim()}`;
        if (blastRadiusWarning) feedback += blastRadiusWarning;
        if (webWarnings.length > 0) feedback += `\n${webWarnings.join("\n")}`;
        if (bridgeGuard) feedback += bridgeGuard;
        if (engramNotices.length > 0) feedback += `\n${engramNotices.join("\n")}`;
        feedback += "\n" + buildValidationBanner({
            sessionOutput: deps.sessionOutput,
            kernelRan: useKernel && !!deps.kernel,
            reasonNoKernel: describeKernelUnavailable(!!deps.kernel, deps.nrekiMode),
            mode: deps.nrekiMode,
            files: [resolvedPath],
            coverage: deps.kernel ? (f) => deps.kernel!.getSemanticCoverage(f) : undefined,
            degradedLanguages: kernelResult?.degradedLanguages,
            dependents: depScope,
            lspCoverage: kernelResult?.lspCoverage,
            lspImportersUnknown,
            exportedApiUnchanged: kernelResult?.exportedApiUnchanged,
            declaresGlobals: kernelResult?.declaresGlobals,
            programChanged: kernelResult?.programChanged,
            healedOthers: healedOthers(kernelResult, [resolvedPath]),
        });

        return {
            content: [{
                type: "text" as const,
                text: feedback.trim(),
            }],
        };
    } finally {
        releaseFileLock(resolvedPath);
    }
}

// ─── Batch Edit ─────────────────────────────────────────────────────

export async function handleBatchEdit(
    params: CodeParams,
    deps: RouterDependencies,
): Promise<McpToolResponse> {
    const { engine, sandbox } = deps;
    await engine.initialize();

    const edits = params.edits;
    if (!edits || edits.length === 0) {
        return {
            content: [{
                type: "text" as const,
                text: `Error: "edits" array is required for batch_edit.`,
            }],
            isError: true,
        };
    }

    for (let i = 0; i < edits.length; i++) {
        const e = edits[i];
        if (!e.path || !e.symbol) {
            return {
                content: [{
                    type: "text" as const,
                    text: `Error: edit[${i}] missing required fields (path, symbol).`,
                }],
                isError: true,
            };
        }
        const editMode = e.mode ?? "replace";
        if (editMode === "replace" && typeof e.new_code !== "string") {
            return {
                content: [{
                    type: "text" as const,
                    text: `Error: edit[${i}] missing "new_code" (required for replace mode; pass "" to delete the symbol).`,
                }],
                isError: true,
            };
        }
        if ((editMode === "insert_before" || editMode === "insert_after") && !e.new_code) {
            return {
                content: [{
                    type: "text" as const,
                    text: `Error: edit[${i}] missing "new_code" (non-empty string required for ${editMode} mode).`,
                }],
                isError: true,
            };
        }
        if (editMode === "patch" && (!e.search_text || e.search_text.length < 2)) {
            return {
                content: [{
                    type: "text" as const,
                    text: `Error: edit[${i}] missing "search_text" (min 2 chars required for patch mode).`,
                }],
                isError: true,
            };
        }
    }

    const editsByPath = new Map<string, typeof edits>();
    for (const e of edits) {
        try {
            const resolved = safePath(engine.getProjectRoot(), e.path);
            const guard = validatePath({ absolutePath: resolved, projectRoot: engine.getProjectRoot(), toolName: "batch_edit" });
            if (!guard.ok) {
                return { content: [{ type: "text" as const, text: `${guard.error}\nHint: ${guard.hint}` }], isError: true };
            }
            const fileEdits = editsByPath.get(resolved) ?? [];
            fileEdits.push(e);
            editsByPath.set(resolved, fileEdits);
        } catch (err) {
            return {
                content: [{ type: "text" as const, text: `Security error in edit path "${e.path}": ${(err as Error).message}` }],
                isError: true,
            };
        }
    }

    const uniquePaths = [...editsByPath.keys()].sort();
    const acquiredLocks: string[] = [];
    for (const p of uniquePaths) {
        const lock = acquireFileLock(p, "nreki_code:batch_edit");
        if (!lock.acquired) {
            for (const rp of acquiredLocks) releaseFileLock(rp);
            return {
                content: [{ type: "text" as const, text:
                    `## Batch Edit: BLOCKED\n\n` +
                    `File \`${path.relative(engine.getProjectRoot(), p)}\` is locked by another edit (${lock.heldBy}, ${lock.heldForMs}ms).\n` +
                    `Wait for it to finish, then resend the full batch.`
                }],
                isError: true,
            };
        }
        acquiredLocks.push(p);
    }

    if (deps.chronos) {
        for (const [p, fileEdits] of editsByPath) {
            const chronos = deps.chronos;
            if (!chronos.isHighFriction(p) || chronos.hasReadUncompressed(p)) continue;
            const unseen = fileEdits.some(edit => edit.mode !== "patch" && !chronos.hasReadUncompressed(p, edit.symbol));
            if (unseen) {
                for (const rp of acquiredLocks) releaseFileLock(rp);
                return {
                    content: [{
                        type: "text" as const,
                        text:
                            `## Edit Blocked - High Friction File\n\n` +
                            `File \`${path.relative(engine.getProjectRoot(), p)}\` has high historical error rate.\n` +
                            `Required: read the full file before editing, with chronos recovery bypass.\n\n` +
                            `**Emit this exact JSON-RPC tool call:**\n` +
                            `\`\`\`json\n` +
                            `${chronosRecoveryCall(path.relative(engine.getProjectRoot(), p))}\n` +
                            `\`\`\`\n\n` +
                            `After NREKI returns the file content, retry your batch edit.`,
                    }],
                    isError: true,
                };
            }
        }
    }

    try {
        const parser = engine.getParser();
        const batchOps: BatchEditOp[] = edits.map(e => ({
            path: e.path,
            symbol: e.symbol,
            new_code: e.new_code,
            mode: (e.mode && ["replace", "insert_before", "insert_after", "patch"].includes(e.mode))
                ? e.mode as EditMode
                : "replace",
            search_text: e.search_text,
            replace_text: e.replace_text,
        }));

        const useKernel = await ensureKernelBooted(deps);
        const bypassGenerated = params._nreki_bypass === "generated_ok";

        const result = await batchSemanticEdit(batchOps, parser, sandbox, engine.getProjectRoot(), useKernel, bypassGenerated);

        if (!result.success || (useKernel && !result.vfs)) {
            return {
                content: [{
                    type: "text" as const,
                    text:
                        `## Batch Edit: TRANSACTION ABORTED\n\n` +
                        `**Edits requested:** ${result.editCount}\n` +
                        `**Files involved:** ${result.fileCount}\n\n` +
                        `${result.error}\n\n` +
                        `No files were modified.`,
                }],
                isError: true,
            };
        }

        const kernelTracksBatchStaged = useKernel && typeof deps.kernel?.getStagedWrites === "function";
        if (result.vfs && !kernelTracksBatchStaged) {
            for (const [vfsPath, virtualContent] of result.vfs.entries()) {
                engine.expectInternalEdit(vfsPath, virtualContent);
            }
        }

        // ─── NREKI Layer 2: Cross-file semantic verification ─────────
        let batchKernelResult: NrekiInterceptResult | undefined;
        let batchTtrdFeedback = "";
        const batchDepScope: DependentsScope = { lookedUp: false, checked: 0, total: 0 };
        // Importers handed to the kernel with the batch (TS: type-checked; Go/Python: opened in the LSP).
        let batchInjected: string[] = [];
        let batchLspImportersUnknown = false;
        if (useKernel && deps.kernel) {
            try {
                const kernelEdits: Array<{ targetFile: string; proposedContent: string | null; baseContent?: string }> = [];
                for (const [filePath, content] of result.vfs!.entries()) {
                    kernelEdits.push({ targetFile: filePath, proposedContent: content, baseContent: result.baseContents?.get(filePath) });
                }

                // result.files are OS-relative (backslashes on Windows); the graph is POSIX.
                const batchFiles = new Set(result.files.map(f => f.replace(/\\/g, "/")));
                const isLspFile = (rel: string): boolean => isLspCovered(deps.kernel!, rel);

                // Go/Python files, in every mode: their importers are opened in the
                // LSP sidecar with the edit (it only reports open documents).
                const lspDependents = new Set<string>();
                try {
                    for (const fp of batchFiles) {
                        if (!isLspFile(fp)) continue;
                        for (const d of await engine.findDependents(fp)) {
                            if (!batchFiles.has(d)) lspDependents.add(d);
                        }
                    }
                } catch {
                    batchLspImportersUnknown = true;
                }

                let batchDependents: string[] = [];
                if (deps.nrekiMode === "file" || deps.nrekiMode === "hologram") {
                    let sigChanged = false;
                    let allDepSet: Set<string> | undefined;
                    try {
                        for (const edit of batchOps) {
                            if (edit.mode && edit.mode !== "replace" && edit.mode !== "patch") continue;
                            if (isLspFile(edit.path)) continue; // the importer cap below is TypeScript's
                            if (edit.symbol === TOP_LEVEL) { sigChanged = true; break; }
                            const key = `${safePath(engine.getProjectRoot(), edit.path)}::${edit.symbol}`;
                            const oldRaw = result.oldRawCodes?.get(key);
                            const newRaw = result.newRawCodes?.get(key);
                            if (oldRaw && newRaw !== undefined) {
                                if (newRaw === "" ? oldRaw.trim().startsWith("export") : detectSignatureChange(oldRaw, newRaw)) sigChanged = true;
                            }
                        }
                        allDepSet = new Set<string>();
                        for (const fp of batchFiles) {
                            if (isLspFile(fp)) continue;
                            for (const d of await engine.findDependents(fp)) allDepSet.add(d);
                        }
                        for (const fp of batchFiles) allDepSet.delete(fp);
                        let notInProgram = 0;
                        if (deps.nrekiMode === "file") {
                            const tsFiles = [...batchFiles].filter(fp => !isLspFile(fp));
                            const { inside, outside } = await typeScriptImporters(deps, tsFiles, allDepSet);
                            allDepSet = new Set(inside.filter(d => !batchFiles.has(d)));
                            notInProgram = outside;
                        }
                        Object.assign(batchDepScope, { lookedUp: true, total: allDepSet.size, notInProgram });
                    } catch { /* graph unavailable — reported in the banner */ }

                    if (allDepSet) {
                        if (allDepSet.size <= DEPENDENT_CHECK_CAP) {
                            batchDependents = [...allDepSet];
                        } else if (deps.nrekiMode === "file") {
                            batchDependents = [...allDepSet].slice(0, DEPENDENT_CHECK_CAP);
                        } else if (sigChanged) {
                            // NREKI-INT-06: mirror handleEdit. The batch path used to fall
                            // through with ZERO dependents and commit, leaving every caller
                            // outside the batch unvalidated.
                            if (!kernelTracksBatchStaged) {
                                for (const [vfsPath, virtualContent] of result.vfs!.entries()) {
                                    engine.cancelInternalEdit(vfsPath, virtualContent);
                                }
                            }
                            return {
                                content: [{
                                    type: "text" as const,
                                    text:
                                        `## Batch Edit: BLOCKED\n\n` +
                                        `${batchOps.some(e => e.symbol === TOP_LEVEL) ? "File-scope patch" : "Signature change"} affects ${allDepSet.size} importer(s) outside this batch ` +
                                        `(hologram mode validates at most ${DEPENDENT_CHECK_CAP}). ` +
                                        `Add the affected callers to the batch until ≤ ${DEPENDENT_CHECK_CAP} remain outside, ` +
                                        `or split the change. No files were modified.`,
                                }],
                                isError: true,
                            };
                        }
                    }
                } else if (deps.nrekiMode === "project") {
                    // As in handleEdit: importers the program never checks are reported.
                    try {
                        batchDepScope.notInProgram = await importersOutsideProgram(deps, [...batchFiles].filter(fp => !isLspFile(fp)));
                    } catch { /* graph unavailable: none known */ }
                }
                batchDepScope.checked = batchDependents.length;
                batchInjected = [...batchDependents, ...lspDependents];

                if (kernelEdits.length > 0) {
                    batchKernelResult = await deps.kernel.interceptAtomicBatch(kernelEdits, batchInjected, params.compute_diff === true);
                    const committedFiles = Array.from(result.vfs!.keys());

                    const verifyResult = await processKernelResult(
                        batchKernelResult,
                        committedFiles,
                        deps,
                        `## Batch Edit: BLOCKED BY NREKI (Layer 2)\n\n` +
                        `**Edits attempted:** ${result.editCount}\n` +
                        `**Files involved:** ${result.fileCount}\n\n`,
                    );
                    if (verifyResult.response) {
                        if (result.vfs && !kernelTracksBatchStaged) {
                            for (const [vfsPath, virtualContent] of result.vfs.entries()) {
                                engine.cancelInternalEdit(vfsPath, virtualContent);
                            }
                        }
                        return verifyResult.response;
                    }
                    batchTtrdFeedback = verifyResult.ttrdFeedback;
                }
            } catch (kernelError) {
                if (result.vfs && !kernelTracksBatchStaged) {
                    for (const [vfsPath, virtualContent] of result.vfs.entries()) {
                        engine.cancelInternalEdit(vfsPath, virtualContent);
                    }
                }
                logger.error(`Kernel error during batch verification: ${kernelError}`);
                try { await deps.kernel.rollbackAll(); } catch (e) {
                    logger.error(`Rollback after kernel crash also failed: ${e}`);
                }
                for (const rp of acquiredLocks) releaseFileLock(rp);
                if (isConflictError(kernelError)) {
                    return {
                        content: [{ type: "text" as const, text: `## Batch Edit: CONFLICT\n\n${(kernelError as Error).message}` }],
                        isError: true,
                    };
                }
                return {
                    content: [{
                        type: "text" as const,
                        text:
                            `## Batch Edit: KERNEL ERROR\n\n` +
                            `All ${result.editCount} edits passed AST validation (Layer 1) but the kernel ` +
                            `crashed during cross-file semantic verification (Layer 2).\n\n` +
                            `**Error:** ${kernelError}\n\n` +
                            `No files were modified. The kernel has been reset.\n` +
                            `Retry the batch edit, or apply edits individually.`,
                    }],
                    isError: true,
                };
            }
        }
        // ─── End NREKI Layer 2 ───────────────────────────────────────

        {
            const healerActed = useKernel && batchKernelResult?.healedFiles && batchKernelResult.healedFiles.length > 0;
            if (result.topologyChanged || healerActed) {
                engine.invalidateCachedGraph();
            }
        }

        let blastRadiusWarning = "";
        if (result.oldRawCodes && result.newRawCodes) {
            try {
                const changedSymbols = new Set<string>();
                for (const edit of batchOps) {
                    if (edit.symbol === TOP_LEVEL) continue;
                    if (edit.mode && edit.mode !== "replace" && edit.mode !== "patch") continue;
                    const key = `${safePath(engine.getProjectRoot(), edit.path)}::${edit.symbol}`;
                    const oldRaw = result.oldRawCodes.get(key);
                    const newRaw = result.newRawCodes.get(key);
                    if (oldRaw && newRaw !== undefined) {
                        const changed = newRaw === "" ? oldRaw.trim().startsWith("export") : detectSignatureChange(oldRaw, newRaw);
                        if (changed) changedSymbols.add(edit.symbol);
                    }
                }
                if (changedSymbols.size > 0) {
                    const allDependents = new Set<string>();
                    for (const filePath of result.files) {
                        try {
                            const fileDeps = await engine.findDependents(filePath);
                            for (const d of fileDeps) allDependents.add(d);
                        } catch { /* non-fatal */ }
                    }
                    for (const f of result.files) allDependents.delete(f.replace(/\\/g, "/"));

                    const importers = [...allDependents];
                    blastRadiusWarning = formatBlastRadius(
                        `Signature changed: ${[...changedSymbols].join(", ")}`,
                        importers,
                        verifiedImporters(importers, {
                            kernelRan: useKernel && !!batchKernelResult,
                            kernel: deps.kernel,
                            mode: deps.nrekiMode,
                            injected: batchInjected,
                            degradedLanguages: batchKernelResult?.degradedLanguages,
                            lspCoverage: batchKernelResult?.lspCoverage,
                        }),
                    );
                }
            } catch { /* non-fatal */ }
        }

        logger.info(`[BATCH_EDIT] ${result.fileCount} files — complete`);

        const batchEngramNotices: string[] = [];
        const webEditEntries: Array<{ absPath: string; before?: string; after?: string }> = [];
        for (const [file, before] of result.baseContents ?? []) {
            const after = result.vfs?.get(file);
            webEditEntries.push({ absPath: file, before, after });
            const notices = await collectEditedEngramNotices(engine, file, before, after);
            if (notices.length && result.fileCount > 1) batchEngramNotices.push(path.relative(engine.getProjectRoot(), file));
            batchEngramNotices.push(...notices);
        }
        const batchWebWarnings = await collectWebEditWarnings(engine, webEditEntries);

        // POSIX separators: a Windows "\" is escaped to "\\" by every JSON transport.
        let feedback = `[OK] ${result.fileCount} files modified: ${result.files.map(f => f.replace(/\\/g, "/")).join(", ")}`;
        // NREKI-GAR-02: batch_edit is the path agents are told to use, yet it dropped
        // auto-heal notices (incl. collateral files NREKI patched on disk), LSP
        // offline/failed warnings and Python/Go TTRD alerts. handleEdit always had them.
        if (batchKernelResult?.errorText) feedback += `\n${batchKernelResult.errorText}`;
        if (batchKernelResult?.warnings?.length) feedback += `\n${batchKernelResult.warnings.join("\n")}`;
        if (batchTtrdFeedback) feedback += `\n[TTRD] ${batchTtrdFeedback.replace(/\n/g, " ").trim()}`;
        if (blastRadiusWarning) feedback += blastRadiusWarning;
        if (batchWebWarnings.length > 0) feedback += `\n${batchWebWarnings.join("\n")}`;
        if (batchEngramNotices.length > 0) feedback += `\n${batchEngramNotices.join("\n")}`;
        feedback += "\n" + buildValidationBanner({
            sessionOutput: deps.sessionOutput,
            kernelRan: useKernel && !!deps.kernel,
            reasonNoKernel: describeKernelUnavailable(!!deps.kernel, deps.nrekiMode),
            mode: deps.nrekiMode,
            files: result.vfs ? [...result.vfs.keys()] : result.files,
            coverage: deps.kernel ? (f) => deps.kernel!.getSemanticCoverage(f) : undefined,
            degradedLanguages: batchKernelResult?.degradedLanguages,
            dependents: batchDepScope,
            lspCoverage: batchKernelResult?.lspCoverage,
            lspImportersUnknown: batchLspImportersUnknown,
            exportedApiUnchanged: batchKernelResult?.exportedApiUnchanged,
            declaresGlobals: batchKernelResult?.declaresGlobals,
            programChanged: batchKernelResult?.programChanged,
            healedOthers: healedOthers(batchKernelResult, result.vfs ? [...result.vfs.keys()] : result.files),
        });

        const finalBatchText = feedback.trim();
        const batchOutTok = estimateTokens(finalBatchText);
        let rawAvoided = 0;
        for (const before of result.baseContents?.values() ?? []) rawAvoided += estimateTokens(before);
        engine.logUsage("nreki_code:batch_edit", batchOutTok, batchOutTok, Math.max(0, rawAvoided - batchOutTok));

        return {
            content: [{
                type: "text" as const,
                text: finalBatchText,
            }],
        };
    } finally {
        for (const p of acquiredLocks) releaseFileLock(p);
    }
}
