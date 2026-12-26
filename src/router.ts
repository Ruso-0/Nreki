/**
 * router.ts - Thin facade + heartbeat middleware (DAG architecture).
 *
 * This file is the ONLY entry point for MCP tool dispatch.
 * It owns:
 *   1. Type exports (consumed via `import type` by handlers — zero runtime cycle)
 *   2. The Context Heartbeat middleware (prompt cache physics)
 *   3. The switch dispatch that calls pure handlers and wraps responses
 *
 * The dependency graph is a strict DAG:
 *   router.ts → handlers/{navigate,code,guard}.ts → domain modules
 *   handlers use `import type` from router.ts (erased at compile time)
 *
 * 3 router tools replace 16 individual tools:
 *   nreki_navigate → search, definition, references, outline, map, prepare_refactor,
 *                    orphan_oracle, type_shape, fast_grep, type_graph
 *   nreki_code     → read, compress, edit, batch_edit, undo, filter_output
 *   nreki_guard    → pin, unpin, status, report, reset, set_plan, memorize, audit
 */

import path from "path";
import type { Json } from "./utils/json.js";
import { safePath } from "./utils/path-jail.js";
import { getPinnedText } from "./pin-memory.js";

import type { NrekiEngine } from "./engine.js";
import type { TokenMonitor } from "./monitor.js";
import type { AstSandbox } from "./ast-sandbox.js";
import type { CircuitBreaker } from "./circuit-breaker.js";
import type { CognitiveEnforcer } from "./hooks/cognitive-enforcer.js";
import type { NrekiKernel } from "./kernel/nreki-kernel.js";
import type { ChronosMemory } from "./chronos-memory.js";
import type { SessionOutput } from "./session-output.js";

// 1. IMPORT HANDLERS (Unidirectional)
import * as nav from "./handlers/navigate.js";
import { handleTypeGraph } from "./handlers/type-graph.js";
import { handleContext } from "./handlers/context-pack.js";
import * as code from "./handlers/code.js";
import * as guard from "./handlers/guard.js";
import { sessionMemory } from "./session-memory.js";
import { AsyncMutex } from "./kernel/mutex.js";
import { notStarted } from "./middleware/circuit-breaker.js";

// ─── Types (consumed by handlers via `import type`) ─────────────────

/** A type and not an interface: the answers of the SDK may have more fields, and only a type fits there as it is. */
export type McpToolResponse = {
    content: Array<{ type: "text"; text: string }>;
    isError?: boolean;
};

export interface RouterDependencies {
    engine: NrekiEngine;
    monitor: TokenMonitor;
    sandbox: AstSandbox;
    circuitBreaker: CircuitBreaker;
    enforcer?: CognitiveEnforcer;
    kernel?: NrekiKernel;
    chronos?: ChronosMemory;
    nrekiMode?: "syntax" | "file" | "project" | "hologram";
    pressure?: number;
    karmaPenalty?: number;
    sessionOutput?: SessionOutput;
    clientInfo?: { name: string; version: string };
    /** Per workspace, in memory. IPC readiness and observed requests are separate facts. */
    editChecks?: {
        listening: boolean; allow: number; deny: number; skip: number;
        accepted: number; rejected: number;
        /** Batches of native edits checked through Claude Code's hooks, and how many broke something. */
        reviewed?: number; reviewedWithErrors?: number;
    };
}

/** What `context` takes of them. The engine is enough: the rest records what it showed. */
export type ContextDependencies = Pick<RouterDependencies, "engine" | "sessionOutput" | "clientInfo" | "enforcer" | "chronos">;

