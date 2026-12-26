/**
 * parser.ts - Universal AST parser for NREKI.
 *
 * Wraps web-tree-sitter to parse TypeScript, JavaScript, Python, Go,
 * web formats, Kotlin, Java, and C++ source files into semantic chunks.
 * Each chunk is an AST node (class, function, method, interface)
 * compressed into shorthand notation.
 *
 * Shorthand format: `[type] signature { /* TG:L42-L67 *​/ }`
 * This preserves structure while stripping implementation - ~18% savings.
 */

import Parser from "web-tree-sitter";
import path from "path";
import { fileURLToPath } from "url";
import { safeParse } from "./utils/safe-parse.js";
import { logger } from "./utils/logger.js";
import { extractTypeIO } from "./utils/type-extractor.js";
import { registerTestResource } from "./utils/test-resource-registry.js";
import { detectHeaderLanguage } from "./utils/header-router.js";
import { normalizeRust2024, rustCharLiteralClose, rustRawStringClose } from "./utils/rust-lexer.js";
import { messageOf } from "./utils/errors.js";
import { present } from "./utils/present.js";

// ─── Types ───────────────────────────────────────────────────────────

export interface ParsedChunk {
    /** Shorthand AST signature (compressed). */
    shorthand: string;
    /** Full raw source code of the node. */
    rawCode: string;
    /** AST node type: class, func, method, interface, etc. */
    nodeType: string;
    /** 1-indexed start line in the source file. */
    startLine: number;
    /** 1-indexed end line in the source file. */
    endLine: number;
    /** Absolute byte offset of the node start in the source file. */
    startIndex: number;
    /** Absolute byte offset of the node end in the source file. */
    endIndex: number;
    /** Symbol name extracted directly from AST name captures. */
    symbolName: string;
    /** Exact CSS selector, including enclosing conditional rules when present. */
    cssName?: string;
    /** Selector-list members and class/ID tokens for read-only focus lookup. */
    cssFocusNames?: string[];
    /** Alternate names sharing this exact source range. */
    aliases?: string[];
    /** Offset of the def after its decorators; overloads also identify the next sibling statement. */
    decoratedFunction?: { definitionOffset: number; nextOverloadSibling?: number };
    /** Only this callable may be patched within a shared assignment or declaration. */
    sharedCallable?: { start: number; end: number };
    /**
     * Type names consumed by this symbol (parameter types).
     * Populated only when nodeType is "func" or "method".
     * Undefined for class, interface, var_decl, CSS rules, HTML
     * elements, JSON pairs, and other non-callable nodes.
     * Heuristic regex-based extraction; not oracle-grade.
     */
    consumes?: string[];
    /**
     * Type names produced by this symbol (return types).
     * Same population rules as `consumes`.
     */
    produces?: string[];
}

export interface ParseResult {
    /** File path that was parsed. */
    filePath: string;
    /** Extracted AST chunks. */
    chunks: ParsedChunk[];
    /** More query results may exist beyond the retained chunks. */
    truncated?: boolean;
    /** Total lines in the source file. */
    totalLines: number;
    /** Language that was detected. */
    language: string;
}

/** Supported language extensions. */
export type SupportedExtension =
    | ".ts"
    | ".tsx"
    | ".js"
    | ".jsx"
    | ".mjs"
    | ".cjs"
    | ".mts"
    | ".cts"
    | ".py"
    | ".pyi"
    | ".go"
    | ".rs"
    | ".css"
    | ".json"
    | ".html"
    | ".kt"
    | ".kts"
    | ".java"
    | ".cpp"
    | ".cc"
    | ".cxx"
    | ".hpp"
    | ".hh"
    | ".hxx"
    | ".c"
    | ".h";

function grammarExtension(ext: string): string {
    return ext === ".pyi" ? ".py" : ext;
}


// ─── Language Configuration ──────────────────────────────────────────

interface LanguageConfig {
    wasmFile: string;
    /** Tree-sitter S-expression query to capture semantic nodes. */
    query: string;
}

const KOTLIN_QUERY = `
      (function_declaration (simple_identifier) @func_name) @func
      (class_declaration (type_identifier) @class_name) @class
      (object_declaration (type_identifier) @class_name) @class
    `;

const JAVA_QUERY = `
      (class_declaration name: (identifier) @class_name) @class
      (interface_declaration name: (identifier) @iface_name) @interface
      (enum_declaration name: (identifier) @class_name) @class
      (record_declaration name: (identifier) @class_name) @class
      (method_declaration name: (identifier) @method_name) @method
      (constructor_declaration name: (identifier) @method_name) @method
    `;

const CPP_QUERY = `
      (function_definition declarator: (function_declarator declarator: (identifier) @func_name)) @func
      (function_definition declarator: (function_declarator declarator: (field_identifier) @method_name)) @method
      (function_definition declarator: (function_declarator declarator: (qualified_identifier name: (identifier) @func_name))) @func
      (function_definition declarator: (pointer_declarator declarator: (function_declarator declarator: (identifier) @func_name))) @func
      (class_specifier name: (type_identifier) @class_name) @class
      (struct_specifier name: (type_identifier) @class_name) @class
      (union_specifier name: (type_identifier) @class_name) @class
      (namespace_definition name: (namespace_identifier) @class_name) @class
    `;

// Furia 42 Adicional 1: pointer_declarator nesting variants.
// C functions returning pointers nest function_declarator inside
// pointer_declarator. Without these variants, char *strdup(...),
// int **matrix_alloc(...), FILE *fopen(...) are invisible to
// symbolName extraction.
//
// Forward declarations (without body) use bare function_declarator
// not wrapped in function_definition — critical for header parsing.
const C_QUERY = `
  (function_definition declarator: (function_declarator declarator: (identifier) @func_name)) @func
  (function_definition declarator: (pointer_declarator declarator: (function_declarator declarator: (identifier) @func_name))) @func
  (function_definition declarator: (pointer_declarator declarator: (pointer_declarator declarator: (function_declarator declarator: (identifier) @func_name)))) @func
  (function_declarator declarator: (identifier) @fwd_func_name) @fwd_func
  (function_declarator declarator: (pointer_declarator declarator: (identifier) @fwd_func_name)) @fwd_func
  (struct_specifier name: (type_identifier) @class_name) @class
  (union_specifier name: (type_identifier) @class_name) @class
  (enum_specifier name: (type_identifier) @class_name) @class
  (type_definition declarator: (type_identifier) @type_name) @type
  (type_definition type: (struct_specifier name: (type_identifier) @struct_typedef_name) declarator: (type_identifier) @type_name) @type
  (type_definition type: (enum_specifier name: (type_identifier) @enum_typedef_name) declarator: (type_identifier) @type_name) @type
  (type_definition declarator: (function_declarator declarator: (parenthesized_declarator (pointer_declarator declarator: (type_identifier) @type_name)))) @type
`;

