/**
 * tools/list as it goes to the client, minus two fields the MCP SDK adds to
 * every tool that tell a client nothing: `inputSchema.$schema` (the JSON
 * Schema dialect URL) and `execution: { taskSupport: "forbidden" }`, which is
 * the protocol's default. A client re-sends the tool list with every model
 * request, so the pair cost ~70 tokens per turn (807 -> 735 for NREKI's three
 * tools). Everything else, `additionalProperties` included, is kept.
 *
 * `nreki_hook` is left out: Claude Code's hooks call it, never an agent, and
 * the client can call a tool the list does not show.
 */
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { HOST_HOOK_TOOL } from "../hooks/host-hooks.js";

type Fields = Record<string, unknown>;
/** The tools of a tools/list answer, each with its fields in the order in which the SDK wrote them. */
const TOOLS = z.array(z.looseObject({}));

function isFields(value: unknown): value is Fields {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** An `execution` that only restates the default: no task support. */
function isDefaultExecution(value: unknown): boolean {
    return isFields(value)
        && Object.keys(value).every(key => key === "taskSupport")
        && (value.taskSupport === undefined || value.taskSupport === "forbidden");
}

function slimTool(tool: Fields): Fields {
    const out: Fields = {};
    for (const [key, value] of Object.entries(tool)) {
        if (key === "execution" && isDefaultExecution(value)) continue;
        out[key] = key === "inputSchema" && isFields(value)
            ? Object.fromEntries(Object.entries(value).filter(([field]) => field !== "$schema"))
            : value;
    }
    return out;
}

/** The message unchanged unless it is a tools/list result; never mutates it. */
export function slimToolList(message: JSONRPCMessage): JSONRPCMessage {
    if (!("result" in message) || !isFields(message.result)) return message;
    if (!("tools" in message.result)) return message;
    const listed = TOOLS.safeParse(message.result.tools);
    if (!listed.success) return message;
    return { ...message, result: { ...message.result, tools: listed.data.filter(tool => tool.name !== HOST_HOOK_TOOL).map(slimTool) } };
}
