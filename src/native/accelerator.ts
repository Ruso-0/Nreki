/**
 * accelerator.ts — NREKI's optional native accelerator (crates/nreki-core, napi-rs).
 *
 * Two engines, each with the results of the JavaScript path it stands in for
 * (tests/native-accelerator-parity.test.ts):
 * - RegexScanner: fast_grep's regex, over the texts of a batch in parallel and
 *   in linear time. rustRegexSubset rewrites the pattern with JavaScript's
 *   meaning spelled out (explicit character sets, the ASCII `\b`); a pattern it
 *   cannot rewrite stays with the worker, and so does, in the worker's whole-text
 *   mode, a text with `\r`, U+2028 or U+2029.
 * - dotTopK: the Voyage index's int8 scores and top K, rows in parallel, each
 *   row summed in JavaScript's order, so every score is the same float.
 *
 * Without an addon built for this platform (scripts/build-native.mjs), or with
 * NREKI_NATIVE=0, every function here returns null and the JavaScript path runs.
 * The loader accepts a regular file at crates/nreki-core/<addon> whose parent
 * resolves inside this checkout. Loading @nreki/core-<platform> packages will
 * require a published scope, versions pinned in optionalDependencies and
 * resolution confined to this package's own node_modules.
 */
import fs from "fs";
import { createRequire } from "module";
import path from "path";
import { fileURLToPath } from "url";
import { logger } from "../utils/logger.js";
import { isMultilineRegexPattern, RegexMatchLimitExceeded, type RegexMatch } from "../utils/regex-worker.js";
import { messageOf } from "../utils/errors.js";

/** The addon's abiVersion(): one built for another NREKI version is not loaded. */
const ABI_VERSION = 2;
/** The worker's limit: past it a text's inventory is incomplete (regex-worker.ts). */
const MAX_MATCHES = 10_000;

interface NativeTextScan {
    truncated: boolean;
    starts: number[];
    ends: number[];
}

interface NativeRegexScanner {
    scan(texts: string[]): Array<NativeTextScan | null>;
}

interface NativeBinding {
    abiVersion(): number;
    RegexScanner: {
        new (pattern: string, multiline: boolean, maxMatches: number): NativeRegexScanner;
        readonly prototype: NativeRegexScanner;
    };
    dotTopK(matrix: Int8Array, dim: number, query: Float64Array, k: number): { indices: number[]; scores: number[] };
}

/** What an addon has. One built for another NREKI version may lack any of it. */
export type Addon = Partial<NativeBinding>;

const isBinding = (addon: Addon | null): addon is NativeBinding =>
    typeof addon?.abiVersion === "function" && typeof addon.dotTopK === "function"
    && typeof addon.RegexScanner?.prototype?.scan === "function" && typeof addon.RegexScanner === "function";

/** The addon's file name for this platform, as napi-rs names it. */
export function addonFileName(platform: string = process.platform, arch: string = process.arch): string {
    let abi = "";
    if (platform === "win32") abi = "-msvc";
    if (platform === "linux") {
        const report: { header?: { glibcVersionRuntime?: string } } | undefined = process.report?.getReport();
        abi = report?.header?.glibcVersionRuntime ? "-gnu" : "-musl";
    }
    return `nreki-core.${platform}-${arch}${abi}.node`;
}

let binding: NativeBinding | null | undefined;

