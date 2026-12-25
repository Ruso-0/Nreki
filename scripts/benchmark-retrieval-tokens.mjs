/**
 * Offline MCP retrieval measurement. Run npm run build, then
 * node scripts/benchmark-retrieval-tokens.mjs [path/to/another/dist/index.js].
 * Uses ripgrep on PATH for the targeted native comparisons.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { get_encoding } from "tiktoken";
import ts from "typescript";

const repo = fileURLToPath(new URL("../", import.meta.url));
const server = path.resolve(process.argv[2] ?? path.join(repo, "dist/index.js"));
const directory = await fs.mkdtemp(path.join(os.tmpdir(), "nreki-retrieval-"));
const encoder = get_encoding("o200k_base");
const tokens = (/** @type {string} */ text) => encoder.encode_ordinary(text).length;
const client = new Client({ name: "retrieval-benchmark", version: "1" });

// One routine that dominates its file, and many independent short functions.
const branchName = "invoice_price";
const guard = "if (region == 217)";
const longFunction = [
    "int invoice_price(int cents, int region) {",
    ...Array.from({ length: 256 }, (/** @type {undefined} */ _, i) => [
        `    if (region == ${i}) {`,
        `        return cents + ${3 * i + 19};`,
        "    }",
    ]).flat(),
    "    return cents;",
    "}",
].join("\n");
const target = "accrue_tax_0417";
const names = Array.from({ length: 512 }, (/** @type {undefined} */ _, i) =>
    i === 417 ? target : "adjust_" + String(i).padStart(4, "0"));
const shortFunctions = names.map((name, i) => [
    `int ${name}(int amount) {`,
    `    return amount + ${i + 3};`,
    "}",
].join("\n"));
const smallBody = shortFunctions[417];
const library = "generated-library.c";
const libraryNames = Array.from({ length: 2100 }, (/** @type {undefined} */ _, i) => "transform_" + String(i).padStart(4, "0"));
const libraryBody = libraryNames.map((name, i) => [
    `unsigned ${name}(unsigned value) {`,
    ...Array.from({ length: 16 }, (/** @type {undefined} */ _, j) => `    value = value * ${j + 1}u + ${i + j}u;`),
    "    return value;", "}",
].join("\n")).join("\n\n");
const bulkFile = "adjustments.c";
const bigFile = "pricing.c";
const tsFile = "safe-read.ts";
const fixtureCommit = "a58bdfa";
const gitText = (/** @type {string[]} */ args) => execFileSync("git", args, { cwd: repo, encoding: "utf8", windowsHide: true });
const fixtureText = (/** @type {string} */ file) => gitText(["show", `${fixtureCommit}:src/utils/${file}`]).replaceAll("\r\n", "\n");
/** @type {Record<string, string>} */
const source = {
    [library]: libraryBody,
    [bulkFile]: shortFunctions.join("\n\n") + "\n",
    [bigFile]: longFunction + "\n\nint invoice_zero(void) { return 0; }\n",
    [tsFile]: fixtureText(tsFile),
};
const tsBody = /^async function openFileName\([\s\S]*?^\}/m.exec(source[tsFile])?.[0];
assert.ok(tsBody, "Missing real TypeScript fixture");
/** @typedef {{ task: string, calls: number, raw_file: number, native_target: number, mcp_text: number, call_json: number, result_json: number, replayed_tool_text: number }} Row */
/** @typedef {(name: string, args: import("../src/utils/json.js").JsonObject) => Promise<string>} Call */
/** @type {Row[]} */
const rows = [];

// Select by file order, then declaration order, without using a compression score.
function sampleUtilities() {
    const files = gitText(["ls-tree", "-z", "--name-only", fixtureCommit + ":src/utils"])
        .split("\0").filter(name => name.endsWith(".ts")).sort();
    /** @type {{ file: string, raw: string, name: string, body: string }[]} */
    const eligible = [];
    for (const file of files) {
        const raw = fixtureText(file);
        const tree = ts.createSourceFile(file, raw, ts.ScriptTarget.Latest, true);
        const functions = tree.statements.filter(node => ts.isFunctionDeclaration(node)
            && node.name && node.body && node.getText(tree).includes("\n"));
        if (!functions.length) continue;
        const fn = functions[Math.floor(functions.length / 2)];
        if (!ts.isFunctionDeclaration(fn) || !fn.name) throw new Error("Not a named function in " + file);
        eligible.push({ file, raw, name: fn.name.text, body: fn.getText(tree) });
    }
    const size = Math.min(12, eligible.length);
    return Array.from({ length: size }, (/** @type {undefined} */ _, i) => eligible[Math.floor(i * eligible.length / size)]);
}

