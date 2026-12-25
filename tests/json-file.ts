/** json-file.ts — what the tests read, and change, in the JSON files that NREKI writes. */
import * as fs from "fs";
import { isJsonObject, type Json, jsonAt, type JsonObject } from "../src/utils/json.js";

type Steps = Array<string | number>;

/** What a path of keys and positions leads to in a file; without steps, all that the file holds. */
export const readJson = (file: string, ...steps: Steps): Json | undefined =>
    jsonAt(JSON.parse(fs.readFileSync(file, "utf-8")), ...steps);

const missing = (what: string, steps: Steps): TypeError => new TypeError(`No ${what} at ${steps.join(" > ") || "the start"}`);

/** The object that a path leads to. A test that looks for one that is not there fails here. */
export function objectIn(value: Json | undefined, ...steps: Steps): JsonObject {
    const found = jsonAt(value, ...steps);
    if (!isJsonObject(found)) throw missing("object", steps);
    return found;
}

export function listIn(value: Json | undefined, ...steps: Steps): Json[] {
    const found = jsonAt(value, ...steps);
    if (!Array.isArray(found)) throw missing("list", steps);
    return found;
}

export function numberIn(value: Json | undefined, ...steps: Steps): number {
    const found = jsonAt(value, ...steps);
    if (typeof found !== "number") throw missing("number", steps);
    return found;
}

export function textIn(value: Json | undefined, ...steps: Steps): string {
    const found = jsonAt(value, ...steps);
    if (typeof found !== "string") throw missing("text", steps);
    return found;
}
