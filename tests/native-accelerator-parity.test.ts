/**
 * The native accelerator (crates/nreki-core) against the JavaScript paths it
 * stands in for (src/native/accelerator.ts): every answer must be the same.
 * The differential tests need the addon (node scripts/build-native.mjs); the
 * subset translator and the NREKI_NATIVE=0 fallback are tested everywhere.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { findRegexMatchesInChunk, RegexMatchLimitExceeded, type RegexMatch } from "../src/utils/regex-worker.js";
import { nativeBackend, nativeRegexScan, nativeTopK, rustRegexSubset } from "../src/native/accelerator.js";

const hasAddon = nativeBackend() === "rust-napi";

/** The worker's answer for one text (findRegexMatchesInChunk follows the same rules), or "truncated". */
function jsScan(source: string, flags: string, text: string): RegexMatch[] | "truncated" {
    const r = findRegexMatchesInChunk(source, flags, text);
    return r.truncated ? "truncated" : r.matches;
}

/** The addon's answer: matches, null (the worker must scan it), "truncated", or "unsupported" (pattern). */
function nativeScan(source: string, flags: string, text: string): RegexMatch[] | null | "truncated" | "unsupported" {
    const scan = nativeRegexScan(source, flags);
    if (!scan) return "unsupported";
    try {
        return scan.scan([text])[0];
    } catch (err) {
        if (err instanceof RegexMatchLimitExceeded) return "truncated";
        throw err;
    }
}

