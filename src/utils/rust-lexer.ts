/** Tokens needed for lightweight module discovery and compatibility with the shipped Rust grammar. */
export interface RustToken { text: string; start: number }

export function rustTokens(source: string): RustToken[] {
    // Consume whole literals (including byte strings and chars) and raw identifiers.
    // A lifetime such as 'db has no closing apostrophe and remains separate tokens.
    const token = /\s+|\/\/[^\n]*|\/\*|(?:br|cr|r)(#*)"|(?:b|c)?"(?:\\[\s\S]|[^"\\])*(?:"|$)|b?'(?:\\(?:u\{[\da-fA-F_]+\}|x[\da-fA-F]{2}|[^\n])|[^'\\\n])'|(?:r#)?[_\p{ID_Start}][_\p{ID_Continue}]*|::|[\s\S]/uy;
    const out: RustToken[] = [];
    while (token.lastIndex < source.length) {
        const m = token.exec(source)!;
        if (/^\s/.test(m[0]) || m[0].startsWith("//")) continue;
        if (m[0] === "/*") {
            const delimiters = /\/\*|\*\//g;
            delimiters.lastIndex = token.lastIndex;
            let depth = 1;
            while (depth) {
                const d = delimiters.exec(source);
                if (!d) break;
                depth += d[0] === "/*" ? 1 : -1;
            }
            token.lastIndex = depth ? source.length : delimiters.lastIndex;
            continue;
        }
        if (m[1] !== undefined) {
            const end = '"' + m[1];
            const close = source.indexOf(end, token.lastIndex);
            token.lastIndex = close < 0 ? source.length : close + end.length;
        }
        out.push({ text: source.slice(m.index, token.lastIndex), start: m.index });
    }
    return out;
}

const RUST_CHAR_AFTER_QUOTE = /^(?:\\(?:u\{[\da-fA-F_]+\}|x[\da-fA-F]{2}|[^\n])|[^'\\\n])'/u;

/**
 * If `source[at]` (`'`) starts a Rust character literal (`'x'`, `'\n'`, `'\u{...}'`),
 * returns the index of its closing apostrophe. Returns -1 for lifetimes (`'a`, `'db`, `'_`).
 */
export function rustCharLiteralClose(source: string, at: number): number {
    const m = RUST_CHAR_AFTER_QUOTE.exec(source.slice(at + 1, at + 16));
    return m ? at + m[0].length : -1;
}

/**
 * If `source[at]` starts a Rust raw string literal (`r"..."`, `r#"..."#`, `br#"..."#`, `cr#"..."#`),
 * returns the index of its last closing character (`"` or `#`), or -1 otherwise.
 */
export function rustRawStringClose(source: string, at: number): number {
    const m = /^(?:br|cr|r)(#*)"/.exec(source.slice(at, at + 16));
    if (!m) return -1;
    const end = '"' + m[1];
    const close = source.indexOf(end, at + m[0].length);
    return close < 0 ? source.length - 1 : close + end.length - 1;
}

/** Mask only ASCII keywords. CRLF, Unicode, byte length and source coordinates stay identical. */
export function normalizeRust2024(source: string): string {
    if (!/\b(?:raw|unsafe|use|async)\b/.test(source)) return source;
    const tokens = rustTokens(source);
    const masked: RustToken[] = [];
    let depth = 0;
    let externOpen = -1;
    let externDepth = -1;
    for (let i = 0; i < tokens.length; i++) {
        const { text } = tokens[i];
        if (text === "unsafe" && tokens[i + 1]?.text === "extern") {
            const abi = tokens[i + 2]?.text;
            const open = abi && (abi.startsWith('"') || abi.startsWith("r")) ? i + 3 : i + 2;
            if (tokens[open]?.text === "{") {
                masked.push(tokens[i]);
                externOpen = open;
            }
        } else if (depth === externDepth && (text === "safe" || text === "unsafe") &&
            (tokens[i + 1]?.text === "fn" || tokens[i + 1]?.text === "static")) {
            masked.push(tokens[i]);
        } else if (text === "raw" && tokens[i - 1]?.text === "&") {
            const qualifier = tokens[i + 1];
            if (qualifier?.text === "const" || qualifier?.text === "mut") {
                masked.push(tokens[i]);
                if (qualifier.text === "const") masked.push(qualifier);
            }
        } else if (text === "use" && tokens[i + 1]?.text === "<" && tokens[i + 2]?.text === ">") {
            if (tokens[i - 1]?.text === "+") {
                masked.push(tokens[i - 1], tokens[i], tokens[i + 1], tokens[i + 2]);
                i += 2;
            } else if (tokens[i - 1]?.text === "impl" && tokens[i + 3]?.text === "+") {
                masked.push(tokens[i], tokens[i + 1], tokens[i + 2], tokens[i + 3]);
                i += 3;
            }
        } else if (text === "async" && (tokens[i + 1]?.text === "|" ||
            (tokens[i + 1]?.text === "move" && tokens[i + 2]?.text === "|"))) {
            masked.push(tokens[i]);
        }
        if (text === "{") {
            depth++;
            if (i === externOpen) externDepth = depth;
        } else if (text === "}") {
            if (depth === externDepth) externDepth = -1;
            depth--;
        }
    }
    if (!masked.length) return source;
    let cursor = 0;
    const parts: string[] = [];
    for (const { start, text } of masked) {
        parts.push(source.slice(cursor, start), " ".repeat(text.length));
        cursor = start + text.length;
    }
    return parts.join("") + source.slice(cursor);
}
