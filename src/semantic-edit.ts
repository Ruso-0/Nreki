/**
 * semantic-edit.ts - Zero-read surgical AST patching for NREKI.
 *
 * Replaces a single function/class/interface/type by name without
 * reading or rewriting the entire file. Finds the exact AST node,
 * splices only those bytes, and validates syntax before saving.
 *
 * Typically saves 60-80% of tokens vs native read+edit workflow.
 *
 * v3.2.0: Byte-index splicing (no more indexOf), auto-indentation,
 * insert_before/insert_after modes, arrow function support,
 * and fuzzy anchor heuristic.
 */

import fs from "fs";
import * as ts from "typescript";
import { locatePatch, matchPatch, PatchOutsideSymbol, quotes, topLevelPatchTarget, TOP_LEVEL, wholeLines, type PatchSpan } from "./patch-target.js";
import path from "path";
import { ASTParser, type ParsedChunk, normalizeWebSymbol } from "./parser.js";
import { AstSandbox } from "./ast-sandbox.js";
import { estimateTokens } from "./utils/token-estimator.js";
import { readSource } from "./utils/read-source.js";
import { readSourceForEdit, captureFileTraits, withTraits, applyModeTraits, detectEol, renameOverOrDiscard, writeExclusiveTemp } from "./utils/file-traits.js";
import { findNewSuppressions, antiSweepMessage } from "./utils/suppression-guard.js";
import { explicitAnyMessage, findNewAny } from "./utils/any-guard.js";
import { newReactViolations } from "./eslint-sidecar.js";
import { standaloneContractError } from "./kernel/backends/ts-compiler-wrapper.js";
import { checkGeneratedEdit } from "./utils/generated-guard.js";
import { isTestFile } from "./utils/file-filter.js";
import { saveBackup, getBackupPath, recordPostEdit } from "./undo.js";
import { extractSignature, cleanSignature, extractImports, extractExports } from "./repo-map.js";
import { countPayloadLines, payloadLineLimit, SYMBOL_REPLACE_LIMIT } from "./limits.js";
import { findQualifiedChunk, findQualifiedChunks } from "./utils/qualified-name.js";
import crypto from "crypto";

// ─── Types ───────────────────────────────────────────────────────────

export type EditMode = "replace" | "insert_before" | "insert_after" | "patch";

export interface EditResult {
    success: boolean;
    filePath: string;
    symbolName: string;
    oldLines: number;
    newLines: number;
    tokensAvoided: number;
    syntaxValid: boolean;
    error?: string;
    oldRawCode?: string;
    newRawCode?: string;
    newContent?: string;
    /** Disk content (BOM-stripped) the edit was computed from (TOCTOU guard). */
    baseContent?: string;
    topologyChanged?: boolean;
}

// ─── Helpers ────────────────────────────────────────────────────────

/** Write `content` over `filePath` via temp+rename, keeping BOM and permissions. */
function atomicWritePreservingTraits(filePath: string, content: string): void {
    const traits = captureFileTraits(filePath);
    const tmpPath = `${filePath}.nreki-${crypto.randomBytes(4).toString("hex")}.tmp`;
    writeExclusiveTemp(tmpPath, withTraits(content, traits), traits.mode);
    applyModeTraits(tmpPath, traits);
    renameOverOrDiscard(tmpPath, filePath);
}

/** True if the file on disk still holds exactly `expected` (BOM-insensitive). */
function diskStillMatches(filePath: string, expected: string): boolean {
    try {
        return readSource(filePath) === expected;
    } catch {
        return false;
    }
}