/** @param {string} file @param {...string} args */
function nativeSearch(file, ...args) {
    return execFileSync("rg", ["--no-config", "--color", "never", "--no-heading", ...args, "--", file], {
        cwd: directory, encoding: "utf8", windowsHide: true,
    }).replaceAll("\r\n", "\n");
}

/** @param {string} task @param {string} file @param {string} nativeTarget @param {(call: Call) => Promise<void>} workflow */
async function measure(task, file, nativeTarget, workflow) {
    /** @type {string[]} */
    const texts = [];
    let requestTokens = 0;
    let resultJsonTokens = 0;
    /** @type {Call} */
    const call = async (name, args) => {
        const result = CallToolResultSchema.parse(await client.callTool({ name, arguments: args }));
        assert.ok(!result.isError, JSON.stringify(result.content).slice(0, 500));
        const text = result.content.map(part => {
            assert.equal(part.type, "text");
            return part.text;
        }).join("\n");
        texts.push(text);
        requestTokens += tokens(JSON.stringify({ name, arguments: args }));
        resultJsonTokens += tokens(JSON.stringify(result));
        return text;
    };
    await workflow(call);
    const outputs = texts.map(tokens);
    rows.push({
        task, calls: outputs.length,
        raw_file: tokens(source[file]), native_target: tokens(nativeTarget), mcp_text: outputs.reduce((a, b) => a + b, 0),
        call_json: requestTokens, result_json: resultJsonTokens,
        // Tool results replayed on every later model request through the final answer (uncached).
        replayed_tool_text: outputs.reduce((n, count, i) => n + count * (outputs.length - i), 0),
    });
}