const JS_CALLABLE_QUERY = `
    (program (expression_statement (assignment_expression
      left: [(member_expression) (subscript_expression)]
      right: [(function_expression) (generator_function) (arrow_function) (assignment_expression)])) @js_member_func)
    (program (variable_declaration (variable_declarator
      name: (identifier) value: [(function_expression) (generator_function) (arrow_function)]) @js_var_func))
    (program (export_statement declaration: (variable_declaration (variable_declarator
      name: (identifier) value: [(function_expression) (generator_function) (arrow_function)]) @js_var_func)))
    (program (expression_statement (call_expression function: (identifier) @_getter_name
      arguments: (arguments . (_) . (string) . [(function_expression) (arrow_function)] .))) @js_getter_func
      (#eq? @_getter_name "defineGetter"))
`;

const TYPESCRIPT_QUERY = `
      (class_declaration name: (type_identifier) @class_name) @class
      (abstract_class_declaration name: (type_identifier) @class_name) @class
      (function_declaration name: (identifier) @func_name) @func
      (method_definition name: (property_identifier) @method_name) @method
      (interface_declaration name: (type_identifier) @iface_name) @interface
      (enum_declaration name: (identifier) @type_name) @type_decl
      (type_alias_declaration name: (type_identifier) @type_name) @type_alias
      (export_statement declaration: (function_declaration name: (identifier) @exp_func_name)) @export_func
      (export_statement declaration: (class_declaration name: (type_identifier) @exp_class_name)) @export_class
      (lexical_declaration (variable_declarator name: (identifier) @var_name value: [(arrow_function) (function_expression)])) @arrow_func
      (export_statement declaration: (lexical_declaration (variable_declarator name: (identifier) @exp_var_name value: [(arrow_function) (function_expression)]))) @export_arrow_func
      (lexical_declaration (variable_declarator name: (identifier) @var_name)) @var_decl
      (export_statement declaration: (lexical_declaration (variable_declarator name: (identifier) @exp_var_name))) @export_var_decl
    `;

