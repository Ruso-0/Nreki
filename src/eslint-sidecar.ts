/**
 * eslint-sidecar.ts — React/JSX Semantic Shield (Layer 1.5)
 *
 * Ejecuta validación intra-archivo en RAM para reglas críticas de React.
 * Cero I/O: Flat Config estricta, no lee configuración del usuario ni VFS.
 * Lazy-loaded: Instanciado solo en la primera mutación JSX/TSX.
 *
 * ESLint 10 (ESLint 9 is deprecated). `jsx-key` comes from eslint-plugin-react-x
 * (`no-missing-key`) and `alt-text` from ./eslint-alt-text.ts: eslint-plugin-react
 * and eslint-plugin-jsx-a11y do not support ESLint 10. Agents keep seeing the
 * same REACT-* codes.
 */

import path from "path";
import { logger } from "./utils/logger.js";
import type { NrekiStructuredError } from "./kernel/types.js";
import { nrekiA11yPlugin } from "./eslint-alt-text.js";

// Anti-Sweep for the rules below lives in utils/suppression-guard.ts (it checks
// what an edit ADDS, so legacy suppressions never block unrelated edits).

// Detecta tags <Component>, </tag>, fragments <> y </>, namespace <Context.Provider>,
// y web components <my-button>
const JSX_QUICK_DETECT = /<(?:[A-Za-z][A-Za-z0-9_.-]*[\s/>]|\/?\s*>)/;

// Detecta hooks con convención use + mayúscula + (
const HOOK_CALL_DETECT = /\buse[A-Z]\w*\s*\(/;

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
    private eslint: any = null;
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
            const reqHooks = await import("eslint-plugin-react-hooks");
            const pluginReactHooks = (reqHooks as any).default || reqHooks;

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
                        parser: tsParserModule as any,
                        parserOptions: {
                            ecmaFeatures: { jsx: true },
                            sourceType: "module",
                            ecmaVersion: "latest"
                        }
                    },
                    plugins: {
                        "react-x": pluginReactX,
                        "react-hooks": pluginReactHooks,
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
            logger.error(`ESLint shield failed to initialize: ${(err as Error).message}`);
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

        // Fast-path: skip si no hay JSX ni hooks
        if (!JSX_QUICK_DETECT.test(content) && !HOOK_CALL_DETECT.test(content)) return [];

        try {
            await this.initialize();
            if (!this.eslint) return [];

            // Windows fix: ESLint 9 Flat Config usa picomatch con POSIX separators.
            // Backslashes de Windows no matchean "**/*.tsx" y el sidecar devuelve [] silencioso.
            const posixFilePath = filePath.replace(/\\/g, "/");

            let timeoutId: NodeJS.Timeout;
            const lintTask = this.eslint.lintText(content, { filePath: posixFilePath });

            // Previene UnhandledPromiseRejection si lintTask falla después del timeout
            lintTask.catch(() => {});

            const timeoutTask = new Promise<never>((_, reject) => {
                timeoutId = setTimeout(() => reject(new Error("ESLint timeout (>3s)")), 3000);
            });

            let results: any;
            try {
                results = await Promise.race([lintTask, timeoutTask]);
            } finally {
                // Cleanup del timer para no contaminar event loop en batch de 50+ edits
                clearTimeout(timeoutId!);
            }

            if (!results || results.length === 0) return [];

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
            logger.warn(`ESLint validation bypassed on ${path.basename(filePath)}: ${(err as Error).message}`);
            return [];  // Fail-open: no bloqueamos si el linter colapsa
        }
    }
}

export const reactEslintSidecar = new ReactEslintSidecar();
