// Local only. Run with node bench/fastgrep/extract.mjs [claude-projects [codex-sessions]].
// No arguments reads both defaults. An explicit directory limits the search. Use - to skip a source.
// queries.jsonl contains private patterns and can include absolute paths. Never
// publish it. The console and stats.json contain aggregate counts only.
import { createHash } from "node:crypto";
import { createReadStream, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { isJsonObject, jsonAt } from "../../dist/utils/json.js";

/**
 * @typedef {import("../../src/utils/json.js").Json} Json
 * @typedef {import("../../src/utils/json.js").JsonObject} JsonObject
 * @typedef {Record<string, number>} Coverage
 * @typedef {{ tool: string, cwd: string, subagent: boolean, chars: number, params?: JsonObject, base?: string,
 *     read?: string, after?: number, error?: boolean, files?: Set<string>, withGrep?: boolean,
 *     anyRead?: number, sameRead?: number }} Call
 * @typedef {{ coverage: Coverage, calls: Call[], corpus: string[] }} Scan
 * @typedef {{ calls: number, regex: number, errors: number, withLocations: number, medianGrepChars: number | null,
 *     chars: Record<string, number | null>, anyRead: Record<string, number> | null,
 *     sameFileRead: Record<string, number> | null }} Summary
 * @typedef {{ coverage: Coverage, distinctArguments: number, all: Summary, main: Summary, withGrep: Summary,
 *     thisRepo: Summary, bySource?: Record<string, Report> }} Report
 */

/** A transcript gives these as text; anything else would have stopped path.resolve. */
function textOf(/** @type {Json | undefined} */ value) {
    if (typeof value !== "string") throw Error("Expected text in a transcript");
    return value;
}

const root = fileURLToPath(new URL("../../", import.meta.url));
const out = path.join(root, ".nreki", "fgv2");
/** @param {string} name @param {string} content */
function save(name, content) {
    for (const dir of [path.dirname(out), out]) {
        if (!lstatSync(dir, { throwIfNoEntry: false })) mkdirSync(dir, { mode: 0o700 });
        if (!lstatSync(dir).isDirectory()) throw Error("Refusing linked output directory");
    }
    const file = path.join(out, name);
    const prior = lstatSync(file, { throwIfNoEntry: false });
    if (prior && (!prior.isFile() || prior.nlink !== 1)) throw Error("Refusing linked output");
    writeFileSync(file, content, { mode: 0o600 });
}
/** @param {string} dir @returns {Generator<string, void, void>} */
function* transcripts(dir) {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name, "en"));
    for (const entry of entries) {
        const file = path.join(dir, entry.name);
        if (entry.isDirectory()) yield* transcripts(file);
        else if (entry.isFile() && entry.name.endsWith(".jsonl")) yield file;
    }
}

const fields = ["query", "path", "project_root", "glob", "context_lines", "context", "-C", "ignore_case",
    "regex", "group_by", "limit", "token_budget", "symbol_ranges"];
