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
import { safeParse, UNFINISHED } from "./utils/safe-parse.js";
import { rustSyntaxErrors } from "./utils/rust-syntax.js";
import { MIXED_TABS, pythonIndentationErrors } from "./utils/python-indentation.js";
import { balancedCss, isFlowSource, scriptSyntaxErrors } from "./utils/syntax-second-opinion.js";
import { ParserPool } from "./parser-pool.js";
import { registerTestResource } from "./utils/test-resource-registry.js";
import type { AnyReference } from "./utils/any-guard.js";

// ─── Types ───────────────────────────────────────────────────────────

export interface AstError {
    /** 1-indexed line number. */
    line: number;
    /** 1-indexed column number. */
    column: number;
    /** Node type: "ERROR", "MISSING(<expected>)" or "UNEXPECTED(<what>)". */
    nodeType: string;
    /** The source line containing the error. */
    context: string;
    /** The lines from this one to its own tell it, whatever the others say. */
    since?: number;
}

/** An error in one line: what is wrong, when the parser says it, and what the line reads. */
export function errorText({ nodeType, context }: AstError): string {
    const what = /^(MISSING|UNEXPECTED)\((.+)\)$/.exec(nodeType), line = context.split("\n")[0].trim();
    return `${what ? `${what[1].toLowerCase()} ${what[2]}: ` : ""}${line.length > 200 ? `${line.slice(0, 200)}…` : line}`;
}

/**
 * Whether an error was in the text before an edit, where another one hid it: neither the lines that tell it changed, nor
 * only those above them. It needs all its lines before the first that changes, or after the last.
 */
