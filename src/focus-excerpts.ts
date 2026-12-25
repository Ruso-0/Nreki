import type { ParsedChunk } from "./parser.js";
import { estimateTokens } from "./utils/token-estimator.js";

// Opening delimiters, preprocessing numbers, identifiers, then longest punctuator first.
const cTokenStart = new RegExp([
    /(?:u8|[uUL])?R"(?<delimiter>[^\s()\\]{0,16})\(|\/\*|\/\/[^\r\n]*|(?:u8|[uUL])?(?<quote>["'])/.source,
    /(?<number>\d|\.\d)[\p{ID_Continue}.'$]*|[\p{ID_Start}_$][\p{ID_Continue}$]*/u.source,
    /%:%:|<=>|<<=|>>=|->\*|\.\.\.|\.\*|->|::|\+\+|--|<<|>>|&&|\|\||##|<:|:>|<%|%>|%:|[=!<>+\-*/%&|^]=|[^\s]/.source,
].join("|"), "gu");

type CToken = { text: string; index: number };

/** Skip comments and literals atomically, including large initializers, without a regex backtracking stack. */
function* cTokens(source: string): Generator<CToken, void, void> {
    const lexer = new RegExp(cTokenStart);
    const numberTail = /[\p{ID_Continue}.'$]*/uy;
    let token: RegExpExecArray | null;
    while ((token = lexer.exec(source)) !== null) {
        const prefix = token[0];
        const groups = token.groups ?? {};
        if (groups.delimiter !== undefined || prefix === "/*") {
            const delimiter = prefix === "/*" ? "*/" : ")" + groups.delimiter + '"';
            const end = source.indexOf(delimiter, lexer.lastIndex);
            lexer.lastIndex = end < 0 ? source.length : end + delimiter.length;
        } else if (groups.quote) {
            const quote = groups.quote;
            let close = source.indexOf(quote, lexer.lastIndex);
            while (close >= 0) {
                let start = close;
                while (start > lexer.lastIndex && source[start - 1] === "\\") start--;
                if ((close - start) % 2 === 0) break;
                close = source.indexOf(quote, close + 1);
            }
            lexer.lastIndex = close < 0 ? source.length : close + 1;
        } else if (groups.number) {
            while (/[eEpP]/.test(source[lexer.lastIndex - 1]) && (source[lexer.lastIndex] === "+" || source[lexer.lastIndex] === "-")) {
                numberTail.lastIndex = lexer.lastIndex + 1;
                numberTail.exec(source);
                lexer.lastIndex = numberTail.lastIndex;
            }
        }
        yield { index: token.index, text: source.slice(token.index, lexer.lastIndex) };
    }
}

type Columns = { start: number; end: number };

/** First match per physical source line. The ninth hit establishes that the response was capped. */
function spacedCMatches(source: string, terms: string[]): Map<number, Columns> {
    const hits = new Map<number, Columns>();
    const recent: CToken[] = [];
    let row = 0, start = 0, newline = source.indexOf("\n");
    for (const token of cTokens(source)) {
        while (newline >= 0 && token.index > newline) {
            row++;
            start = newline + 1;
            newline = source.indexOf("\n", start);
            recent.length = 0;
        }
        if (hits.has(row)) continue;
        if (recent.length === terms.length) recent.shift();
        recent.push(token);
        if (recent.length === terms.length && terms.every((term, i) => recent[i].text === term)) {
            hits.set(row, { start: recent[0].index - start, end: token.index + token.text.length - start });
            if (hits.size === 9) break;
        }
    }
    return hits;
}

/** Source windows for a literal lookup. Receipts cover only windows delivered verbatim. */
export function focusExcerpts(
    chunks: ReadonlySet<Pick<ParsedChunk, "rawCode" | "symbolName" | "startLine" | "startIndex" | "endIndex">>,
    literal: string,
    extension: string,
    matchMode: "text" | "c-number" = "text",
) {
    const blocks: string[] = [];
    const delivered: Array<{ start: number; body: string }> = [];
    let remainingTokens = 960;
    let hits = 0;
    let omitted = false;
    let skippedSpliced = false;
    let coveredEnd = -1;
    const ordered = [...chunks].sort((a, b) => a.startIndex - b.startIndex || b.endIndex - a.endIndex);
    const useSpacing = /^\.(?:c|h|cc|cpp|cxx|hh|hpp|hxx)$/.test(extension) && !ordered.some(c => c.rawCode.includes(literal));
    const queryTokens = useSpacing ? Array.from(cTokens(literal), token => token.text) : [];
    const terms = matchMode === "c-number" ? [literal] : queryTokens.length > 1 ? queryTokens : null;
    for (const chunk of ordered) {
        if (chunk.endIndex <= coveredEnd) continue; // A selected parent already covers this member.
        coveredEnd = chunk.endIndex;
        // Line splicing happens before C tokenization and can even extend a // comment.
        if (terms && /\\\r?\n/.test(chunk.rawCode)) { skippedSpliced = true; continue; }
        const lines = chunk.rawCode.split(/\r?\n/);
        const columns = terms ? spacedCMatches(chunk.rawCode, terms) : undefined;
        const windows: Array<{ first: number; last: number; match: number }> = [];
        for (let i = 0; i < lines.length; i++) {
            if (columns ? !columns.has(i) : !lines[i].includes(literal)) continue;
            if (hits === 8) { omitted = true; break; }
            hits++;
            const first = Math.max(0, i - 2);
            const last = Math.min(i + 2, lines.length - 1);
            const previous = windows.at(-1);
            if (previous && first <= previous.last + 1) previous.last = last;
            else windows.push({ first, last, match: i });
        }
        for (const { first, last, match } of windows) {
            const rows = lines.slice(first, last + 1);
            const previews = rows.map((line, index) => {
                if (line.length <= 240) return line;
                const span = columns?.get(first + index);
                if (span && span.end - span.start > 200) {
                    return "…" + line.slice(span.start, span.start + 100) + "…" + line.slice(span.end - 100, span.end + 30)
                        + (line.length > span.end + 30 ? "…" : "");
                }
                const from = Math.max(0, Math.min(line.length - 240, (span?.start ?? line.indexOf(literal)) - 40));
                return (from ? "…" : "") + line.slice(from, from + 240) + (from + 240 < line.length ? "…" : "");
            });
            const start = chunk.startLine + first;
            const body = previews.join("\n");
            const block = `${chunk.symbolName.slice(0, 100)} L${start}-L${chunk.startLine + last}\n${body}`;
            const cost = estimateTokens(block) + 2;
            if (cost > remainingTokens) {
                const line = `L${chunk.startLine + match} ${previews[match - first]}`;
                if (estimateTokens(line) + 2 <= remainingTokens) blocks.push(line);
                omitted = true;
                break;
            }
            remainingTokens -= cost;
            blocks.push(block);
            if (rows.every((line, i) => line === previews[i])) delivered.push({ start, body });
        }
        if (omitted) break;
    }
    if (terms && hits && matchMode === "text") blocks.unshift("Matched C/C++ tokens with different spacing.");
    if (!hits) blocks.push("No matching lines in the selected parsed symbols.");
    if (skippedSpliced) blocks.push("Only literal lookup was used in symbols with line splices.");
    if (omitted) blocks.push("Further matches or context omitted. Narrow search_text or omit it for full focus.");
    return { text: blocks.join("\n"), delivered };
}
