/**
 * code/read.ts - handleRead + handleCompress handlers.
 */

import fs from "fs";
import path from "path";
import type { McpToolResponse, CodeParams, RouterDependencies } from "../../router.js";
import type { CompressionLevel, AdvancedCompressionResult } from "../../compressor.js";
import { estimateTokens } from "../../utils/token-estimator.js";
import { safePath } from "../../utils/path-jail.js";
import { shouldProcess } from "../../utils/file-filter.js";
import { readSource } from "../../utils/read-source.js";
import { extractDependencies, cleanSignature, isSensitiveSignature } from "../../utils/imports.js";
import { tfcCompress } from "../../compressor-foveal.js";
import { validatePath } from "../../utils/path-guard.js";
import { visibleEngramsForFile } from "../../utils/engram-identity.js";
import { inspectGeneratedFileOnRead } from "../../utils/generated-guard.js";

async function readNotes(deps: RouterDependencies, file: string, content: string, focused?: ReadonlySet<string>): Promise<string> {
    const notes = await visibleEngramsForFile(deps.engine, file, content, focused);
    const generated = inspectGeneratedFileOnRead(deps.engine.getProjectRoot(), file, content);
    return notes.map(note => `\n[Engram ${note.qualified}]: ${note.insight}`).join("") + (generated ? "\n" + generated : "");
}

// ─── Honest compression labels ──────────────────────────────────────
//
// v12.1.0: headers used to report a CHARACTER reduction and never said what
// was dropped, so a medium "read" (signatures + ≤5 key lines per symbol) was
// easy to mistake for the file. Measured on 10 real files it answered 11/30
// questions whose answer was in the code.

const SKELETON_HINT = `Bodies omitted — exact code: compress focus:"<symbol>"; whole file: read (verbatim by default).`;

function percentFewer(before: number, after: number): number {
    return before > 0 ? Math.max(0, Math.round((1 - after / before) * 100)) : 0;
}

/** What an AdvancedCompressor output contains, in tokens, plainly. */
function describeAdvanced(result: AdvancedCompressionResult, originalTokens: number,
    outTokens = estimateTokens(result.compressed)): { label: string; skeleton: boolean } {
    const skeleton = result.breakdown.structuralReduction > 0;
    const what = result.htmlView === "outline" ? "SKELETON: HTML elements with line ranges, comments preserved"
        : result.htmlView === "source" ? "HTML source verbatim"
        : !skeleton
        ? "code verbatim minus comments/docstrings/logging (whitespace normalized)"
        : result.level === "aggressive"
            ? "SKELETON: signatures only, bodies replaced by stubs"
            : "SKELETON: signatures + up to 5 key lines per symbol, most body logic omitted";
    return {
        label: `${what}. ${originalTokens.toLocaleString()} → ${outTokens.toLocaleString()} tokens (${percentFewer(originalTokens, outTokens)}% fewer)`,
        skeleton,
    };
}

const TIER_LABEL: Record<1 | 2 | 3, string> = {
    1: "SKELETON: signatures only, bodies omitted",
    2: "SKELETON: signatures + key lines, most body logic omitted",
    3: "SKELETON: signatures + docs + key lines, most body logic omitted",
};

// ─── Read ───────────────────────────────────────────────────────────

