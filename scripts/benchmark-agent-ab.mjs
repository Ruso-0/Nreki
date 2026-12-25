/**
 * Build first (npm run build). Use --self-test for an offline check, or
 * --model MODEL [--runs 3..5] to run Claude Code and print a JSON report.
 * Use --task c-export for static source inspection, optionally adding
 * --reference-build PATH for a three-arm comparison with another built package.
 * --batch-probe checks the local multi-file workflow against a native control.
 * CLAUDE_BIN and PYTHON may name executable paths. Each trial starts clean.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { z } from "zod";

/** @typedef {{ name: string, prompt: string, files: (fixed: boolean) => Record<string, string>, verify: (cwd: string) => boolean }} Task */
/** @typedef {"native" | "nreki" | "reference"} Arm */
/** @typedef {ReturnType<typeof describeBuild>} Build */
/** @typedef {ReturnType<typeof metrics> & { ms: number, passed: boolean }} Trial */

// What is read of the stream-json events of Claude Code. A part of another shape counts as absent: one odd event must not
// lose a paid session.
/** @template {z.ZodType} Type @param {Type} type */
const lax = (type) => type.optional().catch(undefined);
const Part = lax(z.object({
    type: lax(z.string()), id: lax(z.string()), name: lax(z.string()), input: lax(z.record(z.string(), z.json())),
    is_error: lax(z.json()), tool_use_id: lax(z.string()),
    content: lax(z.union([z.string(), z.array(lax(z.object({ text: lax(z.string()) })))])),
}));
const Event = lax(z.object({
    type: lax(z.string()), subtype: lax(z.string()), hook_event: lax(z.string()), hook_id: lax(z.string()),
    mcp_servers: lax(z.array(lax(z.object({ name: lax(z.string()), status: lax(z.string()) })))),
    message: lax(z.object({ id: lax(z.string()), content: lax(z.array(Part)) })),
    is_error: lax(z.json()), num_turns: lax(z.number()), total_cost_usd: lax(z.number()),
    usage: lax(z.object({ input_tokens: lax(z.number()), output_tokens: lax(z.number()),
        cache_read_input_tokens: lax(z.number()), cache_creation_input_tokens: lax(z.number()) })),
}));
/** @typedef {{ id: string, name: string, input: Record<string, import("../src/utils/json.js").Json> | undefined }} ToolUse */
const Answer = z.object({ adjustment: z.number(), line: z.number() });
const McpConfig = z.object({ mcpServers: z.record(z.string(), z.object({ args: z.array(z.string()), env: z.record(z.string(), z.string()) })) });
const Settings = z.object({ hooks: z.object({ PreToolUse: z.array(z.json()) }) });

const repo = fileURLToPath(new URL("../", import.meta.url));
const tsc = path.join(repo, "node_modules", "typescript", "bin", "tsc");
const python = process.env.PYTHON || (process.platform === "win32" ? "python" : "python3");
const node = process.execPath;
/** @type {Task[]} */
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
            const rows = Array.from({ length: 6000 }, (/** @type {undefined} */ _, i) => `  ${i + 100},`);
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
            const read = (/** @type {string} */ name) => fs.readFileSync(path.join(cwd, name), "utf8");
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

// Synthetic C export inspected as text. No compiler or native module is involved.
// Keep this trial opt-in so existing commands launch the same number of model sessions.
/** @type {string[]} */
const exportLines = [];
for (let k = 0; k < 48; k++) {
    const name = k === 32 ? "quote_invoice" : `quote_table_${k}`;
    exportLines.push(`int ${name}(int cents, int region) {`);
    for (let region = 0; region < 256; region++) {
        exportLines.push(`    if ( region == ${region} )`, `        return cents + ${k * 257 + region};`);
    }
    exportLines.push("    return cents;", "}", "");
}
const exportSource = exportLines.join("\n");
const adjustment = 32 * 257 + 217;
const returnLine = exportLines.indexOf(`        return cents + ${adjustment};`) + 1;
/** @type {Task} */
const exportTask = {
    name: "c-export",
    prompt: 'Inspect pricing.c without changing it. In quote_invoice, how much is added to cents for region 217? Write answer.json with two numbers, "adjustment" and "line", the 1-based line of the return statement.',
    files(fixed) {
        return { "pricing.c": exportSource, ...(fixed ? { "answer.json": JSON.stringify({ adjustment, line: returnLine }) } : {}) };
    },
    verify(cwd) {
        try {
            const answer = Answer.parse(JSON.parse(fs.readFileSync(path.join(cwd, "answer.json"), "utf8").replace(/^\uFEFF/, "")));
            return answer.adjustment === adjustment && answer.line === returnLine
                && fs.readFileSync(path.join(cwd, "pricing.c"), "utf8") === exportSource;
        } catch { return false; }
    },
};

