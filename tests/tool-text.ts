/** tool-text.ts — what a tool answered to an MCP client. The client leaves the shape open, so it is looked at here. */
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";

export type ToolAnswer = Awaited<ReturnType<Client["callTool"]>>;

/** Its texts, one under the other. */
export const toolText = (answer: ToolAnswer): string =>
    CallToolResultSchema.parse(answer).content.map(part => (part.type === "text" ? part.text : "")).join("\n");
