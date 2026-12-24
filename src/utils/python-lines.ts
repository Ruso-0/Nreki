/**
 * python-lines.ts — Python read line by line, as its tokenizer does: where a statement ends, and which ones are out of place.
 *
 * For text that is not a file yet: a payload, or one of several ways to indent a patch. Of a whole file, the tree says more
 * (python-indentation.ts).
 */

/** Where a line's code begins, as Python counts it: a tab goes up to the next multiple of 8, and also counts as 1. */
export interface Level { column: number; narrow: number }

/** The level of the code after these blanks, which may have a form feed or the mark that begins a file. */
export function levelAfter(blanks: string): Level {
    let column = 0, narrow = 0;
    for (const mark of blanks) {
        if (mark === "\f") column = narrow = 0;
        else if (mark !== "\uFEFF") {
            column += mark === "\t" ? 8 - column % 8 : 1;
            narrow++;
        }
    }
    return { column, narrow };
}

/**
 * Last physical line of the Python logical line that starts at `start` (open
 * brackets, triple-quoted strings and a trailing backslash join lines), and
 * whether that logical line ends with ":" — i.e. it is a block header.
 */
export function pythonLogicalLine(lines: string[], start: number): { end: number; opensBlock: boolean } {
    let depth = 0;
    let quote: string | null = null; // delimiter of the string being scanned
    for (let i = start; i < lines.length; i++) {
        const line = lines[i];
        let last = "";
        let j = 0;
        while (j < line.length) {
            const ch = line[j];
            if (quote !== null) {
                if (ch === "\\") { j += 2; continue; }
                if (line.startsWith(quote, j)) { j += quote.length; quote = null; last = "s"; continue; }
                j++;
                continue;
            }
            if (ch === "#") break;
            if (ch === '"' || ch === "'") {
                quote = line.startsWith(ch.repeat(3), j) ? ch.repeat(3) : ch;
                j += quote.length;
                continue;
            }
            if (ch === "(" || ch === "[" || ch === "{") depth++;
            else if (ch === ")" || ch === "]" || ch === "}") depth = Math.max(0, depth - 1);
            if (ch !== " " && ch !== "\t") last = ch;
            j++;
        }
        // Only a triple-quoted string spans lines.
        if (quote !== null && quote.length === 1) quote = null;
        if (depth === 0 && quote === null && last !== "\\") return { end: i, opensBlock: last === ":" };
    }
    return { end: lines.length - 1, opensBlock: false };
}

/** First declaration line after decorators, blank lines and comments. */
export function pythonHeaderLine(lines: string[]): number {
    let header = 0;
    while (header < lines.length) {
        const t = lines[header].trim();
        if (t === "" || t.startsWith("#")) header++;
        else if (t.startsWith("@")) header = pythonLogicalLine(lines, header).end + 1;
        else break;
    }
    return header;
}

/** A block that is open at some line: the level of its statements, and the first word of the last one. */
interface Block extends Level { word: string }

/** The blocks open at some line, the outermost first. `begins`: the last statement ended with ":", and one more begins. */
export interface OpenBlocks { blocks: Block[]; begins: boolean }

export const NO_BLOCKS: OpenBlocks = { blocks: [{ column: 0, narrow: 0, word: "" }], begins: false };

export interface Statements {
    /** The column of each one. */
    columns: number[];
    /** How many Python refuses where they are. */
    broken: number;
    /** How many come after a `return` or the like in their own block: Python takes them, and nobody writes them. */
    unreachable: number;
    /** By how many columns each block goes in. */
    steps: number[];
    /** What they leave open, and the line after the last one. */
    open: OpenBlocks;
    next: number;
}

/** The statements that each of these goes on from, at its own level. */
const GOES_ON = new Map<string, RegExp>([
    ["elif", /^(?:if|elif)$/], ["else", /^(?:if|elif|for|while|except)$/], ["except", /^(?:try|except)$/], ["finally", /^(?:try|except|else)$/],
]);

/** The statements of these lines, where `open` is what those above leave open. With `before`, only those that end above that line. */
export function readStatements(lines: string[], open: OpenBlocks, before = Infinity): Statements {
    const blocks = open.blocks.map(block => ({ ...block })), columns: number[] = [], steps: number[] = [];
    let { begins } = open, broken = 0, unreachable = 0, next = 0;
    while (next < lines.length) {
        const line = lines[next];
        if (/^\s*(?:#|$)/.test(line)) {
            next++;
            continue;
        }
        const { end, opensBlock } = pythonLogicalLine(lines, next);
        if (end >= before) break;
        const { column, narrow } = levelAfter(/^\s*/.exec(line)?.[0] ?? ""), word = /^\s*(?:async\s+)?(\w+|@)/.exec(line)?.[1] ?? "";
        const above = blocks[blocks.length - 1], decorated = above.word === "@" && (column < above.column || !/^(?:@|def|class)$/.test(word));
        if (begins !== column > above.column || decorated) broken++;
        else if (begins) steps.push(column - above.column);
        while (column < blocks[blocks.length - 1].column) blocks.pop();
        let block = blocks[blocks.length - 1];
        if (column > block.column) {
            // Out to a level that no block has, or deeper only when a tab counts as 8.
            if (block !== above || narrow <= block.narrow) broken++;
            block = { column, narrow, word: "" };
            blocks.push(block);
        } else if (narrow !== block.narrow) broken++;
        const goesOn = GOES_ON.get(word);
        if (goesOn && !goesOn.test(block.word)) broken++;
        else if (!goesOn && /^(?:return|raise|break|continue)$/.test(block.word)) unreachable++;
        block.word = word;
        begins = opensBlock;
        columns.push(column);
        next = end + 1;
    }
    return { columns, broken, unreachable, steps, open: { blocks, begins }, next };
}