function loadBinding(): NativeBinding | null {
    if (process.env.NREKI_NATIVE === "0") return null;
    // The addon a checkout built (dist/native and src/native sit at the same depth).
    const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
    let file: string;
    try {
        const root = fs.realpathSync.native(packageRoot);
        const dir = fs.realpathSync.native(path.join(root, "crates", "nreki-core"));
        const relative = path.relative(root, dir);
        if (relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) return null;
        file = path.join(dir, addonFileName());
        if (!fs.lstatSync(file).isFile()) return null;
    } catch {
        return null; // not built for this platform
    }
    try {
        const load: (addon: string) => Addon | null = createRequire(import.meta.url);
        const mod = load(file);
        if (isBinding(mod) && mod.abiVersion() === ABI_VERSION) {
            logger.debug(`Native accelerator loaded: ${file}`);
            return mod;
        }
    } catch (err) {
        logger.warn(`Native accelerator ${file} failed to load (JavaScript runs): ${messageOf(err)}`);
        return null;
    }
    logger.warn(`Native accelerator ${file} was built for another NREKI version: ignored (JavaScript runs).`);
    return null;
}

function nativeBinding(): NativeBinding | null {
    if (binding === undefined) binding = loadBinding();
    return binding;
}

/** What runs fast_grep's regex and the Voyage top K: shown by nreki_guard status. */
export function nativeBackend(): "rust-napi" | "js-fallback" {
    return nativeBinding() ? "rust-napi" : "js-fallback";
}

// ─── Regex ──────────────────────────────────────────────────────────

/** Sets of UTF-16 code units: sorted, disjoint [first, last] ranges within the BMP. */
type CodeSet = ReadonlyArray<readonly [number, number]>;

function codeSet(ranges: Iterable<readonly [number, number], void, void>): CodeSet {
    const out: Array<[number, number]> = [];
    for (const [lo, hi] of [...ranges].sort((a, b) => a[0] - b[0])) {
        const last = out[out.length - 1];
        if (last && lo <= last[1] + 1) last[1] = Math.max(last[1], hi);
        else out.push([lo, hi]);
    }
    return out;
}

function complement(set: CodeSet): CodeSet {
    const out: Array<[number, number]> = [];
    let next = 0;
    for (const [lo, hi] of set) {
        if (lo > next) out.push([next, lo - 1]);
        next = Math.max(next, hi + 1);
    }
    if (next <= 0xffff) out.push([next, 0xffff]);
    return out;
}

/**
 * The i flag without u, on the sets built here: an ASCII letter also matches its
 * other case, and nothing else changes. JavaScript never canonicalizes a
 * non-ASCII character to ASCII, and every set here holds all non-ASCII
 * characters or none, apart from `\s`'s spaces, which have no case.
 */
function bothCases(set: CodeSet): CodeSet {
    const other: Array<readonly [number, number]> = [];
    for (const [lo, hi] of set) {
        for (const [first, last, shift] of [[0x41, 0x5a, 0x20], [0x61, 0x7a, -0x20]] as const) {
            const a = Math.max(lo, first);
            const b = Math.min(hi, last);
            if (a <= b) other.push([a + shift, b + shift]);
        }
    }
    return codeSet([...set, ...other]);
}

const DIGIT: CodeSet = [[0x30, 0x39]];
const WORD: CodeSet = [[0x30, 0x39], [0x41, 0x5a], [0x5f, 0x5f], [0x61, 0x7a]];
/** `\s` without the u flag: WhiteSpace and LineTerminator (the parity test checks every BMP unit). */
const SPACE: CodeSet = [
    [0x09, 0x0d], [0x20, 0x20], [0xa0, 0xa0], [0x1680, 0x1680], [0x2000, 0x200a],
    [0x2028, 0x2029], [0x202f, 0x202f], [0x205f, 0x205f], [0x3000, 0x3000], [0xfeff, 0xfeff],
];
/** What `.` refuses without the s flag. */
const LINE_END: CodeSet = [[0x0a, 0x0a], [0x0d, 0x0d], [0x2028, 0x2029]];
const ESCAPE_SETS = new Map<string, CodeSet>([
    ["d", DIGIT], ["D", complement(DIGIT)], ["w", WORD], ["W", complement(WORD)], ["s", SPACE], ["S", complement(SPACE)],
]);
const CONTROL_ESCAPES = new Map([["t", 0x09], ["n", 0x0a], ["v", 0x0b], ["f", 0x0c], ["r", 0x0d]]);
/** Escaped metacharacters: the character itself. */
const META_ESCAPES = new Set([..."\\.*+?()[]{}|^$/-"]);
/** The character an escape at `i` (a backslash) stands for, when its JavaScript meaning is known here. */
function escapedChar(source: string, i: number): { code: number; end: number } | null {
    const n = source[i + 1];
    if (n === undefined) return null;
    const control = CONTROL_ESCAPES.get(n);
    if (control !== undefined) return { code: control, end: i + 2 };
    if (META_ESCAPES.has(n)) return { code: n.charCodeAt(0), end: i + 2 };
    const hex = /^x([0-7][0-9a-fA-F])/.exec(source.slice(i + 1));
    return hex ? { code: parseInt(hex[1], 16), end: i + 4 } : null; // \u, \c, \k, \p, digits, \A, \z…: JavaScript only
}

