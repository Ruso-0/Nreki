// Count the SDK's serialized tool definition, not vendor-specific session costs.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { get_encoding } from "tiktoken";

const client = new Client({ name: "fgv2-schema", version: "1" });
const encoder = get_encoding("o200k_base");
try {
    await client.connect(new StdioClientTransport({
        command: process.execPath, args: ["dist/index.js"], stderr: "ignore",
        env: { ...process.env, NREKI_NATIVE: "0", NREKI_SEMANTIC: "off" },
    }));
    const tool = (await client.listTools()).tools.find(t => t.name === "nreki_navigate");
    const fields = tool?.inputSchema.properties;
    if (!tool || !fields) throw Error("The server does not list nreki_navigate");
    const count = () => encoder.encode_ordinary(JSON.stringify(tool)).length;
    const total = count();
    /** @type {Record<string, number>} */
    const extra = {};
    for (const key of ["symbol_ranges", "consistency"]) {
        if (!(key in fields)) continue;
        tool.inputSchema.properties = Object.fromEntries(Object.entries(fields).filter(([k]) => k !== key));
        extra[key] = total - count();
        tool.inputSchema.properties = fields;
    }
    console.log(JSON.stringify({ total, extra }));
} finally {
    encoder.free();
    await client.close();
}
