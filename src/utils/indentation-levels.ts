/**
 * indentation-levels.ts — how a patch writes the levels of indentation of a file: with something taken off, two spaces for
 * four, spaces for tabs.
 */

export const indentOf = (line: string): string => /^[ \t]*/.exec(line)?.[0] ?? "";
export const isBlank = (line: string): boolean => line.trim() === "";

/** The indentation of line `at` of search_text, there (`from`) and in the file (`to`). `alone`: it says nothing of other levels. */
export interface Level { at: number; from: string; to: string; alone?: boolean }

/** `taken` characters of the patch's indentation, all `mark`, are `given` characters `fileMark` of the file's. */
export interface Unit { mark: string; taken: number; fileMark: string; given: number }

/** The level of a text that has its indentation as the file does. */
export const SAME: Level = { at: -1, from: "", to: "" };

/** Blanks of the patch as the file writes them: its whole steps, and what is left over as it is. */
function inFile(blanks: string, { mark, taken, fileMark, given }: Unit): { steps: string; rest: string } {
    let run = 0;
    while (blanks[run] === mark) run++;
    const steps = Math.floor(run / taken);
    return { steps: fileMark.repeat(steps * given), rest: blanks.slice(steps * taken) };
}

const written = (blanks: string, unit: Unit): string => {
    const { steps, rest } = inFile(blanks, unit);
    return steps + rest;
};

/** The levels that tell where the lines of a patch go, in the order of its lines. */
export class Levels {
    /** Those of each indentation in the patch, and the one they all have in the file, if they do; `indents` has the shallowest first. */
    private readonly byIndent = new Map<string, { same: Level[]; to?: string }>();
    private readonly indents: string[];
    private readonly alone = new Map<string, string>();
    /** The width of the shallowest one in the patch. */
    readonly shallowest: number = Infinity;

    constructor(private readonly levels: Level[]) {
        for (const level of levels) {
            this.shallowest = Math.min(this.shallowest, level.from.length);
            const known = this.byIndent.get(level.from);
            if (level.alone) this.alone.set(level.from, level.to);
            else if (!known) this.byIndent.set(level.from, { same: [level], to: level.to });
            else {
                known.same.push(level);
                if (known.to !== level.to) known.to = undefined;
            }
        }
        this.indents = [...this.byIndent.keys()].sort((a, b) => a.length - b.length);
    }

    /** Whether the patch is not as the file at some of these levels. */
    differ(unit: Unit): boolean {
        return this.levels.some(level => written(level.from, unit) !== level.to);
    }

    /** The file's indentation for one of the patch: that of its level (`nearest`, of the lines that have it), or as far from another. */
    place(typed: string, unit: Unit, nearest: (same: Level[]) => Level = same => same[0]): string {
        const levelOf = (from: string): string => {
            const known = this.byIndent.get(from);
            return known === undefined ? "" : known.to ?? nearest(known.same).to;
        };
        if (this.byIndent.has(typed)) return levelOf(typed);
        const alone = this.alone.get(typed);
        if (alone !== undefined) return alone;
        const under = this.indents.filter(from => typed.startsWith(from)).at(-1);
        if (under !== undefined) return levelOf(under) + written(typed.slice(under.length), unit);
        const above = this.indents.find(from => from.startsWith(typed)), level = levelOf(above ?? this.indents[0]);
        if (above === undefined) {
            // Neither goes on from the other, as a tab and two spaces next to two tabs: as far apart as once they are written.
            const far = written(typed, unit).length - written(this.indents[0] ?? "", unit).length;
            return level.slice(0, Math.max(0, level.length + far)) + unit.fileMark.repeat(Math.max(0, far));
        }
        // Shallower than every line the patch quotes: as much shallower in the file.
        const { steps, rest } = inFile(above.slice(typed.length), unit);
        return level.slice(0, Math.max(0, level.length - steps.length - (unit.mark === unit.fileMark ? rest.length : 0)));
    }
}

/** Whether each of these levels is as far from the shallowest one in the file as in the patch. */
export function agree(levels: Level[], unit: Unit): boolean {
    const lowest = new Levels([...levels].sort((a, b) => a.from.length - b.from.length).slice(0, 1));
    return levels.every(level => lowest.place(level.from, unit) === level.to);
}

/** These values, each once: first what most of them are, and of those that are as many, the first. */
export function byTimes<T>(values: T[]): T[] {
    const times = new Map<T, number>();
    for (const value of values) times.set(value, (times.get(value) ?? 0) + 1);
    return [...times].sort((a, b) => b[1] - a[1]).map(([value]) => value);
}

/** The step with which most of these lines go in. */
export function commonStep(lines: string[]): string {
    const steps: string[] = [];
    let above = "";
    for (const line of lines) {
        const own = indentOf(line);
        if (own.length === line.length || line[own.length] === "*") continue;
        if (own.length > above.length && own.startsWith(above)) steps.push(own.slice(above.length));
        above = own;
    }
    return byTimes(steps)[0] ?? "    ";
}

/**
 * How the steps of a patch, whose indentations are `typed`, are written in a file whose own is `step`: the levels it quotes
 * tell, and then the usual widths. The second one, when there is, may be as well.
 */
export function unitsOf(levels: Level[], typed: string[], step: string): [Unit, ...Unit[]] {
    const told = levels.map(level => level.to).filter(to => to !== "");
    const mark = typed.some(indent => indent.includes("\t")) ? "\t" : " ";
    const fileMark = (told.length > 0 ? told.join("") : step).includes("\t") ? "\t" : " ";
    const unit = (taken: number, given: number): Unit => ({ mark, taken, fileMark, given });
    // The levels are the file's, with nothing taken off; or as far from one another, with something taken off and nothing added.
    const whole = (option: Unit): boolean => levels.some(level => level.from !== "") && levels.every(level => written(level.from, option) === level.to);
    const cut = (option: Unit): boolean => agree(levels, option) && levels.every(level => written(level.from, option).length <= level.to.length);
    if (mark === fileMark) {
        // Two spaces for four, or four for two. One level alone may be either, when the patch has others half as deep.
        const plain = unit(1, 1), double = unit(1, 2), half = unit(2, 1);
        if (levels.some(level => level.from !== levels[0].from)) {
            return [agree(levels, plain) ? plain : mark === " " && cut(double) ? double : step === "  " && cut(half) ? half : plain];
        }
        return mark === " " && step.length % 4 === 0 && cut(double) && typed.some(indent => indent.length % step.length !== 0) ? [plain, double] : [plain];
    }
    const options = fileMark === "\t" ? [4, 2, 8, 3].map(taken => unit(taken, 1)) : [...new Set([step.length, 4, 2, 8, 3])].map(given => unit(1, given));
    // Of the steps that the levels allow, the one most lines of the patch are made of.
    const left = options.filter(cut), fits = left.map(option => typed.filter(indent => indent.length % option.taken === 0).length);
    return [options.find(whole) ?? left[fits.indexOf(Math.max(...fits))] ?? options[0]];
}
