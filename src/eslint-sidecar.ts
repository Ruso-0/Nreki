/**
 * eslint-sidecar.ts — React/JSX Semantic Shield (Layer 1.5)
 *
 * Ejecuta validación intra-archivo en RAM para reglas críticas de React.
 * ESLint usa una Flat Config fija. Para JSX se consulta el runtime declarado por el proyecto.
 * Lazy-loaded: Instanciado solo en la primera mutación JSX/TSX.
 *
 * ESLint 10 (ESLint 9 is deprecated). `jsx-key` comes from eslint-plugin-react-x
 * (`no-missing-key`) and `alt-text` from ./eslint-alt-text.ts: eslint-plugin-react
 * and eslint-plugin-jsx-a11y do not support ESLint 10. Agents keep seeing the
 * same REACT-* codes.
 */

import type { ESLint } from "eslint";
import path from "path";
import * as ts from "typescript";
import { logger } from "./utils/logger.js";
import { readJson } from "./kernel/project-config.js";
import type { NrekiStructuredError } from "./kernel/types.js";
import { nrekiA11yPlugin } from "./eslint-alt-text.js";
import { messageOf } from "./utils/errors.js";

// Anti-Sweep for the rules below lives in utils/suppression-guard.ts (it checks
// what an edit ADDS, so legacy suppressions never block unrelated edits).

// Detecta tags <Component>, </tag>, fragments <> y </>, namespace <Context.Provider>,
// y web components <my-button>
const JSX_QUICK_DETECT = /<(?:[A-Za-z][A-Za-z0-9_.-]*[\s/>]|\/?\s*>)/;

// Detecta hooks con convención use + mayúscula + (
const HOOK_CALL_DETECT = /\buse(?:[A-Z0-9]\w*)?\s*[<(]/;

const isReactModule = (name: string) => /^(?:react|react-dom|react-native)(?:\/|$)/.test(name);
const isOtherJsxModule = (name: string) => /^(?:solid-js|vue|@vue\/runtime-dom|hono\/jsx)(?:\/|$)/.test(name);

function nearestJsxConfig(dir: string): string | undefined {
    while (true) {
        for (const name of ["tsconfig.json", "jsconfig.json"]) {
            const file = path.join(dir, name);
            if (ts.sys.fileExists(file)) return file;
        }
        const parent = path.dirname(dir);
        if (parent === dir) return undefined;
        dir = parent;
    }
}

const fieldsOf = (node: ts.Expression | undefined): Array<[name: string, value: ts.Expression]> =>
    node && ts.isObjectLiteralExpression(node) ? node.properties.filter(ts.isPropertyAssignment).flatMap(
        ({ name, initializer }): Array<[string, ts.Expression]> => {
            const label = ts.isComputedPropertyName(name) && ts.isStringLiteral(name.expression) ? name.expression : name;
            return ts.isStringLiteralLike(label) || ts.isIdentifier(label) ? [[label.text, initializer]] : [];
        }) : [];

/**
 * The packages that a package.json lists, as TypeScript reads JSON: neither a comment nor a merge still to be solved
 * hides them. With characters too many around its object, TypeScript gives a list that holds it.
 */
function packagesListedIn(manifest: string): string[] {
    const root = readJson(manifest);
    const written = new Map(fieldsOf(root && ts.isArrayLiteralExpression(root) ? root.elements.find(ts.isObjectLiteralExpression) : root));
    return ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]
        .flatMap(list => fieldsOf(written.get(list)).map(([name]) => name));
}

