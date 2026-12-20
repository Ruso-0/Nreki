// node bench/fastgrep/candidate.mjs nreki,nova,public base,phase1b 30 [cold,warm,edit]
// The first two arguments also accept "all". Results are local, per fixture
// and variant. Run serially without tests, compilers or other benchmarks.
//
// Cold = first search after clearing grep caches, file lists and idle worker.
// The symbol index, watcher, JS process/JIT and OS page cache remain warm.
// Startup/reconciliation and the first process query are recorded separately.
// Warm = after priming all three queries, including a complete context request.
// Edit = the next MCP request after writing and indexing a single file. No
// background-index barrier after the edit. Write and index costs are separate.
// Each summary pair is [p50,p95] (nearest rank). totalMs includes the client
// and transport. searchMs spans engine.fastGrep, including listMs, planning,
// batch preparation (readMs) and regex verification (verifyMs). Literal readMs
// includes verification. RSS covers the entire server.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const { nativeBackend } = await import("../../dist/native/accelerator.js");
const expectedBackend = nativeBackend();
const local = fs.realpathSync(".nreki/fgv2");
const timeout = 90_000;
const tag = process.env.FG_RUN ?? "release1b";
// Optional paired control for non-structural NREKI edits. The default
// remains an external write racing the watcher's own indexFile call.
const editMode = process.env.FG_EDIT ?? "external";
if (!["external", "internal"].includes(editMode)) throw Error("Invalid edit mode");
if (!/^[a-z0-9-]+$/.test(tag)) throw Error("Invalid run label");
const count = Number(process.argv[4] ?? "30");
class BenchmarkError extends Error {}
function requireThat(ok, message) { if (!ok) throw new BenchmarkError(message); }
function labels(arg, names) {
    const values = !arg || arg === "all" ? names : arg.split(",");
    requireThat(values.every(s => names.includes(s)) && new Set(values).size === values.length, "Unknown or duplicate label");
    return values;
}
const repos = labels(process.argv[2], ["nreki", "nova", "public"]);
const modes = labels(process.argv[3], ["base", "phase1b", "candidate"]);
const phases = labels(process.argv[5], ["cold", "warm", "edit"]);
requireThat(Number.isInteger(count) && count > 0, "Expected a positive repetition count");

function fixture(repo) {
    const cfg = JSON.parse(fs.readFileSync(path.join(local, repo + ".fixture.json"), "utf8"));
    const root = fs.realpathSync(cfg.root);
    requireThat(path.dirname(root) === local && path.basename(root).startsWith("fixture-" + repo + "-"),
        "Only a disposable fixture under .nreki/fgv2 can be edited");
    requireThat(/^[A-Za-z_][A-Za-z_0-9]*$/.test(cfg.query) && cfg.files.includes(cfg.edit), "Invalid fixture metadata");
    const edit = path.resolve(root, cfg.edit);
    requireThat(fs.realpathSync(edit) === edit && path.relative(root, edit).replaceAll("\\", "/") === cfg.edit &&
        !cfg.edit.startsWith("../") && /\.(ts|js|go|rs)$/.test(edit), "Unexpected fixture edit target");
    const original = fs.readFileSync(edit);
    requireThat(original.includes(cfg.query) && original.length + cfg.query.length + 64 < 500 * 1024, "Invalid edit source");
    let pending;
    function write(expected, bytes) {
        const stat = fs.lstatSync(edit);
        requireThat(stat.isFile() && stat.nlink === 1 && fs.realpathSync(edit) === edit &&
            fs.readFileSync(edit).equals(expected), "Refusing to overwrite a linked or externally modified file");
        fs.writeFileSync(edit, bytes);
    }
    return { root, edit, files: cfg.files, query: cfg.query, hash: cfg.hash, revision: cfg.revision, bytes: cfg.bytes,
        change(marker) {
            const next = Buffer.concat([original, Buffer.from("\n// " + cfg.query + " " + marker + "\n")]);
            write(pending ?? original, next);
            pending = next;
        },
        restore() {
            if (pending) write(pending, original);
            pending = undefined;
        },
    };
}

