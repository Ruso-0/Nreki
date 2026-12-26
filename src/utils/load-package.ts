/**
 * load-package.ts — the packages that NREKI loads when it needs them, and not at the start: each takes 10 ms or more.
 * require() gives `any` for all of them. Here each one has the types that it publishes.
 */
import { createRequire } from "node:module";

/** Flow's own parser. Its package has no types: this is what NREKI asks of it. */
interface HermesParser {
    parse(code: string, options: { flow: "all"; sourceType: "unambiguous"; allowReturnOutsideFunction: boolean }): { type: "Program" };
}

interface Packages {
    "tiktoken": typeof import("tiktoken");
    "@babel/parser": typeof import("@babel/parser");
    "hermes-parser": HermesParser;
}

export const loadPackage: <Name extends keyof Packages>(name: Name) => Packages[Name] = createRequire(import.meta.url);
