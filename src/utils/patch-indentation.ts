/**
 * patch-indentation.ts — patches that quote the file's lines with another indentation.
 *
 * Models copy the first line of a snippet without its own, take off the one all its lines share, or write spaces where
 * the file has tabs. The lines are found all the same, and what replaces them has to take the file's indentation: a wrong
 * one leaves code out of place and, in Python, code that means something else.
 *
 * search_text says how the patch writes the file's levels, but not always in one way only. So the replacement is read in
 * each way that the patch allows. A reading costs what it asks to believe and what it leaves out of place (COST), and the
 * cheapest stays.
 */
import { agree, byTimes, commonStep, indentOf, isBlank, type Level, Levels, SAME, type Unit, unitsOf } from "./indentation-levels.js";
import { insideTexts, isPython, leftOpen } from "./multiline-texts.js";
import { NO_BLOCKS, type OpenBlocks, pythonLogicalLine, readStatements, type Statements } from "./python-lines.js";

export type Eol = "\n" | "\r\n";

/**
 * Where `text` holds the lines of a patch, each with any indentation, and whether it holds them twice. A patch that begins
 * or ends with a line break begins or ends inside a line: what that line holds beyond the break stays out of the match, or
 * the patch would take away the indentation of the next line. `most`: how many blanks the first line may begin with.
 */
export function findLines(text: string, lines: string[], eol: Eol, most?: number): { start: number; end: number; twice: boolean } | null {
    const pattern = lines.map((line, i) => {
        const code = line.trimStart();
        if (code !== "") return `[ \\t]*${code.replace(/[.*+?^${}()|[\]\\]/g, m => "\\" + m)}`;
        const beyondTheBreak = lines.length > 1 && (i === lines.length - 1 || (i === 0 && line === ""));
        return beyondTheBreak ? "" : "[ \\t]*";
    });
    // A run of blanks is tried once, from its start: from each of its characters, a long one takes seconds.
    if (pattern[0] !== "") pattern[0] = `(?<![ \\t])${most === undefined ? pattern[0] : pattern[0].replace("*", `{0,${most}}`)}`;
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

// ─── The lines a patch keeps, and the blocks they are in ────────────

/** For each line of `replacement`, the line of `search` it is, whatever the indentation of both; -1 for a new one. */
function keptLines(search: string[], replacement: string[], startsLine: boolean): number[] {
    const kept = new Array<number>(replacement.length).fill(-1);
    /** What it is worth to take one for the other: the same code, better with the same indentation. */
    const worth = (i: number, j: number): number => {
        if (!startsLine && (i === 0) !== (j === 0)) return 0;
        const a = search[i], b = replacement[j];
        if (a.trimStart() !== b.trimStart()) return 0;
        return isBlank(a) ? 1 : a === b ? 5 : 4;
    };
    let from = 0, to = search.length, end = replacement.length;
    while (from < to && from < end && search[from] === replacement[from]) kept[from] = from++;
    while (to > from && end > from && search[to - 1] === replacement[end - 1] && worth(to - 1, end - 1) > 0) kept[--end] = --to;
    const rows = to - from, columns = end - from;
    if (rows === 0 || columns === 0 || rows * columns > 4_000_000) return kept;
    // The best worth of the lines from i and from j on.
    const best = new Uint32Array((rows + 1) * (columns + 1));
    const cell = (i: number, j: number): number => i * (columns + 1) + j;
    for (let i = rows - 1; i >= 0; i--) {
        for (let j = columns - 1; j >= 0; j--) {
            const both = worth(from + i, from + j);
            best[cell(i, j)] = Math.max(best[cell(i + 1, j)], best[cell(i, j + 1)], both > 0 ? both + best[cell(i + 1, j + 1)] : 0);
        }
    }
    for (let i = 0, j = 0; i < rows && j < columns;) {
        const both = worth(from + i, from + j);
        if (both > 0 && best[cell(i, j)] === both + best[cell(i + 1, j + 1)]) kept[from + j++] = from + i++;
        else if (best[cell(i, j)] === best[cell(i + 1, j)]) i++;
        else j++;
    }
    return kept;
}

/** For each new line, the one of search_text whose place it takes: between two that stay, as many new ones as there were. */
function placesTaken(kept: number[], length: number): number[] {
    const places = new Array<number>(kept.length).fill(-1);
    for (let from = 0, start = 0; from < kept.length; from++) {
        const first = from;
        while (from < kept.length && kept[from] < 0) from++;
        const end = from < kept.length ? kept[from] : length;
        if (end - start === from - first) for (let j = first; j < from; j++) places[j] = start + j - first;
        start = end + 1;
    }
    return places;
}

/** For each line, itself or the next one that stays, as the line of `search` it is; `length` when none does. */
function nextKept(kept: number[], length: number): number[] {
    const next = [...kept];
    for (let j = next.length - 1; j >= 0; j--) if (next[j] < 0) next[j] = next[j + 1] ?? length;
    return next;
}

/** How many of these levels, in the order of their lines, are of one before this line. */
function levelsBefore(levels: Level[], line: number): number {
    let from = 0, to = levels.length;
    while (from < to) {
        const middle = (from + to) >> 1;
        if (levels[middle].at < line) from = middle + 1;
        else to = middle;
    }
    return from;
}

/** For each line, the one above it that has less indentation and so holds it; -1 when none of these does. */
function holdersOf(lines: string[]): number[] {
    const depths = lines.map(line => isBlank(line) ? Infinity : indentOf(line).length), open: number[] = [];
    return depths.map((depth, at) => {
        while (open.length > 0 && depths[open[open.length - 1]] >= depth) open.pop();
        const holder = open[open.length - 1] ?? -1;
        open.push(at);
        return holder;
    });
}

/** In languages that mark their blocks with signs, a line that opens one, and one that no deeper line goes on from; and a comment after them. */
const COMMENT = String.raw`\s*(?:\/\/.*|\/\*(?:[^*]|\*(?!\/))*(?:\*\/\s*)?)?$`;
const OPENS = new RegExp(String.raw`(?:[{([]|=>)${COMMENT}`), ENDS = new RegExp(String.raw`^\s*\/\/|(?:[;},]|\*\/|<\/[^<>]*>|\/>)${COMMENT}`);
const CLOSES = /^\s*(?:[})\]]|<\/|\/?>)/;
/** A line indented with tabs, and one with spaces. */
const WITH_TABS = /^ *\t/, WITH_SPACES = /^ +[^\s*]/;

