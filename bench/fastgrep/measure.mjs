import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const local = path.resolve(".nreki/fgv2");
const root = fs.readFileSync(path.join(local, "root.txt"), "utf8").trim();
const [name, repetitions = "30"] = process.argv.slice(2);
assert.match(name, /^[\w-]+$/);
const n = Number(repetitions);
assert(Number.isInteger(n) && n > 0);
const dist = name === "base" ? path.join(local, "reference/dist") : path.resolve("dist");
const rows = [];
const regex = { query: "handleFastGrep\\s*\\(", regex: true };
const summary = {};
async function sample(i) {
    const client = new Client({ name: "fgv2", version: "1" });
    const server = new StdioClientTransport({
        command: process.execPath, cwd: root, stderr: "pipe",
        args: ["--import", pathToFileURL(path.join(import.meta.dirname, "trace.mjs")).href, path.join(dist, "index.js")],
        env: { ...process.env, NREKI_SEMANTIC: "off", NREKI_NATIVE: "0", NREKI_PROJECT_ROOT: root },
    });
    let err = "";
    server.stderr.on("data", data => { err = (err + data).slice(-8000); });
    async function call(label, args) {
        err = "";
        const t = performance.now();
        const result = await client.callTool({ name: "nreki_navigate", arguments: { action: "fast_grep", ...args } });
        const total = performance.now() - t;
        const text = result.content[0].text;
        if (result.isError) throw Error(text.slice(0, 120));
        if (!label) return text;
        assert.match(text, /Semantic Fast Grep/);
        assert.doesNotMatch(text, /partial coverage/);
        for (let wait = 0; wait < 100 && !/FGTRACE .*?\n/.test(err); wait++)
            await new Promise(resolve => setTimeout(resolve, 2));
        const { read, scan, search, token } = JSON.parse(err.match(/FGTRACE (.*?)\n/)?.[1] ?? "null");
        assert(search > 0 && (!args.regex || (read > 0 && scan > 0)));
        rows.push({ label, total, read, scan: scan - read, otherSearch: search - scan, token,
            rest: total - search - token, chars: text.length });
        return text;
    }
    try {
        await client.connect(server);
        // First regex after reconciliation. No speculative regex, text or worker warm-up.
        for (let k = 0; k < 15; k++) {
            const text = await call(null, { query: "export", limit: 1 });
            if (text.includes("Semantic Fast Grep") && !text.includes("partial coverage")) break;
            assert(k < 14, "Index did not reconcile");
            await new Promise(resolve => setTimeout(resolve, 200));
        }
        const first = await call("cold", regex);
        if (i === 0) {
            for (let j = 0; j < n; j++) {
                assert.equal(await call("warm", regex), first);
                await call("literal", { query: "handleFastGrep" });
                await call("rare", { query: "fastGrepRegexOnFiles\\s*\\(", regex: true });
            }
        }
    } catch (e) {
        console.error(err.slice(-700));
        throw e;
    } finally { await client.close(); }
}
for (let i = 0; i < n; i++) {
    await sample(i);
    fs.writeFileSync(path.join(local, name + ".samples.json"), JSON.stringify(rows));
}
for (const label of new Set(rows.map(r => r.label))) {
    const group = rows.filter(r => r.label === label);
    const stats = summary[label] = { n: group.length };
    for (const key of Object.keys(group[0]).slice(1)) {
        const values = group.map(r => r[key]).sort((a,b) => a-b);
        stats[key] = [0.5, 0.95].map(p => +values[Math.ceil(p * values.length) - 1].toFixed(3));
    }
}
console.log(JSON.stringify(summary));
fs.writeFileSync(path.join(local, name + ".summary.json"), JSON.stringify(summary, null, 2) + "\n");
