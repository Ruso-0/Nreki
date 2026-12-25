/**
 * voyage.ts — Minimal Voyage AI embeddings client (BYOK, opt-in).
 *
 * A NREKI-specific key enables dense search and reranking at MCP startup.
 * A generic VOYAGE_API_KEY alone requires explicit opt-in with NREKI_SEMANTIC=voyage.
 * The client requests float output, then normalizes and quantizes vectors locally.
 */

import { type Json, jsonAt } from "../utils/json.js";
import { logger } from "../utils/logger.js";
import { availableVoyageKey, readSavedVoyageKey } from "../utils/voyage-key.js";

const VOYAGE_URL = "https://api.voyageai.com/v1/embeddings";

export interface VoyageConfig { apiKey: string; model: string; rerankModel?: string }

export function resolveVoyageConfig(env: NodeJS.ProcessEnv = process.env): VoyageConfig | null {
    if ((env.NREKI_SEMANTIC ?? "").trim().toLowerCase() !== "voyage") return null;
    const apiKey = availableVoyageKey(env)?.key ?? "";
    if (!apiKey) return null;
    const rerank = /^(1|on|true)$/i.test((env.NREKI_VOYAGE_RERANK ?? "").trim());
    return {
        apiKey, model: env.NREKI_VOYAGE_MODEL?.trim() || "voyage-code-4",
        ...(rerank ? { rerankModel: env.NREKI_VOYAGE_RERANK_MODEL?.trim() || "rerank-3" } : {}),
    };
}

/**
 * Live MCP server runtime auto-activation:
 *  - If the user saved an NREKI-specific key (`~/.nreki/voyage.key` or `NREKI_VOYAGE_API_KEY`)
 *    and did not explicitly set `NREKI_SEMANTIC` (e.g. `off`), turn `NREKI_SEMANTIC=voyage` on
 *    automatically so MCP hosts whose JSON omitted `env.NREKI_SEMANTIC` still use Voyage.
 *    (A generic `VOYAGE_API_KEY` from another tool never auto-activates without opt-in.)
 *  - When `NREKI_SEMANTIC=voyage` is active with a NREKI-specific key and `NREKI_VOYAGE_RERANK` was not
 *    explicitly set (e.g. `0`/`off`), enable `rerank-3` (`NREKI_VOYAGE_RERANK=1`) automatically.
 */
export function applyAutoVoyageRuntimeDefaults(
    env: NodeJS.ProcessEnv = process.env,
    readSavedKey: () => string | null = readSavedVoyageKey,
): { activatedSemantic: boolean; activatedRerank: boolean } {
    const semantic = env.NREKI_SEMANTIC?.trim().toLowerCase();
    if (env.VITEST || (semantic !== undefined && semantic !== "voyage") ||
        (!env.NREKI_VOYAGE_API_KEY?.trim() && !readSavedKey())) {
        return { activatedSemantic: false, activatedRerank: false };
    }
    const activatedSemantic = semantic === undefined;
    const activatedRerank = env.NREKI_VOYAGE_RERANK === undefined;
    if (activatedSemantic) env.NREKI_SEMANTIC = "voyage";
    if (activatedRerank) env.NREKI_VOYAGE_RERANK = "1";
    return { activatedSemantic, activatedRerank };
}

export type EmbedResult =
    | { ok: true; vectors: Float32Array[] }
    /** retryable: 429 / 5xx / network; otherwise (401, 403, 400, malformed) retrying is pointless */
    | { ok: false; retryable: boolean; retryAfterMs?: number; reason: string; limits?: RateLimits };

/** Account limits a 429 states (an account without a payment method: "3 RPM and 10K TPM"). */
export interface RateLimits { rpm: number; tpm: number }