const LANGUAGE_CONFIGS: Record<string, LanguageConfig> = {
    ".rs": {
        wasmFile: "tree-sitter-rust.wasm",
        query: `
            (function_item name: (identifier) @func_name) @func
            (function_signature_item name: (identifier) @func_name) @func
            (struct_item name: (type_identifier) @class_name) @class
            (enum_item name: (type_identifier) @enum_name) @enum
            (trait_item name: (type_identifier) @interface_name) @interface
            (impl_item) @impl
            (mod_item name: (identifier) @module_name) @module
            (type_item name: (type_identifier) @type_name) @type_alias
            (const_item name: (identifier) @var_name) @var
            (static_item name: (identifier) @var_name) @var
            (macro_definition name: (identifier) @macro_name) @macro
        `,
    },
    ".ts": {
        wasmFile: "tree-sitter-typescript.wasm",
        query: TYPESCRIPT_QUERY,
    },
    ".tsx": {
        wasmFile: "tree-sitter-tsx.wasm",
        query: TYPESCRIPT_QUERY,
    },
    ".js": {
        wasmFile: "tree-sitter-javascript.wasm",
        query: `
      (class_declaration name: (identifier) @class_name) @class
      (function_declaration name: (identifier) @func_name) @func
      (method_definition name: (property_identifier) @method_name) @method
      (export_statement declaration: (function_declaration name: (identifier) @exp_func_name)) @export_func
      (lexical_declaration (variable_declarator name: (identifier) @var_name value: [(arrow_function) (function_expression)])) @arrow_func
      (export_statement declaration: (lexical_declaration (variable_declarator name: (identifier) @exp_var_name value: [(arrow_function) (function_expression)]))) @export_arrow_func
      (lexical_declaration (variable_declarator name: (identifier) @var_name)) @var_decl
      (export_statement declaration: (lexical_declaration (variable_declarator name: (identifier) @exp_var_name))) @export_var_decl
    `,
    },
    ".jsx": {
        wasmFile: "tree-sitter-javascript.wasm",
        query: `
      (class_declaration name: (identifier) @class_name) @class
      (function_declaration name: (identifier) @func_name) @func
      (method_definition name: (property_identifier) @method_name) @method
      (export_statement declaration: (function_declaration name: (identifier) @exp_func_name)) @export_func
      (lexical_declaration (variable_declarator name: (identifier) @var_name value: [(arrow_function) (function_expression)])) @arrow_func
      (export_statement declaration: (lexical_declaration (variable_declarator name: (identifier) @exp_var_name value: [(arrow_function) (function_expression)]))) @export_arrow_func
      (lexical_declaration (variable_declarator name: (identifier) @var_name)) @var_decl
      (export_statement declaration: (lexical_declaration (variable_declarator name: (identifier) @exp_var_name))) @export_var_decl
    `,
    },
    ".py": {
        wasmFile: "tree-sitter-python.wasm",
        query: `
      (class_definition name: (identifier) @class_name) @class
      (function_definition name: (identifier) @func_name) @func
      (type_alias_statement (type (identifier) @type_name)) @type_alias
      (expression_statement (assignment left: (identifier) @var_name type: (type))) @var_decl
    `,
    },
    ".go": {
        wasmFile: "tree-sitter-go.wasm",
        query: `
      (function_declaration name: (identifier) @func_name) @func
      (method_declaration name: (field_identifier) @method_name) @method
      (type_declaration (type_spec name: (type_identifier) @type_name)) @type_decl
    `,
    },
    // Modern TS/JS module extensions — alias to their base configs.
    // Queries inlined (copy-paste) to avoid TDZ from self-referencing
    // LANGUAGE_CONFIGS inside its own initializer.
    ".mts": {
        wasmFile: "tree-sitter-typescript.wasm",
        query: TYPESCRIPT_QUERY,
    },
    ".cts": {
        wasmFile: "tree-sitter-typescript.wasm",
        query: TYPESCRIPT_QUERY,
    },
    ".mjs": {
        wasmFile: "tree-sitter-javascript.wasm",
        query: `
      (class_declaration name: (identifier) @class_name) @class
      (function_declaration name: (identifier) @func_name) @func
      (method_definition name: (property_identifier) @method_name) @method
      (export_statement declaration: (function_declaration name: (identifier) @exp_func_name)) @export_func
      (lexical_declaration (variable_declarator name: (identifier) @var_name value: [(arrow_function) (function_expression)])) @arrow_func
      (export_statement declaration: (lexical_declaration (variable_declarator name: (identifier) @exp_var_name value: [(arrow_function) (function_expression)]))) @export_arrow_func
      (lexical_declaration (variable_declarator name: (identifier) @var_name)) @var_decl
      (export_statement declaration: (lexical_declaration (variable_declarator name: (identifier) @exp_var_name))) @export_var_decl
    `,
    },
    ".cjs": {
        wasmFile: "tree-sitter-javascript.wasm",
        query: `
      (class_declaration name: (identifier) @class_name) @class
      (function_declaration name: (identifier) @func_name) @func
      (method_definition name: (property_identifier) @method_name) @method
      (export_statement declaration: (function_declaration name: (identifier) @exp_func_name)) @export_func
      (lexical_declaration (variable_declarator name: (identifier) @var_name value: [(arrow_function) (function_expression)])) @arrow_func
      (export_statement declaration: (lexical_declaration (variable_declarator name: (identifier) @exp_var_name value: [(arrow_function) (function_expression)]))) @export_arrow_func
      (lexical_declaration (variable_declarator name: (identifier) @var_name)) @var_decl
      (export_statement declaration: (lexical_declaration (variable_declarator name: (identifier) @exp_var_name))) @export_var_decl
    `,
    },
    ".css": {
        wasmFile: "tree-sitter-css.wasm",
        query: `
          (rule_set (selectors) @symbol_name) @class
          (keyframes_statement (keyframes_name) @symbol_name) @class
          (media_statement (feature_query) @symbol_name) @class
          (import_statement (string_value) @symbol_name) @class
          (at_rule (at_keyword) @symbol_name) @class
        `,
    },
    ".json": {
        wasmFile: "tree-sitter-json.wasm",
        query: `(document (object (pair key: (string) @symbol_name) @class))`,
    },
    ".html": {
        wasmFile: "tree-sitter-html.wasm",
        query: `
          (element
            (start_tag
              (attribute
                (attribute_name) @attr_name
                [(quoted_attribute_value (attribute_value) @symbol_name)
                 (attribute_value) @symbol_name]
              )
            )
          ) @element
          (element
            (start_tag
              (tag_name) @landmark_tag
            )
          ) @landmark
        `,
    },
    ".htm": {
        wasmFile: "tree-sitter-html.wasm",
        query: `
          (element
            (start_tag
              (attribute
                (attribute_name) @attr_name
                [(quoted_attribute_value (attribute_value) @symbol_name)
                 (attribute_value) @symbol_name]
              )
            )
          ) @element
          (element
            (start_tag
              (tag_name) @landmark_tag
            )
          ) @landmark
        `,
    },
    // Kotlin (v11.0.x activation)
    // Grammar: fwcd/tree-sitter-kotlin@0.3.1 (bundled via tree-sitter-wasms).
    // Empirical node names: function_declaration uses simple_identifier;
    // class_declaration and object_declaration use type_identifier.
    ".kt": {
        wasmFile: "tree-sitter-kotlin.wasm",
        query: KOTLIN_QUERY,
    },
    ".kts": {
        wasmFile: "tree-sitter-kotlin.wasm",
        query: KOTLIN_QUERY,
    },

    // Java (v11.0.x activation)
    // Grammar: tree-sitter-java@0.20.2; record_declaration supported.
    // method_declaration captures class and interface methods intentionally.
    ".java": {
        wasmFile: "tree-sitter-java.wasm",
        query: JAVA_QUERY,
    },

    // C++ (v11.0.x activation)
    // Grammar: tree-sitter-cpp@0.20.4. .h is excluded by default because it
    // is ambiguous between C and C++; projects can opt in via config.extensions.
    ".cpp": {
        wasmFile: "tree-sitter-cpp.wasm",
        query: CPP_QUERY,
    },
    ".cc": {
        wasmFile: "tree-sitter-cpp.wasm",
        query: CPP_QUERY,
    },
    ".cxx": {
        wasmFile: "tree-sitter-cpp.wasm",
        query: CPP_QUERY,
    },
    ".hpp": {
        wasmFile: "tree-sitter-cpp.wasm",
        query: CPP_QUERY,
    },
    ".hh": {
        wasmFile: "tree-sitter-cpp.wasm",
        query: CPP_QUERY,
    },
    ".hxx": {
        wasmFile: "tree-sitter-cpp.wasm",
        query: CPP_QUERY,
    },

    // C (v11.0.1 activation)
    // Grammar: tree-sitter-c@0.20.7 (bundled via tree-sitter-wasms@0.1.13).
    // C_QUERY covers function definitions (incl. pointer-returning),
    // forward declarations, struct/union/enum, and typedef.
    ".c": {
        wasmFile: "tree-sitter-c.wasm",
        query: C_QUERY,
    },

    // Headers .h — routed dynamically by header-router.ts at parse time.
    // Default grammar is C (smaller WASM at 792 KB vs 4.6 MB for C++).
    // Headers containing C++ markers (template, namespace, class,
    // #ifdef __cplusplus, extern "C", public:/private:/protected:,
    // ::, using namespace) dispatch to C++ grammar instead.
    // languageCache keyed by ext+wasm to allow per-file routing.
    ".h": {
        wasmFile: "tree-sitter-c.wasm",
        query: C_QUERY,
    },
};

/** The concrete receiver of an impl, stripping generic parameters and module prefixes. */
function rustTypeName(node: Parser.SyntaxNode | null): string {
    if (!node) return "";
    const inner = node.childForFieldName("name") ?? node.childForFieldName("type");
    return inner ? rustTypeName(inner) : node.text;
}

interface JsTarget {
    full: string;
    member: string;
}

function jsMember(owner: string, member: string): JsTarget {
    const suffix = /^[\p{ID_Start}_$][\p{ID_Continue}$]*$/u.test(member)
        ? "." + member : "[" + JSON.stringify(member) + "]";
    return { full: owner + suffix, member };
}

function jsString(node: Parser.SyntaxNode | null): string | null {
    if (node?.type !== "string" || node.namedChildren.some(c => c.type !== "string_fragment")) return null;
    return node.text.slice(1, -1);
}

function jsTarget(node: Parser.SyntaxNode | null): JsTarget | null {
    if (node?.type === "identifier") return { full: node.text, member: node.text };
    if (node?.type !== "member_expression" && node?.type !== "subscript_expression") return null;
    if (node.childForFieldName("optional_chain")) return null;
    const owner = jsTarget(node.childForFieldName("object"));
    const member = node.type === "member_expression"
        ? node.childForFieldName("property")?.text
        : jsString(node.childForFieldName("index"));
    return owner && member ? jsMember(owner.full, member) : null;
}