type ClassItem = { kind: "char"; code: number; end: number } | { kind: "set"; set: CodeSet; end: number };

/**
 * Where the addon puts the UTF-16 unit U+D800 (STAND_IN_BASE in scan.rs): it
 * scans each surrogate as a character of its own, U+F0000 + unit - 0xD800.
 */
const STAND_IN_BASE = 0xf0000;

/**
 * A set in Rust's syntax as explicit code points (no Rust class or case rule
 * applies), surrogates named by their stand-ins; null when empty.
 */
function rustSet(set: CodeSet): string | null {
    const char = (c: number): string => (c < 0x80 && /[0-9A-Za-z]/.test(String.fromCharCode(c)) ? String.fromCharCode(c) : `\\x{${c.toString(16)}}`);
    const parts: Array<[number, number]> = [];
    for (const [lo, hi] of set) {
        if (lo <= Math.min(hi, 0xd7ff)) parts.push([lo, Math.min(hi, 0xd7ff)]);
        if (Math.max(lo, 0xe000) <= hi) parts.push([Math.max(lo, 0xe000), hi]);
        // Rust refuses a surrogate in a class; the addon's text holds its stand-in.
        const first = Math.max(lo, 0xd800);
        const last = Math.min(hi, 0xdfff);
        if (first <= last) parts.push([STAND_IN_BASE + first - 0xd800, STAND_IN_BASE + last - 0xd800]);
    }
    if (parts.length === 0) return null;
    if (parts.length === 1 && parts[0][0] === parts[0][1]) return char(parts[0][0]);
    return `[${parts.map(([a, b]) => (a === b ? char(a) : `${char(a)}-${char(b)}`)).join("")}]`;
}

/** One element of a class at `j`: a character, or the set of a class escape. */
function classItem(source: string, j: number): ClassItem | null {
    const d = source[j];
    if (d === undefined || d === "]") return null;
    if (d !== "\\") return { kind: "char", code: d.charCodeAt(0), end: j + 1 };
    const set = ESCAPE_SETS.get(source[j + 1] ?? "");
    if (set) return { kind: "set", set, end: j + 2 };
    const escaped = escapedChar(source, j); // not \b: a backspace in a class, JavaScript only
    return escaped ? { kind: "char", code: escaped.code, end: escaped.end } : null;
}

