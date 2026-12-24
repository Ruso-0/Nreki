import type { ParsedChunk, ParseResult } from "./parser.js";
import { detectEol } from "./utils/file-traits.js";
import { qualifiedNames } from "./utils/engram-identity.js";
import { type Eol, findLines, withFileIndentation } from "./utils/patch-indentation.js";

export const TOP_LEVEL = "<top-level>";

/** The text a patch takes out, from `start` up to `end`, and what it puts in its place. */
export interface PatchSpan { start: number; end: number; replacement: string }

const withEol = (text: string, eol: Eol): string =>
    eol === "\r\n" ? text.replace(/(?<!\r)\n/g, "\r\n") : text.replace(/\r\n/g, "\n");

/** Whether `text` holds the lines of `search`, as they are or with another indentation. */
export function quotes(text: string, search: string): boolean {
    const eol = text.includes("\r\n") ? "\r\n" : "\n";
    const adapted = withEol(search, eol);
    return text.includes(adapted) || findLines(text, adapted.split(eol), eol) !== null;
}

/**
 * What a patch copied from the file may quote beside a declaration: the line breaks and the
 * indentation before it, when it starts its line, and after it the comma or semicolon that ends its
 * last line with the line breaks that follow.
 */
export function blanksAround(content: string, start: number, end: number): { before: string; after: string } {
    let from = start;
    while (from > 0 && content[from - 1].trim() === "") from--;
    const before = content.slice(from, start);
    const rest = /[ \t]*[;,]?\s*/y;
    rest.lastIndex = end;
    return { before: from === 0 || before.includes("\n") ? before : "", after: rest.exec(content)?.[0] ?? "" };
}

/**
 * Leaves out the blanks that the patch quotes outside the symbol, `from` to `to`, on the side where it keeps them all. One
 * that changes some of them has them all: of two neighbours that take a line break each, neither would keep the other's.
 */
function keepBlanks(source: string, { start, end, replacement }: PatchSpan, from: number, to: number): PatchSpan {
    const head = source.slice(start, Math.max(start, Math.min(from, end)));
    if (replacement.startsWith(head)) {
        start += head.length;
        replacement = replacement.slice(head.length);
    }
    const tail = source.slice(Math.min(end, Math.max(to, start)), end);
    if (replacement.endsWith(tail)) {
        end -= tail.length;
        replacement = replacement.slice(0, replacement.length - tail.length);
    }
    return { start, end, replacement };
}

/** A deletion up to the start of a line takes the indentation of its own first line too, or that one goes before the next line's. */
export function wholeLines(content: string, span: PatchSpan): PatchSpan {
    if (span.replacement !== "" || span.start === 0 || content[span.end - 1] !== "\n") return span;
    const lineStart = content.lastIndexOf("\n", span.start - 1) + 1;
    return content.slice(lineStart, span.start).trim() === "" ? { ...span, start: lineStart } : span;
}

/** The text of a patch is in the file, but not all of it in the symbol its edit names. */
export class PatchOutsideSymbol extends Error {}

/** Whether `content` holds `text` partly inside [from, to) and partly outside. */
function runsAcross(content: string, text: string, from: number, to: number): boolean {
    for (let at = content.indexOf(text, Math.max(0, from - text.length + 1)); at >= 0 && at < to; at = content.indexOf(text, at + 1)) {
        if (at < from || at + text.length > to) return true;
    }
    return false;
}

/**
 * Where a patch applies in a symbol's text, and what it writes there with the file's EOL. The text
 * as given comes first, and is replaced as given; then the same lines with another indentation.
 * `file` is where the symbol is: its text starts at its first character and ends at its last one,
 * but a patch copied from the file also has the blanks around it. One that changes them has a
 * `start` below 0, or an `end` beyond the symbol's text.
 */