/**
 * What the levels of these lines cost, each next to that of the line above, in languages that mark their blocks with signs.
 * `foreign`: a line with blanks that the file does not use.
 */
function oddLevels(lines: string[], inText: boolean[], step: number, foreign?: RegExp): number {
    let odd = 0, above: string | undefined;
    for (const [at, line] of lines.entries()) {
        if (isBlank(line) || inText[at]) continue;
        if (foreign?.test(line)) odd += COST.odd;
        if (above !== undefined) {
            const deeper = indentOf(line).length - indentOf(above).length, opens = OPENS.test(above), closes = CLOSES.test(line);
            const [, begins] = /^\s*(\/?)\*/.exec(above) ?? [];
            if (begins !== undefined && /^\s*\*/.test(line)) odd += deeper === begins.length ? 0 : COST.otherStep; // both of a comment
            else if (opens ? (closes ? deeper !== 0 : deeper <= 0) : closes ? deeper >= 0 : deeper > 0 && ENDS.test(above)) odd += COST.odd;
            else if (deeper > 0 && deeper !== step) odd += COST.otherStep;
        }
        above = line;
    }
    return odd;
}

/** The last of the first `count` lines that has something. */
function lineAbove(lines: string[], count = lines.length): string | undefined {
    while (--count >= 0 && isBlank(lines[count]));
    return lines[count];
}

// ─── The ways to read a patch ───────────────────────────────────────

