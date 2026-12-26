/**
 * circuit-breaker.ts - Detects and stops infinite failure loops.
 *
 * Claude Code often enters loops: write bad code → test → fail → fix →
 * test → fail, repeating 20+ times and burning $5+ in tokens.
 *
 * This module monitors tool call patterns and trips a circuit breaker
 * when it detects:
 *   Pattern 1: Same error hash 3+ times in last 10 calls
 *   Pattern 2: 5 refused edits of one file in last 15 calls (one that goes in is progress)
 *   Pattern 3: Alternating write→test→fail cycle 3+ times
 *   Pattern 4: Per-file failure threshold (3+ errors on same file, even across different actions)
 */

import crypto from "crypto";
import path from "path";

// ─── Types ───────────────────────────────────────────────────────────

export interface ToolCallRecord {
    toolName: string;
    timestamp: number;
    errorHash: string | null;
    filePath: string | null;
    symbolName: string | null;
    /** What an edit asked for, hashed: the same change has the same value. */
    change: string | null;
}

export interface CircuitBreakerState {
    history: ToolCallRecord[];
    tripped: boolean;
    tripReason: string | null;
    consecutiveFailures: number;
    perFileFailures: Map<string, number>;
    escalationLevel: number;
    lastTrippedFile: string | null;
    lastTrippedSymbol: string | null;
    lastErrorPattern: string | null;
}

export interface LoopCheckResult {
    tripped: boolean;
    reason: string;
    level: number;
}

export interface CircuitBreakerStats {
    totalToolCalls: number;
    loopsDetected: number;
    estimatedTokensSaved: number;
    sessionStartTime: number;
    redirectsIssued: number;
    redirectsSuccessful: number;
}

// ─── Constants ───────────────────────────────────────────────────────

const MAX_HISTORY = 50;
const SAME_ERROR_THRESHOLD = 3;
const SAME_ERROR_WINDOW = 10;
const REFUSED_EDITS_THRESHOLD = 5;
const SAME_CHANGE_THRESHOLD = 3;
const EDITS_WINDOW = 15;
const WRITE_TEST_FAIL_THRESHOLD = 3;
const PER_FILE_FAILURE_THRESHOLD = 3;
const MAX_ESCALATION_LEVEL = 3;

// Average tokens burned per failed loop iteration (write + test + read error)
const TOKENS_PER_FAILED_ITERATION = 2000;

// TTL for history entries (5 minutes)
const HISTORY_TTL_MS = 300_000;

// ─── Error Hashing ──────────────────────────────────────────────────

/**
 * Extract a stable hash from error output.
 * Normalizes line numbers and timestamps so that the "same" error
 * (e.g., same type error in different locations) hashes identically.
 */
