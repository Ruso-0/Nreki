/**
 * json.ts — what a text of JSON can hold, as types.
 *
 * TypeScript's own library declares `any` for what JSON.parse and the json() of a response give, so a field that nobody
 * had checked passed for whatever the code around it wanted. Here both give `Json`: a field is looked at before it is used.
 */

export type Json = string | number | boolean | null | Json[] | JsonObject;

/** A key that is not there reads as `undefined`. */
export type JsonObject = { [key: string]: Json | undefined };

declare global {
    interface JSON {
        parse(text: string): Json;
        parse(text: string, reviver: (key: string, value: Json) => Json | undefined): Json;
    }
    /** What a `Response` is, among others. */
    interface Body {
        json(): Promise<Json>;
    }
}

export const isJsonObject = (value: Json | undefined): value is JsonObject =>
    typeof value === "object" && value !== null && !Array.isArray(value);

/** What a path of keys and positions leads to; `undefined` when one of its steps is not there. */
export function jsonAt(value: Json | undefined, ...path: ReadonlyArray<string | number>): Json | undefined {
    let found = value;
    for (const step of path) {
        if (typeof step === "number") found = Array.isArray(found) ? found[step] : undefined;
        else found = isJsonObject(found) && Object.hasOwn(found, step) ? found[step] : undefined;
    }
    return found;
}

/** For JSON.parse: leaves out the keys that would change how the object behaves instead of what it holds. */
export const withoutPrototypeKeys = (key: string, value: Json): Json | undefined =>
    key === "__proto__" || key === "constructor" || key === "prototype" ? undefined : value;
