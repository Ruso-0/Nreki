/**
 * patch-indentation.ts — patches that quote the file's lines with another indentation.
 *
 * Models copy the first line of a snippet without its own, take off the one all its lines share, or write spaces where
 * the file has tabs. The lines are found all the same, and what replaces them has to take the file's indentation: a wrong
 * one leaves code out of place and, in Python, code that means something else.
 */

export type Eol = "\n" | "\r\n";

const indentOf = (line: string): string => /^[ \t]*/.exec(line)?.[0] ?? "";
const isBlank = (line: string): boolean => line.trim() === "";

/**
 * Where `text` holds the lines of a patch, each with any indentation, and whether it holds them twice. A patch that begins
 * or ends with a line break begins or ends inside a line: what that line holds beyond the break stays out of the match, or
 * the patch would take away the indentation of the next line.
 */
export function findLines(text: string, lines: string[], eol: Eol): { start: number; end: number; twice: boolean } | null {
    const pattern = lines.map((line, i) => {
        const code = line.trimStart();
        if (code !== "") return `[ \\t]*${code.replace(/[.*+?^${}()|[\]\\]/g, m => "\\" + m)}`;
        const beyondTheBreak = lines.length > 1 && (i === lines.length - 1 || (i === 0 && line === ""));
        return beyondTheBreak ? "" : "[ \\t]*";
    });
    // A run of blanks is tried once, from its start: from each of its characters, a long one takes seconds.
    if (pattern[0] !== "") pattern[0] = `(?<![ \\t])${pattern[0]}`;
    try {
        const lookup = new RegExp(pattern.join(eol === "\r\n" ? "\\r\\n" : "\\n"), "g");
        const match = lookup.exec(text);
        if (!match) return null;
        // A second match may overlap later lines of the first, but not start inside its first indentation: that is the same one.
        lookup.lastIndex = match.index + indentOf(match[0]).length + 1;
        return { start: match.index, end: match.index + match[0].length, twice: lookup.test(text) };
    } catch {
        return null; // more lines than a regular expression takes
    }
}

/**
 * How a line of search_text is indented (`from`) and how the file indents it (`to`); `at` is its place in search_text.
 * `inText`: it begins inside a text of several lines, whose indentation is not that of the code around.
 */
interface QuotedLine { at: number; blank: boolean; inText: boolean; from: string; to: string }

/** `taken` characters of the patch's indentation, all `mark`, are `given` characters `fileMark` of the file's. */
interface Conversion { mark: string; taken: number; fileMark: string; given: number }

/** The step that most of these widths are made of, the first one when several are. */
function commonStep(widths: number[], steps: number[]): number {
    const fits = steps.map(step => widths.filter(width => width % step === 0).length);
    return steps[fits.indexOf(Math.max(...fits))];
}

/**
 * How to write the patch's steps of indentation in the file: two levels it quotes tell (two spaces for four), and between
 * tabs and spaces also the usual widths.
 */
function conversion(known: QuotedLine[], patch: string[]): Conversion {
    const inPatch = patch.map(indentOf).filter(indent => indent !== ""), inFile = known.map(q => q.to).filter(indent => indent !== "");
    const mark = inPatch.some(indent => indent.includes("\t")) ? "\t" : " ";
    const fileMark = inFile.length === 0 ? mark : inFile.some(indent => indent.includes("\t")) ? "\t" : " ";
    const levels = [...known].sort((a, b) => a.from.length - b.from.length);
    const low = levels.at(0), high = levels.at(-1);
    let from = 0, to = 0;
    if (low && high) {
        from = high.from.length - low.from.length;
        to = high.to.length - low.to.length;
        // Every level fits, and the patch took indentation off: it did not add any.
        const even = low.to.length * from >= low.from.length * to &&
            levels.every(q => (q.to.length - low.to.length) * from === (q.from.length - low.from.length) * to);
        if (!even || from <= 0 || to <= 0) from = to = 0;
    }
    if (mark === fileMark) {
        const [taken, given] = to > 0 && to === 2 * from ? [1, 2] : from > 0 && from === 2 * to ? [2, 1] : [1, 1];
        return { mark, taken, fileMark, given };
    }
    if (fileMark === "\t") {
        const wide = low?.from.length === 8 && low.to.length === 1;
        const taken = to > 0 && from % to === 0 ? from / to : commonStep(inPatch.map(i => i.length), wide ? [8, 4, 2, 3] : [4, 2, 8, 3]);
        return { mark, taken, fileMark, given: 1 };
    }
    return { mark, taken: 1, fileMark, given: from > 0 && to % from === 0 ? to / from : commonStep(inFile.map(i => i.length), [4, 2, 8, 3]) };
}

