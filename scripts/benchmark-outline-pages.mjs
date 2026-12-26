/**
 * Offline full-inventory regression. After npm run build:
 * node scripts/benchmark-outline-pages.mjs [--compact] [dist/index.js ...]
 * --compact also verifies the optional names-and-ranges view on supporting builds.
 * Each server gets a fresh copy of the same source corpus, closed after the run.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { get_encoding } from "tiktoken";
import { getFileSymbols } from "../dist/ast-navigator.js";
import { ASTParser } from "../dist/parser.js";

// Keep the audited inputs fixed when a server under test changes its own code.
const commit = "a58bdfa";
const repo = fileURLToPath(new URL("../", import.meta.url));
const files = [
    "src/handlers/navigate.ts", "src/engine.ts", "src/parser.ts", "src/kernel/nreki-kernel.ts",
    "src/semantic-edit.ts", "src/repo-map.ts", "src/database.ts", "src/compressor-foveal.ts",
    "src/init/mcp-register.ts", "src/memory-store.ts", "src/utils/safe-read.ts",
    "src/utils/file-filter.ts", "templates/hooks/nreki-enforcer.mjs",
];
const compactRequested = process.argv.includes("--compact");
const servers = process.argv.slice(2).filter(arg => arg !== "--compact").map(name => path.resolve(name));
if (!servers.length) servers.push(path.join(repo, "dist/index.js"));
const encoder = get_encoding("o200k_base");
const temporary = await fs.mkdtemp(path.join(os.tmpdir(), "nreki-outline-audit-"));
const corpus = path.join(temporary, "corpus");

async function prepareCorpus() {
    const gitText = (/** @type {string[]} */ args) => execFileSync("git", args, { cwd: repo, encoding: "utf8", windowsHide: true });
    const paths = gitText(["ls-tree", "-r", "-z", "--name-only", commit, "--", "src", "templates", "package.json", "tsconfig.json"]);
    for (const file of paths.split("\0").filter(Boolean)) {
        const target = path.join(corpus, file);
        await fs.mkdir(path.dirname(target), { recursive: true });
        // The original audit used a Windows CRLF checkout. All snapshot files here are text.
        await fs.writeFile(target, gitText(["show", commit + ":" + file]).replace(/\r?\n/g, "\r\n"));
    }
}