/** @param {Json | undefined} content */
function outputText(content) {
    return Array.isArray(content) ? content.map(item => jsonAt(item, "text") ?? "").join("\n")
        : typeof content === "string" ? content : "";
}
/** @param {string} cwd @param {string} name */
function normalize(cwd, name) {
    if (/^[a-z]:[\\/]/i.test(cwd) || /^[a-z]:[\\/]/i.test(name)) {
        return path.win32.resolve(cwd, name).toLowerCase();
    }
    return path.posix.resolve(cwd, name);
}
// Match paths exposed as locations, never arbitrary text in the query or snippets.
/** @param {string} base @param {string} text */
function locations(base, text) {
    /** @type {Set<string>} */
    const files = new Set();
    const add = (/** @type {string} */ rel) => files.add(normalize(base, rel.trim()));
    for (const line of text.split(/\r?\n/)) {
        const match = /^(.+?) :: .+? \(L\d+\)/.exec(line) ?? /^  (.+?): \d+ occurrence/.exec(line);
        if (match) add(match[1]);
        else if (/^\[\d+× same line\]/.test(line)) {
            for (const entry of line.slice(line.lastIndexOf(" — ") + 3).split("; ")) {
                const file = /^(.+) L[\d,]+$/.exec(entry);
                if (file) add(file[1]);
            }
        } else if (/^  ".+" — \d+× in \d+ file/.test(line)) {
            for (const loc of line.slice(line.lastIndexOf("file(s) (") + 9).split(", ")) {
                const file = /^(.+):L\d+/.exec(loc);
                if (file) add(file[1]);
            }
        }
    }
    return files;
}
// Split only on LF. A transcript can contain embedded CR characters.
/** @param {string} file @returns {AsyncGenerator<string, void, void>} */
async function* rows(file) {
    let carry = "";
    /** @type {AsyncIterable<string | Buffer, void, void>} */
    const chunks = createReadStream(file, { encoding: "utf8", highWaterMark: 256 * 1024 });
    for await (const chunk of chunks) {
        const parts = (carry + chunk).split("\n");
        carry = parts.pop() ?? "";
        yield* parts;
    }
    if (carry) yield carry;
}
/** @param {Json | undefined} name @param {Json | undefined} args */
function isGrep(name, args) {
    return (jsonAt(args, "action") === "fast_grep" && /(?:^|__)nreki_navigate$/.test(String(name)))
        || /(?:^|__)(?:nreki_)?fast_grep$/.test(String(name));
}
// A completed inner MCP item records the actual arguments even when one exec
// wrapper ran many calls in a loop. Never run or replay the wrapper's source.
/** @param {string} file @param {string} host @param {Coverage} coverage @returns {AsyncGenerator<Json, void, void>} */
async function* events(file, host, coverage) {
    let cwd = "";
    for await (const line of rows(file)) {
        if (!line.trim()) continue;
        if (host === "codex" && !/session_meta|turn_context|item_completed|function_call|custom_tool_call|mcp_tool_call_/.test(line)) continue;
        /** @type {Json | undefined} */
        let row;
        try { row = JSON.parse(line); }
        catch { /* It counts below, with the lines that hold something else. */ }
        if (!isJsonObject(row)) {
            coverage.invalidRows++;
            if (/\\?"action\\?"\s*:\s*\\?"fast_grep\\?"/.test(line)) coverage.invalidGrepRows++;
            continue;
        }
        if (host === "claude") { yield row; continue; }
        const p = jsonAt(row, "payload");
        if (!p) continue;
        const type = jsonAt(row, "type"), kind = jsonAt(p, "type");
        if (type === "session_meta" || type === "turn_context") {
            const moved = jsonAt(p, "cwd");
            if (typeof moved === "string") cwd = moved;
            continue;
        }
        const item = type === "event_msg" && kind === "item_completed" ? jsonAt(p, "item") : undefined;
        const legacy = type === "event_msg" && /^mcp_tool_call_(begin|end)$/.test(String(kind));
        const direct = type === "response_item" && kind === "function_call";
        if (jsonAt(item, "type") === "McpToolCall" || legacy || direct) {
            const tool = item ?? jsonAt(p, "invocation") ?? p;
            const name = jsonAt(tool, "tool") ?? jsonAt(tool, "name");
            const id = jsonAt(item, "id") ?? jsonAt(p, "call_id");
            let input = jsonAt(tool, "arguments");
            if (typeof input === "string") {
                const source = input;
                try { input = JSON.parse(source); }
                catch { if (source.includes("fast_grep")) coverage.invalidGrepRows++; continue; }
            }
            if (!isGrep(name, input)) continue;
            if (!id) { coverage.invalidGrepRows++; continue; }
            coverage[item ? "completedMcp" : direct ? "functionCalls" : "legacyEvents"]++;
            yield { type: "assistant", cwd, message: { content: [{ type: "tool_use", name, id, input }] } };
            if (direct || kind === "mcp_tool_call_begin") continue;
            const response = jsonAt(item, "result") ?? jsonAt(p, "result", "Ok") ?? jsonAt(p, "result");
            yield { type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content: jsonAt(response, "content"),
                is_error: !!(jsonAt(item, "error") || jsonAt(p, "result", "Err") || jsonAt(response, "isError") ||
                    jsonAt(response, "is_error") || jsonAt(item, "status") === "failed") }] } };
        } else if (type === "response_item" && kind === "function_call_output") {
            yield { type: "user", message: { content: [{ type: "tool_result", tool_use_id: jsonAt(p, "call_id"), content: jsonAt(p, "output") }] } };
        } else if (type === "response_item" && kind === "custom_tool_call") {
            const script = jsonAt(p, "input");
            if (typeof script === "string" && /tools\.\w*nreki_navigate\s*\(/.test(script) && script.includes("fast_grep")) {
                coverage.execWrappers++;
            }
        }
    }
}

