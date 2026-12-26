/**
 * load-package.ts — the packages that NREKI loads when it needs them, and not at the start: each takes 10 ms or more.
 * Only expose the entry points that NREKI uses. An incompatible installation fails at load time.
 */
import { createRequire } from "node:module";

/** Flow's own parser. Its package has no types: this is what NREKI asks of it. */
interface HermesParser {
    parse(code: string, options: { flow: "all"; sourceType: "unambiguous"; allowReturnOutsideFunction: boolean }): void;
}

interface Packages {
    "tiktoken": Pick<typeof import("tiktoken"), "get_encoding" | "Tiktoken">;
    "@babel/parser": Pick<typeof import("@babel/parser"), "parse">;
    "hermes-parser": HermesParser;
}

const requirePackage: <Name extends keyof Packages>(name: Name) => Packages[Name] | null = createRequire(import.meta.url);

export function loadPackage<Name extends keyof Packages>(name: Name): Packages[Name] {
    const loaded = requirePackage(name);
    if (typeof loaded === "object" && loaded !== null) {
        if (name === "tiktoken") {
            if ("get_encoding" in loaded && typeof loaded.get_encoding === "function"
                && "Tiktoken" in loaded && typeof loaded.Tiktoken === "function"
                && typeof loaded.Tiktoken.prototype?.encode_ordinary === "function") return loaded;
        } else if ("parse" in loaded && typeof loaded.parse === "function") return loaded;
    }
    throw new TypeError(`Missing or incompatible exports of ${name}`);
}
