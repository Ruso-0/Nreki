// F1. Dos procesos con la misma copia y la misma semilla. Nunca dos consultas simultáneas.
/// <reference lib="es2024.promise" />
import assert from 'node:assert/strict';
import { execFileSync, fork } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { load, setting } from '../built.mjs';

/** @typedef {import('../../src/engine.js').NrekiEngine} NrekiEngine */
/** @typedef {import('../../src/database.js').NrekiDB} NrekiDB */
/** @typedef {import('../../src/router.js').McpToolResponse} McpToolResponse */
/** @typedef {import('@modelcontextprotocol/sdk/client/index.js').Client} Client */
/** @typedef {import('../../src/utils/json.js').Json} Json */
// zod se carga solo donde se usa: cargarlo en el preload cambiaría el arranque que se mide.
const shapesOf = async () => {
    const { z } = await import('zod');
    const Case = z.object({ query: z.string(), terms: z.array(z.string()).optional() }).catchall(z.json());
    const Reply = z.object({ isError: z.boolean().optional(), content: z.array(z.object({ text: z.string().optional() })) });
    const Order = z.object({ c: Case.optional(), stages: z.boolean().optional(), close: z.boolean().optional() });
    const Usage = z.object({ rss: z.number(), heapTotal: z.number(), heapUsed: z.number(), external: z.number(),
        arrayBuffers: z.number() });
    const Memory = z.object({ before: Usage, after: Usage });
    const Message = z.object({ live: z.boolean().optional(), hash: z.string().optional(),
        data: z.record(z.string(), z.union([z.number(), z.boolean(), Usage])).optional() });
    return { z, Case, Reply, Order, Usage, Memory, Message };
};
/** @typedef {Awaited<ReturnType<typeof shapesOf>>} Shapes */
/** @type {Shapes} */
let shapes;
/** @typedef {import('zod').infer<Shapes['Case']>} Case */
/** @typedef {{ holding: number, byWords: number, fileTokens: number, otherTokens: number, encodes: number }} Stages */
/** @typedef {{ cwd: string, env: Record<string, string> }} Options */
/**
 * @typedef {{ repo: string, clientInfo: { name: string, version: string }, tool: string,
 *   pairs: (xs: number[]) => number[], fingerprint: (root: string) => string, cases: Record<string, Case>,
 *   prefix?: string }} Config
 */
/** @typedef {{ call: (c: Case, stages?: boolean) => Promise<import('zod').infer<Shapes['Message']>>, close: () => Promise<void> }} Engine */
/**
 * @typedef {{ launch: number, connected: number, ready: Promise<number>,
 *   call: (c: Case) => Promise<{ data: { elapsed: number }, hash: string }>, close: () => Promise<void> }} Server
 */

const self = fileURLToPath(import.meta.url);
const now = () => performance.now();
const clock = () => performance.timeOrigin + now();
const round = (/** @type {number} */ n) => +n.toFixed(3);
const digest = (/** @type {McpToolResponse | Awaited<ReturnType<Client['callTool']>>} */ obj) =>
    createHash('sha256').update(JSON.stringify(obj)).digest('hex');
const distOf = (/** @type {string} */ base) => pathToFileURL(path.join(base, 'dist') + path.sep);
const rms = () => process.memoryUsage.rss() / 2 ** 20;
/** @param {Parameters<typeof digest>[0]} r */
function checked(r) {
    const answer = shapes.Reply.parse(r);
    assert(!answer.isError && answer.content[0]?.text && !/partial coverage|time budget|Index warming/.test(answer.content[0].text),
        'Respuesta de latencia parcial o fallida');
    return digest(r);
}

