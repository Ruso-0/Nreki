/**
 * Token estimation utility extracted from Embedder
 * during v11.0.0 amputation (Sub-sprint 2.2.2.x).
 *
 * Phase 5.5.1 (Sprint Empirical Verify): replaced heuristic chars/3.5
 * with real BPE tokenizer (tiktoken o200k_base since 12.1.1) for genuine measurement.
 * Falls back to heuristic if WASM init fails.
 *
 * Used cross-codebase for logUsage tokens, compression decisions,
 * tool response sizing.
 */

import { createRequire } from "node:module";
import { createHash } from "node:crypto";
import type { GrepBudget } from "../search/regex-texts.js";

/** Numeric counts only. Never use a path/mtime as proof that code is still readable. */
export class WholeFileTokens {
    private readonly counts = new Map<string, number>();
    private static readonly ENTRY = 256; // digest + estimated Map/key overhead
    constructor(private readonly budget: GrepBudget) {
        budget.dropTokens = () => this.clear();
    }

    count(text: string, form: "original" | "lf" | "lf-trimmed"): number {
        // Caller supplies the actual string used for selection, after normalization.
        const enc = getEncoder();
        if (!enc || this.budget.limitBytes < WholeFileTokens.ENTRY) return estimateTokens(text);
        const key = "o200k_base:" + form + ":" + createHash("sha256").update(text, "utf16le").digest("base64");
        const hit = this.counts.get(key);
        if (hit !== undefined) {
            this.counts.delete(key);
            this.counts.set(key, hit);
            return hit;
        }
        let count: number;
        try { count = enc.encode_ordinary(text).length; }
        catch { return Math.ceil(text.length / 3.5); } // Never persist a heuristic as an exact count.
        if (this.counts.size >= 2048 || !this.budget.reserve(WholeFileTokens.ENTRY, "tokens")) {
            const first = this.counts.keys().next();
            if (first.done) return count;
            this.counts.delete(first.value);
        }
        this.counts.set(key, count);
        return count;
    }

    clear(): void {
        this.budget.release(this.counts.size * WholeFileTokens.ENTRY);
        this.counts.clear();
    }
}

let _encoder: import("tiktoken").Tiktoken | null = null;
let _encoderInitAttempted = false;

function getEncoder(): import("tiktoken").Tiktoken | null {
    if (_encoder) return _encoder;
    if (_encoderInitAttempted) return null;
    _encoderInitAttempted = true;
    try {
        const _require = createRequire(import.meta.url);
        const { get_encoding } = _require("tiktoken") as typeof import("tiktoken");
        // o200k_base: the tokenizer of current OpenAI models (Codex) and of NREKI's
        // token-economy tests; cl100k_base set budgets in another unit.
        _encoder = get_encoding("o200k_base");
        return _encoder;
    } catch {
        return null;
    }
}

// A handler records usage, then the middleware measures the same response. Share only
// the last exact BPE result until the next event-loop turn. A rewritten/capped reply
// has a different key and is measured afresh. Never remember an approximate fallback.
let lastCount: { text: string; count: number } | undefined;

export function estimateTokens(text: string, _isCode: boolean = true): number {
    if (lastCount?.text === text) return lastCount.count;
    const enc = getEncoder();
    if (enc) {
        try {
            const count = enc.encode_ordinary(text).length;
            if (text.length <= 65_536) {
                if (!lastCount) setImmediate(() => { lastCount = undefined; }).unref();
                lastCount = { text, count };
            }
            return count;
        } catch {
            // fall through to heuristic
        }
    }
    // Heuristic fallback: 3.5 chars/token for code
    return Math.ceil(text.length / 3.5);
}
