/**
 * handlers/guard.ts - Pure guard handlers (DAG: no circular dependencies).
 *
 * Each handler takes params + deps, returns McpToolResponse.
 * ZERO side effects beyond engine/monitor/circuitBreaker calls.
 * Heartbeat wrapping is the router's responsibility.
 */

import path from "path";
import type { McpToolResponse, GuardParams, RouterDependencies } from "../router.js";
import type { MemoryWrite } from "../memory-store.js";
import {
    ENGRAM_MAX_CHARS, engramHash, isImmortalEngram, qualifiedNames, resolveEngramTarget,
} from "../utils/engram-identity.js";
import { estimateTokens } from "../utils/token-estimator.js";
import { safePath } from "../utils/path-jail.js";
import { readSource } from "../utils/read-source.js";
import { validatePath } from "../utils/path-guard.js";
import { addPin, removePin, listPins } from "../pin-memory.js";
import { latencyTracker } from "../utils/latency-tracker.js";
import { trackedNrekiState } from "../utils/state-hygiene.js";
import { detectStaleInstructionFiles } from "../utils/stale-instructions.js";
import { logger } from "../utils/logger.js";
import { VERSION } from "../version.js";
import { projectNrekiVersions } from "../init/mcp-register.js";
import { computeAudit, formatAuditReport } from "../audit.js";
import { formatSearchProvenance } from "../engine/searcher.js";
import { nativeBackend } from "../native/accelerator.js";
import { nestedRepoHint } from "./navigation-scope.js";
import { messageOf } from "../utils/errors.js";

// ─── Pin ────────────────────────────────────────────────────────────

export async function handlePin(
    params: GuardParams,
    deps: RouterDependencies,
): Promise<McpToolResponse> {
    const projectRoot = deps.engine.getProjectRoot();
    const text = typeof params.text === "string" ? params.text : "";

    if (!text) {
        return {
            content: [{
                type: "text" as const,
                text: "Error: `text` is required for the pin action.",
            }],
            isError: true,
        };
    }

    const result = addPin(projectRoot, text, "agent");
    if (!result.success) {
        return {
            content: [{
                type: "text" as const,
                text: `Pin failed: ${result.error}`,
            }],
            isError: true,
        };
    }

    const pins = listPins(projectRoot);
    return {
        content: [{
            type: "text" as const,
            text: `[OK] Pin added: ID "${result.pin.id}" — "${result.pin.text}" (${pins.length}/10)`,
        }],
    };
}

// ─── Unpin ──────────────────────────────────────────────────────────

export async function handleUnpin(
    params: GuardParams,
    deps: RouterDependencies,
): Promise<McpToolResponse> {
    const projectRoot = deps.engine.getProjectRoot();
    const index = typeof params.index === "number" ? params.index : undefined;
    const id = typeof params.id === "string" ? params.id : undefined;

    let pinId = id;
    if (!pinId && typeof index === "number") {
        const allPins = listPins(projectRoot);
        const sorted = [...allPins].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
        const target = sorted[index - 1];
        pinId = target?.id;
    }

    if (!pinId) {
        return {
            content: [{
                type: "text" as const,
                text: "Error: `index` or `id` is required for the unpin action.",
            }],
            isError: true,
        };
    }

    const removed = removePin(projectRoot, pinId);
    if (!removed) {
        return {
            content: [{
                type: "text" as const,
                text: `Pin not found: ID "${pinId}"`,
            }],
            isError: true,
        };
    }

    return {
        content: [{
            type: "text" as const,
            text: `[OK] Pin removed: ID "${pinId}"`,
        }],
    };
}

// ─── Status ─────────────────────────────────────────────────────────

