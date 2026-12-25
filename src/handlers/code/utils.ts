/**
 * code/utils.ts - handleUndo + handleFilterOutput handlers.
 */

import type { McpToolResponse, CodeParams, RouterDependencies } from "../../router.js";
import { safePath } from "../../utils/path-jail.js";
import { restoreBackupWithContent } from "../../undo.js";
import { filterTerminalOutput, type FilterResult } from "../../terminal-filter.js";
import { recordTerminalResponse } from "../../middleware/circuit-breaker.js";
import { estimateTokens } from "../../utils/token-estimator.js";
import { acquireFileLock, releaseFileLock } from "../../middleware/file-lock.js";
import { logger } from "../../utils/logger.js";
import { messageOf } from "../../utils/errors.js";

// ─── Undo ───────────────────────────────────────────────────────────

export async function handleUndo(
    params: CodeParams,
    deps: RouterDependencies,
): Promise<McpToolResponse> {
    const file = params.path ?? "";
    let resolvedPath: string;
    try {
        resolvedPath = safePath(deps.engine.getProjectRoot(), file);
    } catch (err) {
        return {
            content: [{
                type: "text" as const,
                text: `Security error: ${messageOf(err)}`,
            }],
            isError: true,
        };
    }

    // NREKI-INT-05: undo used to write behind the back of a concurrent edit.
    const lock = acquireFileLock(resolvedPath, "nreki_code:undo");
    if (!lock.acquired) {
        return {
            content: [{
                type: "text" as const,
                text: `## nreki_undo: BLOCKED\n\nFile is locked by a concurrent edit (${lock.heldBy}, ${lock.heldForMs}ms ago). Retry when it finishes.`,
            }],
            isError: true,
        };
    }

    try {
        const { message, content } = restoreBackupWithContent(deps.engine.getProjectRoot(), resolvedPath, { force: params.force === true });

        // Disk changed outside the kernel: re-sync VFS, LanguageService, baseline,
        // hologram shadows and LSP overlays, or later edits validate against the
        // undone code (brain-split).
        deps.engine.expectInternalEdit(resolvedPath, content.charCodeAt(0) === 0xfeff ? content.slice(1) : content);
        deps.engine.invalidateCachedGraph([resolvedPath]);
        if (deps.kernel?.isBooted()) {
            try {
                await deps.kernel.notifyExternalChange([resolvedPath]);
            } catch (syncErr) {
                logger.error(`Kernel re-sync after undo failed: ${syncErr}`);
            }
        }

        return {
            content: [{
                type: "text" as const,
                text: `## nreki_undo: SUCCESS\n\n${message}`,
            }],
        };
    } catch (err) {
        return {
            content: [{
                type: "text" as const,
                text: `## nreki_undo: FAILED\n\n${messageOf(err)}`,
            }],
            isError: true,
        };
    } finally {
        releaseFileLock(resolvedPath);
    }
}

// ─── Filter Output ──────────────────────────────────────────────────

export async function handleFilterOutput(
    params: CodeParams,
    deps: RouterDependencies,
): Promise<McpToolResponse> {
    const { engine, circuitBreaker } = deps;

    const output = typeof params.output === "string" ? params.output : "";
    const max_lines = typeof params.max_lines === "number" && Number.isFinite(params.max_lines)
        ? Math.min(1000, Math.max(1, Math.floor(params.max_lines)))
        : 100;

    if (!output) {
        return {
            content: [{
                type: "text" as const,
                text: `Error: "output" is required for the filter_output action.`,
            }],
            isError: true,
        };
    }

    const result = filterTerminalOutput(output, max_lines);
    const { firstError, failureFile } = result.error_summary;
    const response = recordTerminalResponse(
        circuitBreaker, formatTerminalOutput(result, max_lines), firstError, failureFile,
    );
    // Count the actual returned payload. A mandatory redirect is not subject
    // to the compression budget and must not be credited as a saving.
    const returned = estimateTokens(response.content[0].text);
    const saved = response.isError ? 0 : Math.max(0, result.original_tokens - returned);
    engine.logUsage("nreki_filter_output", result.original_tokens, returned, saved);
    return response;
}

function formatTerminalOutput(result: FilterResult, maxLines: number): string {
    const { original_tokens: original, filtered_tokens: filtered, filtered_text: text, error_summary: errors } = result;
    if (filtered >= original) return text;

    const body: string[] = [];
    if (errors.errorCount > 0) {
        body.push(errors.summary);
        const files = errors.affectedFiles;
        if (files.length) {
            const extra = files.length > 15 ? ` (+${files.length - 15} more)` : "";
            body.push(`**Affected files:** ${files.slice(0, 15).join(", ")}${extra}`);
        }
    }
    body.push("```", text, "```");
    const block = body.join("\n");
    if (block.split("\n").length + 3 > maxLines) return text;

    // The counts are part of the payload. Crossing a digit boundary can
    // change the token count again. Fall back to the plain body if it
    // doesn't converge, or if the wrapper erases the saving.
    let count = filtered;
    for (let i = 0; i < 4; i++) {
        const percent = Math.floor((1 - count / original) * 100);
        const heading = `## Terminal Filter Results\n${original} → ${count} tokens (${percent}% reduction)`;
        const candidate = `${heading}\n\n${block}`;
        const actual = estimateTokens(candidate);
        if (actual >= original) return text;
        if (actual === count) return candidate;
        count = actual;
    }
    return text;
}
