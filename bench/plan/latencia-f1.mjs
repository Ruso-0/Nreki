// F1. Dos procesos con la misma copia y la misma semilla. Nunca dos consultas simultáneas.
import assert from 'node:assert/strict';
import { execFileSync, fork } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const self = fileURLToPath(import.meta.url);
const now = () => performance.now();
const clock = () => performance.timeOrigin + now();
const round = n => +n.toFixed(3);
const digest = obj => createHash('sha256').update(JSON.stringify(obj)).digest('hex');
const load = (base, module) => import(pathToFileURL(path.join(base, 'dist', module + '.js')));
const rms = () => process.memoryUsage.rss() / 2 ** 20;
function checked(r) {
    assert(!r.isError && r.content[0]?.text && !/partial coverage|time budget|Index warming/.test(r.content[0].text),
        'Respuesta de latencia parcial o fallida');
    return digest(r);
}

// Preloads de sesiones auxiliares. La medición MCP de conexión y primera petición
// se ejecuta siempre sin ellos. El marcador usa la misma escala temporal en padre e hijo.
if (process.env.F1_OBSERVE === 'ready') {
    const { NrekiDB } = await load(process.env.F1_BUILD, 'database');
    const prepare = NrekiDB.prototype.prepareKeywordIndex;
    let sent = false;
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
    const { SessionOutput } = await load(process.env.F1_BUILD, 'session-output');
    const remember = SessionOutput.prototype.remember;
    const prefix = process.env.F1_PREFIX;
    assert(/^[0-9a-f]{10}$/.test(prefix));
    SessionOutput.prototype.remember = function (...args) {
        this.prefix = prefix;
        return remember.apply(this, args);
    };
}

// El perfil de etapas se ejecuta DESPUÉS de las muestras sin instrumentación y de RSS.
function profile(engine, root) {
    const whole = new Set();
    for (const name of fs.readdirSync(root, { recursive: true })) {
        if (name.startsWith('.nreki')) continue;
        const file = path.join(root, name);
        if (!fs.statSync(file).isFile()) continue;
        const text = fs.readFileSync(file, 'utf8');
        whole.add(text);
        whole.add(text.replace(/\r\n/g, '\n'));
    }
    let metrics;
    const { Tiktoken } = createRequire(import.meta.url)('tiktoken');
    const encode = Tiktoken.prototype.encode_ordinary;
    Tiktoken.prototype.encode_ordinary = function (text, ...args) {
        const file = whole.has(text), start = now();
        const value = encode.call(this, text, ...args);
        metrics[file ? 'fileTokens' : 'otherTokens'] += now() - start;
        if (file) metrics.encodes++;
        return value;
    };
    const passageIndex = engine.passageIndex.bind(engine);
    engine.passageIndex = async (...args) => {
        const view = await passageIndex(...args);
        for (const method of ['holding', 'byWords']) {
            const original = view[method].bind(view);
            view[method] = (...args) => {
                const start = now();
                const result = original(...args);
                metrics[method] += now() - start;
                return result;
            };
        }
        return view;
    };
    return () => metrics = { holding: 0, byWords: 0, fileTokens: 0, otherTokens: 0, encodes: 0 };
}

async function engineWorker(base, mode) {
    const { NrekiEngine } = await load(base, 'engine');
    const { handleContext } = await load(base, 'handlers/context-pack');
    const root = process.cwd();
    const e = new NrekiEngine({ dbPath: path.join(root, '.nreki.db'), watchPaths: [root] });
    const run = c => handleContext({ action: 'context', ...c }, { engine: e });
    if (mode === 'memoria') assert.equal(typeof global.gc, 'function', 'Usa node --expose-gc');
    const start = now();
    await e.initialize();
    const opened = now();
    if (mode !== 'seed') assert(e.hasIndexedFiles(), 'No se aceptó la semilla');
    await e.ensureIndexed();
    const reconciled = now();
    assert.equal(e.db.getFileCount(), 152);
    assert.equal(e.db.chunkCount(), 3756);
    if (mode !== 'cold') await e.db.prepareKeywordIndex();
    let lexical = 0;
    if (mode === 'cold') {
        const prepare = e.db.prepareKeywordIndex.bind(e.db);
        e.db.prepareKeywordIndex = async (...args) => {
            const a = now();
            const result = await prepare(...args);
            lexical += now() - a;
            return result;
        };
    }
    let reset;
    process.on('message', async ({ c, stages, close }) => {
        if (close) {
            e.shutdown();
            process.disconnect();
            return;
        }
        if (mode === 'memoria') {
            // Keep only the digest across the event-loop turn. Sample in the worker,
            // before IPC or logging, never in the latency runs.
            const hash = checked(await run(c));
            await new Promise(resolve => setImmediate(resolve));
            const before = process.memoryUsage();
            global.gc();
            const after = process.memoryUsage();
            process.send({ data: { before, after }, hash });
            return;
        }
        if (stages && !reset) reset = profile(e, root);
        const data = reset?.() ?? {};
        const begin = now();
        const result = await run(c);
        const elapsed = now() - begin;
        if (mode === 'cold') Object.assign(data, { init: opened - start, reconcile: reconciled - opened,
            lexical, first: elapsed, total: reconciled - start + elapsed,
            restored: !!e.db.restoredGeneration });
        else if (!stages) Object.assign(data, { elapsed, rss: rms() });
        process.send({ data, hash: checked(result) });
    });
    process.send({ live: true });
}
if (process.argv[1] === self && process.send) await engineWorker(process.argv[2], process.argv[3]);

