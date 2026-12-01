import { readFileSync } from "node:fs";

/** Capture the running package version before an on-disk upgrade can change it. */
export const VERSION: string = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
