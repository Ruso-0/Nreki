/**
 * What JSON.parse and the json() of a response give. TypeScript's own library declares `any`, so a field that nobody had
 * checked passed for whatever the code around it wanted.
 *
 * It is apart from json.ts because the types of the package must not change these two for whoever uses them.
 */
import type { Json } from "../utils/json.js";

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