export async function handleStatus(
    deps: RouterDependencies,
): Promise<McpToolResponse> {
    const { engine, monitor } = deps;
    await engine.initialize();
    if (typeof engine.hasFreshIndex === "function" && !engine.hasFreshIndex() && engine.hasIndexedFiles()) {
        engine.ensureIndexedBackground?.();
        if (typeof engine.ensureIndexed === "function") {
            let timer: ReturnType<typeof setTimeout> | undefined;
            try {
                await Promise.race([
                    engine.ensureIndexed().catch(() => undefined),
                    new Promise<void>(resolve => { timer = setTimeout(resolve, 250); }),
                ]);
            } finally {
                clearTimeout(timer);
            }
        }
    }

    // What NREKI itself measured. The agent's own token counter is not visible
    // to an MCP server: the monitor reads ~/.claude/usage.jsonl, which Claude
    // Code does not write, so it printed "Total Used: 0 tokens / API Calls: 0"
    // and agents took that for NREKI's numbers (2026-11-27).
    const burn = monitor.computeBurnRate();
    const prediction = monitor.predictExhaustion();
    const calls = latencyTracker.getCallTotals();
    const sinceUtc = new Date(calls.since).toISOString().slice(11, 16);
    const header = [
        `NREKI status (server v${VERSION})`,
        calls.calls > 0
            ? `  This session: ${calls.calls} NREKI call(s), ~${calls.tokens.toLocaleString("en-US")} tokens returned (since ${sinceUtc} UTC).`
            : "  This session: no NREKI calls yet.",
    ];
    const report = burn.apiCalls > 0
        ? `${header.join("\n")}\n${monitor.generateReport()}`
        : `${header.join("\n")}\n  Agent token usage: not visible to NREKI (the agent does not share its counter).`;

    const stats = engine.getStats();
    const root = engine.getProjectRoot();
    const notes: string[] = [];
    const skippedNestedGit = engine.getSkippedNestedGitRepos?.() ?? [];
    if (skippedNestedGit.length > 0) {
        const shown = skippedNestedGit.slice(0, 4).join(", ") + (skippedNestedGit.length > 4 ? ` +${skippedNestedGit.length - 4}` : "");
        const sampleRoot = path.join(root, skippedNestedGit[0]);
        notes.push(
            `  ⚠ Skipped nested Git repo(s): ${shown} (not indexed under ${root}). ${nestedRepoHint(root, sampleRoot)}`,
        );
    }
    const tracked = trackedNrekiState(root);
    if (tracked.length > 0) {
        const shown = tracked.slice(0, 3).join(", ") + (tracked.length > 3 ? ` +${tracked.length - 3}` : "");
        notes.push(
            `  ⚠ git tracks NREKI's local state (${shown}). It is signed for this user only (other clones ` +
            `quarantine it) and changes every session. Untrack it, keeping the files: git rm -r --cached .nreki.db .nreki`,
        );
    }
    const versions = projectNrekiVersions(root);
    const otherPins = versions.pins.filter(p => p.version !== VERSION);
    const localDiffers = versions.installed !== null && versions.installed !== VERSION;
    if (otherPins.length > 0 || localDiffers) {
        const where = [
            ...versions.pins.map(p => `${p.path} pins ${p.version}`),
            ...(versions.installed !== null ? [`node_modules/nreki is ${versions.installed}`] : []),
        ].join(", ");
        notes.push(
            `  ⚠ NREKI versions differ: this server is ${VERSION}; ${where}. Agents start the version pinned in their ` +
            "config, and npm i nreki does not change it. Re-pin with npx nreki init --project, then reload the agents.",
        );
    }
    const checks = deps.editChecks;
    if (checks) {
        notes.push(`  batch_edit (${deps.nrekiMode ?? "auto"} mode, this workspace): ${checks.accepted} accepted, ${checks.rejected} rejected.`);
        if (checks.listening) {
            notes.push(`  Native preflight IPC ready. Observed previews: ${checks.allow} allowed, ${checks.deny} denied, ${checks.skip} skipped.`);
        } else if (process.env.NREKI_NATIVE_PREFLIGHT === "1") {
            notes.push("  Native preflight requested but IPC unavailable. Use batch_edit for validation.");
        }
    }
    if (checks?.reviewed) {
        notes.push(`  Native Edit/Write: checked after each batch through Claude Code's hooks (${checks.reviewed} checked, ${checks.reviewedWithErrors ?? 0} broke something).`);
    } else if (process.env.NREKI_NATIVE_PREFLIGHT !== "1") {
        notes.push("  Native Edit/Write: none checked yet. Claude Code's hooks check them after each batch (npx nreki init writes the hooks); batch_edit validates before writing.");
    }
    const staleInstructions = detectStaleInstructionFiles(root);
    if (staleInstructions.length > 0) {
        const where = staleInstructions.map(s => `${s.relPath} (${s.phrases.join(", ")})`).join("; ");
        const fix = staleInstructions.some(s => s.manual)
            ? "That old block is mixed with other text: edit it by hand."
            : "Refresh with npx nreki init --project or remove with npx nreki deinit.";
        notes.push(
            `  ⚠ Outdated NREKI instructions in ${where}: contradicts current rules (native Read/Edit and tsc are allowed). ${fix}`,
        );
    }
    const semantic = engine.getSemanticStatus?.();
    const semanticLines: string[] = [];
    if (semantic) {
        if (semantic.state === "active") {
            const modelDesc = `${semantic.model}${semantic.dim ? ` (${semantic.dim}d)` : ""}` +
                (semantic.rerankModel ? ` + ${semantic.rerankModel}` : "");
            const last = semantic.lastQuery;
            const lastDesc = last ? formatSearchProvenance(last) : "no queries yet";
            const reconcNote = typeof engine.hasFreshIndex === "function" && !engine.hasFreshIndex()
                ? " (cached snapshot; disk reconciliation running)"
                : "";
            semanticLines.push(
                `  Semantic: ${modelDesc} · last query: ${lastDesc}`,
                `  Coverage: ${semantic.embeddedChunks}/${semantic.eligibleChunks} eligible chunks embedded, ${semantic.uniqueVectors} unique vectors, ` +
                `${semantic.skippedShort} short/import-only skipped, ${semantic.skippedExcluded} excluded, ${semantic.pendingChunks} pending${semantic.syncing ? " (syncing)" : ""}${reconcNote}`,
                `  Queries: ${semantic.denseQueries} dense, ${semantic.rerankedQueries} reranked, ${semantic.fallbackQueries} fallback, ${semantic.cacheHits} embedding cache hits`,
            );
            if (semantic.lastIndexFailure && semantic.pendingChunks > 0) {
                semanticLines.push(`  ⚠ Voyage index warning: ${semantic.lastIndexFailure}`);
            }
        } else if (semantic.state === "missing-key") {
            semanticLines.push(
                "  Semantic: [BM25 fallback: missing Voyage API key] · NREKI_SEMANTIC=voyage",
            );
        } else {
            semanticLines.push("  Semantic: [BM25 only] · Voyage off");
        }
    }
    const indexSection = [
        "",
        "Index Status:",
        ...(typeof engine.hasFreshIndex === "function" ? [
            `  Source files: ${engine.hasFreshIndex() ? "reconciled with disk" : "awaiting disk reconciliation"}`,
        ] : []),
        `  Files: ${stats.filesIndexed}`,
        `  Chunks: ${stats.totalChunks}`,
        `  Compression: ${(stats.compressionRatio * 100).toFixed(1)}% (index skeleton ratio)`,
        `  Watched: ${stats.watchedPaths.join(", ")}`,
        `  Accelerator: ${nativeBackend()}`,
        ...semanticLines,
        ...notes,
    ].join("\n");

    const latencySection = [
        "",
        "Latency (last 200 ops):",
        latencyTracker.getSummary(),
    ].join("\n");

    const heavyFiles = engine.getTopHeavyFiles(5).filter(f => f.estimated_tokens >= 1500);
    let dangerZones = "";
    const unreadKey = heavyFiles.map(f => `${f.path}:${f.estimated_tokens}`).join("\n");
    const unreadChanged = deps.sessionOutput?.changed("heavy-files", unreadKey) ?? true;
    if (unreadChanged && heavyFiles.length > 0) {
        dangerZones = [
            "",
            "DANGER ZONES (Heaviest unread files):",
            "Do NOT read these raw. Use nreki_code action:\"compress\".",
            ...heavyFiles.map(f =>
                `  - ${path.relative(root, f.path).replace(/\\/g, "/")} (~${f.estimated_tokens.toLocaleString()} tokens)`
            ),
        ].join("\n");
    }

    let recommendations = "";
    if (prediction.alertLevel === "critical") {
        recommendations =
            "\n\nRECOMMENDATIONS:\n" +
            "  1. Switch to aggressive compression for all file reads\n" +
            "  2. Use nreki_navigate action:\"search\" instead of reading files directly\n" +
            "  3. Minimize output length - emit only patches\n" +
            "  4. Consider starting a new session soon";
    } else if (prediction.alertLevel === "warning") {
        recommendations =
            "\n\nRECOMMENDATIONS:\n" +
            "  1. Use nreki_code action:\"compress\" for files > 100 lines\n" +
            "  2. Prefer nreki_navigate action:\"search\" over grep/glob\n" +
            "  3. Keep responses concise";
    }

    return {
        content: [{
            type: "text" as const,
            text:
                report +
                indexSection +
                latencySection +
                dangerZones +
                recommendations,
        }],
    };
}

