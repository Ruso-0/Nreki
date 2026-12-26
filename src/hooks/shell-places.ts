/**
 * shell-places.ts — whether what a shell command writes lands outside the project.
 *
 * The shell hook (host-hooks.ts) refuses a command that writes a source file, because that write skips NREKI's checks.
 * Outside the project nobody checks a native edit either, so a refusal there only makes the agent write the command
 * twice: 83 of the 85 refusals logged on one computer by 2026-12-26 were scratch files, other checkouts and notes.
 *
 * So a command is read as its shell reads it: its steps, the folder each one runs in, and the file each word names. One
 * reader serves Bash and PowerShell, because the hook is not told which of them gets the command. What the text does not
 * settle (the output of a command, a glob, a variable set in a loop, what the two shells read differently) has no value,
 * and a write that depends on it is refused as before. A script that the command writes outside and runs is judged by what
 * the script writes: 28 of the 1,388 recorded commands that the hook used to refuse edited the project that way.
 */
import fs from "fs";
import os from "os";
import path from "path";
import { isSameOrInside } from "../project-root.js";

/** A source file, by its extension. */
export const SOURCE = String.raw`\.(?:[cm]?[jt]sx?|pyi?|go|rs|java|kt|cs|rb|php|swift|vue|svelte)\b(?!\.[\w-])`;
/** A file name with a source extension at its end, spaces allowed. */
export const SOURCE_NAME = new RegExp(SOURCE + "$");

/** A piece of a word: text as it stands, or the variable whose value goes there. */
type Piece = { text: string } | { name: string };

interface Word {
    from: number;
    to: number;
    /** ">": the file an output redirect writes; "<": what an input redirect reads; "": an argument. */
    role: "" | ">" | "<";
    /** null: something in it only the shell can tell. */
    pieces: Piece[] | null;
    /** What the shell makes of it, and the file that names; null when the text does not settle it. */
    value: string | null;
    file: string | null;
}

/** One program and its words, or one assignment (`S="…"`, `$s = "…"`). */
interface Step {
    from: number;
    to: number;
    words: Word[];
    /** The variable an assignment sets. */
    sets: string | null;
    /** The text of its heredocs. `plain`: the shell changes nothing in it. */
    docs: Array<{ from: number; to: number; plain: boolean }>;
    /** Inside brackets, a loop or a condition. */
    nested: boolean;
    /** The operator after it: `&&`, `||`, `|`, `;`, `&`, a line break or a bracket; "" at the end. */
    end: string;
    /** The folder it runs in; null when the text does not settle it. */
    folder: string | null;
    /** It is what a .NET call that writes a file is given. */
    call: boolean;
}