/** Flat params for nreki_navigate (replaces target + options bag). */
export interface NavigateParams {
    action: string;
    query?: string;
    symbol?: string;
    path?: string;
    limit?: number;
    include_raw?: boolean;
    kind?: string;
    signatures?: boolean;
    /** outline: number of matching symbols to skip. */
    offset?: number;
    /** Content revision returned with an outline continuation. */
    revision?: string;
    refresh?: boolean;
    auto_context?: boolean;
    depth?: string;
    // Phase 3 type_graph (Sub-sprint C.3):
    type_name?: string;
    walk_depth?: number;
    direction?: string;
    max_nodes?: number;
    token_budget?: number;
    /** fast_grep: filename or project-relative glob, and neighbouring lines per hit. */
    glob?: string;
    context_lines?: number;
    /** fast_grep: match any case (exact case is tried first by default). */
    ignore_case?: boolean;
    /** fast_grep: interpret query as a regular expression. */
    regex?: boolean;
    /** Append the inclusive line span of a named containing symbol on fast_grep hits. */
    symbol_ranges?: boolean;
    /** fast_grep: aggregate hits across the full index by matched value ("match"), file ("file"), or count only ("count"). */
    group_by?: string;
    /** context: strings the caller would grep for (an array, or one string separated by `|`). */
    terms?: Json;
}

/** Flat params for nreki_code (replaces path + options bag). */
export interface CodeParams {
    action: string;
    path?: string;
    symbol?: string;
    new_code?: string;
    compress?: boolean;
    level?: string;
    focus?: string;
    tier?: number;
    output?: string;
    max_lines?: number;
    /** read: one-based first line and number of lines to read. */
    offset?: number;
    limit?: number;
    mode?: string;
    auto_context?: boolean;
    compute_diff?: boolean;
    search_text?: string;
    replace_text?: string;
    _nreki_bypass?: string;
    since?: string;
    /** undo: restore even though the file changed after the last edit. */
    force?: boolean;
    /** `symbol` may be left out in mode "patch": the unique search_text picks the declaration. */
    edits?: Array<{ path: string; symbol?: string; new_code?: string; mode?: string; search_text?: string; replace_text?: string }>;
    // Phase 4 Markov Blanket Foveal cross-file injection (Furia round 12):
    walk_depth?: number;
    max_cross_file?: number;
}

/** Flat params for nreki_guard (replaces options bag). */
export interface GuardParams {
    action: string;
    url?: string;
    allow_remote?: boolean;
    allow_external_fonts?: boolean;
    viewports?: number[];
    text?: string;
    index?: number;
    id?: string;
    path?: string;
    symbol?: string;
}

// ─── Context Heartbeat Middleware ────────────────────────────────────

const deliveredPins = new WeakMap<RouterDependencies["engine"], string>();
const memoryActions = new Set(["context", "compress", "fast_grep", "read", "search", "map", "status", "definition", "references", "outline"]);

