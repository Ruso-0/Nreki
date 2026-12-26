/**
 * scripts/eval-phase5/task-messages.ts
 *
 * What orchestrate.ts asks of the process of a task, and what that answers. Both are plain JSON that crosses from one
 * process to the other, so whoever gets one looks at it.
 */
import { z } from "zod";
import { taskResult } from "./task-results.js";
import { ALL_REPORT_RUNNERS, type TaskBodyInput, type TaskBodyOutput } from "./task-worker-body.js";
import { type PolyBenchTask, TASK_CATEGORIES } from "./types.js";

const polyBenchTask: z.ZodType<PolyBenchTask> = z.object({
    repo: z.string(),
    pr_number: z.number(),
    instance_id: z.string(),
    base_commit: z.string(),
    patch: z.string(),
    test_patch: z.string(),
    problem_statement: z.string(),
    modified_nodes: z.array(z.object({
        raw_path: z.string(), file_path: z.string(), ast_path: z.array(z.string()), terminal_kind: z.string(), terminal_name: z.string(),
    })),
    task_category: z.enum(TASK_CATEGORIES),
    F2P: z.array(z.string()),
    P2P: z.array(z.string()),
    dockerfile: z.string(),
    test_command: z.string(),
    language: z.literal("TypeScript"),
});

export const taskRequest: z.ZodType<{ input: TaskBodyInput }> = z.object({
    input: z.object({
        task: polyBenchTask, workspaceRoot: z.string(), topK: z.number(), voyageKey: z.string(), runnersList: z.array(z.enum(ALL_REPORT_RUNNERS)),
    }),
});

export const taskAnswer: z.ZodType<TaskBodyOutput> = z.object({ result: taskResult, taskDir: z.string().nullable() });
