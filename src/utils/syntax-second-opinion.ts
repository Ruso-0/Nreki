/**
 * syntax-second-opinion.ts — is it a syntax error, or code tree-sitter's grammar does not know yet?
 *
 * Measured on the 8,500 .ts and .tsx files of 59 open-source projects: the grammar marks as broken 121 that TypeScript
 * parses without an error. An `&` in a JSX attribute (Tailwind's `[&_svg]:size-4`, a URL with two parameters),
 * `import("x").T | null`, `in out T`, `export type * from`. And 13% of 603 stylesheets: nesting (`.dark & {`),
 * `@layer`, `:has(+ x)`. Each of those files refused every batch_edit.
 */
import { createRequire } from "node:module";
import ts from "typescript";

export interface SyntaxError { line: number; column: number; nodeType: string; context: string }

const SCRIPT_KINDS: Record<string, ts.ScriptKind> = {
    typescript: ts.ScriptKind.TS,
    tsx: ts.ScriptKind.TSX,
    // .js files hold JSX too, and no valid JavaScript reads differently with it on.
    javascript: ts.ScriptKind.JSX,
};

/** What goes before a file's first code: comments, a `#!` line and directives (`'use strict';`). */
const FILE_HEADER = /^\uFEFF?(?:#!.*)?(?:\s+|\/\/.*|\/\*[\s\S]*?\*\/|'[^'\n]*'|"[^"\n]*"|;)*/;

/**
 * A Flow file (`// @flow` in its header) writes types neither grammar reads. In the A/B of 2026-12-17 its valid
 * annotations were reported as new errors, and the agent spent three requests on them.
 */
export const isFlowSource = (code: string): boolean => /^\s*(?:\/\/|\/?\*+)\s*@flow\b/m.test(FILE_HEADER.exec(code)?.[0] ?? "");

/**
 * The two parsers that read Flow. Hermes is Flow's own and knows its newest types; Babel knows decorators, static
 * blocks and `with { type: "json" }`, which Hermes does not. Of 1,223 real Flow files at least one reads 1,222.
 */
const FLOW_PARSERS: ReadonlyArray<readonly [module: string, options: object]> = [
    ["hermes-parser", { flow: "all", sourceType: "unambiguous", allowReturnOutsideFunction: true }],
    ["@babel/parser", {
        sourceType: "unambiguous", allowReturnOutsideFunction: true, allowUndeclaredExports: true,
        plugins: [["flow", { all: true, enums: true }], "jsx", "decorators-legacy"],
    }],
];
type Parse = (code: string, options: object) => unknown;
const loadedParsers = new Map<string, Parse | null>();

/** Loaded with the first Flow file (10 ms each); null when the package is not there. */
function flowParser(module: string): Parse | null {
    let parse = loadedParsers.get(module);
    if (parse === undefined) {
        parse = null;
        try {
            const loaded: unknown = createRequire(import.meta.url)(module);
            if (typeof loaded === "object" && loaded !== null && "parse" in loaded && typeof loaded.parse === "function") {
                const run = loaded.parse;
                parse = (code, options) => run(code, options);
            }
        } catch { /* no opinion */ }
        loadedParsers.set(module, parse);
    }
    return parse;
}

/** The place a parser gives for a syntax error. Any other failure (its own, the call stack) says nothing of the code. */
function errorPlace(error: unknown): { line: number; column: number } | null {
    if (!(error instanceof Error) || !("loc" in error) || typeof error.loc !== "object" || error.loc === null) return null;
    const { loc } = error;
    return "line" in loc && typeof loc.line === "number" && "column" in loc && typeof loc.column === "number"
        ? { line: loc.line, column: loc.column } : null;
}

/** The first error of Flow code that no parser reads: none when one of them does, null when none can say. */
function flowSyntaxErrors(code: string): SyntaxError[] | null {
    let first: SyntaxError | null = null;
    for (const [module, options] of FLOW_PARSERS) {
        const parse = flowParser(module);
        if (!parse) continue;
        try {
            parse(code, { ...options });
            return [];
        } catch (error) {
            const place = errorPlace(error);
            if (place) first ??= { line: place.line, column: place.column + 1, nodeType: "ERROR", context: code.split("\n")[place.line - 1] ?? "" };
        }
    }
    return first && [first];
}

/**
 * TypeScript's own parse errors, or those of Flow's parsers for a `flow` file (they stop at the first one). Null when
 * they cannot say. An empty list: no error they can judge.
 */
export function scriptSyntaxErrors(code: string, language: string, flow = isFlowSource(code)): SyntaxError[] | null {
    const kind = SCRIPT_KINDS[language];
    if (kind === undefined) return null;
    if (language === "javascript" && flow) return flowSyntaxErrors(code);
    let file: ts.SourceFile & { parseDiagnostics?: readonly ts.DiagnosticWithLocation[] };
    try {
        file = ts.createSourceFile(`edit.${language === "tsx" ? "tsx" : language === "typescript" ? "ts" : "jsx"}`, code, ts.ScriptTarget.Latest, false, kind);
    } catch { return null; } // nested past the call stack: the grammar's verdict stands
    const lines = code.split("\n");
    return (file.parseDiagnostics ?? []).map(d => {
        const { line, character } = file.getLineAndCharacterOfPosition(d.start);
        return { line: line + 1, column: character + 1, nodeType: "ERROR", context: lines[line] ?? "" };
    });
}

/** Braces, brackets, strings and comments all close: what an edit breaks by accident in a stylesheet. */
export function balancedCss(code: string): boolean {
    const open: string[] = [];
    const closes: Record<string, string> = { "}": "{", ")": "(", "]": "[" };
    for (let i = 0; i < code.length; i++) {
        const ch = code[i];
        if (ch === "/" && code[i + 1] === "*") {
            const end = code.indexOf("*/", i + 2);
            if (end < 0) return false;
            i = end + 1;
        } else if (ch === "\\") {
            i++;
        } else if (ch === '"' || ch === "'") {
            let j = i + 1;
            while (j < code.length && code[j] !== ch) {
                if (code[j] === "\n") return false;
                j += code[j] === "\\" ? 2 : 1;
            }
            if (j >= code.length) return false;
            i = j;
        } else if (ch === "(" && /url$/i.test(code.slice(Math.max(0, i - 3), i)) && !/^\s*["']/.test(code.slice(i + 1, i + 12))) {
            const end = code.indexOf(")", i + 1); // url(data:…;x='y) holds quotes and braces that open nothing
            if (end < 0) return false;
            i = end;
        } else if (ch === "{" || ch === "(" || ch === "[") {
            open.push(ch);
        } else if (closes[ch] !== undefined && open.pop() !== closes[ch]) {
            return false;
        }
    }
    return open.length === 0;
}
