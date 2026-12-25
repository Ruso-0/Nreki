import { readFileSync } from "node:fs";
import { isJsonObject } from "./utils/json.js";

/** The version that a package.json gives. It fails when the file cannot be read or gives none. */
export function versionIn(manifest: string | URL): string {
    const json = JSON.parse(readFileSync(manifest, "utf8"));
    if (!isJsonObject(json) || typeof json.version !== "string") throw new Error(`${manifest} gives no version`);
    return json.version;
}

/** Capture the running package version before an on-disk upgrade can change it. */
export const VERSION: string = versionIn(new URL("../package.json", import.meta.url));