// Preloads de sesiones auxiliares. La medición MCP de conexión y primera petición
// se ejecuta siempre sin ellos. El marcador usa la misma escala temporal en padre e hijo.
if (process.env.F1_OBSERVE === 'ready') {
    const { NrekiDB } = await load(distOf(setting('F1_BUILD')), 'database.js');
    const prepare = NrekiDB.prototype.prepareKeywordIndex;
    let sent = false;
    /** @this {InstanceType<typeof NrekiDB>} @param {Parameters<typeof prepare>} args */
    NrekiDB.prototype.prepareKeywordIndex = async function (...args) {
        const result = await prepare.apply(this, args);
        if (!sent) {
            sent = true;
            process.stderr.write('\nF1READY=' + clock() + '\n');
        }
        return result;
    };
} else if (process.env.F1_OBSERVE === 'receipts') {
    // La raíz del fixture difiere de las de recibos.mjs. Reutilizar su prefijo para
    // que ambos MCP descuenten los mismos tokens antes de comparar los resultados.
    const { SessionOutput } = await load(distOf(setting('F1_BUILD')), 'session-output.js');
    const remember = SessionOutput.prototype.remember;
    const prefix = setting('F1_PREFIX');
    assert(/^[0-9a-f]{10}$/.test(prefix));
    /** @this {InstanceType<typeof SessionOutput>} @param {Parameters<typeof remember>} args */
    SessionOutput.prototype.remember = function (...args) {
        this["prefix"] = prefix;
        return remember.apply(this, args);
    };
}

if (!process.env.F1_OBSERVE) shapes = await shapesOf();

// El perfil de etapas se ejecuta DESPUÉS de las muestras sin instrumentación y de RSS.
/** @param {NrekiEngine} engine @param {string} root @param {typeof import('../../src/utils/load-package.js').loadPackage} loadPackage */
function profile(engine, root, loadPackage) {
    /** @type {Set<string>} */
    const whole = new Set();
    for (const name of fs.readdirSync(root, { recursive: true, encoding: 'utf8' })) {
        if (name.startsWith('.nreki')) continue;
        const file = path.join(root, name);
        if (!fs.statSync(file).isFile()) continue;
        const text = fs.readFileSync(file, 'utf8');
        whole.add(text);
        whole.add(text.replace(/\r\n/g, '\n'));
    }
    /** @type {Stages} */
    let metrics;
    const { Tiktoken } = loadPackage('tiktoken');
    const encode = Tiktoken.prototype.encode_ordinary;
    /** @this {import('tiktoken').Tiktoken} @param {string} text @param {[]} args */
    Tiktoken.prototype.encode_ordinary = function (text, ...args) {
        const file = whole.has(text), start = now();
        const value = encode.call(this, text, ...args);
        metrics[file ? 'fileTokens' : 'otherTokens'] += now() - start;
        if (file) metrics.encodes++;
        return value;
    };
    const passageIndex = engine.passageIndex.bind(engine);
    /**
     * @template {(string | number | ((code: string) => boolean) | Map<string, number> | undefined)[]} A
     * @template R
     * @param {(...args: A) => R} original @param {'holding' | 'byWords'} method
     */
    const timed = (original, method) => (/** @type {A} */ ...args) => {
        const start = now();
        const result = original(...args);
        metrics[method] += now() - start;
        return result;
    };
    engine.passageIndex = async (/** @type {Parameters<NrekiEngine['passageIndex']>} */ ...args) => {
        const view = await passageIndex(...args);
        view.holding = timed(view.holding.bind(view), 'holding');
        view.byWords = timed(view.byWords.bind(view), 'byWords');
        return view;
    };
    return () => metrics = { holding: 0, byWords: 0, fileTokens: 0, otherTokens: 0, encodes: 0 };
}