export async function handleRead(
    params: CodeParams,
    deps: RouterDependencies,
): Promise<McpToolResponse> {
    const { engine } = deps;
    await engine.initialize();

    // read + focus asks for symbols, not the file. focus used to be ignored:
    // four reads returned four whole files (4,764 tokens) in the 2026-11-13
    // Codex A/B, where the four symbols were ~300 tokens.
    if (params.search_text !== undefined || (typeof params.focus === "string" && params.focus.trim() !== "" && params.compress !== true && !params.level)) {
        return handleCompress(params, deps);
    }

    const file_path = params.path ?? "";
    let resolvedPath: string;
    try {
        resolvedPath = safePath(engine.getProjectRoot(), file_path);
    } catch (err) {
        return {
            content: [{
                type: "text" as const,
                text: `Security error: ${(err as Error).message}`,
            }],
            isError: true,
        };
    }

    try {
        const guard = validatePath({
            absolutePath: resolvedPath,
            userPath: file_path,
            projectRoot: engine.getProjectRoot(),
            toolName: "read",
        });
        if (!guard.ok) {
            return {
                content: [{ type: "text" as const, text: `${guard.error}\nHint: ${guard.hint}` }],
                isError: true,
            };
        }
        const stat = fs.statSync(resolvedPath);

        const filterResult = shouldProcess(resolvedPath, stat.size);
        if (!filterResult.process) {
            return {
                content: [{
                    type: "text" as const,
                    text: `File skipped: ${filterResult.reason}`,
                }],
            };
        }

        const rawContent = readSource(resolvedPath);
        const notes = await readNotes(deps, resolvedPath, rawContent);

        const autoContext = params.auto_context === true;
        let autoContextBlock = "";
        let extraTokens = notes ? estimateTokens(notes) : 0;

        if (autoContext) {
            try {
                const ext = path.extname(resolvedPath).toLowerCase();
                const depsList = extractDependencies(rawContent, ext);

                if (depsList.length > 0) {
                    const rawSignatures = engine.resolveImportSignatures(depsList.slice(0, 15));
                    const safeSigs = rawSignatures
                        .map(s => `- \`${cleanSignature(s.raw)}\` (from ${path.basename(s.path)})`)
                        .filter(s => !isSensitiveSignature(s));

                    if (safeSigs.length > 0) {
                        autoContextBlock =
                            `\n\n### Related Signatures (auto-detected, may be incomplete)\n` +
                            `NREKI resolved these external dependencies imported in this file:\n` +
                            safeSigs.join("\n");
                        extraTokens += estimateTokens(autoContextBlock);
                        engine.incrementAutoContext();
                    }
                }
            } catch {
                // Never crash on auto-context failure
            }
        }

        // Verbatim reads count too: the heartbeat and context pressure are driven
        // by total_output, and only the compressed paths used to log (T-01).
        const lineCount = rawContent.split("\n").length;
        const verbatim = (label: string): McpToolResponse => {
            engine.markFileRead(resolvedPath);
            if (deps.chronos) deps.chronos.markReadUncompressed(resolvedPath);
            deps.enforcer?.registerRawRead(resolvedPath);
            const session = deps.sessionOutput;
            const delta = session && params.since ? session.delta(params.since, resolvedPath, rawContent) : undefined;
            const useDelta = delta !== undefined && estimateTokens(delta) < estimateTokens(rawContent);
            const body = useDelta ? delta : rawContent;
            const receipt = session && !useDelta ? session.remember([{ file: resolvedPath, start: 1, body }]) : "";
            const jit = deps.chronos?.getContextWarnings(resolvedPath) ?? "";
            const text = `${path.basename(resolvedPath)} (${useDelta ? "unseen lines" : label})${notes}\n\n${jit}\`\`\`\n${body}\n\`\`\`` +
                autoContextBlock + (receipt ? `\nRead receipt: ${receipt}` : "");
            const tokens = estimateTokens(text);
            engine.logUsage("nreki_read", tokens, tokens, useDelta ? Math.max(0, estimateTokens(rawContent) - tokens) : 0);
            return { content: [{ type: "text", text }] };
        };
        if (stat.size < 1024 || lineCount < 100) {
            return verbatim(`raw, ${lineCount}L`);
        }

        // v12.1.0: verbatim by default. A skeleton is opt-in (compress:true or an
        // explicit level); files >12k tokens still get the AUTO-SHIELD below.
        const compress = params.compress === true || typeof params.level === "string";
        const level: CompressionLevel = (typeof params.level === "string" &&
            ["light", "medium", "aggressive"].includes(params.level))
            ? params.level as CompressionLevel
            : "medium";

        if (!compress) {
            const forceRaw = params._nreki_bypass === "chronos_recovery";
            const fullTokens = estimateTokens(rawContent);

            // ─── ZERO-BOUNCE I/O (v9.0) ─────────────────────────────
            if (!forceRaw && fullTokens > 12000) {
                const zbResult = await engine.compressFileAdvanced(resolvedPath, "medium", rawContent);
                engine.markFileRead(resolvedPath);
                // CRITICAL: Do NOT call chronos.markReadUncompressed here.
                // The agent did not see the raw logic. Edit gating stays active for fragile files.

                engine.logUsage(
                    "nreki_read",
                    estimateTokens(zbResult.compressed) + extraTokens,
                    estimateTokens(zbResult.compressed) + extraTokens,
                    Math.max(0, zbResult.tokensSaved - extraTokens),
                );

                const shield = describeAdvanced(zbResult, fullTokens);
                return {
                    content: [{
                        type: "text" as const,
                        text:
                            `[AUTO-SHIELD: File >12k tokens (${fullTokens.toLocaleString()}t) — returned compressed, NOT verbatim. ` +
                            `${shield.label}. To inspect bodies, use compress with focus:"<symbol>".]${notes}\n\n` +
                            `\`\`\`\n${zbResult.compressed}\n\`\`\`` +
                            (autoContextBlock ? `\n\n${autoContextBlock}` : ""),
                    }],
                };
            }
            // ─── END ZERO-BOUNCE ─────────────────────────────────────

            return verbatim("raw");
        }

        const result = await engine.compressFileAdvanced(resolvedPath, level, rawContent);
        engine.markFileRead(resolvedPath);
        const saved = result.tokensSaved;

        engine.logUsage(
            "nreki_read",
            estimateTokens(result.compressed) + extraTokens,
            estimateTokens(result.compressed) + extraTokens,
            Math.max(0, saved - extraTokens),
        );

        const mapHint = level === "aggressive"
            ? "See nreki_navigate action:\"map\" for full project structure. Showing only the requested code:\n\n"
            : "";

        const jitWarning = deps.chronos ? deps.chronos.getContextWarnings(resolvedPath) : "";
        const described = describeAdvanced(result, estimateTokens(rawContent));

        return {
            content: [{
                type: "text" as const,
                text:
                    `${path.basename(resolvedPath)} (${level}) — ${described.label}.${notes}\n` +
                    (described.skeleton ? `${SKELETON_HINT}\n` : "") + `\n` +
                    mapHint +
                    jitWarning +
                    `\`\`\`\n${result.compressed}\n\`\`\`\n\n` +
                    autoContextBlock,
            }],
        };
    } catch (err) {
        return {
            content: [{
                type: "text" as const,
                text: `Error reading ${file_path}: ${(err as Error).message}`,
            }],
            // READ_ONLY_ACTIONS skip the text heuristic in the circuit breaker;
            // without the explicit flag ENOENT loops were recorded as successes.
            isError: true,
        };
    }
}

