/**
 * ast-navigator.ts - Deterministic AST navigation for NREKI.
 *
 * Provides go-to-definition, find-references, and file-outline using
 * tree-sitter AST parsing. 100% precise, no vector search needed.
 * Typical latency: 3-50ms vs 900ms+ for embedding-based search.
 */

import fs from "fs";
import path from "path";
import { ASTParser, type ParsedChunk } from "./parser.js";
import { shouldProcess } from "./utils/file-filter.js";
import { readSource } from "./utils/read-source.js";
import { parseNavigationSource } from "./utils/navigation-parse-cache.js";
import { readAdmittedSource, ReadChecks } from "./utils/safe-read.js";
import { escapeRegExp } from "./utils/imports.js";
import { qualifiedNames } from "./utils/engram-identity.js";
import { splitQualifiedName } from "./utils/qualified-name.js";
import { ProjectFilter, walkProjectFiles } from "./utils/project-filter.js";
import type { NrekiEngine } from "./engine.js";
import type { ChunkRecord } from "./database.js";

// ─── Types ───────────────────────────────────────────────────────────

export interface DefinitionResult {
    filePath: string;
    name: string;
    kind: string;
    signature: string;
    body: string;
    startLine: number;
    endLine: number;
    exportedAs: string | null;
    /** Class.method (Go: Receiver.method); equals `name` for top-level symbols. Set by getFileSymbols. */
    qualifiedName?: string;
    aliases?: string[];
}

export interface ReferenceResult {
    filePath: string;
    line: number;
    column: number;
    context: string;
}

export type SymbolKind = "function" | "class" | "interface" | "type" | "variable" | "enum" | "method" | "any";

// ─── Constants ──────────────────────────────────────────────────────

const SUPPORTED_EXTENSIONS = new Set([
    ".ts", ".tsx", ".mts", ".cts",
    ".js", ".jsx", ".mjs", ".cjs",
    ".py", ".pyi", ".go", ".rs",
    ".css", ".json", ".html", ".htm",
    ".kt", ".kts",
    ".java",
    ".cpp", ".cc", ".cxx", ".hpp", ".hh", ".hxx",
    ".c", ".h",
]);

// Map parser nodeType to user-facing kind
const NODE_TYPE_TO_KIND: Record<string, string> = {
    func: "function",
    class: "class",
    method: "method",
    interface: "interface",
    type: "type",
    type_decl: "type",
    var: "variable",
};

// ─── File Walking ───────────────────────────────────────────────────

async function walkFiles(dirPath: string): Promise<string[]> {
    const files: string[] = [];
    const accept = (file: string) => SUPPORTED_EXTENSIONS.has(path.extname(file).toLowerCase()) && !file.endsWith(".d.ts");
    for await (const file of walkProjectFiles(dirPath, new ProjectFilter(dirPath), { accept })) {
        try {
            if (shouldProcess(file, fs.statSync(file).size).process) files.push(file);
        } catch { /* file removed during the walk */ }
    }
    return files.sort();
}

// ─── Signature Extraction ───────────────────────────────────────────

function extractSignature(rawCode: string): string {
    const lines = rawCode.split("\n");

    let parenDepth = 0;
    let angleDepth = 0;
    let topLevelAssignmentSeen = false;

    for (let i = 0; i < rawCode.length; i++) {
        const ch = rawCode[i];
        if (ch === "(") parenDepth++;
        else if (ch === ")") parenDepth = Math.max(0, parenDepth - 1);
        else if (ch === "<") angleDepth++;
        else if (ch === ">" && !(i > 0 && rawCode[i - 1] === "=")) angleDepth = Math.max(0, angleDepth - 1);
        else if (ch === "=" && i + 1 < rawCode.length && rawCode[i + 1] === ">" &&
                 parenDepth === 0 && angleDepth === 0 && topLevelAssignmentSeen) {
            return rawCode.slice(0, i + 2).trim();
        } else if (ch === "=" && parenDepth === 0 && angleDepth === 0) {
            topLevelAssignmentSeen = true;
        }
        else if (ch === "{" && parenDepth === 0 && angleDepth === 0) {
            return rawCode.slice(0, i).trim();
        }
        // A-02: Python colon - only match at depth 0 (skip colons inside type hints)
        else if (ch === ":" && parenDepth === 0 && angleDepth === 0) {
            if (/^(?:async\s+)?def\s|^class\s/.test(rawCode)) {
                return rawCode.slice(0, i).trim();
            }
        }
    }

    return lines[0].trim();
}