// ─── Report ─────────────────────────────────────────────────────────

export async function handleReport(
    deps: RouterDependencies,
): Promise<McpToolResponse> {
    const { engine, monitor, circuitBreaker } = deps;
    await engine.initialize();

    const sessionReport = engine.getSessionReport();
    const burnRate = monitor.computeBurnRate();
    const prediction = monitor.predictExhaustion();
    // This session's rows only (buffered ones included): without `since` it summed every session the DB ever saw.
    const usageStats = engine.getUsageStats(engine.getSessionStart?.());
    const calls = latencyTracker.getCallTotals();
    const cbStats = circuitBreaker.getStats();
    const pins = listPins(deps.engine.getProjectRoot());

    const fileTypeRows = sessionReport.byFileType.length > 0
        ? sessionReport.byFileType.map(ft =>
            `  ${ft.ext.padEnd(6)} - ${ft.count} compression(s), ` +
            `avg ${(ft.ratio * 100).toFixed(0)}% compression, ` +
            `${ft.tokensSaved.toLocaleString()} tokens saved`,
        ).join("\n")
        : "  (no compressions yet)";

    let trendMsg = "Stable";
    if (burnRate.tokensPerMinute > 0) {
        trendMsg = burnRate.tokensPerMinute > 3000
            ? "High (consider aggressive compression)"
            : burnRate.tokensPerMinute > 1000
                ? "Moderate"
                : "Low (efficient usage)";
    }

    let healthScoreStr = "";
    if (deps.kernel && deps.kernel.isBooted() && deps.chronos) {
        healthScoreStr = deps.chronos.getHealthReport(
            deps.kernel.getInitialErrorCount(),
            deps.kernel.getCurrentErrorCount(),
        ) + "\n\n";
    }

    const hostUsage = burnRate.apiCalls > 0
        ? [
            `Burn Rate: ${burnRate.tokensPerMinute.toLocaleString()} tok/min`,
            `Trend: ${trendMsg}`,
            `Prediction: ${prediction.message}`,
        ]
        : ["Agent token usage: not visible to NREKI (the agent does not share its counter)."];
    const report = [
        "NREKI - Session Report",
        "",
        `Session Duration: ${sessionReport.durationMinutes} min`,
        `NREKI calls: ${calls.calls} (~${calls.tokens.toLocaleString("en-US")} tokens returned)`,
        `Edit calls (edit/batch_edit): ${calls.editCalls} | Loops blocked: ${cbStats.loopsDetected} | Redirects: ${cbStats.redirectsIssued}/${cbStats.redirectsSuccessful}`,
        `Pins: ${pins.length} | Auto-context injections: ${sessionReport.autoContextInjections} | Plan reinjections: ${sessionReport.planReinjections}`,
        `File compression — Tokens Saved: ${sessionReport.totalTokensSaved.toLocaleString()} (original file text compared with the code returned)`,
        `Original file tokens processed: ${sessionReport.totalOriginalTokens.toLocaleString()}`,
        `Overall Compression: ${(sessionReport.overallRatio * 100).toFixed(1)}%`,
        "",
        `Output Avoided: ${usageStats.total_saved.toLocaleString()} estimated raw-file tokens not sent across tools (upper bound vs full-file reads, not net session cost).`,
        "Estimated input cost of the file tokens saved:",
        `  Sonnet 5.5 ($2/M input): $${sessionReport.savedUsdSonnet.toPrecision(3)}`,
        `  Opus 5.5 ($4/M input): $${sessionReport.savedUsdOpus.toPrecision(3)}`,
        "",
        "Per-File-Type Breakdown:",
        fileTypeRows,
        "",
        ...hostUsage,
    ].join("\n");

    return {
        content: [{
            type: "text" as const,
            text: healthScoreStr + report,
        }],
    };
}