/** Append changed pins on the next read and refresh session memory after the configured token drift. */
export function applyContextHeartbeat(
    action: string,
    response: McpToolResponse,
    deps: RouterDependencies,
): McpToolResponse {
    if (!memoryActions.has(action) || response.isError || !response.content || response.content[0]?.type !== "text") {
        return response;
    }

    const pressure = deps.pressure ?? 0;

    // PRESSURE LEVEL 3: Emergency survival — kill heartbeat entirely
    if (pressure > 0.90) {
        return response;
    }

    // C4: Don't inject heartbeat during active circuit breaker escalation
    if (deps.circuitBreaker.getState().escalationLevel >= 2) {
        return response;
    }

    try {
        // ─── FÍSICA DE CONTEXTO: Token Drift Dinámico ───
        // La amnesia del LLM ocurre por volumen de tokens procesados, no por turnos.
        const usage = deps.engine.getUsageStats(undefined, "output");
        // Tokens NREKI put into the agent's context. Handlers log the same count
        // as input and output, so summing both fired the heartbeat at half the
        // configured threshold (T-02).
        const currentDrift = usage.total_output;

        let lastInjectDrift = parseInt(
            deps.engine.getMetadata("nreki_plan_last_drift") || "0",
            10,
        );

        if (currentDrift < lastInjectDrift) {
            lastInjectDrift = 0;
            deps.engine.setMetadata("nreki_plan_last_drift", "0");
        }

        const driftDelta = currentDrift - lastInjectDrift;

        // VÁLVULA DE ESCAPE: Opus 4.6 requiere anclajes más frecuentes (~15k).
        // Override via ENV sin recompilar. Default seguro: 50,000.
        const envThreshold = parseInt(process.env.NREKI_DRIFT_THRESHOLD || "0", 10);
        const TOKEN_DRIFT_THRESHOLD = envThreshold > 0 ? envThreshold : 50000;

        const pinRoot = deps.engine.getProjectRoot?.();
        const pinnedText = pinRoot ? getPinnedText(pinRoot) : "";
        const pinsAlreadyShown = action === "map" && response.content[0].text.includes(pinnedText);
        // Once per client session: a /clear renews deps.sessionOutput, and the
        // pins are shown again on its first read, not 50k tokens later (audit
        // 2026-12-04 M6). Without session tracking, once per engine.
        const pinsChanged = deps.sessionOutput
            ? deps.sessionOutput.changed("pins", pinnedText)
            : deliveredPins.get(deps.engine) !== pinnedText;
        if (!deps.sessionOutput) deliveredPins.set(deps.engine, pinnedText);
        const newPins = pinnedText !== "" && pinsChanged;
        if (driftDelta < TOKEN_DRIFT_THRESHOLD) {
            if (newPins && !pinsAlreadyShown) {
                const [first, ...rest] = response.content;
                return { ...response, content: [{ ...first, text: first.text + "\n\n" + pinnedText }, ...rest] };
            }
            return response;
        }
        // LAYERS 1 and 2: plan, notes, pinned rules. PRESSURE LEVEL 2 cuts the plan to a summary.
        const memory = sessionMemory(deps, { planMaxChars: pressure > 0.7 ? 700 : undefined, pins: !pinsAlreadyShown });
        let memoryPayload = memory.text;
        const includesPlan = memory.includesPlan;

        // LAYER 3: Recent Edits
        const history = deps.circuitBreaker.getState().history;
        const recentEdits = new Set<string>();
        const scanWindow = Math.max(0, history.length - 15);
        for (let i = history.length - 1; i >= scanWindow; i--) {
            const record = history[i];
            if (
                record.filePath &&
                ["nreki_code:edit", "nreki_code:batch_edit", "nreki_code:undo"].includes(record.toolName) &&
                !record.errorHash
            ) {
                recentEdits.add(path.basename(record.filePath));
            }
        }
        if (recentEdits.size > 0) {
            memoryPayload +=
                `Recent edits: ${Array.from(recentEdits).join(", ")}.\n\n`;
        }

        // LAYER 4: Circuit Breaker Alert
        const cbState = deps.circuitBreaker.getState();
        if (cbState.escalationLevel > 0) {
            const target =
                cbState.lastTrippedSymbol ||
                cbState.lastTrippedFile ||
                "a critical component";
            memoryPayload +=
                `Circuit breaker LEVEL ${cbState.escalationLevel}: "Break & Build" on \`${target}\`. Do not deviate.\n\n`;
        }

        // TOP-INJECTION: State ABOVE, tool result BELOW
        if (memoryPayload.trim().length > 0) {
            const newResponse = {
                ...response,
                content: [...response.content],
            };
            const originalText = response.content[0].text;

            // Prompt Cache Physics: dynamic heartbeat goes AFTER static content
            newResponse.content[0] = {
                type: "text" as const,
                text: originalText + "\n\n<nreki_heartbeat drift=\"" + driftDelta.toLocaleString() + "\">\n" + memoryPayload + "</nreki_heartbeat>",
            };

            deps.engine.setMetadata(
                "nreki_plan_last_drift",
                String(currentDrift),
            );

            if (includesPlan) deps.engine.recordPlanReinjection();
            return newResponse;
        }
    } catch {
        // Fail silently - never break the core tool response
    }

    return response;
}

// ─── Edits take turns ───────────────────────────────────────────────
//
// An agent may send many edits in one turn, and agents that work at the same
// time share this server. In each project one edit runs at a time, in the order
// they came, and is checked against what the last one wrote. Reads do not wait.

const WRITING_ACTIONS = new Set(["edit", "batch_edit", "undo"]);
const turns = new WeakMap<NrekiEngine, AsyncMutex>();
/** Many clients give up on a call after a minute: before that, an edit says that it has not started. */
const TURN_WAIT_MS = 45_000;