// ─── Compress ───────────────────────────────────────────────────────

export async function handleCompress(
    params: CodeParams,
    deps: RouterDependencies,
): Promise<McpToolResponse> {
    const { engine } = deps;
    await engine.initialize();

    const file_path = params.path ?? "";
    let resolvedPath: string;
    try {
        resolvedPath = safePath(engine.getProjectRoot(), file_path);
    } catch (err) {
        return {
            content: [{
                type: "text" as const,
                text: `Security error: ${(err as Error).message}`,
            }],
            isError: true,
        };
    }

    try {
        const guard = validatePath({
            absolutePath: resolvedPath,
            userPath: file_path,
            projectRoot: engine.getProjectRoot(),
            toolName: "compress",
        });
        if (!guard.ok) {
            return {
                content: [{ type: "text" as const, text: `${guard.error}\nHint: ${guard.hint}` }],
                isError: true,
            };
        }

        const compression_level = typeof params.level === "string" &&
            ["light", "medium", "aggressive"].includes(params.level)
            ? params.level as CompressionLevel
            : undefined;

        const focus = typeof params.focus === "string" ? params.focus : undefined;

        const literal = params.search_text;
        if (literal !== undefined && (!focus?.trim() || !literal.trim() || literal.length > 200 || /[\r\n]/.test(literal))) {
            return { content: [{ type: "text", text: "Source excerpts require focus and a single-line search_text of 1 to 200 characters." }], isError: true };
        }
        const engramBlock = (content: string, focused?: ReadonlySet<string>) => readNotes(deps, resolvedPath, content, focused);
        const readReceipt = (ranges: Array<{ start: number; body: string }>): string => deps.sessionOutput
            ? `\nRead receipt: ${deps.sessionOutput.remember(ranges.map(range => ({ ...range, file: resolvedPath })))}` : "";
        const logCompression = (tool: string, code: string, saved: number, notes: string): number => {
            const noteTokens = notes ? estimateTokens(notes) : 0;
            const shown = estimateTokens(code) + noteTokens;
            engine.logUsage(tool, shown, shown, Math.max(0, saved - noteTokens));
            return shown;
        };

        // Small file bypass for compress
        if (!focus) {
            const rawForBypass = readSource(resolvedPath);
            const bypassLineCount = rawForBypass.split("\n").length;
            if (bypassLineCount < 100) {
                engine.markFileRead(resolvedPath);
                deps.enforcer?.registerRawRead(resolvedPath);
                deps.chronos?.markReadUncompressed(resolvedPath);
                const notes = await engramBlock(rawForBypass) + readReceipt([{ start: 1, body: rawForBypass }]);
                logCompression("nreki_compress", rawForBypass, 0, notes);
                return {
                    content: [{
                        type: "text" as const,
                        text: `${path.basename(resolvedPath)} (raw, ${bypassLineCount}L — below threshold)${notes}\n\n\`\`\`\n${rawForBypass}\n\`\`\``,
                    }],
                };
            }
        }

        // TFC-PRO INJECTION
        if (focus) {
            // Sprint 8.0 control arm (eval-only): FOVEAL_OFF=1 skips the
            // tfcCompress invocation entirely and returns the raw file so the
            // foveal_off arm measures a vanilla read. When FOVEAL_OFF is unset
            // or != "1" this branch is never taken and the path below is
            // byte-identical to pre-Sprint-8.0 behaviour. See
            // scripts/eval-phase8/prereg-erratum-01.md.
            if (process.env.FOVEAL_OFF === "1" && literal === undefined) {
                const rawForControl = readSource(resolvedPath);
                engine.markFileRead(resolvedPath);
                deps.enforcer?.registerRawRead(resolvedPath);
                deps.chronos?.markReadUncompressed(resolvedPath);
                const notes = await engramBlock(rawForControl) + readReceipt([{ start: 1, body: rawForControl }]);
                logCompression("nreki_compress_tfc", rawForControl, 0, notes);
                return {
                    content: [{
                        type: "text" as const,
                        text: `${path.basename(resolvedPath)} (raw, FOVEAL_OFF control arm)${notes}\n\n\`\`\`\n${rawForControl}\n\`\`\``,
                    }],
                };
            }

            const ext = path.extname(resolvedPath).toLowerCase();
            const isWeb = [".css", ".html", ".htm", ".json"].includes(ext);

            if (!isWeb && focus && /\s/.test(focus) && !focus.includes(",")) {
                return {
                    content: [{
                        type: "text" as const,
                        text: `Error: focus="${focus}" appears to be multiple symbols separated by spaces. Use comma-separated format: focus:"a,b,c". For exact strings with spaces, this validation only triggers in non-web file types.`
                    }],
                    isError: true,
                };
            }

            const content = readSource(resolvedPath);
            // Phase 4 Markov Blanket Foveal cross-file params (Furia round 12).
            const tfcPayload = await tfcCompress(resolvedPath, content, focus, engine, {
                walkDepth: params.walk_depth,
                maxCrossFile: params.max_cross_file,
                searchText: literal,
            });

            const missing = tfcPayload.kind !== "not_found" && tfcPayload.missing?.length
                ? `\nFocus not found: ${tfcPayload.missing.join(", ")}.` : "";
            if (tfcPayload.kind === "excerpts") {
                const notes = await engramBlock(content, new Set(tfcPayload.symbols));
                const receipt = tfcPayload.delivered.length ? readReceipt(tfcPayload.delivered) : "";
                const cap = tfcPayload.truncated ? "\nParser limit reached; additional definitions may exist." : "";
                const text = `${path.basename(resolvedPath)} (source excerpts)${missing}${cap}${notes}\n${tfcPayload.text}${receipt}`;
                const count = estimateTokens(text);
                engine.logUsage("nreki_compress_excerpt", count, count, 0);
                return { content: [{ type: "text", text }] };
            }
            if (tfcPayload.kind === "success") {
                const tfcResult = tfcPayload.data;
                engine.markFileRead(resolvedPath);
                deps.enforcer?.registerFocusedSymbols(resolvedPath, tfcResult.zones.qualifiedFoveas);
                deps.chronos?.markReadUncompressed(resolvedPath, tfcResult.zones.qualifiedFoveas);

                // One header line. The char/zone statistics it carried were for
                // humans; the agent pays them on every later request.
                const name = path.basename(resolvedPath);
                const whole = tfcResult.compressed === content;
                if (whole) {
                    deps.enforcer?.registerRawRead(resolvedPath);
                    deps.chronos?.markReadUncompressed(resolvedPath);
                }
                const header = whole
                    ? `${name} (whole file, ${content.split("\n").length}L)`
                    : `${name} [${tfcResult.zones.foveas.join(", ")}]` +
                        (tfcResult.zones.darkMatterLines > 0 ? ` — ${tfcResult.zones.darkMatterLines} unrelated lines omitted` : "");

                const notes = await engramBlock(content, whole ? undefined : new Set(tfcResult.zones.qualifiedFoveas)) +
                    readReceipt(tfcResult.delivered);
                engine.recordFileCompression(resolvedPath, content, tfcResult.tokensSaved);
                logCompression("nreki_compress_tfc", tfcResult.compressed, tfcResult.tokensSaved, notes);
                return {
                    content: [{
                        type: "text" as const,
                        text: `${header}${missing}${notes}\n\n\`\`\`\n${tfcResult.compressed}\n\`\`\``,
                    }],
                };
            } else if (tfcPayload.kind === "shield_tripped") {
                // The focus is most of the file: the file itself is barely larger
                // than any view of it. It used to answer an ERROR asking for a
                // second call (action:"read"), i.e. one more full-context turn.
                engine.markFileRead(resolvedPath);
                deps.enforcer?.registerRawRead(resolvedPath);
                deps.chronos?.markReadUncompressed(resolvedPath);
                const notes = await engramBlock(content) + readReceipt([{ start: 1, body: content }]);
                engine.recordFileCompression(resolvedPath, content, 0);
                logCompression("nreki_compress_tfc", content, 0, notes);
                return {
                    content: [{
                        type: "text" as const,
                        text: `${path.basename(resolvedPath)} (whole file, ${content.split("\n").length}L: "${focus}" is most of it)${missing}${notes}\n\n\`\`\`\n${content}\n\`\`\``,
                    }],
                };
            } else {
                // kind === "not_found"
                const parser = engine.getParser();
                if (!parser.isSupported(ext)) {
                    return {
                        content: [{
                            type: "text" as const,
                            text: `No parser for '${ext}': use action:"read".`
                        }],
                        isError: true,
                    };
                }

                // List the names so the retry needs no outline call in between,
                // closest to what was asked first (a typo's target is not cut off).
                const want = focus.toLowerCase();
                const shared = (n: string): number => {
                    const a = n.toLowerCase();
                    let k = 0;
                    while (k < a.length && k < want.length && a[k] === want[k]) k++;
                    return k;
                };
                const available = [...(tfcPayload.available ?? [])].sort((a, b) => shared(b) - shared(a));
                const shown = available.slice(0, 40).join(", ");
                const more = available.length > 40 ? `, +${available.length - 40} more` : "";
                return {
                    content: [{
                        type: "text" as const,
                        text: `Symbol "${focus}" not found in ${path.basename(resolvedPath)}.` +
                            (tfcPayload.truncated ? " Parser limit reached; additional definitions may exist." : "") +
                            (available.length > 0 ? ` Symbols: ${shown}${more}` : ""),
                    }],
                    isError: true,
                };
            }
        }

        if (compression_level) {
            const original = readSource(resolvedPath);
            const result = await engine.compressFileAdvanced(resolvedPath, compression_level, original);
            engine.markFileRead(resolvedPath);
            const notes = await engramBlock(original);
            const shown = logCompression("nreki_compress", result.compressed, result.tokensSaved, notes);
            const described = describeAdvanced(result, estimateTokens(original), shown);
            return {
                content: [{
                    type: "text" as const,
                    text:
                        `${path.basename(resolvedPath)} (${compression_level}) — ${described.label}.${notes}\n` +
                        (described.skeleton ? `${SKELETON_HINT}\n` : "") + `\n` +
                        `\`\`\`\n${result.compressed}\n\`\`\``,
                }],
            };
        }

        const tier = typeof params.tier === "number"
            ? Math.min(3, Math.max(1, params.tier)) as 1 | 2 | 3
            : 1;

        const result = await engine.compressFile(resolvedPath, tier, focus);
        engine.markFileRead(resolvedPath);
        const original = readSource(resolvedPath);
        const notes = await engramBlock(original);
        const outTokens = logCompression("nreki_compress", result.compressed, result.tokensSaved, notes);
        const originalTokens = estimateTokens(original);
        return {
            content: [{
                type: "text" as const,
                text:
                    `${path.basename(resolvedPath)} (tier ${tier}, ${result.chunksFound} chunks) — ${result.htmlView === "outline" ? "SKELETON: HTML elements with line ranges, comments preserved" : result.htmlView === "source" ? "HTML source verbatim" : TIER_LABEL[tier]}. ` +
                    `${originalTokens.toLocaleString()} → ${outTokens.toLocaleString()} tokens ` +
                    `(${percentFewer(originalTokens, outTokens)}% fewer).${notes}\n${SKELETON_HINT}\n\n` +
                    `\`\`\`\n${result.compressed}\n\`\`\``,
            }],
        };
    } catch (err) {
        return {
            content: [{
                type: "text" as const,
                text: `Error compressing ${file_path}: ${(err as Error).message}`,
            }],
            isError: true,
        };
    }
}
