/**
 * session-memory.ts — what an agent asked NREKI to remember, as text to give back: the plan, its notes and the pinned rules.
 *
 * Two callers: the heartbeat, once enough NREKI output has gone by (router.ts), and Claude Code's SessionStart hook
 * right after a compaction (hooks/host-hooks.ts). The tools said notes survive a compaction, but only the heartbeat
 * gave them back, 50,000 tokens of NREKI output later: a session that mostly used native tools never saw them again.
 */
import fs from "fs";
import path from "path";
import type { RouterDependencies } from "./router.js";
import { getPinnedText } from "./pin-memory.js";
import { safePath } from "./utils/path-jail.js";
import { readSource } from "./utils/read-source.js";

const PLAN_MAX_CHARS = 15_000;

/** Escape XML-special characters to prevent prompt injection via filenames. */
function escapeXml(s: string): string {
    return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function planBlock(deps: RouterDependencies, maxChars: number): string {
    const noted = deps.engine.getMemoryNote("nreki_master_plan");
    if (!noted) return "";
    // PATH JAIL: without it, a prompt injection can set the plan to /etc/shadow
    // and NREKI exfiltrates it into the agent's context on every reminder.
    let file: string;
    let plan: string;
    try {
        file = safePath(deps.engine.getProjectRoot(), noted);
        if (!fs.existsSync(file)) return "";
        plan = readSource(file);
    } catch { return ""; }
    if (!plan) return "";
    const name = escapeXml(path.basename(file));
    if (plan.length >= PLAN_MAX_CHARS) {
        return `<nreki_plan file="${name}" status="too_large">\n` +
            `Plan exceeds 15,000 chars (${plan.length.toLocaleString()}). ` +
            `Summarize or split, then re-anchor with nreki_guard action:"set_plan".\n</nreki_plan>\n\n`;
    }
    const shown = plan.length <= maxChars ? plan
        : `${plan.slice(0, Math.floor(maxChars * 0.7))}\n...[TRUNCATED: the whole plan is in ${name}]...\n${plan.slice(-Math.floor(maxChars * 0.3))}`;
    return `<nreki_plan file="${name}">\n${shown}\n</nreki_plan>\n\n`;
}

export function sessionMemory(
    deps: RouterDependencies, options: { planMaxChars?: number; pins?: boolean } = {},
): { text: string; includesPlan: boolean } {
    const plan = planBlock(deps, options.planMaxChars ?? PLAN_MAX_CHARS);
    const notes = deps.engine.getMemoryNote("nreki_scratchpad");
    const pins = options.pins === false ? "" : getPinnedText(deps.engine.getProjectRoot());
    return {
        text: plan + (notes ? `<nreki_scratchpad>\n${notes}\n</nreki_scratchpad>\n\n` : "") + (pins ? `${pins}\n\n` : ""),
        includesPlan: plan !== "" && !plan.includes('status="too_large"'),
    };
}
