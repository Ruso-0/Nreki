import type Parser from "web-tree-sitter";
import type { AstError } from "../ast-sandbox.js";
import { safeParse } from "./safe-parse.js";
import { normalizeRust2024 } from "./rust-lexer.js";

interface RustError { error: AstError; start: number; end: number; item: string }

function collect(parser: Parser, source: string): RustError[] {
    return safeParse(parser, normalizeRust2024(source), tree => {
        if (!tree.rootNode.hasError) return [];
        const lines = source.split("\n");
        const problems: RustError[] = [];
        const pending = [tree.rootNode];
        while (pending.length) {
            const node = pending.pop()!;
            if (node.type !== "ERROR" && !node.isMissing) {
                if (node.hasError) for (const child of node.children) {
                    if (child.hasError || child.isMissing) pending.push(child);
                }
                continue;
            }
            let item = node.parent;
            while (item && !item.type.endsWith("_item")) item = item.parent;
            const { row, column } = node.startPosition;
            problems.push({
                start: node.startIndex, end: node.endIndex,
                // Reconciliation of several disjoint edits can shift an untouched declaration.
                item: item ? JSON.stringify([node.type, node.startIndex - item.startIndex, node.endIndex - item.startIndex,
                    source.slice(item.startIndex, item.endIndex)]) : "",
                error: { line: row + 1, column: column + 1, context: lines[row],
                    nodeType: node.isMissing ? `MISSING(${node.type})` : "ERROR" },
            });
        }
        return problems.reverse();
    });
}

/** Suppress an existing diagnostic only at an unchanged span or in an identical declaration. */
export function rustSyntaxErrors(parser: Parser, source: string, original?: string): AstError[] {
    const problems = collect(parser, source);
    if (!problems.length || original === undefined) return problems.map(p => p.error);
    const before = collect(parser, original);
    let head = 0;
    const min = Math.min(source.length, original.length);
    while (head < min && source[head] === original[head]) head++;
    let tail = 0;
    while (tail < min - head && source[source.length - tail - 1] === original[original.length - tail - 1]) tail++;
    return problems.filter(p => {
        const shift = p.end < head ? 0 : p.start > source.length - tail ? original.length - source.length : undefined;
        const found = before.findIndex(old => old.error.nodeType === p.error.nodeType && (
            (shift !== undefined && old.start === p.start + shift && old.end === p.end + shift) ||
            (p.item.length > 0 && p.item === old.item)));
        if (found < 0) return true;
        before.splice(found, 1);
        return false;
    }).map(p => p.error);
}
