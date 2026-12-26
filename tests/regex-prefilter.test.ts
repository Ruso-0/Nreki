import { describe, expect, it } from "vitest";
import { regexCandidate } from "../src/search/regex-prefilter.js";
import { findRegexMatchesInChunk } from "../src/utils/regex-worker.js";
import { defined } from "./defined.js";

describe("regexCandidate", () => {
    it("requires only literals shared by every possible match of a branch", () => {
        const call = defined(regexCandidate("(?:read|write)File\\s*\\(|unlinkSync\\(", "m"));
        expect(call("writeFile (")).toBe(true);
        expect(call("unlinkSync(")).toBe(true);
        expect(call("File(")).toBe(false);
        expect(call("read(")).toBe(false);
        expect(call("writeFile")).toBe(false);
        expect(call("(File ... read")).toBe(true); // The scanner checks order and adjacency.
        const optional = defined(regexCandidate("pre(?:fix|\\d+)?X+end", ""));
        expect(optional("preXXend")).toBe(true);
        expect(optional("preend")).toBe(false);
        const mixed = defined(regexCandidate("(foo|\\d+)tail", ""));
        expect(mixed("9tail")).toBe(true);
        expect(mixed("foo")).toBe(false);
    });

    it.each([
        "", "foo|", "foo|\\d+", "|foo", "a*b?", "(?:abc){0,2}", "(?:abc|[0-9])+",
        "(?!foo)", "(?<=bar)", "(?=x)?", "^.{140,}$", "^$", "(?i:foo)", "[", "a".repeat(1025),
    ])("keeps all files for %j", source => {
        expect(regexCandidate(source, "")).toBeNull();
    });

    it("never treats a user quantifier, character class or alternation as executable filter syntax", () => {
        for (const flag of ["u", "iu", "v", "q", "ii"]) expect(regexCandidate("foo", flag)).toBeNull();
        const metacharacters = defined(regexCandidate("\\.\\*\\(a\\+\\)\\+\\|\\[Z\\]", "i"));
        expect(metacharacters(".*(A+)+|[z]")).toBe(true);
        expect(metacharacters("AAAZ")).toBe(false);
        expect(defined(regexCandidate("a{4294967295}b", "m"))("ab")).toBe(true);
        expect(defined(regexCandidate("(?:a|b)".repeat(60), ""))("a")).toBe(true);
        expect(defined(regexCandidate("(?<!bad)good(?!no)", ""))("good")).toBe(true);
    });

    it.each([
        ["Σ", "ς"], ["ς", "σ"], ["árbol", "ÁRBOL"], ["ß", "ß"], ["İ", "İ"],
        ["\\uD83D", "🚀"], ["\\uDE80", "🚀"], ["\\uD83D\\uDE80", "🚀"],
        ["\\\\foo", "\\FOO"], ["\\01", "\x01"], ["\\cA", "\x01"], ["\\8", "8"],
        ["\\c1", "\\c1"], ["\\u{2}", "uu"], ["\\k<foo>", "k<foo>"], ["\\p{L}", "p{L}"],
        ["\\xzz", "xzz"], ["\\377", "ÿ"], ["\\u0000", "\0"], ["\\uFEFF", "\uFEFF"],
    ])("matches the JS interpretation of %j under /i", (source, text) => {
        expect(findRegexMatchesInChunk(source, "i", text).matches.length).toBeGreaterThan(0);
        const filter = defined(regexCandidate(source, "i"));
        expect(filter(text)).toBe(true);
        expect(filter("")).toBe(false);
    });
});

// Each atom comes with a witness. Every generated pattern has a positive case,
// even those with backreferences, nested alternatives and explicit line breaks.
const atoms: [string, string][] = [
    ["alpha", "alpha"], ["XYZ", "XYZ"], ["\\x66oo", "foo"], ["\\u0062ar", "bar"],
    ["\\.", "."], ["\\(json\\)", "(json)"], ["a\\|b", "a|b"], ["🚀", "🚀"],
    ["Σ", "Σ"], ["árbol", "árbol"], ["\\141", "a"], ["\\0", "\0"],
    ["\\d{2}", "42"], ["[Qq]", "Q"], ["(?:yes|no)", "yes"], ["(?:f|)", "f"],
    ["\\uD800", "\ud800"], ["\\uDC00", "\udc00"],
];

function* patterns(): Generator<[string, string], void, void> {
    for (const [a, x] of atoms) for (const [b, y] of atoms) {
        yield [a + b, x + y];
        yield [a + "|" + b, y];
        yield ["(?:" + a + "|" + b + ")\\s*\\(", x + " ("];
        yield ["^(?:" + a + "|\\d+)" + b + "$", "9" + y];
        yield ["(?:" + a + ")?" + b, y];
        yield [a + "(?:" + b + "){0,3}", x];
        yield ["(?:" + a + "){1,2}?" + b, x + y];
        yield [a + "[\\s\\S]{1,3}" + b, x + "\r\n" + y];
        yield ["(?:(?:" + a + ")|(?!never)" + b + ")post", y + "post"];
        yield ["(?=" + a + ")" + a + "(?!(?:" + b + ")Z$)", x];
        yield ["(" + a + ")\\1(?:" + b + ")", x + x + y];
        yield ["(?<=(?:" + a + "))" + b, x + y];
        yield ["^" + a + "\\r?\\n" + b + "$", x + "\r\n" + y];
        yield ["^(?<word>" + a + ")-(?:" + b + ")-\\k<word>$", x + "-" + y + "-" + x];
    }
}

it("keeps every full-scan hit in 4,536 deterministic regexes with and without ignoreCase", () => {
    const seen = new Set<string>();
    let pairs = 0, filtered = 0, positives = 0;
    for (const [source, witness] of patterns()) {
        seen.add(source);
        const samples = [
            witness, "§" + witness, witness + "§", "\r\n" + witness + "\r\n",
            "x\n" + witness.toUpperCase() + "\n", "y\n" + witness.toLowerCase() + "\n",
            "Σσς\r\nΣσς", "42 Q 🚀", "α\u2028β\u2029", "abc\0foo", "\r\n", "",
        ];
        for (const flags of ["m", "im"]) {
            const filter = regexCandidate(source, flags);
            for (const text of samples) {
                pairs++;
                const match = findRegexMatchesInChunk(source, flags, text).matches.length > 0;
                if (match) positives++;
                if (text === witness && !match) throw new Error("Invalid witness " + JSON.stringify({ source, flags, text }));
                if (!filter || filter(text)) continue;
                filtered++;
                if (match) throw new Error("False negative " + JSON.stringify({ source, flags, text }));
            }
        }
    }
    expect(seen.size).toBe(4536);
    expect(pairs).toBe(108864);
    expect(positives).toBeGreaterThanOrEqual(2 * seen.size);
    expect(filtered).toBeGreaterThan(0);
});