export function matchPatch(symbolContent: string, symbolName: string, searchText: string | undefined,
    replaceText: string | undefined, eol: Eol, file?: { content: string; startIndex: number; language?: string }): PatchSpan {
    if (!searchText || searchText.length < 2) {
        throw new Error(
            `[NREKI] Patch mode requires 'search_text' of at least 2 characters.`
        );
    }

    const symbolEnd = (file?.startIndex ?? 0) + symbolContent.length;
    const { before, after } = file ? blanksAround(file.content, file.startIndex, symbolEnd) : { before: "", after: "" };
    const source = before + symbolContent + after;
    const search = withEol(searchText, eol);
    const given = withEol(replaceText ?? "", eol);
    const exact = source.indexOf(search);
    if (exact < 0 && file && runsAcross(file.content, search, file.startIndex - before.length, symbolEnd + after.length)) {
        throw new PatchOutsideSymbol(`[NREKI] Patch failed: part of search_text lies outside "${symbolName}". ` +
            `Leave the symbol out: a unique search_text finds its own place.`);
    }
    const quoted = search.split(eol), lead = exact < 0 ? "" : source.slice(source.lastIndexOf("\n", exact - 1) + 1, exact);
    const own = /^[ \t]*(?=\S)/.exec(search)?.[0].length ?? 0, inIndentation = lead !== "" && lead.trim() === "";
    // Found after part of its line's indentation, a line may as well be another one that has less than that.
    const oneLine = inIndentation && own > 0 && quoted.filter(line => line.trim() !== "").length === 1;
    const match = exact >= 0
        ? {
            start: exact, end: exact + search.length,
            twice: source.indexOf(search, exact + 1) >= 0 || (oneLine && findLines(source, quoted, eol, own - 1) !== null),
        }
        : findLines(source, quoted, eol);
    if (!match) {
        const preview = symbolContent.length > 300
            ? symbolContent.substring(0, 300) + "..."
            : symbolContent;
        throw new Error(
            `[NREKI] Patch failed: Exact or indentation-tolerant match not found inside symbol "${symbolName}".\n` +
            `Target AST content starts with:\n\`\`\`\n${preview}\n\`\`\``
        );
    }
    if (match.twice) {
        throw new Error(
            `[NREKI] Patch ambiguous: "${searchText.length > 300 ? searchText.slice(0, 300) + "..." : searchText}" found 2 times or more ` +
            `inside "${symbolName}". Provide more surrounding context to disambiguate.`
        );
    }

    let { start, end } = match, replacement = given;
    const tail = quoted.length > 1 && quoted[quoted.length - 1].trim() === "" ? quoted[quoted.length - 1] : "";
    // The text as given, but without its first line's indentation or with part of it: the lines it adds may have another one
    // as well. With none, what it says letter by letter comes first, unless that leaves some of them out of their block.
    const cutShort = inIndentation && (own > 0 || given.trim().includes("\n")) && (tail === "" || given.endsWith(eol + tail));
    if (exact < 0 || cutShort) {
        const asGiven = cutShort && own === 0 ? (lead + given.slice(0, given.length - tail.length)).split(eol) : undefined;
        if (cutShort) {
            start -= lead.length;
            end -= tail.length;
        }
        const from = file ? file.startIndex - before.length : 0, content = file?.content ?? source;
        const place = { before: content.slice(0, from + start), after: content.slice(from + end), eol, language: file?.language, exact: exact >= 0 };
        replacement = withFileIndentation(quoted, source.slice(start, end).split(eol), given.split(eol), place, asGiven).join(eol);
    }
    const outside = before.length;
    const span = wholeLines(source, keepBlanks(source, { start, end, replacement }, outside, outside + symbolContent.length));
    return { start: span.start - outside, end: span.end - outside, replacement: span.replacement };
}

/** Where a patch applies when its edit names no symbol, or names <top-level>: the text decides. */
export type PatchLocation = {
    /** The change in the file's coordinates. */
    span: PatchSpan;
} & (
    /** `search`/`replace`: the patch without the line breaks both texts share at their ends, when only
     *  that keeps it inside the declaration; use these texts instead of the edit's own. */
    | { kind: "symbol"; chunk: ParsedChunk; name: string; search?: string; replace?: string;
        /** The text also holds or crosses declarations inside this one, whose own signatures are not compared. */
        encloses?: boolean }
    | { kind: "top-level"; chunk: ParsedChunk });

/** The change `span` makes to `text`, without its first `head` line breaks and without `tail`, the blanks both sides end with. */
function withoutSharedBreaks(text: string, span: PatchSpan, head: number, tail: string): PatchSpan {
    const blanks = /^[^\r\n]*/.exec(tail)?.[0] ?? "";
    const cut = (side: string): [number, number] => {
        let from = 0, to = side.length;
        for (let i = 0; i < head; i++) from = side.indexOf("\n", from) + 1;
        for (let i = tail.split("\n").length - 1; i > 0; i--) to = side.lastIndexOf("\n", to - 1);
        if (to < side.length && side[to - 1] === "\r") to--;
        return [from, side.slice(from, to).endsWith(blanks) ? to - blanks.length : to];
    };
    const [from, to] = cut(text);
    return { start: span.start + from, end: span.start + to, replacement: span.replacement.slice(...cut(span.replacement)) };
}

/**
 * The innermost declaration holding the patch's unique search_text, under its qualified name,
 * or the file scope when the text lies outside every declaration. Text that holds or runs across
 * declarations edits the innermost declaration holding all of it (`encloses`), or the file scope:
 * the declarations inside are not compared on their own, so either counts as a signature change.
 * Markup, style and JSON have no callable signatures and often repeat selector or key names, so
 * their patches stay file-scope.
 */