/** What a reading asks to believe. In Python, two that differ by less than 1 are a doubt. */
const COST = {
    /** Only the first line of search_text lost indentation. */
    firstApart: 0.5,
    /** Another line of it is not written like the rest; and each one more; and some of them are as the file has them. */
    lineApart: 1, moreApart: 1, exactApart: 1,
    /** Lines of several levels are written at one. */
    oneLevel: 1,
    /** replace_text is not written like search_text; though a line not as the file has it is alike in both. */
    otherStyle: 2, sharedLine: 1,
    /** Lines that the patch keeps change their level; and nothing new holds them, when they go in; or both texts write them alike. */
    moved: 1, unheld: 2, unasked: 3,
    /** They stay at their level, but not in the block they were in. */
    captured: 1,
    /** The first line does not go where that of search_text was. */
    movedStart: 1.5,
    /** A line goes shallower than all those that search_text quotes, which lost some indentation. */
    beyond: 1,
    /** A line goes to another level than those above it that the replacement writes at the same one; new ones of two levels go to one. */
    split: 1, merged: 1,
    /** In Python, it leaves more lines out of place than there were: a stranger reading that leaves none may be what is meant. */
    breaks: 3,
    /** A block goes in by other than the file's step, and code comes after a `return`. */
    step: 3, unreachable: 1,
    /** In other languages, the one above does not explain where a line is, or it has blanks that the file does not use; or it goes in by other than the file's step. */
    odd: 3, otherStep: 1,
};

/** A way to read the indentation of a patch. */
interface Reading {
    /** The levels that tell where a line of code goes, and one inside a text of several lines. */
    code: Levels;
    text: Levels;
    unit: Unit;
    cost: number;
    /** The first line of code goes where search_text's was, and tells nothing of the others. */
    firstApart?: boolean;
    /** That line, one that the patch keeps, stays where it was. */
    keepsFirst?: boolean;
    /** replace_text is written like search_text: a line that both write alike stays as the file has it, but for these. */
    alike?: boolean;
    loose?: Set<number>;
    /** Of the lines at a level, the nearest below tells where a new one goes, and not the nearest above. */
    below?: boolean;
}

const FILE_LEVELS = new Levels([SAME]);

/** The replacement as it comes, after what the file has before the match. */
const AS_GIVEN: Reading = { code: FILE_LEVELS, text: FILE_LEVELS, unit: { mark: " ", taken: 1, fileMark: " ", given: 1 }, cost: 0, firstApart: true };

/** A line of search_text that is as the file has it, and could have been otherwise. */
const isExact = (level: Level): boolean => level.from === level.to && level.to !== "";
/** One at column 0 has nothing to lose, and says nothing of the others. */
const mayLose = (level: Level): boolean => level.from !== "" || level.to !== "";

/** How many lines after the match are read to see whether what it writes fits there. */
const LINES_BELOW = 60;
/** Of a text whose lines lost each its own measure, how many of these are tried. */
const MEASURES = 8;

/** Where a patch goes: what the file has before and after the lines it quotes, and whether it quotes them letter by letter. */
export interface PatchPlace { before: string; after: string; eol: Eol; language: string | undefined; exact: boolean }

/** What the patch writes in one of its readings. In Python, `breaks`: some lines are out of place. `shape`: their levels. */
interface Result { lines: string[]; cost: number; guess: boolean; breaks: boolean; shape: string }

/** A patch with another indentation than the lines it was found in (`found`). */
class IndentedPatch {
    private readonly python: boolean;
    private readonly above: string[];
    private readonly below: string[];
    /** What the file has before the match, in its line. */
    private readonly lead: string;
    private readonly nextLine: string | undefined;
    /** In Python, the blocks open at the start of the statement in which the match begins, and the line where that one does. */
    private readonly open: OpenBlocks;
    private readonly from: number;
    /** What is out of place already: in Python, how many lines; in other languages, what their levels cost. */
    private readonly broken: number;
    private readonly step: string;
    /** A line with the blanks that neither that step nor the lines quoted have. */
    private readonly foreign: RegExp | undefined;

    /** The first line of search_text with code, and whether it begins its line in the file. */
    private readonly first: Level;
    private readonly ownLine: boolean;
    /** The lines of search_text that tell its levels, those of code and those inside texts; and the ones of code after the first. */
    private readonly code: Level[];
    private readonly texts: Level[];
    private readonly later: Level[];
    private readonly laterTell: boolean;
    /** search_text has lines of several levels, and no line of the patch has any indentation. */
    private readonly bare: boolean;
    /** The indentations of both texts. */
    private readonly typed: string[];

    private readonly kept: number[];
    private readonly replaces: number[];
    private readonly holders: number[];
    private readonly stays: Set<number>;
    /** The first line of the replacement with code; and which ones begin inside a text, and then whether the next in the file does. */
    private readonly opening: number;
    private readonly inText: boolean[];
    /** What it writes inside a text is what the program says, and stays as given. In Python such a text is mostly a docstring, which goes with its code. */
    private readonly textsStay: boolean;

