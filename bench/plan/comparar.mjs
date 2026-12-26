// Ejemplo: node bench/plan/comparar.mjs a b. Los datos privados se quedan en F0_DIR.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { z } from "zod";
import { dir, groups, counts, corpus, sha, isSaved } from "./semillas.mjs";

const Totales = z.object({ corpus: z.string(), calls: z.number(), partial: z.number(), errors: z.number(),
    receipts: z.string().nullable().optional() });
const Tools = z.object({ result: z.json() });
/** @typedef {import("zod").infer<typeof import("./semillas.mjs").Saved>} Saved */

const [left, right] = process.argv.slice(2);
assert(left !== right && [left, right].every(n => n && /^[a-z0-9-]+$/.test(n)));
const expected = groups.flatMap(({ name, queries }) => queries.map(({ args, source }, index) =>
    ({ name, index, args, source })));
const id = (/** @type {{ name: string, index: number }} */ r) => r.name + "/" + r.index;
/** @param {string} run */
function load(run) {
    const folder = path.join(dir, "referencias", run);
    const read = (/** @type {string} */ file) => fs.readFileSync(path.join(folder, file), "utf8");
    const stats = Totales.parse(JSON.parse(read("totales.json")));
    assert.equal(stats.corpus, sha(corpus));
    assert.equal(stats.calls, expected.length);
    /** @type {Map<string, Saved>} */
    const rows = new Map();
    /** @type {Set<string>} */
    const partial = new Set();
    for (const file of ["respuestas.jsonl", "plazos.jsonl"]) {
        for (const line of read(file).split("\n").filter(Boolean)) {
            const row = JSON.parse(line);
            assert(isSaved(row), "Respuesta con otra forma en " + file);
            assert(!rows.has(id(row)), "Repetida " + id(row));
            assert.equal(row.response.jsonrpc, "2.0");
            assert(Array.isArray(row.response.result.content));
            rows.set(id(row), row);
            if (file === "plazos.jsonl") partial.add(id(row));
        }
    }
    assert.equal(rows.size, expected.length);
    assert.equal(partial.size, stats.partial);
    const tools = Tools.parse(JSON.parse(read("tools-list.json"))).result;
    const prefix = JSON.parse(read("prefijo.json"));
    return { rows, stats, partial, prefix, tools };
}
const a = load(left), b = load(right);
const fixed = !!(a.stats.receipts && b.stats.receipts);
if (fixed) assert.equal(a.stats.receipts, b.stats.receipts, "Se usaron semillas de recibos distintas");
assert.deepEqual(a.prefix, b.prefix);
assert.equal(JSON.stringify(a.tools), JSON.stringify(b.tools));
const summary = { counts, calls: expected.length, rawResultDifferences: 0, transportIdDifferences: 0,
    receiptDifferences: 0, equalFull: 0, partial: [a.partial.size, b.partial.size], bothPartial: 0,
    differentPartial: 0, differentClass: 0, differentFull: 0, errors: [a.stats.errors, b.stats.errors], fullDigest: "" };
/** @type {{ key: string, partial: boolean[], pos: number, a: string, b: string }[]} */
const issues = [];
// Sustituir solo los 5 bytes aleatorios del recibo. Conservar número, orden y todos los demás bytes.
/** @param {Saved["response"]["result"]} result */
function normalize(result) {
    if (fixed) return JSON.stringify(result);
    const copy = structuredClone(result);
    for (const part of copy.content) {
        if (part.type !== "text") continue;
        assert(part.text !== undefined, "Parte de texto sin texto");
        part.text = part.text.replace(/^Read receipt: [0-9a-f]{10}(?=-\d+\r?$)/gm,
            "Read receipt: <session>");
    }
    return JSON.stringify(copy);
}
const digest = createHash("sha256");
for (const request of expected) {
    const key = id(request);
    const [x, y] = [a, b].map(run => {
        const row = run.rows.get(key);
        assert(row && row.source === request.source && JSON.stringify(row.args) === JSON.stringify(request.args), key);
        return row.response;
    });
    summary.transportIdDifferences += +(x.id !== y.id);
    const raw = JSON.stringify(x.result) !== JSON.stringify(y.result);
    summary.rawResultDifferences += +raw;
    const nx = normalize(x.result), ny = normalize(y.result);
    if (raw && nx === ny) summary.receiptDifferences++;
    const pa = a.partial.has(key), pb = b.partial.has(key);
    digest.update(JSON.stringify([key, request.args, pa, pa ? null : nx]) + "\n");
    if (pa && pb) summary.bothPartial++;
    if (pa !== pb) summary.differentClass++;
    else if (pa && nx !== ny) summary.differentPartial++;
    else if (!pa && nx !== ny) summary.differentFull++;
    else if (!pa) summary.equalFull++;
    if (nx !== ny || pa !== pb) {
        let pos = 0;
        while (pos < nx.length && nx[pos] === ny[pos]) pos++;
        issues.push({ key, partial: [pa, pb], pos, a: nx.slice(Math.max(0, pos - 35), pos + 100),
            b: ny.slice(Math.max(0, pos - 35), pos + 100) });
    }
}
summary.fullDigest = digest.digest("hex");
const output = path.join(dir, "referencias", left + "-" + right);
fs.writeFileSync(output + ".json", JSON.stringify(summary, null, 2));
fs.writeFileSync(output + "-detalle.json", JSON.stringify(issues, null, 2));
console.log(summary);
if (summary.differentClass || summary.differentFull || summary.differentPartial) process.exitCode = 1;
