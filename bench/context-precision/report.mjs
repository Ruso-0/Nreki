// Offline only. No engine import, project access or handler invocation.
/// <reference lib="es2023.array" />
/// <reference lib="es2024.collection" />
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { get_encoding } from "tiktoken";
import { z } from "zod";

const Answer = z.object({
    ms: z.number(), error: z.boolean().optional(), exception: z.boolean().optional(), text: z.string(),
    stages: z.object({ partial: z.boolean().optional(), searchMs: z.number().optional(), symbolLookupMs: z.number().optional() }).optional(),
    relations: z.array(z.tuple([z.number(), z.number(), z.number()])).optional(),
});
export const Row = z.object({
    id: z.string(), lang: z.string(), input: z.string(), order: z.string(), prepareMs: z.number().optional(),
    A: Answer, B: Answer, C: Answer,
});
export const Gold = z.record(z.string(), z.array(z.string()));
const Manifest = z.array(z.tuple([z.string(), z.string(), z.string(), z.string()]));
// The inputs are hashed as they were read, so they are checked in place instead of rebuilt.
const Input = z.object({ id: z.string(), lang: z.string(), prompt: z.string(), terms: z.array(z.string()) });
/** @param {import("../../src/utils/json.js").Json} value @returns {value is z.infer<typeof Input>[]} */
const isInputs = value => z.array(Input).safeParse(value).success;

/** @typedef {z.infer<typeof Row>} Row */
/** @typedef {"top1" | "top3" | "anyCode" | "anyNamed" | "allNamed"} Quality */
/** @typedef {ReturnType<typeof score>} Score */
/** @typedef {Score & { ms: number }} Timed */
/** @typedef {{ id: string, lang: string, A: Timed, B: Timed, C: Timed, same: boolean }} Scored */
/** @typedef {Pick<Score, "top1" | "top3" | "ranges" | "anyNamed" | "allNamed" | "tokens" | "timeout">} Detail */
/** @typedef {{ phase: string, all: ReturnType<typeof aggregate>,
 *   byLanguage: Record<string, ReturnType<typeof aggregate>>, prepareMs: ReturnType<typeof stats>,
 *   pilot?: { id: string, sameAC: boolean, A: Detail, B: Detail }[] }} Report */


const digest = (/** @type {string} */ value) => createHash("sha256").update(value).digest("hex");
const normalize = (/** @type {string} */ file) => file.replaceAll("\\", "/");
const round = (/** @type {number} */ n) => Math.round(n * 1000) / 1000;

/** @param {string} line */
function header(line) {
    const span = /^\/\/ (.+?):L(\d+)-L(\d+)(?:\s|$)/.exec(line);
    if (span) return { file: normalize(span[1]), first: +span[2], last: +span[3] };
    const whole = /^\/\/ (.+?) \((?:whole file, )?(\d+)L\)(?:\s|$)/.exec(line);
    if (whole) return { file: normalize(whole[1]), first: 1, last: +whole[2] };
    return null;
}

// File and range in a code heading, not an inline import warning, pointer or list.
// A heading can describe the enclosing symbol when only a window is delivered.
/** @param {string} text */
export function shown(text) {
    /** @type {{ file: string, first: number, last: number }[]} */
    const found = [];
    const lines = text.replaceAll("\r\n", "\n").split("\n");
    let inside = false, helpers = false;
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (line === "```") {
            inside = !inside;
            helpers = inside && lines[i - 1] === "what that code imports (short definitions):";
            continue;
        }
        if (!inside || (!helpers && lines[i - 1] !== "```" && lines[i - 1] !== "")) continue;
        const place = header(line);
        if (!place || /over budget, not shown:|; signature\)/.test(line)) continue;
        let j = i + 1;
        while (lines[j]?.startsWith("// [Engram ")) j++;
        /** @type {string[]} */
        const body = [];
        while (j < lines.length && lines[j] !== "```" && !header(lines[j])) body.push(lines[j++]);
        if (!body.join("").trim() || body[0].startsWith("// same code as ") ||
            body.some(row => /^\/\/ (?:… \d+ lines:|full body:) compress focus:/.test(row))) continue;
        found.push(place);
    }
    return found;
}

