// Local only. Run with node bench/fastgrep/extract.mjs [path/to/.claude/projects].
// queries.jsonl contains private patterns and can include absolute paths. Never
// publish it. The console and stats.json contain aggregate counts only.
import { createReadStream, lstatSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const source = process.argv[2] ?? path.join(homedir(), ".claude", "projects");
const out = path.join(root, ".nreki", "fgv2");
for (const dir of [path.dirname(out), out]) {
    if (!lstatSync(dir, { throwIfNoEntry: false })) mkdirSync(dir, { mode: 0o700 });
    if (!lstatSync(dir).isDirectory()) throw Error("Refusing linked output directory");
}
function save(name, content) {
    const file = path.join(out, name);
    const prior = lstatSync(file, { throwIfNoEntry: false });
    if (prior && (!prior.isFile() || prior.nlink !== 1)) throw Error("Refusing linked output");
    writeFileSync(file, content, { mode: 0o600 });
}
function* transcripts(dir) {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name, "en"));
    for (const entry of entries) {
        const file = path.join(dir, entry.name);
        if (entry.isDirectory()) yield* transcripts(file);
        else if (entry.isFile() && entry.name.endsWith(".jsonl")) yield file;
    }
}

const coverage = { transcripts: 0, subagents: 0, withGrep: 0, invalidRows: 0, invalidGrepRows: 0,
    copiedGrepEvents: 0, missingQuery: 0, missingResult: 0, unpairedResults: 0 };
const seen = new Set(), candidates = new Set(), corpus = [];
const fields = ["query", "path", "project_root", "glob", "context_lines", "context", "-C", "ignore_case",
    "regex", "group_by", "limit", "token_budget"];
function outputText(content) {
    return Array.isArray(content) ? content.map(item => item?.text ?? "").join("\n")
        : typeof content === "string" ? content : "";
}
function normalize(cwd, name) {
    if (/^[a-z]:[\\/]/i.test(cwd) || /^[a-z]:[\\/]/i.test(name)) {
        return path.win32.resolve(cwd, name).toLowerCase();
    }
    return path.posix.resolve(cwd, name);
}
// Match paths exposed as locations, never arbitrary text in the query or snippets.
function locations(base, text) {
    const files = new Set();
    const add = rel => files.add(normalize(base, rel.trim()));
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
async function* rows(file) {
    let carry = "";
    for await (const chunk of createReadStream(file, { encoding: "utf8", highWaterMark: 256 * 1024 })) {
        const parts = (carry + chunk).split("\n");
        carry = parts.pop();
        yield* parts;
    }
    if (carry) yield carry;
}
const calls = [];
for (const file of transcripts(source)) {
    coverage.transcripts++;
    const subagent = file.split(path.sep).includes("subagents");
    if (subagent) coverage.subagents++;
    const byId = new Map(), thread = [];
    for await (const line of rows(file)) {
        if (!line.trim()) continue;
        let row;
        try { row = JSON.parse(line); }
        catch {
            coverage.invalidRows++;
            if (/"action"\s*:\s*"fast_grep"/.test(line)) coverage.invalidGrepRows++;
            continue;
        }
        if (!Array.isArray(row.message?.content)) continue;
        for (const block of row.message.content) {
            if (block?.type === "tool_use" && block.id) {
                const args = block.input ?? {}, cwd = row.cwd ?? "";
                const grep = (args.action === "fast_grep" && /(?:^|__)nreki_navigate$/.test(block.name))
                    || /(?:^|__)(?:nreki_)?fast_grep$/.test(block.name);
                if (grep) {
                    candidates.add(block.id);
                    if (row.type !== "assistant" || seen.has(block.id)) coverage.copiedGrepEvents++;
                }
                if (row.type !== "assistant" || seen.has(block.id)) continue;
                seen.add(block.id);
                const call = { tool: grep ? "fast_grep" : block.name, cwd, subagent, chars: 0 };
                if (grep) {
                    if (typeof args.query !== "string") coverage.missingQuery++;
                    call.params = { action: "fast_grep" };
                    for (const key of fields) if (Object.hasOwn(args, key)) call.params[key] = args[key];
                    call.base = normalize(cwd, args.project_root || ".");
                    corpus.push(JSON.stringify(call.params));
                }
                if (block.name === "Read" && typeof args.file_path === "string") call.read = normalize(cwd, args.file_path);
                byId.set(block.id, call);
                thread.push(call);
            } else if (row.type === "user" && block?.type === "tool_result") {
                const call = byId.get(block.tool_use_id);
                if (!call) { coverage.unpairedResults++; continue; }
                if (call.after !== undefined) continue;
                const text = outputText(block.content);
                call.chars = text.length;
                call.after = thread.length; // Calls already in flight cannot have been triggered by this result.
                call.error = !!block.is_error;
                if (call.params) call.files = locations(call.base, text);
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
            call.sameRead = next.findIndex(c => c.read && call.files.has(c.read));
        }
        calls.push(call);
    }
}
coverage.unrecoveredIds = [...candidates].filter(id => !seen.has(id)).length;

function summary(group) {
    const grep = group.filter(c => c.params);
    const sizes = grep.filter(c => c.after !== undefined).map(c => c.chars).sort((a, b) => a - b);
    const chars = { all: 0, fast_grep: 0, Bash: 0, Read: 0 };
    for (const c of group) {
        chars.all += c.chars;
        if (["fast_grep", "Bash", "Read"].includes(c.tool)) chars[c.tool] += c.chars;
    }
    const after = key => Object.fromEntries([1, 3, 5, 10, Infinity].map(n => [
        Number.isFinite(n) ? "within" + n : "ever", grep.filter(c => c[key] >= 0 && c[key] < n).length,
    ]));
    return { calls: grep.length, regex: grep.filter(c => c.params.regex === true).length,
        errors: grep.filter(c => c.error).length, withLocations: grep.filter(c => c.files?.size).length,
        medianGrepChars: sizes[Math.floor(sizes.length / 2)] ?? null, chars,
        anyRead: after("anyRead"), sameFileRead: after("sameRead") };
}
const stats = { coverage, distinctArguments: new Set(corpus).size, all: summary(calls),
    main: summary(calls.filter(c => !c.subagent)), withGrep: summary(calls.filter(c => c.withGrep)),
    thisRepo: summary(calls.filter(c => normalize(c.cwd, ".") === normalize(root, "."))) };
if (!corpus.length) throw Error("No calls to replay");
save("queries.jsonl", corpus.join("\n") + "\n");
save("stats.json", JSON.stringify(stats, null, 2) + "\n");
console.log(JSON.stringify(stats));
