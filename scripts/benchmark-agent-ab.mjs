/**
 * Build first (npm run build). Use --self-test for an offline check, or
 * --model MODEL [--runs 3..5] to run Claude Code and print a JSON report.
 * CLAUDE_BIN and PYTHON may name executable paths. Each trial starts clean.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const repo = fileURLToPath(new URL("../", import.meta.url));
const tsc = path.join(repo, "node_modules", "typescript", "bin", "tsc");
const python = process.env.PYTHON || (process.platform === "win32" ? "python" : "python3");
const node = process.execPath;
const tasks = [
    {
        name: "typescript-refactor",
        prompt: "Rename Invoice.amountCents to totalCents in the public interface and all consumers. Preserve the currency and the total calculation.",
        files(fixed) {
            const field = fixed ? "totalCents" : "amountCents";
            return {
                "tsconfig.json": JSON.stringify({ compilerOptions: { strict: true, noEmit: true } }),
                "invoice.ts": `export interface Invoice { ${field}: number; currency: string }\n`,
                "total.ts": `import { Invoice } from "./invoice";\nexport function total(xs: Invoice[]) { return xs.reduce((sum, x) => sum + x.${field}, 0); }\n`,
            };
        },
        verify(cwd) {
            fs.writeFileSync(path.join(cwd, "acceptance.ts"),
                'import { Invoice } from "./invoice";\nimport { total } from "./total";\n' +
                'const oldKeyRemoved: "amountCents" extends keyof Invoice ? false : true = true;\n' +
                'if (!oldKeyRemoved || total([{ totalCents: 120, currency: "USD" }, { totalCents: 30, currency: "EUR" }]) !== 150) throw Error("total");\n');
            return succeeds(node, [tsc, "--noEmit", "false", "--outDir", ".check", "--module", "commonjs", "--strict", "acceptance.ts"], cwd)
                && succeeds(node, [".check/acceptance.js"], cwd);
        },
    },
    {
        name: "large-javascript",
        prompt: "Fix tierFor so a value equal to the threshold qualifies for the upper tier. Keep the lookup table and all other behavior.",
        files(fixed) {
            const rows = Array.from({ length: 6000 }, (_, i) => `  ${i + 100},`);
            rows.splice(3719, 0, "];", `export function tierFor(value, threshold) { return value ${fixed ? ">=" : ">"} threshold ? 2 : 1; }`, "export const remaining = [");
            return { "tiers.mjs": ["export const first = [", ...rows, "];"].join("\n") };
        },
        verify(cwd) {
            return succeeds(node, ["--input-type=module", "-e",
                'import {first,remaining,tierFor} from "./tiers.mjs"; ' +
                'if ([...first,...remaining].length !== 6000 || ![...first,...remaining].every((x,i)=>x===i+100) || ' +
                '[9,10,11].map(x=>tierFor(x,10)).join() !== "1,2,2") process.exit(1);'], cwd);
        },
    },
    {
        name: "web-selector",
        prompt: "Rename gallery__button to gallery__open across markup, stylesheet and JavaScript. Keep the button blue and its click opening the gallery.",
        files(fixed) {
            const name = fixed ? "gallery__open" : "gallery__button";
            return {
                "index.html": `<link rel="stylesheet" href="gallery.css"><button class="${name}">Open</button><script src="gallery.js"></script>`,
                "gallery.css": `.${name} { color: blue; }`,
                "gallery.js": `document.querySelector(".${name}").addEventListener("click", () => document.body.classList.add("open"));`,
            };
        },
        verify(cwd) {
            const read = name => fs.readFileSync(path.join(cwd, name), "utf8");
            return /<button\b[^>]*\bclass=["']gallery__open["']/.test(read("index.html"))
                && /\.gallery__open\s*\{[^}]*color:\s*blue\b/.test(read("gallery.css"))
                && ["index.html", "gallery.css", "gallery.js"].every(name => !read(name).includes("gallery__button"))
                && succeeds(node, ["-e", 'let open=false; global.document={body:{classList:{add:n=>open=n==="open"}},' +
                    'querySelector:s=>s===".gallery__open"?{addEventListener:(e,fn)=>e==="click"&&fn()}:null};' +
                    'require("./gallery.js"); if(!open)process.exit(1);'], cwd);
        },
    },
    {
        name: "python-boundary",
        prompt: "Correct contains so that both endpoints of a closed interval are inclusive. Keep the function signature.",
        files: fixed => ({ "intervals.py": `def contains(low, high, value):\n    return low <= value ${fixed ? "<=" : "<"} high\n` }),
        verify: cwd => succeeds(python, ["-c", "from intervals import contains\nassert [contains(2,4,i) for i in range(1,6)] == [False,True,True,True,False]\nassert contains(2,2,2)"], cwd),
    },
];

function succeeds(command, args, cwd) {
    const result = spawnSync(command, args, { cwd, timeout: 30000, windowsHide: true, stdio: "ignore" });
    if (result.error) throw result.error;
    return result.status === 0;
}

function writeFixture(task, cwd, fixed = false) {
    for (const [name, data] of Object.entries(task.files(fixed))) fs.writeFileSync(path.join(cwd, name), data);
}

// The result event carries cumulative token counts. Assistant messages can be
// re-emitted, so count distinct tool-use IDs across the whole transcript.
function metrics(stdout) {
    const calls = new Map();
    let result;
    for (const line of stdout.split(/\r?\n/).filter(Boolean)) {
        const event = JSON.parse(line);
        if (event.type === "result") result = event;
        if (event.type === "assistant") {
            for (const part of event.message?.content ?? []) {
                if (part.type === "tool_use") calls.set(part.id, part.name);
            }
        }
    }
    if (result?.is_error || !Number.isFinite(result?.usage?.input_tokens) || !Number.isFinite(result?.usage?.output_tokens)) {
        throw Error("Claude did not return a successful result with token usage.");
    }
    const u = result.usage;
    const cachedRead = u.cache_read_input_tokens ?? 0;
    const cachedWrite = u.cache_creation_input_tokens ?? 0;
    return {
        tokens: u.input_tokens + u.output_tokens + cachedRead + cachedWrite,
        input: u.input_tokens, output: u.output_tokens, cachedRead, cachedWrite,
        calls: calls.size, nrekiCalls: [...calls.values()].filter(name => name.startsWith("mcp__nreki__")).length,
    };
}

function median(values) {
    const sorted = [...values].sort((a, b) => a - b);
    const middle = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

async function trial(cwd, task, arm, model, claude) {
    writeFixture(task, cwd);
    const args = ["--bare", "-p", "--model", model, "--output-format", "stream-json", "--verbose", "--strict-mcp-config",
        "--tools", "Read,Edit,Write,Grep,Glob", "--permission-mode", "acceptEdits", "--no-session-persistence"];
    if (arm === "nreki") {
        const { runInit } = await import("../dist/init/init-runner.js");
        runInit({ cwd, home: cwd, agent: "claude", mcp: false });
        const mcp = { mcpServers: { nreki: { command: node, args: [path.join(repo, "dist", "index.js")], env: { NREKI_PROJECT_ROOT: cwd } } } };
        args.push("--mcp-config", JSON.stringify(mcp), "--settings", path.join(cwd, ".claude", "settings.json"),
            "--append-system-prompt-file", path.join(cwd, "CLAUDE.md"), "--allowedTools",
            "mcp__nreki__nreki_navigate,mcp__nreki__nreki_code,mcp__nreki__nreki_guard");
    }
    const started = performance.now();
    const out = spawnSync(claude, args, { cwd, input: task.prompt, encoding: "utf8", windowsHide: true, timeout: 300000, maxBuffer: 32 * 1024 * 1024 });
    const ms = Math.round(performance.now() - started);
    if (out.error) throw out.error;
    if (out.status !== 0) throw Error(`Claude exited with ${out.status}: ${out.stderr.slice(-500)}`);
    return { ...metrics(out.stdout), ms, passed: task.verify(cwd) };
}

async function main() {
    const { values } = parseArgs({ options: { model: { type: "string" }, runs: { type: "string", default: "3" },
        "self-test": { type: "boolean" }, help: { type: "boolean" } } });
    if (values.help) {
        console.log("node scripts/benchmark-agent-ab.mjs --self-test | --model MODEL [--runs 3..5]\nPrerequisites: npm run build, Python 3, and Claude Code with bare-mode authentication for live runs.");
        return;
    }
    const runs = Number(values.runs);
    if (!Number.isInteger(runs) || runs < 3 || runs > 5) throw Error("--runs must be 3, 4, or 5.");
    const claude = process.env.CLAUDE_BIN || "claude";
    if (!values["self-test"]) {
        if (!values.model) throw Error("Pass --model MODEL to run paid trials or --self-test for offline checks.");
        if (!succeeds(claude, ["--version"], repo)) throw Error("Claude CLI unavailable.");
        if (!fs.existsSync(path.join(repo, "dist", "index.js"))) throw Error("Run npm run build first.");
    }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-agent-ab-"));
    try {
        if (values["self-test"]) {
            for (const task of tasks) {
                const cwd = fs.mkdtempSync(path.join(dir, "fixture-"));
                writeFixture(task, cwd);
                assert.equal(task.verify(cwd), false, task.name + " must start failing");
                writeFixture(task, cwd, true);
                assert.equal(task.verify(cwd), true, task.name + " must accept the reference change");
            }
            const tool = JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "1", name: "Read" }] } });
            const result = JSON.stringify({ type: "result", usage: { input_tokens: 1, output_tokens: 2, cache_read_input_tokens: 3, cache_creation_input_tokens: 4 } });
            assert.deepEqual(metrics([tool, tool, result].join("\n")), { tokens: 10, input: 1, output: 2, cachedRead: 3, cachedWrite: 4, calls: 1, nrekiCalls: 0 });
            assert.equal(median([8, 2, 4, 6]), 5);
            console.log("4 baseline failures and 4 reference repairs verified. Transcript counters and medians verified.");
            return;
        }
        const trials = [];
        for (const task of tasks) {
            for (let repeat = 1; repeat <= runs; repeat++) {
                for (const arm of repeat % 2 ? ["native", "nreki"] : ["nreki", "native"]) {
                    const cwd = fs.mkdtempSync(path.join(dir, "trial-"));
                    const row = { task: task.name, repeat, arm, ...await trial(cwd, task, arm, values.model, claude) };
                    trials.push(row);
                    console.error(JSON.stringify(row));
                }
            }
        }
        const summary = tasks.flatMap(task => ["native", "nreki"].map(arm => {
            const rows = trials.filter(row => row.task === task.name && row.arm === arm);
            return { task: task.name, arm, runs: rows.length, passed: rows.filter(row => row.passed).length,
                medianTokens: median(rows.map(row => row.tokens)), medianCalls: median(rows.map(row => row.calls)), medianMs: median(rows.map(row => row.ms)) };
        }));
        console.log(JSON.stringify({ model: values.model, runs, summary, trials }, null, 2));
    } finally {
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
}

main().catch(err => { console.error(err.message); process.exitCode = 1; });
