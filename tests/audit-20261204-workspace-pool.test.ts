/**
 * Audit 2026-12-04 M5: switching workspace closed the one left behind (index,
 * kernel, Chronos, the session's read receipts) and coming back rebuilt it.
 * The server now parks it warm (src/workspace-pool.ts): only the current
 * workspace is live (session marker), at most NREKI_MAX_WORKSPACES stay open,
 * and every one is closed at exit.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { pathToFileURL } from "url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ListRootsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { defined } from "./defined.js";
import { onText } from "../src/utils/chunks.js";
import { toolText } from "./tool-text.js";

const repoRoot = path.resolve(__dirname, "..");
const builtServer = path.join(repoRoot, "dist", "index.js");
/** Small enough for a verbatim read, long enough that a receipt delta is shorter than the file. */
const body = (name: string): string =>
    Array.from({ length: 60 }, (_, i) => `export const ${name}${i} = ${i};`).join("\n") + "\n";

let parent: string;
let dirs: { a: string; b: string; c: string };

beforeEach(() => {
    parent = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-m5-"));
    dirs = { a: path.join(parent, "alpha"), b: path.join(parent, "beta"), c: path.join(parent, "gamma") };
    for (const [key, dir] of Object.entries(dirs)) {
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, "package.json"), "{}\n");
        fs.writeFileSync(path.join(dir, `${key}.ts`), body(key));
    }
});

