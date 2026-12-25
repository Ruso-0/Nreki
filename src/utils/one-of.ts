/** The one of `values` that was written, or undefined: what comes from outside may be any other text. */
export const oneOf = <T extends string>(values: readonly T[], written: string | undefined): T | undefined =>
    values.find(value => value === written);