function usesReactJsx(content: string, file: string): boolean {
    let pragmaSource: string | undefined;
    for (const comment of ts.getLeadingCommentRanges(content, 0) ?? []) {
        if (comment.kind !== ts.SyntaxKind.MultiLineCommentTrivia) continue;
        const text = content.slice(comment.pos + 2, comment.end - 2);
        for (const match of text.matchAll(/(?:^|\s)@jsxImportSource\s+([^\s*]+)/gi)) pragmaSource = match[1];
    }
    if (pragmaSource) return !isOtherJsxModule(pragmaSource);

    const ast = ts.createSourceFile(file, content, ts.ScriptTarget.Latest, false,
        path.extname(file).toLowerCase() === ".jsx" ? ts.ScriptKind.JSX : ts.ScriptKind.TSX);
    let otherImport = false;
    const visit = (node: ts.Node): boolean => {
        let specifier: ts.Expression | undefined;
        if (ts.isImportDeclaration(node)) {
            const clause = node.importClause;
            const bindings = clause?.namedBindings;
            if (clause?.isTypeOnly || (!clause?.name && bindings && ts.isNamedImports(bindings)
                && bindings.elements.length > 0 && bindings.elements.every(e => e.isTypeOnly))) return false;
            specifier = node.moduleSpecifier;
        } else if (ts.isImportEqualsDeclaration(node) && !node.isTypeOnly && ts.isExternalModuleReference(node.moduleReference)) {
            specifier = node.moduleReference.expression;
        } else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword
            || (ts.isIdentifier(node.expression) && node.expression.text === "require"))) {
            specifier = node.arguments[0];
        }
        if (specifier && ts.isStringLiteral(specifier)) {
            if (isReactModule(specifier.text)) return true;
            if (isOtherJsxModule(specifier.text)) otherImport = true;
        }
        return ts.forEachChild(node, visit) === true;
    };
    if (visit(ast)) return true;
    const dir = path.dirname(path.resolve(file));
    const config = nearestJsxConfig(dir);
    if (config) {
        // Resolve extends, but JSX detection never needs to enumerate the project.
        const parsed = ts.getParsedCommandLineOfConfigFile(config, {}, {
            ...ts.sys, readDirectory: () => [], onUnRecoverableConfigFileDiagnostic: () => {},
        });
        if (parsed?.options.jsxImportSource) return !isOtherJsxModule(parsed.options.jsxImportSource);
    }
    if (otherImport) return false;
    const manifest = ts.findConfigFile(dir, ts.sys.fileExists, "package.json");
    if (!manifest) return true;
    const packages = packagesListedIn(manifest);
    return packages.some(isReactModule) || !packages.some(name => name === "hono" || isOtherJsxModule(name));
}

function needsReactLint(content: string, ext: string, filePath: string): boolean {
    const jsxCandidate = JSX_QUICK_DETECT.test(content);
    const hookCandidate = HOOK_CALL_DETECT.test(content);
    if (!jsxCandidate && !hookCandidate) return false;
    if (ext === ".tsx" || ext === ".jsx") return usesReactJsx(content, filePath);
    const js = ext.endsWith("js");
    if (!(js && jsxCandidate) && !(hookCandidate && content.includes("react"))) return false;

    const source = ts.createSourceFile("lint" + ext, content, ts.ScriptTarget.Latest, false,
        js ? ts.ScriptKind.JS : ts.ScriptKind.TS);
    const reactModule = (node: ts.Node | undefined) => node && ts.isStringLiteral(node)
        && /^(?:react|react-dom|react-native)(?:\/|$)/.test(node.text);
    const visit = (node: ts.Node): boolean => {
        if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node) || ts.isJsxFragment(node)) return true;
        if (hookCandidate) {
            if (ts.isImportDeclaration(node) && reactModule(node.moduleSpecifier)) {
                const clause = node.importClause;
                if (!clause) return true;
                const bindings = clause.namedBindings;
                return !clause.isTypeOnly && (!!clause.name || !!bindings && (
                    ts.isNamespaceImport(bindings) || bindings.elements.some(specifier => !specifier.isTypeOnly)
                ));
            }
            if (ts.isImportEqualsDeclaration(node) && !node.isTypeOnly && ts.isExternalModuleReference(node.moduleReference)
                && reactModule(node.moduleReference.expression)) return true;
            if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
                (ts.isIdentifier(node.expression) && node.expression.text === "require")) && reactModule(node.arguments[0])) return true;
        }
        return ts.forEachChild(node, visit) === true;
    };
    return visit(source);
}

/** Rule id → the code agents see (REACT-<code>), unchanged since v10.12. */
const TARGET_RULES = new Map([
    ["react-hooks/rules-of-hooks", "rules-of-hooks"],
    ["react-hooks/exhaustive-deps", "exhaustive-deps"],
    ["react-x/no-missing-key", "jsx-key"],
    ["nreki-a11y/alt-text", "alt-text"],
]);

const SUPPORTED_EXTS = new Set([
    ".js", ".jsx", ".ts", ".tsx",
    ".mjs", ".cjs", ".mts", ".cts"
]);

// Event loop starvation guard: ESLint es CPU-bound síncrono
const MAX_FILE_SIZE = 150_000;

export class ReactEslintSidecar {
    private eslint: ESLint | null = null;
    private initPromise: Promise<void> | null = null;
    private initialized = false;