    constructor(private readonly search: string[], private readonly found: string[], private readonly replacement: string[], place: PatchPlace) {
        this.python = isPython(place.language);
        this.textsStay = place.exact && !this.python;
        this.above = place.before.split(place.eol);
        this.below = place.after.split(place.eol, LINES_BELOW);
        this.lead = this.above.pop() ?? "";
        this.nextLine = this.below.slice(1).find(line => !isBlank(line));
        const before = this.python ? readStatements([...this.above, this.lead], NO_BLOCKS, this.above.length) : undefined;
        this.open = before?.open ?? NO_BLOCKS;
        this.from = before?.next ?? 0;
        const width = found.some(line => indentOf(line).includes("\t")) ? undefined : byTimes(before?.steps ?? [])[0];
        this.step = width === undefined ? commonStep([...this.above.slice(-2000), ...found, ...this.below]) : " ".repeat(width);
        const other = this.step.includes("\t") ? WITH_SPACES : WITH_TABS;
        this.foreign = found.some(line => other.test(line)) ? undefined : other;

        const open = leftOpen(place.before, place.language);
        const marks = (lines: string[]): boolean[] => insideTexts([...lines.slice(0, -1), lines[lines.length - 1] + this.below[0], ""], place.language, open);
        const foundInText = marks(found);
        this.inText = marks(replacement);
        const levels = search.map((line, at): Level => ({ at, from: indentOf(line), to: indentOf(found[at]) }));
        const coded = levels.filter(({ at }) => !isBlank(search[at])), last = levels[levels.length - 1];
        this.first = coded[0];
        this.ownLine = this.lead === "" || this.first.at > 0;
        const telling = this.ownLine ? coded : coded.slice(1);
        // What search_text has after its last line break is the indentation of the next line, or part of it.
        if (isBlank(search[last.at]) && last.from !== "" && !isBlank(this.below[0])) telling.push({ ...last, to: indentOf(this.below[0]) });
        this.typed = [...search, ...replacement].map(indentOf).filter(indent => indent !== "");
        this.code = telling.filter(level => !foundInText[level.at]);
        this.later = this.code.filter(level => level.at !== this.first.at);
        this.laterTell = this.later.some(level => level.to !== "");
        this.bare = this.typed.length === 0 && !this.areAlike(this.code);
        // Of the lines inside a text, those written as the file has them tell more than the others.
        const texts = telling.filter(level => foundInText[level.at]);
        this.texts = this.areAlike(texts) || !texts.some(isExact) ? texts : texts.map(level => isExact(level) ? level : { ...level, alone: true });

        this.kept = keptLines(search, replacement, this.lead === "");
        this.replaces = placesTaken(this.kept, search.length);
        this.holders = holdersOf(found);
        this.stays = new Set(this.kept);
        this.opening = replacement.findIndex((line, j) => !isBlank(line) && (j > 0 || this.lead === "" || this.first.at === 0));
        this.broken = this.python ? this.statements(found).broken : this.odd(found, foundInText);
    }

    /** Whether search_text writes all these lines in the same way. */
    private areAlike(levels: Level[]): boolean {
        const [unit] = unitsOf(levels, this.typed, this.step), others = levels.filter(mayLose);
        return agree(levels, unit) || (others.every(level => level.from !== "") && agree(others, unit));
    }

