// node bench/fastgrep/candidate.mjs public base,candidate 30 [cold,warm,edit]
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
import { location } from "./candidate-builds.mjs";
import { isolatedEnv, Reply, reserveMachine } from "./candidate-session.mjs";
import { installSeed, quarantined, setAccess, verifyFixture } from "./candidate-fixture.mjs";
import { checkPower, startIOSampler } from "./candidate-windows.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { McpError } from "@modelcontextprotocol/sdk/types.js";
import { Readable } from "node:stream";
import { z } from "zod";
import { asError, codeOf } from "../../dist/utils/errors.js";
import { isJsonObject } from "../../dist/utils/json.js";

/**
 * @typedef {import("../../src/utils/json.js").Json} Json
 * @typedef {import("../../src/utils/json.js").JsonObject} JsonObject
 * @typedef {JsonObject & { elapsedMs: number, rssBytes: number }} Info
 * @typedef {Info & { connectMs: number, startupMs: number, collected?: Info }} Ready
 * @typedef {JsonObject & { calls: number, mentionCalls: number, partial: boolean, totalMs: number, mentions: number,
 *     unseen: boolean, error: boolean, empty: boolean, abridged: boolean }} Row
 * @typedef {{ io?: import("./candidate-windows.mjs").IOStats, powerOnline?: boolean | null,
 *     aging?: ReturnType<typeof setAccess>, spawnAt?: number, pid?: number | null, readyAt?: number, ready?: Ready,
 *     quarantined?: boolean, seed?: import("./candidate-fixture.mjs").SeedInfo }} Launch
 * @typedef {Record<string, number | number[]>} Summary
 * @typedef {Launch & { schema: string, repo: string, mode: string, access: string, editMode: string,
 *     revisionTested: string, repetitions: number, phases: string[], files: number, runtime: string, revision: string,
 *     fixtureHash: string, fixtureBytes: number, platform: string, cpu: string, complete: boolean,
 *     failures: { phase: string, kind?: string, index?: number, reason: string | number }[],
 *     firstRound: Record<string, Row>, summary: Record<string, Summary>, samples: Record<string, Row[]>,
 *     seedHash?: string, primeMs?: number, mentions?: number, collected?: Info, powerAfter?: boolean | null }} Report
 * @typedef {{ ready: Ready, close(): Promise<void>, ask(op: string, marker?: string): Promise<Raw>,
 *     read(op: string, raw: Raw): Info, control(op: string, marker?: string): Promise<Info>,
 *     call(kind: string, query: string, marker?: string): Promise<Row> }} Driver
 * @typedef {Awaited<ReturnType<Client["callTool"]>>} Raw
 */

const Fixture = z.object({ root: z.string(), files: z.array(z.string()), query: z.string(), edit: z.string(),
    hash: z.string(), revision: z.string(), bytes: z.number() });

/** @param {Json | undefined} value */
function objectOf(value) {
    if (!isJsonObject(value)) throw Error("Expected an object from the server");
    return value;
}
/** @param {JsonObject} object @param {string} key */
function numberAt(object, key) {
    const value = object[key];
    if (typeof value !== "number") throw Error("Expected the number " + key + " from the server");
    return value;
}

const local = fs.realpathSync(".nreki/fgv2");
const timeout = 90_000;
const access = process.env.FG_ACCESS ?? "fresh";
if (!["fresh", "stale"].includes(access)) throw Error("Invalid FG_ACCESS");
const tag = process.env.FG_RUN ?? "release1b";
// Optional paired control for non-structural NREKI edits. The default
// remains an external write racing the watcher's own indexFile call.
const editMode = process.env.FG_EDIT ?? "external";
if (!["external", "internal"].includes(editMode)) throw Error("Invalid edit mode");
if (!/^[a-z0-9-]+$/.test(tag)) throw Error("Invalid run label");
const count = Number(process.argv[4] ?? "30");
class BenchmarkError extends Error {}
/** @param {boolean} ok @param {string} message */
function requireThat(ok, message) { if (!ok) throw new BenchmarkError(message); }
/** @param {string | undefined} arg @param {string[]} names */
function labels(arg, names) {
    const values = !arg || arg === "all" ? names : arg.split(",");
    requireThat(values.every(s => names.includes(s)) && new Set(values).size === values.length, "Unknown or duplicate label");
    return values;
}
const repos = labels(process.argv[2], ["nreki", "nova", "public"]);
const modes = labels(process.argv[3], ["base", "phase1b", "candidate"]);
const phases = labels(process.argv[5], ["cold", "warm", "edit"]);
requireThat(Number.isInteger(count) && count > 0, "Expected a positive repetition count");

