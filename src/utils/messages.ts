import type { Json } from "./json.js";

/**
 * Another thread or process of NREKI, that sends messages. Node hands over a copy and says `any`; what NREKI's own send could
 * be written as JSON, so whoever gets one looks at it as at the rest of the JSON.
 */
export interface Messages {
    on(event: "message", listener: (message: Json) => void): this;
    once(event: "message", listener: (message: Json) => void): this;
    off(event: "message", listener: (message: Json) => void): this;
}
