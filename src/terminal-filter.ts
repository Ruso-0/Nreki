/**
 * terminal-filter.ts - Terminal entropy filter for NREKI.
 *
 * Filters noisy terminal output (npm errors, test failures, build logs)
 * to extract only actionable information. Typical savings: 90-98% on
 * error output from failed builds or test runs.
 */

import { estimateTokens } from "./utils/token-estimator.js";

// ─── Types ───────────────────────────────────────────────────────────

export interface ErrorSummary {
    errorCount: number;
    uniqueErrors: string[];
    firstError: string | null;
    affectedFiles: string[];
    /** Attribution for the breaker. A Python stack frame alone does not identify a failing file. */
    failureFile?: string;
    summary: string;
}

export interface FilterResult {
    original_tokens: number;
    filtered_tokens: number;
    reduction_percent: number;
    error_summary: ErrorSummary;
    filtered_text: string;
}

// ─── ANSI Stripping ─────────────────────────────────────────────────

// Matches all ANSI escape sequences: CSI (ESC[), OSC (ESC]), and SGR params
const ANSI_RE = /\x1b\[[0-9;]*[A-Za-z]|\x1b\][^\x07]*\x07|\x1b[()][A-Z0-9]|\x1b[=>]/g;

export function stripAnsiCodes(text: string): string {
    return text.replace(ANSI_RE, "");
}

// ─── Line Normalization (for near-duplicate detection) ──────────────

function normalizeLine(line: string): string {
    // Only normalize line:col numbers in non-user paths (node_modules, internal, anonymous)
    // to avoid collapsing genuinely different user source errors
    if (line.includes("node_modules") ||
        line.includes("internal/") ||
        line.includes("<anonymous>")) {
        return line
            .replace(/:\d+:\d+/g, ":L:C")          // line:col numbers
            .replace(/0x[a-fA-F0-9]+/gi, "0xADDR") // memory addresses
            .replace(/\d{13,}/g, "TIMESTAMP")       // epoch timestamps
            .replace(/:\d+\)/g, ":N)")              // single line numbers
            .trim();
    }
    // User source lines: only normalize memory addresses and timestamps
    return line
        .replace(/0x[a-fA-F0-9]+/gi, "0xADDR")
        .replace(/\d{13,}/g, "TIMESTAMP")
        .trim();
}

// ─── Line Deduplication ─────────────────────────────────────────────

export function deduplicateLines(lines: string[]): string[] {
    if (lines.length === 0) return [];

    const result: string[] = [];
    let i = 0;

    while (i < lines.length) {
        const current = lines[i];

        // Count consecutive duplicates of this exact line
        let count = 1;
        while (i + count < lines.length && lines[i + count] === current) {
            count++;
        }

        if (count > 2) {
            // Keep line once, note repetitions
            result.push(current);
            result.push(`  [repeated ${count - 1} more times]`);
            i += count;
            continue;
        }

        // Check for repeating blocks: find if lines[i..i+blockLen) repeats
        let blockCollapsed = false;
        if (i + 3 <= lines.length) {
            for (let blockLen = 3; blockLen <= Math.min(20, Math.floor((lines.length - i) / 2)); blockLen++) {
                let repeats = 1;
                let j = i + blockLen;
                while (j + blockLen <= lines.length) {
                    let matches = true;
                    for (let k = 0; k < blockLen; k++) {
                        if (lines[j + k] !== lines[i + k]) {
                            matches = false;
                            break;
                        }
                    }
                    if (!matches) break;
                    repeats++;
                    j += blockLen;
                }

                if (repeats >= 2) {
                    // Show block once, note repetitions
                    for (let k = 0; k < blockLen; k++) {
                        result.push(lines[i + k]);
                    }
                    result.push(`  [block repeated ${repeats} times, showing once]`);
                    i += blockLen * repeats;
                    blockCollapsed = true;
                    break;
                }
            }
        }

        if (!blockCollapsed) {
            result.push(current);
            i += count; // skip any duplicates (1 or 2)
            if (count === 2) {
                result.push(current);
            }
        }
    }

    // Second pass: normalize-based dedup for near-duplicates
    // (e.g., stack traces differing only in line numbers or addresses)
    const seen = new Set<string>();
    return result.filter(line => {
        const normalized = normalizeLine(line);
        if (seen.has(normalized)) return false;
        seen.add(normalized);
        return true;
    });
}

// ─── Node Modules Filtering ────────────────────────────────────────

