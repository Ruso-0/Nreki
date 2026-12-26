/**
 * scripts/eval-phase5/task-results.ts
 *
 * The rows that orchestrate.ts writes, one PerTaskResult per line, as every later analysis reads them.
 */
import { z } from "zod";
import { readJsonLinesAs } from "../checked-json.js";
import type { PerTaskResult } from "./task-worker-body.js";
import { RETRIEVER_NAMES } from "./types-runners.js";

export const taskResult: z.ZodType<PerTaskResult> = z.object({
    instance_id: z.string(),
    repo: z.string(),
    base_commit: z.string(),
    task_category: z.string(),
    ground_truth: z.object({
        strict_src: z.array(z.string()),
        permissive: z.array(z.string()),
        maximal: z.array(z.string()),
        anti_tests_filter_applied: z.boolean(),
    }),
    runners: z.record(z.string(), z.object({
        result: z.object({
            instance_id: z.string(),
            retriever: z.enum(RETRIEVER_NAMES),
            retrieved_files: z.array(z.string()),
            retrieved_chunks: z.array(z.object({
                file_path: z.string(), start_line: z.number(), end_line: z.number(), score: z.number().optional(),
            })),
            latency_ms: z.number(),
            token_cost: z.object({
                input_tokens: z.number(), output_tokens: z.number(), total_tokens: z.number(), estimated_usd: z.number().optional(),
            }),
            error: z.string().optional(),
            metadata: z.record(z.string(), z.union([z.number(), z.string(), z.null()])).optional(),
        }),
        metrics: z.object({
            first_hit_recall: z.number(), strict_chunk_containment: z.number(), token_cost: z.number(), latency_ms: z.number(),
        }),
    })),
    error: z.string().optional(),
});

export const readTaskResults = (inputPath: string): PerTaskResult[] => readJsonLinesAs(inputPath, taskResult);