/** Read "N RPM and MK TPM" from an error detail; null when absent. */
export function parseRateLimits(detail: string): RateLimits | null {
    const m = /(\d+(?:\.\d+)?)\s*RPM\s+and\s+(\d+(?:\.\d+)?)\s*([KkMm]?)\s*TPM/.exec(detail);
    if (!m) return null;
    const scale = m[3].toLowerCase() === "k" ? 1_000 : m[3].toLowerCase() === "m" ? 1_000_000 : 1;
    const rpm = Number(m[1]);
    const tpm = Number(m[2]) * scale;
    return rpm > 0 && tpm > 0 ? { rpm, tpm } : null;
}

const logged = new Set<string>();

/** Log a Voyage condition once per process (a dead key must not log on every search). */
export function voyageLogOnce(key: string, level: "info" | "warn", msg: string): void {
    if (logged.has(key)) return;
    logged.add(key);
    logger[level](msg);
}

/** Test hook: forget which messages were already logged. */
export function resetVoyageLogs(): void {
    logged.clear();
}

/** One embeddings request. Never throws. */
export async function voyageEmbed(
    cfg: VoyageConfig,
    texts: string[],
    inputType: "query" | "document",
    timeoutMs: number,
): Promise<EmbedResult> {
    let res: Response;
    try {
        res = await fetch(VOYAGE_URL, {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${cfg.apiKey}` },
            body: JSON.stringify({ input: texts, model: cfg.model, input_type: inputType }),
            signal: AbortSignal.timeout(timeoutMs),
        });
    } catch (err) {
        const reason = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
        return { ok: false, retryable: true, reason };
    }
    if (!res.ok) {
        const retryable = res.status === 429 || res.status >= 500;
        const after = Number(res.headers?.get?.("retry-after"));
        const hint = res.status === 401 || res.status === 403 ? " (check the API key)"
            : res.status === 429 ? " (rate limited)" : "";
        // The body says WHY (e.g. "no payment method: reduced rate limits of 3 RPM
        // and 10K TPM"). It never contains the key.
        let detail = "";
        try { detail = (await res.text?.())?.slice(0, 400) ?? ""; } catch { /* no body */ }
        const limits = res.status === 429 ? parseRateLimits(detail) : null;
        return {
            ok: false, retryable, reason: `HTTP ${res.status}${hint}`,
            ...(Number.isFinite(after) && after > 0 ? { retryAfterMs: after * 1000 } : {}),
            ...(limits ? { limits } : {}),
        };
    }
    let answer: Json;
    try {
        answer = await res.json();
    } catch {
        return { ok: false, retryable: true, reason: "malformed JSON response" };
    }
    const mismatch = { ok: false, retryable: false, reason: "response did not match the request" } as const;
    const data = jsonAt(answer, "data");
    if (!Array.isArray(data) || data.length !== texts.length) return mismatch;
    const vectors: Float32Array[] = new Array(texts.length);
    let dim: number | undefined;
    for (const [i, row] of data.entries()) {
        const at = jsonAt(row, "index") ?? i;
        const embedding = jsonAt(row, "embedding");
        if (typeof at !== "number" || !Number.isInteger(at) || at < 0 || at >= texts.length || vectors[at] ||
            !Array.isArray(embedding) || !embedding.length) return mismatch;
        const values = embedding.filter(value => typeof value === "number");
        if (values.length !== embedding.length || !values.every(Number.isFinite)) return mismatch;
        dim ??= values.length;
        if (values.length !== dim) return mismatch;
        vectors[at] = new Float32Array(values);
    }
    return { ok: true, vectors };
}

/** Unit-normalize, then map each component to int8 (dot product ≈ 127² · cosine). */
export function quantize(vec: Float32Array): Int8Array {
    let norm = 0;
    for (let i = 0; i < vec.length; i++) norm += vec[i] * vec[i];
    norm = Math.sqrt(norm) || 1;
    const out = new Int8Array(vec.length);
    for (let i = 0; i < vec.length; i++) out[i] = Math.max(-127, Math.min(127, Math.round((vec[i] / norm) * 127)));
    return out;
}