    /** The ways to read it: replace_text is written like search_text, whose lines may not be all alike, or in a way of its own. */
    readings(): Reading[] {
        const { first, code, later, laterTell, kept, opening, replacement } = this, readings: Reading[] = [];
        const start = opening < 0 ? undefined : indentOf(replacement[opening]), keepsFirst = start === "" && kept[opening] >= 0;
        const texts = this.texts.length > 0 ? new Levels(this.texts) : undefined;
        const read = (known: Level[], cost: number, how: Partial<Reading> = {}): void => {
            const levels = new Levels(known.length > 0 ? known : [SAME]), telling = known.filter(level => !level.alone && level !== SAME);
            for (const unit of unitsOf(telling.length > 0 ? telling : [first], this.typed, this.step)) {
                readings.push({ code: levels, text: texts ?? levels, unit, alike: true, cost, ...how });
            }
        };
        /** Only the first line of search_text is not written like the rest. */
        const readApart = (others: Level[]): void => {
            const cost = isExact(first) ? COST.lineApart + COST.exactApart : COST.firstApart;
            // The lines written like that one go with it, or are at the level they say.
            if (first.from.length < first.to.length) {
                read([...(others.length > 0 ? others : [SAME]), { ...first, alone: true }], cost + (laterTell ? COST.split : 0), { firstApart: true });
            }
            read(others, cost, { firstApart: true });
            if (start !== undefined && start !== "" && start !== first.from) read(others, cost);
            if (keepsFirst) read(others, cost, { firstApart: true, keepsFirst });
        };

        const firstTells = later.length < code.length;
        if (code.length > 0 && this.areAlike(code)) {
            read(code, 0);
            if (firstTells && !laterTell) readApart(later);
        } else if (code.length > 0) {
            if (code.every(level => level.from === code[0].from)) {
                // A new line goes with that above it, or with that below.
                const next = this.nextLine === undefined ? [] : [{ at: this.search.length, from: code[0].from, to: indentOf(this.nextLine) }];
                read(code, COST.oneLevel);
                read([...code, ...next], COST.oneLevel, { below: true });
            }
            const laterAlike = !this.bare && firstTells && this.areAlike(later);
            if (laterAlike) readApart(later);
            // The lines that lost as much as one another, for each measure there is.
            const lost = (level: Level): number => level.to.length - level.from.length;
            for (const measure of this.bare ? [] : byTimes(code.filter(mayLose).map(lost)).slice(0, MEASURES)) {
                const isApart = (level: Level): boolean => mayLose(level) && lost(level) !== measure;
                const those = code.filter(level => !isApart(level)), others = code.filter(isApart);
                if (others.length === 1 && others[0].at === first.at) {
                    if (!laterAlike) readApart(those);
                    continue;
                }
                const cost = COST.lineApart + COST.moreApart * (others.length - 1) + (others.some(isExact) ? COST.exactApart : 0);
                const firstApart = firstTells && isApart(first);
                read(those, cost, { firstApart });
                read(those, cost, { firstApart, loose: new Set(others.map(level => level.at)) });
            }
        }
        if (readings.length === 0) read(this.texts, COST.lineApart, { firstApart: true });

        // As the file has its lines, but maybe the first one.
        const [{ unit }] = readings, [asIs] = unitsOf([], this.typed, this.step);
        const copied = (j: number): boolean => kept[j] >= 0 && !isBlank(replacement[j]) && !this.inText[j];
        const shares = replacement.some((line, j) => j !== opening && copied(j) && line === this.search[kept[j]] && line !== this.found[kept[j]]);
        const cost = COST.otherStyle + (shares ? COST.sharedLine : 0);
        const asFile: Reading = { code: FILE_LEVELS, text: FILE_LEVELS, unit: asIs.mark === asIs.fileMark ? asIs : unit, cost };
        readings.push({ ...asFile, firstApart: true }, asFile);
        if (keepsFirst) readings.push({ ...asFile, firstApart: true, keepsFirst });
        if (start !== undefined && this.ownLine) {
            // From the level of its first line, or from those of the lines it keeps, and then the first one may be apart.
            const own = new Levels([{ at: 0, from: start, to: first.to }]);
            readings.push({ code: own, text: own, unit, cost });
            const stay = replacement.flatMap((line, j): Level[] => copied(j) ? [{ at: kept[j], from: indentOf(line), to: indentOf(this.found[kept[j]]) }] : []);
            if (stay.length > 0 && agree(stay, unit)) {
                const levels = new Levels(stay);
                readings.push({ code: levels, text: levels, unit, cost }, { code: levels, text: levels, unit, cost: cost + COST.firstApart, firstApart: true });
            }
        }
        return readings;
    }

