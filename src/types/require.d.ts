/** What NREKI loads with require(). Without this, TypeScript gives `any` for every module that it loads. */
declare namespace NodeJS {
    interface Require {
        (id: "tiktoken"): typeof import("tiktoken");
        (id: "@babel/parser"): typeof import("@babel/parser");
        /** Flow's own parser. Its package has no types. */
        (id: "hermes-parser"): {
            parse(code: string, options: { flow: "all"; sourceType: "unambiguous"; allowReturnOutsideFunction: boolean }): object;
        };
    }
}
