/**
 * Offline smoke test of the built MCP server. Run after npm run build:
 * node scripts/verify-mcp-workflow.mjs
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

/** @typedef {import("../src/utils/json.js").JsonObject} JsonObject */
/** @typedef {(unit: number, count: number) => number} Total */
/** @typedef {{ quoteCents: Total, cartTotal: Total, makeItem: (unit: number, count: number) => { unit: number, count: number }, itemTotal: (item: { unit: number, count: number }) => number }} Compiled */
// The reply of nreki_hook. Keys that are not named are kept, so that an empty reply is still told apart.
const HookOutput = z.object({
    decision: z.string().optional(),
    hookSpecificOutput: z.object({ additionalContext: z.string().optional(), permissionDecision: z.string().optional(),
        permissionDecisionReason: z.string().optional() }).catchall(z.json()).optional(),
}).catchall(z.json());
const Action = z.object({ enum: z.array(z.string()).optional() }).optional();

const server = fileURLToPath(new URL("../dist/index.js", import.meta.url));
assert.ok(fs.existsSync(server), "Missing dist/index.js. Run npm run build first.");
const { onText } = await import("../dist/utils/chunks.js");
const tsc = fileURLToPath(import.meta.resolve("typescript/bin/tsc"));
/** @param {string} file @returns {Promise<Compiled>} */
const compiled = file => import(pathToFileURL(file).href);
const temp = fs.realpathSync(os.tmpdir());
const scratch = fs.mkdtempSync(path.join(temp, "nreki-mcp-workflow-"));
const cwd = path.join(scratch, "project");
const home = path.join(scratch, "home");
const env = {
    ...getDefaultEnvironment(), HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home,
    TMP: scratch, TEMP: scratch, TMPDIR: scratch, NREKI_USER_HOME: home,
    CLAUDE_CONFIG_DIR: path.join(home, ".claude"), NREKI_NATIVE_PREFLIGHT: "1",
    NREKI_TRUST_DIR: path.join(home, "trust"), NREKI_PROJECT_ROOT: cwd, NREKI_SEMANTIC: "off",
};
const client = new Client({ name: "verify-mcp-workflow", version: "1" });
const transport = new StdioClientTransport({ command: process.execPath, args: [server], cwd, env, stderr: "pipe" });
let stderr = "";
if (!transport.stderr) throw new Error("The server has no stderr pipe");
onText(transport.stderr, text => { stderr = (stderr + text).slice(-2000); });

const price = "src/price.ts";
const cart = "src/cart.ts";
const main = "src/main.ts";
const archive = "src/archive.ts";
const source = {
    [price]: "export function quoteCents(unit: number): number {\n    return unit;\n}\n",
    [cart]: 'import { quoteCents } from "./price";\n\n' +
        "export function cartTotal(unit: number, count: number): number {\n    return quoteCents(unit) * count;\n}\n",
    [main]: 'import { cartTotal } from "./cart";\n\n' +
        "export interface LineItem { unit: number; count: number }\n" +
        "export function makeItem(unit: number, count: number): LineItem { return { unit, count }; }\n" +
        "export function itemTotal(item: LineItem): number { return cartTotal(item.unit, item.count); }\n",
    [archive]: "export function legacyFee(): number {\n    return 10;\n}\n",
};
const read = (/** @type {string} */ file) => fs.readFileSync(path.join(cwd, file), "utf8");
const snapshot = () => Object.keys(source).map(file => {
    const { mtimeNs, ino } = fs.statSync(path.join(cwd, file), { bigint: true });
    return { file, content: read(file), mtimeNs, ino };
});
/** @type {Map<string, number>} */
const counts = new Map();
/** @type {Set<string>} */
const actions = new Set();
/** @type {Set<string>} */
const inventory = new Set();
let rejected = 0;
/** @param {string} router @param {JsonObject} args @param {RegExp[]} expected */
async function check(router, args, expected, reject = false) {
    const name = "nreki_" + router;
    const label = name + "." + args.action;
    assert.ok(inventory.has(label), "Action not advertised by server: " + label);
    const result = CallToolResultSchema.parse(await client.callTool({ name, arguments: args }));
    const text = result.content.map(part => part.type === "text" ? part.text : "").join("\n");
    const diagnostic = label + " returned " + text.slice(0, 1500);
    assert.equal(Boolean(result.isError), reject, diagnostic);
    for (const pattern of expected) assert.match(text, pattern, diagnostic);
    counts.set(name, (counts.get(name) ?? 0) + 1);
    actions.add(label);
    if (reject) rejected++;
    return text;
}