/** The set a class `[...]` at `i` matches in JavaScript (the i flag applied), or null when unsure. */
function classSet(source: string, i: number, caseless: boolean): { set: CodeSet; end: number } | null {
    let j = i + 1;
    const negated = source[j] === "^";
    if (negated) j++;
    if (source[j] === "]") return null; // [] and [^]: JavaScript only
    const members: Array<readonly [number, number]> = [];
    let prev: "start" | "char" | "set" | "range" = "start";
    let lastCode = 0;
    for (;;) {
        const d = source[j];
        if (d === undefined) return null;
        if (d === "]") {
            const set = caseless ? bothCases(codeSet(members)) : codeSet(members);
            return { set: negated ? complement(set) : set, end: j + 1 };
        }
        if (d === "-") {
            const closing = source[j + 1] === "]";
            if (prev === "char" && !closing) {
                const to = classItem(source, j + 1);
                if (!to || to.kind !== "char" || to.code < lastCode) return null;
                members.push([lastCode, to.code]);
                j = to.end;
                prev = "range";
                continue;
            }
            if (prev !== "start" && !closing) return null; // after a range or a class escape: Annex B reading
            members.push([0x2d, 0x2d]);
            j++;
            prev = "char";
            lastCode = 0x2d;
            continue;
        }
        const item = classItem(source, j);
        if (!item) return null;
        if (item.kind === "char") {
            members.push([item.code, item.code]);
            lastCode = item.code;
        } else {
            members.push(...item.set);
        }
        j = item.end;
        prev = item.kind;
    }
}

/**
 * `source` rewritten for Rust with JavaScript's meaning spelled out, for the
 * addon's texts (one character per UTF-16 unit, a surrogate scanned as its
 * stand-in), else null: every atom is an explicit set of code points (`\w`, `\s`,
 * `.`, classes, the i flag), `\b` the ASCII word boundary, every group
 * non-capturing. Flags: i, s and m only (m means nothing line by line);
 * `multiline` is the worker's whole-text mode.
 */