function jsCallableSymbol(capture: string, node: Parser.SyntaxNode):
    (Pick<ParsedChunk, "symbolName" | "aliases" | "sharedCallable"> & { node: Parser.SyntaxNode }) | null {
    if (capture === "js_var_func") {
        const symbolName = node.childForFieldName("name")?.text, value = node.childForFieldName("value"), declaration = node.parent;
        if (symbolName === undefined || !value || !declaration) return null; // the query asks for the three
        if (declaration.namedChildren.filter(c => c.type === "variable_declarator").length === 1) {
            const statement = declaration.parent?.type === "export_statement" ? declaration.parent : declaration;
            return { node: statement, symbolName };
        }
        return { node, symbolName, sharedCallable: { start: value.startIndex - node.startIndex, end: value.endIndex - node.startIndex } };
    }
    if (capture === "js_getter_func") {
        const args = node.firstNamedChild?.childForFieldName("arguments")?.namedChildren.filter(c => c.type !== "comment");
        const owner = jsTarget(args?.[0] ?? null);
        const member = jsString(args?.[1] ?? null);
        return owner && member ? { node, symbolName: jsMember(owner.full, member).full, aliases: [member] } : null;
    }

    let value = node.firstNamedChild;
    const names: JsTarget[] = [];
    while (value?.type === "assignment_expression") {
        const target = jsTarget(value.childForFieldName("left"));
        if (!target) return null;
        names.push(target);
        value = value.childForFieldName("right");
    }
    if (!value || !["function_expression", "generator_function", "arrow_function"].includes(value.type) || names.length === 0) return null;
    const symbolName = names[0].full;
    const aliases = [...new Set(names.flatMap(n => [n.full, n.member]))].filter(name => name !== symbolName);
    const sharedCallable = names.length > 1
        ? { start: value.startIndex - node.startIndex, end: value.endIndex - node.startIndex } : undefined;
    return { node, symbolName, aliases, sharedCallable };
}

// ─── Parser ──────────────────────────────────────────────────────────

const NOT_STARTED = "The parser is used before initialize()";

export class ASTParser {
    /** Made by initialize(). */
    private parser: Parser | null = null;
    private languageCache = new Map<string, Parser.Language>();
    private loadGate: Promise<void> = Promise.resolve();
    private queryCache = new Map<string, Parser.Query>();
    private wasmDir: string;
    private initGate: Promise<void> | null = null;

    constructor(wasmDir?: string) {
        // Default: look for wasm/ relative to this file's directory
        const __dirname = path.dirname(fileURLToPath(import.meta.url));
        this.wasmDir = wasmDir ?? path.join(__dirname, "..", "wasm");
        registerTestResource(this);
    }

    /** Initialize the Tree-sitter WASM runtime. Must be called once. */
    async initialize(): Promise<void> {
        if (this.parser) return;
        if (!this.initGate) {
            this.initGate = Parser.init().then(() => {
                this.parser = new Parser();
            });
        }
        return this.initGate;
    }

    // ─── Language Loading ──────────────────────────────────────────

    /** Check if a file extension is supported. */
    isSupported(ext: string): boolean {
        return grammarExtension(ext) in LANGUAGE_CONFIGS;
    }

    /** Get supported file extensions. */
    getSupportedExtensions(): string[] {
        return [...Object.keys(LANGUAGE_CONFIGS), ".pyi"];
    }

    /** Load a Tree-sitter language grammar from WASM. A-08: Serializes concurrent loads.
     *  For .h headers, accepts optional wasmFile override for dynamic C/C++ routing. */
    private async loadLanguage(ext: string, overrideWasm?: string): Promise<Parser.Language | null> {
        const cacheKey = overrideWasm ? `${ext}:${overrideWasm}` : ext;

        const known = this.languageCache.get(cacheKey);
        if (known) return known;

        const load = this.loadGate.then(async () => {
            const loaded = this.languageCache.get(cacheKey);
            if (loaded) return loaded;

            const config = LANGUAGE_CONFIGS[ext];
            if (!config) return null;

            const wasmFile = overrideWasm ?? config.wasmFile;

            try {
                const wasmPath = path.join(this.wasmDir, wasmFile);
                const language = await Parser.Language.load(wasmPath);
                this.languageCache.set(cacheKey, language);
                return language;
            } catch (err) {
                logger.error(`Failed to load grammar for ${ext}: ${messageOf(err)}`);
                return null;
            }
        });

        this.loadGate = load.then(() => {}, () => {});
        return load;
    }

    /** Get or create a Tree-sitter query for a language.
     *  For .h headers routed to C++ grammar, overrideQuery swaps C_QUERY
     *  to CPP_QUERY so C++-specific patterns (class_specifier, namespace_definition)
     *  are active. Cache key disambiguates C vs C++ query variants. */
    private getQuery(ext: string, language: Parser.Language, overrideQuery?: string): Parser.Query | null {
        const cacheKey = overrideQuery ? `${ext}:cpp` : ext;

        const known = this.queryCache.get(cacheKey);
        if (known) return known;

        const config = LANGUAGE_CONFIGS[ext];
        if (!config) return null;

        const querySrc = overrideQuery ?? ([".js", ".cjs", ".mjs"].includes(ext) ? config.query + JS_CALLABLE_QUERY : config.query);

        try {
            const query = language.query(querySrc);
            this.queryCache.set(cacheKey, query);
            return query;
        } catch (err) {
            logger.error(`Failed to create query for ${ext}: ${messageOf(err)}`);
            return null;
        }
    }

    // ─── Parsing ───────────────────────────────────────────────────