const NODE_MODULES_RE = /^\s+at\s+.*node_modules[/\\]/;
const INTERNAL_RE = /^\s+at\s+.*\((?:node:|internal\/)/;

export function filterNodeModules(lines: string[]): string[] {
    const result: string[] = [];
    let collapsedCount = 0;

    for (const line of lines) {
        if (NODE_MODULES_RE.test(line) || INTERNAL_RE.test(line)) {
            collapsedCount++;
            continue;
        }

        // Flush collapsed count before a non-collapsed line
        if (collapsedCount > 0) {
            result.push(`  [${collapsedCount} frames in node_modules/internal]`);
            collapsedCount = 0;
        }

        result.push(line);
    }

    // Flush remaining
    if (collapsedCount > 0) {
        result.push(`  [${collapsedCount} frames in node_modules/internal]`);
    }

    return result;
}

// ─── Passing Test Run Collapsing ────────────────────────────────────

const PASSING_TEST_LINE_RE =
    /^(?:\s*(?:PASS|✓|✔)\s+\S+|\s*ok\s+(?:\d+\s+-\s+|\S+\s+\(?[\d.]+m?s\)?)|test\s+\S+\s+\.\.\.\s+ok\s*$|\S+::\S+\s+PASSED(?:\s+\[\s*\d+%\])?\s*$)/;

export function isPassingTestLine(line: string): boolean {
    return PASSING_TEST_LINE_RE.test(line);
}

/** Collapse runs of per-test/per-suite passing lines while keeping surrounding failures and summaries. */
export function collapsePassingTests(lines: string[]): string[] {
    if (lines.length === 0) return [];
    const result: string[] = [];
    let passCount = 0;
    let samplePass: string | null = null;

    const flush = () => {
        if (passCount === 0) return;
        if (passCount <= 2 && samplePass !== null) {
            for (let k = 0; k < passCount; k++) result.push(lines[sampleIdx + k]);
        } else {
            result.push(`  [${passCount} passing test lines omitted]`);
        }
        passCount = 0;
        samplePass = null;
    };

    let sampleIdx = 0;
    for (let i = 0; i < lines.length; i++) {
        if (PASSING_TEST_LINE_RE.test(lines[i])) {
            if (passCount === 0) {
                samplePass = lines[i];
                sampleIdx = i;
            }
            passCount++;
        } else {
            flush();
            result.push(lines[i]);
        }
    }
    flush();
    return result;
}

// ─── Error Summary Extraction ───────────────────────────────────────

// Common error patterns
const TS_ERROR_RE = /error TS(\d+):\s*(.+)/;
const NODE_ERROR_RE = /^\s*(\w*Error):\s*(.+)/;
const NPM_ERR_RE = /^npm (?:ERR!|error)\s*(.+)/i;
// Require an extension boundary so .tsx and .jsx aren't reported as .ts and .js.
// Accept drive letters, spaces in absolute paths, and Node's parenthesized frames.
const SOURCE_PATH = String.raw`(?:[A-Za-z]:[\\/][^:*?"<>|\r\n]+?|[^\s:()*?"<>|]+)\.(?:tsx?|jsx?|py|go|rs|mjs|cjs|mts|cts|kts?|java|cs|cpp|cc|cxx|hpp|hh|hxx|c|h)\b`;
const FILE_PATH_RE = new RegExp(String.raw`(?:^|[\s("'])(${SOURCE_PATH})`, "gi");
const TEST_FAIL_RE = new RegExp(String.raw`^\s*(?:FAIL|✕|×|✗)\s+(${SOURCE_PATH})`, "i");
/**
 * Lines that report a failure. They are counted and feed the circuit breaker, so the word alone
 * is not enough: three green runs of a test named "handles failed payments" tripped it.
 */
const FAILURE_PATTERNS = [
    // Runners and build tools print the verdict in capitals, first or last on the line.
    /^\s*(?:--- )?FAIL(?:ED|URES?)?\b/,
    /\bFAILED(?:\s+\[\s*\d+%\])?[.!]?\s*$/,
    /^\s*(?:not ok\b|[✕×✗✖]\s+\S)/,
    /\b(?:build|command|tests?) fail(?:ed|ure)\b/i,
    // file:line: error: …, file(line): error C2065: …, error[E0308]: …
    /(?:^|[:)\]])\s*(?:fatal )?error(?:\[\w+\]| [A-Z]{1,6}\d+)?\s*:/i,
    /^\s*(?:fatal|panic|exception):/i,
    /^\s*\[?(?:ERROR|FATAL|SEVERE)\b/, // Maven, webpack, loggers
    // Compilers that give the place without the word: Go, kotlinc; then ESLint and pytest.
    /^\s*\S+\.go:\d+:\d+: \S/,
    /^e: \S/,
    /^\s+\d+:\d+\s+error\s/,
    /^E\s{2,}\S/,
    /^\s*(?:Exception in thread "[^"]*" )?(?:[\w$]+\.)+\w*(?:Error|Exception)\b/, // JVM
    /\bpanicked at\b/,
    /^make(?:\[\d+\])?: \*\*\*/,
    /\bExitCode:\s*[1-9]|\bexit(?:ed)?(?: with)? (?:code|status):?\s*[1-9]/i,
];
/** Worth keeping when lines are cut, too loose to count: totals, causes, traces. */
const FAILURE_SIGNAL_RE = /\b(?:\w*errors?|fail(?:ed|ing|ures?)?|\w*exception|fatal|panic(?:ked)?|traceback)\b/i;
const STACK_OR_LOC_RE = /^\s+at\s+|:\d+(?::\d+)?\b|\(\d+,\d+\)/;

