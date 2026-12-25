import { spawnSync } from 'node:child_process';
import { copyFileSync, cpSync, existsSync, mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const repo = path.resolve(process.argv[2] ?? process.cwd());
const from = (/** @type {string} */ name) => path.join(import.meta.dirname, name);
const source = (/** @type {string} */ name) => path.join(repo, name);
for (const f of ['dist/index.js', 'dist/engine.js', 'src', 'tests', 'scripts',
    'node_modules/@modelcontextprotocol/sdk', 'crates/nreki-core/src/scan.rs']) {
    if (!existsSync(source(f))) throw Error('Falta ' + source(f));
}
// The same folders as in this checkout: the programs import two of its modules by their relative path.
const work = mkdtempSync(path.join(tmpdir(), 'nreki-medicion-'));
const lab = path.join(work, 'bench/fastgrep/lab');
console.log('Carpeta de trabajo', lab);
const target = (/** @type {string} */ name) => path.join(lab, name);
mkdirSync(target('src'), { recursive: true });
mkdirSync(target('corpus'));
for (const f of ['bench/built.mjs', 'dist/utils/chunks.js']) {
    mkdirSync(path.dirname(path.join(work, f)), { recursive: true });
    copyFileSync(path.resolve(import.meta.dirname, '../../..', f), path.join(work, f));
}
for (const f of ['src', 'tests', 'scripts']) {
    cpSync(source(f), target(path.join('corpus', f)), { recursive: true, dereference: false });
}
for (const f of ['study.mjs', 'mcp.mjs', 'measure.mjs', 'wrapper.mjs',
    'Cargo.toml', 'Cargo.lock', 'src/main.rs']) {
    copyFileSync(from(f), target(f));
}
copyFileSync(source('crates/nreki-core/src/scan.rs'), target('src/scan.rs'));
/** @param {string} program @param {string[]} args @param {string} [capture] */
function run(program, args, capture) {
    const child = spawnSync(program, args, {
        cwd: repo, env: { ...process.env, NREKI_SEMANTIC: 'off' },
        encoding: 'utf8', stdio: capture ? ['ignore','pipe','inherit'] : 'inherit',
    });
    if (child.error) throw child.error;
    if (child.status !== 0) throw Error('Fallo en ' + program + ' ' + args[0]);
    if (capture) {
        writeFileSync(target(capture), child.stdout);
        console.log(child.stdout);
    }
}
run(process.execPath, [target('measure.mjs'), lab]);
run('cargo', ['run', '--release', '--locked', '--offline', '--manifest-path',
    target('Cargo.toml'), '--', target('texts.bin')], 'rust-512.txt');
run(process.execPath, [target('mcp.mjs')]);
run(process.execPath, [target('mcp.mjs'), '--js']);
console.log('Mediciones listas en', lab);