afterEach(() => {
    fs.rmSync(parent, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

async function startServer(launchDir: string, roots: string[], env: Record<string, string> = {}, nodeArgs: string[] = []) {
    if (!fs.existsSync(builtServer)) throw new Error("Run npm run build before the built-server test.");
    const transport = new StdioClientTransport({
        command: process.execPath,
        args: [...nodeArgs, builtServer],
        cwd: launchDir,
        env: {
            ...getDefaultEnvironment(), VITEST: "true", NREKI_PROJECT_ROOT: "", CLAUDE_CODE_SESSION_ID: "",
            NREKI_TRUST_DIR: process.env.NREKI_TRUST_DIR ?? "", ...env,
        },
        stderr: "pipe",
    });
    let log = "";
    onText(transport.stderr, text => { log += text; });
    let current = roots;
    const client = new Client({ name: "m5-test", version: "1.0.0" }, { capabilities: { roots: { listChanged: true } } });
    client.setRequestHandler(ListRootsRequestSchema, async () => ({
        roots: current.map(dir => ({ uri: pathToFileURL(dir).href, name: path.basename(dir) })),
    }));
    await client.connect(transport);
    const pid = defined(transport.pid);
    return {
        client,
        pid,
        log: () => log,
        setRoots: async (next: string[]) => { current = next; await client.sendRootsListChanged(); },
        close: async () => {
            await client.close();
            for (let i = 0; i < 50; i++) {
                try { process.kill(pid, 0); } catch { return; }
                await new Promise(ok => setTimeout(ok, 100));
            }
        },
    };
}

async function read(client: Client, file: string, since?: string): Promise<{ text: string; receipt: string }> {
    const r = await client.callTool({ name: "nreki_code", arguments: { action: "read", path: file, ...(since ? { since } : {}) } });
    const text = toolText(r);
    expect(r.isError === true, text).toBe(false);
    return { text, receipt: /Read receipt: (\S+)/.exec(text)?.[1] ?? "" };
}

const marker = (dir: string, pid: number): string => path.join(dir, ".nreki", "sessions", String(pid));

async function waitFor(check: () => boolean): Promise<boolean> {
    for (let i = 0; i < 50 && !check(); i++) await new Promise(ok => setTimeout(ok, 100));
    return check();
}

describe("M5: warm workspaces (built server)", () => {
    it("accepts absolute paths under a shared alias of the launch directory", async () => {
        const alias = path.join(parent, "shared-alpha");
        fs.symlinkSync(dirs.a, alias, "junction");
        const server = await startServer(dirs.a, [alias]);
        try {
            const file = path.join(alias, "a.ts");
            const first = await read(server.client, file);
            expect(first.text).toContain("a0 = 0");
            const edit = await server.client.callTool({ name: "nreki_code", arguments: {
                action: "batch_edit", edits: [{ path: file, symbol: "a0", mode: "patch",
                    search_text: "a0 = 0", replace_text: "a0 = 17" }],
            } });
            expect(edit.isError, JSON.stringify(edit.content)).not.toBe(true);
            expect(fs.readFileSync(path.join(dirs.a, "a.ts"), "utf8")).toContain("a0 = 17");
            const outside = await server.client.callTool({ name: "nreki_code", arguments: {
                action: "read", path: path.join(dirs.b, "b.ts"),
            } });
            expect(outside.isError).toBe(true);
        } finally { await server.close(); }
    }, 90_000);

    it("A → B → A takes A back warm: its read receipts still hold; only the current workspace is live; none is left at exit", async () => {
        const server = await startServer(dirs.a, [dirs.a, dirs.b]);
        try {
            const first = await read(server.client, path.join(dirs.a, "a.ts"));
            expect(first.receipt).not.toBe("");
            expect(fs.existsSync(marker(dirs.a, server.pid))).toBe(true);

            await read(server.client, path.join(dirs.b, "b.ts"));
            expect(fs.existsSync(marker(dirs.b, server.pid))).toBe(true);
            expect(fs.existsSync(marker(dirs.a, server.pid))).toBe(false);

            const again = await read(server.client, path.join(dirs.a, "a.ts"), first.receipt);
            expect(again.text).toContain("(unseen lines)");
            expect(again.text).toContain(`unchanged since ${first.receipt}`);
            expect(server.log()).toMatch(/Workspace bound to .*alpha \(warm\)/);
            expect(fs.existsSync(marker(dirs.a, server.pid))).toBe(true);
            expect(fs.existsSync(marker(dirs.b, server.pid))).toBe(false);
        } finally {
            await server.close();
        }
        for (const dir of [dirs.a, dirs.b]) expect(fs.existsSync(marker(dir, server.pid))).toBe(false);
    }, 90_000);

    it("NREKI_MAX_WORKSPACES=2: the least recently used workspace is closed and comes back cold", async () => {
        const server = await startServer(dirs.a, [dirs.a, dirs.b, dirs.c], { NREKI_MAX_WORKSPACES: "2" });
        try {
            const a = await read(server.client, path.join(dirs.a, "a.ts"));
            const b = await read(server.client, path.join(dirs.b, "b.ts"));
            await read(server.client, path.join(dirs.c, "c.ts")); // parks B, closes A

            const backToB = await read(server.client, path.join(dirs.b, "b.ts"), b.receipt);
            expect(backToB.text).toContain(`unchanged since ${b.receipt}`);

            const backToA = await read(server.client, path.join(dirs.a, "a.ts"), a.receipt);
            expect(backToA.text).not.toContain("unchanged since");
            expect(backToA.text).toContain("a0 = 0");
            expect(server.log()).toMatch(/Workspace .*alpha closed: the warm-workspace limit \(2\) was reached/);
        } finally {
            await server.close();
        }
        for (const dir of Object.values(dirs)) expect(fs.existsSync(marker(dir, server.pid))).toBe(false);
    }, 90_000);

    it("a workspace the pool closes shuts its parser sandbox down", async () => {
        // Counts AstSandbox.shutdown() calls in the server, on its stderr.
        const preload = path.join(parent, "count-sandbox-shutdowns.mjs");
        fs.writeFileSync(preload, [
            "import path from \"node:path\";",
            "import { pathToFileURL } from \"node:url\";",
            "const { AstSandbox } = await import(pathToFileURL(path.join(path.dirname(process.argv[1]), \"ast-sandbox.js\")).href);",
            "const shutdown = AstSandbox.prototype.shutdown;",
            "AstSandbox.prototype.shutdown = function (...args) { process.stderr.write(\"[t3-test] sandbox shutdown\\n\"); return shutdown.apply(this, args); };",
            "",
        ].join("\n"));
        const server = await startServer(dirs.a, [dirs.a, dirs.b, dirs.c], { NREKI_MAX_WORKSPACES: "2" }, ["--import", pathToFileURL(preload).href]);
        const shutdowns = (): number => server.log().split("[t3-test] sandbox shutdown").length - 1;
        try {
            await read(server.client, path.join(dirs.a, "a.ts"));
            await read(server.client, path.join(dirs.b, "b.ts"));
            expect(shutdowns(), server.log()).toBe(0);
            await read(server.client, path.join(dirs.c, "c.ts")); // parks B, closes A
            expect(await waitFor(() => shutdowns() > 0), server.log()).toBe(true);
            expect(shutdowns()).toBe(1);
            expect(server.log()).toMatch(/Workspace .*alpha closed: the warm-workspace limit \(2\) was reached/);
        } finally {
            await server.close();
        }
    }, 90_000);

    it("NREKI_MAX_WORKSPACES=1 keeps nothing warm, as before", async () => {
        const server = await startServer(dirs.a, [dirs.a, dirs.b], { NREKI_MAX_WORKSPACES: "1" });
        try {
            const a = await read(server.client, path.join(dirs.a, "a.ts"));
            await read(server.client, path.join(dirs.b, "b.ts"));
            const backToA = await read(server.client, path.join(dirs.a, "a.ts"), a.receipt);
            expect(backToA.text).not.toContain("unchanged since");
            expect(server.log()).not.toContain("(warm)");
        } finally {
            await server.close();
        }
    }, 90_000);

    it("a parked workspace whose folder the client stops sharing is closed at once", async () => {
        const server = await startServer(dirs.a, [dirs.a, dirs.b]);
        try {
            await read(server.client, path.join(dirs.a, "a.ts"));
            await read(server.client, path.join(dirs.b, "b.ts")); // A is parked
            await server.setRoots([dirs.b]);
            expect(await waitFor(() => /Workspace .*alpha is no longer shared by the client: closed/.test(server.log())),
                server.log()).toBe(true);
            // B, the current one, is still shared and keeps working.
            const stillB = await read(server.client, path.join(dirs.b, "b.ts"));
            expect(stillB.text).toContain("b0 = 0");
        } finally {
            await server.close();
        }
    }, 90_000);
});
