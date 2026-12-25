/**
 * scripts/eval-phase7/sprint70-cell.ts
 *
 * What sprint70-driver.ts asks of the body of an arm, and what that answers: plain JSON from one process to the other, so
 * whoever gets one looks at it.
 */
import { z } from "zod";

export const ARMS = ["A", "B", "C"] as const;
export type Arm = typeof ARMS[number];

const polyBenchTask = z.object({
    instance_id: z.string(),
    repo: z.string(),
    base_commit: z.string(),
    task_category: z.string(),
    patch: z.string(),
    test_patch: z.string(),
    F2P: z.string(),
    P2P: z.string(),
    test_command: z.string(),
    Dockerfile: z.string(),
    problem_statement: z.string(),
});
export type PolyBenchTask = z.infer<typeof polyBenchTask>;

export const cellRequest = z.object({ task: polyBenchTask, rep: z.number() });

export const cellResult = z.object({
    instance_id: z.string(),
    arm: z.enum(ARMS),
    rep: z.number(),
    pass: z.literal([0, 1]),
    timeout: z.boolean(),
    edits_attempted: z.number(),
    edits_rejected_by_shield: z.number(),
    edits_rejected_then_corrected: z.number(),
    doom_loop: z.boolean(),
    llm_tokens: z.number(),
    wall_clock_ms: z.number(),
    error: z.string().optional(),
});
export type CellResult = z.infer<typeof cellResult>;