/** Wait for the project's other edits. What ends the turn, or null when it did not come in time. */
async function takeTurn(engine: NrekiEngine): Promise<(() => void) | null> {
    const queue = turns.get(engine) ?? new AsyncMutex();
    turns.set(engine, queue);
    return queue.lock(TURN_WAIT_MS).catch(() => null);
}

// ─── Facade: nreki_navigate ─────────────────────────────────────────

export async function handleNavigate(
    action: string,
    params: NavigateParams,
    deps: RouterDependencies,
): Promise<McpToolResponse> {
    await deps.engine.initialize();

    updatePressure(deps);

    let response: McpToolResponse;
    switch (action) {
        case "search": response = await nav.handleSearch(params, deps); break;
        case "definition": response = await nav.handleDefinition(params, deps); break;
        case "references": response = await nav.handleReferences(params, deps); break;
        case "outline": response = await nav.handleOutline(params, deps); break;
        case "map": response = await nav.handleMap(params, deps); break;
        case "prepare_refactor": response = await nav.handlePrepareRefactor(params, deps); break;
        case "orphan_oracle": response = await nav.handleOrphanOracle(params, deps); break;
        case "type_shape": response = await nav.handleTypeShape(params, deps); break;
        case "fast_grep": response = await nav.handleFastGrep(params, deps); break;
        case "type_graph": response = await handleTypeGraph(params, deps); break;
        case "context": response = await handleContext(params, deps); break;
        default:
            return {
                content: [{
                    type: "text" as const,
                    text: `Unknown nreki_navigate action: "${action}". Valid actions: context, search, definition, references, outline, map, prepare_refactor, orphan_oracle, type_shape, fast_grep, type_graph.`,
                }],
                isError: true,
            };
    }
    if (!response.isError && deps.enforcer) {
        deps.enforcer.registerSuccess("nreki_navigate", action, params);
    }
    return applyContextHeartbeat(action, response, deps);
}

/**
 * Patch 2 (v10.5.8): Normaliza modos implícitos antes del Cognitive Enforcer.
 * Agent a veces envía {search_text, replace_text} sin mode — inferimos "patch".
 * {new_code} sin mode — inferimos "replace". Muta params in-place; handler
 * downstream es idempotente al re-chequeo.
 */
function normalizeEditModes(action: string, params: CodeParams): void {
    if (action === "edit" && !params.mode) {
        if (params.search_text !== undefined && params.replace_text !== undefined) {
            params.mode = "patch";
        } else if (params.new_code !== undefined) {
            params.mode = "replace";
        }
    }
    if (action === "batch_edit" && Array.isArray(params.edits)) {
        for (const e of params.edits) {
            if (!e.mode) {
                if (e.search_text !== undefined && e.replace_text !== undefined) {
                    e.mode = "patch";
                } else if (e.new_code !== undefined) {
                    e.mode = "replace";
                }
            }
        }
    }
}

/**
 * PRESSURE VALVE (v9.0) + karma: the share of a 150k-token budget this session
 * has put into the agent's context, plus the karma penalty, capped at 1.
 */
function updatePressure(deps: RouterDependencies): void {
    try {
        const sessionStart = deps.engine.getSessionStart?.(); // in memory: the old metadata was never written
        const usage = deps.engine.getUsageStats(sessionStart, "output");
        const basePressure = usage.total_output / 150_000;
        const karmaPenalty = deps.karmaPenalty ?? 0;
        deps.pressure = Math.min(1.0, basePressure + karmaPenalty);
    } catch {
        deps.pressure = 0;
    }
}

// ─── Facade: nreki_code ─────────────────────────────────────────────