const CHANGES_FOLDER = /^(?:cd|chdir|pushd|popd|sl|set-location|push-location|pop-location)$/i;
/** Words before the program itself. */
const LEAD = /^(?:if|elif|while|until|then|do|else|!|time|command|builtin|exec|nohup|sudo|[A-Za-z_]\w*=.*)$/s;
/** `[IO.File]::WriteAllText(`, up to its bracket: the file it writes is the first word of the next step. */
const FILE_CALL = /::(?:Write|Append)All(?:Text|Lines)\($/i;
const SETS_CONTENT = /^(?:set-content|add-content|out-file)$/;
/** Programs that take files to another place. */
const TAKES_FILES = /^(?:cp|copy|copy-item|cpi|mv|move|move-item|mi|ln|install|rsync)$/;
/** Commands after which any variable or folder can be another. */
const SETS_ANYTHING = /^(?:eval|source|\.|iex|invoke-expression)$/i;
const INTERPRETER = /^(?:python[\d.]*|py|node|deno|bun|ruby)$/;
/** The flags of an interpreter that come before its code. */
const CODE_FLAG = /^(?:-[a-zA-Z]*[cep]|--(?:eval|print)\b.*)$/s;
/** Programs whose words or input are commands for another shell. */
const RUNS_TEXT = /^(?:|bash|sh|zsh|dash|ksh|fish|pwsh|powershell|cmd|eval|source|\.|xargs|find|ssh|wsl|docker|env|parallel)$/;
/** Programs that do not run a file they are given. */
const READS = /^(?:\[|cat|chmod|cmp|cygpath|diff|echo|get-content|git|grep|head|ls|mkdir|printf|remove-item|rg|rm|sed|stat|tail|tee|test|wc)$/;
/** What tells PowerShell from Bash, for a text the two read differently. */
const POWERSHELL = /(?:^|[\s;({])\$\w+\s*=|\$env:|\b(?:Add|Convert\w*|Copy|ForEach|Get|Join|Measure|Move|New|Out|Remove|Rename|Resolve|Select|Set|Sort|Split|Start|Stop|Test|Where|Write)-[A-Z]\w+/;

/** Splits a command into steps and words. With a `depth`, only what a `$(…)` between double quotes holds, up to its bracket. */
class ShellReader {
    private readonly steps: Step[] = [];
    private readonly waiting: Array<{ step: Step; mark: string; tabs: boolean; plain: boolean }> = [];
    private brackets = 0;
    private blocks = 0;
    private step: Step;
    /** The text was not read as the shell runs it: a quote left open, or one the two shells end at different places. */
    private lost = false;

    constructor(private readonly text: string, private at = 0, private readonly depth = 0, private readonly powershell = POWERSHELL.test(text)) {
        this.step = this.start(at);
    }

    read(): Step[] | null {
        const { text } = this;
        while (this.at < text.length && !this.lost) {
            const c = text[this.at];
            const pair = text.slice(this.at, this.at + 2);
            if (pair === "<#") this.lost = true; // a comment of PowerShell, over several lines
            else if (c === "\n") this.endLine();
            else if (/\s/.test(c)) this.at++;
            else if ((this.powershell ? /^`\r?\n/ : /^\\\r?\n/).test(text.slice(this.at, this.at + 3))) this.at = text.indexOf("\n", this.at) + 1;
            else if (c === "#") this.at = this.lineEnd(this.at);
            else if (pair === "&&" || pair === "||") this.endStep(pair);
            else if (c === ";" || c === "|" || (c === "&" && pair !== "&>")) this.endStep(c);
            else if (c === "(" || (c === "{" && !/^\{[^\s{}]*[,.][^\s{}]*\}/.test(text.slice(this.at, this.at + 200)))) {
                this.endStep(c);
                this.step.nested = ++this.brackets > 0;
            } else if (c === ")" && this.depth > 0 && this.brackets === 0) break;
            else if (c === ")" || c === "}") {
                this.endStep(c);
                this.brackets = Math.max(0, this.brackets - 1);
                this.step.nested = this.brackets + this.blocks > 0;
            } else if (!this.assignment() && !this.redirect()) this.word("");
        }
        this.endStep("");
        return this.lost ? null : this.steps;
    }

    private start(from: number): Step {
        const call = FILE_CALL.test(this.text.slice(Math.max(0, from - 40), from));
        return { from, to: from, words: [], sets: null, docs: [], nested: this.brackets + this.blocks > 0, end: "", folder: null, call };
    }

    private lineEnd(from: number): number {
        const end = this.text.indexOf("\n", from);
        return end < 0 ? this.text.length : end;
    }

    private endStep(operator: string): void {
        const { step } = this;
        const last = this.steps.at(-1);
        if (step.words.length > 0 || step.sets !== null || step.docs.length > 0) {
            step.to = this.at;
            step.end = operator;
            const first = step.words.length > 0 && step.sets === null ? this.text.slice(step.words[0].from, step.words[0].to) : "";
            if (/^(?:then|do|case)$/.test(first)) {
                this.blocks++;
                step.nested = true;
            } else if (/^(?:fi|done|esac|elif)$/.test(first)) this.blocks = Math.max(0, this.blocks - 1);
            this.steps.push(step);
        } else if (last && /[)}]/.test(operator + last.end)) {
            // What comes after a group depends on the group: `(…) && cd x`.
            last.end = operator;
        }
        this.at += operator.length;
        this.step = this.start(this.at);
    }

    /** A line break: the text of the heredocs opened on the line comes next. */
    private endLine(): void {
        this.endStep("\n");
        for (const { step, mark, tabs, plain } of this.waiting.splice(0)) {
            const from = this.at;
            let to = this.text.length;
            let next = to;
            for (let line = from; line < this.text.length;) {
                const stop = this.lineEnd(line);
                const words = this.text.slice(line, stop).replace(/\r$/, "");
                if ((tabs ? words.replace(/^\t+/, "") : words) === mark) {
                    to = line;
                    next = stop;
                    break;
                }
                line = stop + 1;
            }
            step.docs.push({ from, to, plain });
            this.at = next;
        }
    }

    /** `S="…"`, `export S=…`, `$s = "…"` or `$env:X = "…"` at the start of a step. */
    private assignment(): boolean {
        if (this.step.words.length > 0 || this.step.sets !== null) return false;
        const m = this.match(/(?:export[ \t]+)?([A-Za-z_]\w*)=(?!=)|\$((?:env:)?[A-Za-z_]\w*)[ \t]*=(?![=~])[ \t]*/y);
        if (!m) return false;
        const { step } = this;
        const from = this.at;
        this.at += m[0].length;
        this.word("");
        step.sets = m[1] ?? m[2];
        // `OUT=x node …` is for that program alone, and `export A=1 B=2` sets several: words of the step.
        if (m[1] !== undefined && /^[ \t]+[^\s;|&#)]/.test(this.text.slice(this.at, this.at + 200))) {
            step.sets = null;
            const value = step.words.pop();
            const name = from + m[0].indexOf(`${m[1]}=`);
            step.words.push({ from: name, to: this.at, role: "", pieces: value?.pieces ? [{ text: `${m[1]}=` }, ...value.pieces] : null, value: null, file: null });
        }
        return true;
    }

    /** A redirect with its file. `2>&1` has none. */
    private redirect(): boolean {
        const m = this.match(/(?:\d+|&|\*)?(>>|>\||>|<<<|<<-|<<|<>|<)(?:&(?:\d+|-)|&)?/y);
        if (!m) return false;
        this.at += m[0].length;
        if (/&[\d-]/.test(m[0].slice(1))) return true;
        while (/[ \t]/.test(this.text[this.at] ?? "")) this.at++;
        const heredoc = m[1] === "<<" || m[1] === "<<-";
        const from = this.at;
        this.word(m[1].startsWith("<") ? "<" : ">");
        if (heredoc) {
            this.step.words.pop();
            const mark = this.text.slice(from, this.at);
            this.waiting.push({ step: this.step, mark: mark.replace(/['"\\]/g, ""), tabs: m[1] === "<<-", plain: /['"\\]/.test(mark) });
        }
        return true;
    }

    private match(pattern: RegExp): RegExpExecArray | null {
        pattern.lastIndex = this.at;
        return pattern.exec(this.text);
    }

    private word(role: Word["role"]): void {
        const { text } = this;
        const from = this.at;
        let pieces: Piece[] | null = [];
        const add = (piece: Piece | null): void => {
            if (piece === null) pieces = null;
            else pieces?.push(piece);
        };
        const ends = this.step.call ? /[\s;|&<>(),]/ : /[\s;|&<>()]/;
        while (this.at < text.length && !ends.test(text[this.at]) && !this.lost) {
            const c = text[this.at];
            const next = text[this.at + 1] ?? "";
            const plain = this.match(/[^\s;|&<>()'"$\\`*?[\]{}~@]+/y);
            if (plain) {
                add({ text: plain[0] });
                this.at += plain[0].length;
            } else if (c === "'") {
                const end = text.indexOf("'", this.at + 1);
                if (end < 0) this.lost = true;
                // 'it''s' has a quote inside in PowerShell and none in Bash.
                add(text[end + 1] === "'" ? null : { text: text.slice(this.at + 1, end) });
                this.at = end + 1;
            } else if (c === "\"") this.quoted(add);
            else if (c === "$") add(this.variable(false));
            else if (c === "`") {
                // PowerShell's escape. In Bash it opens a command that runs in another shell.
                this.lost = !this.powershell;
                if (/[\r\n]/.test(next)) break;
                add(null);
                this.at += 2;
            } else if (c === "\\" && /[;|&()]/.test(next) && (this.powershell || this.at > from)) {
                this.lost = true; // `cd dir\; ls`: PowerShell ends the word there, and Bash takes the `;` for part of it
            } else if (c === "\\" && ((process.platform === "win32" && /[\w.$-]/.test(next)) || (this.powershell && /[\r\n]/.test(next)))) {
                add({ text: "/" });
                this.at++;
            } else if (c === "\\") {
                add(null);
                this.at += 2;
            } else if (c === "~" && this.at === from && /^(?:[\\/\s;|&)]|$)/.test(next)) {
                add({ name: "HOME" });
                this.at++;
            } else if (c === "@" && this.at === from && /^@['"]\r?\n/.test(text.slice(from, from + 4))) this.hereString(add);
            else {
                add(c === "@" || c === "~" ? { text: c } : null);
                this.at++;
            }
        }
        if (this.at > from) this.step.words.push({ from, to: this.at, role, pieces, value: null, file: null });
        if (this.step.call && text[this.at] === ",") this.at++;
    }

    /** What stands between double quotes. */
    private quoted(add: (piece: Piece | null) => void): void {
        const { text } = this;
        this.at++;
        while (this.at < text.length) {
            const c = text[this.at];
            const next = text[this.at + 1] ?? "";
            const plain = this.match(/[^"$\\`]+/y);
            if (plain) {
                add({ text: plain[0] });
                this.at += plain[0].length;
            } else if (c === "\"") {
                this.at++;
                if (text[this.at] === "\"") add(null);
                return;
            } else if (c === "$" && next === "(") {
                // A command of its own, with its own quotes.
                add(null);
                const inner = new ShellReader(text, this.at + 2, this.depth + 1, this.powershell);
                if (this.depth > 20 || inner.read() === null || text[inner.at] !== ")") break;
                this.at = inner.at + 1;
            } else if (c === "$") add(this.variable(true));
            else if (c === "\\" && next === "\"") {
                // The quote goes on in Bash and ends in PowerShell, as in "C:\dir\".
                if (this.powershell) break;
                add({ text: "\"" });
                this.at += 2;
            } else if (c === "\\") {
                add(next === "$" || next === "`" ? null : { text: next === "\\" || next === "\n" ? next.trim() : "\\" });
                this.at += next === "" || !"\\$`\n".includes(next) ? 1 : 2;
            } else {
                add(null);
                if (next === "\"") break;
                this.at++;
            }
        }
        this.lost = true;
    }

    /** `$name`, `${name}` or `$env:NAME`; null for anything else after a `$`. */
    private variable(quoted: boolean): Piece | null {
        const m = this.match(/\$(?:\{((?:env:)?[A-Za-z_]\w*)\}|((?:env:)?[A-Za-z_]\w*))/iy);
        this.at += m ? m[0].length : 1;
        const next = this.text[this.at] ?? "";
        // `$x:y`, and `$x.y` or `$x[0]` without quotes, are something else in PowerShell.
        if (!m || (m[1] === undefined && (next === ":" || (!quoted && (next === "." || next === "["))))) return null;
        return { name: m[1] ?? m[2] };
    }

    /** PowerShell's `@'…'@` and `@"…"@`, each mark on its own line. */
    private hereString(add: (piece: Piece | null) => void): void {
        const quote = this.text[this.at + 1];
        const end = this.text.indexOf(`\n${quote}@`, this.at + 2);
        if (end < 0) this.lost = true;
        const body = this.text.slice(this.text.indexOf("\n", this.at) + 1, Math.max(end, 0));
        add(quote === "'" || !/[$`]/.test(body) ? { text: body } : null);
        this.at = end + 3;
    }
}

/** A step's words from its program on: the name of the program, without folder or `.exe`, and its arguments. */
function programOf(step: Step): { program: string; args: Word[] } {
    const words = step.words.filter(w => w.role === "");
    const at = words.findIndex(w => w.value === null || !LEAD.test(w.value));
    const program = at < 0 ? "" : (words[at].value ?? "").replace(/^.*[\\/]/s, "").replace(/\.exe$/i, "").toLowerCase();
    return { program, args: at < 0 ? [] : words.slice(at + 1) };
}

/** The file a word names. In Git Bash `/c/x` is C:/x and `/tmp` the temporary folder. */
function fileNamed(value: string | null, folder: string | null): string | null {
    if (!value) return null;
    let name = value;
    if (process.platform === "win32") {
        name = name.replace(/\\/g, "/").replace(/^\/([a-z])(?=\/|$)/i, "$1:").replace(/^\/tmp(?=\/|$)/, () => os.tmpdir());
        if (/^[a-z]:$/i.test(name)) name += "/";
        // A share, another folder of Git Bash, or a name on whatever folder that drive is at.
        if (/^\/|^[a-z]:(?!\/|\\)/i.test(name)) return null;
    }
    return path.isAbsolute(name) ? path.resolve(name) : folder === null ? null : path.resolve(folder, name);
}

/** What a word says: its value, or else its text. */
function nameOf(w: Word, text: string): string {
    return w.value ?? text.slice(w.from, w.to).replace(/["']+$/, "");
}

/** Whether a word names a file of another kind, or none: `out.json`, `$null`. A folder can hold source files. */
function isOther(w: Word, text: string): boolean {
    const name = nameOf(w, text);
    return /\.\w+$|^\$null$/i.test(name) && !SOURCE_NAME.test(name);
}

/** Whether a word names a source file, or can: the `"$f"` of a loop. */
function isSource(w: Word, text: string): boolean {
    return w.value !== null ? SOURCE_NAME.test(w.value) : !isOther(w, text);
}

function isFolder(name: string): boolean {
    try { return fs.statSync(name).isDirectory(); } catch { return false; }
}

/** The names a command sets in ways that are not followed: `for S in`, `read S`, `S+=…`, or one value or another. */
function unsettledNames(steps: readonly Step[], text: string): Set<string> {
    const names = new Set<string>();
    // Each name set so far, and whether that may not have happened. `$S` and `$s` are one variable in PowerShell.
    const set = new Map<string, { name: string; maybe: boolean }>();
    const powershell = POWERSHELL.test(text);
    steps.forEach((s, at) => {
        if (s.sets !== null) {
            const key = powershell ? s.sets.toLowerCase() : s.sets;
            const maybe = s.nested || /^(?:&&|\|\|)$/.test(steps[at - 1]?.end ?? "");
            const other = set.get(key);
            if (other && (maybe || other.maybe || other.name !== s.sets)) names.add(s.sets).add(other.name);
            set.set(key, { name: s.sets, maybe: maybe || other?.maybe === true });
        }
        s.words.forEach((w, i) => {
            const word = text.slice(w.from, w.to);
            const next = s.words[i + 1];
            // `S`, `S=…`, `S+=…`; and `$s` only when it is set: `[string]$s = …`, `$s += …`, `foreach ($s in …)`.
            const m = /^([A-Za-z_]\w*)(?:$|[-+]?=|\[)/.exec(word)
                ?? /^(?:\[[^\]'"]*\])?\$\{?(?:(?:script|global|local|private):)?((?:env:)?[A-Za-z_]\w*)\}?(?:[-+]?=|\+\+|--|,$)/i.exec(word)
                ?? (next && /^(?:in$|[-+*/]?=)/.test(text.slice(next.from, next.to)) ? /((?:env:)?[A-Za-z_]\w*)\}?$/.exec(word) : null);
            if (m) names.add(m[1]);
        });
    });
    return names;
}

/** Gives each step its folder, and each word its value and its file, as far as the text settles them. */
function settle(steps: readonly Step[], text: string): void {
    const raw = (w: Word | undefined): string => w ? text.slice(w.from, w.to) : "";
    const unsettled = unsettledNames(steps, text);
    const values = new Map<string, string | null>();
    // From a `source` on, or in the whole command when a loop can repeat it, no name is settled.
    let blind = steps.some(s => s.nested && (SETS_ANYTHING.test(raw(s.words[0])) || (LEAD.test(raw(s.words[0])) && SETS_ANYTHING.test(raw(s.words[1])))));
    const valueOf = (name: string): string | null => {
        if (blind || unsettled.has(name)) return null;
        const known = values.get(name);
        if (known !== undefined) return known;
        return /^(?:env:)?(?:TEMP|TMP)$/i.test(name) ? os.tmpdir() : /^(?:(?:env:)?USERPROFILE|HOME)$/.test(name) ? os.homedir() : null;
    };
    // A `cd` in a loop, a condition or brackets, or one that is only an argument, or a function, which runs where it is
    // called: no step's folder is settled.
    const wanders = steps.some(s => s.words.some((w, i) => CHANGES_FOLDER.test(raw(w)) && (i > 0 || s.nested))
        || raw(s.words[0]) === "function" || (s.words.length === 1 && /^[\w-]+\(\)$/.test(text.slice(s.words[0].from, s.to + 2))));
    const made = new Set<string>();
    let here: string | null = null; // the folder of the next step
    let later: string | null = null; // and of what comes after this chain of `&&`
    let maybe = false; // whether a step before it in the chain can fail
    let before = "";
    for (const step of steps) {
        step.folder = here;
        for (const w of step.words) {
            const parts = w.pieces?.map(p => "text" in p ? p.text : valueOf(p.name)) ?? [null];
            w.value = parts.includes(null) ? null : parts.join("");
            // .NET does not follow Set-Location: only a full path is settled.
            w.file = fileNamed(w.value, step.call ? null : here);
        }
        const { program, args } = programOf(step);
        if (step.sets !== null) {
            values.set(step.sets, step.words.length === 1 && !/^[|({]$/.test(step.end) ? step.words[0].value : null);
        } else if (CHANGES_FOLDER.test(program)) {
            const targets = args.filter(w => !w.value?.startsWith("-"));
            const piped = before === "|" || before === "&" || step.end === "|" || step.end === "&";
            const target = wanders || piped || targets.length !== 1 ? null : targets[0].file;
            here = target;
            later = target !== null && !maybe && (made.has(target) || isFolder(target)) ? target : null;
        } else if (SETS_ANYTHING.test(program)) {
            blind = true;
            here = later = null;
        } else if (/^(?:mkdir|md|new-item)$/.test(program)) {
            // `mkdir -p a/b` makes `a` too. Without -p it fails when there is no `a`, or when there is an `a/b`.
            const parents = args.some(w => /^-(?:\w*p|-parents|force)$/i.test(w.value ?? ""));
            const makes = (dir: string): boolean => parents || (!isFolder(dir) && (made.has(path.dirname(dir)) || isFolder(path.dirname(dir))));
            const folders = args.filter(w => !w.value?.startsWith("-")).map(w => w.file !== null && makes(w.file) ? w.file : null);
            if (!maybe && !step.nested) {
                for (const folder of folders) for (let dir = folder; dir !== null && !made.has(dir); dir = path.dirname(dir)) made.add(dir);
            }
            if (folders.includes(null)) maybe = true;
        } else if (!/^(?:echo|printf|set|true|:)$/.test(program)) maybe = true;
        before = step.end;
        // A bracket ends nothing: `echo $(date) && …` is one chain.
        if (!/^(?:&&|[(){}])$/.test(step.end)) {
            here = later;
            maybe = step.end === "||";
        }
    }
}

/** Whether a script that runs outside the project can reach it: its text names the project's folder, or climbs with `..`. */
function reaches(text: string, root: string): boolean {
    const name = path.basename(root).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(String.raw`(?:^|[\\/"'\`\s=(,])${name}(?![\w.-])`, "i").test(text)
        || /(?:^|[^\w.])\.\.(?![\w.])|\bCLAUDE_PROJECT_DIR\b|\bOLDPWD\b|\bINIT_CWD\b|\benviron\b|\bgetenv\b|\bprocess\.env\b/.test(text);
}

/** The file of Set-Content, Add-Content or Out-File: after its flag, or the first word that belongs to no flag. */
function contentFile(args: readonly Word[]): Word | undefined {
    const value = (i: number): string => args[i]?.value ?? "";
    const flag = args.findIndex((_, i) => /^-(?:path|literalpath|filepath)$/i.test(value(i)));
    const at = args.findIndex((_, i) => !/^-(?:encoding|nonewline|force|append|noclobber)$/i.test(value(i)) && !/^-encoding$/i.test(value(i - 1)));
    const file = flag >= 0 ? args[flag + 1] : value(at).startsWith("-") ? undefined : args[at];
    // Several, with commas.
    return file?.value?.includes(",") ? { ...file, file: null } : file;
}

/** Whether a program writes the files that its arguments name. */
function editsArguments(program: string, args: readonly Word[]): boolean {
    return /^tee(?:-object)?$/.test(program) || (/^(?:sed|perl)$/.test(program) && args.some(w => /^-(?:[a-zA-Z]*i|-in-place)/.test(w.value ?? "")));
}

/** The words that name where a step puts source files: those it writes, and the place it copies or moves files to. */
function targetsOf(step: Step, text: string): Word[] {
    const { program, args } = programOf(step);
    const files = step.words.filter(w => w.role === ">");
    if (editsArguments(program, args)) files.push(...args);
    const file = step.call ? step.words.at(0) : SETS_CONTENT.test(program) ? contentFile(args) : undefined;
    if (file) files.push(file);
    const targets = files.filter(w => isSource(w, text));
    if (TAKES_FILES.test(program)) {
        const given = args.filter(w => !w.value?.startsWith("-"));
        const flag = args.findIndex(w => /^-(?:t|dest\w*)$/i.test(w.value ?? ""));
        const to = flag < 0 ? given.at(-1) : args.at(flag + 1);
        if (to && (given.length < 2 || !given.every(w => w === to || isOther(w, text)))) targets.push(to);
    }
    return targets;
}

/**
 * Whether the writes seen in a step, at the places `seen`, land outside the project. `lands`: whether a file is outside.
 * The source files that its words name were looked at before.
 */
function staysOutside(step: Step, seen: readonly number[], text: string, root: string, lands: (file: string | null) => boolean, scriptFiles: ScriptReader): boolean {
    const outside = (w: Word): boolean => lands(w.file);
    const settled = (words: readonly Word[]): boolean => words.every(w => w.value !== null);
    const holds = (r: { from: number; to: number }): boolean => seen.some(at => r.from <= at && at < r.to);
    const written = step.words.filter(w => w.role === ">" && (isSource(w, text) || holds(w)));
    if (!written.every(outside)) return false;
    const { program, args } = programOf(step);
    const inFolder = (): boolean => step.folder !== null && lands(step.folder) && !isSameOrInside(root, step.folder);

    const flag = args.findIndex(w => CODE_FLAG.test(w.value ?? ""));
    if (INTERPRETER.test(program) && (step.docs.length > 0 || flag >= 0 || args.some(w => w.value === "-"))) {
        // The shell puts values of its own in a heredoc whose mark has no quotes.
        if (step.docs.some(d => !d.plain && /[$`]/.test(text.slice(d.from, d.to)))) return false;
        const code = step.docs.length > 0 ? step.docs.map(d => text.slice(d.from, d.to)).join("\n") : flag >= 0 ? args[flag + 1]?.value ?? null : null;
        if (code === null) return false;
        const { files } = scriptFiles(code, /^(?:node|deno|bun)$/.test(program));
        if (files !== null && files.length > 0 && files.every(f => lands(fileNamed(f, step.folder)))) return true;
        return inFolder() && settled(step.words) && ![code, ...step.words.map(w => w.value ?? "")].some(t => reaches(t, root));
    }
    if (RUNS_TEXT.test(program)) return false;
    if (editsArguments(program, args)) {
        // What `tee` takes from a heredoc also goes to the next program.
        return settled(args) && !(step.end === "|" && step.docs.some(holds));
    }
    if (step.call || SETS_CONTENT.test(program)) {
        const target = step.call ? step.words.at(0) : contentFile(args);
        return target !== undefined && outside(target);
    }
    if (program === "patch" || (program === "git" && args[0]?.value === "apply")) {
        return inFolder() && (program === "git" ? settled(args) : args.every(outside))
            && !args.some(w => /^(?:-d|-o|--directory|--output|--unsafe-paths)/.test(w.value ?? ""));
    }
    // Any other program writes only where its output goes, and a heredoc is text only for `cat`, if the shell runs nothing in it.
    return written.length > 0 && step.docs.filter(holds).every(d => program === "cat" && (d.plain || !/\$\(|`/.test(text.slice(d.from, d.to))));
}

/**
 * Whether a command runs on the project a script that it writes outside: an edit like that of inline code, and judged like
 * it, by the files that the script spells out, or else by the source files that its text or its arguments name. The write
 * alone is not refused: neither is a native one.
 */
function runsOnProject(steps: readonly Step[], text: string, lands: (file: string | null) => boolean, scriptFiles: ScriptReader): boolean {
    const namesIn = (w: Word): string[] => nameOf(w, text).match(/[^\s\\/"'`()$]+/g) ?? [];
    // The text of each file written so far, by its name.
    const scripts = new Map<string, string>();
    for (const [n, step] of steps.entries()) {
        const { program } = programOf(step);
        if (TAKES_FILES.test(program)) continue;
        const words = step.words.filter(w => w.role === "");
        const inside = (name: string): boolean => name.includes("$") || !lands(fileNamed(name, step.folder));
        if (scripts.size > 0 && !READS.test(program)) {
            for (const [i, w] of words.entries()) {
                const name = namesIn(w).find(part => scripts.has(part));
                if (name === undefined) continue;
                const { files, names } = scriptFiles(scripts.get(name) ?? "", /\.[cm]?[jt]sx?$/.test(name));
                const given = words.slice(i + 1).some(a => new RegExp(SOURCE).test(nameOf(a, text)) && !lands(a.file));
                if (files !== null ? files.some(f => SOURCE_NAME.test(f) && inside(f)) : given || (names.some(t => SOURCE_NAME.test(t)) && names.some(inside))) return true;
            }
        }
        const made = targetsOf(step, text).flatMap(w => w.file ?? []);
        if (made.length === 0) continue;
        let first = n;
        while (steps[first - 1]?.end === "|") first--;
        const feed = steps.slice(first, n + 1);
        const docs = feed.flatMap(s => s.docs.map(d => text.slice(d.from, d.to)));
        const code = (docs.length > 0 ? docs : feed.flatMap(s => s.words.map(w => w.value ?? ""))).join("\n");
        for (const file of made) {
            const name = path.basename(file);
            scripts.set(name, `${scripts.get(name) ?? ""}\n${code}`);
        }
    }
    return false;
}

/** What a script does with files, as its text tells it. */
export interface ScriptFiles {
    /** The files it writes, besides documents, as it names them; null when it does not spell out every one. */
    files: string[] | null;
    /** The source files and the full paths that it names, besides what it imports or only reads. */
    names: string[];
}
/** `js`: JavaScript, else Python or Ruby. */
type ScriptReader = (code: string, js: boolean) => ScriptFiles;

/**
 * Whether every write seen at `places` in a command lands outside the project at `root`. false when one does not, or
 * when the text of the command does not settle it.
 */
export function writesOutside(command: string, places: readonly number[], root: string, scriptFiles: ScriptReader): boolean {
    const steps = new ShellReader(command).read();
    if (steps === null || places.length === 0) return false;
    settle(steps, command);
    // Links are followed on the disk: once for each file.
    const known = new Map<string, boolean>();
    const lands = (file: string | null): boolean => {
        if (file === null) return false;
        const answer = known.get(file) ?? !isSameOrInside(file, root);
        known.set(file, answer);
        return answer;
    };
    // Every step counts, also where nothing was seen: `F=src/a.ts; echo x > "$F"`, `cp /tmp/a.ts src/`.
    if (!steps.every(s => targetsOf(s, command).every(w => lands(w.file)))) return false;
    // The step of each place: every step and every heredoc is a stretch of the text of its own.
    const stretches = steps.flatMap((s, n) => [s, ...s.docs].map(({ from, to }) => ({ from, to, n }))).sort((a, b) => a.from - b.from);
    const writers = new Map<Step, number[]>();
    let i = 0;
    for (const at of [...places].sort((a, b) => a - b)) {
        while (i < stretches.length && stretches[i].to <= at) i++;
        if (i === stretches.length || at < stretches[i].from) return false;
        const seen = steps[stretches[i].n];
        const next = steps.at(stretches[i].n + 1);
        const step = next?.call ? next : seen;
        const more = writers.get(step);
        if (more) more.push(at);
        else writers.set(step, [at]);
    }
    return [...writers].every(([step, seen]) => staysOutside(step, seen, command, root, lands, scriptFiles))
        && !runsOnProject(steps, command, lands, scriptFiles);
}
