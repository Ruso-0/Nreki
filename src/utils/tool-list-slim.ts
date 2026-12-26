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
import { HOST_HOOK_TOOL } from "../hooks/host-hooks.js";
import { isJsonObject, type Json, type JsonObject } from "./json.js";

/** An `execution` that only restates the default: no task support. */
function isDefaultExecution(value: Json | undefined): boolean {
    return isJsonObject(value)
        && Object.keys(value).every(key => key === "taskSupport")
        && (value.taskSupport === undefined || value.taskSupport === "forbidden");
}

function slimTool(tool: JsonObject): JsonObject {
    const out: JsonObject = {};
    for (const [key, value] of Object.entries(tool)) {
        if (key === "execution" && isDefaultExecution(value)) continue;
        out[key] = key === "inputSchema" && isJsonObject(value)
            ? Object.fromEntries(Object.entries(value).filter(([field]) => field !== "$schema"))
            : value;
    }
    return out;
}

/** The message unchanged unless it is a tools/list result; never mutates it. */
export function slimToolList(message: JSONRPCMessage): JSONRPCMessage {
    if (!("result" in message) || !message.result.tools) return message;
    // As the client gets them: what JSON leaves out, such as a field that is `undefined`, is not there to look at.
    const tools = JSON.parse(JSON.stringify(message.result.tools));
    if (!Array.isArray(tools)) return message;
    const shown = tools.filter(tool => !isJsonObject(tool) || tool.name !== HOST_HOOK_TOOL);
    return { ...message, result: { ...message.result, tools: shown.map(tool => (isJsonObject(tool) ? slimTool(tool) : tool)) } };
}
