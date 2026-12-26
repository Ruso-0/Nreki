/**
 * Tests for safe-parse.ts — WASM-safe Tree-sitter parsing.
 *
 * Verifies that tree.delete() is ALWAYS called, once and never before the callback has finished:
 * - On successful callback
 * - On callback that throws
 * - On callback that returns a Promise (resolved)
 * - On callback that returns a Promise (rejected)
 */

import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import Parser from "web-tree-sitter";
import { safeParse } from "../src/utils/safe-parse.js";

let parser: Parser;

beforeAll(async () => {
    await Parser.init();
    parser = new Parser();
    parser.setLanguage(await Parser.Language.load(fileURLToPath(new URL("../wasm/tree-sitter-typescript.wasm", import.meta.url))));
});

/** How many times the last tree that a callback received was freed. */
let freed = 0;

const parse = <T>(source: string, callback: (tree: Parser.Tree) => T): T | null => safeParse(parser, source, tree => {
    freed = 0;
    const free = tree.delete.bind(tree);
    tree.delete = () => { freed++; free(); };
    return callback(tree);
});

describe("safeParse", () => {
    it("should return callback result on success", () => {
        const result = parse("const x = 1;", tree => {
            expect(tree.rootNode.text).toBe("const x = 1;");
            expect(freed).toBe(0);
            return 42;
        });

        expect(result).toBe(42);
        expect(freed).toBe(1);
    });

    it("should call tree.delete() even when callback throws", () => {
        expect(() => parse("broken", () => { throw new Error("callback exploded"); })).toThrow("callback exploded");
        expect(freed).toBe(1);
    });

    it("should keep the tree until a returned Promise resolves", async () => {
        const result = parse("const x = 1;", async tree => {
            await Promise.resolve();
            return tree.rootNode.text;
        });

        // safeParse returns the Promise directly
        expect(result).toBeInstanceOf(Promise);
        expect(freed).toBe(0);
        expect(await result).toBe("const x = 1;");
        expect(freed).toBe(1);
    });

    it("should call tree.delete() when Promise rejects", async () => {
        const result = parse("failing async", async () => {
            await Promise.resolve();
            throw new Error("async failure");
        });

        expect(result).toBeInstanceOf(Promise);
        expect(freed).toBe(0);
        await expect(result).rejects.toThrow("async failure");
        expect(freed).toBe(1);
    });

    it("should give the callback the tree of the source", () => {
        const declared = parse("function hello() {}", tree => tree.rootNode.namedChildren.map(node => node.type));

        expect(declared).toEqual(["function_declaration"]);
    });

    it("should handle callback returning null", () => {
        expect(parse("const x = 1;", () => null)).toBeNull();
        expect(freed).toBe(1);
    });

    it("should handle callback returning undefined", () => {
        expect(parse("const x = 1;", () => undefined)).toBeUndefined();
        expect(freed).toBe(1);
    });

    it("should handle empty source string", () => {
        expect(parse("", tree => tree.rootNode.type)).toBe("program");
        expect(freed).toBe(1);
    });
});
