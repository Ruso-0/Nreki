import fs from "fs";
import path from "path";
import { unsafeWriteTarget } from "./path-jail.js";
import { locateNrekiBlock, templateLinesFrom } from "./nreki-block.js";

const NREKI_HEADER_RE = /(?:#\s*NREKI\s+ACTIVE|NREKI\s+MCP\s+instructions|\bnreki_(?:navigate|code|guard)\b)/i;

/** Markers of the block NREKI adds to a file the user owns (CLAUDE.md, AGENTS.md, copilot, root SKILL.md). */
const USER_FILE_MARKERS: ReadonlyArray<string> = [
    "# NREKI ACTIVE",
    "NREKI MCP instructions",
    "# Instructions for AI coding agents consuming NREKI via MCP",
    "name: nreki-optimizer",
];

/** Files NREKI writes whole (`init` owns them): all their text is NREKI's. */
const NREKI_OWNED_FILES = new Set([
    path.join(".claude", "skills", "nreki-optimizer", "SKILL.md"),
    path.join(".cursor", "rules", "nreki.mdc"),
    path.join(".clinerules", "nreki.md"),
]);

/**
 * NREKI's own text inside an instruction file, and whether `init` can replace
 * it by itself. A team's own rule ("NEVER run tsc --watch in CI") outside
 * NREKI's block is not NREKI's to judge (audit 2026-12-03 F17).
 */
function nrekiOwnText(text: string, wholeFileIsNreki: boolean): { text: string; exact: boolean } | null {
    if (wholeFileIsNreki) return NREKI_HEADER_RE.test(text) ? { text, exact: true } : null;
    const span = locateNrekiBlock(text, USER_FILE_MARKERS);
    if (!span) return null;
    if (span.exact) return { text: text.slice(span.start, span.end), exact: true };
    // Mixed with the user's text: judge only the lines NREKI wrote.
    const own = templateLinesFrom(text, span.start);
    return own ? { text: own, exact: false } : null;
}

// Old templates worded these rules several ways ("NEVER use Bash grep/rg or
// native Read", "NEVER native Write/Replace"); they are matched only inside
// NREKI's own text, never in the user's.
const DEPRECATED_PATTERNS: ReadonlyArray<{ re: RegExp; label: string }> = [
    { re: /\bNEVER\s+run\s+tsc\b/i, label: "NEVER run tsc" },
    { re: /\bNEVER\s+use\b[^.\n]*\bnative\s+Read\b/i, label: "NEVER use native Read" },
    { re: /\bNEVER\s+(?:use\s+)?native\s+(?:Edit|Write)\b/i, label: "NEVER use native Edit" },
    { re: /\bone\s+batch_edit\s+with\s+every\s+change\b/i, label: "one batch_edit with every change" },
    { re: /^##\s+0\.\s+ZERO-CHATTER\b/m, label: "ZERO-CHATTER (legacy v11/v12 template)" },
];

const INSTRUCTION_CANDIDATES: ReadonlyArray<string> = [
    "CLAUDE.md",
    "AGENTS.md",
    "SKILL.md",
    path.join(".claude", "skills", "nreki-optimizer", "SKILL.md"),
    path.join(".cursor", "rules", "nreki.mdc"),
    path.join(".clinerules", "nreki.md"),
    path.join(".github", "copilot-instructions.md"),
];

/** True when NREKI's own block in a markdown/rule text carries deprecated rules that contradict v13+. */
export function hasDeprecatedNrekiRules(text: string, wholeFileIsNreki = false): boolean {
    const own = nrekiOwnText(text, wholeFileIsNreki);
    return own !== null && DEPRECATED_PATTERNS.some(p => p.re.test(own.text));
}

export interface StaleInstructionHit {
    relPath: string;
    phrases: string[];
    /** The old block is mixed with the user's text: `init` will not rewrite it. */
    manual?: boolean;
}

/** Find repo instruction files whose NREKI block still contains deprecated contradictory directives. */
export function detectStaleInstructionFiles(root: string): StaleInstructionHit[] {
    const hits: StaleInstructionHit[] = [];
    for (const rel of INSTRUCTION_CANDIDATES) {
        const abs = path.join(root, rel);
        try {
            if (!fs.existsSync(abs) || unsafeWriteTarget(root, rel)) continue;
            const stat = fs.statSync(abs);
            if (!stat.isFile() || stat.size > 512 * 1024) continue;
            const own = nrekiOwnText(fs.readFileSync(abs, "utf-8"), NREKI_OWNED_FILES.has(rel));
            if (!own) continue;
            const phrases = DEPRECATED_PATTERNS.filter(p => p.re.test(own.text)).map(p => p.label);
            if (phrases.length > 0) {
                hits.push({ relPath: rel.replace(/\\/g, "/"), phrases, ...(own.exact ? {} : { manual: true }) });
            }
        } catch { /* unreadable */ }
    }
    return hits;
}

/** Concise one-line notice neutralizing outdated repo-level NREKI rules when detected. */
export function formatStaleInstructionsBanner(root: string): string | null {
    const hits = detectStaleInstructionFiles(root);
    if (hits.length === 0) return null;
    const files = hits.map(h => h.relPath).join(", ");
    const sample = [...new Set(hits.flatMap(h => h.phrases))].slice(0, 2).map(s => `"${s}"`).join(", ");
    const fix = hits.some(h => h.manual)
        ? "That old block is mixed with other text: edit it by hand."
        : "Update or remove the old block with: npx nreki init --project (or npx nreki deinit).";
    return (
        `[Note: Outdated NREKI block in ${files} (${sample}) contradicts current rules — ` +
        `use native Read/Edit for small or single-file changes and run tsc/tests whenever [Validated] is not redundant. ` +
        `${fix}]`
    );
}
