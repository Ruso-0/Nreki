import type { ParsedChunk, ParseResult } from "./parser.js";
import { detectEol } from "./utils/file-traits.js";
import { qualifiedNames } from "./utils/engram-identity.js";

export const TOP_LEVEL = "<top-level>";

/**
 * Locate a unique patch in original coordinates and preserve the file's indentation and EOL.
 * `leadingIndent` is the indentation before the symbol on its first line in the file: a
 * symbol's text starts at its first character, so that line's indentation is not in it.
 */
export function matchPatch(symbolContent: string, symbolName: string, searchText: string | undefined,
    replaceText: string | undefined, eol: "\n" | "\r\n", leadingIndent = ""): { start: number; text: string; replacement: string } {
    if (!searchText || searchText.length < 2) {
        throw new Error(
            `[NREKI] Patch mode requires 'search_text' of at least 2 characters.`
        );
    }

    // Adapt search text to target file's line endings (CRLF vs LF) to prevent indexOf mismatch
    const isCRLF = eol === "\r\n";
    const normSearchText = isCRLF ? searchText.replace(/(?<!\r)\n/g, '\r\n') : searchText.replace(/\r\n/g, '\n');
    const normReplaceText = replaceText ? (isCRLF ? replaceText.replace(/(?<!\r)\n/g, '\r\n') : replaceText.replace(/\r\n/g, '\n')) : "";

    // AUDIT FIX (Patch 3 / v10.5.8): Tolerant Patch — two-tier matching.
    // Tier 1: exact match (fast path). Tier 2: indent-tolerant fuzzy match
    // when the agent's search_text has stale indent but unique content.
    const first = symbolContent.indexOf(normSearchText);
    let occurrences = first < 0 ? 0 : symbolContent.indexOf(normSearchText, first + 1) < 0 ? 1 : 2;
    let finalSearchText = normSearchText;
    let finalReplaceText = normReplaceText;

    if (occurrences === 0) {
        // Callback form avoids V8 substitution patterns in the replacement.
        const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, m => "\\" + m);
        const lines = normSearchText.split(isCRLF ? "\r\n" : "\n");
        const flexiblePattern = lines.map(line => {
            const trimmed = line.trimStart();
            return trimmed ? `[ \\t]*${escapeRegExp(trimmed)}` : `[ \\t]*`;
        }).join(isCRLF ? "\\r\\n" : "\\n");

        const fuzzyRegex = new RegExp(flexiblePattern, "g");
        const firstMatch = fuzzyRegex.exec(symbolContent);
        if (firstMatch) {
            // Include a second match that overlaps later lines of the first.
            // Starting inside its initial indentation would rediscover the same anchor.
            fuzzyRegex.lastIndex = firstMatch.index + /^[ \t]*/.exec(firstMatch[0])![0].length + 1;
            occurrences = fuzzyRegex.test(symbolContent) ? 2 : 1;
            finalSearchText = firstMatch[0];
            // A match at the symbol's first character starts on its declaration line, whose
            // indentation lies outside the symbol's text: measuring it there gave "", and every
            // replacement line after the first moved left by the symbol's column.
            const onFirstLine = firstMatch.index === 0 && leadingIndent !== "";
            const origIndentMatch = finalSearchText.match(/^[ \t]*/);
            const origIndent = onFirstLine ? leadingIndent : origIndentMatch ? origIndentMatch[0] : "";
            const searchIndentMatch = normSearchText.match(/^[ \t]*/);
            const searchIndent = searchIndentMatch ? searchIndentMatch[0] : "";

            if (normReplaceText) {
                const replaceLines = normReplaceText.split(isCRLF ? "\r\n" : "\n");
                // When searchIndent is empty (LLM trimmed leading spaces on line 1 only),
                // check if lines 2+ already carry origIndent so we do not double-indent them.
                const interiorNonEmpty = replaceLines.slice(1).filter(l => l.trim().length > 0);
                const interiorAlreadyIndented = searchIndent === "" && origIndent.length > 0 &&
                    interiorNonEmpty.length > 0 && interiorNonEmpty.every(l => l.startsWith(origIndent));
                finalReplaceText = replaceLines.map((line, idx) => {
                    if (line.trim() === "") return "";
                    if (interiorAlreadyIndented && idx > 0) return line;
                    if (line.startsWith(searchIndent)) {
                        return origIndent + line.slice(searchIndent.length);
                    }
                    return line;
                }).join(isCRLF ? "\r\n" : "\n");
                // The file keeps that indentation before the symbol: the first line must not repeat it.
                if (onFirstLine && finalReplaceText.startsWith(origIndent)) finalReplaceText = finalReplaceText.slice(origIndent.length);
            }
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
    return { start: symbolContent.indexOf(finalSearchText), text: finalSearchText, replacement: finalReplaceText };
}

/** Where a patch applies when its edit names no symbol, or names <top-level>: the text decides. */
export type PatchLocation =
    /** `search`/`replace`: the patch without the line breaks both texts share at their ends, when only
     *  that keeps it inside the declaration; apply these texts instead of the edit's own. */
    | { kind: "symbol"; chunk: ParsedChunk; name: string; search?: string; replace?: string }
    | { kind: "top-level"; chunk: ParsedChunk };

/**
 * The innermost declaration holding the patch's unique search_text, under its qualified name,
 * or the file scope when the text lies outside every declaration. Text that runs across a
 * declaration's edge is refused: it would change that declaration without its symbol-level
 * signature checks. Markup, style and JSON have no callable signatures and often repeat
 * selector or key names, so their patches stay file-scope.
 */
export function locatePatch(file: ParseResult, content: string, search: string | undefined, replace?: string): PatchLocation {
    if (file.language === "unsupported") throw new Error("Unsupported file type for syntax validation.");
    if (!search?.trim()) throw new Error("A patch without a named symbol requires a non-blank search_text.");
    const match = matchPatch(content, TOP_LEVEL, search, undefined, detectEol(content));
    const end = match.start + match.text.length;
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
        const indent = match.text.search(/[^ \t]/);
        let found = classify(match.start + indent, end);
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
                    match.start + (dropLead ? match.text.length - match.text.trimStart().length : indent),
                    end - (dropTrail ? match.text.length - match.text.trimEnd().length : 0));
                if (trimmed.crossed.size === 0 && trimmed.enclosed.length === 0 && trimmed.inner >= 0) {
                    found = trimmed;
                    const cut = (s: string) => s.slice(dropLead ? lead.length : 0, dropTrail ? s.length - trail.length : s.length);
                    texts = { search: cut(search), replace: cut(replace) };
                }
            }
        }
        const { crossed, enclosed, inner } = found;
        if (crossed.size > 0) {
            throw new Error(`search_text runs across ${[...crossed].map(name => `"${name}"`).join(" and ")}. ` +
                "Patch each declaration on its own (name it as symbol), or narrow the text to one of them.");
        }
        if (enclosed.length > 0) {
            // A declaration inside the text would change without its own signature checks.
            const outermost = enclosed.filter(i => !enclosed.some(j => j !== i &&
                file.chunks[j].startIndex <= file.chunks[i].startIndex && file.chunks[i].endIndex <= file.chunks[j].endIndex));
            const held = outermost.map(i => `"${names[i]}"`).join(" and ");
            const remedy = 'by name: mode:"replace" (new_code:"" deletes it with its leading comments)';
            throw new Error(`search_text holds all of ${held} and text around it. ` + (inner >= 0
                ? `Name the enclosing symbol ("${names[inner]}") to patch this text, or edit ${held} ${remedy}.`
                : `Edit ${held} ${remedy}, or narrow the text.`));
        }
        if (inner >= 0) return { kind: "symbol", chunk: file.chunks[inner], name: names[inner], ...texts };
    }
    const startLine = content.slice(0, match.start).split("\n").length;
    return { kind: "top-level", chunk: { symbolName: TOP_LEVEL, nodeType: "top_level", shorthand: "", rawCode: match.text,
        startIndex: match.start, endIndex: end, startLine, endLine: startLine + match.text.split("\n").length - 1 } };
}

/** File-scope edits use the matched span, so disjoint edits retain their original coordinates. */
export function topLevelPatchTarget(file: ParseResult, content: string, mode: string | undefined,
    search: string | undefined): ParsedChunk {
    if (mode !== "patch") throw new Error('Use mode:"patch" for <top-level>.');
    const located = locatePatch(file, content, search);
    if (located.kind === "symbol") throw new Error(`<top-level> text lies inside symbol "${located.name}". Target that symbol directly.`);
    return located.chunk;
}