export function locatePatch(file: ParseResult, content: string, search: string | undefined, replace?: string): PatchLocation {
    if (file.language === "unsupported") throw new Error("Unsupported file type for syntax validation.");
    if (!search?.trim()) throw new Error("A patch without a named symbol requires a non-blank search_text.");
    const span = matchPatch(content, TOP_LEVEL, search, replace, detectEol(content), { content, startIndex: 0, language: file.language });
    const text = content.slice(span.start, span.end);
    if (!["html", "css", "json"].includes(file.language)) {
        const names = qualifiedNames(file.chunks);
        const declared = (i: number) => names[i] !== "" && file.chunks[i].nodeType !== "top_level" && file.chunks[i].nodeType !== "file";
        /** The declarations the span [from, to) lies in, holds whole, or runs across. */
        const classify = (from: number, to: number) => {
            const crossed = new Set<string>();
            const enclosed: number[] = [];
            let inner = -1;
            for (let i = 0; i < file.chunks.length; i++) {
                const c = file.chunks[i];
                if (!declared(i) || c.startIndex >= to || from >= c.endIndex) continue;
                if (c.startIndex <= from && to <= c.endIndex) {
                    if (inner < 0 || c.endIndex - c.startIndex < file.chunks[inner].endIndex - file.chunks[inner].startIndex) inner = i;
                } else if (from <= c.startIndex && c.endIndex <= to) {
                    enclosed.push(i);
                } else {
                    crossed.add(names[i]);
                }
            }
            return { crossed, enclosed, inner };
        };
        // Indentation before a declaration belongs to its line but lies outside its AST range.
        const indent = text.search(/[^ \t]/);
        let found = classify(span.start + indent, span.end);
        let change = span;
        let texts: { search: string; replace: string } | undefined;
        if ((found.crossed.size > 0 || found.enclosed.length > 0) && replace !== undefined) {
            // Line breaks and spaces that search_text and replace_text share at their ends stay as
            // they are: without them, the change may lie inside one declaration.
            const lead = /^\s*\n/.exec(search)?.[0] ?? "";
            const trail = search.slice(search.trimEnd().length);
            const dropLead = lead !== "" && replace.startsWith(lead);
            const dropTrail = trail !== "" && replace.endsWith(trail) && replace.length >= (dropLead ? lead.length : 0) + trail.length;
            if (dropLead || dropTrail) {
                const trimmed = classify(
                    span.start + (dropLead ? text.length - text.trimStart().length : indent),
                    span.end - (dropTrail ? text.length - text.trimEnd().length : 0));
                if (trimmed.crossed.size === 0 && trimmed.enclosed.length === 0 && trimmed.inner >= 0) {
                    found = trimmed;
                    const cut = (s: string) => s.slice(dropLead ? lead.length : 0, dropTrail ? s.length - trail.length : s.length);
                    texts = { search: cut(search), replace: cut(replace) };
                    change = withoutSharedBreaks(text, span, dropLead ? lead.split("\n").length - 1 : 0, dropTrail ? trail : "");
                }
            }
            if (replace.trim() === "") {
                // A decorated def deleted with the blank lines around it goes as one deleted without them: with its decorators.
                const bare = classify(span.start + text.length - text.trimStart().length, span.end - text.length + text.trimEnd().length);
                const chunk = bare.inner >= 0 && bare.crossed.size === 0 && bare.enclosed.length === 0 ? file.chunks[bare.inner] : undefined;
                if (chunk?.decoratedFunction) return { kind: "symbol", chunk, name: names[bare.inner], span, encloses: true };
            }
        }
        const { crossed, enclosed, inner } = found;
        // In the A/B of 2026-12-17 refusing these turned away 5 of the 14 batches Sonnet wrote. Inside a
        // declaration this is the edit its old remedy, naming the enclosing symbol, made; outside every
        // declaration a file-scope patch, which edit.ts already checks as a signature change.
        const structural = crossed.size > 0 || enclosed.length > 0;
        if (inner >= 0) {
            const chunk = file.chunks[inner];
            return { kind: "symbol", chunk, name: names[inner], span: keepBlanks(content, change, chunk.startIndex, chunk.endIndex),
                ...(structural ? { encloses: true } : texts) };
        }
    }
    const startLine = content.slice(0, span.start).split("\n").length;
    return { kind: "top-level", span, chunk: { symbolName: TOP_LEVEL, nodeType: "top_level", shorthand: "", rawCode: text,
        startIndex: span.start, endIndex: span.end, startLine, endLine: startLine + text.split("\n").length - 1 } };
}

/** File-scope edits use the matched span, so disjoint edits retain their original coordinates. */
export function topLevelPatchTarget(file: ParseResult, content: string, mode: string | undefined,
    search: string | undefined): ParsedChunk {
    if (mode !== "patch") throw new Error('Use mode:"patch" for <top-level>.');
    const located = locatePatch(file, content, search);
    if (located.kind === "symbol") throw new Error(`<top-level> text lies inside symbol "${located.name}". Target that symbol directly.`);
    return located.chunk;
}
