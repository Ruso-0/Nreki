import type { ParsedChunk, ParseResult } from "./parser.js";
import { detectEol } from "./utils/file-traits.js";
import { qualifiedNames } from "./utils/engram-identity.js";

export const TOP_LEVEL = "<top-level>";

/** The text a patch takes out, from `start` up to `end`, and what it puts in its place. */
export interface PatchSpan { start: number; end: number; replacement: string }

type Eol = "\n" | "\r\n";

const withEol = (text: string, eol: Eol): string =>
    eol === "\r\n" ? text.replace(/(?<!\r)\n/g, "\r\n") : text.replace(/\r\n/g, "\n");

const indentOf = (line: string): string => /^[ \t]*/.exec(line)?.[0] ?? "";

/**
 * The lines of a patch as a pattern that accepts another indentation on each. Text that begins or
 * ends with a line break begins or ends inside a line: what that line holds beyond the break stays
 * out of the match, or the patch would take away the indentation of the next line.
 */
function anyIndentation(lines: string[], eol: Eol): string {
    return lines.map((line, i) => {
        const text = line.trimStart();
        if (text !== "") return `[ \\t]*${text.replace(/[.*+?^${}()|[\]\\]/g, m => "\\" + m)}`;
        const beyondTheBreak = lines.length > 1 && (i === lines.length - 1 || (i === 0 && line === ""));
        return beyondTheBreak ? "" : "[ \\t]*";
    }).join(eol === "\r\n" ? "\\r\\n" : "\\n");
}

/** Whether `text` holds the lines of `search`, as they are or with another indentation. */
export function quotes(text: string, search: string): boolean {
    const eol = text.includes("\r\n") ? "\r\n" : "\n";
    const adapted = withEol(search, eol);
    return text.includes(adapted) || new RegExp(anyIndentation(adapted.split(eol), eol)).test(text);
}

/**
 * The lines of a replacement with the file's indentation, for a patch that quotes the file's lines
 * (`found`) with another one (`search`). `startsLine`: the match begins where its line does.
 */