/** @param {string} host @param {string | null | undefined} source @returns {Promise<Scan>} */
async function scan(host, source) {
    /** @type {Coverage} */
    const coverage = { transcripts: 0, subagents: 0, withGrep: 0, invalidRows: 0, invalidGrepRows: 0,
        copiedGrepEvents: 0, missingQuery: 0, missingResult: 0, unpairedResults: 0, execWrappers: 0,
        completedMcp: 0, functionCalls: 0, legacyEvents: 0 };
    /** @type {Call[]} */
    const calls = [];
    /** @type {Set<Json>} */
    const seen = new Set();
    /** @type {Set<Json>} */
    const candidates = new Set();
    /** @type {string[]} */
    const corpus = [];
    for (const file of source && source !== "-" ? transcripts(source) : []) {
        coverage.transcripts++;
        const subagent = file.split(path.sep).includes("subagents");
        if (subagent) coverage.subagents++;
        /** @type {Map<Json | undefined, Call>} */
        const byId = new Map();
        /** @type {Call[]} */
        const thread = [];
        for await (const row of events(file, host, coverage)) {
            const content = jsonAt(row, "message", "content");
            if (!Array.isArray(content)) continue;
            const from = jsonAt(row, "type");
            for (const block of content) {
                const type = jsonAt(block, "type"), id = jsonAt(block, "id");
                if (type === "tool_use" && id) {
                    const input = jsonAt(block, "input"), args = isJsonObject(input) ? input : {};
                    const name = jsonAt(block, "name");
                    const grep = isGrep(name, args);
                    if (grep) {
                        candidates.add(id);
                        if (from !== "assistant" || seen.has(id)) coverage.copiedGrepEvents++;
                    }
                    if (from !== "assistant" || seen.has(id)) continue;
                    seen.add(id);
                    const cwd = textOf(jsonAt(row, "cwd") ?? "");
                    /** @type {Call} */
                    const call = { tool: grep ? "fast_grep" : String(name), cwd, subagent, chars: 0 };
                    if (grep) {
                        if (typeof args.query !== "string") coverage.missingQuery++;
                        /** @type {JsonObject} */
                        const params = { action: "fast_grep" };
                        for (const key of fields) if (Object.hasOwn(args, key)) params[key] = args[key];
                        call.params = params;
                        call.base = normalize(cwd, textOf(args.project_root || "."));
                        corpus.push(JSON.stringify(params));
                    }
                    if (name === "Read" && typeof args.file_path === "string") call.read = normalize(cwd, args.file_path);
                    byId.set(id, call);
                    thread.push(call);
                } else if (from === "user" && type === "tool_result") {
                    const call = byId.get(jsonAt(block, "tool_use_id"));
                    if (!call) { if (host === "claude") coverage.unpairedResults++; continue; }
                    if (call.after !== undefined) continue;
                    const text = outputText(jsonAt(block, "content"));
                    call.chars = text.length;
                    call.after = thread.length; // Calls already in flight cannot have been triggered by this result.
                    call.error = !!jsonAt(block, "is_error");
                    if (call.base !== undefined) call.files = locations(call.base, text);
                }
            }
        }
        const hasGrep = thread.some(c => c.params);
        if (hasGrep) coverage.withGrep++;
        for (const call of thread) {
            call.withGrep = hasGrep;
            if (call.params) {
                if (call.after === undefined) coverage.missingResult++;
                const next = call.after === undefined ? [] : thread.slice(call.after);
                call.anyRead = next.findIndex(c => c.read);
                call.sameRead = next.findIndex(c => c.read && call.files?.has(c.read));
            }
            calls.push(call);
        }
    }
    coverage.unrecoveredIds = [...candidates].filter(id => !seen.has(id)).length;
    return { coverage, calls, corpus };
}

