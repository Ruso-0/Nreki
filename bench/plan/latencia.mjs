// F0. Adaptación del medir.mjs del 21-12-2026. No ejecutar en paralelo con otro banco.
// node bench/plan/latencia.mjs {30 6 | 20 0 perfil lf | 200 0 transporte | tabla}
// node bench/plan/latencia.mjs f1 rapido|frio|completo <id> <worktree-control> [30] [6]
/// <reference lib="es2023.array" />
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { z } from 'zod';
import { onText } from '../../dist/utils/chunks.js';
import { loadPackage } from '../../dist/utils/load-package.js';
import { load, setting } from '../built.mjs';

/** @typedef {import('../../src/engine.js').NrekiEngine} NrekiEngine */
/** @typedef {import('../../src/database.js').NrekiDB} NrekiDB */
/** @typedef {import('../../src/router.js').McpToolResponse} McpToolResponse */
const own = new URL('../../dist/', import.meta.url);

const Case = z.object({ query: z.string(), terms: z.array(z.string()).optional() }).catchall(z.json());
const Cases = z.object({ cases: z.record(z.string(), Case) });
const Answer = z.object({ isError: z.boolean().optional(), content: z.array(z.object({ text: z.string().optional() })) });
const Pair = z.array(z.number());
const Aggregate = z.record(z.string(), Pair);
// La transporte.json de la auditoría no anota el commit.
const Header = z.object({ commit: z.string().optional(), node: z.string(), repetitions: z.number(), cpu: z.string().optional() });
const Full = Header.extend({
    reopened: z.array(z.object({ init: z.number(), reconcile: z.number(), firstAfterReconcile: z.number(),
        keywordWithinFirst: z.number(), total: z.number() })),
    baseline: z.record(z.string(), z.object({ elapsed: Pair, exact: Pair })),
    mcp: z.object({ startups: z.array(z.object({ connect: z.number(), first: z.number(), total: z.number() })),
        ping: z.object({ elapsed: Pair }).optional() }).catchall(z.object({ duration: Pair })),
});
const Mode = z.object({ elapsed: Pair, fileTokensMs: Pair, readMs: Pair, mismatches: z.number() });
const Profile = Header.extend({
    native: z.json().optional(),
    factorial: z.record(z.string(), z.object({ control: Mode, ram: Mode, both: Mode, tokens: Mode })),
});
const Transport = Header.extend({ bytes: z.number(), p50ms: z.number(), p95ms: z.number() });

/** @typedef {z.infer<typeof Cases>["cases"]} CaseSet */
/** @typedef {z.infer<typeof Aggregate>} Aggregate */
/** @typedef {{ connect: number, first: number, total: number, bytes: number }} Startup */
/** @typedef {{ commit: string, node: string, cpu: string | undefined, os: string, repetitions: number, attempts: number,
 *   units: string, setupMs?: number, files?: number, chunks?: number, native?: string,
 *   reopened?: { init: number, reconcile: number, firstAfterReconcile: number, keywordWithinFirst: number, total: number }[],
 *   baseline?: Record<string, Aggregate>, factorial?: Record<string, Record<string, Record<string, number[] | number>>>,
 *   mcp?: { startups: Startup[], [key: string]: Startup[] | Aggregate },
 *   bytes?: number, p50ms?: number, p95ms?: number }} Report */
/** @typedef {{ reads: number, readMs: number, wholeFiles: number, fileTokensMs: number, hits: number,
 *   excerptTokensMs: number, elapsed: number }} State */

const repo = path.resolve(import.meta.dirname, '../..');
const now = () => performance.now();
const round = (/** @type {number} */ v) => +v.toFixed(3);
const pairs = (/** @type {number[]} */ xs) => {
    const sorted = [...xs].sort((a, b) => a - b);
    return [.50, .95].map(p => round(sorted[Math.ceil(sorted.length * p) - 1]));
};
/** @param {Record<string, number>[]} rows @returns {Aggregate} */
const aggregate = rows => Object.fromEntries(Object.keys(rows[0])
    .map(key => [key, pairs(rows.map(r => r[key]))]));
