// Replay the original arguments at the MCP boundary. The server is pinned to
// a disposable project. A path referring to a different root must stay rejected.
// --reference <checkout> selects the compiled server, never the project data.
// --legacy runs a separate comparison for servers before symbol_ranges.
// --g5 uses the rebased builds but keeps the original d8a4f5f project data.
import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { readCorpus } from "./extract.mjs";
import { builds } from "./candidate-builds.mjs";
import { isolatedEnv, reserveMachine } from "./candidate-session.mjs";
import { checkPower } from "./candidate-windows.mjs";

const local = fs.realpathSync(".nreki/fgv2");
const { values: { reference, legacy, g5 } } = parseArgs({ options: {
    reference: { type: "string" },
    legacy: { type: "boolean", default: false },
    g5: { type: "boolean", default: false },
} });
assert(!(g5 && reference), "--g5 selects its own reference");
const release = reserveMachine(local);
const build = g5 ? builds[legacy ? "base" : "phase1"].dir : (legacy ? "reference" : "phase1");
const base = path.resolve(reference ?? path.join(local, build), "dist/index.js");
const preload = new URL("./candidate-trace.mjs", import.meta.url).href;
assert(fs.existsSync(base), "Compile the reference checkout first");
assert.notEqual(fs.realpathSync(base), fs.realpathSync("dist/index.js"), "Reference is the candidate");
const corpus = readCorpus(local);
if (g5) assert.equal(corpus.length, 372, "Expected the complete G5 corpus");
const excluded = legacy ? corpus.filter(q => q.args.symbol_ranges === true) : [];
const queries = legacy ? corpus.filter(q => q.args.symbol_ranges !== true) : corpus;
assert(queries.length > 0, "No compatible requests to compare");
// The usage ledger affects the heartbeat appended by the router. Give both
// servers exactly the same path and empty history. Never move a user's tree.
const scratch = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), "fgv2-mcp-")));
const root = path.join(scratch, "work");
const expected = [];
const report = {};
function stats(rows) {
    const times = rows.map(r => r.ms).sort((a, b) => a - b);
    const pct = p => times.length ? +times[Math.ceil(times.length * p) - 1].toFixed(3) : null;
    return { count: times.length, p50: pct(0.5), p95: pct(0.95) };
}
function summarize(rows, origin) {
    return { calls: rows.length, excluded: excluded.filter(q => !origin || q.source === origin).length,
        mismatch: rows.filter(r => !r.equal).length,
        errors: rows.filter(r => r.error).length, partial: rows.filter(r => r.partial).length,
        regex: stats(rows.filter(r => r.regex && r.searched && !r.error)),
        literal: stats(rows.filter(r => !r.regex && r.searched && !r.error)) };
}
for (const mode of ["base", "final"]) {
    fs.mkdirSync(root);
    for (const dir of ["src", "tests", "scripts"]) {
        fs.cpSync(path.join(local, "reference", dir), path.join(root, dir), { recursive: true });
    }
    const entry = mode === "base" ? base : path.resolve("dist/index.js");
    checkPower();
    const client = new Client({ name: "fgv2-replay", version: "1.0" });
    const transport = new StdioClientTransport({
        cwd: root, command: process.execPath, args: ["--import", preload, entry], stderr: "ignore",
        env: { ...isolatedEnv(local, root), NREKI_NATIVE: "0" },
    });
    const rows = [];
    const grep = args => client.callTool({ name: "nreki_navigate", arguments: args });
    const checkIsolation = async () => {
        const response = await client.callTool({ name: "latency_control", arguments: { op: "ready" } });
        assert(!response.isError, "Cannot verify server isolation");
        const { semantic, networkAttempts, backend } = JSON.parse(response.content[0].text);
        assert.equal(semantic, "off");
        assert.equal(networkAttempts, 0);
        assert.equal(backend, "js-fallback");
        return { semantic, networkAttempts, backend };
    };
    let isolation;
    try {
        await client.connect(transport);
        await checkIsolation();
        for (let retry = 0; retry < 15; retry++) {
            const probe = await grep({ action: "fast_grep", query: "handleFastGrep", regex: true });
            if (probe.content[0].text.includes("Semantic Fast Grep")) {
                assert(probe.content[0].text.includes(":: handleFastGrep (L"), "TypeScript symbols missing");
                break;
            }
            assert(retry < 14, "Unable to warm up");
            await new Promise(resolve => setTimeout(resolve, 250));
        }
        for (const [i, { args, source }] of queries.entries()) {
            const start = performance.now();
            const response = await grep(args).catch(() => { throw Error("MCP exception at row " + (i + 1)); });
            const ms = performance.now() - start;
            const bytes = Buffer.from(JSON.stringify(response));
            if (mode === "base") expected.push(bytes);
            const text = response.content[0]?.text ?? "";
            rows.push({ source, ms, equal: bytes.equals(expected[i]), regex: args.regex === true,
                error: !!response.isError, partial: text.includes("partial coverage"),
                searched: /## Semantic Fast Grep|No matches found/.test(text) });
        }
        if (mode === "final") {
            const result = await grep({ action: "fast_grep", query: "fastGrepRegexOnFiles", symbol_ranges: true });
            assert.match(result.content[0].text, /\[L\d+-L\d+\]/, "Range was not routed");
        }
        isolation = await checkIsolation();
    } finally {
        await client.close();
    }
    // Archive this server's disposable state outside the next server's root.
    const saved = path.join(scratch, mode);
    assert(fs.realpathSync(root) === root && path.dirname(saved) === scratch && !fs.existsSync(saved));
    fs.renameSync(root, saved);
    report[mode] = { ...summarize(rows), ...isolation, bySource: {
        claude: summarize(rows.filter(r => r.source === "claude"), "claude"),
        codex: summarize(rows.filter(r => r.source === "codex"), "codex"),
    } };
    console.log(JSON.stringify(report[mode]));
    if (report[mode].mismatch || report[mode].partial) {
        console.error("Non-equivalent or partial row numbers", rows.flatMap((r, i) => !r.equal || r.partial ? [i + 1] : []));
        process.exitCode = 1;
    }
}
checkPower();
const file = (g5 ? "g5-" : "") + (legacy ? "mcp-corpus-legacy.json" : "mcp-corpus.json");
fs.writeFileSync(path.join(local, file), JSON.stringify(report, null, 2) + "\n");
release();