/** @param {string} outDir */
function compile(outDir) {
    execFileSync(process.execPath, [tsc, "-p", ".", "--outDir", outDir, "--pretty", "false"], {
        cwd, env, windowsHide: true, timeout: 30_000, stdio: ["ignore", "inherit", "inherit"],
    });
}

// Exercise the actual hook and IPC endpoint. A configured server alone does not
// prove that a native edit reaches it (another hook can claim the session).
function checkPreflight() {
    const original = snapshot();
    const hook = fileURLToPath(new URL("../templates/hooks/nreki-enforcer.mjs", import.meta.url));
    for (const [replacement, code] of [['return "bad";', 2], ["return 11;", 0]]) {
        const res = spawnSync(process.execPath, [hook], {
            cwd, env, encoding: "utf8", timeout: 30_000, windowsHide: true,
            input: JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Edit",
                tool_input: { file_path: path.join(cwd, archive), old_string: "return 10;", new_string: replacement } }),
        });
        if (res.error) throw res.error;
        assert.equal(res.status, code, res.stderr || "Native edit did not reach the validator");
        if (code) assert.match(res.stderr, /2322|not assignable/);
        assert.deepEqual(snapshot(), original, "A native preview wrote a source file");
    }
    console.log("PASS  Native hook blocked a type error and allowed a valid preview without writing.");
}

// What Claude Code's hooks do on their own: a native edit is on disk already, and the server says whom it breaks.
/** @param {{ name: string }[]} tools */
async function checkHostHooks(tools) {
    assert.ok(!tools.some(tool => tool.name === "nreki_hook"), "The hook tool must stay out of tools/list");
    const hook = async (/** @type {JsonObject} */ args) => {
        const [first] = CallToolResultSchema.parse(await client.callTool({ name: "nreki_hook", arguments: { session: "verify", ...args } })).content;
        if (first?.type !== "text") throw new Error("nreki_hook answered without text");
        return HookOutput.parse(JSON.parse(first.text));
    };
    /** @param {string} file @param {string} from @param {string} to */
    const nativeEdit = async (file, from, to) => {
        const before = read(file);
        fs.writeFileSync(path.join(cwd, file), before.replace(from, () => to));
        assert.deepEqual(await hook({ event: "edited", file: path.join(cwd, file), before, old: from, new: to, all: "false", kind: "" }), {});
    };
    const said = (/** @type {z.infer<typeof HookOutput>} */ output) => output.hookSpecificOutput?.additionalContext ?? "";
    assert.deepEqual(await hook({ event: "batch" }), {});
    await nativeEdit(price, "unit: number)", "unit: number, count: number)");
    assert.match(said(await hook({ event: "batch" })), /cart\.ts:4:12 TS2554/);
    assert.equal((await hook({ event: "stop", active: "false" })).decision, "block");
    // An explanation is no fix: the turn is held again while the error stays.
    assert.equal((await hook({ event: "stop", active: "true" })).decision, "block");
    await nativeEdit(price, "unit: number, count: number)", "unit: number)");
    assert.match(said(await hook({ event: "batch" })), /are fixed/);
    assert.deepEqual(await hook({ event: "stop", active: "true" }), {});
    assert.equal(read(price), source[price]);
    // Zero any: refused before it is written, and so is a shell script that would write the file.
    const denied = (/** @type {z.infer<typeof HookOutput>} */ output) => output.hookSpecificOutput?.permissionDecision === "deny" ? output.hookSpecificOutput.permissionDecisionReason ?? "" : "";
    assert.match(denied(await hook({ event: "pre", tool: "Edit", file: price, old: "unit: number)", new: "unit: any)", all: "" })), / any /);
    assert.match(denied(await hook({ event: "pre", tool: "Edit", file: price, old: "unit: number)", new: "unit: number) /* x */ // @ts-ignore", all: "" })), /@ts-ignore/);
    assert.match(denied(await hook({ event: "pre", tool: "Edit", file: price, old: "unit: number)", new: "unit: unknown)", all: "" })), /unknown/);
    assert.match(denied(await hook({ event: "pre", tool: "Write", file: price,
        content: source[price].replace("return unit;", "return unit as any;") })), /any/);
    assert.match(denied(await hook({ event: "pre", tool: "MultiEdit", file: price,
        edits: JSON.stringify([{ old_string: "return unit;", new_string: "return unit as unknown as number;" }]) })), /double cast/);
    assert.deepEqual(await hook({ event: "pre", tool: "Write", file: price,
        content: source[price] + "function parse(v: unknown) { return typeof v === 'number' ? v : 0; }\n" }), {});
    assert.match(denied(await hook({ event: "shell", command: `sed -i 's/number/any/' ${path.basename(price)}` })), /writes a source file/);
    assert.equal(read(price), source[price]);
    console.log("PASS  Direct hooks named the broken caller, held the turn while it stayed, noticed the fix, and refused new any, suppressions and shell writes.");
}