async function serverDriver(f, mode, label) {
    const dir = mode === "base" ? path.join(local, "reference") : mode === "phase1b" ? path.join(local, "phase1b") : ".";
    const entry = path.resolve(dir, "dist/index.js");
    requireThat(fs.existsSync(entry), "Compile the selected server first");
    // A key saved by init enables Voyage even without environment variables.
    // Start from a fresh profile and inherit only OS plumbing. Leave product
    // defaults unset. candidate-trace also blocks outbound requests at preload.
    const profile = fs.mkdtempSync(path.join(local, "empty-profile-"));
    const system = Object.fromEntries(["PATH", "SystemRoot", "WINDIR", "TEMP", "TMP", "ComSpec"]
        .filter(k => process.env[k]).map(k => [k, process.env[k]]));
    const env = { ...system, USERPROFILE: profile, HOME: profile, NREKI_TRUST_DIR: profile,
        NREKI_PROJECT_ROOT: f.root, FG_LATENCY_EDIT: f.edit, FG_QUERY: f.query, FG_EDIT: editMode,
        FG_LOG: path.join(local, label + ".jsonl") };
    const client = new Client({ name: "fg-latency", version: "1" });
    const server = new StdioClientTransport({
        command: process.execPath, cwd: f.root, stderr: "pipe",
        args: ["--expose-gc", ...(process.env.FG_CPU_PROF ? ["--cpu-prof", "--cpu-prof-interval=5000", "--cpu-prof-dir=" + local] : []),
            "--import", pathToFileURL(path.join(import.meta.dirname, "candidate-trace.mjs")).href, entry],
        env,
    });
    const traces = [];
    createInterface({ input: server.stderr }).on("line", line => {
        if (line.startsWith("FG_LATENCY ")) traces.push(JSON.parse(line.slice(11)));
    });
    const rpc = async (name, args) => {
        const step = args.op ?? (args.action === "context" ? "context" : args.regex ? "regex" : "literal");
        const ms = step === "ready" ? 300000 : timeout;
        try { return await client.callTool({ name, arguments: args }, undefined, { timeout: ms, maxTotalTimeout: ms }); }
        catch (err) {
            const code = typeof err.code === "number" ? err.code : "transport";
            throw new BenchmarkError("Failed at " + step + ", code " + code + ", limit " + ms);
        }
    };
    let rss;
    async function control(op, marker) {
        const result = await rpc("latency_control", { op, marker });
        requireThat(!result.isError, "Server control failed during " + op);
        const info = JSON.parse(result.content[0].text);
        rss = info.rssBytes;
        return info;
    }
    try {
        const start = performance.now();
        await client.connect(server, { timeout });
        const connectMs = performance.now() - start;
        const ready = await control("ready");
        requireThat(ready.backend === expectedBackend, "Different backend from the working tree");
        requireThat(ready.semantic === "off" && ready.networkAttempts === 0, "Expected an offline server");
        const startupMs = performance.now() - start;
        const collected = await control("gc");
        return { control, ready: { ...ready, connectMs, startupMs, collected },
            close: () => client.close(),
            async call(kind, query, marker) {
                const context = kind === "context";
                const args = context ? { action: "context", query, project_root: f.root }
                    : { action: "fast_grep", query, regex: kind === "regex", project_root: f.root };
                const start = performance.now();
                const response = await rpc("nreki_navigate", args);
                const totalMs = performance.now() - start;
                for (let tries = 0; !traces.length && tries < 500; tries++) await delay(2);
                requireThat(traces.length === 1, "Missing or ambiguous timing trace");
                const trace = traces.shift();
                requireThat(trace.networkAttempts === 0, "Outbound request blocked");
                const text = response.content[0]?.text ?? "";
                const before = rss;
                rss = trace.rssBytes;
                const mentions = context ? Number(text.match(/\(any case\): (\d+) line/)?.[1] ?? 0) : 0;
                return { ...trace, totalMs, rssBeforeBytes: before, mentions,
                    bytes: Buffer.byteLength(text), unseen: !!marker && !context && !text.includes(marker),
                    error: !!response.isError, abridged: context && /partial coverage/i.test(text),
                    auxiliaryOmitted: /Left out to stay within the time budget/i.test(text),
                    partial: trace.partial || trace.skipped > 0 || (context
                        ? /\[(Index warming|Query budget reached)/i.test(text)
                        : /partial coverage/i.test(text)),
                    empty: context ? !mentions || !trace.mentionCalls : !text.includes("Semantic Fast Grep") };
            },
        };
    } catch (err) {
        await client.close();
        throw err;
    }
}

function summarize(rows) {
    const percentiles = {};
    for (const key of Object.keys(rows[0])) {
        if (typeof rows[0][key] !== "number") continue;
        const values = rows.map(row => row[key]).sort((a, b) => a - b);
        percentiles[key] = [0.5, 0.95].map(p => +values[Math.ceil(values.length * p) - 1].toFixed(3));
    }
    const counts = Object.fromEntries(["error", "empty", "partial", "unseen", "abridged", "auxiliaryOmitted"]
        .map(key => [key, rows.filter(row => row[key]).length]));
    return { n: rows.length, ...counts, ...percentiles };
}

async function measure(repo, mode) {
    const f = fixture(repo);
    const label = tag + "-" + repo + "-" + mode;
    const output = path.join(local, label + ".json");
    requireThat(!fs.existsSync(output), "Pick a fresh FG_RUN label to preserve previous runs");
    const kinds = ["regex","literal","context"];
    const manifest = path.join(f.root, ".nreki.db");
    // All builds get the same seed. A read pass also avoids first-access
    // timestamps (and their Windows watcher traffic) favouring a later build.
    const hash = createHash("sha256");
    for (const rel of f.files) {
        const name = path.join(f.root,rel);
        requireThat(path.relative(f.root, name).replaceAll("\\","/") === rel && !rel.startsWith("../"), "Invalid input");
        hash.update(rel).update("\0").update(fs.readFileSync(name)).update("\0");
    }
    requireThat(hash.digest("hex") === f.hash, "Data changed since fixture preparation");
    // The SQLite manifest contains absolute names, so never reuse it for
    // another directory even if its content digest is identical.
    if (!fs.existsSync(manifest)) {
        const initial = await serverDriver(f, "base", label + "-seed");
        await initial.close();
    }
    const seed = path.join(local, "seed-" + path.basename(f.root) + "-" + f.hash + ".db");
    requireThat(fs.lstatSync(manifest).isFile() && fs.lstatSync(manifest).nlink === 1 &&
        fs.statSync(manifest).size > 0, "Expected an existing regular fixture database");
    if (!fs.existsSync(seed)) fs.copyFileSync(manifest, seed, fs.constants.COPYFILE_EXCL);
    requireThat(fs.lstatSync(seed).isFile() && fs.lstatSync(seed).nlink === 1, "Invalid seed");
    fs.copyFileSync(seed, manifest);
    const seedHash = createHash("sha256").update(fs.readFileSync(seed)).digest("hex");
    const revisionTested = mode === "base" ? "d8a4f5f" : mode === "phase1b" ? "746a5b3"
        : execFileSync("git", ["rev-parse", "--short", "HEAD"], { encoding: "utf8" }).trim();
    const report = { repo, mode, editMode, seedHash, revisionTested, repetitions: count, phases, files: f.files.length, runtime: process.version,
        revision: f.revision, fixtureHash: f.hash, fixtureBytes: f.bytes,
        platform: process.platform, cpu: os.cpus()[0].model, complete: false, summary: {}, samples: {} };
    const save = () => fs.writeFileSync(output, JSON.stringify(report) + "\n");
    const probe = kind => kind === "context" ? 'rename "' + f.query + '"'
        : kind === "literal" ? f.query : f.query + "[a-zA-Z0-9_]*";
    console.log(JSON.stringify({ repo, mode, status: "starting" }));
    const driver = await serverDriver(f, mode, label);
    report.ready = driver.ready;
    let prime = true;
    const onExit = () => {
        try { f.restore(); }
        catch { console.error("Could not restore the disposable edit target"); process.exitCode = 1; }
    };
    process.on("exit", onExit);
    try {
        for (const phase of phases) {
            if (phase !== "cold" && prime) {
                const t = performance.now();
                for (const kind of kinds) {
                    const row = await driver.call(kind, probe(kind));
                    if (kind === "context") report.mentions = row.mentions;
                    requireThat(!row.error && !row.partial && !row.empty, "Incomplete priming request");
                    await driver.control("reset");
                }
                report.primeMs = performance.now() - t;
                prime = false;
            }
            for (let i = 0; i < count; i++) {
                const offset = i % kinds.length;
                for (const kind of [...kinds.slice(offset), ...kinds.slice(0,offset)]) {
                    const key = phase + "_" + kind;
                    const rows = report.samples[key] ??= [];
                    if (phase === "cold") {
                        await driver.control?.("cold");
                        prime = true;
                    }
                    let marker, edit;
                    if (phase === "edit") {
                        marker = "FGV2_LATENCY_" + kind + "_" + String(i).padStart(5, "0");
                        await driver.control("plan", marker);
                        const t = performance.now();
                        f.change(marker);
                        const writeMs = performance.now() - t;
                        const info = await driver.control?.("edit");
                        edit = { writeMs, indexFileMs: info?.elapsedMs ?? 0, editBarrierMs: performance.now() - t };
                    }
                    const row = await driver.call(kind, probe(kind), marker);
                    if (marker && kind === "context") row.unseen = row.mentions !== report.mentions + 1 || !row.seenMarker;
                    if (phase === "cold" && !report.firstSearch) report.firstSearch = { kind, ...row };
                    if (edit) Object.assign(row, edit, { editToResponseMs: edit.editBarrierMs + row.totalMs });
                    rows.push(row);
                    save();
                    requireThat(!row.error && !row.partial && !row.empty && !row.unseen, "Incomplete " + key + " sample " + (i + 1));
                }
                if (process.env.FG_LATENCY_PROGRESS || i === 0 || (i + 1) % 5 === 0 || i + 1 === count) {
                    for (const kind of kinds) {
                        const key = phase + "_" + kind;
                        report.summary[key] = summarize(report.samples[key]);
                    }
                    save();
                    console.log(JSON.stringify({ repo, mode, phase, n: i + 1,
                        ...Object.fromEntries(kinds.map(k => [k, report.summary[phase + "_" + k].totalMs])) }));
                }
            }
            if (phase === "warm" && driver.control) report.collected = await driver.control("gc");
        }
        report.complete = true;
    } finally {
        save();
        try { await driver.close?.(); } finally {
            f.restore();
            process.off("exit", onExit);
        }
    }
    // A marker can also be outside the tool's output limit. Report it
    // separately so it cannot be mistaken for evidence of a stale answer.
    const totals = Object.fromEntries(["error", "empty", "partial", "unseen"].map(key =>
        [key, Object.values(report.summary).reduce((sum, s) => sum + s[key], 0)]));
    console.log(JSON.stringify({ repo, mode, complete: true, ...totals }));
}

run: for (const repo of repos) for (const mode of modes) {
    try { await measure(repo, mode); }
    catch (err) {
        // Exceptions from the client, JSON parser and filesystem may contain
        // source snippets, paths or a whole MCP response.
        const failure = err instanceof BenchmarkError ? err.message : "Benchmark interrupted";
        console.error(JSON.stringify({ repo, mode, complete: false, failure }));
        process.exitCode = 1;
        break run;
    }
}