/** Whether `code` leaves open a text of several lines (`"""`, a template), whose lines start at any column. */
export const opensText = (code: string, python: boolean): boolean => (code.match(python ? /"""|'''/g : /"""|`/g)?.length ?? 0) % 2 === 1;

/**
 * The lines of a replacement with the file's indentation, for a patch that quotes the file's lines (`found`) with another
 * one (`search`). `startsLine`: the match begins where its line does. `insideText`: and inside a text of several lines. In
 * Python, where the level is part of the code, one that the patch leaves in doubt is an error.
 */
export function withFileIndentation(search: string[], found: string[], replacement: string[],
    { startsLine, insideText, python }: { startsLine: boolean; insideText: boolean; python: boolean }): string[] {
    /** Which lines begin inside a text of several lines. */
    const withinTexts = (lines: string[]): boolean[] => {
        let inside = insideText;
        return lines.map(line => {
            const begins = inside;
            if (opensText(line, python)) inside = !inside;
            return begins;
        });
    };
    const foundInText = withinTexts(found), newInText = withinTexts(replacement);
    const quoted: QuotedLine[] = search.map((line, at) =>
        ({ at, blank: isBlank(line), inText: foundInText[at], from: indentOf(line), to: indentOf(found[at]) }));
    const first = quoted.find(q => !q.blank);
    if (!first) return replacement.map(line => isBlank(line) ? "" : line);
    const later = quoted.filter(q => !q.blank && q !== first);
    const ownLine = startsLine || first.at > 0;
    // The first line of code is often copied without its indentation while the others keep theirs: then it says nothing of
    // them. A line of a text at column 0 does not show that they do: it has none to lose.
    const firstTells = ownLine && (first.from === first.to || !later.some(q => q.from === q.to && (q.to !== "" || !q.inText)));
    const told = firstTells ? [first, ...later] : later;
    const patch = [...search, ...replacement];
    // When no line has any, not even the new ones, all of them may have lost it.
    const allBare = !firstTells && first.from !== first.to && patch.every(line => isBlank(line) || indentOf(line) === "");
    /** What the patch tells of the lines of code, or of those inside a text; of the others, when it quotes none of them. */
    const evidence = (inText: boolean) => {
        const own = told.filter(q => q.inText === inText), known = own.length > 0 ? own : told;
        return { known, inDoubt: python && allBare && !inText, ...conversion(known, patch) };
    };
    const ofCode = evidence(false), ofText = evidence(true);
    /** Indentation of the patch as the file writes it: its whole steps, and what is left over as it is. */
    const converted = (blanks: string, { mark, taken, fileMark, given }: Conversion): { steps: string; rest: string } => {
        let run = 0;
        while (blanks[run] === mark) run++;
        const steps = Math.floor(run / taken);
        return { steps: fileMark.repeat(steps * given), rest: blanks.slice(steps * taken) };
    };

    let next = 0; // the line of search_text after the last one that the replacement kept
    const rebase = (line: string, inText: boolean): string => {
        const own = indentOf(line), code = line.slice(own.length);
        const told = inText ? ofText : ofCode;
        /** The file's indentation for a level the patch quotes: that of the nearest line above. */
        const levelOf = (from: string): string => {
            const same = told.known.filter(q => q.from === from);
            if (told.inDoubt || (python && same.some(q => q.to !== same[0].to))) {
                throw new Error("[NREKI] Patch failed: search_text writes with one indentation lines that have several in the file. " +
                    "Copy its lines as the file has them.");
            }
            return (same.filter(q => q.at < next).at(-1) ?? same[0]).to;
        };
        const levels = told.known.map(q => q.from).sort((a, b) => a.length - b.length);
        const under = levels.filter(from => own.startsWith(from)).at(-1);
        if (under !== undefined) {
            const { steps, rest } = converted(own.slice(under.length), told);
            return levelOf(under) + steps + rest + code;
        }
        // Shallower than every line the patch quotes: as much shallower in the file.
        const above = levels.find(from => from.startsWith(own));
        if (above === undefined) return line;
        const { steps, rest } = converted(above.slice(own.length), told);
        const level = levelOf(above);
        return level.slice(0, Math.max(0, level.length - steps.length - (told.mark === told.fileMark ? rest.length : 0))) + code;
    };

    const opening = replacement.findIndex(line => !isBlank(line));
    // Later lines that carry the file's indentation already, after a first line without all of its own. Not when search_text
    // has such lines itself, or the first line opens a block.
    const inner = replacement.filter((line, i) => i > opening && !isBlank(line) && !newInText[i]);
    const alreadyThere = ownLine && first.from !== first.to && first.to.startsWith(first.from) && inner.length > 0 &&
        inner.every(line => line.startsWith(first.to)) && !later.some(q => q.from.startsWith(first.to)) &&
        !/[{([:,]\s*(?:\s(?:#|\/\/).*)?$/.test(replacement[opening]);

    return replacement.map((line, i) => {
        // A line the patch keeps stays as the file has it. So does a blank one, whose spaces may be part of a string; the last
        // one is what follows the last line break.
        if (isBlank(line)) return i < replacement.length - 1 && next < quoted.length && quoted[next].blank ? found[next++] : "";
        const kept = search.indexOf(line, next);
        if (kept >= 0 && (startsLine || (kept === 0) === (i === 0))) {
            next = kept + 1;
            return found[kept];
        }
        if (i !== opening) return alreadyThere ? line : rebase(line, newInText[i]);
        const own = indentOf(line);
        if (!own.startsWith(first.from)) return ownLine && own !== "" ? rebase(line, newInText[i]) : first.to + line.trimStart();
        const { steps, rest } = converted(own.slice(first.from.length), first.inText ? ofText : ofCode);
        return first.to + steps + rest + line.slice(own.length);
    });
}
