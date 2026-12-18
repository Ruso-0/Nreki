/**
 * syntax-second-opinion.ts — is it a syntax error, or code tree-sitter's grammar does not know yet?
 *
 * Measured on the 8,500 .ts and .tsx files of 59 open-source projects: the grammar marks as broken 121 that TypeScript
 * parses without an error. An `&` in a JSX attribute (Tailwind's `[&_svg]:size-4`, a URL with two parameters),
 * `import("x").T | null`, `in out T`, `export type * from`. And 13% of 603 stylesheets: nesting (`.dark & {`),
 * `@layer`, `:has(+ x)`. Each of those files refused every batch_edit.
 */
import ts from "typescript";

export interface SyntaxError { line: number; column: number; nodeType: string; context: string }

const SCRIPT_KINDS: Record<string, ts.ScriptKind> = {
    typescript: ts.ScriptKind.TS,
    tsx: ts.ScriptKind.TSX,
    // .js files hold JSX too, and no valid JavaScript reads differently with it on.
    javascript: ts.ScriptKind.JSX,
};

/**
 * A Flow file (`// @flow`) writes types neither grammar reads. In the A/B of 2026-12-17 its valid annotations were
 * reported as new errors, and the agent spent three requests on them.
 */
export const isFlowSource = (code: string): boolean => /^\s*(?:\/\/|\/?\*+)\s*@flow\b/m.test(code.slice(0, 4000));

/** TypeScript's own parse errors, or null when it cannot say. An empty list: no error it can judge. */
export function scriptSyntaxErrors(code: string, language: string): SyntaxError[] | null {
    const kind = SCRIPT_KINDS[language];
    if (kind === undefined) return null;
    if (language === "javascript" && isFlowSource(code)) return [];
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
