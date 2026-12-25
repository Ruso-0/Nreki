/** defined.ts — a value that the test needs: when it is not there, the test stops here and says so. */
export function defined<T>(value: T | null | undefined): T {
    if (value === null || value === undefined) throw new Error(`The test needs a value here, and got ${value}`);
    return value;
}
