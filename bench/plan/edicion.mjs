// F1d. Misma copia, dos procesos, BD separadas y sin watcher. El índice se
// actualiza explícitamente tras la escritura, como en refreshFileChunksIfStale.
// La consulta y el marcador reproducen el caso edit_context de fastgrep.
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { setTimeout as wait } from "node:timers/promises";

const script = fileURLToPath(import.meta.url);
const repo = path.resolve(import.meta.dirname, "../..");
const base = path.resolve(process.env.F0_REPO ?? path.join(repo, "../Nreki-f0"));
const data = path.join(fs.realpathSync(process.env.F1_DIR), "edicion");
const root = path.join(data, "corpus");
const manifest = JSON.parse(fs.readFileSync(path.resolve(process.env.F0_DIR, "../fgv2/public.fixture.json"), "utf8"));
const seed = path.join(data, "semilla.db");
const target = path.join(root, manifest.edit);
const query = { action: "context", query: 'rename "' + manifest.query + '"' };
const hash = value => createHash("sha256").update(value).digest("hex");
const elapsed = start => +(performance.now() - start).toFixed(3);
function memory(engine) {
    const { usedBytes, limitBytes } = engine.regexTexts.budget;
    assert(usedBytes >= 0 && usedBytes <= limitBytes);
    return { rss: process.memoryUsage().rss, usedBytes, limitBytes };
}
const isPartial = body => /^\[(Index warming|Query budget reached|Left out to stay within the time budget)/im.test(body);
assert.equal(manifest.hash, "9fd7744dab4bb02f7174d19a68f349d2d7e5be04881502eaec36d8fb537fccdc");
assert.equal(manifest.files.length, 42334);
assert.equal(manifest.edit, "tsc/internal/compiler/fileloader.go");
assert.equal(manifest.query, "resolveModuleNamesWorker");
assert.equal(process.env.NREKI_SEMANTIC, "off");
assert(!process.env.NREKI_VOYAGE_API_KEY && !process.env.VOYAGE_API_KEY);

function prepare() {
    const initial = !fs.existsSync(seed);
    fs.mkdirSync(root, { recursive: true });
    assert.equal(fs.realpathSync(root), root);
    const digest = createHash("sha256");
    for (const rel of manifest.files) {
        assert(!path.isAbsolute(rel) && !rel.split(/[\\/]/).includes(".."));
        const copy = path.join(root, rel);
        if (initial) {
            fs.mkdirSync(path.dirname(copy), { recursive: true });
            fs.copyFileSync(path.join(manifest.root, rel), copy, fs.constants.COPYFILE_EXCL);
        }
        assert(fs.lstatSync(copy).isFile() && !path.relative(root, fs.realpathSync(copy)).startsWith(".."));
        digest.update(rel).update("\0").update(fs.readFileSync(copy)).update("\0");
    }
    assert.equal(digest.digest("hex"), manifest.hash);
    return initial;
}

// Cada hijo recibe una operación a la vez. El intervalo medido empieza con
// la escritura y termina en la PRIMERA respuesta. Recuperar la respuesta
// completa, si faltó el grafo por tiempo, no entra en el cronómetro.
async function worker(kind) {
    const load = file => import(pathToFileURL(path.join(kind === "candidato" ? repo : base, "dist", file)).href);
    const { NrekiEngine } = await load("engine.js");
    const dbPath = path.join(data, kind + ".db");
    if (kind !== "crear") fs.copyFileSync(seed, dbPath);
    const engine = new NrekiEngine({ dbPath, watchPaths: [root] });
    const original = fs.readFileSync(target, "utf8");
    try {
        await engine.ensureIndexed();
        assert.equal(engine.db.getFileCount(), 32865);
        if (kind === "crear") {
            engine.shutdown();
            fs.copyFileSync(dbPath, seed, fs.constants.COPYFILE_EXCL);
            return;
        }
        // Solo el sello de la ruta editada puede haber cambiado al restaurarla.
        assert(engine.getIndexProgress().parseCount <= 1);
        const { handleContext } = await load("handlers/context-pack.js");
        const call = async () => {
            const result = await handleContext(query, { engine });
            assert(!result.isError);
            return { body: result.content[0].text, digest: hash(JSON.stringify(result)) };
        };
        await engine.db.prepareKeywordIndex();
        await engine.getDependencyGraph();
        const initial = await call();
        const mentions = text => Number(text.match(/\(any case\): (\d+) line/)?.[1] ?? 0);
        assert(!isPartial(initial.body) && mentions(initial.body) > 0);
        process.send({ initial: initial.digest, ...memory(engine) });
        while (true) {
            const [i] = await once(process, "message");
            if (i === "fin") break;
            if (i === "exacta") {
                // Sonda posterior a las mediciones. Comparar contra el SQL directo
                // y registrar si la ruta del producto delegó en chunksContaining.
                const holder = await engine.passageIndex(() => true);
                const sql = engine.db.chunksContaining.bind(engine.db);
                let calls = 0;
                engine.db.chunksContaining = (...args) => { calls++; return sql(...args); };
                const accepts = engine.db.chunkScope(file => !engine.isUnreadable(file));
                const matches = code => code.includes(manifest.query);
                const args = [manifest.query, 200];
                const via = holder.holding(...args, matches);
                const direct = sql(...args, accepts, matches);
                assert.deepEqual(via, direct);
                process.send({ calls, rows: via.rows.length, total: via.total, ...memory(engine) });
                continue;
            }
            const next = original + "\n// " + manifest.query + " FGV2_LATENCY_context_" + String(i).padStart(5, "0") + "\n";
            const start = performance.now();
            fs.writeFileSync(target, next);
            assert(await engine.refreshFileChunksIfStale(target, next));
            const ready = performance.now();
            const response = await call();
            const contextMs = elapsed(ready), totalMs = elapsed(start);
            const omitted = /Left out to stay within the time budget: .*dependency graph/i.test(response.body);
            const partial = isPartial(response.body);
            const graph = await engine.getDependencyGraph();
            const full = partial ? await call() : response;
            assert(!isPartial(full.body) && mentions(full.body) === mentions(initial.body) + 1);
            assert(!engine.db.fileNeedsUpdate(target, next));
            assert(graph.tiers.has(manifest.edit));
            // Dejar que el guardado diferido termine antes de alternar.
            await wait(Math.max(0, 1250 - elapsed(ready)));
            process.send({ i, readyMs: +(ready - start).toFixed(3), contextMs, totalMs,
                graphMs: engine.graphMs, omitted, partial, digest: full.digest, ...memory(engine) });
        }
    } finally {
        if (kind !== "crear") engine.shutdown();
    }
}

function launch(kind) {
    const env = Object.fromEntries(Object.entries(process.env)
        .filter(([key]) => !/^(NREKI_|VOYAGE_|OPENAI_|ANTHROPIC_|NODE_OPTIONS$)/i.test(key)));
    Object.assign(env, { NREKI_SEMANTIC: "off", NREKI_TRUST_DIR: path.join(data, "trust"),
        NREKI_USER_HOME: path.join(data, "home"), NREKI_PROJECT_ROOT: root });
    return fork(script, ["--worker", kind], { env, cwd: root, windowsHide: true });
}

function receive(child) {
    return new Promise((resolve, reject) => {
        const quit = code => reject(Error("Terminó el motor, código " + code));
        child.once("exit", quit);
        child.once("message", result => { child.off("exit", quit); resolve(result); });
    });
}

function summarize(rows) {
    const summary = { n: rows.length, sinGrafo: rows.filter(r => r.omitted).length,
        porPlazo: rows.filter(r => r.partial).length };
    for (const key of ["readyMs", "contextMs", "totalMs", "graphMs", "rss", "usedBytes", "limitBytes"]) {
        const sorted = rows.map(r => r[key]).sort((a, b) => a - b);
        summary[key] = [.50, .95].map(p => sorted[Math.ceil(p * sorted.length) - 1]);
    }
    return summary;
}

async function main() {
    const n = Number(process.argv[2] ?? 30);
    assert(Number.isSafeInteger(n) && n > 0);
    const initial = prepare();
    fs.mkdirSync(path.join(data, "home"), { recursive: true });
    if (initial) assert.equal((await once(launch("crear"), "exit"))[0], 0);
    const original = fs.readFileSync(target);
    const times = fs.statSync(target);
    const children = {}, samples = { control: [], candidato: [] };
    try {
        const before = [];
        for (const kind of Object.keys(samples)) {
            children[kind] = launch(kind);
            before.push(await receive(children[kind]));
            console.log(kind, "listo", before.at(-1).rss);
        }
        assert.equal(before[0].initial, before[1].initial, "Cambió la respuesta antes de la edición");
        for (let i = 0; i < n; i++) {
            const order = Object.keys(samples);
            if (i % 2) order.reverse();
            for (const kind of order) {
                const child = children[kind];
                const pending = receive(child);
                child.send(i);
                samples[kind].push(await pending);
            }
            console.log(i + 1, ...Object.values(samples).map(rows => rows[i].totalMs));
        }
        const mismatches = samples.control.filter((row, i) => row.digest !== samples.candidato[i].digest).length;
        const exacta = {};
        for (const [kind, child] of Object.entries(children)) {
            const pending = receive(child);
            child.send("exacta");
            exacta[kind] = await pending;
        }
        const summary = { control: summarize(samples.control), candidato: summarize(samples.candidato), mismatches, exacta };
        const file = path.join(data, "edicion-" + n + ".json");
        fs.writeFileSync(file, JSON.stringify({ summary, samples, before, fixture: manifest.hash }, null, 2));
        console.log(summary);
        assert.equal(mismatches, 0);
    } finally {
        await Promise.all(Object.values(children).filter(child => child.connected).map(async child => {
            const exit = once(child, "exit");
            child.send("fin");
            await exit;
        }));
        fs.writeFileSync(target, original);
        fs.utimesSync(target, times.atime, times.mtime);
    }
}

if (process.argv[2] === "--worker") {
    try { await worker(process.argv[3]); } finally { process.disconnect(); }
} else await main();
