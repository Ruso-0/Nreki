// Decode only what the caller can see. Keep this independent of the formatter,
// including its types, so it also runs directly against saved MCP responses.
type Row = { path: string; spans: [number, number][] };
type Result = { names: string[]; rows: Row[]; omitted: number };

function check(ok: boolean): asserts ok {
    if (!ok) throw new Error("Malformed context candidate list");
}

function file(path: string): string {
    check(!/^[A-Za-z]:[\\/]/.test(path) && !path.includes("\0"));
    check(path.split(/[\\/]/).every(p => p !== "" && p !== "." && p !== ".."));
    return path;
}

function parsed(token: string) {
    try { return JSON.parse(token); }
    catch { throw new Error("Malformed JSON candidate path"); }
}

function quoted(token: string): string {
    const path = parsed(token);
    check(typeof path === "string" && token.endsWith('"'));
    return file(path);
}

// A quoted path can contain colons, spaces and escaped quotes. Only delimiters
// after the closing quote separate spans or the next document.
function tokenAtStart(text: string): string {
    const token = /^(?:"(?:[^"\\]|\\.)*"|[^" :]+)/.exec(text);
    check(token !== null);
    return token[0];
}

function row(text: string): Row {
    const token = tokenAtStart(text);
    check(token.startsWith('"') || /^[-\w.@+/]+$/.test(token));
    const path = token.startsWith('"') ? quoted(token) : file(token);
    const spans: Row["spans"] = [];
    if (text.length > token.length) {
        check(text[token.length] === ":");
        for (const range of text.slice(token.length + 1).split(",")) {
            const pair = /^([1-9]\d*)-([1-9]\d*)$/.exec(range);
            check(pair !== null && spans.length < 3);
            const start = Number(pair[1]), end = Number(pair[2]);
            check(Number.isSafeInteger(end) && (spans.at(-1)?.[0] ?? 0) <= start && start <= end);
            spans.push([start, end]);
        }
    }
    return { path, spans };
}

// Alternatives operate on basenames only. The optional extension after a
// closing brace applies to all children of that brace.
function leaves(text: string): string[] {
    let i = 0;
    function literal(): string {
        const part = /^[-\w.@+]+/.exec(text.slice(i));
        check(part !== null);
        i += part[0].length;
        return part[0];
    }
    function group(): string[] {
        if (text[i] !== "{") return [literal()];
        i++;
        const names = group();
        check(text[i] === ",");
        while (text[i] === ",") {
            i++;
            names.push(...group());
        }
        check(text[i++] === "}");
        if (text[i] !== ".") return names;
        const ext = literal();
        return names.map(n => n + ext);
    }
    const names = group();
    check(i === text.length);
    return names;
}

function tree(lines: string[]): string[] {
    const files: string[] = [], parents = [""];
    let pending = false;
    for (const line of lines) {
        const level = line.length - line.trimStart().length;
        check(level < parents.length && line.startsWith(" ".repeat(level)));
        check(!pending || level === parents.length - 1);
        parents.length = level + 1;
        if (line.startsWith('"')) {
            files.push(quoted(line));
            continue;
        }
        const cut = line.lastIndexOf("/") + 1;
        let prefix = parents[level];
        if (cut) {
            const dir = line.slice(level, cut - 1);
            check(/^[-\w.@+/]+$/.test(dir));
            prefix += file(dir) + "/";
            parents.push(prefix);
        }
        pending = cut === line.length;
        if (!pending) {
            for (const name of leaves(line.slice(cut || level))) files.push(file(prefix + name));
        }
    }
    check(!pending);
    return files;
}

function documents(text: string): string[] {
    const names: string[] = [];
    for (;;) {
        const token = tokenAtStart(text);
        names.push(...tree([token]));
        if (text.length === token.length) return names;
        check(text[token.length] === " ");
        text = text.slice(token.length + 1);
    }
}

const ROWS = "more candidates, best first:";
const NAMES = "other candidates:";

function footer(line: string): boolean {
    return line.startsWith("not in the files NREKI reads:") || line.startsWith("not in the indexed code:") ||
        line.startsWith("Exact search reached ") || line.startsWith("After batch_edit,") ||
        line.startsWith("3 or more edits:") || line.startsWith("[Left out to stay within the time budget:");
}

export function readContextList(text: string): Result {
    const lines = text.split(/\r?\n/);
    let i = lines.lastIndexOf("```") + 1;
    const rows: Row[] = [], names: string[] = [];
    let omitted = 0;
    const tail = () => lines[i]?.endsWith(" candidates omitted") || lines[i] === "candidate list partial";
    const boundary = () => !lines[i] || lines[i].startsWith("docs: ") || tail() || footer(lines[i]);
    while (i < lines.length && lines[i] !== ROWS && lines[i] !== NAMES && (!lines[i] || !boundary())) i++;
    if (lines[i] === ROWS) {
        i++;
        while (lines[i] !== NAMES && !boundary()) rows.push(row(lines[i++]));
        check(rows.length > 0);
        names.push(...rows.map(r => r.path));
    }
    if (lines[i] === NAMES) {
        const start = ++i;
        while (!boundary()) i++;
        check(start < i);
        names.push(...tree(lines.slice(start, i)));
    }
    if (lines[i]?.startsWith("docs: ")) names.push(...documents(lines[i++].slice(6)));
    if (tail() && lines[i] !== "candidate list partial") {
        const match = /^\+([1-9]\d*) candidates omitted$/.exec(lines[i++]);
        check(match !== null);
        omitted = Number(match[1]);
        check(Number.isSafeInteger(omitted));
    }
    if (lines[i] === "candidate list partial") i++;
    while (lines[i] === "") i++;
    check(i === lines.length || footer(lines[i]));
    return { names, rows, omitted };
}
