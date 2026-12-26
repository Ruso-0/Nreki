import type Parser from "web-tree-sitter";
import type { AstError } from "../ast-sandbox.js";
import { safeParse, UNFINISHED } from "./safe-parse.js";
import { normalizeRust2024 } from "./rust-lexer.js";

interface RustError { error: AstError; start: number; end: number; rows: [number, number]; item: string }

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
                start: node.startIndex, end: node.endIndex, rows: [row, node.endPosition.row],
                // Reconciliation of several disjoint edits can shift an untouched declaration.
                item: item ? JSON.stringify([node.type, node.startIndex - item.startIndex, node.endIndex - item.startIndex,
                    source.slice(item.startIndex, item.endIndex)]) : "",
                error: { line: row + 1, column: column + 1, context: lines[row],
                    nodeType: node.isMissing ? `MISSING(${node.type})` : "ERROR" },
            });
        }
        return problems.reverse();
    }) ?? [{ error: { line: 1, column: 1, nodeType: "ERROR", context: UNFINISHED }, start: 0, end: source.length, rows: [0, 0], item: UNFINISHED }];
}

/** Line diffs past this many compared line pairs are skipped (the unchanged-line rule then does not apply). */
const MAX_DIFF_CELLS = 1_000_000;

/** For each line of `after`, the line of `before` a line diff keeps it as, or -1 for a changed line. */
function unchangedLines(before: string[], after: string[]): Int32Array {
    const map = new Int32Array(after.length).fill(-1);
    let head = 0;
    while (head < before.length && head < after.length && before[head] === after[head]) {
        map[head] = head;
        head++;
    }
    let tail = 0;
    while (tail < before.length - head && tail < after.length - head &&
        before[before.length - 1 - tail] === after[after.length - 1 - tail]) {
        map[after.length - 1 - tail] = before.length - 1 - tail;
        tail++;
    }
    const n = before.length - head - tail, m = after.length - head - tail;
    if (n === 0 || m === 0 || n * m > MAX_DIFF_CELLS) return map;
    const ids = new Map<string, number>();
    const id = (line: string) => {
        let value = ids.get(line);
        if (value === undefined) ids.set(line, value = ids.size);
        return value;
    };
    const a = Int32Array.from({ length: n }, (_, i) => id(before[head + i]));
    const b = Int32Array.from({ length: m }, (_, j) => id(after[head + j]));
    // Longest common subsequence of the lines between the common head and tail.
    const width = m + 1;
    const lcs = new Uint32Array((n + 1) * width);
    for (let i = n - 1; i >= 0; i--) {
        for (let j = m - 1; j >= 0; j--) {
            lcs[i * width + j] = a[i] === b[j] ? lcs[(i + 1) * width + j + 1] + 1
                : Math.max(lcs[(i + 1) * width + j], lcs[i * width + j + 1]);
        }
    }
    for (let i = 0, j = 0; i < n && j < m;) {
        if (a[i] === b[j]) {
            map[head + j] = head + i;
            i++;
            j++;
        } else if (lcs[(i + 1) * width + j] >= lcs[i * width + j + 1]) i++;
        else j++;
    }
    return map;
}

const lineStarts = (text: string) => {
    const starts = [0];
    for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", i + 1)) starts.push(i + 1);
    return starts;
};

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
    let lines: { kept: Int32Array; after: number[]; before: number[] } | undefined;
    /** Where `p` was in `original`, when every line it spans is a line the edit left unchanged. */
    const unchangedSpan = (p: RustError): [number, number] | undefined => {
        lines ??= {
            kept: unchangedLines(original.split("\n"), source.split("\n")),
            after: lineStarts(source), before: lineStarts(original),
        };
        const [first, last] = p.rows;
        const origin = lines.kept[first];
        if (origin < 0) return undefined;
        for (let row = first; row <= last; row++) if (lines.kept[row] !== origin + row - first) return undefined;
        return [lines.before[origin] + p.start - lines.after[first],
            lines.before[origin + last - first] + p.end - lines.after[last]];
    };
    return problems.filter(p => {
        const shift = p.end < head ? 0 : p.start > source.length - tail ? original.length - source.length : undefined;
        let found = before.findIndex(old => old.error.nodeType === p.error.nodeType && (
            (shift !== undefined && old.start === p.start + shift && old.end === p.end + shift) ||
            (p.item.length > 0 && p.item === old.item)));
        // An edit in several places of one declaration keeps the lines between them.
        const span = found < 0 ? unchangedSpan(p) : undefined;
        if (span) found = before.findIndex(old => old.error.nodeType === p.error.nodeType && old.start === span[0] && old.end === span[1]);
        if (found < 0) return true;
        before.splice(found, 1);
        return false;
    }).map(p => p.error);
}
