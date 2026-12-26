/**
 * Loaded before the built server: answers in the place of Voyage. The process has no other way out to the network.
 * @import { Json } from "../../src/utils/json.js" with { "resolution-mode": "import" }
 */

/** @param {Json} asked @returns {asked is { model: string, input: string[], input_type?: string }} */
const wantsEmbeddings = (asked) => typeof asked === "object" && asked !== null && !Array.isArray(asked) && typeof asked.model === "string"
    && (asked.input_type === undefined || typeof asked.input_type === "string")
    && Array.isArray(asked.input) && asked.input.length > 0 && asked.input.every((text) => typeof text === "string");

/** @type {typeof fetch} */
const answer = async (url, options) => {
    const asked = JSON.parse(String(options?.body));
    if (url === "https://api.voyageai.com/v1/embeddings" && wantsEmbeddings(asked) && asked.model === "fixture-embed") {
        if (asked.input_type === "query" && asked.input[0].includes("rate limited")) {
            return new Response("", { status: 429 });
        }
        return Response.json({ data: asked.input.map((_, index) => ({ index, embedding: [1, 0] })) });
    }
    throw new Error("unexpected fixture request");
};
globalThis.fetch = answer;