export async function handleCode(
    action: string,
    params: CodeParams,
    deps: RouterDependencies,
    /** Aborted when the client cancels the call. */
    signal?: AbortSignal,
): Promise<McpToolResponse> {
    await deps.engine.initialize();

    // AUDIT FIX (Patch 2 / v10.5.8): Normaliza mode implícito ANTES del enforcer.
    normalizeEditModes(action, params);

    updatePressure(deps);

    // ─── COGNITIVE ENFORCER (1ms) ───
    if (deps.enforcer) {
        const enforceRes = deps.enforcer.evaluate("nreki_code", action, params);
        // The full read Chronos itself demands for a high-friction file costs no karma.
        let demandedRead = false;
        if (enforceRes.penalty && deps.chronos && typeof params.path === "string") {
            try {
                demandedRead = deps.chronos.isHighFriction(safePath(deps.engine.getProjectRoot(), params.path));
            } catch { /* invalid path: the handler reports it */ }
        }
        if (enforceRes.penalty && !demandedRead) {
            deps.karmaPenalty = (deps.karmaPenalty ?? 0) + enforceRes.penalty;
            if (deps.pressure !== undefined) {
                deps.pressure = Math.min(1.0, deps.pressure + enforceRes.penalty);
            }
        }
        if (enforceRes.blocked) {
            return {
                content: [{ type: "text" as const, text: enforceRes.errorText }],
                isError: true,
            };
        }
    }

    if (!WRITING_ACTIONS.has(action)) return runCode(action, params, deps);
    const endTurn = await takeTurn(deps.engine);
    if (!endTurn) {
        return notStarted(`${action}: not started. The project's other edits took ${TURN_WAIT_MS / 1000} seconds. Nothing was checked or written. Send it again.`);
    }
    try {
        if (signal?.aborted) return notStarted(`${action}: not started. It was cancelled while it waited. Nothing was checked or written.`);
        return await runCode(action, params, deps);
    } finally {
        endTurn();
    }
}

/** What the action does, once nothing keeps it waiting. */
async function runCode(action: string, params: CodeParams, deps: RouterDependencies): Promise<McpToolResponse> {
    let response: McpToolResponse;
    switch (action) {
        case "read": response = await code.handleRead(params, deps); break;
        case "compress": response = await code.handleCompress(params, deps); break;
        case "edit": response = await code.handleEdit(params, deps); break;
        case "batch_edit":
            response = await code.handleBatchEdit(params, deps);
            if (deps.editChecks) deps.editChecks[response.isError ? "rejected" : "accepted"]++;
            break;
        case "undo": response = await code.handleUndo(params, deps); break;
        case "filter_output": response = await code.handleFilterOutput(params, deps); break;
        default: {
            const hint = action === "terminal"
                ? ' (Note: "terminal" was renamed to "filter_output" in v3.0.1)'
                : "";
            return {
                content: [{
                    type: "text" as const,
                    text: `Unknown nreki_code action: "${action}"${hint}. Valid actions: read, compress, edit, batch_edit, undo, filter_output.`,
                }],
                isError: true,
            };
        }
    }
    if (!response.isError && deps.enforcer) {
        deps.enforcer.registerSuccess("nreki_code", action, params);
    }
    return applyContextHeartbeat(action, response, deps);
}

// ─── Facade: nreki_guard ────────────────────────────────────────────

export async function handleGuard(
    action: string,
    params: GuardParams,
    deps: RouterDependencies,
): Promise<McpToolResponse> {
    await deps.engine.initialize();

    updatePressure(deps);

    let response: McpToolResponse;
    switch (action) {
        case "pin": response = await guard.handlePin(params, deps); break;
        case "unpin": response = await guard.handleUnpin(params, deps); break;
        case "status": response = await guard.handleStatus(deps); break;
        case "report": response = await guard.handleReport(deps); break;
        case "reset": response = await guard.handleReset(deps); break;
        case "set_plan": response = await guard.handleSetPlan(params, deps); break;
        case "memorize": response = await guard.handleMemorize(params, deps); break;
        case "audit": response = await guard.handleAudit(deps, params); break;
        case "engram": response = await guard.handleEngram(params, deps); break;
        default:
            return {
                content: [{
                    type: "text" as const,
                    text: `Unknown nreki_guard action: "${action}". Valid actions: pin, unpin, status, report, reset, set_plan, memorize, audit, engram.`,
                }],
                isError: true,
            };
    }
    return applyContextHeartbeat(action, response, deps);
}