// ─── Reset ──────────────────────────────────────────────────────────

export async function handleReset(
    deps: RouterDependencies,
): Promise<McpToolResponse> {
    const { circuitBreaker } = deps;
    const state = circuitBreaker.getState();

    if (state.escalationLevel === 0 && !state.tripped) {
        return {
            content: [{
                type: "text" as const,
                text: "## Circuit Breaker: ALREADY CLEAR\n\nNo active trip to reset.",
            }],
        };
    }

    const prevLevel = state.escalationLevel;
    circuitBreaker.reset();

    return {
        content: [{
            type: "text" as const,
            text: `[OK] Circuit breaker reset from level ${prevLevel}.`,
        }],
    };
}

// ─── Audit ──────────────────────────────────────────────────────────

export async function handleAudit(
    deps: RouterDependencies,
    params?: GuardParams,
): Promise<McpToolResponse> {
    const { engine, kernel, chronos } = deps;
    if (params && (params.url !== undefined || params.path !== undefined)) {
        try {
            const { auditWebPage, resolveAuditTarget } = await import("../web-audit.js");
            // A URL given as path is a URL, a folder is its index.html, the project folder without one is the repo audit.
            const target = resolveAuditTarget(engine.getProjectRoot(), params);
            if (target !== null) {
                const text = await auditWebPage(engine.getProjectRoot(), target);
                const tokens = estimateTokens(text);
                engine.logUsage("nreki_web_audit", tokens, tokens, 0);
                return { content: [{ type: "text", text }] };
            }
        } catch (err) {
            return { content: [{ type: "text", text: `Web audit failed: ${messageOf(err)}` }], isError: true };
        }
    }
    await engine.initialize();

    if (!engine.hasIndexedFiles()) {
        logger.info("First-time project indexing — this may take a moment for large repos.");
        await engine.indexDirectory(engine.getProjectRoot());
    }

    const graph = await engine.getDependencyGraph();
    const { map } = await engine.getRepoMap();
    const allFiles = map.entries.map(e => e.filePath);
    const projectRoot = engine.getProjectRoot();

    const report = await computeAudit(graph, allFiles, projectRoot, kernel, chronos);
    const text = formatAuditReport(report);

    return {
        content: [{
            type: "text" as const,
            text,
        }],
    };
}

