/**
 * ast-sandbox.ts - AST-based code validator for NREKI.
 *
 * Intercepts code BEFORE it's written to disk. Parses with tree-sitter
 * and walks the AST looking for ERROR/MISSING nodes. If found, rejects
 * the code with specific error locations and fix suggestions.
 *
 * This prevents the "write broken code → see error → fix → fail again"
 * loop that burns tokens.
 */

import Parser from "web-tree-sitter";
import path from "path";
import { fileURLToPath } from "url";
import { safeParse } from "./utils/safe-parse.js";
import { rustSyntaxErrors } from "./utils/rust-syntax.js";
import { balancedCss, scriptSyntaxErrors } from "./utils/syntax-second-opinion.js";
import { ParserPool } from "./parser-pool.js";
import { registerTestResource } from "./utils/test-resource-registry.js";
import type { AnyReference } from "./utils/any-guard.js";

// ─── Types ───────────────────────────────────────────────────────────

export interface AstError {
    /** 1-indexed line number. */
    line: number;
    /** 1-indexed column number. */
    column: number;
    /** Node type: "ERROR" or "MISSING(<expected>)". */
    nodeType: string;
    /** The source line containing the error. */
    context: string;
}

export interface ValidationResult {
    /** True if the code has zero syntax errors. */
    valid: boolean;
    /** List of all detected syntax errors. */
    errors: AstError[];
    /** Human-readable fix suggestions. */
    suggestion: string;
}

// ─── Language Mapping ────────────────────────────────────────────────

const LANGUAGE_MAP: Record<string, string> = {
    typescript: "tree-sitter-typescript.wasm",
    tsx: "tree-sitter-tsx.wasm",
    javascript: "tree-sitter-javascript.wasm",
    python: "tree-sitter-python.wasm",
    go: "tree-sitter-go.wasm",
    rust: "tree-sitter-rust.wasm",
    css: "tree-sitter-css.wasm",
    json: "tree-sitter-json.wasm",
    html: "tree-sitter-html.wasm",
    kotlin: "tree-sitter-kotlin.wasm",
    java: "tree-sitter-java.wasm",
    cpp: "tree-sitter-cpp.wasm",
    c: "tree-sitter-c.wasm",
};

