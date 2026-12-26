/**
 * safe-parse.ts - WASM-safe Tree-sitter parsing with automatic memory cleanup.
 *
 * Ensures tree.delete() is always called after parsing, preventing
 * WASM memory leaks from Tree-sitter trees that are not freed.
 */

import { createHash } from "node:crypto";
import type Parser from "web-tree-sitter";

type Tree = Parser.Tree;

/** What to tell of a text that the parser did not finish. */
export const UNFINISHED = "The parser did not get to the end of this text. Look for a block, a bracket or a quote left open.";

/** The texts that a grammar did not finish, so that each one takes its time only once. */
const unfinished = new Set<string>();

/** One text and one grammar: the number of states of its table tells a grammar from the others. */
const keyOf = (parser: Parser, source: string) =>
    `${parser.getLanguage().stateCount} ${createHash("sha256").update(source).digest("base64")}`;

/**
 * The tree, or null when the parser does not get to the end. tree-sitter 0.24 never comes back from some JavaScript and
 * TypeScript cut in the middle of a `catch`, and meanwhile the server answers nobody. Real files take 1 ms per KB at
 * most, and damaged ones up to 29. The second try, twice as long, is for a computer that was asleep or too busy.
 */
function parse(parser: Parser, source: string): Tree | null {
    if (unfinished.size > 0 && unfinished.has(keyOf(parser, source))) return null;
    for (const times of [1, 2]) {
        parser.setTimeoutMicros(times * (1_000_000 + 10 * source.length));
        try {
            return parser.parse(source);
        } catch (err) {
            // The library says no more than this when the time is up, and the next parse would go on from there.
            if (!(err instanceof Error) || err.message !== "Parsing failed") throw err;
            parser.reset();
        }
    }
    unfinished.add(keyOf(parser, source));
    return null;
}

/**
 * Parse source code and execute a callback with the resulting tree,
 * guaranteeing cleanup via tree.delete() in a finally block.
 *
 * @param parser - Initialized Tree-sitter parser with language set
 * @param source - Source code string to parse
 * @param callback - Function that receives the parsed tree and returns a result
 * @returns The result of the callback, or null when the parser did not get to the end of the source
 */
export function safeParse<T>(
    parser: Parser,
    source: string,
    callback: (tree: Tree) => T
): T | null {
    const tree = parse(parser, source);
    if (!tree) return null;
    let result: T;
    try {
        result = callback(tree);
    } catch (err) {
        tree.delete();
        throw err;
    }

    // If callback returned a Promise, defer tree.delete() until it settles
    const free = () => tree.delete();
    if (result instanceof Promise) result.then(free, free);
    else free();
    return result;
}