    /**
     * Parse a source file into semantic AST chunks.
     *
     * Each chunk contains:
     * - shorthand: compressed signature (e.g., `[func] processFile(path: string) { /* TG:L12-L45 *​/ }`)
     * - rawCode: the full implementation
     * - nodeType: class, func, method, etc.
     * - startLine/endLine: location in the original file
     */
    async parse(filePath: string, content: string, purpose: "symbols" | "index" = "symbols"): Promise<ParseResult> {
        await this.initialize();

        const ext = grammarExtension(path.extname(filePath).toLowerCase());

        // ── Header routing (v11.0.1) ─────────────────────────────────────
        // .h files are ambiguous: C or C++. Detect C++ markers in the
        // first 50 lines of the file content. If any C++ marker is found,
        // route to tree-sitter-cpp.wasm; otherwise use the default
        // tree-sitter-c.wasm (smaller, faster load).
        let overrideWasm: string | undefined;
        let overrideQuery: string | undefined;
        if (ext === ".h") {
            const headerLang = detectHeaderLanguage(content);
            if (headerLang === "cpp") {
                overrideWasm = "tree-sitter-cpp.wasm";
                // Swap to CPP_QUERY for C++-specific patterns (class_specifier,
                // namespace_definition, qualified_identifier, etc.)
                overrideQuery = CPP_QUERY;
            }
            // else: stays C (default from LANGUAGE_CONFIGS[".h"])
        }

        const language = await this.loadLanguage(ext, overrideWasm);

        if (!language) {
            return {
                filePath,
                chunks: [],
                totalLines: content.split("\n").length,
                language: "unsupported",
            };
        }

        const parser = present(this.parser, NOT_STARTED);
        parser.setLanguage(language);
        const query = this.getQuery(ext, language, overrideQuery);

        if (!query) {
            return {
                filePath,
                chunks: [],
                totalLines: content.split("\n").length,
                language: ext.slice(1),
            };
        }

        let truncated = false;
        // Use safeParse to ensure tree.delete() is always called (FIX 2: WASM memory)
        const chunks = safeParse(parser, ext === ".rs" ? normalizeRust2024(content) : content, (tree) => {
            const matches = query.matches(tree.rootNode);
            truncated = query.didExceedMatchLimit();
            const result: ParsedChunk[] = [];
            const seen = new Set<string>(); // Deduplicate overlapping captures
            const rustTraitQualifiers = new Map<ParsedChunk, string>();

            for (const match of matches) {
                // Get the main capture (exclude _name suffix AND html attr_name)
                const mainCapture = match.captures.find(
                    (c) => !c.name.endsWith("_name") && c.name !== "attr_name"
                );
                if (!mainCapture) continue;

                // Extract symbol name (FIX CRIMEN 2: exclude attr_name which ends in _name)
                const nameCapture = match.captures.find(
                    (c) => c.name.endsWith("_name") && c.name !== "attr_name"
                );
                let symbolName = nameCapture ? nameCapture.node.text : "";
                const rustImpl = ext === ".rs" && mainCapture.node.type === "impl_item";
                const rustImplAliases: string[] = [];
                if (rustImpl) {
                    const typeNode = mainCapture.node.childForFieldName("type");
                    const owner = rustTypeName(typeNode);
                    const ownerFull = typeNode ? content.slice(typeNode.startIndex, typeNode.endIndex).replace(/\s+/g, " ").trim() : owner;
                    const trait = mainCapture.node.childForFieldName("trait");
                    symbolName = trait ? `impl ${rustTypeName(trait)} for ${owner}` : `impl ${owner}`;
                    if (trait) {
                        const traitFull = content.slice(trait.startIndex, trait.endIndex).replace(/\s+/g, " ").trim();
                        rustImplAliases.push(`impl ${traitFull} for ${owner}`, `impl ${traitFull} for ${ownerFull}`);
                    } else if (ownerFull && ownerFull !== owner) {
                        rustImplAliases.push(`impl ${ownerFull}`);
                    }
                }
                const rustParent = ext === ".rs" && mainCapture.node.parent?.type === "declaration_list"
                    ? mainCapture.node.parent.parent : null;
                const rustOwner = rustParent?.type === "impl_item" ? rustTypeName(rustParent.childForFieldName("type"))
                    : rustParent?.type === "trait_item" ? rustParent.childForFieldName("name")?.text : undefined;
                const rustImplTraitNode = rustParent?.type === "impl_item" ? rustParent.childForFieldName("trait") : null;
                const rustImplTraitText = rustImplTraitNode
                    ? content.slice(rustImplTraitNode.startIndex, rustImplTraitNode.endIndex).replace(/\s+/g, " ").trim()
                    : undefined;
                const isJsCallableCapture = mainCapture.name.startsWith("js_");
                const jsCallable = isJsCallableCapture ? jsCallableSymbol(mainCapture.name, mainCapture.node) : null;
                if (isJsCallableCapture && !jsCallable) continue;
                if (jsCallable) symbolName = jsCallable.symbolName;

                // HTML filter: chunk id/class elements plus semantic landmarks (<section>, <article>, <dialog>, etc.)
                const isHtmlExt = ext === ".html" || ext === ".htm";
                const htmlAliases = new Set<string>();
                let isHtmlLeafLandmark = false;
                if (isHtmlExt) {
                    const HTML_LANDMARKS = new Set(["section", "article", "dialog", "form", "nav", "header", "footer", "aside"]);
                    const startTag = mainCapture.node.firstNamedChild;
                    const tagName = startTag?.firstNamedChild?.text.toLowerCase() ?? "";
                    let idVal = "";
                    let classVal = "";
                    if (startTag) {
                        for (const attr of startTag.namedChildren) {
                            if (attr.type !== "attribute") continue;
                            const k = attr.firstNamedChild?.text.toLowerCase();
                            const v = (attr.namedChild(1)?.text ?? "").replace(/^["']|["']$/g, "").trim();
                            if (k === "id" && v && !idVal) idVal = v;
                            if (k === "class" && v && !classVal) classVal = v;
                        }
                    }
                    const classTokens = classVal.split(/\s+/).filter(Boolean);
                    const isLandmark = HTML_LANDMARKS.has(tagName);

                    if (mainCapture.name === "landmark") {
                        // Attributed id/class elements are already handled by @element; @landmark covers
                        // semantic landmarks lacking id (or in index mode, landmarks with only class or no attrs).
                        if (!isLandmark) continue;
                        if (idVal) continue;
                        if (purpose !== "index" && classVal) continue;
                        if (classTokens.length > 0) {
                            symbolName = classTokens[0];
                            for (const ct of classTokens) {
                                htmlAliases.add(ct);
                                htmlAliases.add(`.${ct}`);
                            }
                        } else {
                            // Derive readable section name from aria-label or first heading inside the landmark.
                            const heading = mainCapture.node.descendantsOfType("element").find(el =>
                                /^h[1-6]$/i.test(el.firstNamedChild?.firstNamedChild?.text ?? ""));
                            const headingText = heading?.text.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 36) ?? "";
                            const slug = headingText.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "")
                                .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
                            symbolName = slug ? `${tagName}:${slug}` : `${tagName}:L${mainCapture.node.startPosition.row + 1}`;
                        }
                    } else {
                        const attrCapture = match.captures.find(c => c.name === "attr_name");
                        if (!attrCapture) continue;
                        const attrText = attrCapture.node.text.toLowerCase();
                        if (attrText !== "id" && (purpose === "index" || attrText !== "class")) continue;
                        if (attrText === "id" && idVal) {
                            htmlAliases.add(`#${idVal}`);
                            for (const ct of classTokens) {
                                htmlAliases.add(ct);
                                htmlAliases.add(`.${ct}`);
                            }
                        } else if (attrText === "class" && classTokens.length > 0) {
                            for (const ct of classTokens) {
                                htmlAliases.add(ct);
                                htmlAliases.add(`.${ct}`);
                            }
                        }
                    }

                    if (isLandmark && mainCapture.node.endIndex - mainCapture.node.startIndex <= 3200) {
                        const hasNestedSection = mainCapture.node.descendantsOfType("start_tag")
                            .some(st => st.startIndex !== startTag?.startIndex && /^(?:section|article)$/i.test(st.firstNamedChild?.text ?? ""));
                        isHtmlLeafLandmark = !hasNestedSection;
                    }
                }

                // JSON filter: ONLY top-level pairs (prevents nested blowup)
                if (ext === ".json") {
                    if (mainCapture.node.parent?.type !== "object" ||
                        mainCapture.node.parent?.parent?.type !== "document") {
                        continue;
                    }
                }

                // Web symbol name normalization (D1) — extracted to shared utility (v10.18.1)
                if (symbolName) {
                    symbolName = normalizeWebSymbol(symbolName, ext);
                }

                let node = jsCallable?.node ?? mainCapture.node;
                // A named type edit owns the modifiers on its declaration, including
                // both wrappers in `export declare enum`.
                if (["abstract_class_declaration", "interface_declaration", "type_alias_declaration", "enum_declaration"].includes(node.type)) {
                    if (node.parent?.type === "ambient_declaration") node = node.parent;
                    if (node.parent?.type === "export_statement") node = node.parent;
                }
                let decoratedFunction: ParsedChunk["decoratedFunction"];
                if (ext === ".py" && node.type === "function_definition" && node.parent?.type === "decorated_definition") {
                    decoratedFunction = { definitionOffset: node.startIndex - node.parent.startIndex };
                    node = node.parent;
                    if (node.namedChildren.some(child => child.type === "decorator" &&
                        /^(?:(?:typing|typing_extensions)\.)?overload$/.test(child.firstNamedChild?.text ?? ""))) {
                        let next = node.nextNamedSibling;
                        while (next?.type === "comment") next = next.nextNamedSibling;
                        if (next) decoratedFunction.nextOverloadSibling = next.startIndex;
                    }
                }
                // Keep compact ID anchors for page-wide wrapper containers (<main>, <div id="app">),
                // while indexing leaf semantic landmarks (<section>, <article>, <dialog>, <form>...) whole
                // so semantic search embeds cohesive topic sections instead of <top-level> slices.
                if (purpose === "index" && isHtmlExt && !isHtmlLeafLandmark && node.firstNamedChild &&
                    (node.endIndex - node.startIndex > 2500 || node.namedChildren.some(child => child.type.endsWith("element")))) {
                    node = node.firstNamedChild;
                }

                if (mainCapture.name === "var_decl" && node.parent?.type !== "program" && node.parent?.type !== "module") continue;
                if (mainCapture.name === "export_var_decl" && node.parent?.type !== "program") continue;

                // Fix Punto 1: minified JSON / multi-attr HTML dedup by absolute bytes + symbolName
                const isWebExt = ext === ".json" || isHtmlExt || ext === ".css";
                const nodeKey = isWebExt
                    ? `${node.startIndex}:${node.endIndex}:${symbolName}`
                    : `${node.startIndex}:${node.endIndex}`;

                // Skip duplicates from overlapping query patterns
                if (seen.has(nodeKey)) continue;
                if (!isWebExt) {
                    const newType = this.normalizeNodeType(mainCapture.name);
                    let skip = false;
                    for (let i = result.length - 1; i >= 0; i--) {
                        const c = result[i];
                        if (c.symbolName !== symbolName) continue;
                        const overlaps = node.startIndex < c.endIndex && c.startIndex < node.endIndex;
                        if (!overlaps) continue;
                        // Same nodeType → existing wins (current behavior).
                        // Different nodeType + new strictly contains existing → new wins
                        // (e.g., `typedef struct Foo Foo;` → @type replaces @class Foo).
                        if (newType !== c.nodeType
                            && node.startIndex <= c.startIndex
                            && node.endIndex >= c.endIndex
                            && (node.startIndex < c.startIndex || node.endIndex > c.endIndex)) {
                            result.splice(i, 1);
                            continue;
                        }
                        skip = true;
                        break;
                    }
                    if (skip) continue;
                }
                seen.add(nodeKey);

                // OOM Parachute (D2): truncate on files with pathological symbol counts
                if (result.length >= 2000) {
                    truncated = true;
                    logger.warn(`Max chunks (2000) reached for ${filePath}. Truncating to prevent OOM.`);
                    break;
                }

                const rawCode = ext === ".rs" ? content.slice(node.startIndex, node.endIndex) : node.text;
                const nodeType = rustOwner && mainCapture.name === "func" ? "method" : isHtmlExt && node !== mainCapture.node
                    ? "html_anchor" : this.normalizeNodeType(mainCapture.name);
                const startLine = node.startPosition.row + 1; // 1-indexed
                const endLine = node.endPosition.row + 1;

                // Generate shorthand: keep signature, collapse body
                const shorthand = this.generateShorthand(
                    rawCode,
                    nodeType,
                    startLine,
                    endLine,
                    ext === ".rs",
                );

                let consumes: string[] | undefined;
                let produces: string[] | undefined;
                // Type Ledger pollution guard (v11.0.x multi-language activation).
                // extractTypeIO uses regex heuristics designed for TypeScript/JavaScript
                // type syntax (`: T`, `=> T`, generics with `<T>`). Running it on Kotlin,
                // Java, or C++ code produces phantom type extractions (e.g. matching
                // `: String` in Kotlin as if it were a TS annotation) that contaminate
                // the symbol_io table. Downstream readers including TFC-Pro
                // cross-file injection (src/compressor-foveal-cross-file.ts),
                // type-graph handler (src/handlers/type-graph.ts), and in-degree
                // ranking (src/search/in-degree.ts) join symbol_io WITHOUT filtering
                // by language (database.ts:1115), so phantom types from non-TS code
                // would semantically corrupt cross-file retrieval.
                //
                // Guard: extractTypeIO only fires for TS/JS family extensions where
                // the regex heuristics are designed to operate. Other languages get
                // foveal compression and AST chunking but NO Type Ledger participation.
                // This is consistent with Section 6.4 of the Phase 5 paper:
                // "The Type Ledger architectural component remains TypeScript-specific
                //  by design."
                const TYPE_LEDGER_EXTENSIONS = new Set([
                    ".ts", ".tsx", ".mts", ".cts",
                    ".js", ".jsx", ".mjs", ".cjs",
                ]);
                const inTypeLedger = TYPE_LEDGER_EXTENSIONS.has(ext);

                if (
                    inTypeLedger && (
                        nodeType === "func" ||
                        nodeType === "method" ||
                        nodeType === "var" ||
                        nodeType === "class"
                    )
                ) {
                    const io = extractTypeIO(rawCode);
                    consumes = io.consumes;
                    produces = io.produces;
                } else if (
                    inTypeLedger &&
                    (nodeType === "interface" || nodeType === "type") &&
                    symbolName.length > 0
                ) {
                    produces = [symbolName];
                }

                // Retrieve the documentation with the implementation, while edits and
                // compact signatures continue to use the callable's declaration.
                const previous = purpose === "index" && jsCallable ? node.previousNamedSibling : null;
                const doc = previous?.type === "comment" && previous.text.startsWith("/**")
                    && previous.endPosition.row < node.startPosition.row
                    && node.startPosition.row - previous.endPosition.row <= 2
                    && previous.endIndex - previous.startIndex <= 2_000
                    && !content.slice(previous.endIndex, node.startIndex).trim() ? previous : null;
                const selector = ext === ".css" && node.type === "rule_set" ? nameCapture?.node.text.trim() : undefined;
                let cssName = selector;
                const cssFocusNames = new Set<string>();
                const cssAliases = new Set<string>();
                if (selector && nameCapture) {
                    const selectors = nameCapture.node;
                    if (purpose !== "index") {
                        for (const member of selectors.namedChildren) {
                            if (member.type !== "comment") cssFocusNames.add(member.text);
                        }
                    }
                    for (const name of selectors.descendantsOfType(["class_name", "id_name"])) {
                        if (name.parent?.type === "class_selector") {
                            cssAliases.add("." + name.text);
                            cssAliases.add(name.text);
                            if (purpose !== "index") cssFocusNames.add("." + name.text);
                        }
                        if (name.parent?.type === "id_selector") {
                            cssAliases.add("#" + name.text);
                            cssAliases.add(name.text);
                            if (purpose !== "index") cssFocusNames.add("#" + name.text);
                        }
                    }
                }
                if (selector) {
                    for (let scope = node.parent; scope; scope = scope.parent) {
                        if (scope.type === "stylesheet" || scope.type === "block") continue;
                        const block = scope.namedChildren.find(n => n.type === "block");
                        if (!block) continue;
                        const header = content.slice(scope.startIndex, block.startIndex).trim();
                        if (header) cssName = `${header} { ${cssName} }`;
                    }
                    if (cssName !== selector) cssAliases.add(selector);
                }
                const mergedAliases = [
                    ...new Set([
                        ...htmlAliases,
                        ...cssAliases,
                        ...(jsCallable?.aliases ?? []),
                        ...rustImplAliases,
                        ...(rustOwner ? [`${rustOwner}::${symbolName}`] : []),
                    ].filter(a => a && a !== symbolName)),
                ];
                const parsedChunk: ParsedChunk = {
                    shorthand,
                    ...(decoratedFunction && { decoratedFunction }),
                    ...(cssName && { cssName }),
                    ...(cssFocusNames.size && { cssFocusNames: [...cssFocusNames] }),
                    ...(mergedAliases.length > 0 && { aliases: mergedAliases }),
                    rawCode: doc ? content.slice(doc.startIndex, node.endIndex) : rawCode,
                    nodeType: isHtmlLeafLandmark ? "element" : nodeType,
                    startLine: doc ? doc.startPosition.row + 1 : startLine,
                    endLine,
                    startIndex: doc?.startIndex ?? node.startIndex,
                    endIndex: node.endIndex,
                    symbolName,
                    ...(purpose !== "index" && jsCallable?.sharedCallable && { sharedCallable: jsCallable.sharedCallable }),
                    ...(consumes !== undefined && { consumes }),
                    ...(produces !== undefined && { produces }),
                };
                if (rustOwner && rustImplTraitText) {
                    rustTraitQualifiers.set(parsedChunk, `<${rustOwner} as ${rustImplTraitText}>::${symbolName}`);
                }
                result.push(parsedChunk);
            }

            if (rustTraitQualifiers.size > 0) {
                const aliasCounts = new Map<string, number>();
                for (const chunk of result) {
                    for (const alias of chunk.aliases ?? []) {
                        aliasCounts.set(alias, (aliasCounts.get(alias) ?? 0) + 1);
                    }
                }
                for (const [chunk, ufcs] of rustTraitQualifiers) {
                    if (chunk.aliases?.some(alias => (aliasCounts.get(alias) ?? 0) > 1)) {
                        const next = new Set(chunk.aliases);
                        next.add(ufcs);
                        const simpleTrait = /^<([^>]+)\s+as\s+(?:[\w]+::)*([A-Za-z_]\w*)(?:<[\s\S]*>)?\s*>::(.+)$/.exec(ufcs);
                        if (simpleTrait) next.add(`<${simpleTrait[1]} as ${simpleTrait[2]}>::${simpleTrait[3]}`);
                        chunk.aliases = [...next];
                    }
                }
            }

            return result;
        });

        return {
            filePath,
            chunks: chunks ?? [],
            truncated: truncated || chunks === null,
            totalLines: content.split("\n").length,
            language: ext.slice(1),
        };
    }

