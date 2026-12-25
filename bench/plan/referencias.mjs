// Almacenar JSON-RPC completo. Se comparan los resultados, no los id de transporte.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { get_encoding } from "tiktoken";
import { z } from "zod";
import { onText } from "../../dist/utils/chunks.js";
import { dir, groups, verify, database, environment, root, seed, corpus, sha, isReply } from "./semillas.mjs";

/** @typedef {import("../../src/utils/json.js").Json} Json */
/** @typedef {{ total: number, partial: number, errors: number }} Count */
const Listed = z.object({ result: z.object({ tools: z.array(z.json()) }) });
/** @param {Json | undefined} value @returns {value is z.infer<typeof Listed>} */
const isListed = value => Listed.safeParse(value).success;

const run = process.argv[2];
assert(/^[a-z0-9-]+$/.test(run), "Indica un nombre nuevo para la corrida");
const free = process.argv[3] === "--libres";
assert(free || !process.argv[3], "Usar --libres solo para el control con recibos aleatorios");
const receiptFile = path.join(dir, "recibos.json");
const launch = free ? [] : ["--import", new URL("./recibos.mjs", import.meta.url).href];
assert(free || fs.existsSync(receiptFile), "Falta congelar los prefijos con recibos.mjs");
const output = path.join(dir, "referencias", run);
fs.mkdirSync(path.dirname(output), { recursive: true });
fs.mkdirSync(output);
const full = path.join(output, "respuestas.jsonl");
const partials = path.join(output, "plazos.jsonl");
for (const file of [full, partials]) fs.writeFileSync(file, "", { flag: "wx" });
const save = (/** @type {string} */ file, /** @type {Json | object} */ obj) => fs.writeFileSync(path.join(output, file), JSON.stringify(obj, null, 2));
const entry = fileURLToPath(new URL("../../dist/index.js", import.meta.url));
const text = (/** @type {{ content: { text?: string }[] }} */ result) => result.content.map(x => x.text ?? "").join("\n");
const partial = (/** @type {string} */ body) => /^\[(Index warming|Query budget reached|Left out to stay within the time budget)|^Partial \(index warming\)|^Error: .*?(timed out|time budget|timeout)/im.test(body);
/** @type {{ corpus: string, calls: number, partial: number, errors: number, byAction: Record<string, Count>,
 *   bySource: Record<string, Count>, receipts?: string | null, ocultoAusente?: boolean, despues?: boolean, antes?: boolean }} */
const stats = { corpus: sha(corpus), calls: 0, partial: 0, errors: 0, byAction: {}, bySource: {} };
stats.receipts = free ? null : sha(receiptFile);

/** @param {z.infer<typeof Listed>} frame */
function prefix(frame) {
    save("tools-list.json", frame);
    const enc = get_encoding("o200k_base");
    /** @type {Record<string, { o200k: number, claudeEstimado: number }>} */
    const sizes = {};
    const count = (/** @type {string} */ key, /** @type {string} */ str) => {
        const o200k = enc.encode_ordinary(str).length;
        sizes[key] = { o200k, claudeEstimado: Math.round(o200k * 1.64) };
    };
    count("tools/list", JSON.stringify(frame.result));
    count("tools[]", JSON.stringify(frame.result.tools));
    for (const name of ["CLAUDE.md", "AGENTS.md", "SKILL.md"]) {
        const raw = fs.readFileSync(new URL("../../templates/" + name, import.meta.url), "utf8");
        count(name, raw);
    }
    enc.free();
    save("prefijo.json", { factorEstimado: 1.64, tools: frame.result.tools.length, sizes });
}

// Solo el fichero sintético. Retirar la denegación aun si falla la consulta.
/** @param {string} file */
function deny(file) {
    assert.equal(file, path.join(root("bordes"), "privado.ts"));
    assert(fs.lstatSync(file).isFile() && fs.statSync(file).nlink === 1);
    const acl = (/** @type {string[]} */ ...args) => execFileSync("icacls.exe", [file, ...args], { stdio: "pipe" });
    const user = execFileSync("whoami.exe", ["/user", "/fo", "csv", "/nh"], { encoding: "utf8" })
        .match(/S-1-\d+(?:-\d+)+/);
    assert(user, "whoami no dio el SID");
    const sid = "*" + user[0];
    acl("/deny", sid + ":(R)");
    return () => {
        acl("/remove:d", sid);
        assert(fs.readFileSync(file, "utf8").includes("F0_OCULTO"));
    };
}

/** @param {(typeof groups)[number]} group */
async function capture({ name, queries }) {
    const cwd = root(name);
    const { indexed } = verify(name);
    const mutable = path.join(cwd, "cambio.ts");
    const original = name === "bordes" && fs.readFileSync(mutable, "utf8");
    const times = original && fs.statSync(mutable);
    assert(!original || original.includes("F0_ANTES"));
    fs.copyFileSync(seed(name), database(name));
    const client = new Client({ name: "f0", version: "1" });
    const tr = new StdioClientTransport({ command: process.execPath, args: [...launch, entry], env: environment(name), cwd, stderr: "pipe" });
    assert(tr.stderr);
    onText(tr.stderr, text => fs.appendFileSync(path.join(output, "servidor.log"), text));
    /** @type {Json | undefined} */
    let frame;
    /** @type {(() => void) | undefined} */
    let restore;
    // A través de una función: TypeScript daría por hecho que `frame` sigue como se dejó antes de la llamada.
    const latest = () => frame;
    const call = async (/** @type {Record<string, Json>} */ args) => {
        frame = undefined;
        await client.callTool({ name: "nreki_navigate", arguments: args }, undefined, { timeout: 180000 });
        const reply = latest();
        assert(isReply(reply), "No se recibió el resultado MCP");
        return reply;
    };
    try {
        await client.connect(tr);
        const receive = tr.onmessage;
        assert(receive);
        tr.onmessage = (message, /** @type {[]} */ ...rest) => {
            if ("result" in message && "id" in message) frame = z.json().parse(message);
            receive(message, ...rest);
        };
        if (name === "nreki") {
            await client.listTools();
            const listed = latest();
            assert(isListed(listed), "No se recibió la lista de herramientas");
            prefix(listed);
        }
        // La reconciliación puede durar más que la primera petición. No contar las sondas.
        const until = Date.now() + 240000;
        while (true) {
            const probe = await call({ action: "fast_grep", query: "F0_ZZ_SONDA_87acc", limit: 1 });
            if (!partial(text(probe.result))) {
                assert(!probe.result.isError, "Sonda rechazada en " + name);
                break;
            }
            assert(Date.now() < until, "No acabó la reconciliación de " + name);
            await sleep(300);
        }
        for (const [index, { args, source, change }] of queries.entries()) {
            if (change === "deny") {
                const file = path.join(cwd, "privado.ts");
                restore = deny(file);
                assert.throws(() => fs.readFileSync(file), { code: /^(EACCES|EPERM)$/ });
                await sleep(800);
            }
            if (change === "edit") {
                assert(original, "Solo bordes tiene un fichero que cambiar");
                fs.writeFileSync(mutable, original.replace("F0_ANTES", "F0_DESPUES_NUEVO"));
                await sleep(1000);
            }
            const response = await call(args);
            const body = text(response.result);
            if (change === "deny") {
                assert(restore);
                restore();
                restore = undefined;
                stats.ocultoAusente = !body.includes("F0_OCULTO");
                await sleep(800);
            }
            if (source === "cambio.ts") {
                if (change === "edit") stats.despues = body.includes("F0_DESPUES_NUEVO") && !body.includes("F0_ANTES");
                else stats.antes = body.includes("F0_ANTES");
            }
            const timed = partial(body);
            const error = !!response.result.isError;
            const record = { name, index, source, args, response };
            fs.appendFileSync(timed ? partials : full, JSON.stringify(record) + "\n");
            stats.calls++;
            stats.partial += +timed;
            stats.errors += +error;
            /** @type {[Record<string, Count>, string][]} */
            const tallies = [[stats.byAction, args.action], [stats.bySource, source]];
            for (const [obj, label] of tallies) {
                const s = obj[label] ??= { total: 0, partial: 0, errors: 0 };
                s.total++;
                s.partial += +timed;
                s.errors += +error;
            }
        }
        console.log(name, indexed, "acumulado", stats.calls, "plazos", stats.partial, "errores", stats.errors);
    } finally {
        try { await client.close(); } finally {
            if (restore) restore();
            if (original && times) {
                fs.writeFileSync(mutable, original);
                fs.utimesSync(mutable, times.atime, times.mtime);
            }
        }
    }
}

for (const group of groups) await capture(group);
assert.equal(stats.calls, groups.reduce((n, g) => n + g.queries.length, 0));
save("totales.json", stats);
console.log(stats.byAction);
