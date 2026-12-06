import { createHash } from "node:crypto";
import path from "node:path";
import type { EmbeddingSource } from "../database.js";
import { redactSecrets } from "../utils/imports.js";
import { isSensitivePath } from "../utils/path-jail.js";

export const EMBEDDING_BODY_CHARS = 6000;

/** Shared by Voyage and offline cache maintenance. Changing this text changes persisted keys. */
export function embeddingInput(root: string, c: Pick<EmbeddingSource, "path" | "raw_code" | "node_type" | "context_comment">): { text: string } | { skipped: "skippedShort" | "skippedExcluded" } {
    const rel = path.relative(root, c.path).split(path.sep).join("/");
    if (isSensitivePath(c.path) || !rel || rel === ".." || rel.startsWith("../") || path.isAbsolute(rel)) {
        return { skipped: "skippedExcluded" };
    }
    const code = c.node_type === "top_level" ? c.raw_code.replace(/^\s*import\b[^\n]*$/gm, "").trim() : c.raw_code;
    if (code.replace(/\s+/g, "").length < 40) return { skipped: "skippedShort" };
    const limit = c.node_type === "class" || c.node_type === "element" || c.node_type === "html_anchor" ? 2500 : EMBEDDING_BODY_CHARS;
    return { text: [rel, redactSecrets((c.context_comment ?? "").trim()), redactSecrets(code).slice(0, limit)].filter(Boolean).join("\n") };
}

export function embeddingHash(text: string): string {
    return createHash("sha256").update(text).digest("hex");
}
