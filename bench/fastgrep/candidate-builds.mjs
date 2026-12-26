import path from "node:path";
import { execFileSync } from "node:child_process";

// Same Windows fix in all builds. The original d8a4f5f still supplies the
// immutable 534-file corpus; changing the input would invalidate its oracle.
/** @type {Record<string, { dir: string, revision: string }>} */
export const builds = {
    base: { dir: "g5-base", revision: "26c5973019c489615fef07ad7cd919c9b31c8e16" },
    phase1: { dir: "g5-phase1", revision: "405d1776885cc7af0efa69a1aac7d9f505063363" },
    phase1b: { dir: "g5-phase1b", revision: "90b9f22f2ed3257bc7565523e3cc619cc61e791a" },
};

/** @param {string} local @param {string} mode */
export function location(local, mode) {
    const revision = mode === "candidate"
        ? execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim()
        : builds[mode].revision;
    const root = mode === "candidate" ? "." : path.join(local, builds[mode].dir);
    return { entry: path.resolve(root, "dist/index.js"), revision };
}
