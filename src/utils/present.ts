/**
 * present.ts — a value that has to be there by now: what is made at the start and used after it, or an entry that was put
 * in a map a moment before. It looks, and says what is missing, where a `!` would go on without it.
 */
export function present<T>(value: T | null | undefined, missing: string): T {
    if (value === null || value === undefined) throw new Error(`[NREKI] ${missing}`);
    return value;
}