/** Extract symbol name from a chunk's raw code. */
function extractName(chunk: ParsedChunk): string {
    const raw = chunk.rawCode.trim();
    let m: RegExpExecArray | null;

    // TS/JS: Arrow functions (export const foo = async () => ...)
    m = /(?:export\s+)?(?:default\s+)?(?:const|let|var)\s+(\w+)\s*=\s*(?:async\s+)?(?:(?:<[^>]*>\s*)?\([^)]*\)|[a-zA-Z0-9_]+)\s*=>/.exec(raw);
    if (m) return m[1];

    // export [default] [async] function NAME
    m = /(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+(\w+)/.exec(raw);
    if (m) return m[1];

    // class NAME
    m = /(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+(\w+)/.exec(raw);
    if (m) return m[1];

    // interface NAME
    m = /(?:export\s+)?interface\s+(\w+)/.exec(raw);
    if (m) return m[1];

    // type NAME
    m = /(?:export\s+)?type\s+(\w+)/.exec(raw);
    if (m) return m[1];

    // enum NAME
    m = /(?:export\s+)?enum\s+(\w+)/.exec(raw);
    if (m) return m[1];

    // method: NAME(
    m = /(?:async\s+)?(?:static\s+)?(?:readonly\s+)?(?:public\s+|private\s+|protected\s+)?(\w+)\s*[(<]/.exec(raw);
    if (m) return m[1];

    // Python: def NAME / class NAME
    m = /(?:async\s+)?def\s+(\w+)/.exec(raw);
    if (m) return m[1];
    m = /class\s+(\w+)/.exec(raw);
    if (m) return m[1];

    // Go: func NAME / func (receiver) NAME
    m = /func\s+(?:\([^)]*\)\s+)?(\w+)/.exec(raw);
    if (m) return m[1];
    m = /type\s+(\w+)/.exec(raw);
    if (m) return m[1];

    // C / C++ : (modifiers)* return-type (*)*NAME(
    // Handles:
    //   - void foo(...)
    //   - static int bar(...)
    //   - inline const char *baz(...)
    //   - struct Point *create(...)
    const CKEYWORDS = new Set([
        "void", "int", "char", "short", "long", "float", "double",
        "unsigned", "signed", "static", "extern", "const", "inline",
        "return", "if", "else", "while", "for", "do", "switch",
        "case", "default", "break", "continue", "goto",
        "struct", "union", "enum", "typedef", "sizeof", "auto",
        "register", "volatile", "restrict",
        "true", "false", "NULL", "bool",
        "class", "namespace", "template", "typename", "public",
        "private", "protected", "virtual", "explicit", "operator",
        "new", "delete", "this", "throw", "try", "catch",
        "nullptr", "constexpr", "noexcept", "decltype", "using",
        "friend", "mutable",
    ]);
    m = /(?:^|\s)(?:(?:static|extern|inline|const|volatile|register|auto|signed|unsigned)\s+)*(?:struct\s+|union\s+|enum\s+)?[\w]+(?:\s*\*+\s*|\s+)([a-zA-Z_]\w*)\s*\(/.exec(raw);
    if (m && !CKEYWORDS.has(m[1])) return m[1];

    // Fallback
    m = /(\w+)/.exec(raw);
    return m ? m[1] : "";
}

/** Map file extension to language name for validation. */
function detectLanguage(filePath: string): string | null {
    const ext = path.extname(filePath).toLowerCase();
    const map: Record<string, string> = {
        ".ts": "typescript",
        ".tsx": "tsx",
        ".mts": "typescript",
        ".cts": "typescript",
        ".js": "javascript",
        ".jsx": "javascript",
        ".mjs": "javascript",
        ".cjs": "javascript",
        ".py": "python",
        ".pyi": "python",
        ".go": "go",
        ".rs": "rust",
        ".css": "css",
        ".json": "json",
        ".html": "html",
        ".htm": "html",
        ".kt": "kotlin",
        ".kts": "kotlin",
        ".java": "java",
        ".cpp": "cpp",
        ".cc": "cpp",
        ".cxx": "cpp",
        ".hpp": "cpp",
        ".hh": "cpp",
        ".hxx": "cpp",
        ".c": "c",
        ".h": "c",
    };
    return map[ext] ?? null;
}

// ─── Pure Functions (shared by single edit + batch edit) ────────────

/** Resolve CSS against literal AST selectors. A unique patch anchor can select a media override. */
function narrowByAnchor(matches: ParsedChunk[], anchor?: string): ParsedChunk[] {
    if (matches.length < 2 || !anchor) return matches;
    const text = anchor.replace(/\r\n/g, "\n");
    // Second, without the blanks at its ends, which may lie beside the declaration: the indentation
    // of its first line, the line break after its last one.
    for (const quoted of [text, text.trim()]) {
        const withAnchor = matches.filter(c => c.rawCode.replace(/\r\n/g, "\n").includes(quoted));
        if (withAnchor.length === 1) return withAnchor;
    }
    return matches;
}

function editTargets(chunks: ParsedChunk[], ext: string, name: string, mode?: EditMode, anchor?: string): ParsedChunk[] {
    const patchAnchor = mode === "patch" ? anchor : undefined;
    if (ext === ".css") return cssTargets(chunks, name, patchAnchor);
    if (ext === ".html" || ext === ".htm") return htmlTargets(chunks, name, patchAnchor);
    const nameOf = (chunk: ParsedChunk) => chunk.symbolName || extractName(chunk);
    const matches = chunks.filter(c => nameOf(c) === name || c.aliases?.includes(name));
    if (ext === ".rs") {
        return narrowByAnchor(matches, patchAnchor);
    }
    if (ext === ".py" || ext === ".pyi") {
        const definitions = matches.length ? matches : findQualifiedChunks(chunks, name, nameOf);
        // Insert before the first declaration only if every link is an overload in the same suite.
        if (mode === "insert_before" && !anchor && definitions.length > 1 &&
            definitions.slice(0, -1).every((c, i) => c.decoratedFunction?.nextOverloadSibling === definitions[i + 1].startIndex)) {
            return [definitions[0]];
        }
        return narrowByAnchor(definitions, anchor);
    }
    // Same-named methods of several classes: a patch's anchor found in one of them picks it.
    return narrowByAnchor(matches, patchAnchor);
}

function cssTargets(chunks: ParsedChunk[], name: string, anchor?: string): ParsedChunk[] {
    const matches = chunks.filter(c => c.cssName === name || c.aliases?.includes(name) || c.symbolName === name);
    return narrowByAnchor(matches, anchor);
}

/** Resolve HTML elements by id, full class string, or individual `#id` / `.class` token, disambiguated by patch anchor. */
function htmlTargets(chunks: ParsedChunk[], name: string, anchor?: string): ParsedChunk[] {
    const bare = name.replace(/^[.#]/, "");
    const matches = chunks.filter(c =>
        c.symbolName === name || c.symbolName === bare ||
        c.aliases?.includes(name) || c.aliases?.includes(bare) ||
        c.aliases?.includes(`.${bare}`) || c.aliases?.includes(`#${bare}`) ||
        (c.symbolName?.split(/\s+/).includes(bare) ?? false));
    return narrowByAnchor(matches, anchor);
}

export interface SpliceTarget {
    startIndex: number;
    endIndex: number;
    rawCode: string;
    symbolName: string;
    startLine: number;
    /** Language of the file. "python" makes replace/insert indentation block-aware. */
    language?: string;
    decoratedFunction?: ParsedChunk["decoratedFunction"];
    sharedCallable?: ParsedChunk["sharedCallable"];
}

/**
 * The lines a named insert, replace or delete may change around its declaration: the
 * declaration's own lines, the comments, decorators and blank lines right above it, and one
 * blank line below. A file-scope patch outside this span keeps its offsets.
 */
function reachOf(content: string, chunk: ParsedChunk): [number, number] {
    let from = content.lastIndexOf("\n", chunk.startIndex - 1) + 1;
    while (from > 0) {
        const previous = from === 1 ? 0 : content.lastIndexOf("\n", from - 2) + 1;
        const line = content.slice(previous, from).trim();
        if (line !== "" && !/^(\/\/|\/\*|\*|#|@)/.test(line)) break;
        from = previous;
    }
    const lineEnd = content.indexOf("\n", chunk.endIndex);
    let to = lineEnd < 0 ? content.length : lineEnd + 1;
    const next = content.indexOf("\n", to);
    if (next >= 0 && content.slice(to, next).trim() === "") to = next + 1;
    return [from, to];
}

export interface SpliceResult {
    newContent: string;
    newRawCode: string;
}

function spliceEol(rawCode: string, fileEol?: "\n" | "\r\n", content?: string): "\n" | "\r\n" {
    return rawCode.includes("\r\n") ? "\r\n" : rawCode.includes("\n") ? "\n"
        : fileEol ?? (content?.includes("\r\n") ? "\r\n" : "\n");
}

/**
 * The change a patch makes to a symbol of `content`, in the coordinates of `content`. It may begin
 * before the symbol or end after it, in the blanks around it. `found`: that change, when known.
 */
function symbolPatch(content: string, target: Pick<SpliceTarget, "startIndex" | "rawCode" | "symbolName" | "language" | "sharedCallable" | "decoratedFunction">,
    search: string | undefined, replace: string | undefined, eol: "\n" | "\r\n", found?: PatchSpan): PatchSpan {
    const { startIndex, rawCode, sharedCallable, language } = target;
    if (typeof replace !== "string") throw new Error('Patch requires "replace_text". Pass "" to delete the matched text.');
    const patch = found ?? shifted(matchPatch(rawCode, target.symbolName, search, replace, eol, { content, startIndex, language }), startIndex);
    if (sharedCallable && (patch.start < startIndex + sharedCallable.start || patch.end > startIndex + sharedCallable.end)) {
        throw new Error(`Patch for "${target.symbolName}" overlaps a shared binding. Target the function itself.`);
    }
    if (target.decoratedFunction && !patch.replacement.trim() && !rawCode.slice(Math.max(0, patch.end - startIndex)).trim()) {
        // Deleting just the def must not attach its decorators to the next statement.
        const remaining = (content.slice(startIndex, patch.start) + patch.replacement).split(/\r?\n/);
        if (pythonHeaderLine(remaining) === remaining.length) {
            return wholeLines(content, { start: Math.min(startIndex, patch.start), end: patch.end, replacement: "" });
        }
    }
    return patch;
}

const shifted = ({ start, end, replacement }: PatchSpan, by: number): PatchSpan => ({ start: start + by, end: end + by, replacement });

/**
 * What a change that begins before a declaration leaves of it: all it writes when only blanks went before (a comment it puts
 * there is no other declaration), and otherwise from the last line that begins as the declaration did.
 */
function restarted(content: string, startIndex: number, endIndex: number, change: PatchSpan): string {
    const written = change.replacement.trimStart();
    if (content.slice(change.start, startIndex).trim() === "") return written;
    const firstLine = content.slice(startIndex, Math.min(change.end, endIndex)).split(/\r?\n/, 1)[0];
    let from = 0;
    for (const line of written.matchAll(/^[ \t]*/gm)) {
        const code = line.index + line[0].length;
        if (written.startsWith(firstLine, code)) from = code;
    }
    return written.slice(from);
}

/** A declaration's text once `changes` (in order and apart, in the coordinates of `content`) are made. */
function changedText(content: string, declaration: { startIndex: number; endIndex: number }, changes: PatchSpan[]): string {
    const { startIndex, endIndex } = declaration;
    let text = "", at = startIndex;
    for (const change of changes) {
        if (change.end <= startIndex || change.start >= endIndex) continue;
        if (change.start < startIndex) {
            text = restarted(content, startIndex, endIndex, change);
        } else {
            text += content.slice(at, change.start) + change.replacement;
        }
        at = change.end;
    }
    return text + content.slice(at, Math.max(at, endIndex));
}

/**
 * Find a chunk by symbol name. Prefers AST symbolName, falls back to regex extraction.
 * Exact (case-sensitive) only: a silent case-insensitive fallback let batch_edit
 * rewrite `Foo` when the agent asked for `foo` (NREKI-ROB-02). Use
 * suggestSymbolCase() to build a "did you mean" hint instead.
 */
export function findChunkBySymbol(
    chunks: ParsedChunk[],
    symbolName: string,
): ParsedChunk | null {
    const astMatches = chunks.filter(c => (c.symbolName && c.symbolName === symbolName) || c.aliases?.includes(symbolName));
    if (astMatches.length > 0) return astMatches.length === 1 ? astMatches[0] : null;

    // Fallback: regex extraction
    const regexMatch = chunks.find(c => extractName(c) === symbolName);
    if (regexMatch) return regexMatch;

    // `Class.method` (also ::, #, ->): the member inside that container.
    return findQualifiedChunk(chunks, symbolName, c => c.symbolName || extractName(c)).chunk;
}

/** Symbol names that differ from `symbolName` only by letter case. */
export function suggestSymbolCase(chunks: ParsedChunk[], symbolName: string): string[] {
    const lower = symbolName.toLowerCase();
    const out = new Set<string>();
    for (const c of chunks) {
        for (const name of [c.symbolName || extractName(c), ...(c.aliases ?? [])]) {
            if (name && name !== symbolName && name.toLowerCase() === lower) out.add(name);
        }
    }
    return [...out];
}

// ─── Indentation of a replace/insert payload ────────────────────────

const leadingWs = (line: string): number => (/^[ \t]*/.exec(line) as RegExpExecArray)[0].length;

/**
 * Last physical line of the Python logical line that starts at `start` (open
 * brackets, triple-quoted strings and a trailing backslash join lines), and
 * whether that logical line ends with ":" — i.e. it is a block header.
 */
function pythonLogicalLine(lines: string[], start: number): { end: number; opensBlock: boolean } {
    let depth = 0;
    let quote: string | null = null; // delimiter of the string being scanned
    for (let i = start; i < lines.length; i++) {
        const line = lines[i];
        let last = "";
        let j = 0;
        while (j < line.length) {
            const ch = line[j];
            if (quote !== null) {
                if (ch === "\\") { j += 2; continue; }
                if (line.startsWith(quote, j)) { j += quote.length; quote = null; last = "s"; continue; }
                j++;
                continue;
            }
            if (ch === "#") break;
            if (ch === '"' || ch === "'") {
                quote = line.startsWith(ch.repeat(3), j) ? ch.repeat(3) : ch;
                j += quote.length;
                continue;
            }
            if (ch === "(" || ch === "[" || ch === "{") depth++;
            else if (ch === ")" || ch === "]" || ch === "}") depth = Math.max(0, depth - 1);
            if (ch !== " " && ch !== "\t") last = ch;
            j++;
        }
        // Only a triple-quoted string spans lines.
        if (quote !== null && quote.length === 1) quote = null;
        if (depth === 0 && quote === null && last !== "\\") return { end: i, opensBlock: last === ":" };
    }
    return { end: lines.length - 1, opensBlock: false };
}

/** First declaration line after decorators, blank lines and comments. */
function pythonHeaderLine(lines: string[]): number {
    let header = 0;
    while (header < lines.length) {
        const t = lines[header].trim();
        if (t === "" || t.startsWith("#")) header++;
        else if (t.startsWith("@")) header = pythonLogicalLine(lines, header).end + 1;
        else break;
    }
    return header;
}

/**
 * Python: the indentation — in the payload's own coordinates — that its lines
 * AFTER the first must lose so the symbol lands on the file's indentation.
 * Null when the payload is not a block (the caller keeps the min-indent rule).
 *
 * A `def`/`class` has no closing line, so every later line is body and "the
 * shallowest later line marks the symbol's level" (true for a closing brace)
 * flattened the body onto the header's column: every full replace of a Python
 * function produced code that does not parse.
 */
function pythonSymbolLevel(lines: string[], hostIndentLen: number): number | null {
    const header = pythonHeaderLine(lines);
    if (header >= lines.length) return null;
    if (header > 0) return leadingWs(lines[header]);

    const { end, opensBlock } = pythonLogicalLine(lines, 0);
    if (!opensBlock) return null;
    const isCode = (line: string): boolean => { const t = line.trim(); return t !== "" && !t.startsWith("#"); };
    let body = end + 1;
    while (body < lines.length && !isCode(lines[body])) body++;
    if (body >= lines.length) return null;

    let min = Infinity;
    for (let i = 1; i < lines.length; i++) {
        if (isCode(lines[i])) min = Math.min(min, leadingWs(lines[i]));
    }
    const first = leadingWs(lines[0]);
    if (first > 0) return Math.min(first, min);
    // First line at column 0: the rest is either relative to it, or was copied
    // with the file's indentation (first line trimmed, the way a symbol is shown).
    return hostIndentLen > 0 && leadingWs(lines[body]) > hostIndentLen && min >= hostIndentLen ? hostIndentLen : 0;
}

/**
 * Apply a semantic splice on a string in RAM. Pure function: string in → string out.
 * Verifies byte indices, rebases indentation, and splices by mode.
 */
export function applySemanticSplice(
    content: string,
    target: SpliceTarget,
    newCode: string | undefined,
    mode: EditMode = "replace",
    searchText?: string,
    replaceText?: string,
    /** End-of-line of the whole FILE. Needed when `content` is only a chunk (batch). */
    fileEol?: "\n" | "\r\n",
): SpliceResult {
    const { startIndex, rawCode, sharedCallable } = target;
    if (sharedCallable && mode !== "patch") {
        throw new Error(`"${target.symbolName}" shares an assignment or declaration. Use mode:"patch" within its function.`);
    }
    // EOL to emit: the symbol's own line ending if it spans lines, else the file's.
    // NREKI-INT-07: replace/insert used to force "\n" into CRLF files.
    const eol = spliceEol(rawCode, fileEol, content);

    // Verify tree-sitter byte position against actual content
    let startIdx = startIndex;
    if (content.substring(startIdx, startIdx + rawCode.length) !== rawCode) {
        // ±500 byte search window. Duplicate symbols within range are detected and rejected.
        const windowStart = Math.max(0, startIdx - 500);
        const windowEnd = Math.min(content.length, startIdx + rawCode.length + 500);
        const searchWindow = content.substring(windowStart, windowEnd);
        let matchCount = 0;
        let bestOffset = -1;
        let scanPos = searchWindow.indexOf(rawCode);
        while (scanPos >= 0) {
            matchCount++;
            if (matchCount === 1) bestOffset = scanPos;
            if (matchCount > 1) break;
            scanPos = searchWindow.indexOf(rawCode, scanPos + 1);
        }

        // AUDIT FIX: Abort if multiple identical symbols exist in the search window
        if (matchCount > 1) {
            throw new Error(
                `Ambiguous AST match: ${matchCount} occurrences of "${target.symbolName}" found within ±500 bytes. ` +
                `Use nreki_navigate action:"outline" to identify exact lines and use batch_edit.`
            );
        }

        if (bestOffset >= 0) {
            startIdx = windowStart + bestOffset;
        } else {
            startIdx = -1;
        }

        if (startIdx < 0) {
            throw new Error(
                `Cannot locate symbol "${target.symbolName}" in file content. AST offset mismatch.`,
            );
        }
    }
    const endIdx = startIdx + rawCode.length;

    // ─── PHANTOM SCALPEL: Symbol-Scoped Patching (v9.0) ─────────
    if (mode === "patch") {
        const change = symbolPatch(content, { ...target, startIndex: startIdx }, searchText, replaceText, eol);
        return {
            newContent: content.slice(0, change.start) + change.replacement + content.slice(change.end),
            newRawCode: changedText(content, { startIndex: startIdx, endIndex: endIdx }, [change]),
        };
    }
    // ─── END PHANTOM SCALPEL ─────────────────────────────────────

    if (target.language === "python" && searchText &&
        !rawCode.replace(/\r\n/g, "\n").includes(searchText.replace(/\r\n/g, "\n"))) {
        throw new Error(`search_text does not match the selected definition of "${target.symbolName}".`);
    }
    if (newCode === undefined) {
        throw new Error(`[NREKI] "new_code" is required for mode "${mode}".`);
    }

    // Normalize newCode line endings to LF before splitting (prevents \r residue from CRLF payloads)
    const cleanNewCode = newCode.replace(/\r\n/g, "\n").replace(/\r/g, "\n");

    // Extract exact original indentation
    let lineStart = startIdx;
    while (lineStart > 0 && content[lineStart - 1] !== "\n") lineStart--;
    if (content[lineStart] === "\r") lineStart++;
    const indentMatch = content.slice(lineStart, startIdx).match(/^[ \t]*/);
    const baseIndent = indentMatch ? indentMatch[0] : "";

    // Symbol deletion (`mode:"replace"` with `new_code:""`): remove the symbol's line(s),
    // any immediately attached JSDoc comment, and one redundant blank separator line.
    if (mode === "replace" && cleanNewCode === "") {
        const onlyIndentBefore = lineStart + baseIndent.length === startIdx;
        const lineTail = /^[ \t]*;?[ \t]*(?:\r?\n|$)/.exec(content.slice(endIdx));
        if (onlyIndentBefore && lineTail) {
            const beforeLine = content.slice(0, lineStart);
            const jsdocMatch = /(?:^|\n)([ \t]*\/\*\*(?!\*)(?:(?!\*\/)[\s\S])*\*\/[ \t]*\r?\n)$/.exec(beforeLine);
            let delStart = jsdocMatch ? beforeLine.length - jsdocMatch[1].length : lineStart;
            let delEnd = endIdx + lineTail[0].length;
            const blankAfter = /^[ \t]*\r?\n/.exec(content.slice(delEnd));
            const preEndsBlank = delStart === 0 || /(?:^|\n)[ \t]*\r?\n$/.test(content.slice(0, delStart));
            if (blankAfter && preEndsBlank) {
                delEnd += blankAfter[0].length;
            } else if (delEnd === content.length && delStart > 0) {
                const trailingBlank = /\r?\n([ \t]*\r?\n)$/.exec(content.slice(0, delStart));
                if (trailingBlank) delStart -= trailingBlank[1].length;
            }
            return {
                newContent: content.slice(0, delStart) + content.slice(delEnd),
                newRawCode: "",
            };
        }
        return {
            newContent: content.slice(0, startIdx) + content.slice(endIdx),
            newRawCode: "",
        };
    }

    // Calculate minimum indentation in the new code (SKIP first line)
    const newLines = cleanNewCode.split("\n");
    const nonBlankInterior = newLines.filter((l, i) => i > 0 && l.trim().length > 0);
    let minClaudeIndent = Infinity;
    for (const line of nonBlankInterior) {
        const match = line.match(/^[ \t]*/);
        if (match && match[0].length < minClaudeIndent) minClaudeIndent = match[0].length;
    }
    if (minClaudeIndent === Infinity) minClaudeIndent = 0;

    // Indentation the payload's later lines carry for the symbol's own level.
    // Brace languages: the shallowest later line (the closing brace). Python:
    // derived from the block structure, never from the body lines.
    const symbolLevel = (target.language === "python" ? pythonSymbolLevel(newLines, baseIndent.length) : null)
        ?? minClaudeIndent;

    // Relative rebase: strip Claude's indent, apply baseIndent
    // First line is excluded from minClaudeIndent calc, so don't strip it
    const formattedNewCode = newLines.map((line, i) => {
        if (line.trim() === "") return "";
        if (mode === "replace" && i === 0) return line.trimStart();

        // SAFE SLICE: never cut into actual text content.
        // If a line has fewer leading spaces than the symbol level
        // (e.g. inside template strings, multiline comments),
        // only strip its actual whitespace prefix.
        const actualIndentMatch = line.match(/^[ \t]*/);
        const actualIndentLength = actualIndentMatch ? actualIndentMatch[0].length : 0;
        const safeSliceLength = Math.min(symbolLevel, actualIndentLength);

        const strippedLine = line.slice(safeSliceLength);
        return baseIndent + strippedLine;
    }).join(eol);

    // Splice by mode
    if (mode === "insert_before") {
        return {
            newContent: content.slice(0, lineStart) + formattedNewCode + eol + eol + content.slice(lineStart),
            newRawCode: formattedNewCode,
        };
    } else if (mode === "insert_after") {
        let endOfLine = endIdx;
        while (endOfLine < content.length && content[endOfLine] !== "\n") endOfLine++;
        // Never split a \r\n pair: insert before the \r.
        if (endOfLine > endIdx && content[endOfLine - 1] === "\r") endOfLine--;
        return {
            newContent: content.slice(0, endOfLine) + eol + eol + formattedNewCode + content.slice(endOfLine),
            newRawCode: formattedNewCode,
        };
    } else {
        // A bare def payload edits the declaration, preserving the decorators existing callers omitted.
        const replacedCode = target.decoratedFunction && /^(?:async\s+)?def\s/.test(formattedNewCode)
            ? rawCode.slice(0, target.decoratedFunction.definitionOffset) + formattedNewCode
            : formattedNewCode;
        return {
            newContent: content.slice(0, startIdx) + replacedCode + content.slice(endIdx),
            newRawCode: replacedCode,
        };
    }
}

/**
 * Detect if a code edit changes the function/class signature.
 * Compares cleaned signatures (keyword-stripped) of old and new code.
 */
export function detectSignatureChange(oldRawCode: string, newCode: string): boolean {
    const oldSig = extractSignature(oldRawCode);
    const newSig = extractSignature(newCode);
    if (oldSig === newSig) return false;

    // A patch can prepend a comment or helper before a JS/TS function.
    // Resolve the declaration in syntax, so text in comments or strings cannot mask a rename.
    const fn = /^(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*([$\w]+)/.exec(oldSig);
    if (fn) {
        // With the function still first, its changed header is already conclusive.
        const firstFn = /^(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*([$\w]+)/.exec(newSig);
        if (firstFn?.[1] === fn[1]) return true;
        const file = ts.createSourceFile("edit.tsx", newCode, ts.ScriptTarget.Latest, false, ts.ScriptKind.TSX);
        const matches = file.statements.filter(ts.isFunctionDeclaration).filter(s => s.name?.text === fn[1]);
        if (matches.length !== 1) return true;
        // An additional exported declaration also changes the public surface.
        if (file.statements.some(s => s !== matches[0] && (ts.isExportDeclaration(s) || ts.isExportAssignment(s) ||
            (ts.canHaveModifiers(s) && ts.getModifiers(s)?.some(m => m.kind === ts.SyntaxKind.ExportKeyword))))) return true;
        return oldSig !== extractSignature(matches[0].getText(file));
    }
    return /^export\b/.test(oldSig) !== /^export\b/.test(newSig) || cleanSignature(oldSig) !== cleanSignature(newSig);
}

// ─── Batch Edit ACID ────────────────────────────────────────────────

export interface BatchEditOp {
    path: string;
    symbol: string;
    new_code?: string;
    mode?: EditMode;
    search_text?: string;
    replace_text?: string;
    /** Assigned during resolution; identifies this target's before/after snapshots within the batch. */
    rawCodeKey?: string;
    /** Set during resolution: the patch text holds or crosses declarations inside `symbol`, so it counts as a signature change. */
    encloses?: boolean;
}

export interface BatchEditResult {
    success: boolean;
    editCount: number;
    fileCount: number;
    files: string[];
    error?: string;
    /** Per-edit old raw code (for blast radius detection) */
    oldRawCodes?: Map<string, string>;
    newRawCodes?: Map<string, string>;
    vfs?: Map<string, string>;
    /** Disk content (BOM-stripped) each file's edit was computed from (TOCTOU guard). */
    baseContents?: Map<string, string>;
    topologyChanged?: boolean;
}

type BatchChunk = { chunk: ParsedChunk; edits: BatchEditOp[] };

/**
 * Make patches found in the original text, which must not touch one another, and an optional
 * insertion before their outer declaration. They may run across the edges of the declarations: the
 * order of the edits makes no difference, and the result is that of sending them one by one.
 * `spans` holds the change of each patch in the coordinates of `original`, whose text is still in
 * `content` up to the end of these groups.
 */
function spliceAnchoredBatch(content: string, original: string, groups: BatchChunk[], spans: ReadonlyMap<BatchEditOp, PatchSpan>,
    fileEol: "\n" | "\r\n", language: string | undefined, saveSnapshot: (group: BatchChunk, newCode: string) => void): string {
    const root = groups[0].chunk;
    const changes: Array<PatchSpan & { name: string }> = [];
    let insertBefore: BatchEditOp | undefined;
    for (const { chunk, edits } of groups) {
        if (content.slice(chunk.startIndex, chunk.endIndex) !== chunk.rawCode) {
            throw new Error(`An adjacent edit moved or changed "${chunk.symbolName}". Send the edits in separate batches.`);
        }
        for (const edit of edits) {
            if (edit.mode === "insert_before" && chunk === root && !insertBefore) {
                insertBefore = edit;
                continue;
            }
            if (edit.mode !== "patch") {
                throw new Error(`Overlapping edits on "${root.symbolName}" and "${edit.symbol}". Use disjoint patches or one insert_before the outer declaration.`);
            }
            const change = symbolPatch(content, { ...chunk, language }, edit.search_text, edit.replace_text, spliceEol(chunk.rawCode, fileEol), spans.get(edit));
            if (content.slice(change.start, change.end) !== original.slice(change.start, change.end)) {
                throw new Error(`An adjacent edit changed the lines beside "${chunk.symbolName}". Send the edits in separate batches.`);
            }
            changes.push({ ...change, name: edit.symbol });
        }
    }
    changes.sort((a, b) => a.start - b.start || a.end - b.end);
    for (let i = 1; i < changes.length; i++) {
        if (changes[i].start < changes[i - 1].end) {
            throw new Error(`Overlapping patch anchors for "${changes[i - 1].name}" and "${changes[i].name}" in the original source. Join them in one patch.`);
        }
    }
    // Insert into the unmodified file first to retain its line indentation, decorators,
    // shared-binding restrictions and file EOL. The original root shifts by that delta.
    let result = content, offset = 0;
    if (insertBefore) {
        const lineStart = content.lastIndexOf("\n", root.startIndex - 1) + 1;
        if (content.slice(lineStart, root.startIndex).trim() !== "") {
            throw new Error(`The insertion before "${root.symbolName}" shares a line with other code. Send it separately.`);
        }
        if (changes.some(change => change.start < lineStart)) {
            throw new Error(`Overlapping edits: a patch changes the lines above "${root.symbolName}", where the insertion goes. Send them in two calls.`);
        }
        result = applySemanticSplice(content, { ...root, language }, insertBefore.new_code,
            "insert_before", insertBefore.search_text, undefined, fileEol).newContent;
        offset = result.length - content.length;
    }
    for (const group of groups) saveSnapshot(group, changedText(content, group.chunk, changes));
    for (const { start, end, replacement } of changes.reverse()) {
        result = result.slice(0, start + offset) + replacement + result.slice(end + offset);
    }
    return result;
}

/** A stretch of a file's text. `rewritten`: a change made since took part of it. */
interface Stretch { start: number; end: number; rewritten?: boolean }

/** Moves a stretch to where it is once `change` is made: with what that one wrote, when it took part of it. */
function follow(stretch: Stretch, change: PatchSpan): void {
    const grown = change.replacement.length - (change.end - change.start);
    if (change.end <= stretch.start) {
        stretch.start += grown;
        stretch.end += grown;
    } else if (change.start < stretch.end) {
        stretch.start = Math.min(stretch.start, change.start);
        stretch.end = Math.max(stretch.end, change.end) + grown;
        stretch.rewritten = true;
    }
}

/**
 * Make the patches of one symbol one after another, in the order of the edits array: each sees what the ones before it
 * left, so P2 may change a line that P1 wrapped in a try/catch, with its new indentation. This is INTENTIONAL. A patch whose
 * text is in the original is made where that text was, or in what an earlier patch wrote over it: the same lines
 * further on in the symbol are not the ones it quotes.
 */
function splicePatchesInOrder(content: string, { chunk, edits }: BatchChunk, spans: ReadonlyMap<BatchEditOp, PatchSpan>,
    fileEol: "\n" | "\r\n", language: string | undefined): SpliceResult {
    const symbolName = chunk.symbolName || extractName(chunk);
    const eol = spliceEol(chunk.rawCode, fileEol);
    const own: Stretch = { start: chunk.startIndex, end: chunk.endIndex };
    const places = new Map<BatchEditOp, Stretch & { replacement: string }>();
    for (const edit of edits) {
        const span = spans.get(edit);
        if (span) places.set(edit, { ...span });
    }
    for (const edit of edits) {
        const rawCode = content.slice(own.start, own.end);
        const sharedCallable = chunk.sharedCallable && { ...chunk.sharedCallable, end: chunk.sharedCallable.end + rawCode.length - chunk.rawCode.length };
        const place = places.get(edit);
        const found = !place?.rewritten ? place : shifted(matchPatch(content.slice(place.start, place.end), symbolName,
            edit.search_text, edit.replace_text, eol, { content, startIndex: place.start, language }), place.start);
        // A copy: the places move below.
        const change = { ...symbolPatch(content, { ...chunk, symbolName, language, startIndex: own.start, rawCode, sharedCallable },
            edit.search_text, edit.replace_text, eol, found) };
        content = content.slice(0, change.start) + change.replacement + content.slice(change.end);
        for (const stretch of [own, ...places.values()]) follow(stretch, change);
    }
    return { newContent: content, newRawCode: content.slice(own.start, own.end).trimStart() };
}

/**
 * Apply multiple edits atomically across multiple files.
 * All-or-nothing: if ANY validation fails, ZERO files are written.
 */
export async function batchSemanticEdit(
    edits: BatchEditOp[],
    parser: ASTParser,
    sandbox: AstSandbox,
    projectRoot: string,
    dryRun: boolean = false,
    bypassGenerated: boolean = false,
): Promise<BatchEditResult> {
    const { safePath } = await import("./utils/path-jail.js");

    if (!edits || edits.length === 0) {
        return { success: false, editCount: 0, fileCount: 0, files: [], error: "No edits provided." };
    }

    // LEY 4.5 — Batch Global Guillotine: reject oversized payloads
    let totalPayloadLines = 0;
    for (const edit of edits) {
        if (edit.new_code) totalPayloadLines += countPayloadLines(edit.new_code);
        if (edit.replace_text) totalPayloadLines += countPayloadLines(edit.replace_text);
    }
    if (totalPayloadLines > 500) {
        return {
            success: false, editCount: edits.length, fileCount: 0, files: [],
            error: `Batch payload too large (${totalPayloadLines} lines, max 500). Use mode:"patch" to send smaller diffs.`,
        };
    }

    // 1. Group edits by file, resolving paths
    const editsByFile = new Map<string, BatchEditOp[]>();
    for (const edit of edits) {
        const resolved = safePath(projectRoot, edit.path);
        const arr = editsByFile.get(resolved) || [];
        arr.push(edit);
        editsByFile.set(resolved, arr);
    }

    // 1b. Same file under two spellings ("src/Foo.ts" + "src/foo.ts") on a
    // case-insensitive volume would be read and written twice — the second
    // write silently discarding the first edit. Detect by inode and reject.
    const byInode = new Map<string, string>();
    const caseInsensitiveFs = process.platform === "win32" || process.platform === "darwin";
    for (const filePath of editsByFile.keys()) {
        let id: string;
        try {
            const st = fs.statSync(filePath, { bigint: true });
            // ino 0 = the filesystem exposes no file ids (FAT, some shares): compare paths.
            id = st.ino !== 0n
                ? `ino:${st.dev}:${st.ino}`
                : `path:${caseInsensitiveFs ? filePath.toLowerCase() : filePath}`;
        } catch { continue; }
        const prior = byInode.get(id);
        if (prior !== undefined) {
            return {
                success: false, editCount: edits.length, fileCount: editsByFile.size, files: [],
                error: `The same file is referenced under two spellings: "${path.relative(projectRoot, prior)}" and ` +
                    `"${path.relative(projectRoot, filePath)}". Use one spelling for every edit to this file.`,
            };
        }
        byInode.set(id, filePath);
    }

    // 2. Build VFS in RAM (capture original content once, share reference)
    const vfs = new Map<string, string>();
    const originalVfs = new Map<string, string>();
    for (const filePath of editsByFile.keys()) {
        try {
            const code = readSourceForEdit(filePath);
            vfs.set(filePath, code);
            originalVfs.set(filePath, code);
        } catch (err) {
            return {
                success: false, editCount: edits.length, fileCount: editsByFile.size, files: [],
                error: `Cannot read file "${filePath}": ${(err as Error).message}`,
            };
        }
    }

    // Track old/new raw codes for blast radius detection
    const oldRawCodes = new Map<string, string>();
    const newRawCodes = new Map<string, string>();

    // 3. For each file: parse ONCE, cluster edits by AST node, enforce ACID, apply
    //
    // Patches that do not touch one another in the original text are all made there, whatever
    // their order and whatever declarations they cross.
    //
    // Patches of ONE symbol that do are made one after another (splicePatchesInOrder).
    for (const [filePath, fileEdits] of editsByFile.entries()) {
        let virtualCode = vfs.get(filePath)!;
        const parseResult = await parser.parse(filePath, virtualCode);
        const ext = path.extname(filePath).toLowerCase();
        const fileEol = detectEol(virtualCode);
        const fileLanguage = detectLanguage(filePath) ?? undefined;

        // ─── PHASE A: Cluster edits by AST node identity (its range) ───
        const original = virtualCode;
        const chunkGroups = new Map<string, BatchChunk>();
        const addToChunk = (chunk: ParsedChunk, edit: BatchEditOp) => {
            const key = `${chunk.startIndex}:${chunk.endIndex}`;
            const group = chunkGroups.get(key) ?? { chunk, edits: [] };
            group.edits.push(edit);
            chunkGroups.set(key, group);
        };

        const filePatches: BatchChunk[] = [];
        // The change each patch makes, in the coordinates of the original file.
        const spans = new Map<BatchEditOp, PatchSpan>();
        for (const edit of fileEdits) {
            if (!edit.symbol || edit.symbol === TOP_LEVEL) {
                // The text decides: a unique search_text inside a declaration edits that
                // declaration, under its qualified name and with its signature checks.
                if (edit.mode !== "patch") {
                    return { success: false, editCount: edits.length, fileCount: editsByFile.size, files: [],
                        error: `${edit.path}: ${edit.symbol ? 'Use mode:"patch" for <top-level>.' : `Name the symbol: only mode:"patch" finds its target from search_text.`}` };
                }
                try {
                    const located = locatePatch(parseResult, virtualCode, edit.search_text, edit.replace_text);
                    spans.set(edit, located.span);
                    if (located.kind === "top-level") {
                        edit.symbol = TOP_LEVEL;
                        filePatches.push({ chunk: located.chunk, edits: [edit] });
                    } else {
                        edit.symbol = located.name;
                        if (located.encloses) edit.encloses = true;
                        if (located.search !== undefined && located.replace !== undefined) {
                            edit.search_text = located.search;
                            edit.replace_text = located.replace;
                        }
                        addToChunk(located.chunk, edit);
                    }
                } catch (err) {
                    return { success: false, editCount: edits.length, fileCount: editsByFile.size, files: [],
                        error: `${edit.path}: ${(err as Error).message}` };
                }
                continue;
            }
            // v10.18.1: normalize web symbols IN-PLACE so downstream
            // oldRawCodes/newRawCodes keys (built from chunk.symbolName)
            // align with handleBatchEdit's blast-radius lookup
            // (built from edit.symbol). Without in-place mutation,
            // signature changes on .css/.json/.html files would evade
            // detection silently.
            if (ext !== ".css") edit.symbol = normalizeWebSymbol(edit.symbol, ext);

            const allMatches = editTargets(parseResult.chunks, ext, edit.symbol, edit.mode, edit.search_text);
            if (allMatches.length > 1) {
                return {
                    success: false, editCount: edits.length, fileCount: editsByFile.size, files: [],
                    error: `Ambiguous batch edit: ${allMatches.length} symbols named "${edit.symbol}" in ${edit.path}. ` +
                           (ext === ".py" || ext === ".pyi" ? "Provide search_text unique to the intended definition." :
                           ext === ".rs" ? 'Use mode:"patch" with search_text unique to the intended definition, or qualify as <Type as Trait>::method.' :
                           ext === ".css" ? "Use the selector from outline or a unique patch anchor." :
                               `Name the one you mean as Class.${edit.symbol}, or use nreki_navigate action:"outline".`),
                };
            }

            const chunk = allMatches[0] || (ext === ".css" || ext === ".rs" ? null : findChunkBySymbol(parseResult.chunks, edit.symbol));
            if (!chunk) {
                const available = parseResult.chunks
                    .map(c => c.symbolName || extractName(c))
                    .filter(Boolean)
                    .join(", ");
                const caseHint = suggestSymbolCase(parseResult.chunks, edit.symbol);
                return {
                    success: false, editCount: edits.length, fileCount: editsByFile.size, files: [],
                    error: caseHint.length > 0
                        ? `Symbol "${edit.symbol}" not found in ${edit.path}. Did you mean "${caseHint[0]}"? Available: ${available}`
                        : `Symbol "${edit.symbol}" not found in ${edit.path}. Available: ${available}`,
                };
            }

            if (ext === ".css") edit.symbol = chunk.cssName || chunk.symbolName;
            addToChunk(chunk, edit);
            if (edit.mode !== "patch") continue;
            try {
                spans.set(edit, shifted(matchPatch(chunk.rawCode, chunk.symbolName || extractName(chunk), edit.search_text, edit.replace_text,
                    spliceEol(chunk.rawCode, fileEol), { content: original, startIndex: chunk.startIndex, language: fileLanguage }), chunk.startIndex));
            } catch (err) {
                // A text that is not there, or is there twice, is reported when the patch is applied:
                // a preceding patch of the same symbol may settle it.
                if (!(err instanceof PatchOutsideSymbol)) continue;
                return { success: false, editCount: edits.length, fileCount: editsByFile.size, files: [],
                    error: `${edit.path}: ${err.message}` };
            }
        }

        const uniqueChunks = [...chunkGroups.values(), ...filePatches];

        // A named insert, replace or delete changes lines around its declaration as well (an
        // attached comment, a blank separator): it goes in one call with a patch that changes lines
        // outside its own declaration only when neither reaches the other's.
        for (const group of chunkGroups.values()) {
            const named = group.edits.find(e => (e.mode || "replace") !== "patch");
            if (!named) continue;
            const [from, to] = reachOf(virtualCode, group.chunk);
            const other = uniqueChunks.filter(g => g !== group).flatMap(({ chunk, edits }) => edits.filter(edit => {
                const span = spans.get(edit);
                if (!span || span.start >= to || from >= span.end) return false;
                const within = ({ startIndex, endIndex }: ParsedChunk) => startIndex <= span.start && span.end <= endIndex;
                return edit.symbol === TOP_LEVEL || !(within(chunk) || within(group.chunk));
            })).at(0);
            if (other) {
                return { success: false, editCount: edits.length, fileCount: editsByFile.size, files: [],
                    error: `The ${other.symbol === TOP_LEVEL ? "<top-level> patch" : `patch of "${other.symbol}"`} and the ${named.mode || "replace"} ` +
                        `of "${named.symbol}" change the same lines in ${path.relative(projectRoot, filePath)}. Send them in two calls.` };
            }
        }

        // ─── PHASE B: Structural & ACID validation ───

        // Keep together the targets that share text: an outer declaration with its nested ones, and a
        // file-scope patch with the declarations whose edges it takes. A patch may also change the
        // blanks beside its declaration.
        const extents = uniqueChunks.map(group => {
            const own = group.edits.flatMap(edit => spans.get(edit) ?? []);
            return { group, from: Math.min(group.chunk.startIndex, ...own.map(s => s.start)), to: Math.max(group.chunk.endIndex, ...own.map(s => s.end)) };
        }).sort((a, b) => a.from - b.from || b.to - a.to);
        const clusters: BatchChunk[][] = [];
        let reached = 0;
        for (const { group, from, to } of extents) {
            if (clusters.length > 0 && from < reached) clusters[clusters.length - 1].push(group);
            else clusters.push([group]);
            reached = Math.max(reached, to);
        }
        // Several targets need every patch to apply to the original text; the patches of one symbol may also follow one another.
        const anchored = new Set(clusters.filter(([first, ...children]) => children.length > 0 ||
            (first.edits.length > 1 && first.edits.some(e => e.mode === "insert_before") &&
                first.edits.every(e => e.mode === "insert_before" || e.mode === "patch"))).flat());

        // Check payloads for every edit, including independent anchors inside nested declarations.
        for (const group of uniqueChunks) {
            const symName = group.chunk.symbolName || extractName(group.chunk);
            for (const edit of group.edits) {
                const mode = edit.mode || "replace";
                const lines = countPayloadLines((mode === "patch" ? edit.replace_text : edit.new_code) ?? "");
                const limit = payloadLineLimit(mode);
                if (lines > limit) {
                    return { success: false, editCount: edits.length, fileCount: editsByFile.size, files: [],
                        error: `Blocked: Payload for "${symName}" is ${lines}L (limit: ${limit}L for mode "${mode}"). Decompose into smaller functions.` };
                }
            }
            if (group.edits.length > 1 && !anchored.has(group)) {
                const hasNonPatch = group.edits.some(e => (e.mode || "replace") !== "patch");
                if (hasNonPatch) {
                    return {
                        success: false, editCount: edits.length, fileCount: editsByFile.size, files: [],
                        error: `Multiple edits to symbol "${symName}" detected. ` +
                               `Use patches with at most one insert_before. Send replace or insert_after on its own.`,
                    };
                }

                // ACID pre-check: each search_text must exist in the ORIGINAL chunk.
                // Prevents cross-patch corruption where P2 matches content P1 injected.
                for (let i = 0; i < group.edits.length; i++) {
                    const search = group.edits[i].search_text;
                    if (!search || spans.has(group.edits[i]) || quotes(group.chunk.rawCode, search)) continue;
                    return {
                        success: false, editCount: edits.length, fileCount: editsByFile.size, files: [],
                        error: `ACID violation on "${symName}": search_text for patch #${i + 1} ` +
                               `does not exist in the ORIGINAL source. Rejected to prevent cross-patch corruption. ` +
                               `Patches must target the original file state, not content injected by preceding patches.`,
                    };
                }
            }
        }

        // A name can resolve to several declarations via distinct anchors.
        const saveSnapshot = (group: BatchChunk, code: string) => {
            const { chunk } = group;
            const keys = new Set<string>();
            for (const edit of group.edits) {
                const nameKey = `${filePath}::${edit.symbol}`;
                const key = oldRawCodes.has(nameKey) ? `${nameKey}\0${chunk.startIndex}` : nameKey;
                edit.rawCodeKey = key;
                keys.add(key);
            }
            for (const key of keys) {
                oldRawCodes.set(key, chunk.rawCode);
                newRawCodes.set(key, code);
            }
        };

        // Bottom-up across independent clusters so earlier original offsets remain valid.
        for (const cluster of clusters.reverse()) {
            const together = anchored.has(cluster[0]);
            if (together || cluster[0].edits.every(e => e.mode === "patch")) {
                try {
                    virtualCode = spliceAnchoredBatch(virtualCode, original, cluster, spans, fileEol, fileLanguage, saveSnapshot);
                    continue;
                } catch (err) {
                    if (together) {
                        return { success: false, editCount: edits.length, fileCount: editsByFile.size, files: [],
                            error: `${path.relative(projectRoot, filePath)}: ${(err as Error).message}` };
                    }
                    // One symbol whose patches do not all apply to its original text: one after another, below.
                }
            }
            const group = cluster[0];
            const chunk = group.chunk;
            const symName = chunk.symbolName || extractName(chunk);
            // Bottom-up, the text up to this chunk is still the original, unless an insertion went in its own line.
            if (virtualCode.slice(chunk.startIndex, chunk.endIndex) !== original.slice(chunk.startIndex, chunk.endIndex)) {
                return { success: false, editCount: edits.length, fileCount: editsByFile.size, files: [],
                    error: `${path.relative(projectRoot, filePath)}: An adjacent edit moved or changed "${symName}". Send the edits in separate batches.` };
            }

            // A replace or an insert is the only edit of its symbol (see B.2).
            const single = group.edits.find(e => (e.mode || "replace") !== "patch");
            const batchOldLines = chunk.rawCode.split("\n").length;
            if (single && (single.mode || "replace") === "replace" && single.new_code !== "" && batchOldLines > SYMBOL_REPLACE_LIMIT) {
                return {
                    success: false, editCount: edits.length, fileCount: editsByFile.size, files: [],
                    error: `Blocked: Symbol "${symName}" is ${batchOldLines}L (>${SYMBOL_REPLACE_LIMIT}L). Use mode:"patch" with search_text and replace_text, or override via NREKI_SYMBOL_LIMIT env.`,
                };
            }
            try {
                const done = single
                    ? applySemanticSplice(virtualCode, { ...chunk, symbolName: symName, language: fileLanguage }, single.new_code,
                        single.mode || "replace", single.search_text, undefined, fileEol)
                    : splicePatchesInOrder(virtualCode, group, spans, fileEol, fileLanguage);
                virtualCode = done.newContent;
                saveSnapshot(group, done.newRawCode);
            } catch (err) {
                // FIX-3 (audit): clarify sequencing — "in array order", not "top-to-bottom".
                return {
                    success: false, editCount: edits.length, fileCount: editsByFile.size, files: [],
                    error: `Error splicing "${symName}" in ${path.relative(projectRoot, filePath)}: ${(err as Error).message}\n` +
                           `(Note: multiple patches to the same symbol are applied in array order; each patch sees mutations from preceding patches.) No files modified.`,
                };
            }
        }

        vfs.set(filePath, virtualCode);
    }

    // 4. Validate ALL virtual files
    await sandbox.initialize();
    for (const [filePath, virtualContent] of vfs.entries()) {
        const beforeText = originalVfs.get(filePath) ?? "";
        if (!bypassGenerated) {
            const genCheck = checkGeneratedEdit(projectRoot, filePath, beforeText, virtualContent);
            if (genCheck?.shouldRedirect) {
                return {
                    success: false,
                    editCount: edits.length,
                    fileCount: editsByFile.size,
                    files: [],
                    error: `TRANSACTION ABORTED - ${genCheck.message}`,
                };
            }
        }
        const language = detectLanguage(filePath);
        if (!language) continue;

        const validation = await sandbox.validateCode(virtualContent, language, beforeText);
        if (!validation.valid) {
            const errDetail = validation.errors.slice(0, 3).map(e =>
                `  L${e.line}:${e.column} - ${e.context.split("\n")[0].trim()}`
            ).join("\n");

            return {
                success: false, editCount: edits.length, fileCount: editsByFile.size, files: [],
                error: `TRANSACTION ABORTED - syntax error in ${path.relative(projectRoot, filePath)}:\n${errDetail}\n\n` +
                    `No files were modified.\n${validation.suggestion}\nFix the code and resend the full batch.`,
            };
        }

        // ─── ANTI-SWEEP SHIELD (BATCH, all languages, differential over AST comments) ───
        const relFile = path.relative(projectRoot, filePath).replace(/\\/g, "/");
        let addedSuppressions = findNewSuppressions(filePath, beforeText, virtualContent);
        if (addedSuppressions.length > 0 && typeof sandbox.extractCommentText === "function") {
            const [beforeComments, afterComments] = await Promise.all([
                beforeText ? sandbox.extractCommentText(beforeText, language) : Promise.resolve(""),
                sandbox.extractCommentText(virtualContent, language),
            ]);
            if (beforeComments !== null && afterComments !== null) {
                addedSuppressions = findNewSuppressions(filePath, beforeComments, afterComments);
            }
        }
        if (isTestFile(relFile)) {
            addedSuppressions = addedSuppressions.filter(s => !s.startsWith("@ts-expect-error"));
        }
        if (addedSuppressions.length > 0) {
            return {
                success: false,
                editCount: edits.length,
                fileCount: editsByFile.size,
                files: [],
                error: `TRANSACTION ABORTED - ${antiSweepMessage(path.relative(projectRoot, filePath), addedSuppressions)}`,
            };
        }

        // ─── NO NEW EXPLICIT ANY (BATCH, differential; audit 2026-12-04 M1) ───
        const addedAny = await findNewAny(filePath, beforeText, virtualContent, sandbox, { relPath: relFile });
        if (addedAny) {
            return {
                success: false, editCount: edits.length, fileCount: editsByFile.size, files: [],
                error: `TRANSACTION ABORTED - ${explicitAnyMessage(relFile, addedAny)} No files were modified.`,
            };
        }

        const lintErrors = await newReactViolations(filePath, beforeText, virtualContent);
        if (lintErrors) {
            return {
                success: false, editCount: edits.length, fileCount: editsByFile.size, files: [],
                error: `TRANSACTION ABORTED - React/JSX Rule Violation in ${path.relative(projectRoot, filePath)}:\n${lintErrors}\n\nNo files were modified.\nFix the violation and resend the full batch. Do not use suppressions.`,
            };
        }
    }

    // 5. COMMIT: Two-Phase Atomic Write with Unbreakable Rollback
    const writtenFiles: string[] = [];
    if (!dryRun) {
        const contractError = await standaloneContractError(projectRoot, originalVfs, vfs);
        if (contractError) return { success: false, editCount: edits.length, fileCount: editsByFile.size, files: [], error: contractError };
        const tmpFiles = new Map<string, string>();
        const renamedFiles: string[] = [];

        // NREKI-INT-03: abort before touching anything if a file changed on disk
        // (IDE save, formatter, another agent) while the batch was validated.
        const conflicted = [...vfs.keys()].filter(fp => !diskStillMatches(fp, originalVfs.get(fp) ?? ""));
        if (conflicted.length > 0) {
            return {
                success: false, editCount: edits.length, fileCount: editsByFile.size, files: [],
                error: `CONFLICT: ${conflicted.map(fp => path.relative(projectRoot, fp)).join(", ")} changed on disk ` +
                    `while NREKI was validating the batch. Nothing was written. Re-read and resend the full batch.`,
            };
        }

        try {
            // PHASE 1: PREPARE — Mandatory backups + entropy-named temps
            for (const [filePath, virtualContent] of vfs.entries()) {
                const entropy = crypto.randomBytes(4).toString("hex");
                const tmpPath = `${filePath}.nreki-${Date.now()}-${entropy}.tmp`;
                // NREKI-INT-07: keep the original BOM and permission bits.
                const traits = captureFileTraits(filePath);

                // Backup is MANDATORY for rollback safety.
                // If backup fails (disk full), abort BEFORE any rename.
                if (fs.existsSync(filePath)) {
                    try {
                        saveBackup(projectRoot, filePath);
                    } catch (backupErr) {
                        for (const tp of tmpFiles.values()) {
                            if (fs.existsSync(tp)) try { fs.unlinkSync(tp); } catch {}
                        }
                        throw new Error(`Backup failed for ${filePath}: ${(backupErr as Error).message}`);
                    }
                }

                writeExclusiveTemp(tmpPath, withTraits(virtualContent, traits), traits.mode);
                applyModeTraits(tmpPath, traits);
                tmpFiles.set(filePath, tmpPath);
            }

            // PHASE 2: COMMIT — Atomic POSIX inode rename
            for (const [filePath, tmpPath] of tmpFiles.entries()) {
                renameOverOrDiscard(tmpPath, filePath);
                renamedFiles.push(filePath);
                writtenFiles.push(path.relative(projectRoot, filePath));
            }
            recordPostEdit(projectRoot, renamedFiles);
        } catch (fatalErr) {
            // PHASE 3: ROLLBACK — Revert successful renames from backup
            for (const donePath of renamedFiles) {
                const backupPath = getBackupPath(projectRoot, donePath);
                if (fs.existsSync(backupPath)) {
                    try {
                        // Atomic restore — copyFileSync is NOT atomic.
                        // If the process dies mid-copy (OOM, Ctrl+C), the user's
                        // file is left truncated. Write to tmp then rename.
                        const tmpRollback = donePath + ".rollback-" + crypto.randomBytes(4).toString("hex");
                        fs.copyFileSync(backupPath, tmpRollback);
                        renameOverOrDiscard(tmpRollback, donePath);
                    } catch {}
                }
            }
            // Clean remaining temp files
            for (const tmpPath of tmpFiles.values()) {
                if (fs.existsSync(tmpPath)) try { fs.unlinkSync(tmpPath); } catch {}
            }
            return {
                success: false,
                editCount: edits.length,
                fileCount: editsByFile.size,
                files: [],
                error: `ACID commit aborted: ${(fatalErr as Error).message}. ${renamedFiles.length} files reverted from backup.`,
            };
        }
    } else {
        for (const filePath of vfs.keys()) {
            writtenFiles.push(path.relative(projectRoot, filePath));
        }
    }

    let topologyChanged = false;
    for (const [filePath, virtualContent] of vfs.entries()) {
        const oldContent = originalVfs.get(filePath);
        if (!oldContent) continue;
        const ext = path.extname(filePath).toLowerCase();
        if (extractImports(oldContent, ext).join(",") !== extractImports(virtualContent, ext).join(",") ||
            extractExports(oldContent, ext).join(",") !== extractExports(virtualContent, ext).join(",")) {
            topologyChanged = true;
            break;
        }
    }
    if (!topologyChanged) {
        for (const edit of edits) {
            if (edit.symbol === TOP_LEVEL || (edit.mode && edit.mode !== "replace" && edit.mode !== "patch")) continue;
            const key = edit.rawCodeKey ?? `${safePath(projectRoot, edit.path)}::${edit.symbol}`;
            const oldRaw = oldRawCodes.get(key);
            const newRaw = newRawCodes.get(key);
            if (oldRaw && (newRaw === "" || (newRaw && detectSignatureChange(oldRaw, newRaw)))) {
                topologyChanged = true;
                break;
            }
        }
    }

    return {
        success: true,
        editCount: edits.length,
        fileCount: editsByFile.size,
        files: writtenFiles,
        oldRawCodes,
        newRawCodes,
        vfs,
        baseContents: originalVfs,
        topologyChanged,
    };
}

// ─── Core ───────────────────────────────────────────────────────────

/**
 * Surgically edit a single symbol in a file by name.
 *
 * 1. Parse file to find the target AST node
 * 2. Use exact byte indices from tree-sitter (no indexOf)
 * 3. Auto-indent the replacement to match original context
 * 4. Splice: before + newCode + after (supports replace/insert_before/insert_after)
 * 5. Validate the result with tree-sitter
 * 6. Write only if syntax is valid
 */
export async function semanticEdit(
    filePath: string,
    symbolName: string,
    newCode: string | undefined,
    parser: ASTParser,
    sandbox: AstSandbox,
    projectRoot: string,
    mode: EditMode = "replace",
    dryRun: boolean = false,
    searchText?: string,
    replaceText?: string,
    bypassGenerated: boolean = false,
): Promise<EditResult> {
    // Read file (strict: refuses binary/UTF-16/legacy encodings it would corrupt on write)
    let content: string;
    try {
        content = readSourceForEdit(filePath);
    } catch (err) {
        return {
            success: false,
            filePath,
            symbolName,
            oldLines: 0,
            newLines: 0,
            tokensAvoided: 0,
            syntaxValid: false,
            error: `Cannot read file: ${(err as Error).message}`,
        };
    }

    // Parse to get AST chunks
    const parseResult = await parser.parse(filePath, content);

    if (symbolName === TOP_LEVEL) {
        try {
            parseResult.chunks = [topLevelPatchTarget(parseResult, content, mode, searchText)];
        } catch (err) {
            return { success: false, filePath, symbolName, oldLines: 0, newLines: 0, tokensAvoided: 0,
                syntaxValid: false, error: (err as Error).message };
        }
    }

    if (parseResult.chunks.length === 0) {
        return {
            success: false,
            filePath,
            symbolName,
            oldLines: 0,
            newLines: 0,
            tokensAvoided: 0,
            syntaxValid: false,
            error: "No symbols found in file. File may be empty or unsupported.",
        };
    }

    // v10.18.1: normalize web symbols at API boundary so LLM-supplied
    // ".foo" / '"key"' match parser-normalized chunk.symbolName.
    const ext = path.extname(filePath).toLowerCase();
    if (ext !== ".css") symbolName = normalizeWebSymbol(symbolName, ext);
    const targets = editTargets(parseResult.chunks, ext, symbolName, mode, searchText);

    // Find matching chunks by name (prefer AST symbolName, fallback to regex)
    const matches: Array<{ chunk: ParsedChunk; name: string }> = [];
    const allNames: string[] = [];

    for (const chunk of parseResult.chunks) {
        const name = chunk.symbolName || extractName(chunk);
        if (name) allNames.push(`${name} (L${chunk.startLine}-L${chunk.endLine})`);
        if (targets.includes(chunk)) {
            matches.push({ chunk, name });
        }
    }

    // `Class.method` (also ::, #, ->): the member inside that container.
    if (matches.length === 0 && ext !== ".css" && ext !== ".rs") {
        const q = findQualifiedChunk(parseResult.chunks, symbolName, c => c.symbolName || extractName(c));
        if (q.chunk) {
            symbolName = q.chunk.symbolName || extractName(q.chunk);
            matches.push({ chunk: q.chunk, name: symbolName });
        }
    }

    // Symbol not found
    if (matches.length === 0) {
        const lowerSymbol = symbolName.toLowerCase();
        const fuzzy = parseResult.chunks
            .flatMap(c => [c.symbolName || extractName(c), ...(c.aliases ?? [])].map(name => ({ name })))
            .filter((c) => c.name.toLowerCase() === lowerSymbol);

        if (fuzzy.length > 0) {
            return {
                success: false,
                filePath,
                symbolName,
                oldLines: 0,
                newLines: 0,
                tokensAvoided: 0,
                syntaxValid: false,
                error:
                    `Symbol "${symbolName}" not found. Did you mean "${fuzzy[0].name}"? ` +
                    `Available symbols: ${allNames.join(", ")}`,
            };
        }

        // BONUS: JIT Heuristic - guess the intended symbol by comparing tokens
        const codeTokens = new Set((newCode ?? "").match(/[a-zA-Z_]\w*/g) || []);
        let bestChunk: ParsedChunk | null = null;
        let bestScore = 0;

        for (const chunk of parseResult.chunks) {
            const chunkTokens = new Set(chunk.rawCode.match(/[a-zA-Z_]\w*/g) || []);
            let score = 0;
            for (const term of codeTokens) {
                if (chunkTokens.has(term)) score++;
            }
            if (score > bestScore) {
                bestScore = score;
                bestChunk = chunk;
            }
        }

        if (bestChunk && bestScore >= 5) {
            const guessedName = bestChunk.symbolName || extractName(bestChunk);
            return {
                success: false,
                filePath,
                symbolName,
                oldLines: 0,
                newLines: 0,
                tokensAvoided: 0,
                syntaxValid: false,
                error:
                    `Symbol "${symbolName}" not found. NREKI detected you likely meant to edit \`${guessedName}\`.\n` +
                    `Please retry using: symbol:"${guessedName}"`,
            };
        }

        return {
            success: false,
            filePath,
            symbolName,
            oldLines: 0,
            newLines: 0,
            tokensAvoided: 0,
            syntaxValid: false,
            error: `Symbol "${symbolName}" not found. Available symbols: ${allNames.join(", ")}`,
        };
    }

    // Multiple matches → ask Claude to disambiguate
    if (matches.length > 1) {
        const locs = matches
            .map((m) => `L${m.chunk.startLine}-L${m.chunk.endLine}`)
            .join(", ");
        return {
            success: false,
            filePath,
            symbolName,
            oldLines: 0,
            newLines: 0,
            tokensAvoided: 0,
            syntaxValid: false,
            error:
                `Multiple symbols named "${symbolName}" found at: ${locs}. ` +
                (ext === ".py" || ext === ".pyi" ? "Provide search_text unique to the intended definition." :
                ext === ".rs" ? 'Use mode:"patch" with search_text unique to the intended definition, or qualify as <Type as Trait>::method.' :
                ext === ".css" ? "Use the selector from outline or a unique patch anchor." :
                    `Name the one you mean as Class.${symbolName}, or use nreki_navigate action:"definition".`),
        };
    }

    // ── Single match: perform the edit ──

    const { chunk } = matches[0];
    const rawCode = chunk.rawCode;
    const payloadLineCount = (s: string): number => (s === "" ? 0 : s.split("\n").length);
    const oldLines = mode === "replace"
        ? chunk.rawCode.split("\n").length
        : mode === "patch" && searchText
            ? payloadLineCount(searchText)
            : 0;

    // ─── LEY 4: GUILLOTINA DE OUTPUT (Doble Filo) ───
    const payloadLines = countPayloadLines((mode === "patch" ? replaceText : newCode) ?? "");

    // Filo 1: Bloquea payloads monstruosos
    const payloadLimit = payloadLineLimit(mode);
    if (payloadLines > payloadLimit) {
        return {
            success: false, filePath, symbolName, oldLines,
            newLines: payloadLines, tokensAvoided: 0, syntaxValid: false,
            error: `Blocked: Generated payload is ${payloadLines}L (limit: ${payloadLimit}L for mode "${mode}"). Decompose into smaller functions.`,
        };
    }
    // Filo 2: Bloquea rewrite de símbolos grandes (excepto borrado explícito con new_code:"")
    if ((mode === "replace" || !mode) && newCode !== "" && oldLines > SYMBOL_REPLACE_LIMIT) {
        return {
            success: false, filePath, symbolName, oldLines,
            newLines: 0, tokensAvoided: 0, syntaxValid: false,
            error: `Blocked: Symbol is ${oldLines}L (>${SYMBOL_REPLACE_LIMIT}L). Use mode:"patch" with search_text and replace_text, or override via NREKI_SYMBOL_LIMIT env.`,
        };
    }

    // Apply splice via shared pure function
    let newContent: string;
    let spliceRes: SpliceResult;
    try {
        spliceRes = applySemanticSplice(
            content,
            {
                startIndex: chunk.startIndex,
                endIndex: chunk.endIndex,
                rawCode: chunk.rawCode,
                symbolName: chunk.symbolName || extractName(chunk),
                startLine: chunk.startLine,
                language: detectLanguage(filePath) ?? undefined,
                decoratedFunction: chunk.decoratedFunction,
                sharedCallable: chunk.sharedCallable,
            },
            newCode,
            mode,
            searchText,
            replaceText,
            detectEol(content),
        );
        newContent = spliceRes.newContent;
    } catch (err) {
        return {
            success: false,
            filePath,
            symbolName,
            oldLines: rawCode.split("\n").length,
            newLines: newCode ? newCode.split("\n").length : 0,
            tokensAvoided: 0,
            syntaxValid: false,
            error: (err as Error).message,
        };
    }

    if (!bypassGenerated) {
        const genCheck = checkGeneratedEdit(projectRoot, filePath, content, newContent);
        if (genCheck?.shouldRedirect) {
            return {
                success: false,
                filePath,
                symbolName,
                oldLines,
                newLines: payloadLineCount(newCode ?? replaceText ?? ""),
                tokensAvoided: 0,
                syntaxValid: true,
                error: genCheck.message,
            };
        }
    }

    // Validate syntax of the edited file
    const language = detectLanguage(filePath);
    if (!language) {
        return {
            success: false,
            filePath,
            symbolName,
            oldLines: rawCode.split("\n").length,
            newLines: payloadLineCount(newCode ?? spliceRes.newRawCode),
            tokensAvoided: 0,
            syntaxValid: false,
            error: "Unsupported file type for syntax validation.",
        };
    }

    await sandbox.initialize();
    const validation = await sandbox.validateCode(newContent, language, content);

    if (!validation.valid) {
        const errDetails = validation.errors
            .slice(0, 5)
            .map(
                (e) =>
                    `  Line ${e.line}, Col ${e.column}: ${e.context.split("\n")[0].trim()}`,
            )
            .join("\n");

        return {
            success: false,
            filePath,
            symbolName,
            oldLines: rawCode.split("\n").length,
            newLines: (newCode ?? spliceRes.newRawCode).split("\n").length,
            tokensAvoided: 0,
            syntaxValid: false,
            error:
                `Syntax error in edited code - file NOT modified:\n${errDetails}\n\n${validation.suggestion}`,
        };
    }

    // ─── ANTI-SWEEP SHIELD (all languages, differential over AST comments) ───
    const relSingle = path.relative(projectRoot, filePath).replace(/\\/g, "/");
    let addedSuppressions = findNewSuppressions(filePath, content, newContent);
    if (addedSuppressions.length > 0 && typeof sandbox.extractCommentText === "function") {
        const [beforeComments, afterComments] = await Promise.all([
            sandbox.extractCommentText(content, language),
            sandbox.extractCommentText(newContent, language),
        ]);
        if (beforeComments !== null && afterComments !== null) {
            addedSuppressions = findNewSuppressions(filePath, beforeComments, afterComments);
        }
    }
    if (isTestFile(relSingle)) {
        addedSuppressions = addedSuppressions.filter(s => !s.startsWith("@ts-expect-error"));
    }
    if (addedSuppressions.length > 0) {
        const payload = newCode ?? spliceRes.newRawCode ?? "";
        return {
            success: false,
            filePath,
            symbolName,
            oldLines: rawCode.split("\n").length,
            newLines: payload.split("\n").length,
            tokensAvoided: 0,
            syntaxValid: true,
            error: antiSweepMessage(path.relative(projectRoot, filePath), addedSuppressions),
        };
    }

    // ─── NO NEW EXPLICIT ANY (differential; audit 2026-12-04 M1) ───
    const addedAny = await findNewAny(filePath, content, newContent, sandbox, { relPath: relSingle });
    if (addedAny) {
        const payload = newCode ?? spliceRes.newRawCode ?? "";
        return {
            success: false,
            filePath,
            symbolName,
            oldLines: rawCode.split("\n").length,
            newLines: payload.split("\n").length,
            tokensAvoided: 0,
            syntaxValid: true,
            error: explicitAnyMessage(relSingle, addedAny),
        };
    }

    const lintErrors = await newReactViolations(filePath, content, newContent);
    if (lintErrors) {
        return {
            success: false, filePath, symbolName, oldLines: rawCode.split("\n").length,
            newLines: (newCode ?? spliceRes.newRawCode ?? "").split("\n").length, tokensAvoided: 0, syntaxValid: true,
            error: `React/JSX Rule Violation detected - file NOT modified:\n${lintErrors}\n\nFix the violation and retry. Do not use suppressions.`,
        };
    }

    // Save backup and write to disk ONLY if not dry run
    if (!dryRun) {
        const contractError = await standaloneContractError(projectRoot, new Map([[filePath, content]]), new Map([[filePath, newContent]]));
        if (contractError) return {
            success: false, filePath, symbolName, oldLines, newLines: payloadLines, tokensAvoided: 0, syntaxValid: true,
            error: contractError,
        };
        // NREKI-INT-03: never clobber a change made by the user/IDE/another agent
        // while this edit was being validated.
        if (!diskStillMatches(filePath, content)) {
            return {
                success: false, filePath, symbolName,
                oldLines: rawCode.split("\n").length, newLines: 0, tokensAvoided: 0, syntaxValid: true,
                error: `CONFLICT: ${path.relative(projectRoot, filePath)} changed on disk while NREKI was validating the edit. ` +
                    `Nothing was written. Re-read the file and retry.`,
            };
        }
        try {
            saveBackup(projectRoot, filePath);
        } catch {
            // Non-fatal: don't block the edit if backup fails
        }
        // Atomic write via temp+rename (writeFileSync alone is NOT atomic —
        // OOM/crash mid-write truncates the file), preserving BOM + mode bits.
        atomicWritePreservingTraits(filePath, newContent);
        recordPostEdit(projectRoot, [filePath]);
    }

    // Tokens avoided: without NREKI Claude reads full file + sends old symbol code.
    // With NREKI: only sends newCode. Savings = (fullFile + oldSymbol) - newCode.
    const fullFileTokens = estimateTokens(content);
    const symbolTokens = estimateTokens(rawCode);
    const newCodeTokens = estimateTokens(newCode ?? spliceRes.newRawCode);
    const tokensAvoided = Math.max(0, fullFileTokens + symbolTokens - newCodeTokens);

    let topologyChanged = false;
    if (symbolName !== TOP_LEVEL && rawCode && (spliceRes.newRawCode === "" || (spliceRes.newRawCode && detectSignatureChange(rawCode, spliceRes.newRawCode)))) {
        topologyChanged = true;
    }
    if (!topologyChanged) {
        const oldImports = extractImports(content, ext);
        const newImports = extractImports(newContent, ext);
        if (oldImports.join(",") !== newImports.join(",")) topologyChanged = true;
        if (!topologyChanged) {
            const oldExports = extractExports(content, ext);
            const newExports = extractExports(newContent, ext);
            if (oldExports.join(",") !== newExports.join(",")) topologyChanged = true;
        }
    }

    return {
        success: true,
        filePath,
        symbolName,
        oldLines,
        newLines: mode === "patch" ? payloadLineCount(replaceText ?? "") : payloadLineCount(newCode ?? spliceRes.newRawCode),
        tokensAvoided,
        syntaxValid: true,
        oldRawCode: rawCode,
        newRawCode: spliceRes.newRawCode,
        newContent,
        baseContent: content,
        topologyChanged,
    };
}