/** @param {string} command @param {string[]} args @param {string} cwd */
function succeeds(command, args, cwd) {
    const result = spawnSync(command, args, { cwd, timeout: 30000, windowsHide: true, stdio: "ignore" });
    if (result.error) throw result.error;
    return result.status === 0;
}

/** @param {Task} task @param {string} cwd */
function writeFixture(task, cwd, fixed = false) {
    for (const [name, data] of Object.entries(task.files(fixed))) fs.writeFileSync(path.join(cwd, name), data);
}

// The result event carries cumulative token counts. Assistant messages can be
// re-emitted, so count distinct tool-use IDs across the whole transcript.
/** @param {string} stdout */
function metrics(stdout) {
    /** @type {Map<string, ToolUse>} */
    const calls = new Map();
    /** @type {Set<string>} */
    const requestIds = new Set();
    /** @type {Set<string>} */
    const preHooks = new Set();
    /** @type {Set<string>} */
    const excerptResults = new Set();
    /** @type {Set<string>} */
    const multiFileResults = new Set();
    /** @type {boolean | null} */
    let mcpConnected = null;
    /** @type {z.infer<typeof Event> | undefined} */
    let result;
    for (const line of stdout.split(/\r?\n/).filter(Boolean)) {
        const event = Event.parse(JSON.parse(line));
        if (!event) continue;
        if (event.type === "result") result = event;
        if (event.type === "system" && event.subtype === "init" && event.mcp_servers) {
            mcpConnected = event.mcp_servers.some(server => server?.name === "nreki" && server.status === "connected");
        }
        if (event.subtype === "hook_response" && event.hook_event === "PreToolUse" && event.hook_id) preHooks.add(event.hook_id);
        if (event.type === "user" && Array.isArray(event.message?.content)) {
            for (const part of event.message.content) {
                if (part?.type !== "tool_result" || part.is_error || !part.tool_use_id) continue;
                const text = Array.isArray(part.content) ? part.content.map(item => item?.text ?? "").join("\n") : part.content;
                const written = typeof text === "string" && /^\[OK\] (\d+) files modified:/m.exec(text);
                if (written && Number(written[1]) >= 2) multiFileResults.add(part.tool_use_id);
                if (typeof text === "string" && /^(?:context: [^\n]+, source excerpts for |\/\/ excerpts for )/m.test(text)) {
                    excerptResults.add(part.tool_use_id);
                }
            }
        }
        if (event.type === "assistant") {
            if (event.message?.id) requestIds.add(event.message.id);
            for (const part of event.message?.content ?? []) {
                if (part?.type === "tool_use" && part.id) calls.set(part.id, { id: part.id, name: part.name ?? "", input: part.input });
            }
        }
    }
    const u = result?.usage;
    if (!result || result.is_error || u?.input_tokens === undefined || u.output_tokens === undefined) {
        throw Error("Claude did not return a successful result with token usage.");
    }
    const cachedRead = u.cache_read_input_tokens ?? 0;
    const cachedWrite = u.cache_creation_input_tokens ?? 0;
    const nrekiCalls = [...calls.values()].filter(part => part.name.startsWith("mcp__nreki__"));
    /** @type {Record<string, number>} */
    const actions = { context: 0, outline: 0, outlineInventory: 0, compress: 0, compressSearchText: 0 };
    for (const { name, input } of nrekiCalls) {
        const action = String(input?.action ?? "(unspecified)");
        actions[action] = (Object.hasOwn(actions, action) ? actions[action] : 0) + 1;
        if (name.endsWith("__nreki_navigate") && action === "outline" && input?.include_raw === false) {
            actions.outlineInventory = (actions.outlineInventory ?? 0) + 1;
        }
        if (name.endsWith("__nreki_code") && action === "compress" && typeof input?.search_text === "string" && input.search_text.trim()) {
            actions.compressSearchText = (actions.compressSearchText ?? 0) + 1;
        }
    }
    return {
        tokens: u.input_tokens + u.output_tokens + cachedRead + cachedWrite,
        input: u.input_tokens, output: u.output_tokens, cachedRead, cachedWrite,
        calls: calls.size, nrekiCalls: nrekiCalls.length, actions, requests: requestIds.size, requestIds: [...requestIds],
        mcpConnected, preToolHookResponses: preHooks.size,
        acceptedMultiFileBatches: nrekiCalls.filter(call => call.name.endsWith("__nreki_code")
            && call.input?.action === "batch_edit" && multiFileResults.has(call.id)).length,
        contextExcerptResults: nrekiCalls.filter(call => call.name.endsWith("__nreki_navigate")
            && call.input?.action === "context" && excerptResults.has(call.id)).length,
        turns: result.num_turns !== undefined && Number.isSafeInteger(result.num_turns) && result.num_turns >= 0 ? result.num_turns : null,
        reportedUsd: result.total_cost_usd !== undefined && result.total_cost_usd >= 0 ? result.total_cost_usd : null,
    };
}

