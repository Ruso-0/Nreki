/**
 * python-indentation.ts — the lines that Python refuses for their indentation.
 *
 * tree-sitter-python puts a line that is deeper than its block, or at a level that nothing opened, in the block it was
 * reading, and reports no error. Without a Python language server that code passed the syntax check and reached disk.
 */
import type Parser from "web-tree-sitter";
import type { AstError } from "../ast-sandbox.js";

/** Python 2 allowed it: in a file that already did it, one more line is no error of the edit. */
export const MIXED_TABS = "UNEXPECTED(mix of tabs and spaces in the indentation)";

/** Parts of a statement that go back to its column: `else`, `except`, the `def` below a decorator. */
const PART = /^(?:elif|else|except|except_group|finally)_clause$|^(?:decorator|function_definition|class_definition)$/;
const COMPOUND = /^(?:(?:if|for|while|try|with|match)_statement|(?:function|class|decorated)_definition|(?:case|elif|else|except|except_group|finally)_clause)$/;

/** An `else:` that the lines above leave without its statement: the grammar takes it for a variable with a type, `else: b()`. */
const STRAY = /(else|except|finally|try)[ \t]*:/y;

/** Where a line's code begins, as Python counts it: a tab goes up to the next multiple of 8, and also counts as 1. */
interface Level { column: number; narrow: number }

/** The level of a node that starts a line of Python; null when code, or a `\` above, goes before it. */
function levelOf(node: Parser.SyntaxNode, code: string): Level | null {
    const lineStart = node.startIndex - node.startPosition.column;
    const indentation = code.slice(lineStart, node.startIndex);
    if (!/^\uFEFF?[ \t\f]*$/.test(indentation) || /\\\r?\n$/.test(code.slice(Math.max(0, lineStart - 3), lineStart))) return null;
    let column = 0, narrow = 0;
    for (const mark of indentation) {
        if (mark === "\f") column = narrow = 0;
        else if (mark !== "\uFEFF") {
            column += mark === "\t" ? 8 - column % 8 : 1;
            narrow++;
        }
    }
    return { column, narrow };
}

/**
 * `located`: the tree has errors with a place of their own. After one, the grammar may put a line in a block that is not
 * its own, so the blocks that hold it are not judged.
 */
export function pythonIndentationErrors(root: Parser.SyntaxNode, code: string, located: boolean): AstError[] {
    const errors: AstError[] = [];
    let lines: string[] | undefined;
    const report = (node: Parser.SyntaxNode, nodeType: string) => {
        lines ??= code.split("\n");
        const { row, column } = node.startPosition;
        errors.push({ line: row + 1, column: column + 1, nodeType, context: lines[row] ?? "" });
    };
    const compare = (node: Parser.SyntaxNode, found: Level | null, expected: Level | null) => {
        if (!found || !expected) return;
        if (found.column !== expected.column) report(node, `UNEXPECTED(indentation of ${found.column}, its block has ${expected.column})`);
        else if (found.narrow !== expected.narrow) report(node, MIXED_TABS);
    };

    // The blocks still to be read, each with the level of the statement it belongs to.
    const pending: Array<{ block: Parser.SyntaxNode; header: Level | null }> = [{ block: root, header: null }];
    const readParts = (statement: Parser.SyntaxNode, level: Level | null) => {
        for (const part of statement.namedChildren) {
            if (part.type === "block") pending.push({ block: part, header: level });
            else if (PART.test(part.type)) {
                if (!located || !statement.hasError) compare(part, levelOf(part, code), level);
                readParts(part, level);
            }
        }
    };
    for (let next = pending.pop(); next; next = pending.pop()) {
        const { block, header } = next;
        const judged = !located || !block.hasError;
        let expected: Level | null = block === root ? { column: 0, narrow: 0 } : null;
        for (const statement of block.namedChildren) {
            if (statement.type === "comment") continue;
            const compound = COMPOUND.test(statement.type);
            const level = judged || compound ? levelOf(statement, code) : null;
            if (judged && level) {
                STRAY.lastIndex = statement.startIndex;
                const stray = compound ? null : STRAY.exec(code);
                if (stray) report(statement, `UNEXPECTED("${stray[1]}" without its statement)`);
                else if (expected) compare(statement, level, expected);
                else if (header && (level.column <= header.column || level.narrow <= header.narrow)) report(statement, MIXED_TABS);
                expected ??= level;
            }
            if (compound) readParts(statement, level);
        }
    }
    return errors.sort((a, b) => a.line - b.line);
}