    /**
     * Parse a file and provide raw tree-sitter tree access via callback.
     * Guarantees WASM memory cleanup via try/finally.
     * Returns null if the file extension is unsupported or the parser does not get to the end of the content.
     */
    async parseRaw<T>(
        filePath: string,
        content: string,
        callback: (tree: Parser.Tree, language: Parser.Language) => T,
    ): Promise<T | null> {
        await this.initialize();
        const rawExt = path.extname(filePath).toLowerCase();
        const ext = grammarExtension(rawExt);
        const language = await this.loadLanguage(ext);
        if (!language) return null;
        const parser = present(this.parser, NOT_STARTED);
        parser.setLanguage(language);
        const source = rawExt === ".rs" ? normalizeRust2024(content) : content;
        return safeParse(parser, source, (tree) => callback(tree, language));
    }

    // ─── Shorthand Generation ─────────────────────────────────────

    /**
     * Generate compressed shorthand for an AST node.
     *
     * Strategy:
     * 1. Extract the signature (everything before the first `{` or `:`)
     * 2. Collapse the body into a TG marker with line range
     * 3. Result: `[func] myFunction(a: string, b: number): void { /* TG:L12-L45 *​/ }`
     *
     * This preserves enough context for semantic search while
     * cutting token count by ~60-80% per chunk.
     */
    private generateShorthand(
        rawCode: string,
        nodeType: string,
        startLine: number,
        endLine: number,
        isRust: boolean = false,
    ): string {
        const lines = rawCode.split("\n");

        // For single-line nodes, keep as-is
        if (lines.length <= 2) {
            return `[${nodeType}] ${rawCode.trim()}`;
        }

        // Find the signature boundary
        let signatureEnd = 0;
        let braceDepth = 0;
        let angleDepth = 0;

        for (let i = 0; i < rawCode.length; i++) {
            const char = rawCode[i];

            if (isRust && (char === "r" || char === "b" || char === "c")) {
                const rawEnd = rustRawStringClose(rawCode, i);
                if (rawEnd >= 0) {
                    i = rawEnd;
                    continue;
                }
            }

            // Skip string literals to avoid counting brackets inside them.
            // In Rust, `'db` is a lifetime (no closing `'`), whereas `'x'` is a char literal.
            if (char === "'" && isRust) {
                const charEnd = rustCharLiteralClose(rawCode, i);
                if (charEnd >= 0) i = charEnd;
                continue;
            }
            if (char === '"' || char === "'" || char === "`") {
                const quote = char;
                i++;
                while (i < rawCode.length) {
                    if (rawCode[i] === "\\" ) { i++; }
                    else if (rawCode[i] === quote) break;
                    i++;
                }
                continue;
            }

            if (char === "(") braceDepth++;
            if (char === ")") braceDepth = Math.max(0, braceDepth - 1);
            if (char === "<") angleDepth++;
            // PATCH-3: Guard against `=>` / `->` arrows decrementing angleDepth prematurely.
            if (char === ">" && !(i > 0 && (rawCode[i - 1] === "=" || rawCode[i - 1] === "-")) && angleDepth > 0) angleDepth--;

            // Signature ends at the first `{` at depth 0 (JS/TS/Go)
            // or first `:` at depth 0 for Python (A-02: skip colons inside parens)
            if (char === "{" && braceDepth === 0 && angleDepth === 0) {
                signatureEnd = i;
                break;
            }
            if (char === ":" && braceDepth === 0 && angleDepth === 0) {
                // Python def/class colon - only match if this looks like Python
                if (/(?:^|\n)\s*(?:async\s+)?def\s|(?:^|\n)\s*class\s/.test(rawCode)) {
                    const signature = rawCode.slice(0, i + 1).trim();
                    return `[${nodeType}] ${signature} # TG:L${startLine}-L${endLine}`;
                }
            }
        }

        if (signatureEnd === 0) {
            // Fallback: keep first line
            return `[${nodeType}] ${lines[0].trim()} /* TG:L${startLine}-L${endLine} */`;
        }

        const signature = rawCode.slice(0, signatureEnd).trim();
        return `[${nodeType}] ${signature} { /* TG:L${startLine}-L${endLine} */ }`;
    }