function rng(seed: number): () => number {
    let s = seed >>> 0;
    return () => (s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 2 ** 32;
}
const pick = <T>(r: () => number, xs: readonly T[]): T => xs[Math.floor(r() * xs.length)];

function randomPattern(r: () => number, depth = 0): string {
    let out = "";
    for (let i = 0, n = 1 + Math.floor(r() * 4); i < n; i++) {
        const roll = r();
        let atom: string;
        if (roll < 0.35) atom = pick(r, ["a", "b", "c", "A", "x", " ", "-", "_", "1", "\\.", "\\-", "\\/", "]", "}"]);
        else if (roll < 0.55) atom = pick(r, ["\\d", "\\w", "\\s", "\\W", "\\D", "\\S", "."]);
        else if (roll < 0.7) {
            atom = pick(r, ["[abc]", "[a-c]", "[^a]", "[A-Za-z]", "[a-]", "[-x]", "[\\d_]", "[\\s\\S]", "[.]", "[a\\-c]", "[\\w-]",
                "[^\\W_]", "[^\\s]", "[[]", "[a&&k]", "[\\x41-\\x4b]", "[^ks]", "[\\S\\d]", "[^\\n]"]);
        }
        else if (roll < 0.8 && depth < 2) {
            atom = `${r() < 0.5 ? "(" : "(?:"}${randomPattern(r, depth + 1)}${r() < 0.4 ? `|${randomPattern(r, depth + 1)}` : ""})`;
        } else if (roll < 0.9) atom = pick(r, ["^", "$", "\\b", "\\B"]);
        else atom = pick(r, ["a", "b"]);
        if (!/^(?:\^|\$|\\b|\\B)$/.test(atom) && r() < 0.35) atom += pick(r, ["*", "+", "?", "{2}", "{1,3}", "{0,}", "*?", "+?", "??"]);
        out += atom;
    }
    return out;
}

function randomText(r: () => number): string {
    let s = "";
    for (let i = 0, n = Math.floor(r() * 40); i < n; i++) {
        s += pick(r, [
            "a", "b", "c", "A", "B", "x", "1", "2", " ", "\t", "-", "_", ".", "/", "]", "\n", "\n", "\r\n", "\r", "é",
            "ñ", "—", "\u00a0", "\u2028", "\ufeff", "中", "\u212a", "\u017f", "\u0085", "K", "k", "s", "S", "\u{1F600}", "\uD800",
        ]);
    }
    return s;
}

/** vector-index.ts searchQuery, as written there. */
function jsTopK(m: Int8Array, dim: number, q: readonly number[], k: number): { indices: number[]; scores: number[] } {
    const n = m.length / dim;
    const scores = new Float32Array(n);
    for (let i = 0; i < n; i++) {
        let s = 0;
        const off = i * dim;
        for (let j = 0; j < dim; j++) s += q[j] * m[off + j];
        scores[i] = s / 127;
    }
    const order = Array.from({ length: n }, (_, i) => i).sort((a, b) => scores[b] - scores[a]).slice(0, k);
    return { indices: order, scores: order.map(i => scores[i]) };
}

afterEach(() => {
    delete process.env.NREKI_NATIVE;
    vi.resetModules();
});

describe("rustRegexSubset: JavaScript's meaning, spelled out for Rust", () => {
    it("writes every atom as explicit code points, \\b as the ASCII boundary, every group without a capture", () => {
        expect(rustRegexSubset("a]b{c}", "", false)).toBe("a\\x{5d}b\\x{7b}c\\x{7d}");
        expect(rustRegexSubset("\\/x\\-", "", false)).toBe("\\x{2f}x\\x{2d}");
        expect(rustRegexSubset("(?<word>\\w+)", "", false)).toBe("(?:[0-9A-Z\\x{5f}a-z]+)");
        expect(rustRegexSubset("[-a&~]", "", false)).toBe("[\\x{26}\\x{2d}a\\x{7e}]");
        expect(rustRegexSubset("x{2,3}?", "gy", false)).toBe("x{2,3}?");
        expect(rustRegexSubset("x", "is", true)).toBe("(?m)[Xx]");
        expect(rustRegexSubset("x", "m", false)).toBe("x");
        expect(rustRegexSubset("\\bk\\B", "", false)).toBe("(?-u:\\b)k(?-u:\\B)");
        // Rust's (?i) would add K (U+212A); JavaScript without the u flag does not.
        expect(rustRegexSubset("k", "i", false)).toBe("[Kk]");
        // A surrogate is named by the stand-in the addon scans in its place (U+F0000 + unit - 0xD800).
        expect(rustRegexSubset("[^a]", "i", false)).toBe("[\\x{0}-\\x{40}B-\\x{60}b-\\x{d7ff}\\x{e000}-\\x{ffff}\\x{f0000}-\\x{f07ff}]");
        expect(rustRegexSubset(".", "", false)).toBe("[\\x{0}-\\x{9}\\x{b}-\\x{c}\\x{e}-\\x{2027}\\x{202a}-\\x{d7ff}\\x{e000}-\\x{ffff}\\x{f0000}-\\x{f07ff}]");
    });

    it("reads a class as JavaScript does without the v flag: `[`, `&&` and `~~` are characters", () => {
        expect(rustRegexSubset("[[]", "", false)).toBe("\\x{5b}");
        expect(rustRegexSubset("[a&&b~~]", "", false)).toBe("[\\x{26}a-b\\x{7e}]");
        expect(rustRegexSubset("[!--]", "", false)).toBe("[\\x{21}-\\x{2d}]");
    });

    it("leaves to JavaScript what it cannot spell out", () => {
        for (const source of [
            "(?=a)", "(?!a)", "(?<=a)b", "(?<!a)b", "(a)\\1", "\\k<n>", "\\p{L}", "\\u0041", "\\cA", "\\0", "\\A", "\\z",
            "é", "\\xe9", "[]", "[^]", "[a-c-e]", "[\\d-z]", "[a-\\d]", "[a--b]", "[\\b]", "[^\\s\\S]",
            "a**", "^*", "\\b+", "(a", "a)", "?", "(?<$x>a)",
        ]) {
            expect(rustRegexSubset(source, "", false), source).toBeNull();
        }
        for (const flags of ["u", "v", "d", "iu"]) expect(rustRegexSubset("a", flags, false), flags).toBeNull();
    });

    it("never repeats a group that can match the empty string (JavaScript ends the repetition there)", () => {
        for (const source of [
            "(.*?|\\w{2}]\\Bb){1,3}", "(a*)*", "(a|)+", "(?:\\b)*", "(?:)+", "(a?b?)+", "((a*))+",
            "(?:^|a){2}", "(a{0})+", "(a{0,3})+", "(?:a??)+", "(?:x(?:y|z*))?(?:q|$)+",
        ]) {
            expect(rustRegexSubset(source, "", false), source).toBeNull();
        }
        for (const source of ["(ab)+", "(a*b)+", "(?:a|b+)*", "(a{1,3})+", "(a*)", "(?:x*|y)z", "(a|b*c)?", "a*"]) {
            expect(rustRegexSubset(source, "", false), source).not.toBeNull();
        }
    });
});

describe("NREKI_NATIVE=0", () => {
    it("runs every engine in JavaScript", async () => {
        process.env.NREKI_NATIVE = "0";
        vi.resetModules();
        const accel = await import("../src/native/accelerator.js");
        expect(accel.nativeBackend()).toBe("js-fallback");
        expect(accel.nativeRegexScan("a", "")).toBeNull();
        expect(accel.nativeTopK(new Int8Array(4), 2, [1, 0], 1)).toBeNull();
    });
});

describe.skipIf(!hasAddon)("the addon gives the JavaScript answers", () => {
    const TEXTS = [
        "export const x = 1;\nexport y\n", "a\r\nb\r\n", "foo\nbar foo\r\nfoo", "", "\n\n\n", "ab abc abcd",
        "Word word WORD sword", "café x", "a\rb", "x\u2028y", "TAB\there", "end\r", "a]b{c}d}",
        "año — ñandú → ok\n// comentario: también", "\u00a0nbsp\u00a0 \ufeffbom\u3000", "\u212a \u017f \u0130 \u0131 k s K S",
        "x\u2028y\u2029z\u0085w", "中文 abc 中", "cafe\u0301 x", "emoji \u{1F600} x \u{1F44D}\u{1F3FD}.", "\u{1F600}\u{1F600}",
        "x\uD800y \uDC00",
    ];
    const PATTERNS: Array<[string, string]> = [
        ["^export", ""], ["foo$", ""], ["^$", ""], ["a|ab", ""], ["(a|ab)(c|bcd)", ""], ["a*", ""], ["", ""],
        ["\\bword\\b", "i"], ["[A-Z]+", "i"], ["(?<name>x)\\s*=", ""], ["x{2,3}?", ""], ["\\}", ""], ["a]b", ""],
        ["a{b", ""], ["a\\nb", ""], ["[\\s\\S]{3}", ""], ["^\\s*$", "m"], [".", "s"], ["\\w+$", ""], ["b\\r?\\n", ""],
        ["\\s+", ""], ["\\S+", ""], [".+", ""], ["[^a-z]+", "i"], ["k", "i"], ["s+", "i"], ["\\bcaf", ""], ["\\w+\\b", ""],
        ["[\\W]", "i"], ["\\B", ""], ["[^\\s\\w]", ""], ["\\D\\W", "is"],
    ];

    it("curated patterns: equal matches on every text the addon takes; the others go back", () => {
        let compared = 0;
        for (const [source, flags] of PATTERNS) {
            for (const text of TEXTS) {
                const native = nativeScan(source, flags, text);
                expect(native, `${source} /${flags}`).not.toBe("unsupported");
                if (native === null) continue;
                expect(native, `${JSON.stringify(source)} /${flags} on ${JSON.stringify(text)}`).toEqual(jsScan(source, flags, text));
                compared++;
            }
        }
        expect(compared).toBeGreaterThan(500);
        // What goes back to the worker: in the whole-text mode, a text with `\r` or
        // U+2028, where JavaScript's `^` and `$` also stop.
        expect(nativeScan("a\\nb", "", "a\r\nb")).toBeNull();
        expect(nativeScan("a\\nb", "", "x\u2028a\nb")).toBeNull();
        expect(nativeScan("b", "", "a\r\nb")).toEqual(jsScan("b", "", "a\r\nb"));
        expect(nativeScan("b", "", "a\rb")).toEqual(jsScan("b", "", "a\rb"));
        expect(nativeScan("x", "", "café x")).toEqual(jsScan("x", "", "café x"));
        // Outside the BMP: two UTF-16 units, each matched on its own, as in JavaScript.
        expect(nativeScan(".", "", "x \u{1F600}")).toEqual(jsScan(".", "", "x \u{1F600}"));
    });

    it("every UTF-16 unit, and pairs from outside the BMP: each set matches what JavaScript's matches, under every flag", () => {
        // One line per unit between two x, 2 000 lines a text (under the 10 000-match
        // limit). Lone surrogates reach Rust as U+FFFD, which every set here treats
        // alike; then a sample of characters outside the BMP.
        const units = Array.from({ length: 0x10000 }, (_, c) => String.fromCharCode(c)).filter(u => u !== "\n");
        for (let c = 0x10000; c <= 0x10ffff; c += 61) units.push(String.fromCodePoint(c));
        const texts: string[] = [];
        let lines: string[] = [];
        for (const unit of units) {
            lines.push(`x${unit}x`);
            if (lines.length === 2000) {
                texts.push(lines.join("\n"));
                lines = [];
            }
        }
        texts.push(lines.join("\n"));
        const sources = ["\\s", "\\S", "\\w", "\\W", "\\d", "\\D", ".", "[^a]", "[a-z]", "[^\\s\\d]", "[\\W_]", "k", "s", "[^k]", "\\b", "\\B", "[^\\x41-\\x5a]"];
        for (const source of sources) {
            for (const flags of ["", "i", "s", "is"]) {
                const scan = nativeRegexScan(source, flags);
                if (!scan) throw new Error(`${source} /${flags} left to JavaScript`);
                const found = scan.scan(texts);
                texts.forEach((text, k) => {
                    expect(found[k], `${source} /${flags}, text ${k}`).toEqual(jsScan(source, flags, text));
                });
            }
        }
    });

    it("random patterns and texts (seeded): equal wherever the addon answers", () => {
        const r = rng(20261204);
        let compared = 0;
        let unsupported = 0;
        for (let p = 0; p < 1500; p++) {
            const source = randomPattern(r);
            const flags = pick(r, ["", "", "i", "s", "is", "m"]);
            try {
                new RegExp(source, flags);
            } catch {
                continue;
            }
            for (let t = 0; t < 8; t++) {
                const text = randomText(r);
                const native = nativeScan(source, flags, text);
                if (native === "unsupported") { unsupported++; break; }
                if (native === null) continue;
                expect(native, `${JSON.stringify(source)} /${flags} on ${JSON.stringify(text)}`).toEqual(jsScan(source, flags, text));
                compared++;
            }
        }
        expect(compared).toBeGreaterThan(2000);
        expect(unsupported).toBeLessThan(600);
    });

    it("the 10 000-match limit falls where the worker's does", () => {
        expect(nativeScan("a", "", "a".repeat(10_001))).toBe("truncated");
        expect(jsScan("a", "", "a".repeat(10_001))).toBe("truncated");
        // 10 000 matches, the last one empty at the end: the worker stops before its check.
        expect(nativeScan("", "", "x".repeat(9_999))).toEqual(jsScan("", "", "x".repeat(9_999)));
        expect(nativeScan("", "", "x".repeat(10_000))).toBe("truncated");
        expect(jsScan("", "", "x".repeat(10_000))).toBe("truncated");
    });

    it("top K: the same indices and the same float scores, ties in row order", () => {
        const r = rng(7);
        for (const [n, dim] of [[1, 4], [500, 64], [3000, 1024]] as const) {
            const m = new Int8Array(n * dim);
            for (let i = 0; i < m.length; i++) m[i] = Math.floor(r() * 256) - 128;
            for (let i = 0; i + 1 < n && i < 100; i += 2) m.copyWithin((i + 1) * dim, i * dim, (i + 1) * dim); // exact ties
            const raw = Array.from({ length: dim }, () => r() - 0.5);
            const norm = Math.sqrt(raw.reduce((s, x) => s + x * x, 0)) || 1;
            const q = raw.map(x => x / norm);
            for (const k of [1, 7, n, n + 5]) {
                const native = nativeTopK(m, dim, q, k);
                const js = jsTopK(m, dim, q, k);
                expect(native?.indices, `n=${n} k=${k}`).toEqual(js.indices);
                expect(native?.scores.every((s, j) => Object.is(s, js.scores[j])), `n=${n} k=${k}`).toBe(true);
            }
        }
        expect(nativeTopK(new Int8Array(6), 4, [1, 0, 0, 0], 1)).toBeNull(); // not a whole number of rows
    });

    it("fast_grep with a regex: the same hits with and without the addon (ASCII, non-ASCII, CRLF and lone-CR files)", async () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-native-grep-"));
        try {
            fs.writeFileSync(path.join(root, "a.ts"), "export const alpha = 1;\nexport function beta() { return alpha; }\n");
            fs.writeFileSync(path.join(root, "b.ts"), "// café\nexport const gamma = 'é';\nexport const delta = 2;\n");
            fs.writeFileSync(path.join(root, "c.ts"), "export const eps = 3;\r\nexport const zeta = eps;\r\n");
            fs.writeFileSync(path.join(root, "d.ts"), "export const eta = 4;\rexport const theta = 5;\n");
            fs.writeFileSync(path.join(root, "e.ts"), "// \u{1F600}\nexport const iota = 6; // \u{1F600}\n");
            for (let i = 0; i < 150; i++) fs.writeFileSync(path.join(root, `f${i}.ts`), `export const beacon${i} = ${i};\n`);
            const grep = async (native: boolean) => {
                if (native) delete process.env.NREKI_NATIVE;
                else process.env.NREKI_NATIVE = "0";
                vi.resetModules();
                const { NrekiEngine } = await import("../src/engine.js");
                const accel = await import("../src/native/accelerator.js");
                const engine = new NrekiEngine({ dbPath: path.join(root, `.nreki-${native}.db`), watchPaths: [root] });
                try {
                    await engine.ensureIndexed();
                    const answers: Array<Awaited<ReturnType<typeof engine.fastGrep>>> = [];
                    for (const [query, limit] of [["export\\s+const\\s+\\w+", 500], ["^export", 3], ["const (eta|theta)", 50], ["beacon1\\d*", 5],
                    // Whole-text mode: the CRLF file goes to the worker, the batch's others stay native.
                    ["eps = 3;\\r?\\nexport const \\w+", 10], ["iota = \\d+; // \\S+", 10]] as const) {
                        answers.push(await engine.fastGrep(query, limit, { regex: true }));
                    }
                    return { backend: accel.nativeBackend(), answers };
                } finally {
                    engine.shutdown();
                }
            };
            const withJs = await grep(false);
            const withNative = await grep(true);
            expect(withJs.backend).toBe("js-fallback");
            expect(withNative.backend).toBe("rust-napi");
            expect(withNative.answers).toEqual(withJs.answers);
        } finally {
            fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        }
    }, 120_000);
});