async function verify() {
    fs.mkdirSync(home);
    fs.mkdirSync(path.join(cwd, "src"), { recursive: true });
    for (const [file, content] of Object.entries(source)) fs.writeFileSync(path.join(cwd, file), content);
    fs.writeFileSync(path.join(cwd, "plan.md"), "Update the price function and its caller together.\n");
    fs.writeFileSync(path.join(cwd, "tsconfig.json"), JSON.stringify({
        compilerOptions: { strict: true, target: "ES2022", module: "CommonJS", types: [], skipLibCheck: true, noEmitOnError: true },
        include: ["src/*.ts"],
    }));
    compile(path.join(scratch, "baseline"));
    await client.connect(transport);
    const { tools } = await client.listTools();
    for (const name of ["nreki_navigate", "nreki_code", "nreki_guard"]) {
        const tool = tools.find(tool => tool.name === name);
        const exposed = Action.parse(tool?.inputSchema.properties?.action)?.enum;
        assert.ok(exposed?.length, "Missing MCP action inventory for " + name);
        for (const action of exposed) inventory.add(name + "." + action);
    }
    const symbol = "quoteCents";
    await check("navigate", { action: "context", query: "Update quoteCents and cartTotal", terms: [symbol, "cartTotal"] },
        [/quoteCents/, /cartTotal/]);
    await check("navigate", { action: "fast_grep", query: symbol, path: "src" }, [/price\.ts/, /cart\.ts/]);
    const fileHit = await check("navigate", { action: "fast_grep", query: symbol, glob: "**/price.ts", context_lines: 1 },
        [/price\.ts/, /return unit;/]);
    assert.doesNotMatch(fileHit, /cart\.ts/);
    const range = await check("code", { action: "read", path: price, offset: 2, limit: 1 }, [/lines 2-2/, /return unit;/]);
    assert.doesNotMatch(range, /function quoteCents|Read receipt/);
    checkPreflight();
    await checkHostHooks(tools);
    await check("navigate", { action: "definition", symbol }, [/price\.ts/]);
    await check("navigate", { action: "references", symbol }, [/cart\.ts/]);
    await check("navigate", { action: "search", query: "legacyFee" }, [/archive\.ts/]);
    await check("navigate", { action: "map", depth: "full" }, [/main\.ts/, /cart\.ts/, /price\.ts/]);
    const orphans = await check("navigate", { action: "orphan_oracle" }, [/archive\.ts/]);
    assert.doesNotMatch(orphans, /(?:main|cart|price)\.ts/);
    await check("navigate", { action: "type_graph", type_name: "LineItem" }, [/makeItem/, /itemTotal/, /CONSUMES/, /PRODUCES/]);
    await check("navigate", { action: "type_shape", path: main, symbol: "LineItem" }, [/unit/, /count/, /number/]);
    await check("guard", { action: "set_plan", path: "plan.md" }, [/plan\.md/]);
    await check("guard", { action: "memorize", text: "Verify zero quantity" }, [/memory saved/i]);
    await check("guard", { action: "pin", text: "Keep prices in whole cents" }, [/whole cents/]);
    await check("code", { action: "read", path: cart }, [/whole cents/, /quoteCents\(unit\) \* count/]);
    await check("guard", { action: "unpin", index: 1 }, [/removed/i]);
    await check("guard", { action: "engram", path: price, symbol, text: "Use integer amounts" }, [/quoteCents/]);
    await check("navigate", { action: "outline", path: price }, [/quoteCents/, /integer amounts/]);
    await check("code", { action: "compress", path: price, focus: symbol }, [/return unit;/]);
    await check("code", { action: "edit", path: archive, symbol: "legacyFee", mode: "patch",
        search_text: "return 10;", replace_text: "return 15;" }, [/archive\.ts/]);
    assert.equal(read(archive), source[archive].replace("10", "15"));
    await check("code", { action: "undo", path: archive }, [/success/i]);
    assert.equal(read(archive), source[archive]);
    await check("navigate", { action: "prepare_refactor", symbol, path: price }, [/price\.ts/, /cart\.ts/]);

    // Submit the identical signature change twice. Only the second batch updates the caller.
    const change = { path: price, symbol, new_code:
        "export function quoteCents(unit: number, count: number): number {\n    return unit * count;\n}" };
    const caller = { path: cart, mode: "patch", search_text: "quoteCents(unit) * count", replace_text: "quoteCents(unit, count)" };
    const before = snapshot();
    const incomplete = { path: cart, mode: "patch", search_text: " * count" };
    await check("code", { action: "batch_edit", edits: [
        { path: archive, mode: "patch", search_text: "return 10;", replace_text: "return 20;" }, incomplete,
    ] }, [/replace_text/], true);
    assert.deepEqual(snapshot(), before, "Omitted replacement changed the valid part of a batch");
    await check("code", { action: "edit", ...incomplete, symbol: "cartTotal" }, [/replace_text/], true);
    assert.deepEqual(snapshot(), before, "Omitted replacement silently deleted source");
    await check("code", { action: "batch_edit", edits: [change] }, [/TS2554/, /cart\.ts/], true);
    assert.deepEqual(snapshot(), before, "Rejected batch changed a source file");
    console.log("PASS  Missing caller rejected with TS2554. Source bytes and file metadata unchanged.");
    await check("code", { action: "batch_edit", edits: [change, caller] }, [/price\.ts/, /cart\.ts/]);
    assert.equal(read(price).trim(), change.new_code);
    assert.equal(read(cart), source[cart].replace(caller.search_text, caller.replace_text));
    const output = Array.from({ length: 150 }, (/** @type {undefined} */ _, i) => `  ✓ tests/unit-${i}.test.ts (3 tests) 9ms`).join("\n")
        + "\nsrc/cart.ts(4,12): error TS2554: Expected 2 arguments, but got 1.";
    const filtered = await check("code", { action: "filter_output", output, max_lines: 10 }, [/cart\.ts/, /TS2554/]);
    assert.ok(filtered.length < output.length, "filter_output did not shrink the generated log");
    // With no path or URL, audit operates on the project's local dependency graph.
    await check("guard", { action: "audit" }, [/Architecture Audit/i, /Files analyzed: [1-9]/]);
    await check("guard", { action: "status" }, [/NREKI status/i,
        /batch_edit .*1 accepted, 2 rejected/, /Observed previews: 1 allowed, 1 denied, 0 skipped/]);
    await check("guard", { action: "report" }, [/Session Report/i, /NREKI calls: [1-9]/]);
    const checked = snapshot();
    await check("code", { action: "batch_edit", edits: [
        { path: archive, mode: "patch", search_text: "return 10;", replace_text: "return 20;" },
        { path: price, mode: "patch", search_text: "return unit * count;", replace_text: "return (unit as unknown as number) * count;" },
    ] }, [/double cast/], true);
    assert.deepEqual(snapshot(), checked, "Unsafe cast changed part of a batch");
    await check("guard", { action: "reset" }, [/circuit breaker/i]);
    const out = path.join(scratch, "compiled");
    compile(out);
    const { quoteCents } = await compiled(path.join(out, "price.js"));
    const { cartTotal } = await compiled(path.join(out, "cart.js"));
    const { makeItem, itemTotal } = await compiled(path.join(out, "main.js"));
    const examples = [[125, 3, 375], [799, 0, 0], [0, 5, 0]];
    for (const [unit, count, total] of examples) {
        assert.equal(quoteCents(unit, count), total);
        assert.equal(cartTotal(unit, count), total);
        assert.equal(itemTotal(makeItem(unit, count)), total);
    }
    console.log(`PASS  Complete batch applied. tsc passed before and after. ${examples.length} runtime cases passed.`);
}

try {
    await verify();
    const total = [...counts.values()].reduce((a, b) => a + b, 0);
    const missing = [...inventory].filter(label => !actions.has(label));
    assert.deepEqual(missing, [], "Some advertised MCP actions are missing from this test");
    console.log(`PASS  ${total} MCP calls (${rejected} expected rejections), ${actions.size}/${inventory.size} advertised actions.`,
        Object.fromEntries(counts));
    console.log("Unexercised actions:", missing.join(", ") || "none");
} catch (error) {
    if (stderr) console.error("MCP server stderr (tail):\n" + stderr);
    throw error;
} finally {
    try {
        await client.close();
    } finally {
        assert.equal(path.dirname(fs.realpathSync(scratch)), temp);
        assert.match(path.basename(scratch), /^nreki-mcp-workflow-[\w-]+$/);
        // On Windows the server's working directory can remain locked briefly after close().
        await fs.promises.rm(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
        assert.ok(!fs.existsSync(scratch), "Temporary workspace was not removed");
    }
}