// Only count declaration rows. A name appearing in a signature or an expanded
// body would otherwise mask a missing declaration. v14 groups low-risk names.
/** @param {string} text @param {Set<string>} expected */
function listedNames(text, expected) {
    /** @type {string[]} */
    const found = [];
    let body = false;
    let lowRiskGroup = false;
    for (const line of text.split(/\r?\n/)) {
        if (/^```/.test(line)) { body = !body; continue; }
        if (body) continue;
        if (lowRiskGroup) {
            found.push(...line.split(", "));
            lowRiskGroup = false;
        } else if (/^--- \d+ LOW-risk symbols/.test(line)) {
            lowRiskGroup = true;
        } else {
            const detail = /^- \*\*[^*]+\*\* `([^`]+)`/.exec(line);
            if (detail) found.push(detail[1]);
            else if (expected.has(line)) found.push(line);
        }
    }
    return found;
}

/** @typedef {Map<string, { names: string[], ranges: string[] }>} Inventories */

/** @param {string} server @param {number} index @param {Inventories} inventories @param {boolean} compact */
async function measureServer(server, index, inventories, compact) {
    const view = compact ? "names-and-ranges" : "default";
    const cwd = path.join(temporary, `project-${index}-${view}`);
    await fs.cp(corpus, cwd, { recursive: true });
    const client = new Client({ name: "outline-inventory", version: "1" });
    try {
        await client.connect(new StdioClientTransport({ command: process.execPath, args: [server], cwd,
            env: { NREKI_PROJECT_ROOT: cwd, NREKI_TRUST_DIR: path.join(temporary, "trust"), NREKI_SEMANTIC: "off" }, stderr: "ignore" }));
        const call = async (/** @type {import("../src/utils/json.js").JsonObject} */ args) => {
            const result = CallToolResultSchema.parse(await client.callTool({ name: "nreki_navigate", arguments: args }));
            assert.ok(!result.isError, JSON.stringify(result.content).slice(0, 400));
            return result.content.map(part => { assert.equal(part.type, "text"); return part.text; }).join("\n");
        };
        await call({ action: "map" });
        let calls = 0, tokens = 0, replay = 0, bytes = 0, verifiedRows = 0;
        for (const [file, { names, ranges }] of inventories) {
            const expected = new Set(names);
            /** @type {string[]} */
            const found = [];
            /** @type {number[]} */
            const sizes = [];
            let offset = 0;
            /** @type {string | undefined} */
            let revision;
            for (;;) {
                const text = await call({ action: "outline", path: file, ...(offset ? { offset, revision } : {}), ...(compact ? { include_raw: false } : {}) });
                sizes.push(encoder.encode_ordinary(text).length);
                bytes += Buffer.byteLength(text);
                if (compact) {
                    assert.ok(text.includes("Inventory: names and line ranges."), "Build did not return a compact inventory");
                    found.push(...text.split(/\r?\n/).filter(line => /^\S.* L\d+-L\d+$/.test(line)));
                } else {
                    found.push(...listedNames(text, expected));
                }
                const next = /^Next: offset:(\d+)(?: revision:"([0-9a-f]+)")?/m.exec(text);
                if (!next) break;
                const value = Number(next[1]);
                assert.ok(value > offset && value < names.length, "Invalid continuation for " + file);
                offset = value;
                revision = next[2];
            }
            const reference = compact ? ranges : names;
            assert.deepEqual(found.sort(), [...reference].sort(), "Inventory differs for " + file);
            verifiedRows += found.length;
            calls += sizes.length;
            tokens += sizes.reduce((sum, size) => sum + size, 0);
            replay += sizes.reduce((sum, size, i) => sum + size * (sizes.length - i), 0);
        }
        return { server, view, files: inventories.size, verified_rows: verifiedRows, calls, text_bytes: bytes, tool_text: tokens,
            modeled_cumulative_tool_text: replay, modeled_repeat_only: replay - tokens };
    } finally {
        await client.close();
    }
}

const parser = new ASTParser();
try {
    await prepareCorpus();
    /** @type {Inventories} */
    const inventories = new Map();
    let symbolsTotal = 0, namesTokens = 0, rangeTokens = 0;
    for (const file of files) {
        const symbols = await getFileSymbols(path.join(corpus, file), parser, corpus);
        assert.ok(symbols.length && symbols.length < 2000, "Empty or capped reference inventory for " + file);
        const names = symbols.map(sym => sym.qualifiedName || sym.name);
        const ranges = symbols.map((sym, i) => `${names[i]} L${sym.startLine}-L${sym.endLine}`);
        inventories.set(file, { names, ranges });
        symbolsTotal += names.length;
        namesTokens += encoder.encode_ordinary([file, ...names].join("\n")).length;
        rangeTokens += encoder.encode_ordinary([file, ...ranges].join("\n")).length;
    }
    // Fingerprint the v14.0.0 declaration names and both line endpoints on the fixed source.
    // A change shared by the reference parser and the MCP server must not silently drop rows.
    const snapshot = [...inventories].map(([file, { ranges }]) => [file, [...ranges].sort()]);
    assert.equal(createHash("sha256").update(JSON.stringify(snapshot)).digest("hex"),
        "52ad4e332eab081192910d3ff25754b43317496b181ce1a70a307e572c97264e", "v14.0.0 reference inventory changed");
    console.log("13 fixed source files at " + commit + ". All parsed declaration names checked with multiplicity; independent tasks with a warm local index.");
    console.log("Reference text for a name-only inventory and one with line ranges (offline rendering, no MCP annotations):",
        { symbols: symbolsTotal, names: namesTokens, namesAndRanges: rangeTokens });
    console.log("o200k_base counts MCP text. Cumulative assumes one sequential model call per page and includes first delivery; repeat-only subtracts it. No model usage or price measured.");
    for (const [index, server] of servers.entries()) {
        console.log(JSON.stringify(await measureServer(server, index, inventories, false)));
        if (compactRequested) console.log(JSON.stringify(await measureServer(server, index, inventories, true)));
    }
} finally {
    parser.shutdown();
    encoder.free();
    await fs.rm(temporary, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
