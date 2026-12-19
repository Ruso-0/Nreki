// Replay the original arguments at the MCP boundary. The server is pinned to
// a disposable project. A path referring to a different root must stay rejected.
import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const local = path.resolve(".nreki/fgv2");
// The usage ledger affects the heartbeat appended by the router. Give both
// servers exactly the same path and empty history. Never move a user's tree.
const scratch = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), "fgv2-mcp-")));
const root = path.join(scratch, "work");
const queries = fs.readFileSync(path.join(local, "queries.jsonl"), "utf8").trimEnd().split("\n").map(line => JSON.parse(line));
const expected = [];
const report = {};
function stats(rows) {
    const times = rows.map(r => r.ms).sort((a, b) => a - b);
    const pct = p => +times[Math.ceil(times.length * p) - 1]?.toFixed(3);
    return { count: times.length, p50: pct(0.5), p95: pct(0.95) };
}
for (const mode of ["base", "final"]) {
    fs.mkdirSync(root);
    for (const dir of ["src", "tests", "scripts"]) {
        fs.cpSync(path.join(local, "reference", dir), path.join(root, dir), { recursive: true });
    }
    const entry = path.resolve(mode === "base" ? path.join(local, "reference") : ".", "dist/index.js");
    const client = new Client({ name: "fgv2-replay", version: "1.0" });
    const transport = new StdioClientTransport({
        cwd: root, command: process.execPath, args: [entry], stderr: "ignore",
        env: { ...process.env, NREKI_PROJECT_ROOT: root, NREKI_NATIVE: "0", NREKI_SEMANTIC: "off" },
    });
    const rows = [];
    const grep = args => client.callTool({ name: "nreki_navigate", arguments: args });
    try {
        await client.connect(transport);
        for (let retry = 0; retry < 15; retry++) {
            const probe = await grep({ action: "fast_grep", query: "handleFastGrep", regex: true });
            if (probe.content[0].text.includes("Semantic Fast Grep")) {
                assert(probe.content[0].text.includes(":: handleFastGrep (L"), "TypeScript symbols missing");
                break;
            }
            assert(retry < 14, "Unable to warm up");
            await new Promise(resolve => setTimeout(resolve, 250));
        }
        for (const [i, args] of queries.entries()) {
            const start = performance.now();
            const response = await grep(args).catch(() => { throw Error("MCP exception at row " + (i + 1)); });
            const ms = performance.now() - start;
            const bytes = Buffer.from(JSON.stringify(response));
            if (mode === "base") expected.push(bytes);
            const text = response.content[0]?.text ?? "";
            rows.push({ ms, equal: bytes.equals(expected[i]), regex: args.regex === true,
                error: !!response.isError, partial: text.includes("partial coverage"),
                searched: /## Semantic Fast Grep|No matches found/.test(text) });
        }
        if (mode === "final") {
            const result = await grep({ action: "fast_grep", query: "fastGrepRegexOnFiles", symbol_ranges: true });
            assert.match(result.content[0].text, /\[L\d+-L\d+\]/, "Range was not routed");
        }
    } finally {
        await client.close();
    }
    // Archive this server's disposable state outside the next server's root.
    const saved = path.join(scratch, mode);
    assert(fs.realpathSync(root) === root && path.dirname(saved) === scratch && !fs.existsSync(saved));
    fs.renameSync(root, saved);
    const count = key => rows.filter(r => r[key]).length;
    const mismatch = rows.filter(r => !r.equal).length;
    report[mode] = { calls: rows.length, mismatch, errors: count("error"), partial: count("partial"),
        regex: stats(rows.filter(r => r.regex && r.searched && !r.error)),
        literal: stats(rows.filter(r => !r.regex && r.searched && !r.error)) };
    console.log(JSON.stringify(report[mode]));
    if (mismatch || count("partial")) {
        console.error("Non-equivalent or partial row numbers", rows.flatMap((r, i) => !r.equal || r.partial ? [i + 1] : []));
        process.exitCode = 1;
    }
}
fs.writeFileSync(path.join(local, "mcp-corpus.json"), JSON.stringify(report, null, 2) + "\n");