/** @param {string} base @param {string} mode */
async function engineWorker(base, mode) {
    const { NrekiEngine } = await load(distOf(base), 'engine.js');
    const { handleContext } = await load(distOf(base), 'handlers/context-pack.js');
    assert(process.send);
    const root = process.cwd();
    const e = new NrekiEngine({ dbPath: path.join(root, '.nreki.db'), watchPaths: [root] });
    const run = (/** @type {Case} */ c) => handleContext({ action: 'context', ...c }, { engine: e });
    if (mode === 'memoria') assert.equal(typeof global.gc, 'function', 'Usa node --expose-gc');
    const start = now();
    await e.initialize();
    const opened = now();
    if (mode !== 'seed') assert(e.hasIndexedFiles(), 'No se aceptó la semilla');
    await e.ensureIndexed();
    const reconciled = now();
    assert.equal(e["db"].getFileCount(), 152);
    assert.equal(e["db"].chunkCount(), 3756);
    if (mode !== 'cold') await e["db"].prepareKeywordIndex();
    let lexical = 0;
    if (mode === 'cold') {
        const prepare = e["db"].prepareKeywordIndex.bind(e["db"]);
        e["db"].prepareKeywordIndex = async (/** @type {Parameters<NrekiDB['prepareKeywordIndex']>} */ ...args) => {
            const a = now();
            const result = await prepare(...args);
            lexical += now() - a;
            return result;
        };
    }
    /** @type {(() => Stages) | undefined} */
    let reset;
    process.on('message', async message => {
        const { c, stages, close } = shapes.Order.parse(message);
        assert(process.send);
        if (close) {
            e.shutdown();
            process.disconnect();
            return;
        }
        assert(c, 'Orden sin consulta');
        if (mode === 'memoria') {
            // Keep only the digest across the event-loop turn. Sample in the worker,
            // before IPC or logging, never in the latency runs.
            const hash = checked(await run(c));
            /** @type {Promise<void>} */
            const turn = new Promise(resolve => setImmediate(resolve));
            await turn;
            assert(global.gc);
            const before = process.memoryUsage();
            global.gc();
            const after = process.memoryUsage();
            process.send({ data: { before, after }, hash });
            return;
        }
        if (stages && !reset) reset = profile(e, root, (await import('../../dist/utils/load-package.js')).loadPackage);
        /** @type {Partial<Stages> & Record<string, number | boolean>} */
        const data = reset?.() ?? {}; // El mismo objeto que va llenando la consulta.
        const begin = now();
        const result = await run(c);
        const elapsed = now() - begin;
        if (mode === 'cold') Object.assign(data, { init: opened - start, reconcile: reconciled - opened,
            lexical, first: elapsed, total: reconciled - start + elapsed,
            restored: !!e["db"]["restoredGeneration"] });
        else if (!stages) Object.assign(data, { elapsed, rss: rms() });
        process.send({ data, hash: checked(result) });
    });
    process.send({ live: true });
}
if (process.argv[1] === self && process.send) await engineWorker(process.argv[2], process.argv[3]);