    private async _init(): Promise<void> {
        const t0 = performance.now();
        try {
            const { ESLint } = await import("eslint");

            // @typescript-eslint/parser expone named exports (parse, parseForESLint),
            // NO tiene .default. Usar namespace directo (verificado empíricamente v2).
            const tsParserModule = await import("@typescript-eslint/parser");

            const pluginReactX = (await import("eslint-plugin-react-x")).default;
            // CommonJS interop: react-hooks exposes .default
            const { meta, rules } = (await import("eslint-plugin-react-hooks")).default;

            this.eslint = new ESLint({
                // useEslintrc fue removido en ESLint 9. NO incluir.
                overrideConfigFile: true,
                overrideConfig: [{
                    files: [
                        "**/*.js", "**/*.jsx", "**/*.ts", "**/*.tsx",
                        "**/*.mjs", "**/*.cjs", "**/*.mts", "**/*.cts"
                    ],
                    languageOptions: {
                        // Sin tsParser, TSX con interface/genéricos tira fatal parse error
                        parser: tsParserModule,
                        parserOptions: {
                            ecmaFeatures: { jsx: true },
                            sourceType: "module",
                            ecmaVersion: "latest"
                        }
                    },
                    plugins: {
                        "react-x": pluginReactX,
                        "react-hooks": { meta, rules },
                        "nreki-a11y": nrekiA11yPlugin
                    },
                    // A fixed version: no detection from the user's node_modules,
                    // and no warning on stdout that would break JSON-RPC.
                    settings: {
                        "react-x": { version: "19.2.0" }
                    },
                    rules: {
                        "react-hooks/rules-of-hooks": "error",
                        "react-hooks/exhaustive-deps": "error",
                        "react-x/no-missing-key": "error",
                        "nreki-a11y/alt-text": "error"
                    }
                }],
                fix: false
            });
            this.initialized = true;
            const setupMs = performance.now() - t0;
            logger.info(`React ESLint Shield setup: ${setupMs.toFixed(2)}ms (first lint will warm up plugins)`);
        } catch (err) {
            // Reset para permitir retry si fue I/O transitorio
            this.initPromise = null;
            logger.error(`ESLint shield failed to initialize: ${messageOf(err)}`);
            throw err;
        }
    }

    public async initialize(): Promise<void> {
        if (this.initialized) return;
        if (!this.initPromise) {
            this.initPromise = this._init();
        }
        await this.initPromise;
    }

    public async validate(content: string, filePath: string): Promise<NrekiStructuredError[]> {
        const ext = path.extname(filePath).toLowerCase();
        if (!SUPPORTED_EXTS.has(ext)) return [];

        // Event loop starvation guard
        if (Buffer.byteLength(content, 'utf8') > MAX_FILE_SIZE) {
            logger.warn(`React ESLint bypassed on ${path.basename(filePath)}: file too large (${Buffer.byteLength(content, 'utf8')} bytes)`);
            return [];
        }

        try {
            if (!needsReactLint(content, ext, filePath)) return [];
            await this.initialize();
            if (!this.eslint) return [];

            // The fixed config only needs the extension. ESLint ignores absolute files outside its cwd.
            const posixFilePath = 'nreki-lint' + ext;

            let timeoutId: NodeJS.Timeout | undefined;
            const lintTask = this.eslint.lintText(content, { filePath: posixFilePath });

            // Previene UnhandledPromiseRejection si lintTask falla después del timeout
            lintTask.catch(() => {});

            const timeoutTask = new Promise<never>((_, reject) => {
                timeoutId = setTimeout(() => reject(new Error("ESLint timeout (>3s)")), 3000);
            });

            let results: ESLint.LintResult[];
            try {
                results = await Promise.race([lintTask, timeoutTask]);
            } finally {
                // Cleanup del timer para no contaminar event loop en batch de 50+ edits
                clearTimeout(timeoutId);
            }

            if (results.length === 0) return [];

            const errors: NrekiStructuredError[] = [];
            for (const msg of results[0].messages) {
                // Fatal parse errors ya capturados por tree-sitter en capa previa
                if (msg.fatal || !msg.ruleId) continue;

                const shortCode = TARGET_RULES.get(msg.ruleId);
                if (msg.severity === 2 && shortCode) {
                    errors.push({
                        file: filePath,  // path original para el agente
                        line: msg.line,
                        column: msg.column,
                        code: `REACT-${shortCode}`,
                        message: msg.message
                    });
                }
            }
            return errors;

        } catch (err) {
            logger.warn(`ESLint validation bypassed on ${path.basename(filePath)}: ${messageOf(err)}`);
            return [];  // Fail-open: no bloqueamos si el linter colapsa
        }
    }
}

export const reactEslintSidecar = new ReactEslintSidecar();

/** Format only diagnostics newly introduced by the proposed edit. */
export async function newReactViolations(file: string, before: string | null, after: string): Promise<string> {
    const errors = await reactEslintSidecar.validate(after, file);
    if (!errors.length) return "";
    const counts = new Map<string, number>();
    const key = (error: NrekiStructuredError) => `${error.code}\0${error.message}`;
    for (const error of before ? await reactEslintSidecar.validate(before, file) : []) {
        const id = key(error);
        counts.set(id, (counts.get(id) ?? 0) + 1);
    }
    return errors.filter(error => {
        const id = key(error);
        const remaining = counts.get(id) ?? 0;
        if (!remaining) return true;
        counts.set(id, remaining - 1);
        return false;
    }).slice(0, 3).map(error => `  L${error.line}:${error.column} [${error.code}] - ${error.message}`).join("\n");
}