/** @param {number[]} values */
function median(values) {
    const sorted = [...values].sort((a, b) => a - b);
    const middle = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

// Attribute the usage of all completed attempts to the solutions that pass the verifier.
/** @param {Trial[]} rows */
function summarizeTrials(rows) {
    const passed = rows.filter(row => row.passed).length;
    const totalTokens = rows.reduce((sum, row) => sum + row.tokens, 0);
    const usdAvailable = rows.every(row => row.reportedUsd !== null);
    return {
        runs: rows.length, passed,
        medianTokens: median(rows.map(row => row.tokens)),
        medianCalls: median(rows.map(row => row.calls)),
        medianRequests: median(rows.map(row => row.requests)),
        medianTurns: rows.every(row => row.turns !== null) ? median(rows.map(row => row.turns ?? 0)) : null,
        medianMs: median(rows.map(row => row.ms)),
        tokensPerVerifiedSolution: passed ? totalTokens / passed : null,
        reportedUsdPerVerifiedSolution: passed && usdAvailable ? rows.reduce((sum, row) => sum + (row.reportedUsd ?? 0), 0) / passed : null,
    };
}

/** @param {string} root */
function describeBuild(root) {
    root = fs.realpathSync(root);
    for (const file of ["package.json", "dist/index.js", "dist/init/init-runner.js", "templates/CLAUDE.md", "templates/hooks/nreki-enforcer.mjs"]) {
        if (!fs.statSync(path.join(root, file), { throwIfNoEntry: false })?.isFile()) throw Error(`Missing ${file} in built package ${root}`);
    }
    // The same version number can label different worktrees. Identify the JS that runs and the installation templates.
    const hash = createHash("sha256");
    for (const dir of ["dist", "templates"]) {
        const files = fs.readdirSync(path.join(root, dir), { recursive: true, withFileTypes: true })
            .filter(entry => entry.isFile() && (dir === "templates" || entry.name.endsWith(".js")))
            .map(entry => path.relative(root, path.join(entry.parentPath, entry.name)).split(path.sep).join("/")).sort();
        for (const file of files) {
            const contents = createHash("sha256").update(fs.readFileSync(path.join(root, file))).digest("hex");
            hash.update(file + "\0" + contents + "\n");
        }
    }
    return { root, version: z.object({ version: z.string() }).parse(JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"))).version, distJsAndTemplatesSha256: hash.digest("hex") };
}

/** @param {number} repeat @param {boolean} threeArms @returns {Arm[]} */
function armOrder(repeat, threeArms) {
    if (!threeArms) return repeat % 2 ? ["native", "nreki"] : ["nreki", "native"];
    // Latin square for rounds 1–3; next three use its reversed square.
    /** @type {Arm[]} */
    const arms = repeat <= 3 ? ["native", "reference", "nreki"] : ["nreki", "reference", "native"];
    const offset = (repeat - 1) % 3;
    return [...arms.slice(offset), ...arms.slice(0, offset)];
}

/** @param {string} file @returns {Promise<typeof import("../src/init/init-runner.js")>} */
const initRunnerAt = file => import(pathToFileURL(file).href);

/** @param {string} cwd @param {string} model @param {string | undefined} build @param {boolean} useHooks */
async function trialArgs(cwd, model, build, useHooks, batchProbe = false) {
    const args = ["-p", "--model", model, "--output-format", "stream-json", "--verbose", "--strict-mcp-config",
        "--tools", useHooks ? "Read,Edit,Write,Grep,Glob,ToolSearch" : "Read,Edit,Write,Grep,Glob", "--permission-mode", "acceptEdits", "--no-session-persistence"];
    // --bare skips hooks. Both arms must use the same settings sources.
    if (useHooks) args.push("--setting-sources", "project,local", "--include-hook-events");
    else args.push("--bare");
    if (!build) {
        args.push("--mcp-config", JSON.stringify({ mcpServers: {} }));
        return args;
    }
    const { runInit } = await initRunnerAt(path.join(build, "dist/init/init-runner.js"));
    runInit({ cwd, home: cwd, agent: "claude", mcp: false, voyage: false });
    /** @type {Record<string, string>} */
    const env = { NREKI_PROJECT_ROOT: cwd, NREKI_SEMANTIC: "off", NREKI_TRUST_DIR: cwd + "-trust" };
    if (batchProbe) env.NREKI_NATIVE_PREFLIGHT = "1";
    const mcp = { mcpServers: { nreki: { command: node, args: [path.join(build, "dist/index.js")], env } } };
    args.push("--mcp-config", JSON.stringify(mcp), "--allowedTools", "mcp__nreki__nreki_navigate,mcp__nreki__nreki_code,mcp__nreki__nreki_guard");
    if (!useHooks) args.push("--settings", path.join(cwd, ".claude/settings.json"), "--append-system-prompt-file", path.join(cwd, "CLAUDE.md"));
    return args;
}

/** @param {string} cwd */
function trialEnv(cwd) {
    // Project hooks can defer to a registered user hook even when the CLI ignores user settings.
    // Keep the CLI's user directory, hook state and MCP trust database private to this trial.
    const env = { ...process.env };
    for (const key of Object.keys(env)) {
        if (/^NREKI_|^CLAUDE_CONFIG_DIR$|^CLAUDE_PROJECT_DIR$|^CLAUDE_CODE_SIMPLE$/i.test(key)) delete env[key];
    }
    return { ...env, CLAUDE_CONFIG_DIR: cwd + "-config", NREKI_TRUST_DIR: cwd + "-trust" };
}

/** @param {string} cwd @param {Task} task @param {string | undefined} build @param {string} model @param {string} claude @param {boolean} useHooks @param {boolean} batchProbe */
async function trial(cwd, task, build, model, claude, useHooks, batchProbe) {
    writeFixture(task, cwd);
    const args = await trialArgs(cwd, model, build, useHooks, batchProbe);
    const input = batchProbe && build ? task.prompt +
        ' Use nreki_navigate action "prepare_refactor" on Invoice before editing. Use nreki_code action "batch_edit" for the interface and its callers together.' : task.prompt;
    const started = performance.now();
    const out = spawnSync(claude, args, { cwd, env: useHooks ? trialEnv(cwd) : process.env, input, encoding: "utf8", windowsHide: true, timeout: 300000, maxBuffer: 32 * 1024 * 1024 });
    const ms = Math.round(performance.now() - started);
    if (out.error) throw out.error;
    if (out.status !== 0) throw Error(`Claude exited with ${out.status}: ${out.stderr.slice(-500)}`);
    const counts = metrics(out.stdout);
    if (useHooks && (!counts.requests || counts.mcpConnected !== Boolean(build) || (build && !counts.preToolHookResponses))) {
        throw Error(`Incomplete hook telemetry: ${JSON.stringify({ build, requests: counts.requests, mcpConnected: counts.mcpConnected, preToolHookResponses: counts.preToolHookResponses })}`);
    }
    return { ...counts, ms, passed: task.verify(cwd) };
}

async function main() {
    const { values } = parseArgs({ options: { model: { type: "string" }, runs: { type: "string" }, task: { type: "string" },
        "batch-probe": { type: "boolean" },
        "reference-build": { type: "string" }, "self-test": { type: "boolean" }, help: { type: "boolean" } } });
    if (values.help) {
        console.log("--batch-probe [--runs 1..5] uses isolated project hooks and an explicit batch_edit instruction in the NREKI arm of typescript-refactor. Default one pair. Use --self-test to check offline, or --model MODEL for paid sessions.");
        console.log("node scripts/benchmark-agent-ab.mjs --self-test | --model MODEL [--runs 3..5] [--task NAME] [--reference-build PATH]\nDefault: two arms, four coding tasks, bare-mode authentication. For the optional c-export task, --reference-build PATH compares native, the supplied installed/built NREKI package, and the local build with project hooks; 3–5 rounds launch 9–15 model sessions. This mode uses a clean Claude configuration directory and needs authentication available there (e.g. ANTHROPIC_API_KEY). --self-test --reference-build PATH checks both installations offline. Live runs require a local build and Claude Code. The Python task requires Python 3.");
        return;
    }
    const batchProbe = values["batch-probe"] === true;
    const runs = Number(values.runs ?? (batchProbe ? 1 : 3));
    const reference = values["reference-build"];
    const threeArms = reference !== undefined;
    if (batchProbe && (threeArms || (values.task && values.task !== "typescript-refactor"))) {
        throw Error("--batch-probe only supports typescript-refactor and the local build.");
    }
    if (threeArms && (!reference.trim() || (values.task && values.task !== exportTask.name))) {
        throw Error("--reference-build requires a built package path and is only available for c-export.");
    }
    const allTasks = [...tasks, exportTask];
    const selected = batchProbe ? tasks.filter(t => t.name === "typescript-refactor")
        : threeArms ? [exportTask] : values.task ? allTasks.filter(task => task.name === values.task) : tasks;
    if (!selected.length) throw Error("Unknown task: " + values.task);
    const minimumRuns = batchProbe ? 1 : 3;
    if (!Number.isInteger(runs) || runs < minimumRuns || runs > 5) throw Error(`--runs must be between ${minimumRuns} and 5.`);
    const builds = threeArms ? { reference: describeBuild(reference), nreki: describeBuild(repo) } : null;
    if (builds && builds.reference.root === builds.nreki.root) throw Error("Choose a reference package separate from the local build.");
    const claude = process.env.CLAUDE_BIN || "claude";
    if (!values["self-test"]) {
        if (!values.model) throw Error("Pass --model MODEL to run paid trials or --self-test for offline checks.");
        if (!succeeds(claude, ["--version"], repo)) throw Error("Claude CLI unavailable.");
        if (!fs.existsSync(path.join(repo, "dist", "index.js"))) throw Error("Run npm run build first.");
    }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-agent-ab-"));
    try {
        if (values["self-test"]) {
            for (const task of allTasks) {
                const cwd = fs.mkdtempSync(path.join(dir, "fixture-"));
                writeFixture(task, cwd);
                assert.equal(task.verify(cwd), false, task.name + " must start failing");
                writeFixture(task, cwd, true);
                assert.equal(task.verify(cwd), true, task.name + " must accept the reference change");
                if (task === exportTask) {
                    fs.writeFileSync(path.join(cwd, "answer.json"), JSON.stringify({ adjustment, line: returnLine - 1 }));
                    assert.equal(task.verify(cwd), false, "A plausible answer needs the right source line");
                }
            }
            /** @param {string} id @param {z.input<typeof Part>[]} content */
            const assistant = (id, content) => JSON.stringify({ type: "assistant", message: { id, content } });
            const tool = assistant("msg_1", [{ type: "tool_use", id: "1", name: "Read" }]);
            const result = JSON.stringify({ type: "result", num_turns: 2, total_cost_usd: 0.04, usage: { input_tokens: 1, output_tokens: 2, cache_read_input_tokens: 3, cache_creation_input_tokens: 4 } });
            /** @param {string} id @param {string} name @param {Record<string, string | boolean>} input */
            const nreki = (id, name, input) => ({ type: "tool_use", id, name: "mcp__nreki__nreki_" + name, input });
            const inventory = nreki("2", "navigate", { action: "outline", include_raw: false });
            const search = nreki("3", "code", { action: "compress", focus: "quote_invoice", search_text: "217" });
            const hooks = JSON.stringify({ type: "system", subtype: "hook_response", hook_event: "PreToolUse", hook_id: "h1" });
            const init = JSON.stringify({ type: "system", subtype: "init", mcp_servers: [{ name: "nreki", status: "connected" }] });
            const excerptResult = JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "4",
                content: [{ type: "text", text: 'context: pricing.c, source excerpts for "217"\nquote_invoice L1-L5' }] }] } });
            const usage = metrics([init, tool, tool, assistant("msg_2", [inventory, search]), hooks, hooks,
                assistant("msg_2", [inventory, nreki("4", "navigate", { action: "context" })]), excerptResult, excerptResult, result].join("\n"));
            assert.deepEqual(usage, { tokens: 10, input: 1, output: 2, cachedRead: 3, cachedWrite: 4, calls: 4, nrekiCalls: 3,
                actions: { context: 1, outline: 1, outlineInventory: 1, compress: 1, compressSearchText: 1 },
                requests: 2, requestIds: ["msg_1", "msg_2"], mcpConnected: true, preToolHookResponses: 1, contextExcerptResults: 1, acceptedMultiFileBatches: 0,
                turns: 2, reportedUsd: 0.04 });
            /** @param {string} id */
            const batchCall = id => nreki(id, "code", { action: "batch_edit" });
            /** @param {string} id @param {number} n */
            const answer = (id, n, is_error = false) => JSON.stringify({ type: "user", message: { content: [
                { type: "tool_result", tool_use_id: id, is_error, content: `[OK] ${n} files modified: a.ts, b.ts` },
            ] } });
            const sample = metrics([assistant("m1", ["a", "b", "c", "d"].map(batchCall)), answer("a", 2),
                answer("a", 2), answer("b", 2, true), answer("c", 1), answer("unrelated", 2), result].join("\n"));
            assert.equal(sample.actions.batch_edit, 4);
            assert.equal(sample.acceptedMultiFileBatches, 1);
            const good = { ...usage, passed: true, ms: 15 };
            const bad = { ...good, passed: false };
            const aggregate = summarizeTrials([good, bad]);
            assert.equal(aggregate.tokensPerVerifiedSolution, 20);
            assert.equal(aggregate.reportedUsdPerVerifiedSolution, 0.08);
            assert.equal(summarizeTrials([bad]).tokensPerVerifiedSolution, null);
            assert.equal(summarizeTrials([{ ...good, reportedUsd: null }]).reportedUsdPerVerifiedSolution, null);
            assert.equal(median([8, 2, 4, 6]), 5);
            for (const rounds of [3, 4, 5]) {
                const order = Array.from({ length: rounds }, (/** @type {undefined} */ _, i) => armOrder(i + 1, true));
                assert.equal(new Set(order.map(row => row.join(","))).size, rounds);
                for (const arm of ["native", "reference", "nreki"]) {
                    const counts = [0, 1, 2].map(index => order.filter(row => row[index] === arm).length);
                    assert.equal(counts.reduce((sum, count) => sum + count, 0), rounds);
                    assert.ok(Math.max(...counts) - Math.min(...counts) <= 1);
                }
            }
            if (builds || batchProbe) {
                for (const arm of armOrder(1, threeArms)) {
                    const cwd = fs.mkdtempSync(path.join(dir, "install-"));
                    const build = arm === "native" ? undefined : builds?.[arm].root ?? repo;
                    const args = await trialArgs(cwd, "offline", build, true, batchProbe);
                    assert.ok(!args.includes("--bare") && !args.includes("--append-system-prompt-file"));
                    const config = McpConfig.parse(JSON.parse(args[args.indexOf("--mcp-config") + 1]));
                    if (build) {
                        assert.deepEqual(config.mcpServers.nreki.args, [path.join(build, "dist/index.js")]);
                        if (batchProbe) assert.equal(config.mcpServers.nreki.env.NREKI_NATIVE_PREFLIGHT, "1");
                        const read = (/** @type {string} */ file) => fs.readFileSync(file, "utf8").replace(/\r\n/g, "\n").trim();
                        for (const [installed, template] of [["CLAUDE.md", "CLAUDE.md"], [".claude/skills/nreki-optimizer/SKILL.md", "SKILL.md"],
                            [".claude/hooks/nreki-enforcer.mjs", "hooks/nreki-enforcer.mjs"]]) {
                            assert.ok(read(path.join(cwd, installed)).includes(read(path.join(build, "templates", template))), arm + " " + installed);
                        }
                        assert.ok(Settings.parse(JSON.parse(read(path.join(cwd, ".claude/settings.json")))).hooks.PreToolUse.length > 0);
                        writeFixture(exportTask, cwd);
                        // The hook is active only with a live server marker; this offline test owns the marker PID.
                        const sessions = path.join(cwd, ".nreki/sessions");
                        fs.mkdirSync(sessions, { recursive: true });
                        fs.writeFileSync(path.join(sessions, process.pid + ".json"), "{}");
                        const hook = spawnSync(node, [path.join(cwd, ".claude/hooks/nreki-enforcer.mjs")], { cwd, env: trialEnv(cwd),
                            encoding: "utf8", timeout: 10000, windowsHide: true, input: JSON.stringify({ tool_name: "Read",
                                tool_input: { file_path: path.join(cwd, "pricing.c"), limit: 4000 }, hook_event_name: "PreToolUse" }) });
                        assert.equal(hook.status, 2, arm + " must exercise its installed large-read hook");
                        assert.match(hook.stderr, /pricing\.c/);
                    } else {
                        assert.deepEqual(config.mcpServers, {});
                        assert.deepEqual(fs.readdirSync(cwd), []);
                    }
                }
                console.log(JSON.stringify({ offlineBuildsVerified: builds ?? { nreki: describeBuild(repo) } }));
            }
            console.log("Five baselines and reference solutions verified, including the C source line. Transcript counters and cost per verified solution passed.");
            return;
        }
        /** @type {(Trial & { task: string, repeat: number, arm: Arm })[]} */
        const trials = [];
        const model = values.model;
        if (!model) throw Error("Pass --model MODEL to run paid trials.");
        for (const task of selected) {
            for (let repeat = 1; repeat <= runs; repeat++) {
                for (const arm of armOrder(repeat, threeArms)) {
                    const cwd = fs.mkdtempSync(path.join(dir, "trial-"));
                    const build = arm === "native" ? undefined : builds?.[arm].root ?? repo;
                    const row = { task: task.name, repeat, arm, ...await trial(cwd, task, build, model, claude, threeArms || batchProbe, batchProbe) };
                    trials.push(row);
                    console.error(JSON.stringify(row));
                }
            }
        }
        const summary = selected.flatMap(task => armOrder(1, threeArms).map(arm => {
            const rows = trials.filter(row => row.task === task.name && row.arm === arm);
            return { task: task.name, arm, ...summarizeTrials(rows) };
        }));
        const probe = batchProbe ? {
            localBuild: describeBuild(repo),
            assistedRunsWithVerifiedBatch: trials.filter(row => row.arm === "nreki" && row.passed && row.acceptedMultiFileBatches > 0).length,
            assistedRuns: runs,
            interpretation: "Explicit batch_edit instruction in the assisted arm. All trials count, including native fallbacks.",
        } : undefined;
        console.log(JSON.stringify({ model: values.model, runs, ...(builds && { builds }), probe, summary, trials }, null, 2));
    } finally {
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
}

main().catch(err => { console.error(err instanceof Error ? err.message : err); process.exitCode = 1; });
