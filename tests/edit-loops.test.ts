/**
 * edit-loops.test.ts - The loop brake in front of real edits, through the real server.
 *
 * It refused the sixth good edit of a file and, if the agent went on, told it to stop and ask the
 * human (seen on 2026-12-24 in a long refactor).
 */
import { afterEach, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const SOURCE = "export function first() {\n    return 1;\n}\n\nexport function second() {\n    return \"two\";\n}\n";

async function server() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-edit-loops-"));
    cleanups.push(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
    fs.writeFileSync(path.join(root, "steps.js"), SOURCE);
    fs.writeFileSync(path.join(root, "other.js"), SOURCE);
    const client = new Client({ name: "edit-loops-test", version: "1" });
    cleanups.push(() => client.close());
    await client.connect(new StdioClientTransport({
        command: process.execPath, args: [path.resolve(__dirname, "../dist/index.js")], cwd: root, stderr: "ignore",
        env: { VITEST: "true", NREKI_SEMANTIC: "off", NREKI_NATIVE: "0", NREKI_TRUST_DIR: path.join(root, ".test-trust") },
    }));
    return {
        code: (file: string) => fs.readFileSync(path.join(root, file), "utf8"),
        /** Replaces a text of a file with one of the two editing tools. */
        replace: async (file: string, from: string, to: string, tool: "edit" | "batch_edit") => {
            const change = { path: file, mode: "patch", search_text: from, replace_text: to };
            const result = CallToolResultSchema.parse(await client.callTool({
                name: "nreki_code", arguments: tool === "edit" ? { action: "edit", symbol: "first", ...change } : { action: "batch_edit", edits: [change] },
            }));
            return { refused: result.isError === true, text: result.content.map(part => part.type === "text" ? part.text : "").join("\n") };
        },
    };
}

it.each(["edit", "batch_edit"] as const)("%s writes a file in ten steps, and then another one", async tool => {
    const { code, replace } = await server();
    for (let step = 1; step <= 10; step++) {
        const { refused, text } = await replace("steps.js", `return ${step};`, `return ${step + 1};`, tool);
        expect(refused, `step ${step}: ${text}`).toBe(false);
        expect(text).not.toContain("BREAK & BUILD");
    }
    const other = await replace("other.js", "return 1;", "return 10;", tool);
    expect(other.refused, other.text).toBe(false);
    expect(code("steps.js")).toBe(SOURCE.replace("return 1;", "return 11;"));
    expect(code("other.js")).toBe(SOURCE.replace("return 1;", "return 10;"));
});

it.each(["edit", "batch_edit"] as const)("%s warns an agent that puts the same change in and takes it out", async tool => {
    const { code, replace } = await server();
    for (let turn = 1; turn <= 5; turn++) {
        const [from, to] = turn % 2 === 1 ? ["return 1;", "return 3;"] : ["return 3;", "return 1;"];
        const { refused, text } = await replace("steps.js", from, to, tool);
        expect(refused, `turn ${turn}: ${text}`).toBe(false);
        expect(text.includes("BREAK & BUILD - LEVEL 1"), `turn ${turn}: ${text}`).toBe(turn === 5);
    }
    expect(code("steps.js")).toBe(SOURCE.replace("return 1;", "return 3;"));
    const other = await replace("other.js", "return 1;", "return 10;", tool);
    expect(other.refused, other.text).toBe(false);
});
