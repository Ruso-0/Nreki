/** voyage-request.ts — what NREKI asks Voyage, for the tests that answer in its place. */
import { z } from "zod";

/** `input` comes with a request for embeddings; `query` and `documents`, with one that orders results. */
const request = z.object({
    model: z.string(),
    input: z.array(z.string()).default([]),
    input_type: z.string().optional(),
    query: z.string().optional(),
    documents: z.array(z.string()).default([]),
});
export type VoyageRequest = z.infer<typeof request>;

export const voyageRequest = (init: RequestInit | undefined): VoyageRequest => request.parse(JSON.parse(String(init?.body)));
