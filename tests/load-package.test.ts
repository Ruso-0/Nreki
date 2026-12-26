import { expect, it, vi } from "vitest";
import { loadPackage } from "../src/utils/load-package.js";

vi.mock(import("node:module"), async importOriginal => {
    const actual = await importOriginal();
    return {
        ...actual,
        createRequire: (from: string | URL) => Object.assign((name: string) => {
            if (name === "hermes-parser") return null;
            if (name === "@babel/parser") return { parse: true };
            return { get_encoding: () => null, Tiktoken: class {} };
        }, actual.createRequire(from)),
    };
});

it("rejects an incompatible parser or tokenizer when loaded", () => {
    expect(() => loadPackage("hermes-parser")).toThrow(/hermes-parser/);
    expect(() => loadPackage("@babel/parser")).toThrow(/@babel\/parser/);
    expect(() => loadPackage("tiktoken")).toThrow(/tiktoken/);
});