// ─── Set Plan ───────────────────────────────────────────────────────

/** The reply for a memory change that is not on disk, or null once it is. */
function unconfirmed(written: MemoryWrite, what: string): McpToolResponse | null {
    if (written.state === "saved") return null;
    return {
        content: [{
            type: "text" as const,
            text: `## ${what} NOT Saved\n\nIt was not written: ${written.reason}. Nothing changed, ` +
                `in this session or on disk; repeat the call to try again.`,
        }],
        isError: true,
    };
}

export async function handleSetPlan(
    params: GuardParams,
    deps: RouterDependencies,
): Promise<McpToolResponse> {
    await deps.engine.initialize();

    const planPath = params.path ?? params.text;
    if (!planPath) {
        return {
            content: [{ type: "text" as const, text: "Error: provide the file path to your plan via 'path' (or 'text')." }],
            isError: true,
        };
    }
    // Agents pass the plan itself: the parameter is named "text".
    if (/[\r\n]/.test(planPath) || planPath.length > 260) {
        return {
            content: [{
                type: "text" as const,
                text: "## Set Plan: FAILED\n\n'text' takes the path of a plan file inside the project, not the plan itself. " +
                    "Write the plan to a file (e.g. .nreki/plan.md), then call set_plan with text:\".nreki/plan.md\".",
            }],
            isError: true,
        };
    }

    let resolvedPath: string;
    try {
        resolvedPath = safePath(deps.engine.getProjectRoot(), planPath);
    } catch (err) {
        return {
            content: [{ type: "text" as const, text: `## Set Plan: FAILED\n\n${messageOf(err)}` }],
            isError: true,
        };
    }

    const planGuard = validatePath({
        absolutePath: resolvedPath,
        userPath: planPath,
        projectRoot: deps.engine.getProjectRoot(),
        toolName: "set_plan",
    });
    if (!planGuard.ok) {
        return {
            content: [{
                type: "text" as const,
                text: `## Set Plan: FAILED\n\n${planGuard.error}\nHint: ${planGuard.hint}`,
            }],
            isError: true,
        };
    }

    const planContent = readSource(resolvedPath);
    const planTokens = estimateTokens(planContent);

    if (planTokens > 4000) {
        return {
            content: [{
                type: "text" as const,
                text:
                    `## Set Plan: REJECTED (Too Large)\n\n` +
                    `Your plan is estimated at **~${planTokens.toLocaleString()} tokens**.\n` +
                    `NREKI resends the plan after the configured output-token threshold. A plan this large will burn ` +
                    `context rapidly and accelerate compaction instead of preventing it.\n\n` +
                    `**Action:** Summarize your \`${path.basename(resolvedPath)}\` into strict ` +
                    `bullet points (aim for < 1,500 tokens), then try again.`,
            }],
            isError: true,
        };
    }

    const written = deps.engine.writeMemory({ notes: [
        ["nreki_master_plan", path.relative(deps.engine.getProjectRoot(), resolvedPath).replace(/\\/g, "/")],
    ] });
    const notSaved = unconfirmed(written, "Master Plan");
    if (notSaved) return notSaved;
    // Same measure applyContextHeartbeat compares against (T-02): the sum was ~2x larger, so
    // the next safe call reset it and fired at once. Heartbeat state, kept with the index.
    deps.engine.setMetadata("nreki_plan_last_drift", String(deps.engine.getUsageStats().total_output));

    return {
        content: [{
            type: "text" as const,
            text:
                `## Master Plan Anchored\n\n` +
                `**Path:** ${resolvedPath}\n` +
                `**Cost:** ~${planTokens.toLocaleString()} tokens per heartbeat\n\n` +
                `NREKI's Context Heartbeat is now ACTIVE. It will silently re-inject ` +
                `these constraints during context-gathering operations after the configured output-token threshold.\n\n` +
                `*Tip: Use \`nreki_guard action:"memorize"\` as you progress to leave notes for your future self.*`,
        }],
    };
}