function hiddenBefore(original: string, code: string): (error: AstError) => boolean {
    const old = original.split("\n"), now = code.split("\n"), shorter = Math.min(old.length, now.length);
    let head = 0, tail = 0;
    while (head < shorter && old[head] === now[head]) head++;
    while (tail < shorter - head && old[old.length - 1 - tail] === now[now.length - 1 - tail]) tail++;
    return ({ since, line }) => since !== undefined && (line <= head || since > now.length - tail);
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

/** Bind the names used in Python type expressions, without treating imports themselves as uses. */
type PythonBindings = Map<string, string>;
const pythonTyping = (name: string): boolean => name === "typing" || name === "typing_extensions";

// Keep the map copied into each nested scope proportional to typing imports, not file size.
function shadowPythonName(bindings: PythonBindings, name: string): void {
    if (bindings.has(name) || pythonTyping(name) || /^(?:Any|Annotated|Literal|cast)$/.test(name)) bindings.set(name, "");
}

function bindPythonImports(node: Parser.SyntaxNode, bindings: PythonBindings): void {
    const module = node.childForFieldName("module_name");
    for (const child of node.namedChildren) {
        if (child.id === module?.id || (child.type !== "dotted_name" && child.type !== "aliased_import")) continue;
        const name = child.childForFieldName("name")?.text ?? child.text;
        const local = child.childForFieldName("alias")?.text ?? name.split(".")[0];
        const imported = module ? pythonTyping(module.text) : pythonTyping(name);
        if (imported) bindings.set(local, name);
        else shadowPythonName(bindings, local);
    }
}

/** A name from typing, optionally qualified or aliased. A local binding shadows a typing name. */
function pythonTypingName(node: Parser.SyntaxNode | null, bindings: PythonBindings): string {
    if (node?.type === "identifier") return bindings.get(node.text) ?? node.text;
    if (node?.type !== "attribute") return "";
    const object = node.childForFieldName("object");
    return object && pythonTyping(bindings.get(object.text) ?? object.text)
        ? node.childForFieldName("attribute")?.text ?? "" : "";
}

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
        let after = found.errors, had = (await this.confirmedErrors(original, language)).errors;
        if (had.length > 0 && language === "javascript" && isFlowSource(code)) {
            // Flow's parsers stop at the first error, so what they say of a file that had one does not tell what the
            // edit adds. TypeScript lists them all.
            const [now, then] = [code, original].map(text => scriptSyntaxErrors(text, language, false));
            if (now && then) [after, had] = [now, then];
        }
        const key = (e: AstError) => e.nodeType === MIXED_TABS ? e.nodeType : `${e.nodeType}\n${e.context.trim()}`;
        const before = new Map<string, number>(), hidden = hiddenBefore(original, code);
        for (const e of had) before.set(key(e), (before.get(key(e)) ?? 0) + 1);
        const errors = after.filter(e => {
            const left = before.get(key(e)) ?? 0;
            if (left > 0 && e.nodeType !== MIXED_TABS) before.set(key(e), left - 1);
            return left === 0 && !(had.length > 0 && hidden(e));
        });
        return errors.length === 0 ? { valid: true, errors: [], suggestion: "" }
            : { valid: false, errors, suggestion: this.generateSuggestion(errors) };
    }

    /** The tree's errors, when a second reading of the language agrees that they are errors. */
    private async confirmedErrors(code: string, language: string, original?: string): Promise<ValidationResult> {
        const found = await this.treeErrors(code, language, original);
        // The grammar has no Flow types: it takes some broken ones for something else and sees no error.
        if (found.valid && !(language === "javascript" && isFlowSource(code))) return found;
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
                const blockErrors = (located: boolean) => language === "python" ? this.findPythonBlockErrors(tree, lang, code, located) : [];

                // Quick check: if no errors in the entire tree, skip the walk
                if (!tree.rootNode.hasError) {
                    const errors = blockErrors(false);
                    return errors.length === 0
                        ? { valid: true, errors: [], suggestion: "" }
                        : { valid: false, errors, suggestion: this.generateSuggestion(errors) };
                }

                const lines = code.split("\n");
                const errors: AstError[] = [];
                const walk = { truncated: false };
                this.walkForErrors(tree.rootNode, lines, errors, 0, walk);
                errors.unshift(...blockErrors(errors.length > 0 || walk.truncated));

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
            }) ?? { valid: false, errors: [{ line: 1, column: 1, nodeType: "ERROR", context: UNFINISHED }], suggestion: "" };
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
     * Python typing.Any, including its imported aliases and forward annotations.
     * Compare uses within each declaration. Ordinary string values, import statements
     * and metadata such as Literal["Any"] are not references to the type.
     */
    async findPythonAnyReferences(code: string): Promise<AnyReference[] | null> {
        if (!code.includes("Any")) return [];
        await this.initialize();
        const lang = await this.loadLanguage("python");
        if (!lang) return null;
        const parser = await this.pool.acquire(lang, "python");
        try {
            return safeParse(parser, code, (tree) => {
                const lines = code.split(/\r?\n/);
                const found: AnyReference[] = [];
                const visit = (node: Parser.SyntaxNode, depth: number, scope: string, bindings: PythonBindings,
                    inType = false, forward?: Parser.Point): void => {
                    if (depth > 500) return;
                    if (PYTHON_IMPORT_NODE_TYPES.has(node.type)) return bindPythonImports(node, bindings);
                    if (node.type === "identifier" || node.type === "attribute") {
                        // Keep visiting the receiver of e.g. cast(A, value).field, never treat .A as an alias.
                        const receiver = node.type === "attribute" ? node.childForFieldName("object") : null;
                        if (receiver && receiver.type !== "identifier") visit(receiver, depth + 1, scope, bindings, inType, forward);
                        if ((inType || node.type === "attribute" || node.text === "Any")
                            && pythonTypingName(node, bindings) === "Any") {
                            const pos = (node.childForFieldName("attribute") ?? node).startPosition;
                            const row = forward?.row ?? pos.row;
                            const column = (forward?.column ?? 0) + pos.column;
                            found.push({ line: row + 1, column: column + 1, lineText: (lines[row] ?? "").trim(), scope });
                        }
                        return;
                    }
                    if (node.type === "string") {
                        // Reuse the grammar for e.g. "dict[str, t.Any]". No evaluation or escape decoding.
                        if (!inType || forward) return;
                        const part = node.namedChildren.find(c => c.type === "string_content");
                        if (!part || part.startPosition.row !== part.endPosition.row) return;
                        const prefix = "_: ";
                        safeParse(parser, prefix + part.text, parsed => {
                            const annotation = parsed.rootNode.firstNamedChild?.firstNamedChild?.childForFieldName("type");
                            if (annotation && !parsed.rootNode.hasError) visit(annotation, depth + 1, scope, bindings, true,
                                { row: part.startPosition.row, column: part.startPosition.column - prefix.length });
                        });
                        return;
                    }
                    if (node.type === "function_definition" || node.type === "class_definition") {
                        const name = node.childForFieldName("name");
                        const local = new Map(bindings);
                        if (name) {
                            scope += "/" + name.text;
                            shadowPythonName(local, name.text);
                        }
                        for (const param of node.childForFieldName("parameters")?.namedChildren ?? []) {
                            const id = param.type === "identifier" ? param : param.firstNamedChild;
                            if (id?.type === "identifier") shadowPythonName(local, id.text);
                        }
                        for (const child of node.namedChildren) {
                            if (child.id !== name?.id) visit(child, depth + 1, scope, child.type === "block" ? local : bindings);
                        }
                        if (name) shadowPythonName(bindings, name.text);
                        return;
                    }
                    if (node.type === "typed_parameter" || node.type === "typed_default_parameter") {
                        const id = node.firstNamedChild;
                        if (id?.type === "identifier") scope += "/parameter:" + id.text;
                    }
                    if (node.type === "assignment") {
                        const left = node.childForFieldName("left");
                        if (left?.type === "identifier") {
                            scope += "/" + left.text;
                            for (const child of node.namedChildren) {
                                if (child.id !== left.id) visit(child, depth + 1, scope, bindings, child.type === "identifier");
                            }
                            shadowPythonName(bindings, left.text);
                            return;
                        }
                    }
                    if (node.type === "generic_type" || node.type === "subscript") {
                        const kind = pythonTypingName(node.firstNamedChild, bindings);
                        if (kind === "Literal") return;
                        if (kind === "Annotated") {
                            const arg = node.type === "generic_type" ? node.namedChild(1)?.firstNamedChild : node.namedChild(1);
                            if (arg) visit(arg, depth + 1, scope, bindings, true, forward);
                            return;
                        }
                    }
                    const cast = node.type === "argument_list" && pythonTypingName(node.parent?.firstNamedChild ?? null, bindings) === "cast";
                    for (let i = 0; i < node.namedChildCount; i++) {
                        const child = node.namedChild(i);
                        if (!child) continue;
                        if (i === 0 && child.type === "identifier" && /^(?:typed_parameter|typed_default_parameter|default_parameter|keyword_argument)$/.test(node.type)) continue;
                        if (node.type === "parameters" && child.type === "identifier") continue;
                        const typeArg = node.type === "subscript" && i > 0 && child.type === "identifier";
                        visit(child, depth + 1, scope, bindings, inType || node.type === "type" || typeArg || (cast && i === 0), forward);
                    }
                };
                visit(tree.rootNode, 0, "", new Map());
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
     * No valid Python has an empty block (it needs at least `pass`). Lines at a
     * level of their own are not an error for it either (python-indentation.ts).
     * `located`: the tree has errors with a place of their own.
     */
    private findPythonBlockErrors(tree: Parser.Tree, lang: Parser.Language, code: string, located: boolean): AstError[] {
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
        return [...errors, ...pythonIndentationErrors(tree.rootNode, code, located)];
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
        const LISTED = 10;

        for (const error of errors.slice(0, LISTED)) {
            let detail = `Syntax error at line ${error.line}, column ${error.column}`;
            const unexpected = error.nodeType.match(/^UNEXPECTED\((.+)\)$/)?.[1];
            if (unexpected) {
                parts.push(`${detail}: unexpected ${unexpected}. The line reads: '${error.context.trim()}'`);
                continue;
            }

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

        if (errors.length > LISTED) parts.push(`... and ${errors.length - LISTED} more.`);
        return parts.join("\n");
    }
}