/** "0 failed", "Failed: 0", "# fail 0", "0 Error(s)": totals that say nothing failed. */
function reportsNoFailure(line: string): boolean {
    return /\b0 (?:tests? )?(?:fail(?:ed|ing|ures?)|errors?)\b|\b(?:fail(?:ed|ures?)?|errors?)\s*[:= ]\s*0\b/i.test(line)
        && !/\b[1-9]\d* (?:tests? )?(?:fail(?:ed|ing|ures?)|errors?)\b|\b(?:fail(?:ed|ures?)?|errors?)\s*[:= ]\s*[1-9]/i.test(line);
}

function diagnostic(line: string): string | null {
    if (isPassingTestLine(line) || reportsNoFailure(line)) return null;
    const ts = TS_ERROR_RE.exec(line);
    if (ts) return `TS${ts[1]}: ${ts[2].trim()}`;
    const runtime = NODE_ERROR_RE.exec(line);
    if (runtime) return `${runtime[1]}: ${runtime[2].trim()}`;
    const npm = NPM_ERR_RE.exec(line);
    if (npm) return `npm: ${npm[1].trim()}`;
    const test = TEST_FAIL_RE.exec(line);
    if (test) return `FAIL: ${test[1]}`;
    return FAILURE_PATTERNS.some(pattern => pattern.test(line)) ? line.trim() : null;
}

export function extractErrorSummary(text: string): ErrorSummary {
    const uniqueErrors = new Set<string>();
    const affectedFiles = new Set<string>();
    const traceFiles = new Set<string>();
    const pythonFiles = new Set<string>();
    let firstError: string | null = null;
    let failureFile: string | undefined;
    let firstDiagnostic = true;
    const lines = text.split("\n");

    for (const [index, line] of lines.entries()) {
        if (isPassingTestLine(line)) continue;
        const error = diagnostic(line);
        if (error) {
            firstDiagnostic = firstError === null;
            uniqueErrors.add(error);
            firstError ??= error;
            // Unlike JS frames, a Python traceback precedes the diagnostic.
            // Show user frames nearest first without attributing every failure to the runner.
            if (index > 0 && /^\s/.test(lines[index - 1])) {
                const frames = pythonFrames(lines, index);
                for (let j = 0; j < frames.length; j += 2) {
                    const file = PYTHON_FRAME_RE.exec(lines[frames[j]])?.[1];
                    if (file && !PYTHON_LIBRARY_RE.test(file)) pythonFiles.add(file);
                }
            }
        } else if (!firstError || !STACK_OR_LOC_RE.test(line)) {
            continue;
        }
        for (const match of line.matchAll(FILE_PATH_RE)) {
            if (/(^|[\\/])node_modules[\\/]/.test(match[1])) continue;
            (error ? affectedFiles : traceFiles).add(match[1]);
            if (firstDiagnostic) failureFile ??= match[1];
        }
    }
    for (const file of pythonFiles) affectedFiles.add(file);
    for (const file of traceFiles) affectedFiles.add(file);

    const errorCount = uniqueErrors.size;
    const uniqueList = [...uniqueErrors].sort();
    const fileList = [...affectedFiles];

    let summary: string;
    if (errorCount === 0) {
        summary = "No structured errors detected in output.";
    } else if (errorCount === 1) {
        summary = `1 error: ${uniqueList[0]}`;
    } else {
        summary = `${errorCount} unique errors. First: ${firstError}`;
    }

    return {
        errorCount,
        uniqueErrors: uniqueList,
        firstError,
        affectedFiles: fileList,
        failureFile,
        summary,
    };
}

// ─── Main Filter Pipeline ───────────────────────────────────────────

/** Lines kept from the end, where a run states its outcome: node:test ends with 8 lines of totals. */
const OUTCOME_LINES = 8;