/** @param {string} base @param {string} mode @param {Options} options @returns {Promise<Engine>} */
async function engineProcess(base, mode, options) {
    const child = fork(self, [base, mode], { ...options, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
    /** @type {PromiseWithResolvers<import('zod').infer<Shapes['Message']>>} */
    let pending;
    /** @type {Promise<number | null>} */
    const exit = new Promise(resolve => {
        child.on('message', data => pending.resolve(shapes.Message.parse(data)));
        child.on('error', e => pending.reject(e));
        child.on('exit', (code, signal) => {
            pending.reject(new Error('Motor cerrado ' + (signal ?? code)));
            resolve(code);
        });
    });
    pending = Promise.withResolvers();
    await pending.promise;
    return {
        call(c, stages = false) {
            pending = Promise.withResolvers();
            child.send({ c, stages });
            return pending.promise;
        },
        async close() {
            if (child.connected) child.send({ close: true });
            assert.equal(await exit, 0, 'Error en el motor');
        },
    };
}

/** @param {string} base @param {string} observe @param {Options} options @param {Config} config @returns {Promise<Server>} */
async function mcp(base, observe, options, config) {
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
    const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
    const { onText } = await import('../../dist/utils/chunks.js');
    const client = new Client(config.clientInfo);
    const args = observe ? ['--import', import.meta.url] : [];
    /** @type {Record<string, string>} */
    const env = { ...options.env, F1_BUILD: base, F1_OBSERVE: observe };
    if (observe === 'receipts') env.F1_PREFIX = String(config.prefix);
    const tr = new StdioClientTransport({ command: process.execPath, cwd: options.cwd, env,
        args: [...args, path.join(base, 'dist/index.js')], stderr: 'pipe' });
    let tail = '';
    /** @type {PromiseWithResolvers<number>} */
    const marker = Promise.withResolvers();
    assert(tr.stderr);
    onText(tr.stderr, text => {
        tail = (tail + text).slice(-4096);
        const stamp = tail.match(/\nF1READY=([\d.]+)\r?\n/);
        if (stamp) marker.resolve(Number(stamp[1]));
    });
    const launch = clock();
    try {
        await client.connect(tr);
        const connected = clock();
        return {
            launch, connected, ready: marker.promise,
            async call(c) {
                const start = now();
                const result = await client.callTool({ name: config.tool, arguments: { action: 'context', ...c } });
                return { data: { elapsed: now() - start }, hash: checked(result) };
            },
            close: () => client.close(),
        };
    } catch (error) {
        console.error(tail);
        await client.close();
        throw error;
    }
}

/** @param {Config} config */
export async function measureF1(config) {
    const [mode, id, control, count = '30', starts = '6'] = process.argv.slice(3);
    assert(['rapido', 'frio', 'completo', 'memoria'].includes(mode) && /^[\w-]+$/.test(id ?? '') && control,
        'f1 rapido|frio|completo|memoria <id> <worktree-control> [repeticiones] [arranques]');
    const n = Number(count), attempts = Number(starts);
    assert([n, attempts].every(x => Number.isSafeInteger(x) && x > 0));
    const { repo, cases, fingerprint, pairs } = config;
    if (mode === 'memoria') {
        assert.equal(typeof global.gc, 'function', 'Usa node --expose-gc');
        assert.equal(Object.keys(cases).length, 6);
        assert(n * 6 >= 1000, 'Al menos 1000 consultas por versión');
    }
    const builds = [fs.realpathSync(control), repo];
    assert.notEqual(builds[0], builds[1]);
    const git = (/** @type {string} */ dir, /** @type {string[]} */ ...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim();
    assert.equal(git(builds[0], 'rev-parse', '--short=7', 'HEAD'), 'b2d7184');
    git(builds[0], 'diff', '--quiet', '764c167', '--', 'src');
    const dir = path.resolve(setting('F1_DIR'), 'latencia', String(id));
    const root = path.join(dir, 'fixture');
    const src = path.join(builds[0], 'src');
    const trust = process.env.NREKI_TRUST_DIR;
    assert(trust && path.isAbsolute(trust));
    const { z } = shapes;
    config.prefix = z.object({ prefixes: z.object({ nreki: z.string() }) })
        .parse(JSON.parse(fs.readFileSync(path.join(setting('F0_DIR'), 'recibos.json'), 'utf8'))).prefixes.nreki;
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    fs.mkdirSync(dir);
    fs.cpSync(src, root, { recursive: true });
    const sha256 = fingerprint(root);
    assert.equal(sha256, z.object({ sha256: z.string() })
        .parse(JSON.parse(fs.readFileSync(path.join(setting('F0_DIR'), 'latencia/seed.json'), 'utf8'))).sha256);
    /** @type {Record<string, string>} */
    const env = {};
    for (const [k, value] of Object.entries(process.env)) {
        if (value !== undefined && !/^(NREKI_|F1_|VOYAGE_|ANTHROPIC_|OPENAI_|NODE_OPTIONS$)/i.test(k)) env[k] = value;
    }
    const options = { cwd: root, env: { ...env, NREKI_SEMANTIC: 'off', NREKI_VOYAGE_RERANK: '0',
        NREKI_TRUST_DIR: trust, NREKI_USER_HOME: path.join(dir, 'home'), NREKI_PROJECT_ROOT: root } };
    fs.mkdirSync(options.env.NREKI_USER_HOME);
    // La generación persistente de la instantánea debe formar parte de la BD original.
    // Ambos procesos reciben exactamente esa imagen firmada, en la misma raíz.
    const seed = path.join(dir, 'seed.db'), db = path.join(root, '.nreki.db');
    await (await engineProcess(repo, 'seed', options)).close();
    fs.copyFileSync(db, seed, fs.constants.COPYFILE_EXCL);
    const restore = () => fs.copyFileSync(seed, db);
    const snapshot = path.join(root, '.nreki/keyword.snapshot');
    /** @type {{ mode: string, n: number, attempts: number, node: string, sha256: string, revisions: string[],
     *   snapshotBytes: number, restauraciones?: number }} */
    const meta = { mode, n, attempts, node: process.version, sha256,
        revisions: builds.map(base => git(base, 'rev-parse', '--short', 'HEAD')),
        snapshotBytes: fs.existsSync(snapshot) ? fs.statSync(snapshot).size : 0 };
    /** @type {[Record<string, (number | null)[]>, Record<string, (number | null)[]>]} */
    const samples = [{}, {}];
    const record = (/** @type {number} */ i, /** @type {string} */ key, /** @type {number | null} */ value) =>
        (samples[i][key] ??= []).push(value);
    const order = (/** @type {number} */ j) => j % 2 === 0 ? [0, 1] : [1, 0];
    const counters = { compared: 0, mismatches: 0 };
    /** @param {{ hash?: string | undefined }[]} results */
    function equal(results) {
        counters.compared++;
        if (results[0].hash !== results[1].hash) counters.mismatches++;
    }

    /** @param {string} protocol */
    async function hot(protocol) {
        /** @type {(Engine | Server)[]} */
        const running = [];
        restore();
        try {
            for (const i of order(protocol === 'motor' ? 0 : 1)) {
                running[i] = protocol === 'motor' ? await engineProcess(builds[i], 'hot', options)
                    : await mcp(builds[i], 'receipts', options, config);
            }
            // La misma secuencia en ambos procesos y el orden de la pareja se invierte en cada vuelta.
            /** @param {string} key @param {Case} query @param {boolean} [stages] */
            async function series(key, query, stages = false) {
                for (let j = -1; j < n; j++) {
                    /** @type {{ hash?: string | undefined }[]} */
                    const results = [];
                    for (const i of order(j)) {
                        const result = results[i] = await running[i].call(query, stages);
                        if (j < 0) continue;
                        assert(result.data, 'Respuesta sin medidas');
                        for (const [field, value] of Object.entries(result.data)) {
                            record(i, field === 'rss' ? 'rss' : key + '.' + field, Number(value));
                        }
                    }
                    if (j >= 0) equal(results);
                }
            }
            for (const [k, query] of Object.entries(cases)) await series(protocol + '.' + k, query);
            if (protocol === 'motor') await series('perfil', cases.six, true);
        } finally {
            for (const worker of running) await worker?.close();
        }
    }

    /** @returns {Promise<null>} */
    const timeout = (/** @type {number} */ ms) => new Promise(resolve => setTimeout(() => resolve(null), ms).unref());
    async function cold() {
        for (let j = 0; j < attempts; j++) {
            /** @type {import('zod').infer<Shapes['Message']>[]} */
            const motor = [];
            for (const i of order(j)) {
                const base = builds[i];
                restore();
                const worker = await engineProcess(base, 'cold', options);
                try {
                    motor[i] = await worker.call(cases.three);
                    const { data } = motor[i];
                    assert(data, 'Respuesta sin medidas');
                    if (i === 1 && meta.snapshotBytes) {
                        assert(data.restored, 'Instantánea presente pero no restaurada');
                        meta.restauraciones = (meta.restauraciones ?? 0) + 1;
                    }
                    for (const [k, ms] of Object.entries(data)) {
                        if (k !== 'restored') record(i, 'frio.' + k, Number(ms));
                    }
                } finally { await worker.close(); }
                for (const phase of ['inmediato', 'indice', 'pasivo']) {
                    restore();
                    const server = await mcp(base, phase === 'inmediato' ? '' : 'ready', options, config);
                    const { connected, launch, ready } = server;
                    try {
                        if (phase === 'pasivo') {
                            const stamp = await Promise.race([ready, timeout(2000)]);
                            record(i, 'pasivo', stamp === null ? null : stamp - connected);
                        } else {
                            const { data } = await server.call(cases.three);
                            if (phase === 'inmediato') {
                                record(i, 'mcp.conectar', connected - launch);
                                record(i, 'mcp.primera', data.elapsed);
                                record(i, 'mcp.total', connected - launch + data.elapsed);
                            } else {
                                const stamp = await Promise.race([ready, timeout(3000)]);
                                assert(stamp !== null, 'Sin señal de prepareKeywordIndex');
                                record(i, 'mcp.listo', stamp - connected);
                                record(i, 'mcp.listoTotal', stamp - launch);
                            }
                        }
                    } finally { await server.close(); }
                }
            }
            equal(motor);
            console.log('Parejas en frío', j + 1, '/', attempts);
        }
    }
    if (mode === 'memoria') {
        /** @type {Engine[]} */
        const workers = [];
        /** @type {[({ key: string } & import('zod').infer<Shapes['Memory']>)[], ({ key: string } & import('zod').infer<Shapes['Memory']>)[]]} */
        const series = [[], []];
        restore();
        try {
            for (const base of builds) workers.push(await engineProcess(base, mode, options));
            for (let j = 0; j < n; j++) {
                for (const [key, query] of Object.entries(cases)) {
                    /** @type {import('zod').infer<Shapes['Message']>[]} */
                    const results = [];
                    for (const i of order(j)) {
                        results[i] = await workers[i].call(query);
                        series[i].push({ key, ...shapes.Memory.parse(results[i].data) });
                    }
                    equal(results);
                }
                if ((j + 1) % 30 === 0) console.log(counters.compared, 'parejas');
            }
        } finally {
            for (const worker of workers) await worker.close();
        }
        assert.equal(fingerprint(root), sha256);
        /** @type {(keyof import('zod').infer<Shapes['Usage']>)[]} */
        const fields = ['rss', 'heapUsed', 'external', 'arrayBuffers', 'heapTotal'];
        const mib = (/** @type {number} */ bytes) => bytes / 2 ** 20;
        const rows = fields.map(field => {
            const [before, after] = series.map(xs => pairs(xs.map(x => mib(x.after[field]))));
            const deltaPct = before.map((v, i) => v ? round(100 * (after[i] / v - 1)) : null);
            return { field, before, after, deltaPct };
        });
        /** @type {(number | string)[][]} */
        const blocks = [];
        for (let first = 0; first < counters.compared; first += 180) {
            for (const [i, xs] of series.entries()) {
                const batch = xs.slice(first, first + 180);
                const means = fields.map(field => round(mib(batch.reduce((s, x) => s + x.after[field], 0) / batch.length)));
                blocks.push([first + 1, first + batch.length, i ? 'F1' : 'control', ...means]);
            }
        }
        const summary = { ...meta, ...counters, rows, fields, blocks };
        fs.writeFileSync(path.join(dir, 'muestras.json'), JSON.stringify(series) + '\n');
        fs.writeFileSync(path.join(dir, 'resumen.json'), JSON.stringify(summary, null, 2) + '\n');
        const md = ['Medias en MiB después de global.gc() en cada consulta. arrayBuffers está incluido en external.', '',
            '| Desde | Hasta | Versión | ' + fields.join(' | ') + ' |',
            '|---:|---:|---|---:|---:|---:|---:|---:|', ...blocks.map(row => '| ' + row.join(' | ') + ' |'),
            '', '| MiB | p50 control | p50 F1 | Δ % | p95 control | p95 F1 | Δ % |',
            '|---|---:|---:|---:|---:|---:|---:|',
            ...rows.map(({ field, before, after, deltaPct }) => '| ' + [field,
                ...[0, 1].flatMap(i => [before[i], after[i], deltaPct[i]])].join(' | ') + ' |'),
            '', counters.mismatches + ' diferencias de JSON en ' + counters.compared + ' parejas.', ''].join('\n');
        fs.writeFileSync(path.join(dir, 'tabla.md'), md);
        console.log(md);
        if (counters.mismatches) process.exitCode = 1;
        return;
    }
    if (mode !== 'frio') await hot('motor');
    if (mode === 'completo') await hot('mcp');
    if (mode !== 'rapido') await cold();
    assert.equal(fingerprint(root), sha256);
    const output = (/** @type {string} */ name, /** @type {(typeof samples) | { rows: typeof rows }} */ value) => fs.writeFileSync(path.join(dir, name), JSON.stringify(value, null, 2) + '\n');
    output('muestras.json', samples);
    /** @type {Record<string, string>} */
    const labels = { one: '1 término', three: '3 términos', six: '6 términos', broad: 'comunes', symbol: 'símbolo', prose: 'frase' };
    /** @type {Record<string, string>} */
    const names = {
        rss: 'RSS del motor (MiB)', 'perfil.holding': 'Búsqueda exacta', 'perfil.byWords': 'Pasajes BM25',
        'perfil.fileTokens': 'Tokenizar archivos', 'perfil.otherTokens': 'Tokenizar fragmentos',
        'perfil.encodes': 'Archivos tokenizados (n)', 'frio.init': 'Reabrir motor', 'frio.reconcile': 'Reconciliar',
        'frio.lexical': 'Preparación léxica durante primera', 'frio.first': 'Primera tras reconciliar',
        'frio.total': 'Motor en frío', 'mcp.conectar': 'Aceptar MCP', 'mcp.primera': 'Primera MCP tras conectar',
        'mcp.total': 'Total MCP en frío', 'mcp.listo': 'Índice listo desde conexión con petición',
        'mcp.listoTotal': 'Índice listo desde lanzamiento con petición', pasivo: 'Índice listo desde conexión sin petición',
    };
    const rows = Object.keys(samples[0]).map(key => {
        const [protocol, kind] = key.split('.');
        const label = names[key] ?? (protocol === 'motor' ? 'Motor · ' : 'MCP · ') + labels[kind];
        const valid = samples.map(s => s[key].filter(x => x !== null));
        for (const series of valid) assert(series.every(Number.isFinite), key);
        const [before, after] = valid.map(series => series.length ? pairs(series) : [null, null]);
        const deltaPct = before.map((v, i) => v && after[i] !== null ? round(100 * (after[i] / v - 1)) : null);
        return { key, label, count: valid.map(s => s.length), before, after, deltaPct };
    });
    const summary = { ...meta, ...counters, rows };
    const md = [
        'Control 14.3.0 y candidato F1. Milisegundos salvo indicación. Percentil por rango más próximo.',
        'RSS tras cada consulta en proceso. Perfil de seis términos separado, después de las medidas en caliente.',
        'En frío se usan tres términos. Petición inmediata sin instrumentar. Índice listo en dos arranques independientes mediante un marcador, uno con petición y otro sin ella (espera pasiva de 2 s).',
        'n indica muestras válidas del control y del candidato. Las etapas anidadas se solapan.', '',
        '| Etapa | n | p50 control | p50 F1 | Δ p50 | p95 control | p95 F1 | Δ p95 |',
        '|---|---:|---:|---:|---:|---:|---:|---:|',
        ...rows.map(({ label, count, before, after, deltaPct }) => '| ' + [label, count.join('/'),
            ...[0, 1].flatMap(i => [before[i] ?? '—', after[i] ?? '—', deltaPct[i] === null ? '—' : deltaPct[i].toFixed(1) + ' %']),
        ].join(' | ') + ' |'), '',
        counters.mismatches + ' diferencias de JSON en ' + counters.compared + ' parejas.', '',
    ].join('\n');
    output('resumen.json', summary);
    fs.writeFileSync(path.join(dir, 'tabla.md'), md);
    console.log(md);
    if (counters.mismatches) process.exitCode = 1;
}
