/**
 * init/direct-hooks.ts — the Claude Code hooks that call the NREKI server itself (hooks/host-hooks.ts).
 *
 * Type "mcp_tool" (Claude Code 2.1.118+): no process per event, and no tokens unless the server has something to say.
 * The enforcer hook file stays for what has to work with the server down, such as the Read budget. With the server
 * down these fail without blocking anything: Claude Code notes "MCP server 'nreki' not connected" and goes on.
 */
import { HOST_HOOK_TOOL } from "../hooks/host-hooks.js";

type HookCall = { type: "mcp_tool"; server: string; tool: string; timeout: number; input: Record<string, string> };
interface DirectHook { event: string; matcher?: string; timeout: number; input: Record<string, string> }

/** `${…}` is filled in by Claude Code from the hook's payload; a field that is not there arrives empty. */
const DIRECT_HOOKS: readonly DirectHook[] = [
    {
        event: "PreToolUse", matcher: "Edit|Write|MultiEdit", timeout: 20,
        input: {
            event: "pre", session: "${session_id}", tool: "${tool_name}", file: "${tool_input.file_path}",
            edits: "${tool_input.edits}",
            old: "${tool_input.old_string}", new: "${tool_input.new_string}", all: "${tool_input.replace_all}", content: "${tool_input.content}",
        },
    },
    { event: "PreToolUse", matcher: "Bash|PowerShell", timeout: 20, input: { event: "shell", session: "${session_id}", command: "${tool_input.command}" } },
    {
        event: "PostToolUse", matcher: "Edit|Write|MultiEdit", timeout: 20,
        input: {
            event: "edited", session: "${session_id}", file: "${tool_input.file_path}",
            kind: "${tool_response.type}", before: "${tool_response.originalFile}",
            old: "${tool_input.old_string}", new: "${tool_input.new_string}", all: "${tool_input.replace_all}",
        },
    },
    { event: "PostToolBatch", timeout: 120, input: { event: "batch", session: "${session_id}" } },
    { event: "Stop", timeout: 120, input: { event: "stop", session: "${session_id}", active: "${stop_hook_active}" } },
    { event: "SessionStart", matcher: "compact", timeout: 20, input: { event: "compacted", session: "${session_id}" } },
];

export const CLAUDE_DIRECT_HOOK_EVENTS: readonly string[] = [...new Set(DIRECT_HOOKS.map(h => h.event))];

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** One of these hooks, whatever the version that wrote it. */
export const isDirectHook = (h: unknown): boolean => isObject(h) && h.type === "mcp_tool" && h.tool === HOST_HOOK_TOOL;

const callOf = (h: DirectHook): HookCall => ({ type: "mcp_tool", server: "nreki", tool: HOST_HOOK_TOOL, timeout: h.timeout, input: { ...h.input } });

function entriesOf(hooks: Record<string, unknown>, h: DirectHook): Record<string, unknown>[] {
    const entries: unknown = hooks[h.event];
    return Array.isArray(entries) ? entries.filter(isObject).filter(e => Array.isArray(e.hooks) && e.hooks.some(isDirectHook)) : [];
}

/** True when `hooks` (the `hooks` object of a settings file) holds every one of them as this version writes it. */
export function hasDirectHooks(hooks: Record<string, unknown>): boolean {
    return DIRECT_HOOKS.every(h => entriesOf(hooks, h).some(e => (e.matcher ?? "") === (h.matcher ?? "")
        && Array.isArray(e.hooks) && JSON.stringify(e.hooks.filter(isDirectHook)) === JSON.stringify([callOf(h)])));
}

/** Write the missing or outdated ones into `hooks`, beside whatever the user has there. Returns how many changed. */
export function mergeDirectHooks(hooks: Record<string, unknown>): number {
    let changed = 0;
    // MultiEdit joined the native edit matcher. Keep other hooks using the old matcher intact.
    const pre = hooks.PreToolUse;
    if (Array.isArray(pre)) {
        hooks.PreToolUse = pre.flatMap(entry => {
            if (!isObject(entry) || entry.matcher !== "Edit|Write" || !Array.isArray(entry.hooks)
                || !entry.hooks.some(isDirectHook)) return [entry];
            const others = entry.hooks.filter(h => !isDirectHook(h));
            return others.length ? [{ ...entry, hooks: others }] : [];
        });
    }
    for (const h of DIRECT_HOOKS) {
        const mine = entriesOf(hooks, h);
        const call = callOf(h);
        const current = mine.find(e => (e.matcher ?? "") === (h.matcher ?? ""));
        if (current && Array.isArray(current.hooks)) {
            if (JSON.stringify(current.hooks.filter(isDirectHook)) === JSON.stringify([call])) continue;
            current.hooks = [...current.hooks.filter(x => !isDirectHook(x)), call];
        } else {
            const entries: unknown[] = Array.isArray(hooks[h.event]) ? hooks[h.event] as unknown[] : [];
            hooks[h.event] = [...entries, { ...(h.matcher ? { matcher: h.matcher } : {}), hooks: [call] }];
        }
        changed++;
    }
    return changed;
}