/** @param {Call[]} group @returns {Summary} */
function summary(group) {
    const grep = group.filter(c => c.params);
    const sizes = grep.filter(c => c.after !== undefined).map(c => c.chars).sort((a, b) => a - b);
    /** @type {Record<string, number>} */
    const chars = { all: 0, fast_grep: 0, Bash: 0, Read: 0 };
    for (const c of group) {
        chars.all += c.chars;
        if (["fast_grep", "Bash", "Read"].includes(c.tool)) chars[c.tool] += c.chars;
    }
    /** @param {"anyRead" | "sameRead"} key @returns {Record<string, number>} */
    const after = key => Object.fromEntries([1, 3, 5, 10, Infinity].map(n => [
        Number.isFinite(n) ? "within" + n : "ever", grep.filter(c => { const at = c[key] ?? -1; return at >= 0 && at < n; }).length,
    ]));
    return { calls: grep.length, regex: grep.filter(c => c.params?.regex === true).length,
        errors: grep.filter(c => c.error).length, withLocations: grep.filter(c => c.files?.size).length,
        medianGrepChars: sizes[Math.floor(sizes.length / 2)] ?? null, chars,
        anyRead: after("anyRead"), sameFileRead: after("sameRead") };
}
/** @param {Scan} scanned @returns {Report} */
function report({ coverage, calls, corpus }, hasNativeReads = true) {
    const result = { coverage, distinctArguments: new Set(corpus).size, all: summary(calls),
        main: summary(calls.filter(c => !c.subagent)), withGrep: summary(calls.filter(c => c.withGrep)),
        thisRepo: summary(calls.filter(c => normalize(c.cwd, ".") === normalize(root, "."))) };
    // Only Claude captures the native Read/Bash events used by this metric.
    if (!hasNativeReads) for (const row of [result.all, result.main, result.withGrep, result.thisRepo]) {
        row.chars.all = row.chars.Read = row.chars.Bash = row.sameFileRead = row.anyRead = null;
    }
    return result;
}
const digest = (/** @type {string} */ text) => createHash("sha256").update(text).digest("hex");
const Source = z.object({ all: z.object({ calls: z.number() }) });
const Stats = z.object({ corpusDigest: z.string().optional(), bySource: z.object({ claude: Source, codex: Source }).optional() });
// Source groups are contiguous. Never attach origin metadata to a request.
/** @param {string} local @returns {{ args: JsonObject, source: string }[]} */
export function readCorpus(local) {
    const text = readFileSync(path.join(local, "queries.jsonl"), "utf8");
    const statsFile = path.join(local, "stats.json");
    const stats = Stats.parse(existsSync(statsFile) ? JSON.parse(readFileSync(statsFile, "utf8")) : {});
    const lines = text.trimEnd().split("\n");
    if (stats.bySource && (stats.corpusDigest !== digest(text) ||
        stats.bySource.claude.all.calls + stats.bySource.codex.all.calls !== lines.length)) throw Error("Run extract.mjs again");
    const boundary = stats.bySource?.claude.all.calls ?? lines.length; // Older corpora were Claude-only.
    return lines.map((line, i) => {
        const args = JSON.parse(line);
        if (!isJsonObject(args)) throw Error("queries.jsonl holds a line that is not an object");
        return { args, source: i < boundary ? "claude" : "codex" };
    });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    const optional = (/** @type {string[]} */ ...parts) => {
        const dir = path.join(homedir(), ...parts);
        return existsSync(dir) ? dir : null;
    };
    const claude = await scan("claude", process.argv[2] ?? optional(".claude", "projects"));
    const codex = await scan("codex", process.argv[3] ?? (process.argv[2] ? null : optional(".codex", "sessions")));
    const corpus = claude.corpus.concat(codex.corpus);
    if (!corpus.length) throw Error("No calls to replay");
    const coverage = Object.fromEntries(Object.keys(claude.coverage).map(k => [k, claude.coverage[k] + codex.coverage[k]]));
    const stats = report({ coverage, calls: claude.calls.concat(codex.calls), corpus }, !codex.corpus.length);
    stats.bySource = { claude: report(claude), codex: report(codex, false) };
    const text = corpus.join("\n") + "\n";
    save("queries.jsonl", text);
    save("stats.json", JSON.stringify({ ...stats, corpusDigest: digest(text) }, null, 2) + "\n");
    console.log(JSON.stringify(stats));
}