const git = (/** @type {string[]} */ ...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
const read = (/** @type {string} */ file) => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
const tool = 'nreki_navigate';
const clientInfo = { name: 'context-local-audit', version: '1.0.0' };

if (process.argv[2] === 'f1') {
    const { measureF1 } = await import('./latencia-f1.mjs');
    const audit = path.resolve(setting('F0_DIR'), '../auditoria-context-20261221/master.json');
    await measureF1({ repo, clientInfo, tool, pairs, fingerprint, cases: Cases.parse(read(audit)).cases });
} else if (process.argv[2] === 'eco') {
    await echoServer();
} else {
    assert(process.env.F0_DIR, 'Indica F0_DIR');
    const dir = path.resolve(setting('F0_DIR'), 'latencia');
    const audit = path.resolve(dir, '../../auditoria-context-20261221');
    const modes = new Map([
        ['30 6', 'master.json'],
        ['20 0 perfil lf', 'master-lf.json'],
        ['200 0 transporte', 'transporte.json'],
    ]);
    const args = process.argv.slice(2).join(' ');
    if (args === 'tabla') {
        const files = [...modes.values()];
        compare(audit, dir, files, 'tabla');
        const control = path.resolve(dir, '../control');
        if (files.every(file => fs.existsSync(path.join(control, file)))) {
            compare(control, dir, files, 'control');
        }
    } else {
        const file = modes.get(args);
        assert(file, 'Usa 30 6, 20 0 perfil lf, 200 0 transporte o tabla');
        const trust = process.env.NREKI_TRUST_DIR;
        assert(trust && path.isAbsolute(trust), 'Indica NREKI_TRUST_DIR propio y absoluto');
        for (const key of Object.keys(process.env)) {
            if (/^(NREKI_|VOYAGE_|OPENAI_|ANTHROPIC_)/i.test(key)) delete process.env[key];
        }
        const root = path.join(dir, 'fixture');
        Object.assign(process.env, {
            NREKI_TRUST_DIR: trust, NREKI_USER_HOME: path.join(dir, 'home'),
            NREKI_SEMANTIC: 'off', NREKI_VOYAGE_RERANK: '0', NREKI_PROJECT_ROOT: root,
        });
        fs.mkdirSync(setting('NREKI_USER_HOME'), { recursive: true });
        /** @type {Report} */
        const report = {
            commit: git('rev-parse', '--short', 'HEAD'), node: process.version,
            cpu: os.cpus()[0]?.model, os: os.release(), repetitions: Number(process.argv[2]),
            attempts: Number(process.argv[3]), units: 'ms, [p50,p95] nearest rank',
        };
        const cases = Cases.parse(read(path.join(audit, 'master.json'))).cases;
        if (file === 'transporte.json') await transport(report, cases.six);
        else await measure(report, cases, dir, root);
        fs.writeFileSync(path.join(dir, file), JSON.stringify(report, null, 2) + '\n');
        console.log(file, 'OK', report.repetitions, 'repeticiones,', report.attempts, 'arranques');
    }
}

// Copia sin el prefijo src/, como en la auditoría. La semilla pertenece a esta raíz.
// Verificar los bytes físicos (incluidos CRLF) antes de repetir con otro motor.
/** @param {string} root */
function fingerprint(root) {
    const hash = createHash('sha256');
    for (const rel of fs.readdirSync(root, { recursive: true, encoding: 'utf8' }).sort()) {
        if (rel.startsWith('.nreki')) continue;
        const file = path.join(root, rel);
        if (fs.statSync(file).isFile()) hash.update(rel).update('\0').update(fs.readFileSync(file)).update('\0');
    }
    return hash.digest('hex');
}

/** @param {Report} report @param {CaseSet} cases @param {string} dir @param {string} root */
async function measure(report, cases, dir, root) {
    const dbPath = path.join(root, '.nreki.db');
    const seed = path.join(dir, 'seed.db');
    const manifest = path.join(dir, 'seed.json');
    const restore = () => fs.copyFileSync(seed, dbPath);
    if (fs.existsSync(seed)) {
        assert.equal(fingerprint(root), z.object({ sha256: z.string() }).parse(read(manifest)).sha256,
            'Cambió el corpus de latencia');
        restore();
    } else {
        git('diff', '--quiet', '764c167', '--', 'src');
        assert.equal(git('ls-files', '-o', '--', 'src'), '', 'src contiene archivos ajenos al corpus');
        assert(!fs.existsSync(root), 'La copia de latencia sin semilla no está vacía');
        fs.cpSync(path.join(repo, 'src'), root, { recursive: true });
    }
    process.chdir(root);
    const { NrekiEngine } = await load(own, 'engine.js');
    const { handleContext } = await load(own, 'handlers/context-pack.js');
    const make = () => new NrekiEngine({ dbPath, watchPaths: [root] });
    const run = (/** @type {NrekiEngine} */ engine, /** @type {z.infer<typeof Case>} */ c) =>
        handleContext({ action: 'context', ...c }, { engine });
    const e0 = make();
    const at = now();
    await e0.initialize();
    if (fs.existsSync(seed)) assert(e0.hasIndexedFiles(), 'El motor no aceptó la semilla firmada');
    await e0.ensureIndexed();
    report.setupMs = round(now() - at);
    report.files = e0["db"].getFileCount();
    report.chunks = e0["db"].chunkCount();
    e0.shutdown();
    assert.equal(report.files, 152);
    assert.equal(report.chunks, 3756);
    if (!fs.existsSync(seed)) {
        fs.writeFileSync(manifest, JSON.stringify({ sha256: fingerprint(root) }));
        fs.copyFileSync(dbPath, seed, fs.constants.COPYFILE_EXCL);
    }
    if (!report.attempts) {
        restore();
        await profile(make(), run, cases, report);
        return;
    }

    report.reopened = [];
    for (let i = 0; i < report.attempts; i++) {
        restore();
        const e = make();
        const start = now();
        await e.initialize();
        assert(e.hasIndexedFiles(), 'No reabrió la BD');
        const init = now();
        await e.ensureIndexed();
        const ready = now();
        let keyword = 0;
        const prepare = e["db"].prepareKeywordIndex.bind(e["db"]);
        e["db"].prepareKeywordIndex = async (/** @type {Parameters<NrekiDB["prepareKeywordIndex"]>} */ ...args) => {
            const at = now();
            const result = await prepare(...args);
            keyword += now() - at;
            return result;
        };
        const begin = now();
        const r = await run(e, cases.three);
        const done = now();
        validate(r);
        report.reopened.push({
            init: round(init - start), reconcile: round(ready - init),
            firstAfterReconcile: round(done - begin), keywordWithinFirst: round(keyword),
            total: round(done - start),
        });
        e.shutdown();
    }

    restore();
    const e = make();
    await e.ensureIndexed();
    await e["db"].prepareKeywordIndex();
    validate(await run(e, cases.three));
    /** @type {{ exact: number, wordsWithRows: number, wordsOnly: number }} */
    let metrics;
    /**
     * @template {(string | number | ((id: number) => boolean) | ((code: string) => boolean) | Map<string, number> | undefined)[]} A
     * @template R
     * @param {(...args: A) => R} fn @param {keyof typeof metrics} field
     */
    const instrument = (fn, field) => (/** @type {A} */ ...args) => {
        const at = now();
        const res = fn(...args);
        metrics[field] += now() - at;
        return res;
    };
    e["db"].chunksContaining = instrument(e["db"].chunksContaining.bind(e["db"]), 'exact');
    e["db"].searchPassages = instrument(e["db"].searchPassages.bind(e["db"]), 'wordsWithRows');
    e["db"]["kwIndex"].searchPassages = instrument(e["db"]["kwIndex"].searchPassages.bind(e["db"]["kwIndex"]), 'wordsOnly');
    report.baseline = {};
    for (const [key, c] of Object.entries(cases)) {
        /** @type {Record<string, number>[]} */
        const times = [];
        for (let i = -1; i < report.repetitions; i++) {
            metrics = { exact: 0, wordsWithRows: 0, wordsOnly: 0 };
            const start = now();
            const res = await run(e, c);
            const elapsed = now() - start;
            validate(res);
            const nav = e.getLastNavigationMetrics();
            assert(nav, 'Sin métricas de navegación');
            if (i >= 0) times.push({ elapsed, ...metrics, symbolLookup: nav.symbolLookupMs });
        }
        report.baseline[key] = aggregate(times);
    }
    e.shutdown();
    report.mcp = { startups: [] };
    for (let j = 0; j < report.attempts; j++) {
        restore();
        await mcpSession(root, report, cases, j === report.attempts - 1);
    }
}

/** @param {z.infer<typeof Answer>} r */
function validate(r) {
    assert(!r.isError && r.content[0]?.text && !r.content[0].text.includes('partial coverage'),
        'Respuesta de latencia parcial o fallida');
}

/** @param {string} root @param {Report} report @param {CaseSet} cases @param {boolean} hot */
async function mcpSession(root, report, cases, hot) {
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
    const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
    /** @type {Record<string, string>} */
    const env = {};
    for (const [key, value] of Object.entries(process.env)) {
        if (value !== undefined && /^(NREKI_|PATH$|SYSTEMROOT$|TEMP$|TMP$|WINDIR$|COMSPEC$|PATHEXT$)/i.test(key)) env[key] = value;
    }
    const client = new Client(clientInfo);
    const tr = new StdioClientTransport({
        command: process.execPath, args: [path.join(repo, 'dist/index.js')], env, cwd: root, stderr: 'pipe',
    });
    let tail = '';
    assert(tr.stderr);
    onText(tr.stderr, text => { tail = (tail + text).slice(-800); });
    const call = async (/** @type {z.infer<typeof Case>} */ c) => {
        const start = now();
        const r = await client.callTool({ name: tool, arguments: { action: 'context', ...c } });
        const duration = now() - start;
        validate(Answer.parse(r));
        return { duration, bytes: Buffer.byteLength(JSON.stringify(r)) };
    };
    try {
        Answer.parse({ content: [{}] }); // Que zod no se prepare dentro del primer total medido.
        const a = now();
        await client.connect(tr);
        const b = now();
        const result = await call(cases.three);
        assert(report.mcp);
        report.mcp.startups.push({
            connect: round(b - a), first: round(result.duration), total: round(now() - a), bytes: result.bytes,
        });
        if (!hot) return;
        /** @type {Record<string, number>[]} */
        const pings = [];
        for (let i = 0; i < report.repetitions; i++) {
            const start = now();
            await client.ping();
            pings.push({ elapsed: now() - start });
        }
        report.mcp.ping = aggregate(pings);
        for (const [key, c] of Object.entries(cases)) {
            await call(c);
            /** @type {Record<string, number>[]} */
            const times = [];
            for (let i = 0; i < report.repetitions; i++) times.push(await call(c));
            report.mcp[key] = aggregate(times);
        }
    } catch (error) {
        console.error(tail);
        throw error;
    } finally {
        await client.close();
    }
}

// El perfil intercala el control con los tres prototipos locales de la auditoría.
// Se descartan las cuatro llamadas de calentamiento por consulta.
/**
 * @param {NrekiEngine} e @param {(engine: NrekiEngine, c: z.infer<typeof Case>) => Promise<McpToolResponse>} run
 * @param {CaseSet} cases @param {Report} report
 */
async function profile(e, run, cases, report) {
    const { Tiktoken } = loadPackage('tiktoken');
    const { nativeBackend } = await import('../../dist/native/accelerator.js');
    report.native = nativeBackend();
    await e.ensureIndexed();
    await e["db"].prepareKeywordIndex();
    const slots = e.fgCache;
    assert(slots.size === report.chunks && !slots.tombstoneCount, 'Caché no densa');
    const wholeFiles = new Set([...new Set(slots.paths)].map(file => fs.readFileSync(file, 'utf8')));
    for (const s of [...wholeFiles]) wholeFiles.add(s.replace(/\r\n/g, '\n'));
    const fold = (/** @type {string} */ s) => s.replace(/[A-Z]/g, c => c.toLowerCase());
    const lower = slots.rawCodes.map(fold);
    const originalSQL = e["db"].chunksContaining.bind(e["db"]);
    const encode = Tiktoken.prototype.encode_ordinary;
    const readFile = fs.readFileSync;
    /** @type {Map<string, Uint32Array>} */
    const counts = new Map();
    /** @type {State | null} */
    let state = null;
    let useRAM = false, memo = false;
    /** @overload @param {fs.PathOrFileDescriptor} file
     * @param {{ encoding?: null | undefined, flag?: string | undefined } | null} [options] @returns {NonSharedBuffer} */
    /** @overload @param {fs.PathOrFileDescriptor} file
     * @param {{ encoding: BufferEncoding, flag?: string | undefined } | BufferEncoding} options @returns {string} */
    /** @overload @param {fs.PathOrFileDescriptor} file
     * @param {(fs.ObjectEncodingOptions & { flag?: string | undefined }) | BufferEncoding | null} [options]
     * @returns {string | NonSharedBuffer} */
    /** @this {typeof fs} @param {Parameters<typeof fs.readFileSync>} args */
    function tracedRead(...args) {
        if (!state) return readFile.apply(this, args);
        const a = now();
        const result = readFile.apply(this, args);
        state.reads++;
        state.readMs += now() - a;
        return result;
    }
    fs.readFileSync = tracedRead;
    /** @this {import('tiktoken').Tiktoken} @param {string} s @param {[]} args */
    Tiktoken.prototype.encode_ordinary = function (s, ...args) {
        if (!state) return encode.call(this, s, ...args);
        const a = now(), isFile = wholeFiles.has(s);
        let result = memo && isFile ? counts.get(s) : null;
        if (result) state.hits++;
        else {
            result = encode.call(this, s, ...args);
            if (isFile && memo) counts.set(s, result);
        }
        const ms = now() - a;
        if (isFile) {
            state.fileTokensMs += ms;
            state.wholeFiles++;
        } else state.excerptTokensMs += ms;
        return result;
    };
    e["db"].chunksContaining = (term, limit, accepts, matches) => {
        if (!useRAM) return originalSQL(term, limit, accepts, matches);
        const needle = fold(term);
        /** @type {number[]} */
        const ids = [];
        for (let i = 0; i < lower.length; i++) {
            if (lower[i].includes(needle) && accepts(slots.chunkIds[i]) && matches(slots.rawCodes[i]))
                ids.push(slots.chunkIds[i]);
        }
        return { rows: ids.length > limit ? [] : e["db"].getChunksByIds(ids), total: ids.length };
    };
    try {
        report.factorial = {};
        for (const [key, c] of Object.entries(cases)) {
            const modes = ['control', 'ram', 'both', 'tokens'];
            /** @type {Record<string, State[]>} */
            const sets = Object.fromEntries(modes.map(k => [k, []]));
            const mismatches = Object.fromEntries(modes.map(k => [k, 0]));
            /** @type {string | undefined} */
            let expected;
            for (let i = 0; i <= report.repetitions; i++) {
                for (let j = 0; j < modes.length; j++) {
                    const mode = modes[(i + j) % modes.length];
                    useRAM = mode === 'ram' || mode === 'both';
                    memo = mode === 'tokens' || mode === 'both';
                    state = { reads: 0, readMs: 0, wholeFiles: 0, fileTokensMs: 0, hits: 0, excerptTokensMs: 0, elapsed: 0 };
                    const a = now();
                    const res = await run(e, c);
                    state.elapsed = now() - a;
                    validate(res);
                    if (!expected) expected = JSON.stringify(res);
                    if (i) {
                        if (JSON.stringify(res) !== expected) mismatches[mode]++;
                        sets[mode].push(state);
                    }
                    state = null;
                }
            }
            report.factorial[key] = Object.fromEntries(modes.map(mode =>
                [mode, { ...aggregate(sets[mode]), mismatches: mismatches[mode] }]));
        }
        const six = report.factorial.six.control.fileTokensMs;
        assert(Array.isArray(six) && six[0] > 0, 'No se instrumentó el tokenizador');
    } finally {
        Tiktoken.prototype.encode_ordinary = encode;
        fs.readFileSync = readFile;
        e["db"].chunksContaining = originalSQL;
        e.shutdown();
    }
}

async function echoServer() {
    const { McpServer } = await import('@modelcontextprotocol/sdk/server/mcp.js');
    const { StdioServerTransport } = await import('@modelcontextprotocol/sdk/server/stdio.js');
    const { z } = await import('zod');
    const server = new McpServer({ name: 'synthetic-only', version: '1.0.0' });
    const inputSchema = { action: z.literal('context'), query: z.string(), terms: z.array(z.string()) };
    server.registerTool(tool, { inputSchema }, async () => ({ content: [{ type: 'text', text: 'x'.repeat(1326) }] }));
    await server.connect(new StdioServerTransport());
}

/** @param {Report} report @param {z.infer<typeof Case>} c */
async function transport(report, c) {
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
    const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
    const client = new Client(clientInfo);
    const tr = new StdioClientTransport({ command: process.execPath, args: [process.argv[1], 'eco'], env: {}, cwd: repo });
    const q = { name: tool, arguments: { action: 'context', ...c } };
    /** @type {number[]} */
    const times = [];
    try {
        await client.connect(tr);
        for (let i = -10; i < report.repetitions; i++) {
            const a = now();
            const r = await client.callTool(q);
            const ms = now() - a;
            const answer = Answer.parse(r);
            assert(!answer.isError && answer.content[0]?.text?.length === 1326);
            report.bytes = Buffer.byteLength(JSON.stringify(r));
            if (i >= 0) times.push(ms);
        }
        [report.p50ms, report.p95ms] = pairs(times);
    } finally {
        await client.close();
    }
}

// Las etapas anidadas se solapan. "Total" es la duración de una muestra completa.
/** @param {string} source @param {string} dir @param {string[]} files @param {string} output */
function compare(source, dir, files, output) {
    /** @template T @param {string} file @param {{ parse: (value: import('../../src/utils/json.js').Json) => T }} shape */
    const sides = (file, shape) => [source, dir].map(folder => shape.parse(read(path.join(folder, file))));
    const a = sides(files[0], Full), b = sides(files[1], Profile), c = sides(files[2], Transport);
    const reference = output === 'control' ? 'Repetición de medir.mjs original' : 'Auditoría del 21-12-2026';
    const label = output === 'control' ? 'original' : 'auditoría';
    for (const [base, current] of [a, b, c]) {
        assert.equal(current.commit, a[1].commit);
        assert.equal(current.repetitions, base.repetitions);
        assert.equal(current.node, a[1].node);
    }
    for (const r of a) {
        assert.equal(r.reopened.length, 6);
        assert.equal(r.mcp.startups.length, 6);
    }
    assert.equal(c[0].bytes, c[1].bytes);
    /** @type {{ stage: string, n: number, before: number[], after: number[], deltaPct: number[], outside: boolean[] }[]} */
    const rows = [];
    const add = (/** @type {string} */ stage, /** @type {number} */ n, /** @type {number[][]} */ [before, after]) => {
        assert([...before, ...after].every(Number.isFinite), stage);
        const pct = before.map((v, i) => 100 * (after[i] - v) / v);
        const outside = pct.map(d => Math.abs(d) > 15);
        rows.push({ stage, n, before, after, deltaPct: pct.map(round), outside });
    };
    /** @type {[keyof z.infer<typeof Full>["reopened"][number], string][]} */
    const reopened = [['init', 'Reabrir motor'], ['reconcile', 'Reconciliar'], ['keywordWithinFirst', 'Preparación léxica'],
        ['firstAfterReconcile', 'Primera tras reconciliar'], ['total', 'Total motor en frío']];
    for (const [key, label] of reopened) add(label, 6, a.map(r => pairs(r.reopened.map(row => row[key]))));
    /** @type {[keyof z.infer<typeof Full>["mcp"]["startups"][number], string][]} */
    const startups = [['connect', 'Arranque MCP'], ['first', 'Primera tras conectar'], ['total', 'Total MCP en frío']];
    for (const [key, label] of startups) add(label, 6, a.map(r => pairs(r.mcp.startups.map(row => row[key]))));
    const labels = { one: '1 término', three: '3 términos', six: '6 términos', broad: 'comunes', symbol: 'símbolo', prose: 'frase' };
    for (const [k, label] of Object.entries(labels)) {
        add('Motor · ' + label, 30, a.map(r => r.baseline[k].elapsed));
        add('Perfil LF, control · ' + label, 20, b.map(r => r.factorial[k].control.elapsed));
        add('MCP · ' + label, 30, a.map(r => r.mcp[k].duration));
    }
    add('SQL exacto · 6 términos', 30, a.map(r => r.baseline.six.exact));
    add('Tokens de archivos · 6 términos', 20, b.map(r => r.factorial.six.control.fileTokensMs));
    add('Lectura · 6 términos', 20, b.map(r => r.factorial.six.control.readMs));
    add('Transporte sintético', 200, c.map(r => [r.p50ms, r.p95ms]));
    const outside = [0, 1].map(i => rows.filter(r => r.outside[i]).length);
    const mismatches = Object.values(b[1].factorial).flatMap(modes => Object.values(modes))
        .reduce((sum, value) => sum + value.mismatches, 0);
    const md = [
        'Milisegundos, rango más próximo. ' + reference + ' frente a F0. Las etapas anidadas se solapan.',
        'En frío se consultan tres términos. El perfil intercala cuatro variantes y muestra el control.',
        'Los porcentajes en negrita superan ±15 % en valor absoluto.', '',
        '| Etapa | n | p50 ' + label + ' | p50 F0 | Δ p50 | p95 ' + label + ' | p95 F0 | Δ p95 |',
        '|---|---:|---:|---:|---:|---:|---:|---:|',
        ...rows.map(r => {
            const cells = [0, 1].flatMap(i => {
                const pct = (r.deltaPct[i] > 0 ? '+' : '') + r.deltaPct[i].toFixed(1) + ' %';
                return [r.before[i], r.after[i], r.outside[i] ? '**' + pct + '**' : pct];
            });
            return '| ' + [r.stage, r.n, ...cells].join(' | ') + ' |';
        }), '',
        'De las ' + rows.length + ' filas superan el margen ' + outside[0] + ' en p50 y ' + outside[1] + ' en p95.',
        'El perfil intercalado difiere del control inicial en ' + mismatches + ' de 480 muestras.', '',
    ].join('\n');
    const summary = { reference, node: a[1].node, native: b[1].native, cpu: a[1].cpu, outside, mismatches, rows };
    fs.writeFileSync(path.join(dir, output + '.json'), JSON.stringify(summary, null, 2) + '\n');
    fs.writeFileSync(path.join(dir, output + '.md'), md);
    console.log(md);
}