async function engineProcess(base, mode, options) {
    const child = fork(self, [base, mode], { ...options, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
    let pending;
    const exit = new Promise(resolve => {
        child.on('message', data => pending.resolve(data));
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

async function mcp(base, observe, options, config) {
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
    const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
    const client = new Client(config.clientInfo);
    const args = observe ? ['--import', import.meta.url] : [];
    const env = { ...options.env, F1_BUILD: base, F1_OBSERVE: observe };
    if (observe === 'receipts') env.F1_PREFIX = config.prefix;
    const tr = new StdioClientTransport({ command: process.execPath, cwd: options.cwd, env,
        args: [...args, path.join(base, 'dist/index.js')], stderr: 'pipe' });
    let tail = '';
    const marker = Promise.withResolvers();
    tr.stderr.on('data', bytes => {
        tail = (tail + bytes).slice(-4096);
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
    const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim();
    assert.equal(git(builds[0], 'rev-parse', '--short=7', 'HEAD'), 'b2d7184');
    git(builds[0], 'diff', '--quiet', '764c167', '--', 'src');
    const dir = path.resolve(process.env.F1_DIR, 'latencia', id);
    const root = path.join(dir, 'fixture');
    const src = path.join(builds[0], 'src');
    const trust = process.env.NREKI_TRUST_DIR;
    assert(trust && path.isAbsolute(trust));
    config.prefix = JSON.parse(fs.readFileSync(path.join(process.env.F0_DIR, 'recibos.json'))).prefixes.nreki;
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    fs.mkdirSync(dir);
    fs.cpSync(src, root, { recursive: true });
    const sha256 = fingerprint(root);
    assert.equal(sha256, JSON.parse(fs.readFileSync(path.join(process.env.F0_DIR, 'latencia/seed.json'))).sha256);
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) =>
        !/^(NREKI_|F1_|VOYAGE_|ANTHROPIC_|OPENAI_|NODE_OPTIONS$)/i.test(k)));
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
    const meta = { mode, n, attempts, node: process.version, sha256,
        revisions: builds.map(base => git(base, 'rev-parse', '--short', 'HEAD')),
        snapshotBytes: fs.existsSync(snapshot) ? fs.statSync(snapshot).size : 0 };
    const samples = [{}, {}];
    const record = (i, key, value) => (samples[i][key] ??= []).push(value);
    const order = j => j % 2 === 0 ? [0, 1] : [1, 0];
    const counters = { compared: 0, mismatches: 0 };
    function equal(results) {
        counters.compared++;
        if (results[0].hash !== results[1].hash) counters.mismatches++;
    }

    async function hot(protocol) {
        const running = [];
        restore();
        try {
            for (const i of order(protocol === 'motor' ? 0 : 1)) {
                running[i] = protocol === 'motor' ? await engineProcess(builds[i], 'hot', options)
                    : await mcp(builds[i], 'receipts', options, config);
            }
            // La misma secuencia en ambos procesos y el orden de la pareja se invierte en cada vuelta.
            async function series(key, query, stages = false) {
                for (let j = -1; j < n; j++) {
                    const results = [];
                    for (const i of order(j)) {
                        const result = results[i] = await running[i].call(query, stages);
                        if (j < 0) continue;
                        for (const [field, value] of Object.entries(result.data)) {
                            record(i, field === 'rss' ? 'rss' : key + '.' + field, value);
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

    const timeout = ms => new Promise(resolve => setTimeout(() => resolve(null), ms).unref());
    async function cold() {
        for (let j = 0; j < attempts; j++) {
            const motor = [];
            for (const i of order(j)) {
                const base = builds[i];
                restore();
                const worker = await engineProcess(base, 'cold', options);
                try {
                    motor[i] = await worker.call(cases.three);
                    if (i === 1 && meta.snapshotBytes) {
                        assert(motor[i].data.restored, 'Instantánea presente pero no restaurada');
                        meta.restauraciones = (meta.restauraciones ?? 0) + 1;
                    }
                    for (const [k, ms] of Object.entries(motor[i].data)) {
                        if (k !== 'restored') record(i, 'frio.' + k, ms);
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
                                assert.notEqual(stamp, null, 'Sin señal de prepareKeywordIndex');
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
        const workers = [], series = [[], []];
        restore();
        try {
            for (const base of builds) workers.push(await engineProcess(base, mode, options));
            for (let j = 0; j < n; j++) {
                for (const [key, query] of Object.entries(cases)) {
                    const results = [];
                    for (const i of order(j)) {
                        results[i] = await workers[i].call(query);
                        series[i].push({ key, ...results[i].data });
                    }
                    equal(results);
                }
                if ((j + 1) % 30 === 0) console.log(counters.compared, 'parejas');
            }
        } finally {
            for (const worker of workers) await worker.close();
        }
        assert.equal(fingerprint(root), sha256);
        const fields = ['rss', 'heapUsed', 'external', 'arrayBuffers', 'heapTotal'];
        const mib = bytes => bytes / 2 ** 20;
        const rows = fields.map(field => {
            const [before, after] = series.map(xs => pairs(xs.map(x => mib(x.after[field]))));
            const deltaPct = before.map((v, i) => v ? round(100 * (after[i] / v - 1)) : null);
            return { field, before, after, deltaPct };
        });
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
    const output = (name, value) => fs.writeFileSync(path.join(dir, name), JSON.stringify(value, null, 2) + '\n');
    output('muestras.json', samples);
    const labels = { one: '1 término', three: '3 términos', six: '6 términos', broad: 'comunes', symbol: 'símbolo', prose: 'frase' };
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