const PYTHON_FRAME_RE = /^\s+File "([^"]+)", line \d+/;
const PYTHON_LIBRARY_RE = /[\\/](?:site-packages|dist-packages|lib[\\/]python[\d.]+|Python\d+[\\/]Lib)[\\/]|^</i;

/** Python prints where an error happened above it: those lines, the project's nearest frame first. */
function pythonFrames(lines: string[], error: number): number[] {
    const own: number[] = [], library: number[] = [];
    for (let i = error - 1; i >= Math.max(0, error - 60) && /^\s+\S/.test(lines[i]); i--) {
        const frame = PYTHON_FRAME_RE.exec(lines[i]);
        if (frame) (PYTHON_LIBRARY_RE.test(frame[1]) ? library : own).push(i, i + 1);
    }
    return [...own, ...library];
}

/** Reserve the error lines before spending space on any surrounding context. */
function truncatePreservingErrors(lines: string[], maxLines: number): string[] {
    if (lines.length <= maxLines) return lines;
    const keep = new Set<number>();
    const add = (i: number) => { if (keep.size < maxLines && i >= 0 && i < lines.length) keep.add(i); };
    const errors: number[] = [], signals: number[] = [];
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (diagnostic(line)) errors.push(i);
        else if (FAILURE_SIGNAL_RE.test(line) && !isPassingTestLine(line) && !reportsNoFailure(line)) {
            // A bare AssertionError or a custom Exception can still have a traceback.
            // Keep its location without feeding extra failures to the circuit breaker.
            if (pythonFrames(lines, i).length > 0) errors.push(i);
            else signals.push(i);
        }
    }
    // Include the last failure even if more diagnostics exist than fit.
    for (const i of errors.slice(0, maxLines - 1)) add(i);
    if (errors.length > 0) add(errors[errors.length - 1]);
    const anchors = [...keep];
    const outcome = Math.min(OUTCOME_LINES, Math.floor(maxLines / 5));
    for (let i = lines.length - 1, n = 0; i >= 0 && n < outcome; i--) if (lines[i].trim()) { add(i); n++; }
    for (const anchor of anchors) for (const i of pythonFrames(lines, anchor).slice(0, 2)) add(i);
    for (const offset of [1, 2, -1, 3, 4, 5, 6]) for (const anchor of anchors) add(anchor + offset);
    // Failures of a tool no pattern knows: from both ends, as causes come early and totals late.
    for (let i = 0; i < signals.length; i++) { add(signals[i]); add(signals[signals.length - 1 - i]); }
    for (let i = 0; keep.size < maxLines; i++) add(i);
    return [...keep].sort((a, b) => a - b).map(i => lines[i]);
}

export function filterTerminalOutput(
    raw: string,
    maxLines: number = 100
): FilterResult {
    if (!raw || raw.trim().length === 0) {
        return {
            original_tokens: 0,
            filtered_tokens: 0,
            reduction_percent: 0,
            error_summary: {
                errorCount: 0,
                uniqueErrors: [],
                firstError: null,
                affectedFiles: [],
                summary: "Empty input.",
            },
            filtered_text: "",
        };
    }

    const stripped = stripAnsiCodes(raw);
    const originalTokens = estimateTokens(stripped);
    const limit = Number.isFinite(maxLines) ? Math.max(1, Math.floor(maxLines)) : 100;
    const lines = stripped.split(/\r?\n/);
    const filtered = collapsePassingTests(filterNodeModules(deduplicateLines(lines)));
    // The note takes one of the lines: glued to the last one, it ran into the outcome of the run.
    const noted = filtered.length > limit && limit > 1;
    const selected = truncatePreservingErrors(filtered, noted ? limit - 1 : limit);
    const errorSummary = extractErrorSummary(stripped);

    let filteredText = selected.join("\n");
    if (noted) {
        const note = `\n  [... truncated to ${selected.length} lines, ${filtered.length - selected.length} lines omitted]`;
        if (estimateTokens(filteredText + note) <= originalTokens) filteredText += note;
    }

    // Even a deduplication marker can cost more than the duplicate text.
    // Falling back to source lines must still respect max_lines and keep failures.
    let filteredTokens = estimateTokens(filteredText);
    if (filteredTokens >= originalTokens) {
        filteredText = lines.length <= limit ? stripped : truncatePreservingErrors(lines, limit).join("\n");
        filteredTokens = estimateTokens(filteredText);
    }
    const reductionPercent = originalTokens > 0
        ? Math.round((1 - filteredTokens / originalTokens) * 100)
        : 0;

    return {
        original_tokens: originalTokens,
        filtered_tokens: filteredTokens,
        reduction_percent: Math.max(0, reductionPercent),
        error_summary: errorSummary,
        filtered_text: filteredText,
    };
}