    /** The lines that the patch writes in the file, in one of its readings. */
    write(reading: Reading): string[] {
        const { first, kept, opening, replacement, search, found, replaces } = this, { unit } = reading, next = nextKept(kept, search.length);
        let near = 0; // the line of search_text after the last one kept
        return replacement.map((line, j) => {
            const i = kept[j];
            if (i >= 0) near = i + 1;
            const ends = j === replacement.length - 1 && isBlank(line); // what follows the last line break
            if (this.textsStay && this.inText[j] && j > 0 && !ends) return line;
            // A blank line keeps its spaces, which may be part of a text.
            if (isBlank(line)) return i >= 0 && !ends ? found[i] : "";
            if (reading.alike && i >= 0 && line === search[i] && !reading.loose?.has(i)) return found[i];
            if (j === 0 && this.lead !== "" && first.at > 0) return line;
            if (j === opening && reading.keepsFirst) return found[i];
            const own = indentOf(line), code = line.slice(own.length);
            if (j === opening && (reading.firstApart || !this.ownLine) && (own === "" || own.startsWith(first.from) || first.from.startsWith(own))) {
                return (own === "" ? first.to : new Levels([first]).place(own, unit)) + code;
            }
            const nearest = (same: Level[]): Level => {
                const replaced = same[levelsBefore(same, replaces[j])];
                if (replaced?.at === replaces[j]) return replaced;
                return same[reading.below ? Math.min(levelsBefore(same, next[j]), same.length - 1) : Math.max(0, levelsBefore(same, near) - 1)];
            };
            return (this.inText[j] ? reading.text : reading.code).place(own, unit, nearest) + code;
        });
    }

