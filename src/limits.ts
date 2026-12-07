/**
 * limits.ts — central knobs for NREKI's semantic-edit guardrails.
 *
 * Empirical analysis: docs/threshold-empirical-analysis.md (v11.3.1 sprint).
 * Furia adversarial review: docs/furia-threshold-review.md.
 */

import { logger } from "./utils/logger.js";

const SYMBOL_REPLACE_LIMIT_DEFAULT = 100;
const SYMBOL_REPLACE_LIMIT_MAX = 1000;

function parseLimitEnv(raw: string | undefined, defaultValue: number, maxValue: number, name: string): number {
    if (raw === undefined || raw === "") return defaultValue;
    const parsed = Number.parseInt(raw, 10);
    if (!Number.isFinite(parsed) || parsed < 1) {
        logger.warn(`[limits] ${name}="${raw}" is not a positive integer; falling back to default ${defaultValue}.`);
        return defaultValue;
    }
    if (parsed > maxValue) {
        logger.warn(`[limits] ${name}=${parsed} exceeds sanity ceiling ${maxValue}; clamping to ${maxValue}.`);
        return maxValue;
    }
    return parsed;
}

/**
 * Maximum line count (inclusive) of an existing symbol that `mode:"replace"`
 * will accept. Symbols larger than this must be edited via `mode:"patch"`
 * with `search_text`/`replace_text`, or decomposed via `prepare_refactor`.
 *
 * Default: 100 — empirical p99 of typical TS libraries, p95 of NREKI src/.
 * Override: `NREKI_SYMBOL_LIMIT=<int>` (clamped to 1..1000).
 *
 * Rationale (Phase 1 measurement):
 *   - At 40 L (legacy): blocks 10.45% of real-world functions, 19.06% of NREKI's own src/.
 *   - At 100 L (current): blocks 3.02% — true god-functions only.
 */
export const SYMBOL_REPLACE_LIMIT: number = parseLimitEnv(
    process.env.NREKI_SYMBOL_LIMIT,
    SYMBOL_REPLACE_LIMIT_DEFAULT,
    SYMBOL_REPLACE_LIMIT_MAX,
    "NREKI_SYMBOL_LIMIT",
);

/**
 * Maximum line count of a patch's `replace_text` in `edit` and `batch_edit`: a patch is a
 * diff, not a rewrite. A larger one is refused: decompose the change.
 */
export const PAYLOAD_LINE_LIMIT = 80;
/** A replace's `new_code`: a symbol of up to SYMBOL_REPLACE_LIMIT lines may grow a little. */
export const REPLACE_PAYLOAD_LINE_LIMIT = 120;
/** An insert's `new_code`: room for a declaration moved in from another file in the same batch. */
export const INSERT_PAYLOAD_LINE_LIMIT = 160;

/** The payload cap of one edit in `mode`. */
export function payloadLineLimit(mode: string | undefined): number {
    if (mode === "patch") return PAYLOAD_LINE_LIMIT;
    if (mode === "insert_before" || mode === "insert_after") return INSERT_PAYLOAD_LINE_LIMIT;
    return REPLACE_PAYLOAD_LINE_LIMIT;
}

/** Lines of an edit payload as the caps count them: the break that ends the last line starts no other. */
export function countPayloadLines(text: string): number {
    return text === "" ? 0 : text.replace(/\r?\n$/, "").split("\n").length;
}
