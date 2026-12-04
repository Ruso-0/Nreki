/**
 * nreki-block.ts — Where is NREKI's own text inside a file the user owns?
 *
 * Since v12.0.1 `init` wraps its block in <!-- nreki:begin/end --> sentinels.
 * Older installs (v9–v12.0) wrote it bare. Their end used to be guessed as
 * "the first heading that is not `## N.`", so a team section such as
 * "## 1. Despliegue" after the block was deleted by an upgrade or `deinit`
 * (audit 2026-12-03 F7/F8). A legacy block is now the run of lines, from the
 * marker on, that NREKI's templates really contained (fingerprints of every
 * historical template version). A line NREKI never wrote is never removed.
 */
import { createHash } from "crypto";
import { LEGACY_TEMPLATE_LINE_HASHES } from "./legacy-template-lines.js";

export const BLOCK_BEGIN = "<!-- nreki:begin -->";
export const BLOCK_END = "<!-- nreki:end -->";

export interface NrekiBlockSpan {
    /** Offset where the block starts (start of its first line). */
    start: number;
    /** Offset just past the block (past the newline of its last line). */
    end: number;
    /** Delimited by sentinels (exact by construction). */
    sentinel: boolean;
    /**
     * Every line of the block is NREKI's and no NREKI template line follows
     * foreign text after it. False: the old block was edited by hand or is
     * interleaved with the user's text — nothing may be replaced or removed.
     */
    exact: boolean;
    /** 1-based line where recognition stopped on foreign text (for messages). */
    stopLine?: number;
}

/** Must match scripts/gen-legacy-template-lines.mjs. */
export function normalizeTemplateLine(line: string): string {
    return line.replace(/\s+/g, " ").trim();
}

function isTemplateLine(line: string): boolean {
    const n = normalizeTemplateLine(line);
    return n.length > 0 && LEGACY_TEMPLATE_LINE_HASHES.has(createHash("sha256").update(n).digest("hex").slice(0, 12));
}

/** A template line that does not occur in someone's own text by chance ("---" does; "## 5. VERIFICATION" does not). */
function isDistinctiveTemplateLine(line: string): boolean {
    const n = normalizeTemplateLine(line);
    return n.length >= 8 && /[A-Za-z]/.test(n) && isTemplateLine(line);
}

function lineEndAt(text: string, from: number): number {
    const nl = text.indexOf("\n", from);
    return nl === -1 ? text.length : nl + 1;
}

/** The sentinel block of `text`: start, and end past its trailing newline. */
function sentinelSpan(text: string): NrekiBlockSpan | null {
    const begin = text.indexOf(BLOCK_BEGIN);
    const endTag = begin === -1 ? -1 : text.indexOf(BLOCK_END, begin);
    if (begin === -1 || endTag === -1) return null;
    let end = endTag + BLOCK_END.length;
    if (text[end] === "\r") end++;
    if (text[end] === "\n") end++;
    return { start: begin, end, sentinel: true, exact: true };
}

/**
 * A template may put one line before its marker ("# AGENTS.md" above the v10.15
 * header, the "---" fence above `name: nreki-optimizer`): the block starts there
 * when that line is directly above the marker and is a template line. Never more
 * than one, so a user's own front-matter fence just above stays theirs.
 */
function blockStartFor(text: string, markerLine: number): number {
    if (markerLine === 0) return 0;
    const prevEnd = markerLine - 1; // the "\n" ending the previous line
    const prevStart = text.lastIndexOf("\n", prevEnd - 1) + 1;
    const prev = text.slice(prevStart, prevEnd).replace(/\r$/, "");
    return normalizeTemplateLine(prev) !== "" && isTemplateLine(prev) ? prevStart : markerLine;
}

/**
 * Locate NREKI's block. Sentinels win; otherwise the legacy block starts at
 * the line holding the first marker found (see blockStartFor) and runs over
 * template lines and blank lines (trailing blank lines are left to the user's
 * text). Null when no block is present.
 */
export function locateNrekiBlock(text: string, markers: readonly string[]): NrekiBlockSpan | null {
    const sentinel = sentinelSpan(text);
    if (sentinel) return sentinel;

    let at = -1;
    for (const marker of markers) {
        at = text.indexOf(marker);
        if (at !== -1) break;
    }
    if (at === -1) return null;
    const markerLine = text.lastIndexOf("\n", at) + 1;
    const start = blockStartFor(text, markerLine);

    let pos = markerLine;
    let end = markerLine;
    let stopAt = -1;
    let recognized = 0;
    while (pos < text.length) {
        const next = lineEndAt(text, pos);
        const line = text.slice(pos, next).replace(/\r?\n$/, "");
        if (normalizeTemplateLine(line) === "") {
            pos = next;
            continue;
        }
        if (!isTemplateLine(line)) {
            stopAt = pos;
            break;
        }
        recognized++;
        end = next;
        pos = next;
    }
    if (recognized === 0) {
        // Not even the marker line is NREKI's: the user wrote the marker text.
        return { start, end: start, sentinel: false, exact: false, stopLine: lineNumberAt(text, markerLine) };
    }
    if (stopAt !== -1 && recognized === 1) {
        // Only the header is NREKI's and the user's own text follows it: their
        // section under NREKI's old header, not a block NREKI can swap.
        return { start, end, sentinel: false, exact: false, stopLine: lineNumberAt(text, stopAt) };
    }
    if (stopAt === -1) return { start, end, sentinel: false, exact: true };

    // Foreign text follows. If NREKI's template text resumes after it, the
    // block was edited inside: refuse to guess where it ends.
    for (let p = stopAt; p < text.length;) {
        const next = lineEndAt(text, p);
        if (isDistinctiveTemplateLine(text.slice(p, next).replace(/\r?\n$/, ""))) {
            return { start, end, sentinel: false, exact: false, stopLine: lineNumberAt(text, stopAt) };
        }
        p = next;
    }
    return { start, end, sentinel: false, exact: true };
}

function lineNumberAt(text: string, offset: number): number {
    let n = 1;
    for (let i = 0; i < offset && i < text.length; i++) if (text.charCodeAt(i) === 10) n++;
    return n;
}

/**
 * The lines from `offset` on that NREKI's templates contained, joined by "\n":
 * what NREKI wrote in an old block that is mixed with the user's text, without
 * the user's own lines.
 */
export function templateLinesFrom(text: string, offset: number): string {
    return text.slice(offset).split(/\r?\n/).filter(isTemplateLine).join("\n");
}

/** The block's own text (what NREKI wrote), or null. */
export function nrekiBlockText(text: string, markers: readonly string[]): string | null {
    const span = locateNrekiBlock(text, markers);
    return span && span.end > span.start ? text.slice(span.start, span.end) : null;
}

/**
 * Replace (or, with "", remove) NREKI's block. `null`: no block. `"ambiguous"`:
 * the old block is mixed with the user's text and nothing was changed.
 */
export function replaceNrekiBlockSafely(
    text: string,
    markers: readonly string[],
    replacement: string,
): { text: string } | { ambiguous: number } | null {
    const span = locateNrekiBlock(text, markers);
    if (!span) return null;
    if (!span.exact) return { ambiguous: span.stopLine ?? lineNumberAt(text, span.start) };
    const before = text.slice(0, span.start);
    let after = text.slice(span.end);
    // A removed block leaves one blank line between the texts around it, not two.
    if (replacement === "" && (before === "" || /\n[ \t]*\r?\n$/.test(before))) after = after.replace(/^(?:[ \t]*\r?\n)+/, "");
    return { text: before + replacement + after };
}