/** @param {string} repo */
function fixture(repo) {
    const cfg = Fixture.parse(JSON.parse(fs.readFileSync(path.join(local, repo + ".fixture.json"), "utf8")));
    const root = fs.realpathSync(cfg.root);
    requireThat(path.dirname(root) === local && path.basename(root).startsWith("fixture-" + repo + "-"),
        "Only a disposable fixture under .nreki/fgv2 can be edited");
    requireThat(/^[A-Za-z_][A-Za-z_0-9]*$/.test(cfg.query) && cfg.files.includes(cfg.edit), "Invalid fixture metadata");
    const edit = path.resolve(root, cfg.edit);
    requireThat(fs.realpathSync(edit) === edit && path.relative(root, edit).replaceAll("\\", "/") === cfg.edit &&
        !cfg.edit.startsWith("../") && /\.(ts|js|go|rs)$/.test(edit), "Unexpected fixture edit target");
    const original = fs.readFileSync(edit);
    requireThat(original.includes(cfg.query) && original.length + cfg.query.length + 64 < 500 * 1024, "Invalid edit source");
    /** @type {Buffer | undefined} */
    let pending;
    function write(/** @type {Buffer} */ expected, /** @type {Buffer} */ bytes) {
        const stat = fs.lstatSync(edit);
        requireThat(stat.isFile() && stat.nlink === 1 && fs.realpathSync(edit) === edit &&
            fs.readFileSync(edit).equals(expected), "Refusing to overwrite a linked or externally modified file");
        fs.writeFileSync(edit, bytes);
    }
    return { root, edit, files: cfg.files, query: cfg.query, hash: cfg.hash, revision: cfg.revision, bytes: cfg.bytes,
        change(/** @type {string} */ marker) {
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

/**
 * @param {ReturnType<typeof fixture>} f
 * @param {string} mode
 * @param {string} label
 * @param {Launch} report
 * @returns {Promise<Driver>}
 */
async function serverDriver(f, mode, label, report, seeding = false) {
    const { entry } = location(local, mode);
    requireThat(fs.existsSync(entry), "Compile the selected server first");
    const env = { ...isolatedEnv(local, f.root), FG_LATENCY_EDIT: f.edit, FG_QUERY: f.query, FG_EDIT: editMode,
        FG_LOG: path.join(local, label + ".jsonl") };
    const client = new Client({ name: "fg-latency", version: "1" });
    const server = new StdioClientTransport({
        command: process.execPath, cwd: f.root, stderr: "pipe",
        args: ["--expose-gc", ...(process.env.FG_CPU_PROF ? ["--cpu-prof", "--cpu-prof-interval=5000", "--cpu-prof-dir=" + local] : []),
            "--import", pathToFileURL(path.join(import.meta.dirname, "candidate-trace.mjs")).href, entry],
        env,
    });
    /** @type {Json[]} */
    const traces = [];
    /** @type {import("./candidate-windows.mjs").Sampler | undefined} */
    let sampler;
    const close = async () => {
        try { if (sampler) report.io = await sampler(); }
        finally { await client.close(); }
    };
    const errors = server.stderr;
    if (!(errors instanceof Readable)) throw Error("The server has no stderr to read");
    createInterface({ input: errors }).on("line", line => {
        if (line.startsWith("FG_LATENCY ")) traces.push(JSON.parse(line.slice(11)));
    });
    /**
     * @param {string} name
     * @param {{ op?: string, marker?: string, action?: string, query?: string, regex?: boolean, project_root?: string }} args
     */
    const rpc = async (name, args) => {
        sampler?.assertRunning();
        const step = args.op ?? (args.action === "context" ? "context" : args.regex ? "regex" : "literal");
        const ms = step === "ready" ? 900000 : timeout;
        try { return await client.callTool({ name, arguments: args }, undefined, { timeout: ms, maxTotalTimeout: ms }); }
        catch (err) {
            const code = err instanceof McpError ? err.code : "transport";
            throw new BenchmarkError("Failed at " + step + ", code " + code + ", limit " + ms);
        }
    };
    /** @type {number | undefined} */
    let rss;
    /** @param {string} op @param {string} [marker] */
    const ask = (op, marker) => rpc("latency_control", { op, marker });
    /** @param {string} op @param {Raw} raw @returns {Info} */
    function read(op, raw) {
        const result = Reply.parse(raw);
        requireThat(!result.isError, "Server control failed during " + op);
        const info = objectOf(JSON.parse(result.content[0]?.text ?? ""));
        rss = numberAt(info, "rssBytes");
        return { ...info, elapsedMs: numberAt(info, "elapsedMs"), rssBytes: rss };
    }
    /** @param {string} op @param {string} [marker] */
    async function control(op, marker) {
        return read(op, await ask(op, marker));
    }
    try {
        report.powerOnline = checkPower();
        report.aging = setAccess(f, seeding ? "fresh" : access);
        report.spawnAt = Date.now();
        const start = performance.now();
        await client.connect(server, { timeout });
        const connectMs = performance.now() - start;
        report.pid = server.pid;
        sampler = await startIOSampler(server.pid, path.join(local, label + ".counters.csv"));
        const ready = await control("ready");
        report.readyAt = Date.now();
        requireThat(ready.backend === expectedBackend, "Different backend from the working tree");
        requireThat(ready.semantic === "off" && ready.networkAttempts === 0, "Expected an offline server");
        const startupMs = performance.now() - start;
        report.ready = { ...ready, connectMs, startupMs };
        report.quarantined = quarantined(f.root);
        requireThat(!report.quarantined, "Server quarantined its database");
        if (!seeding) requireThat(ready.parsed === 0 && ready.indexed === report.seed?.indexed,
            "Server rebuilt or changed the seeded index");
        return { ask, read, control, ready: report.ready, close,
            async call(kind, query, marker) {
                const context = kind === "context";
                const args = context ? { action: "context", query, project_root: f.root }
                    : { action: "fast_grep", query, regex: kind === "regex", project_root: f.root };
                const startedAt = Date.now();
                const start = performance.now();
                const raw = await rpc("nreki_navigate", args);
                const totalMs = performance.now() - start;
                const endedAt = Date.now();
                const response = Reply.parse(raw);
                for (let tries = 0; !traces.length && tries < 500; tries++) await delay(2);
                requireThat(traces.length === 1, "Missing or ambiguous timing trace");
                const sent = objectOf(traces.shift());
                const trace = { ...sent, calls: numberAt(sent, "calls"), mentionCalls: numberAt(sent, "mentionCalls"),
                    skipped: numberAt(sent, "skipped"), rssBytes: numberAt(sent, "rssBytes"), partial: sent.partial === true };
                requireThat(sent.networkAttempts === 0, "Outbound request blocked");
                const text = response.content[0]?.text ?? "";
                const before = rss;
                rss = trace.rssBytes;
                const mentions = context ? Number(text.match(/\(any case\): (\d+) line/)?.[1] ?? 0) : 0;
                return { ...trace, startedAt, endedAt, totalMs, rssBeforeBytes: before, mentions,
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
        await close();
        throw err;
    }
}

/** @param {Row[]} rows @returns {Summary} */
function summarize(rows) {
    /** @type {Record<string, number[]>} */
    const percentiles = {};
    for (const key of Object.keys(rows[0])) {
        if (typeof rows[0][key] !== "number") continue;
        const values = rows.map(row => Number(row[key])).sort((a, b) => a - b);
        percentiles[key] = [0.5, 0.95].map(p => +values[Math.ceil(values.length * p) - 1].toFixed(3));
    }
    const counts = Object.fromEntries(["error", "empty", "partial", "unseen", "abridged", "auxiliaryOmitted"]
        .map(key => [key, rows.filter(row => row[key]).length]));
    return { n: rows.length, ...counts, ...percentiles };
}

/** @param {string} repo @param {string} mode */
async function measure(repo, mode) {
    const f = fixture(repo);
    const label = tag + "-" + repo + "-" + mode;
    const output = path.join(local, label + ".json");
    requireThat(!fs.existsSync(output), "Pick a fresh FG_RUN label to preserve previous runs");
    const kinds = ["regex","literal","context"];
    const revisionTested = location(local, mode).revision;
    /** @type {Report} */
    const report = { schema: "g5", repo, mode, access, editMode, revisionTested,
        repetitions: count, phases, files: f.files.length, runtime: process.version,
        revision: f.revision, fixtureHash: f.hash, fixtureBytes: f.bytes,
        platform: process.platform, cpu: os.cpus()[0].model, complete: false,
        failures: [], firstRound: {}, summary: {}, samples: {} };
    const save = () => fs.writeFileSync(output, JSON.stringify(report) + "\n");
    /** @type {{ phase: string, kind?: string, index?: number }} */
    let step = { phase: "start" };
    const checkSample = (/** @type {Row} */ row) => requireThat(!row.error && !row.partial && !row.empty && !row.unseen &&
        row.calls > 0 && (step.kind !== "context" || row.mentionCalls > 0), "Incomplete request");
    const probe = (/** @type {string} */ kind) => kind === "context" ? 'rename "' + f.query + '"'
        : kind === "literal" ? f.query : f.query + "[a-zA-Z0-9_]*";
    console.log(JSON.stringify({ repo, mode, status: "starting" }));
    /** @type {Driver | undefined} */
    let driver;
    let prime = true;
    const onExit = () => {
        try { f.restore(); }
        catch { console.error("Could not restore the disposable edit target"); process.exitCode = 1; }
    };
    process.on("exit", onExit);
    save();
    try {
        verifyFixture(f);
        report.seed = await installSeed(local, f, async () => {
            /** @type {Launch} */
            const seed = {};
            const initial = await serverDriver(f, "base", label + "-seed", seed, true);
            await initial.close();
            checkPower();
            fs.writeFileSync(path.join(local, label + "-seed.json"), JSON.stringify(seed) + "\n", { flag: "wx" });
            return initial.ready;
        });
        report.seedHash = report.seed.seedHash;
        driver = await serverDriver(f, mode, label, report);
        save();
        // An extra cold round per launch. It is never part of the stable n.
        for (const kind of kinds) {
            step = { phase: "first", kind, index: 0 };
            await driver.control("cold");
            const row = await driver.call(kind, probe(kind));
            report.firstRound[kind] = row;
            save();
            checkSample(row);
        }
        console.log(JSON.stringify({ repo, mode, access, startupMs: driver.ready.startupMs,
            first: kinds.map(k => report.firstRound[k].totalMs) }));
        step = { phase: "gc" };
        driver.ready.collected = await driver.control("gc");
        for (const phase of phases) {
            if (phase !== "cold" && prime) {
                const t = performance.now();
                for (const kind of kinds) {
                    step = { phase: "prime", kind };
                    const row = await driver.call(kind, probe(kind));
                    if (kind === "context") report.mentions = row.mentions;
                    checkSample(row);
                    await driver.control("reset");
                }
                report.primeMs = performance.now() - t;
                prime = false;
            }
            for (let i = 0; i < count; i++) {
                const offset = i % kinds.length;
                for (const kind of [...kinds.slice(offset), ...kinds.slice(0,offset)]) {
                    step = { phase, kind, index: i };
                    const key = phase + "_" + kind;
                    const rows = report.samples[key] ??= [];
                    if (phase === "cold") {
                        await driver.control?.("cold");
                        prime = true;
                    }
                    /** @type {string | undefined} */
                    let marker;
                    /** @type {{ writeMs: number, indexFileMs: number, editBarrierMs: number } | undefined} */
                    let edit;
                    if (phase === "edit") {
                        marker = "FGV2_LATENCY_" + kind + "_" + String(i).padStart(5, "0");
                        await driver.control("plan", marker);
                        const t = performance.now();
                        f.change(marker);
                        const writeMs = performance.now() - t;
                        const answer = await driver.ask("edit");
                        const editBarrierMs = performance.now() - t;
                        edit = { writeMs, indexFileMs: driver.read("edit", answer).elapsedMs, editBarrierMs };
                    }
                    const row = await driver.call(kind, probe(kind), marker);
                    if (marker && kind === "context") row.unseen = row.mentions !== (report.mentions ?? NaN) + 1 || !row.seenMarker;
                    if (edit) Object.assign(row, edit, { editToResponseMs: edit.editBarrierMs + row.totalMs });
                    rows.push(row);
                    save();
                    checkSample(row);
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
        step = { phase: "finish" };
    } catch (err) {
        report.failures.push({ ...step, reason: failureReason(asError(err)) });
    } finally {
        // An RPC timeout must survive even when shutdown/restore also fails.
        try { await driver?.close(); }
        catch (err) { report.failures.push({ phase: "shutdown", reason: failureReason(asError(err)) }); }
        try {
            f.restore();
            process.off("exit", onExit);
            verifyFixture(f);
            report.powerAfter = checkPower();
            report.quarantined = quarantined(f.root);
            requireThat(!report.quarantined, "Database quarantined");
        } catch (err) { report.failures.push({ phase: "restore", reason: failureReason(asError(err)) }); }
        report.complete = !report.failures.length;
        save();
    }
    console.log(JSON.stringify({ repo, mode, complete: report.complete, failures: report.failures, io: report.io }));
    if (!report.complete) throw new BenchmarkError("Failed launch, see " + label);
}

/** @param {Error} err */
function failureReason(err) {
    // Never put a query, a project path or a full MCP response into the report.
    if (err instanceof BenchmarkError) return err.message;
    if (/PowerOnline|battery/i.test(err.message)) return "Power lost or unknown";
    if (/Process V2/.test(err.message)) return "IO sampling failed";
    return codeOf(err) ?? (err instanceof McpError ? err.code : "Benchmark interrupted");
}

const release = reserveMachine(local);
const { nativeBackend } = await import("../../dist/native/accelerator.js");
const expectedBackend = nativeBackend();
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
release();