/** Extract the symbol name from a chunk's raw code. */
function extractName(chunk: ParsedChunk): string {
    const raw = chunk.rawCode.trim();

    // TS/JS patterns
    let m: RegExpExecArray | null;

    // TS/JS: Arrow functions (export const foo = async () => ...)
    m = /(?:export\s+)?(?:default\s+)?(?:const|let|var)\s+(\w+)\s*=\s*(?:async\s+)?(?:(?:<[^>]*>\s*)?\([^)]*\)|[a-zA-Z0-9_]+)\s*=>/.exec(raw);
    if (m) return m[1];

    // export [default] [async] function NAME
    m = /(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+(\w+)/.exec(raw);
    if (m) return m[1];

    // export [default] class NAME
    m = /(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+(\w+)/.exec(raw);
    if (m) return m[1];

    // export interface NAME
    m = /(?:export\s+)?interface\s+(\w+)/.exec(raw);
    if (m) return m[1];

    // export type NAME
    m = /(?:export\s+)?type\s+(\w+)/.exec(raw);
    if (m) return m[1];

    // export enum NAME
    m = /(?:export\s+)?enum\s+(\w+)/.exec(raw);
    if (m) return m[1];

    // method: [async] NAME(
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

    // Go: type NAME
    m = /type\s+(\w+)/.exec(raw);
    if (m) return m[1];

    // Fallback: first word-like token
    m = /(\w+)/.exec(raw);
    return m ? m[1] : "";
}

/** Determine if a chunk is exported. Checks rawCode and falls back to the original source line. */
function getExportStatus(rawCode: string, contentLines?: string[], startLine?: number): string | null {
    const trimmed = rawCode.trim();
    if (trimmed.startsWith("export default ")) return "default";
    if (trimmed.startsWith("export ")) return "named";

    // Tree-sitter may capture inner nodes (e.g., type_alias_declaration without export wrapper).
    // Check the original source line for the export keyword.
    if (contentLines && startLine) {
        const line = contentLines[startLine - 1]; // 1-indexed
        if (line) {
            const lineTrimmed = line.trim();
            if (lineTrimmed.startsWith("export default ")) return "default";
            if (lineTrimmed.startsWith("export ")) return "named";
        }
    }

    return null;
}

/**
 * Replace contents of string literals and comments with spaces, preserving
 * line and column geometry of the source. Used by findReferences AST-light
 * filter to avoid matching inside strings/comments without shifting line/column.
 *
 * ORDER IS CRITICAL: strings are neutralized FIRST. If comments were processed
 * first, "//" inside a string like "http://api.com" would eat the rest of the
 * line and break the string regex.
 */
function stripCommentsAndStringsPreservingGeometry(code: string): string {
    return code
        .replace(/(["\u0027`])(?:\\.|(?!\1)[^\\])*\1/g, (m) => m.replace(/[^\n]/g, " "))
        .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "))
        .replace(/\/\/[^\n]*/g, (m) => " ".repeat(m.length));
}

/** Convert a ChunkRecord (SQLite) to a DefinitionResult. Re-reads file only if export status is ambiguous. */
function chunkRecordToDefinition(
    chunk: ChunkRecord,
    projectRoot: string,
    symbolName: string,
): DefinitionResult {
    const chunkKind = NODE_TYPE_TO_KIND[chunk.node_type] || chunk.node_type;
    const relPath = path.relative(projectRoot, path.resolve(projectRoot, chunk.path)).replace(/\\/g, "/");
    const trimmed = chunk.raw_code.trim();
    let exportedAs: string | null = null;
    if (trimmed.startsWith("export default ")) exportedAs = "default";
    else if (trimmed.startsWith("export ")) exportedAs = "named";
    else {
        // Inner AST node (e.g. interface/type/enum without export wrapper). Re-read source line.
        try {
            const absPath = path.resolve(projectRoot, chunk.path);
            const content = readSource(absPath);
            const lineText = content.split("\n")[chunk.start_line - 1];
            if (lineText) {
                const lt = lineText.trim();
                if (lt.startsWith("export default ")) exportedAs = "default";
                else if (lt.startsWith("export ")) exportedAs = "named";
            }
        } catch { /* non-fatal: leave exportedAs null */ }
    }
    return {
        filePath: relPath,
        name: chunk.symbol_name || symbolName,
        kind: chunkKind,
        signature: extractSignature(chunk.raw_code),
        body: chunk.raw_code,
        startLine: chunk.start_line,
        endLine: chunk.end_line,
        exportedAs,
    };
}

// ─── Core Navigation Functions ──────────────────────────────────────

export async function findDefinition(
    projectRoot: string,
    parser: ASTParser,
    symbolName: string,
    kind: SymbolKind = "any",
    engine?: NrekiEngine,
): Promise<DefinitionResult[]> {
    if (!symbolName.trim()) return [];

    if (engine) {
        try {
            let chunks = await engine.getChunksBySymbolExact(symbolName, true);
            if (chunks.length === 0) chunks = await engine.getChunksBySymbolExact(symbolName, false);
            // The index matches both canonical names and assignment-chain aliases.
            const matches = chunks.filter(c => kind === "any" || (NODE_TYPE_TO_KIND[c.node_type] || c.node_type) === kind);
            if (matches.length) return matches.map(c => chunkRecordToDefinition(c, projectRoot, symbolName));
        } catch { /* SQLite unavailable — fall through to the parser */ }
    }

    // `Class.method` (also ::, #, ->): the member defined inside that container
    // (Go: whose receiver is that type). A container that is no symbol is read
    // as a module name: `money.percentOf` → percentOf in money.*.
    const qualified = splitQualifiedName(symbolName);
    if (qualified) {
        const members = await findDefinition(projectRoot, parser, qualified.member, kind, engine);
        const direct = members.filter(m => m.name === symbolName || m.aliases?.includes(symbolName));
        if (direct.length) return direct;
        const owners = await findDefinition(projectRoot, parser, qualified.container, "any", engine);
        if (owners.length === 0) {
            const inModule = members.filter(m => !m.filePath.endsWith(".rs") && path.basename(m.filePath).replace(/\.[^.]+$/, "") === qualified.container);
            return inModule;
        }
        const goReceiver = new RegExp(`^\\s*func\\s*\\(\\s*(?:[\\w$]+\\s+)?\\*?\\s*${escapeRegExp(qualified.container)}\\b`);
        return members.filter(m => !m.filePath.endsWith(".rs") && (goReceiver.test(m.body) || owners.some(o =>
            o.filePath === m.filePath && o.startLine <= m.startLine && m.endLine <= o.endLine &&
            !(o.startLine === m.startLine && o.endLine === m.endLine))));
    }

    // Slow path: walk disk (original behavior, backward-compatible)
    await parser.initialize();

    const files = await walkFiles(projectRoot);
    const exact: DefinitionResult[] = [];
    const partial: DefinitionResult[] = [];
    const lowerSymbol = symbolName.toLowerCase();

    for (const filePath of files) {
        const ext = path.extname(filePath).toLowerCase();
        if (!parser.isSupported(ext)) continue;

        let content: string;
        try {
            content = readSource(filePath);
        } catch {
            continue;
        }

        const result = await parser.parse(filePath, content);
        const contentLines = content.split("\n");

        for (const chunk of result.chunks) {
            const name = chunk.symbolName || extractName(chunk);
            if (!name) continue;

            // Kind filtering
            const chunkKind = NODE_TYPE_TO_KIND[chunk.nodeType] || chunk.nodeType;
            if (kind !== "any" && chunkKind !== kind) continue;

            const relPath = path.relative(projectRoot, filePath).replace(/\\/g, "/");
            const def: DefinitionResult = {
                filePath: relPath,
                name,
                aliases: chunk.aliases,
                kind: chunkKind,
                signature: extractSignature(chunk.rawCode),
                body: chunk.rawCode,
                startLine: chunk.startLine,
                endLine: chunk.endLine,
                exportedAs: getExportStatus(chunk.rawCode, contentLines, chunk.startLine),
            };

            if (name === symbolName || chunk.aliases?.includes(symbolName)) {
                exact.push(def);
            } else if (name.toLowerCase() === lowerSymbol || chunk.aliases?.some(alias => alias.toLowerCase() === lowerSymbol)) {
                partial.push(def);
            }
        }
    }

    // Exact matches first, then case-insensitive matches
    return [...exact, ...partial];
}

export async function findReferences(
    projectRoot: string,
    parser: ASTParser,
    symbolName: string,
    engine?: NrekiEngine,
): Promise<ReferenceResult[]> {
    if (!symbolName.trim()) return [];
    // `Class.method`: call sites write `x.method(`, never the class — match the member.
    symbolName = splitQualifiedName(symbolName)?.member ?? symbolName;

    // escapeRegExp from utils is blinded-tested and avoids the fragile inline character class
    const symbolRe = new RegExp(`\\b${escapeRegExp(symbolName)}\\b`, "g");
    const results: ReferenceResult[] = [];

    // Candidate file selection: SQLite inverted index if engine available, else walk disk
    let candidatePaths: string[] = [];
    let usedFastPath = false;
    if (engine) {
        try {
            const relCandidates = await engine.searchFilesBySymbol(symbolName);
            // The identifier index covers the indexed declarations only; a use beside one on its
            // line (a macro before C declarations) is in the files' physical text.
            const inText = await engine.filesWithWord(symbolName);
            const all = new Set([...relCandidates.map((rel) => path.resolve(projectRoot, rel)), ...inText]);
            if (all.size > 0) {
                candidatePaths = [...all];
                usedFastPath = true;
            }
        } catch { /* SQLite unavailable — fall through */ }
    }
    if (!usedFastPath) {
        await parser.initialize();
        candidatePaths = await walkFiles(projectRoot);
    }

    // Every candidate, from the index or the walk, is read under the rules that indexed it
    // (utils/safe-read.ts): a folder or file swapped for a link since is not followed, a FIFO in
    // a file's place does not block the read, and nothing past 500 KB is read.
    const checks = new ReadChecks();
    const absRoot = path.resolve(projectRoot);
    for (const filePath of candidatePaths) {
        const read = await readAdmittedSource(absRoot, filePath, checks);
        if (!("text" in read)) continue;
        const content = read.text;

        // AST-light: zero out string/comment content (preserves line/column geometry)
        const cleanContent = stripCommentsAndStringsPreservingGeometry(content);
        const cleanLines = cleanContent.split("\n");
        const rawLines = content.split("\n");
        const relPath = path.relative(projectRoot, filePath).replace(/\\/g, "/");

        for (let i = 0; i < cleanLines.length; i++) {
            symbolRe.lastIndex = 0;
            const match = symbolRe.exec(cleanLines[i]);
            if (!match) continue;

            // Context: 1 line above and below from RAW content (not cleaned)
            const ctxStart = Math.max(0, i - 1);
            const ctxEnd = Math.min(rawLines.length - 1, i + 1);
            const context = rawLines.slice(ctxStart, ctxEnd + 1).join("\n");

            results.push({
                filePath: relPath,
                line: i + 1,
                column: match.index + 1,
                context,
            });
        }
    }

    return results;
}

export async function getFileSymbols(
    filePath: string,
    parser: ASTParser,
    projectRoot?: string
): Promise<DefinitionResult[]> {
    return (await getFileOutline(filePath, parser, projectRoot)).symbols;
}

export async function getFileOutline(
    filePath: string,
    parser: ASTParser,
    projectRoot?: string
): Promise<{ symbols: DefinitionResult[]; truncated: boolean; source: string; revision: string }> {
    await parser.initialize();

    const ext = path.extname(filePath).toLowerCase();
    const empty = { symbols: [], truncated: false, source: "", revision: "" };
    if (!parser.isSupported(ext)) return empty;

    let content: string;
    try {
        content = readSource(filePath);
    } catch {
        return empty;
    }

    const result = await parseNavigationSource(parser, filePath, content);
    const contentLines = content.split("\n");
    const relPath = projectRoot
        ? path.relative(projectRoot, filePath).replace(/\\/g, "/")
        : filePath;

    const qualified = qualifiedNames(result.chunks);
    const symbols = result.chunks.map((chunk, i) => {
        const name = chunk.symbolName || extractName(chunk);
        return {
            filePath: relPath,
            name,
            kind: NODE_TYPE_TO_KIND[chunk.nodeType] || chunk.nodeType,
            signature: extractSignature(chunk.rawCode),
            body: chunk.rawCode,
            startLine: chunk.startLine,
            endLine: chunk.endLine,
            exportedAs: getExportStatus(chunk.rawCode, contentLines, chunk.startLine),
            qualifiedName: qualified[i] || name,
            aliases: chunk.aliases,
        };
    });
    return { symbols, truncated: result.truncated === true, source: content, revision: result.revision };
}
