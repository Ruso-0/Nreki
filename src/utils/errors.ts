/**
 * errors.ts — what a catch gets. JavaScript can throw anything, so TypeScript calls it `unknown`. It is looked at here, and
 * only here: the rest of the code asks for the text, the code or the Error that it needs.
 */

/** The text of a failure. */
export function messageOf(thrown: unknown): string {
    const message = typeof thrown === "object" && thrown !== null && "message" in thrown ? thrown.message : undefined;
    return typeof message === "string" ? message : String(thrown);
}

/** The code of a failure of the system: `ENOENT`, `EPERM`… */
export function codeOf(thrown: unknown): string | undefined {
    const code = typeof thrown === "object" && thrown !== null && "code" in thrown ? thrown.code : undefined;
    return typeof code === "string" ? code : undefined;
}

/** EACCES/EPERM: the entry exists, but this process may not list, probe or read it. */
export function isPermissionError(thrown: unknown): boolean {
    const code = codeOf(thrown);
    return code === "EACCES" || code === "EPERM";
}

/** The place that a parser gives for a syntax error. Any other failure (its own, the call stack) says nothing of the code. */
export function placeOf(thrown: Error): { line: number; column: number } | null {
    const loc = "loc" in thrown ? thrown.loc : undefined;
    if (typeof loc === "object" && loc !== null && "line" in loc && "column" in loc) {
        const { line, column } = loc;
        if (typeof line === "number" && typeof column === "number") return { line, column };
    }
    return null;
}

/** SQLITE_BUSY: another connection holds the lock. */
export const SQLITE_BUSY = 5;

/** SQLite's own code of a failure, without the extended part that it carries in its high bits. */
export function sqliteCodeOf(thrown: unknown): number | undefined {
    const code = typeof thrown === "object" && thrown !== null && "errcode" in thrown ? thrown.errcode : undefined;
    return typeof code === "number" ? code & 0xff : undefined;
}

/** The failure as an Error: itself, unless something else was thrown. */
export function asError(thrown: unknown): Error {
    return thrown instanceof Error ? thrown : new Error(messageOf(thrown), { cause: thrown });
}