    /** What the lines that a reading writes ask to believe. */
    price(lines: string[], reading: Reading): number {
        const { first, kept, opening, replacement, search, found } = this, holders = holdersOf(lines), { shallowest } = reading.code;
        const cut = reading.code.differ(reading.unit);
        /** The new lines that may hold others. */
        const holds = lines.map((line, j) => kept[j] < 0 && (this.python ? /[:([{\\]\s*(?:#.*)?$/.test(line) : !ENDS.test(line)));
        /** The levels where the lines that the replacement writes at one go, up to a blank line. */
        const levels = new Map<string, Set<string>>(), typed = new Map<string, Set<string>>();
        let cost = reading.cost, moved = 0, split = false, merged = false, beyond = false, captured = false;
        lines.forEach((line, j) => {
            if (isBlank(line)) levels.clear();
            if (isBlank(line) || this.inText[j]) return;
            const i = kept[j], own = indentOf(replacement[j]), level = indentOf(line), by = i < 0 ? 0 : level.length - indentOf(found[i]).length;
            const startsApart = j === opening && reading.firstApart;
            if (i < 0 || by !== 0) beyond ||= cut && own.length < shallowest && !startsApart;
            // Next to lines that tell more, the level of a first line apart tells nothing.
            if (!(startsApart && reading.alike && this.laterTell)) {
                const seen = levels.get(own) ?? new Set();
                levels.set(own, seen.add(level));
                if (i < 0) split ||= seen.size > 1;
            }
            if (i < 0 && !startsApart) {
                const from = typed.get(level) ?? new Set();
                typed.set(level, from.add(own));
                merged ||= from.size > 1;
            }
            if (i < 0) return;
            const byNew = holders[j] >= 0 && holds[holders[j]];
            if (by === 0) {
                const former = this.holders[i];
                captured ||= byNew === (former < 0 || this.stays.has(former));
            } else if (by !== moved) {
                const held = by > 0 && byNew;
                cost += COST.moved + (by > 0 && !held ? COST.unheld : 0) + (!held && replacement[j] === search[i] ? COST.unasked : 0);
            }
            moved = by;
        });
        if (opening >= 0 && this.ownLine && indentOf(lines[opening]) !== first.to && lines[opening] !== found[kept[opening]]) cost += COST.movedStart;
        return cost + (split ? COST.split : 0) + (merged ? COST.merged : 0) + (beyond ? COST.beyond : 0) + (captured ? COST.captured : 0);
    }

    /** The lines that the file has around, with these in the place of the quoted ones. */
    private inPlace(above: string[], lines: string[], below: string[]): string[] {
        return [...above, ...lines.map((line, j) => (j === 0 ? this.lead : "") + line + (j === lines.length - 1 ? this.below[0] : "")), ...below];
    }

    /** In Python, the statements there would be with these lines. */
    private statements(lines: string[]): Statements {
        const read = readStatements(this.inPlace(this.above.slice(this.from), lines, this.below.slice(1)), this.open);
        // At the end of the file, a block that begins has nothing in it.
        return read.open.begins && this.below.length < LINES_BELOW ? { ...read, broken: read.broken + 1 } : read;
    }

    /** In other languages, what the levels of these lines would cost there. */
    private odd(lines: string[], inText: boolean[]): number {
        return oddLevels(this.inPlace([lineAbove(this.above) ?? ""], lines, [this.nextLine ?? ""]), [inText[0], ...inText], this.step.length, this.foreign);
    }

    /** Adds what it costs between the lines that the file has around it: only what was not out of place before. */
    fit(result: Result): void {
        if (!this.python) {
            result.cost += Math.max(0, this.odd(result.lines, this.inText) - this.broken);
            return;
        }
        const { columns, broken, steps, unreachable } = this.statements(result.lines);
        const step = this.step.includes("\t") ? 8 * this.step.length : this.step.length;
        result.breaks = broken > this.broken;
        result.cost += (result.breaks ? COST.breaks : 0) + COST.step * steps.filter(width => width !== step).length + COST.unreachable * unreachable;
        result.shape = columns.join(" ");
    }

    /** Only a guess, when several levels are written as one: a new line goes with that above it or with that below. */
    isGuess(reading: Reading): boolean {
        return this.bare && reading.alike === true;
    }

    /** Whether a line written like the one that opened its block stays without it: it may stay in or go out. */
    losesHeader(): boolean {
        const header = (lines: string[], at: number): string | undefined => {
            const line = lineAbove(lines, at);
            return line !== undefined && pythonLogicalLine([line], 0).opensBlock ? line : undefined;
        };
        return this.replacement.some((line, j) => {
            const i = this.kept[j];
            if (i < 0 || isBlank(line) || this.inText[j] || line !== this.search[i]) return false;
            const opener = header(this.search, i);
            return opener !== undefined && indentOf(opener) === indentOf(line) && header(this.replacement, j) === undefined;
        });
    }
}

/**
 * The lines of a replacement with the file's indentation, for a patch that quotes the file's lines (`found`) with another
 * one (`search`). In Python, where the level is part of the code, one that the patch leaves in doubt is an error. `asGiven`:
 * what it writes when its text is taken letter by letter, which is right unless it leaves something out of place.
 */
export function withFileIndentation(search: string[], found: string[], replacement: string[], place: PatchPlace, asGiven?: string[]): string[] {
    if (search.join("\n") === replacement.join("\n")) return found;
    if (search.every(isBlank)) return replacement.map(line => isBlank(line) ? "" : line);
    const patch = new IndentedPatch(search, found, replacement, place), results = new Map<string, Result>();
    const add = (lines: string[], cost: number, guess: boolean): void => {
        const text = lines.join("\n");
        if (cost < (results.get(text)?.cost ?? Infinity)) results.set(text, { lines, cost, guess, breaks: false, shape: "" });
    };
    if (asGiven) add(asGiven, patch.price(asGiven, AS_GIVEN), false);
    for (const reading of patch.readings()) {
        const lines = patch.write(reading);
        add(lines, patch.price(lines, reading), patch.isGuess(reading));
    }
    results.delete(found.join("\n")); // a patch changes something
    const all = [...results.values()];
    if (all.length < 2) return all[0]?.lines ?? found;
    for (const result of all) patch.fit(result);
    // Of two that ask for the same, the one that the syntax check refuses.
    all.sort((a, b) => a.cost - b.cost || Number(b.breaks) - Number(a.breaks));
    const [best] = all, close = all.filter(result => result.breaks === best.breaks && result.cost - best.cost < 1);
    const given = asGiven && results.get(asGiven.join("\n"));
    // When none fits, another patch may bring what is missing.
    if (given && (close.includes(given) || best.breaks)) return given.lines;
    const differ = (some: Result[]): boolean => some.some(result => result.shape !== some[0].shape);
    if (isPython(place.language) && (differ(close) || differ(all.filter(result => result.guess)) || patch.losesHeader())) {
        throw new Error("[NREKI] Patch failed: search_text and replace_text do not tell at which level of the file their lines go. " +
            "Copy its lines as the file has them.");
    }
    return best.lines;
}