/** @param {string} text @param {string} file */
function mentions(text, file) {
    for (let pos = text.indexOf(file); pos >= 0; pos = text.indexOf(file, pos + 1)) {
        const before = text[pos - 1] ?? " ", after = text[pos + file.length] ?? " ";
        if (/[\s"'`(\[{,]/.test(before) && /[\s"'`:;,\])}]/.test(after)) return true;
    }
    return false;
}

/**
 * @param {{ text: string, ms?: number, exception?: boolean, error?: boolean,
 *   stages?: { partial?: boolean } | undefined }} answer
 * @param {string[]} gold @param {(text: string) => number} encode
 */
export function score(answer, gold, encode) {
    const { text, ms, exception, error, stages } = answer;
    const ok = !exception && !error;
    const targets = new Set(gold.map(normalize));
    const blocks = ok ? shown(text) : [];
    const paths = [...new Set(blocks.map(b => b.file))];
    const ranges = blocks.filter(b => targets.has(b.file)).map(({ file, first, last }) =>
        ({ position: paths.indexOf(file) + 1, first, last }));
    const response = normalize(text);
    const named = ok ? [...targets].filter(f => paths.includes(f) || mentions(response, f)).length : 0;
    const timeout = !!stages?.partial || /^(?:\[(?:Index warming|Query budget reached|Left out to stay within the time budget)|Exact search reached .* limit|Error: .*?(?:timed out|timeout|time budget))/im.test(text);
    return {
        top1: targets.has(paths[0]), top3: paths.slice(0, 3).some(f => targets.has(f)),
        anyCode: ranges.length > 0, anyNamed: named > 0, allNamed: named === targets.size,
        noCode: paths.length === 0, empty: !text.trim(), exception: !!exception, error: !!error, timeout,
        ms, tokens: encode(text), ranges,
    };
}

/** @param {number[]} values */
function stats(values) {
    if (!values.length) return null;
    const sorted = values.toSorted((a, b) => a - b);
    const at = (/** @type {number} */ p) => round(sorted[Math.ceil(p * sorted.length) - 1]);
    return { n: sorted.length, total: round(sorted.reduce((a, b) => a + b, 0)), p50: at(.5), p95: at(.95) };
}

/** @type {Quality[]} */
const quality = ["top1", "top3", "anyCode", "anyNamed", "allNamed"];
/** @type {(Quality | "noCode" | "empty" | "exception" | "error" | "timeout")[]} */
const fields = [...quality, "noCode", "empty", "exception", "error", "timeout"];
/** @param {Scored[]} rows */
function aggregate(rows) {
    const select = (/** @type {"A" | "B" | "C"} */ arm) => {
        const data = rows.map(r => r[arm]);
        const counts = Object.fromEntries(fields.map(k => [k, data.filter(d => d[k]).length]));
        return { ...counts, ms: stats(data.map(d => d.ms)), tokens: stats(data.map(d => d.tokens)) };
    };
    const pairs = Object.fromEntries(quality.map(k => [k, {
        won: rows.filter(r => r.B[k] && !r.A[k]).length,
        lost: rows.filter(r => !r.B[k] && r.A[k]).length,
    }]));
    return {
        n: rows.length, A: select("A"), B: select("B"), C: select("C"), pairs,
        sameAC: rows.filter(r => r.same).length,
        differentACWithoutDeadline: rows.filter(r => !r.same && !r.A.timeout && !r.C.timeout).length,
        noiseMs: stats(rows.map(r => Math.abs(r.A.ms - r.C.ms))),
    };
}

/**
 * @param {Row[]} records @param {z.infer<typeof Input>[]} inputs @param {z.infer<typeof Gold>} gold
 * @param {z.infer<typeof Manifest>} manifest @param {string} phase @param {(text: string) => number} encode
 */
export function report(records, inputs, gold, manifest, phase, encode) {
    assert(["pilot", "main"].includes(phase));
    const expected = manifest.filter(([, split]) => split === phase);
    const ids = new Set(expected.map(([id]) => id));
    assert.equal(ids.size, phase === "pilot" ? 8 : 92);
    assert.equal(inputs.length, ids.size);
    assert.equal(records.length, ids.size);
    assert.equal(Object.keys(gold).length, ids.size);
    const byId = new Map(inputs.map(r => [r.id, r]));
    for (const [id, , lang, hash] of expected) {
        const task = byId.get(id);
        assert(/^p-[0-9a-f]+$/.test(id) && task?.lang === lang && ["en", "es"].includes(lang));
        assert(gold[id].length && gold[id].every(f => typeof f === "string" && f.length));
        assert(digest(JSON.stringify([task.prompt, task.terms, gold[id]])) === hash, "Changed input");
    }
    const rows = records.map((r, i) => {
        assert(ids.delete(r.id) && r.lang === byId.get(r.id)?.lang);
        assert(r.input === digest(JSON.stringify(byId.get(r.id))));
        assert.equal(r.order, ["ABC", "BCA", "CAB"][i % 3]);
        const arm = (/** @type {"A" | "B" | "C"} */ key) => ({ ...score(r[key], gold[r.id], encode), ms: r[key].ms });
        const same = !r.A.exception && !r.C.exception && r.A.error === r.C.error &&
            Buffer.from(r.A.text).equals(Buffer.from(r.C.text));
        return { id: r.id, lang: r.lang, A: arm("A"), B: arm("B"), C: arm("C"), same };
    });
    const languages = Map.groupBy(rows, r => r.lang);
    /** @type {Report} */
    const out = {
        phase, all: aggregate(rows),
        byLanguage: Object.fromEntries([...languages].map(([lang, list]) => [lang, aggregate(list)])),
        prepareMs: stats(records.flatMap(r => r.prepareMs === undefined ? [] : [r.prepareMs])),
    };
    if (phase === "pilot") {
        const detail = (/** @type {Score} */ arm) => ({ top1: arm.top1, top3: arm.top3, ranges: arm.ranges,
            anyNamed: arm.anyNamed, allNamed: arm.allNamed, tokens: arm.tokens, timeout: arm.timeout });
        out.pilot = rows.map(r => ({ id: r.id, sameAC: r.same, A: detail(r.A), B: detail(r.B) }));
    }
    return out;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    const phase = process.argv[2];
    assert(["pilot", "main"].includes(phase));
    const lab = path.resolve("D:/Nreki/.nreki/plan/context-precision-v2");
    const read = (/** @type {string} */ name) => fs.readFileSync(path.join(lab, phase + name), "utf8");
    const records = read(".ndjson").trim().split("\n").map(line => Row.parse(JSON.parse(line)));
    const manifest = Manifest.parse(JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "inputs.json"), "utf8")));
    const enc = get_encoding("o200k_base");
    try {
        const inputs = JSON.parse(read(".json"));
        assert(isInputs(inputs), "Unexpected shape of " + phase + ".json");
        const out = report(records, inputs, Gold.parse(JSON.parse(read("-gold.json"))), manifest,
            phase, text => enc.encode_ordinary(text).length);
        const file = path.join(lab, phase + "-summary.json");
        const saved = JSON.stringify(out, null, 2) + "\n";
        if (fs.existsSync(file)) assert(fs.readFileSync(file, "utf8") === saved, "Summary changed");
        else fs.writeFileSync(file, saved, { flag: "wx" });
        console.log(JSON.stringify(out.all));
    } finally {
        enc.free();
    }
}
