/**
 * chunks.ts — what a stream of Node gives. Its documentation says bytes, or text after setEncoding(); its types say `any`.
 */
import { StringDecoder } from "node:string_decoder";

export interface Chunks {
    on(event: "data", listener: (chunk: Buffer | string) => void): this;
    on(event: "end", listener: () => void): this;
}

/** The text of a stream, piece by piece: a character cut between two pieces comes whole, with the second. */
export function onText(stream: Chunks | null, listener: (text: string) => void): void {
    const decoder = new StringDecoder("utf8");
    stream?.on("data", chunk => listener(typeof chunk === "string" ? chunk : decoder.write(chunk)));
    stream?.on("end", () => {
        const cut = decoder.end();
        if (cut) listener(cut);
    });
}