try {
    const samples = sampleUtilities();
    for (const sample of samples) source[sample.file] = sample.raw;
    await Promise.all(Object.entries(source).map(([name, text]) => fs.writeFile(path.join(directory, name), text)));
    await client.connect(new StdioClientTransport({
        command: process.execPath, args: [server], cwd: directory,
        env: { NREKI_PROJECT_ROOT: directory, NREKI_SEMANTIC: "off" }, stderr: "ignore",
    }));
    const nav = "nreki_navigate", code = "nreki_code";
    const definitions = await client.listTools();
    console.log("Available tool definitions (serialized tokens, client-dependent delivery)", tokens(JSON.stringify(definitions.tools)));
    const warm = CallToolResultSchema.parse(await client.callTool({ name: nav, arguments: { action: "map" } }));
    assert.ok(!warm.isError, "Could not initialize local index");
    const outline = { action: "outline", path: bulkFile };
    const focus = { action: "compress", path: bigFile, focus: branchName };
    const oneDeclaration = nativeSearch(bulkFile, "-n", "accrue_tax");
    const allNames = nativeSearch(bulkFile, "--only-matching", "--replace", "$1", "^int (\\w+)\\(");
    assert.deepEqual(allNames.trim().split("\n"), names);
    const nativeBranch = nativeSearch(bigFile, "-n", "-F", "-C2", guard);

    await measure("Find the tax routine by partial name", bulkFile, oneDeclaration, async call => {
        const text = await call(nav, { ...outline, query: "accrue_tax" });
        assert.ok(text.includes(target));
    });
    await measure("Find the same tax routine using fast_grep", bulkFile, oneDeclaration, async call => {
        const text = await call(nav, { action: "fast_grep", path: bulkFile, query: "accrue_tax" });
        assert.ok(text.includes(target));
    });
    await measure("Discover tax routine, then recover its entire implementation", bulkFile,
        nativeSearch(bulkFile, "-n", "-A2", "accrue_tax"), async call => {
            const text = await call(nav, { ...outline, query: "accrue_tax" });
            const match = /\baccrue_tax_\d+\b/.exec(text);
            assert.equal(match?.[0], target);
            const answer = await call(code, { action: "compress", path: bulkFile, focus: match[0] });
            assert.ok(answer.includes(smallBody), "Incomplete function");
        });
    await measure("Enumerate every C function name", bulkFile, allNames, async call => {
        let offset = 0;
        /** @type {string | undefined} */
        let revision;
        /** @type {Set<string>} */
        const found = new Set();
        for (;;) {
            const text = await call(nav, offset ? { ...outline, offset, revision } : outline);
            for (const name of text.match(/\b(?:adjust_|accrue_tax_)\d+\b/g) ?? []) found.add(name);
            const next = /Next:\s*offset:\s*(\d+)(?: revision:"([0-9a-f]+)")?/i.exec(text);
            if (!next) break;
            assert.ok(Number(next[1]) > offset && Number(next[1]) <= names.length, "Invalid continuation");
            offset = Number(next[1]);
            revision = next[2];
        }
        assert.deepEqual(found, new Set(names), "Missing declarations");
    });
    await measure("Read the full implementation of the giant C function", bigFile, longFunction, async call => {
        const text = await call(code, focus);
        assert.ok(text.includes(longFunction), "Incomplete giant function");
    });
    await measure("Find the adjustment for one region within the giant C function", bigFile, nativeBranch, async call => {
        const text = await call(code, { ...focus, search_text: guard });
        const branch = text.indexOf(guard);
        assert.ok(branch >= 0 && text.slice(branch, branch + 110).includes("return cents + 670;"), "Missing branch answer");
    });
    await measure("Start at the region branch, then verify the entire function", bigFile, longFunction, async call => {
        let text = await call(code, { ...focus, search_text: guard });
        if (!text.includes(longFunction)) text = await call(code, focus);
        assert.ok(text.includes(longFunction), "Partial result counted as a complete audit");
    });
    await measure("Read a named real TypeScript function", tsFile, tsBody, async call => {
        const text = await call(code, { action: "compress", path: tsFile, focus: "openFileName" });
        assert.ok(text.includes(tsBody), "Incomplete TypeScript function");
    });
    await measure("Find a parsed name in a large generated C library", library,
        nativeSearch(library, "-n", "transform_0417"), async call => {
            const text = await call(nav, { action: "outline", path: library, query: "transform_0417" });
            assert.ok(text.includes("transform_0417"));
        });
    // A short negative answer is not a success when the target lies beyond the parser cap.
    const tail = CallToolResultSchema.parse(await client.callTool({ name: nav,
        arguments: { action: "outline", path: library, query: libraryNames.at(-1) } }));
    assert.ok(!tail.isError);
    const tailText = tail.content.map(part => part.type === "text" ? part.text : "").join("\n");
    console.log("Large C library coverage", { bytes: Buffer.byteLength(libraryBody), declarations: libraryNames.length,
        lastNameReturned: tailText.includes(libraryNames[libraryNames.length - 1]), incompleteCoverageDisclosed: /total unknown/i.test(tailText) });
    console.log("o200k_base tokens. raw_file is the full file. native_target is rg output or the exact source range. mcp_text includes every response header and receipt (random receipt IDs can vary by a few tokens).");
    console.log("call_json and result_json count serialized MCP tool arguments/name and full result separately. The latter already includes mcp_text.");
    console.log("replayed_tool_text models full tool-result replay once per later request, through final answer. Index warm-up, model prompts, schemas, caching and generated answers are outside these measurements.");
    console.table(rows);
    const start = rows.length;
    for (const sample of samples) {
        await measure(sample.file + " / " + sample.name, sample.file, sample.body, async call => {
            let text = await call(code, { action: "compress", path: sample.file, focus: sample.name });
            if (!text.includes(sample.body)) text = await call(code, { action: "read", path: sample.file });
            assert.ok(text.includes(sample.body), "Incomplete real function: " + sample.name);
        });
    }
    const real = rows.slice(start);
    console.log("Known whole-function lookups at", fixtureCommit, "on twelve evenly spaced eligible src/utils files, middle multiline named top-level function in each. Source equality checked, fallback reads counted.");
    console.table(real);
    const sum = (/** @type {Exclude<keyof Row, "task">} */ key) => real.reduce((n, row) => n + row[key], 0);
    const percentages = real.map(row => 100 * (1 - row.mcp_text / row.raw_file)).sort((a, b) => a - b);
    const mid = Math.floor(percentages.length / 2);
    console.log(JSON.stringify({
        files: real.length, raw_file: sum("raw_file"), native_target: sum("native_target"), mcp_text: sum("mcp_text"),
        medianPctVsFile: (percentages[mid] + percentages[Math.floor((real.length - 1) / 2)]) / 2,
        atLeast70PctVsFile: percentages.filter(value => value >= 70).length,
        atLeast80PctVsFile: percentages.filter(value => value >= 80).length,
    }));
} finally {
    await client.close();
    encoder.free();
    await fs.rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
}