// ─── Memorize ───────────────────────────────────────────────────────

export async function handleMemorize(
    params: GuardParams,
    deps: RouterDependencies,
): Promise<McpToolResponse> {
    await deps.engine.initialize();

    if (!params.text) {
        return {
            content: [{ type: "text" as const, text: "Error: provide thoughts to memorize via 'text'." }],
            isError: true,
        };
    }

    if (params.text.length > 5000) {
        return {
            content: [{ type: "text" as const, text: "Error: scratchpad text too long (max 5,000 chars). Summarize your notes." }],
            isError: true,
        };
    }

    const written = deps.engine.writeMemory({ notes: [["nreki_scratchpad", params.text]] });
    const notSaved = unconfirmed(written, "Memory");
    if (notSaved) return notSaved;

    return {
        content: [{
            type: "text" as const,
            text:
                `## Memory Saved\n\n` +
                `NREKI has written your thoughts to the Active Scratchpad on disk. ` +
                `If context compaction occurs, these notes will be automatically ` +
                `re-injected so you don't lose your train of thought.`,
        }],
    };
}

// ─── Engram ─────────────────────────────────────────────────────────

export async function handleEngram(
    params: GuardParams,
    deps: RouterDependencies,
): Promise<McpToolResponse> {
    await deps.engine.initialize();

    const file = params.path ?? "";
    const symbol = params.symbol ?? "";
    const insight = params.text ?? "";

    if (!file || !symbol || !insight) {
        return {
            content: [{ type: "text" as const, text: "Error: engram requires path, symbol, and text (the insight)." }],
            isError: true,
        };
    }
    if (insight.length > ENGRAM_MAX_CHARS) {
        // Printed in every outline of the file: a long note costs tokens on every read.
        return {
            content: [{
                type: "text" as const,
                text: `Error: engram text is ${insight.length} chars (max ${ENGRAM_MAX_CHARS}). Keep it to the invariant or gotcha.`,
            }],
            isError: true,
        };
    }

    const root = deps.engine.getProjectRoot();
    let resolvedPath: string;
    try {
        resolvedPath = safePath(root, file);
    } catch (err) {
        return {
            content: [{ type: "text" as const, text: `Security error: ${messageOf(err)}` }],
            isError: true,
        };
    }

    const engramGuard = validatePath({
        absolutePath: resolvedPath,
        userPath: file,
        projectRoot: root,
        toolName: "engram",
    });
    if (!engramGuard.ok) {
        return {
            content: [{
                type: "text" as const,
                text: `Engram failed: ${engramGuard.error}\nHint: ${engramGuard.hint}`,
            }],
            isError: true,
        };
    }

    const content = readSource(resolvedPath);
    const parser = deps.engine.getParser();
    const parseResult = await parser.parse(resolvedPath, content);
    const qualified = qualifiedNames(parseResult.chunks);
    const symbols = parseResult.chunks
        .map((c, i) => ({ qualified: qualified[i], bare: c.symbolName, aliases: c.aliases, body: c.rawCode, startLine: c.startLine, endLine: c.endLine }))
        .filter(s => s.qualified !== "");
    const target = resolveEngramTarget(symbols, symbol);
    if (!target.ok) {
        return {
            content: [{ type: "text" as const, text: `Error: ${target.error} (in ${file})` }],
            isError: true,
        };
    }

    const anchor = target.symbol;
    const written = deps.engine.writeMemory({
        engram: { file: resolvedPath, symbol: anchor.qualified, astHash: engramHash(anchor.body), insight },
    });
    const notSaved = unconfirmed(written, "Engram");
    if (notSaved) return notSaved;
    const lifetime = isImmortalEngram(insight)
        ? "ASSERT engram: it survives code changes."
        : "If this symbol's code changes, the engram is deleted (prefix the text with ASSERT to keep it).";

    return {
        content: [{
            type: "text" as const,
            text: `[Engram Anchored] \`${anchor.qualified}\` (L${anchor.startLine}). ${lifetime}`,
        }],
    };
}