    /**
     * Release Tree-sitter WASM resources held by this parser.
     *
     * Phase 5 Sprint 4.7 (Furia round 26): Tree-sitter `Query` and
     * `Parser` objects live in the web-tree-sitter WASM linear memory.
     * Their internal subtree refcounts are uint16-bounded (max 65535),
     * and the JS GC cannot reclaim WASM-side allocations -- they
     * require explicit `.delete()` calls across the FFI boundary.
     *
     * Without this teardown, cumulative parses across many engines
     * (e.g. Phase 5 orchestrator running NREKI + fast_grep + NREKI-MBF
     * per task * 100 tasks) saturate the refcount, causing a WASM heap
     * trap that surfaces in JS as "memory access out of bounds".
     *
     * Safe to call multiple times; subsequent calls are no-ops once
     * the caches are cleared and the parser reference released.
     *
     * Engine.shutdown() must invoke this BEFORE db.close() so the
     * indexer cannot accidentally access a deleted parser during a
     * trailing flush.
     */
    shutdown(): void {
        for (const [ext, query] of this.queryCache.entries()) {
            try {
                query.delete();
            } catch (err) {
                logger.warn(`Failed to delete Query for ${ext}: ${messageOf(err)}`);
            }
        }
        this.queryCache.clear();

        // Note: Parser.Language has no .delete() in the web-tree-sitter
        // API -- grammars are statically allocated for the process
        // lifetime and reused across Parser instances. We only clear
        // the JS-side Map so the references can be GC'd; the WASM-side
        // grammar memory stays resident (intentional, bounded).
        this.languageCache.clear();

        if (this.parser) {
            try {
                this.parser.delete();
            } catch (err) {
                logger.warn(`Failed to delete Parser: ${messageOf(err)}`);
            }
            this.parser = null;
            this.initGate = null;
        }
    }

