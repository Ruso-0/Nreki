// F0. Solo copias bajo .nreki/plan. No se ejecuta código de los corpus.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { z } from "zod";
import { setting } from "../built.mjs";
import { readCorpus } from "../fastgrep/extract.mjs";

const Args = z.object({ action: z.string() }).catchall(z.json());
const Consultas = z.object({ totales: z.json(), reales: z.array(z.object({ fuente: z.string(), args: Args })),
    selladas: z.array(z.object({ id: z.string(), form: z.string(), arbol: z.string(), args: Args })) });
const Audit = z.object({ cases: z.record(z.string(), z.record(z.string(), z.json())) });
const Fixture = z.object({ files: z.array(z.string()), revision: z.string(), hash: z.string(), edit: z.string(), root: z.string() });
const Listo = z.object({ files: z.number() });
/** @typedef {z.infer<typeof Args>} Args */
/** @typedef {{ source: string, args: Args, change?: string | undefined }} Row */
/** @param {import("../../src/utils/json.js").Json} value @returns {value is Args} */
const isArgs = value => Args.safeParse(value).success;

const base = "764c167a472865a53f38a57da53ad9fea5a3246a";
const git = (/** @type {string[]} */ ...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
assert.equal(git("rev-parse", base), base);
git("diff", "--exit-code", base, "--", "src", "tests", "scripts", "templates");
const dir = fs.realpathSync(setting("F0_DIR"));
assert.equal(path.basename(dir), "plan");
assert.equal(path.basename(path.dirname(dir)), ".nreki");
const fg = path.resolve(dir, "../fgv2");
const json = (/** @type {string} */ file) => JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
const { selladas, reales, totales } = Consultas.parse(json(path.join(dir, "consultas.json")));
const audit = Audit.parse(json(path.resolve(dir, "../auditoria-context-20261221/master.json")));
const grep = readCorpus(fg);
const ts = Fixture.parse(json(path.join(fg, "public.fixture.json")));
assert.equal(grep.length, 372);
assert.equal(ts.files.length, 42334);
assert.equal(ts.revision, "fa381208a351c8293d38ea796aed80374e92b87a");
assert.equal(ts.hash, "9fd7744dab4bb02f7174d19a68f349d2d7e5be04881502eaec36d8fb537fccdc");
const targets = path.join(dir, "copias");
const out = path.join(dir, "corpus.json");
assert(!fs.existsSync(out), "Ya hay un corpus congelado");
fs.mkdirSync(targets, { recursive: true });

/** @param {string} from @param {string} to @param {string[]} files */
function copy(from, to, files) {
    const hash = createHash("sha256");
    for (const rel of files) {
        assert(!path.isAbsolute(rel) && !rel.split(/[\\/]/).includes(".."));
        const file = path.join(from, rel);
        assert(fs.lstatSync(file).isFile() && !path.relative(fs.realpathSync(from), fs.realpathSync(file)).startsWith(".."));
        const content = fs.readFileSync(file);
        hash.update(rel).update("\0").update(content).update("\0");
        const dest = path.join(to, rel);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        if (fs.existsSync(dest)) assert(fs.readFileSync(dest).equals(content), "La copia cambió: " + rel);
        else fs.writeFileSync(dest, content, { flag: "wx" });
    }
    return hash.digest("hex");
}
/** @type {{ name: string, files: number, hash: string, queries: Row[] }[]} */
const groups = [];
/** @param {string} name @param {string} source @param {string[]} files @param {Row[]} queries */
function group(name, source, files, queries) {
    const hash = copy(source, path.join(targets, name), files);
    groups.push({ name, files: files.length, hash, queries });
    return hash;
}
const context = (/** @type {string} */ query, /** @type {string[]} */ ...terms) =>
    ({ action: "context", query, ...(terms.length ? { terms } : {}) });
const outline = (/** @type {string} */ file) => ({ action: "outline", path: file, include_raw: false });
const search = (/** @type {string} */ query) => ({ action: "search", query });
const row = (/** @type {string} */ source, /** @type {Args} */ args, /** @type {string | undefined} */ change = undefined) =>
    ({ source, args, change });
const tracked = (/** @type {string[]} */ ...dirs) => git("ls-files", "--", ...dirs).split("\n");
const src = tracked("src").map(f => f.slice(4));
/** @type {{ name: string, file: string }[]} */
const symbols = [];
for (const file of src) {
    const text = fs.readFileSync(path.join("src", file), "utf8");
    const match = text.match(/^export (?:async )?(?:function|class|const|interface|type) (\w{5,})/m);
    const name = match?.[1];
    if (name && !symbols.some(x => x.name === name)) symbols.push({ name, file });
}
assert(symbols.length >= 72);
const queries = Object.values(audit.cases).map(args => row("auditoria", { action: "context", ...args }));
assert.equal(queries.length, 6);
for (const { fuente, args } of reales) queries.push(row(fuente, args));
for (const { file, name } of symbols.slice(0, 72)) {
    queries.push(row("simbolo", context("Revisar la definición de " + name + " en " + file, name)));
    queries.push(row("simbolo", search(name)), row("simbolo", outline(file)));
}
group("nreki", "src", src, queries);
group("grep", ".", tracked("src", "tests", "scripts"), grep.map(q => {
    assert(isArgs(q.args));
    assert.equal(q.args.action, "fast_grep");
    return row(q.source, q.args);
}));

const edges = path.join(targets, "bordes");
fs.mkdirSync(edges, { recursive: true });
/** @type {Row[]} */
const variants = [];
/** @type {[file: string, name: string, value: string, eol: string][]} */
const bordes = [
    ["lf.ts", "lineaLF", "piñón", "\n"], ["crlf.ts", "lineaCRLF", "piñón", "\r\n"],
    ["unicode.ts", "calcularÁrea", "東京 🧭 café", "\n"], ["privado.ts", "datoPrivado", "F0_OCULTO", "\n"],
    ["cambio.ts", "datoMutable", "F0_ANTES", "\n"],
];
for (const [file, name, value, eol] of bordes) {
    const body = ["export function " + name + "() {", "    return " + JSON.stringify(value) + ";", "}", ""].join(eol);
    fs.writeFileSync(path.join(edges, file), body);
    if (file === "cambio.ts") fs.utimesSync(path.join(edges, file), 1770000000, 1770000000);
    const args = context("¿Qué devuelve " + name + " en " + file + "?", name);
    variants.push(row(file, args, file === "privado.ts" ? "deny" : undefined));
    if (file === "cambio.ts") variants.push(row(file, args, "edit"));
}
group("bordes", edges, fs.readdirSync(edges).filter(f => f.endsWith(".ts")).sort(), variants);
const ids = [...new Set(selladas.map(q => q.id))];
assert.equal(ids.length, 59);
for (const [i, id] of ids.entries()) {
    const pair = selladas.filter(q => q.id === id);
    assert.deepEqual(pair.map(q => q.form).sort(), ["completo", "titulo"]);
    const root = pair[0].arbol;
    const files = fs.readdirSync(root, { recursive: true, withFileTypes: true })
        .filter(f => f.isFile() && f.name !== ".listo")
        .map(f => path.relative(root, path.join(f.parentPath, f.name)).replaceAll("\\", "/")).sort();
    assert.equal(files.length, Listo.parse(json(path.join(root, ".listo"))).files);
    group("c300-" + i, root, files, pair.map(q => row("c300-" + q.form, q.args)));
}
const probes = ["resolveModuleNamesWorker", "CheckerPool", "SourceFile"].flatMap((term, i) => [
    row("typescript", context("Locate " + term + " in the compiler", term)), row("typescript", search(term)),
    row("typescript", outline([ts.edit, "tsc/internal/compiler/checkerpool.go", "tsc/internal/compiler/emitter.go"][i])),
]);
assert.equal(group("typescript", ts.root, ts.files, probes), ts.hash);
/** @type {Record<string, number>} */
const counts = {};
for (const { queries } of groups) for (const { args } of queries) counts[args.action] = (counts[args.action] ?? 0) + 1;
assert(counts.context >= 300 && counts.search >= 50 && counts.outline >= 50);
fs.writeFileSync(out, JSON.stringify({ base, counts, totales, groups }), { flag: "wx" });
console.log({ groups: groups.length, counts, totales, typescript: ts.hash });