export function hashError(errorText: string): string {
    // Normalize: strip line/col numbers, timestamps, ANSI codes, addresses
    const normalized = errorText
        .replace(/\x1b\[[0-9;]*[A-Za-z]/g, "")                  // ANSI
        .replace(/\d{4}-\d{2}-\d{2}T[\d:.]+Z?/g, "[TIME]")      // ISO timestamps
        .replace(/:\d+:\d+/g, ":[L]:[C]")                        // line:col
        .replace(/line \d+/gi, "line N")                          // "line 42"
        .replace(/\d{13,}/g, "[TS]")                              // epoch timestamps
        .replace(/0x[a-fA-F0-9]+/gi, "[MEM]")                    // memory addresses
        .trim();

    return crypto.createHash("sha256").update(normalized).digest("hex").slice(0, 16);
}

/**
 * Detect if text contains error patterns.
 * Returns true if the text looks like an error output.
 */
export function containsError(text: string): boolean {
    // High-confidence patterns: a single match is sufficient
    const STRONG_PATTERNS = [
        /error\s+TS\d+/i,
        /npm\s+(?:ERR!|error)/im,
        /^\s*(?:FAIL|✕|×|✗)\s+/m,
        /ExitCode:\s*[1-9]/,
        /Process exited with code [1-9]/,
        /Command failed/i,
        /Build failed/i,
        /Tests?\s+failed/i,
    ];

    if (STRONG_PATTERNS.some((re) => re.test(text))) return true;

    // Weak patterns: may appear in comments, strings, or docs - require 2+ matches
    const WEAK_PATTERNS = [
        /^\w*Error:/m,
        /SyntaxError:/,
        /TypeError:/,
        /ReferenceError:/,
        /Cannot find module/,
        /ENOENT/,
    ];

    const weakMatches = WEAK_PATTERNS.filter((re) => re.test(text)).length;
    return weakMatches >= 2;
}

// ─── Circuit Breaker ────────────────────────────────────────────────

export class CircuitBreaker {
    private readonly projectRoot: string;
    private pendingRedirect = false;

    private state: CircuitBreakerState = {
        history: [],
        tripped: false,
        tripReason: null,
        consecutiveFailures: 0,
        perFileFailures: new Map(),
        escalationLevel: 0,
        lastTrippedFile: null,
        lastTrippedSymbol: null,
        lastErrorPattern: null,
    };

    private stats: CircuitBreakerStats = {
        totalToolCalls: 0,
        loopsDetected: 0,
        estimatedTokensSaved: 0,
        sessionStartTime: Date.now(),
        redirectsIssued: 0,
        redirectsSuccessful: 0,
    };

    constructor(projectRoot?: string) {
        this.projectRoot = projectRoot ?? process.cwd();
    }

    /**
     * Record a tool call and check for loop patterns.
     * Returns a LoopCheckResult indicating whether the breaker tripped.
     * `change` is what an edit asked for, to know the same one when it comes again.
     */
    recordToolCall(
        toolName: string,
        result: string,
        filePath?: string,
        symbolName?: string,
        isError?: boolean,
        change?: string,
    ): LoopCheckResult {
        const hasError = isError ?? containsError(result);
        const errorHash = hasError ? hashError(result) : null;

        // Normalize path to absolute + forward slashes - prevents split counters
        // when the same file arrives as "src/app.ts" vs "/Users/.../src/app.ts"
        const normalizedPath = filePath
            ? path.resolve(this.projectRoot, filePath).replace(/\\/g, "/")
            : null;

        const record: ToolCallRecord = {
            toolName,
            timestamp: Date.now(),
            errorHash,
            filePath: normalizedPath,
            symbolName: symbolName ?? null,
            change: change ? crypto.createHash("sha256").update(change).digest("hex") : null,
        };

        // Ring buffer: keep last MAX_HISTORY entries
        this.state.history.push(record);
        if (this.state.history.length > MAX_HISTORY) {
            this.state.history = this.state.history.slice(-MAX_HISTORY);
        }

        this.stats.totalToolCalls++;

        // Track consecutive failures
        if (hasError) {
            this.state.consecutiveFailures++;
        } else {
            this.state.consecutiveFailures = 0;
            // Credit the first successful call after each issued redirect, once.
            if (this.pendingRedirect) {
                this.stats.redirectsSuccessful++;
                this.pendingRedirect = false;
            }
        }

        // checkForLoop computes per-file counts from the live history.
        return this.checkForLoop();
    }

    /**
     * Check the history for loop patterns.
     */
    checkForLoop(): LoopCheckResult {
        // If already tripped, stay tripped
        if (this.state.tripped) {
            return {
                tripped: true,
                reason: this.state.tripReason ?? "",
                level: this.state.escalationLevel,
            };
        }

        // TTL eviction: functional filter (single pass, no splice)
        const now = Date.now();
        this.state.history = this.state.history.filter(r => now - r.timestamp <= HISTORY_TTL_MS);

        // Rebuild from the bounded live window. A fresh failure in the same file
        // must not keep its expired or evicted attempts alive.
        const history = this.state.history;
        const counts = this.state.perFileFailures;
        counts.clear();
        for (const { filePath, errorHash } of history) {
            if (!filePath) continue;
            if (errorHash) counts.set(filePath, (counts.get(filePath) ?? 0) + 1);
            else counts.delete(filePath);
        }

        // Only a failure completes a loop. A call that went well would trip in silence, and the next
        // one would be refused for it without being looked at.
        const last = history.at(-1);
        if (!last?.errorHash) return { tripped: false, reason: "", level: 0 };

        // Pattern 1: Same error hash appears 3+ times in last 10 calls
        const recentErrors = history.slice(-SAME_ERROR_WINDOW);
        const errorCounts = new Map<string, { count: number; file: string | null }>();
        for (const record of recentErrors) {
            if (record.errorHash) {
                const entry = errorCounts.get(record.errorHash) || { count: 0, file: null };
                entry.count++;
                if (record.filePath) entry.file = record.filePath;
                errorCounts.set(record.errorHash, entry);
            }
        }

        for (const [, entry] of errorCounts) {
            if (entry.count >= SAME_ERROR_THRESHOLD) {
                const fileHint = entry.file ? ` on ${entry.file}` : "";
                return this.trip(
                    `Same error repeated ${entry.count} times${fileHint}. ` +
                    `Stop and ask the human for guidance.`
                );
            }
        }

        // Pattern 2: edits of one file refused again and again, with other calls in between
        if (last.filePath && this.isMutation(last.toolName)) {
            const refused = history.slice(-EDITS_WINDOW)
                .filter(r => r.errorHash && r.filePath === last.filePath && this.isMutation(r.toolName)).length;
            if (refused >= REFUSED_EDITS_THRESHOLD) {
                return this.trip(
                    `${refused} edits of ${last.filePath} were refused in the last ${EDITS_WINDOW} calls. ` +
                    `Stop and ask the human for guidance.`
                );
            }
        }

        // Pattern 3: Alternating write→test→fail pattern 3+ times
        const writeTestFailCount = this.countWriteTestFailCycles();
        if (writeTestFailCount >= WRITE_TEST_FAIL_THRESHOLD) {
            return this.trip(
                `Write→test→fail cycle detected ${writeTestFailCount} times. ` +
                `Stop and ask the human for guidance.`
            );
        }

        // Pattern 4: Per-file failure threshold (prevents bypass via action alternation)
        for (const [file, count] of this.state.perFileFailures) {
            if (count >= PER_FILE_FAILURE_THRESHOLD) {
                return this.trip(
                    `File ${file} has failed ${count} consecutive times across different tool calls. ` +
                    `Stop and ask the human for guidance.`
                );
            }
        }

        return { tripped: false, reason: "", level: 0 };
    }

    /**
     * What to tell an edit that just went in when the same change keeps going in; "" if it does not.
     * It is only told: the edit is good, and so may be the next one.
     */
    repeatedChange(): string {
        const recent = this.state.history.slice(-EDITS_WINDOW);
        const last = recent.at(-1);
        if (!last?.change) return "";
        const times = recent.filter(r => r.change === last.change && r.filePath === last.filePath && !r.errorHash).length;
        if (times < SAME_CHANGE_THRESHOLD) return "";
        return `The same change has gone in ${times} times in the last ${EDITS_WINDOW} calls. ` +
            "If that is on purpose, such as breaking the code to see a test fail, go on. " +
            "If not, find out what keeps taking it out (another edit, `undo`, a formatter, another agent) " +
            "before you make it again, and ask the human if you are going back and forth between two versions.";
    }

    /**
     * Count write→test→fail cycles in recent history.
     * A cycle is: a call with a filePath (write), followed by a call
     * that looks like a test/build, followed by a call with an error.
     */
    private countWriteTestFailCycles(): number {
        const history = this.state.history;
        let cycles = 0;
        let i = 0;

        while (i < history.length - 2) {
            const step1 = history[i];
            const step2 = history[i + 1];
            const step3 = history[i + 2];

            const isWrite = step1.filePath !== null && this.isMutation(step1.toolName);
            const isTest = this.isTestLikeCall(step2);
            const isFail = step3.errorHash !== null;

            if (isWrite && isTest && isFail) {
                cycles++;
                i += 3; // skip past this cycle
            } else {
                i++;
            }
        }

        return cycles;
    }

    private isMutation(toolName: string): boolean {
        const mutations = ["nreki_code:edit", "nreki_code:batch_edit", "nreki_code:undo"];
        return mutations.includes(toolName.toLowerCase());
    }

    /**
     * Heuristic: does this tool call look like a test/build invocation?
     */
    private isTestLikeCall(record: ToolCallRecord): boolean {
        // AUDIT FIX: Match actual tool:action names from v3.0+ router
        const testTools = ["bash", "filter_output", "nreki_code:filter_output", "run_command"];
        return testTools.includes(record.toolName.toLowerCase()) || record.errorHash !== null;
    }

    /**
     * Trip the circuit breaker.
     */
    private trip(reason: string): LoopCheckResult {
        const newLevel = Math.min(
            this.state.escalationLevel + 1,
            MAX_ESCALATION_LEVEL,
        );
        this.state.escalationLevel = newLevel;
        this.state.tripped = true;
        this.state.tripReason = reason;
        this.state.lastErrorPattern = reason;

        // Capture context from the most recent history entry
        const lastEntry = this.state.history[this.state.history.length - 1];
        this.state.lastTrippedFile = lastEntry?.filePath ?? null;
        this.state.lastTrippedSymbol = lastEntry?.symbolName ?? null;

        this.stats.loopsDetected++;
        this.pendingRedirect = newLevel < MAX_ESCALATION_LEVEL;
        if (this.pendingRedirect) {
            this.stats.redirectsIssued++;
        }
        this.stats.estimatedTokensSaved += 5 * TOKENS_PER_FAILED_ITERATION;

        return { tripped: true, reason, level: newLevel };
    }

    /**
     * Full reset after human intervention or long inactivity.
     * Clears everything including per-file failure tracking.
     */
    reset(): void {
        this.pendingRedirect = false;
        this.state.tripped = false;
        this.state.tripReason = null;
        this.state.consecutiveFailures = 0;
        this.state.history = [];
        this.state.perFileFailures = new Map();
        this.state.escalationLevel = 0;
        this.state.lastTrippedFile = null;
        this.state.lastTrippedSymbol = null;
        this.state.lastErrorPattern = null;
    }

    /**
     * Soft reset: clear tripped state and purge history of the problematic file.
     * This gives Claude a clean slate (3 real attempts) with the new strategy,
     * while preserving escalationLevel so it escalates if the retry also fails.
     */
    softReset(): void {
        this.state.tripped = false;
        this.state.tripReason = null;

        const file = this.state.lastTrippedFile;
        if (file) {
            this.state.history = this.state.history.filter(r => r.filePath !== file);
            this.state.perFileFailures.delete(file);
        } else {
            // Terminal diagnostics need not name a file. Leaving the triggering
            // failures in the window can escalate on the next successful build.
            this.state.history = this.state.history.filter(r => r.filePath !== null || r.errorHash === null);
        }
        this.state.consecutiveFailures = 0;
        // NOTE: Do NOT clear escalationLevel - it must persist so the next
        // failure escalates to the next level instead of restarting from 1.
    }

    /**
     * Get circuit breaker statistics.
     */
    getStats(): CircuitBreakerStats {
        return { ...this.stats };
    }

    /**
     * Get current state (for debugging/inspection).
     */
    getState(): CircuitBreakerState {
        return {
            history: [...this.state.history],
            tripped: this.state.tripped,
            tripReason: this.state.tripReason,
            consecutiveFailures: this.state.consecutiveFailures,
            perFileFailures: new Map(this.state.perFileFailures),
            escalationLevel: this.state.escalationLevel,
            lastTrippedFile: this.state.lastTrippedFile,
            lastTrippedSymbol: this.state.lastTrippedSymbol,
            lastErrorPattern: this.state.lastErrorPattern,
        };
    }

    /**
     * Get the number of records in history (for testing ring buffer).
     */
    getHistoryLength(): number {
        return this.state.history.length;
    }
}