/** Map file extensions to language names. */
const EXT_TO_LANGUAGE: Record<string, string> = {
    ".ts": "typescript",
    ".tsx": "tsx",
    ".js": "javascript",
    ".jsx": "javascript",
    ".mjs": "javascript",  // v10.12.0 — align with parser SUPPORTED_EXTENSIONS
    ".cjs": "javascript",  // v10.12.0
    ".mts": "typescript",  // v10.12.0
    ".cts": "typescript",  // v10.12.0
    ".py": "python",
    ".pyi": "python",  // stubs: edits are checked like .py ones (a new Any is refused)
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

const COMMENT_NODE_TYPES = new Set(["comment", "line_comment", "block_comment", "multiline_comment"]);
/** Python statements whose `Any` is not a use of it (see findPythonAnyReferences). */
const PYTHON_IMPORT_NODE_TYPES = new Set(["import_statement", "import_from_statement", "future_import_statement"]);

// ─── AstSandbox ──────────────────────────────────────────────────────

export class AstSandbox {
    private pool: ParserPool;
    private languageCache = new Map<string, Parser.Language>();
    /** `(block) @b` query for the Python grammar (see findEmptyPythonBlocks). */
    private pythonBlockQuery: Parser.Query | null = null;
    private loadGate: Promise<unknown> = Promise.resolve();
    private wasmDir: string;
    private initialized = false;
    private initGate: Promise<void> | null = null;

    constructor(wasmDir?: string) {
        const __dirname = path.dirname(fileURLToPath(import.meta.url));
        this.wasmDir = wasmDir ?? path.join(__dirname, "..", "wasm");
        this.pool = new ParserPool(4);
        registerTestResource(this);
    }

    /** Initialize the Tree-sitter WASM runtime. Must be called once. */
    async initialize(): Promise<void> {
        if (this.initialized) return;
        if (!this.initGate) {
            this.initGate = this.pool.initialize().then(() => {
                this.initialized = true;
            });
        }
        return this.initGate;
    }

    shutdown(): void {
        this.pool.shutdown();
        try { this.pythonBlockQuery?.delete(); } catch { /* already freed */ }
        this.pythonBlockQuery = null;
        this.languageCache.clear();
        this.initialized = false;
        this.initGate = null;
        this.loadGate = Promise.resolve();
    }

    /** Get supported language names. */
    getSupportedLanguages(): string[] {
        return Object.keys(LANGUAGE_MAP);
    }

    /** Detect language from a file extension. */
    detectLanguage(filePath: string): string | null {
        const ext = path.extname(filePath).toLowerCase();
        return EXT_TO_LANGUAGE[ext] ?? null;
    }

    // ─── Language Loading ──────────────────────────────────────────

    /** A-08: Serializes WASM loads — concurrent Parser.Language.load() is unsafe. */
    private async loadLanguage(language: string): Promise<Parser.Language | null> {
        if (this.languageCache.has(language)) {
            return this.languageCache.get(language)!;
        }

        const load = this.loadGate.then(async () => {
            if (this.languageCache.has(language)) {
                return this.languageCache.get(language)!;
            }

            const wasmFile = LANGUAGE_MAP[language];
            if (!wasmFile) return null;

            try {
                const wasmPath = path.join(this.wasmDir, wasmFile);
                const lang = await Parser.Language.load(wasmPath);
                this.languageCache.set(language, lang);
                return lang;
            } catch {
                return null;
            }
        });

        // Serialization gate: suppress the promise chain's rejection so that
        // concurrent callers can await this.loadGate without triggering
        // unhandled promise warnings. The actual error propagates via `load`.
        this.loadGate = load.then(() => {}, () => {});
        return load;
    }

    // ─── Validation ────────────────────────────────────────────────

    /**
     * Validate code syntax using tree-sitter AST analysis.
     *
     * Parses the code and walks the resulting tree looking for
     * ERROR and MISSING nodes. Returns specific error locations
     * with human-readable fix suggestions.
     *
     * A grammar lags behind its language, so an ERROR node is only a suspicion
     * (utils/syntax-second-opinion.ts), and what `original` already had is not
     * the edit's: until 2026-12-17 one line the grammar did not know made
     * batch_edit refuse every edit of its file.
     */
    async validateCode(code: string, language: string, original?: string): Promise<ValidationResult> {
        const found = await this.confirmedErrors(code, language, original);
        // Rust compares with the original itself. An unsupported language has nothing to compare.
        if (found.valid || language === "rust" || original === undefined || !(language in LANGUAGE_MAP)) return found;
        const key = (e: AstError) => `${e.nodeType}\n${e.context.trim()}`;
        const before = new Map<string, number>();
        for (const e of (await this.confirmedErrors(original, language)).errors) before.set(key(e), (before.get(key(e)) ?? 0) + 1);
        const errors = found.errors.filter(e => {
            const left = before.get(key(e)) ?? 0;
            if (left > 0) before.set(key(e), left - 1);
            return left === 0;
        });
        return errors.length === 0 ? { valid: true, errors: [], suggestion: "" }
            : { valid: false, errors, suggestion: this.generateSuggestion(errors) };
    }

    /** The tree's errors, when a second reading of the language agrees that they are errors. */
    private async confirmedErrors(code: string, language: string, original?: string): Promise<ValidationResult> {
        const found = await this.treeErrors(code, language, original);
        if (found.valid) return found;
        const valid: ValidationResult = { valid: true, errors: [], suggestion: "" };
        const script = scriptSyntaxErrors(code, language);
        if (script) return script.length === 0 ? valid : { valid: false, errors: script, suggestion: this.generateSuggestion(script) };
        return language === "css" && balancedCss(code) ? valid : found;
    }

    private async treeErrors(code: string, language: string, original?: string): Promise<ValidationResult> {
        await this.initialize();

        const lang = await this.loadLanguage(language);
        if (!lang) {
            return {
                valid: false,
                errors: [
                    {
                        line: 0,
                        column: 0,
                        nodeType: "UNSUPPORTED",
                        context: `Unsupported language: ${language}`,
                    },
                ],
                suggestion: `Language "${language}" is not supported. Supported: ${Object.keys(LANGUAGE_MAP).join(", ")}`,
            };
        }

        const parser = await this.pool.acquire(lang, language);
        try {
            if (language === "rust") {
                const errors = rustSyntaxErrors(parser, code, original);
                return { valid: errors.length === 0, errors, suggestion: errors.length ? this.generateSuggestion(errors) : "" };
            }
            return safeParse(parser, code, (tree) => {
                const emptyBlocks = language === "python" ? this.findEmptyPythonBlocks(tree, lang, code) : [];

                // Quick check: if no errors in the entire tree, skip the walk
                if (!tree.rootNode.hasError) {
                    return emptyBlocks.length === 0
                        ? { valid: true, errors: [], suggestion: "" }
                        : { valid: false, errors: emptyBlocks, suggestion: this.generateSuggestion(emptyBlocks) };
                }

                const lines = code.split("\n");
                const errors: AstError[] = [...emptyBlocks];
                const walk = { truncated: false };
                this.walkForErrors(tree.rootNode, lines, errors, 0, walk);

                // Safety net: check for trailing ERROR at EOF that walkForErrors
                // might miss if tree-sitter recovery hides it from hasError propagation
                const lastChild = tree.rootNode.lastChild;
                if (lastChild && (lastChild.type === "ERROR" || lastChild.isMissing) &&
                    !errors.some(e => e.line === lastChild.startPosition.row + 1)) {
                    errors.push({
                        line: lastChild.startPosition.row + 1,
                        column: lastChild.startPosition.column + 1,
                        nodeType: lastChild.isMissing ? `MISSING(${lastChild.type})` : "ERROR",
                        context: lines[lastChild.startPosition.row] ?? "",
                    });
                }

                if (errors.length === 0 && walk.truncated) {
                    // The error lies below the 500-level recursion guard: we know the
                    // tree is broken but cannot locate it. Fail CLOSED — returning
                    // valid here let a syntax error through behind deep nesting.
                    return {
                        valid: false,
                        errors: [{ line: 1, column: 1, nodeType: "ERROR", context: "syntax error nested deeper than 500 levels" }],
                        suggestion: "Syntax error inside very deeply nested code. Reduce nesting or check brackets.",
                    };
                }

                if (errors.length === 0) {
                    // hasError was true but no ERROR/MISSING nodes found
                    // (can happen with certain recoverable parse states)
                    return { valid: true, errors: [], suggestion: "" };
                }

                const suggestion = this.generateSuggestion(errors);
                return { valid: false, errors, suggestion };
            });
        } finally {
            this.pool.release(language, parser);
        }
    }

    /**
     * Validate new code against the original, showing what changed.
     *
     * Parses the NEW code only. If it has errors, enhances the
     * error context by showing the original line vs the new line.
     */
    async validateDiff(
        originalCode: string,
        newCode: string,
        language: string
    ): Promise<ValidationResult> {
        const result = await this.validateCode(newCode, language, originalCode);

        if (!result.valid) {
            const origLines = originalCode.split("\n");
            const newLines = newCode.split("\n");

            for (const error of result.errors) {
                const lineIdx = error.line - 1;
                if (lineIdx >= 0 && lineIdx < newLines.length) {
                    const newLine = newLines[lineIdx];
                    const origLine =
                        lineIdx < origLines.length
                            ? origLines[lineIdx]
                            : "(new line)";
                    if (newLine !== origLine) {
                        error.context +=
                            `\n  Was: ${origLine.trim()}` +
                            `\n  Now: ${newLine.trim()}`;
                    }
                }
            }
        }

        return result;
    }

    /**
     * Extract only AST comment node slices (joined by newline) for differential
     * suppression checks so string/template literals never cause false positives.
     */
    async extractCommentText(code: string, language: string): Promise<string | null> {
        await this.initialize();
        const lang = await this.loadLanguage(language);
        if (!lang) return null;
        const parser = await this.pool.acquire(lang, language);
        try {
            return safeParse(parser, code, (tree) => {
                const comments: string[] = [];
                this.collectComments(tree.rootNode, code, comments, 0);
                return comments.join("\n");
            });
        } finally {
            this.pool.release(language, parser);
        }
    }

    /**
     * Python: every name `Any` (typing.Any, t.Any, a bare Any) outside import
     * statements, in source order, for the differential no-new-Any check
     * (any-guard.ts, audit 2026-12-04 M1). Strings, comments and the builtin
     * `any()` are not names `Any`. null when the grammar is unavailable.
     */
    async findPythonAnyReferences(code: string): Promise<AnyReference[] | null> {
        await this.initialize();
        const lang = await this.loadLanguage("python");
        if (!lang) return null;
        const parser = await this.pool.acquire(lang, "python");
        try {
            return safeParse(parser, code, (tree) => {
                const lines = code.split(/\r?\n/);
                const found: AnyReference[] = [];
                const visit = (node: Parser.SyntaxNode, depth: number, scope: string): void => {
                    if (depth > 500 || PYTHON_IMPORT_NODE_TYPES.has(node.type)) return;
                    if (node.type === "function_definition" || node.type === "class_definition") {
                        scope += "/" + node.childForFieldName("name")?.text;
                    } else if (node.type === "assignment") {
                        const target = node.childForFieldName("left");
                        if (target?.type === "identifier") scope += "/" + target.text;
                    }
                    if (node.type === "identifier") {
                        if (code.slice(node.startIndex, node.endIndex) === "Any") {
                            const { row, column } = node.startPosition;
                            found.push({ line: row + 1, column: column + 1, lineText: (lines[row] ?? "").trim(), scope });
                        }
                        return;
                    }
                    for (let i = 0; i < node.childCount; i++) {
                        const child = node.child(i);
                        if (child) visit(child, depth + 1, scope);
                    }
                };
                visit(tree.rootNode, 0, "");
                return found;
            });
        } finally {
            this.pool.release("python", parser);
        }
    }

    // ─── Tree Walking ──────────────────────────────────────────────

    private collectComments(
        node: Parser.SyntaxNode,
        code: string,
        out: string[],
        depth: number = 0,
    ): void {
        if (depth > 500) return;
        if (COMMENT_NODE_TYPES.has(node.type)) {
            out.push(code.slice(node.startIndex, node.endIndex));
            return;
        }
        for (let i = 0; i < node.childCount; i++) {
            const child = node.child(i);
            if (child) this.collectComments(child, code, out, depth + 1);
        }
    }

    /**
     * Python: a compound statement whose body is not indented (`def f():`
     * followed by a line on the same column) is "expected an indented block" for
     * Python, but tree-sitter-python parses it as an EMPTY block and reports no
     * error — the code passed Layer 1 and, without a Python LSP, reached disk.
     * No valid Python has an empty block (it needs at least `pass`).
     */
    private findEmptyPythonBlocks(tree: Parser.Tree, lang: Parser.Language, code: string): AstError[] {
        let captures: Parser.QueryCapture[];
        try {
            this.pythonBlockQuery ??= lang.query("(block) @b");
            captures = this.pythonBlockQuery.captures(tree.rootNode);
        } catch {
            return []; // grammar without a `block` node: nothing to check
        }
        const errors: AstError[] = [];
        let lines: string[] | undefined;
        for (const { node } of captures) {
            if (node.startIndex !== node.endIndex) continue;
            lines ??= code.split("\n");
            const row = node.startPosition.row;
            errors.push({
                line: row + 1,
                column: node.startPosition.column + 1,
                nodeType: "MISSING(indented block)",
                context: lines[row] ?? "",
            });
        }
        return errors;
    }

    /**
     * Recursively walk the AST looking for ERROR and MISSING nodes.
     *
     * Uses hasError to skip clean subtrees (optimization for large files).
     * Does not descend into ERROR nodes (their children are unparsed tokens).
     */
    private walkForErrors(
        node: Parser.SyntaxNode,
        lines: string[],
        errors: AstError[],
        depth: number = 0,
        walk: { truncated: boolean } = { truncated: false },
    ): void {
        // M-09: Guard against stack overflow on deeply nested ASTs
        if (depth > 500) {
            if (node.hasError) walk.truncated = true;
            return;
        }

        if (node.type === "ERROR" || node.isMissing) {
            const line = node.startPosition.row + 1;
            const column = node.startPosition.column + 1;
            const lineText = line <= lines.length ? lines[line - 1] : "";

            errors.push({
                line,
                column,
                nodeType: node.isMissing
                    ? `MISSING(${node.type})`
                    : "ERROR",
                context: lineText,
            });
            return; // don't descend into error nodes
        }

        // Optimization: skip subtrees with no errors
        if (!node.hasError) return;

        for (let i = 0; i < node.childCount; i++) {
            const child = node.child(i);
            if (child) {
                this.walkForErrors(child, lines, errors, depth + 1, walk);
            }
        }
    }

    // ─── Suggestion Generation ─────────────────────────────────────

    /**
     * Generate human-readable fix suggestions from error nodes.
     *
     * Combines error location, context line, and heuristic hints
     * to help Claude understand exactly what went wrong.
     */
    private generateSuggestion(errors: AstError[]): string {
        const parts: string[] = [];

        for (const error of errors) {
            let detail = `Syntax error at line ${error.line}, column ${error.column}`;

            // MISSING nodes tell us what was expected
            if (error.nodeType.startsWith("MISSING")) {
                const missing =
                    error.nodeType.match(/MISSING\((.+)\)/)?.[1] || "token";
                detail += `: missing ${missing}`;
            }

            // Show the offending line
            const contextLine = error.context.split("\n")[0];
            if (contextLine.trim()) {
                detail += `. The line reads: '${contextLine.trim()}'`;
            }

            // Heuristic hints for common mistakes
            const ctx = contextLine;
            if (ctx.match(/=\s*[;,\]})]/) || ctx.match(/=\s*$/)) {
                detail += ". Likely missing a value after '='";
            } else if (
                (ctx.match(/\{/) && !ctx.match(/\}/)) ||
                error.nodeType === "MISSING(})"
            ) {
                detail += ". Possible unclosed brace '{'";
            } else if (
                (ctx.match(/\(/) && !ctx.match(/\)/)) ||
                error.nodeType === "MISSING())"
            ) {
                detail += ". Possible unclosed parenthesis '('";
            } else if (
                (ctx.match(/\[/) && !ctx.match(/\]/)) ||
                error.nodeType === "MISSING(])"
            ) {
                detail += ". Possible unclosed bracket '['";
            } else if (error.nodeType === "MISSING(;)") {
                detail += ". Add a semicolon ';'";
            }

            parts.push(detail);
        }

        return parts.join("\n");
    }
}