function withFileIndentation(search: string[], found: string[], replacement: string[], startsLine: boolean): string[] {
    const [first, ...rest] = search.map((line, i) => ({ blank: line.trim() === "", from: indentOf(line), to: indentOf(found[i]) }));
    const later = rest.filter(q => !q.blank);
    // How the patch writes each indentation (`from`) and how the file does (`to`). The first line is
    // often copied without its own while the others keep theirs: then it says nothing about them.
    const firstTells = startsLine && !first.blank && !later.some(q => q.to !== "" && q.from === q.to);
    const known = firstTells ? [...later, first] : later;
    const rebase = (line: string): string => {
        const own = indentOf(line);
        const under = known.filter(q => own.startsWith(q.from)).sort((a, b) => b.from.length - a.from.length).at(0);
        if (under) return under.to + line.slice(under.from.length);
        // Shallower than every line the patch quotes: as much shallower in the file.
        const above = known.filter(q => q.from.startsWith(own)).sort((a, b) => a.from.length - b.from.length).at(0);
        if (!above) return line;
        return above.to.slice(0, Math.max(0, above.to.length - above.from.length + own.length)) + line.slice(own.length);
    };
    // Later lines that carry the file's indentation already, after a first line and a search_text
    // without any. Not when search_text has such lines itself, or the first line opens a block.
    const inner = replacement.slice(1).filter(line => line.trim() !== "");
    const alreadyThere = startsLine && !first.blank && first.from === "" && first.to !== "" && inner.length > 0 &&
        inner.every(line => line.startsWith(first.to)) && !later.some(q => q.from.startsWith(first.to)) &&
        !/[{([:,]\s*$/.test(replacement[0]);

    let next = 0;
    return replacement.map((line, i) => {
        if (line.trim() === "") return "";
        // A line the patch keeps stays as the file has it.
        const kept = search.indexOf(line, next);
        if (kept >= 0 && (startsLine || (kept === 0) === (i === 0))) {
            next = kept + 1;
            return found[kept];
        }
        if (i > 0) return alreadyThere ? line : rebase(line);
        if (first.blank) return line;
        if (line.startsWith(first.from)) return first.to + line.slice(first.from.length);
        return startsLine && indentOf(line) !== "" ? rebase(line) : first.to + line.trimStart();
    });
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

/** Leaves out what the patch keeps outside the symbol, `from` to `to`: only one that changes that goes beyond it. */
function keepBlanks(source: string, { start, end, replacement }: PatchSpan, from: number, to: number): PatchSpan {
    let head = 0, tail = 0;
    while (start + head < Math.min(from, end) && head < replacement.length && source[start + head] === replacement[head]) head++;
    while (end - tail > Math.max(to, start + head) && tail < replacement.length - head &&
        source[end - tail - 1] === replacement[replacement.length - tail - 1]) tail++;
    return { start: start + head, end: end - tail, replacement: replacement.slice(head, replacement.length - tail) };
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
    replaceText: string | undefined, eol: Eol, file?: { content: string; startIndex: number }): PatchSpan {
    if (!searchText || searchText.length < 2) {
        throw new Error(
            `[NREKI] Patch mode requires 'search_text' of at least 2 characters.`
        );
    }

    const symbolEnd = (file?.startIndex ?? 0) + symbolContent.length;
    const { before, after } = file ? blanksAround(file.content, file.startIndex, symbolEnd) : { before: "", after: "" };
    const source = before + symbolContent + after;
    const search = withEol(searchText, eol);
    let replacement = withEol(replaceText ?? "", eol);
    let start = source.indexOf(search);
    let end = start + search.length;
    let occurrences = start < 0 ? 0 : source.indexOf(search, start + 1) < 0 ? 1 : 2;

    if (occurrences === 0) {
        if (file && runsAcross(file.content, search, file.startIndex - before.length, symbolEnd + after.length)) {
            throw new PatchOutsideSymbol(`[NREKI] Patch failed: part of search_text lies outside "${symbolName}". ` +
                `Leave the symbol out: a unique search_text finds its own place.`);
        }
        const lines = search.split(eol);
        const pattern = new RegExp(anyIndentation(lines, eol), "g");
        const match = pattern.exec(source);
        if (match) {
            start = match.index;
            end = start + match[0].length;
            // Include a second match that overlaps later lines of the first.
            // Starting inside its initial indentation would rediscover the same anchor.
            pattern.lastIndex = start + indentOf(match[0]).length + 1;
            occurrences = pattern.test(source) ? 2 : 1;
            const startsLine = start > 0 ? source[start - 1] === "\n"
                : before !== "" || !file || file.startIndex === 0 || file.content[file.startIndex - 1] === "\n";
            replacement = withFileIndentation(lines, match[0].split(eol), replacement.split(eol), startsLine).join(eol);
        }
    }

    if (occurrences === 0) {
        const preview = symbolContent.length > 300
            ? symbolContent.substring(0, 300) + "..."
            : symbolContent;
        throw new Error(
            `[NREKI] Patch failed: Exact or indentation-tolerant match not found inside symbol "${symbolName}".\n` +
            `Target AST content starts with:\n\`\`\`\n${preview}\n\`\`\``
        );
    }
    if (occurrences > 1) {
        throw new Error(
            `[NREKI] Patch ambiguous: "${searchText}" found ${occurrences} times or more ` +
            `inside "${symbolName}". Provide more surrounding context to disambiguate.`
        );
    }
    const lead = before.length;
    const span = keepBlanks(source, { start, end, replacement }, lead, lead + symbolContent.length);
    return { start: span.start - lead, end: span.end - lead, replacement: span.replacement };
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
    const span = matchPatch(content, TOP_LEVEL, search, replace, detectEol(content));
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
            const trail = /\s*$/.exec(search)?.[0] ?? "";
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