    /** Normalize Tree-sitter capture names to clean node types. */
    private normalizeNodeType(captureName: string): string {
        const typeMap: Record<string, string> = {
            class: "class",
            func: "func",
            method: "method",
            interface: "interface",
            type_alias: "type",
            type_decl: "type",
            export_func: "func",
            export_class: "class",
            arrow_func: "func",
            export_arrow_func: "func",
            js_getter_func: "func",
            js_member_func: "func",
            js_var_func: "func",
            var_decl: "var",
            export_var_decl: "var",
            fwd_func: "func",
        };

        return typeMap[captureName] ?? captureName;
    }
}

/**
 * Normalize a web symbol (CSS selector, HTML attribute value, JSON key)
 * to match the canonical form stored in ParsedChunk.symbolName.
 *
 * CSS: strips ".", "#", "," prefixes; collapses whitespace.
 *   ".foo, #bar" → "foo bar"
 * HTML/JSON: strips surrounding quotes.
 *   '"key"' → "key"
 * Other extensions: no-op (returns input unchanged).
 *
 * Used at the API boundary of semantic-edit + compressor-foveal to
 * accept LLM-supplied symbols with web prefixes that the parser stripped
 * during chunk creation. Without this normalization, ".foo" sent by an
 * LLM caller fails to match a parser-stored chunk named "foo".
 */
export function normalizeWebSymbol(symbolName: string, ext: string): string {
    if (!symbolName) return symbolName;
    if (ext === ".css") {
        return symbolName.replace(/[.#,]/g, " ").replace(/\s+/g, " ").trim();
    }
    if (ext === ".json" || ext === ".html" || ext === ".htm") {
        return symbolName.replace(/^["']|["']$/g, "").trim();
    }
    return symbolName;
}