export function rustRegexSubset(source: string, flags: string, multiline: boolean): string | null {
    const f = flags.replace(/[gy]/g, "");
    if (!/^[ims]*$/.test(f) || !/^[\x00-\x7f]*$/.test(source)) return null;
    const caseless = f.includes("i");
    const dotAll = f.includes("s");
    const atom = (set: CodeSet): string | null => rustSet(caseless ? bothCases(set) : set);
    let out = "";
    // What the last token was: a quantifier may only follow an atom, a lazy `?` only a quantifier.
    let last: "open" | "atom" | "assertion" | "quantifier" | "lazy" = "open";
    // ECMAScript ends a repetition at an empty iteration, Rust does not: an item that
    // can match the empty string is never repeated here. `nullable`: can the last
    // item (null: none since the last `(` or `|`). Per open group, `seq`: can every
    // item of the current branch; `alt`: could one of its finished branches.
    let frame = { seq: true, alt: false };
    const outer: Array<{ seq: boolean; alt: boolean }> = [];
    let nullable: boolean | null = null;
    for (let i = 0; i < source.length;) {
        const c = source[i];
        const braced = c === "{" ? /^\{\d+(?:,\d*)?\}/.exec(source.slice(i)) : null;
        if (c === "*" || c === "+" || c === "?" || braced) {
            if (c === "?" && last === "quantifier") {
                out += "?";
                i++;
                last = "lazy";
                continue;
            }
            if (last !== "atom" || nullable) return null;
            const token = braced ? braced[0] : c;
            out += token;
            i += token.length;
            last = "quantifier";
            nullable = (braced ? parseInt(token.slice(1), 10) : c === "+" ? 1 : 0) === 0;
            continue;
        }
        if (nullable !== null) frame.seq = frame.seq && nullable;
        nullable = null;
        if (c === "\\") {
            const n = source[i + 1];
            if (n === undefined) return null;
            if (n === "b" || n === "B") {
                out += `(?-u:\\${n})`; // JavaScript's word characters are ASCII without the u flag
                i += 2;
                last = "assertion";
                nullable = true;
                continue;
            }
            const item = classItem(source, i);
            const text = item && atom(item.kind === "set" ? item.set : [[item.code, item.code]]);
            if (!item || !text) return null;
            out += text;
            i = item.end;
            last = "atom";
            nullable = false;
            continue;
        }
        if (c === "[") {
            const cls = classSet(source, i, caseless);
            const text = cls && rustSet(cls.set);
            if (!cls || !text) return null;
            out += text;
            i = cls.end;
            last = "atom";
            nullable = false;
            continue;
        }
        if (c === "(") {
            if (source[i + 1] === "?") {
                const named = /^\(\?<([A-Za-z_][A-Za-z0-9_]*)>/.exec(source.slice(i));
                if (source.startsWith("(?:", i)) {
                    out += "(?:";
                    i += 3;
                } else if (named) {
                    out += "(?:"; // a name changes no match, and Rust refuses one used twice
                    i += named[0].length;
                } else {
                    return null; // lookarounds and anything else after "(?"
                }
            } else {
                out += "(?:";
                i++;
            }
            outer.push(frame);
            frame = { seq: true, alt: false };
            last = "open";
            continue;
        }
        if (c === ")") {
            const parent = outer.pop();
            if (!parent) return null;
            nullable = frame.alt || frame.seq;
            frame = parent;
            out += ")";
            i++;
            last = "atom";
            continue;
        }
        if (c === "|") {
            frame.alt = frame.alt || frame.seq;
            frame.seq = true;
            out += "|";
            i++;
            last = "open";
            continue;
        }
        if (c === "^" || c === "$") {
            nullable = true;
            out += c;
            i++;
            last = "assertion";
            continue;
        }
        // `.`, or a literal: JavaScript (Annex B) also reads `]`, `}` and a `{` that
        // is no quantifier as literals.
        const code = c.charCodeAt(0);
        const literal = c === "." ? rustSet(dotAll ? [[0, 0xffff]] : complement(LINE_END)) : atom([[code, code]]);
        if (literal === null) return null;
        nullable = false;
        out += literal;
        i++;
        last = "atom";
    }
    if (outer.length > 0) return null;
    return multiline ? `(?m)${out}` : out;
}

/** fast_grep's regex in the addon, for the texts it can take. */
export interface NativeRegexScan {
    /**
     * Per text: its matches as the regex worker returns them, or null when the
     * worker must scan it. Throws RegexMatchLimitExceeded as the worker does.
     */
    scan(texts: readonly string[]): Array<RegexMatch[] | null>;
}

/** The addon's scanner for this pattern, or null: no addon, or a pattern for the worker. */
export function nativeRegexScan(source: string, flags: string): NativeRegexScan | null {
    const native = nativeBinding();
    if (!native) return null;
    const multiline = isMultilineRegexPattern(source);
    const pattern = rustRegexSubset(source, flags, multiline);
    if (pattern === null) return null;
    // The worker's own flags: a pattern JavaScript rejects stays with the worker, which reports why.
    const jsFlags = multiline
        ? [...new Set((flags.replace(/y/g, "") + "gm").split(""))].join("")
        : [...new Set((flags.replace(/[my]/g, "") + "g").split(""))].join("");
    let scanner: NativeRegexScanner;
    try {
        new RegExp(source, jsFlags);
        scanner = new native.RegexScanner(pattern, multiline, MAX_MATCHES);
    } catch {
        return null;
    }
    return {
        scan(texts) {
            let scans: Array<NativeTextScan | null>;
            try {
                scans = scanner.scan([...texts]);
            } catch {
                return texts.map(() => null); // the addon failed: the worker answers instead
            }
            return scans.map((found, k) => {
                if (found === null) return null;
                if (found.truncated) throw new RegexMatchLimitExceeded();
                const text = texts[k];
                return found.starts.map((at, j) => ({ at, len: Math.max(1, found.ends[j] - at), value: text.slice(at, found.ends[j]) }));
            });
        },
    };
}

// ─── Vector top K ───────────────────────────────────────────────────

/** The Voyage index's top k (vector-index.ts), or null without the addon. */
export function nativeTopK(matrix: Int8Array, dim: number, query: ArrayLike<number>, k: number): { indices: number[]; scores: number[] } | null {
    const native = nativeBinding();
    if (!native) return null;
    try {
        return native.dotTopK(matrix, dim, Float64Array.from(query), k);
    } catch {
        return null;
    }
}
