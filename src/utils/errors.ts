/**
 * errors.ts — what a catch gets. JavaScript can throw anything, so TypeScript calls it `unknown`. It is looked at here, and
 * only here: the rest of the code asks for the text, the code or the Error that it needs.
 */

/** The text of a failure. */
export function messageOf(thrown: unknown): string {
    return typeof thrown === "object" && thrown !== null && "message" in thrown && typeof thrown.message === "string"
        ? thrown.message : String(thrown);
}

/** The code of a failure of the system: `ENOENT`, `EPERM`… */
export function codeOf(thrown: unknown): string | undefined {
    return typeof thrown === "object" && thrown !== null && "code" in thrown && typeof thrown.code === "string" ? thrown.code : undefined;
}

/** The failure as an Error: itself, unless something else was thrown. */
export function asError(thrown: unknown): Error {
    return thrown instanceof Error ? thrown : new Error(messageOf(thrown), { cause: thrown });
}
