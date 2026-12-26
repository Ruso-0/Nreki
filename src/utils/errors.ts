/**
 * errors.ts — what a catch gets. JavaScript can throw anything, so TypeScript calls it `unknown`. It is looked at here, and
 * only here: the rest of the code asks for the text, the code or the Error that it needs.
 */

/** The text of a failure. */
export function messageOf(thrown: unknown): string {
    if (typeof thrown === "object" && thrown !== null && "message" in thrown) {
        const { message } = thrown;
        if (typeof message === "string") return message;
    }
    return String(thrown);
}

/** The code of a failure of the system: `ENOENT`, `EPERM`… */
export function codeOf(thrown: unknown): string | undefined {
    if (typeof thrown === "object" && thrown !== null && "code" in thrown) {
        const { code } = thrown;
        if (typeof code === "string") return code;
    }
    return undefined;
}

/** EACCES/EPERM: the entry exists, but this process may not list, probe or read it. */
export function isPermissionError(thrown: unknown): boolean {
    const code = codeOf(thrown);
    return code === "EACCES" || code === "EPERM";
}

/** The place that a parser gives for a syntax error. Any other failure (its own, the call stack) says nothing of the code. */
export function placeOf(thrown: Error): { line: number; column: number } | null {
    if ("loc" in thrown) {
        const { loc } = thrown;
        if (typeof loc === "object" && loc !== null && "line" in loc && "column" in loc) {
            const { line, column } = loc;
            if (typeof line === "number" && typeof column === "number") return { line, column };
        }
    }
    return null;
}

/** SQLITE_BUSY: another connection holds the lock. */
export const SQLITE_BUSY = 5;

/** SQLite's own code of a failure, without the extended part that it carries in its high bits. */
export function sqliteCodeOf(thrown: unknown): number | undefined {
    if (typeof thrown === "object" && thrown !== null && "errcode" in thrown) {
        const { errcode } = thrown;
        if (typeof errcode === "number") return errcode & 0xff;
    }
    return undefined;
}

/** The failure as an Error: itself, unless something else was thrown. */
export function asError(thrown: unknown): Error {
    return thrown instanceof Error ? thrown : new Error(messageOf(thrown), { cause: thrown });
}
