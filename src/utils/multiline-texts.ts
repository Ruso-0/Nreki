/**
 * multiline-texts.ts — which lines begin inside a text of several lines (`"""`, a template): their indentation is part of
 * the text, and not that of the code around.
 */

const COMMENTS = String.raw`\/\/.*|\/\*`, ESCAPED = String.raw`\\[^]`;
/** Texts of one line. */
const DOUBLE = String.raw`"[^"\\\n]*(?:\\[^][^"\\\n]*)*"`, SINGLE = String.raw`'[^'\\\n]*(?:\\[^][^'\\\n]*)*'`;
/** A regular expression, where one may begin. */
const REGEX = String.raw`\/(?<=[=(,:;!&|?{}[\n]\s*\/|\breturn\s+\/)(?![*/])(?:[^/\\\n[]|\\.|\[(?:[^\]\\\n]|\\.){0,200}\])+\/`;

/** What opens a text of several lines, and before it what may hold its mark: comments, texts of one line, regular expressions. */
const anyOf = (...marks: string[]): RegExp => new RegExp(marks.join("|"), "g");
const PYTHON = anyOf("#.*", ESCAPED, `"""`, "'''", DOUBLE, SINGLE);
/** Any text may have several lines, and a lifetime (`'a`) opens none. */
const RUST = anyOf(COMMENTS, String.raw`r"[^"\n]*"|r#+"`, DOUBLE, `"`, String.raw`'(?:[^'\\\n]|\\[^\n][^'\n]*)'`);
const CPP = anyOf(COMMENTS, String.raw`R"[^()\\\s"]*\(`, ESCAPED, DOUBLE, SINGLE);
const HTML = anyOf(String.raw`<(?:pre|textarea)\b[^<>]*>`, COMMENTS, ESCAPED, "`", DOUBLE, SINGLE, REGEX);
const OTHERS = anyOf(COMMENTS, ESCAPED, `"""`, "`", DOUBLE, SINGLE, REGEX);
/** Languages where a backslash in a text of several lines is one more character. */
const RAW = /^(?:go|kt|kts|kotlin)$/;

export const isPython = (language: string | undefined): boolean => language === "python" || language === "py" || language === "pyi";

/** By the name of the language, or by the extension of its files. */
function marksOf(language: string | undefined): RegExp {
    if (isPython(language)) return PYTHON;
    if (language === "rust" || language === "rs") return RUST;
    if (/^(?:c|cc|cpp|cxx|h|hh|hpp|hxx)$/.test(language ?? "")) return CPP;
    return /^html?$/.test(language ?? "") ? HTML : OTHERS;
}

/** What ends the comment or the text of several lines that this mark opens; "" when it opens none. */
function endOf(mark: string): string {
    if (mark === "/*") return "*/";
    if (/^(?:"""|'''|`|")$/.test(mark)) return mark;
    const [, hashes, name, tag] = /^(?:r(#+)"|R"(.*)\(|<(pre|textarea)\b.*>)$/s.exec(mark) ?? [];
    return hashes !== undefined ? `"${hashes}` : name !== undefined ? `)${name}"` : tag !== undefined ? `</${tag}` : "";
}

/** The mark that ends what `code` leaves open, one of those texts or a comment; "" when nothing is. `open`: what was open before it. */
export function leftOpen(code: string, language: string | undefined, open = ""): string {
    const marks = marksOf(language), raw = RAW.test(language ?? "");
    for (let at = 0; ;) {
        if (open !== "") {
            let end = code.indexOf(open, at);
            const escaped = (): boolean => !raw && /^["'`]+$/.test(open) && /(?:^|[^\\])(?:\\\\)*\\$/.test(code.slice(Math.max(at, end - 20), end));
            while (end >= 0 && escaped()) end = code.indexOf(open, end + 1);
            if (end < 0) return open;
            at = end + open.length;
        }
        marks.lastIndex = at;
        const mark = marks.exec(code)?.[0];
        if (mark === undefined) return "";
        at = marks.lastIndex;
        open = endOf(mark);
    }
}

/** Which of these lines begin inside a text, when `open` is what the code before them leaves open. */
export function insideTexts(lines: string[], language: string | undefined, open: string): boolean[] {
    return lines.map(line => {
        const inside = open !== "" && open !== "*/";
        open = leftOpen(line + "\n", language, open);
        return inside;
    });
}
