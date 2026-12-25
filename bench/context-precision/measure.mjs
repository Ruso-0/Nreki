// One interleaved comparison per calibration prompt. Reference paths stay out of this process.
/// <reference lib="es2024.collection" />
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { load } from "../built.mjs";

// The rows are hashed as they were read, so they are checked in place instead of rebuilt.
const Input = z.object({ id: z.string(), lang: z.string(), prompt: z.string(), terms: z.array(z.string()),
    root: z.string(), dbPath: z.string() });
/** @typedef {z.infer<typeof Input>} Input */
/** @param {import("../../src/utils/json.js").Json} value @returns {value is Input[]} */
const isInputs = value => z.array(Input).safeParse(value).success;
const Manifest = z.array(z.tuple([z.string(), z.string(), z.string(), z.string()]));
/** @typedef {typeof import("../../src/handlers/context-pack.js")} ContextPack */
/** @typedef {import("../../src/engine.js").NrekiEngine} NrekiEngine */
const own = new URL("../../dist/", import.meta.url);
/** @type {{ process: NodeJS.Process, precisionTrace?: [ms: number, passages: number, boosts: number][] }} */
const scope = globalThis;

const phase = process.argv[3];
assert(["pilot", "main"].includes(phase));
assert.deepEqual(process.argv.slice(2), ["--uno", phase, "--phase", "precision"]);
const lab = path.resolve("D:/Nreki/.nreki/plan/context-precision-v2");
// Keep the original paths in the hashed inputs. Work only on private copies.
const indexDir = path.resolve(lab, "../context-precision/db");
const lock = path.resolve(lab, "../MIDIENDO.lock");
const check = () => {
    assert(process.env.MEASURE && fs.readFileSync(lock, "utf8") === process.env.MEASURE);
    assert(!fs.existsSync(path.resolve(lab, "../../fgv2/MIDIENDO.lock")));
    assert(process.env.NREKI_SEMANTIC === "off" && !process.env.VOYAGE_API_KEY && !process.env.NREKI_VOYAGE_API_KEY);
    assert(process.env.NREKI_EXP_CONTEXT_LIST !== "1" && process.env.NREKI_EXP_TURN0 !== "1");
};
check();
const read = (/** @type {string} */ file) => JSON.parse(fs.readFileSync(file, "utf8"));
const digest = (/** @type {string} */ value) => createHash("sha256").update(value).digest("hex");
const rows = read(path.join(lab, phase + ".json"));
assert(isInputs(rows), "Unexpected shape of " + phase + ".json");
const manifest = Manifest.parse(read(path.join(import.meta.dirname, "inputs.json"))).filter(([, group]) => group === phase);
assert.equal(rows.length, phase === "main" ? 92 : 8);
assert.deepEqual(rows.map(r => [r.id, r.lang]), manifest.map(([id, , lang]) => [id, lang]));

// A and B/C use the same reconciled engine. Its auxiliary deadlines must also
// see A's active request. Share the single, unchanged AsyncLocalStorage module.
const base = pathToFileURL(path.resolve("D:/Nreki-context-crlf-secret/dist") + path.sep); // babf591
const timing = new URL("../../dist/utils/navigation-timing.js", import.meta.url);
const baseTiming = new URL("utils/navigation-timing.js", base);
const source = (/** @type {URL} */ url) => fs.readFileSync(url, "utf8").replaceAll("\r\n", "\n");
assert(source(timing) === source(baseTiming), "Navigation timing changed between builds");
let redirects = 0;
const hooks = registerHooks({
    // A stopwatch around the two synchronous RAM passes, with no paths, terms or labels.
    load(url, context, next) {
        const result = next(url, context);
        if (url !== new URL("../../dist/handlers/context-precision.js", import.meta.url).href) return result;
        const before = "importers(ranked, task, terms, bonuses);", after = "bridges(ranked, files, bonuses, cache);";
        assert(result.source !== undefined, "No source for " + url);
        const js = result.source.toString();
        assert(js.includes(before) && js.includes(after));
        return { ...result, source: js.replace(before, "const since = performance.now(); " + before)
            .replace(after, after + " globalThis.precisionTrace.push([performance.now()-since, ranked.length, bonuses.size]);") };
    },
    resolve(name, context, next) {
        if (context.parentURL?.startsWith(base.href) && name.endsWith("/navigation-timing.js")
            && new URL(name, context.parentURL).href === baseTiming.href) {
            redirects++;
            return next(timing.href, context);
        }
        return next(name, context);
    },
});
/** @type {ContextPack["handleContext"]} */
let control;
const { NrekiEngine } = await load(own, "engine.js");
const { handleContext } = await load(own, "handlers/context-pack.js");
const { SessionOutput } = await load(own, "session-output.js");
try {
    control = (await load(base, "handlers/context-pack.js")).handleContext;
    assert(redirects > 0);
} finally {
    hooks.deregister();
}

/** @param {NrekiEngine} engine @param {Pick<Input, "id" | "prompt" | "terms">} row @param {string} arm */
async function ask(engine, row, arm) {
    if (arm === "B") process.env.NREKI_EXP_CONTEXT_PRECISION = "1";
    else delete process.env.NREKI_EXP_CONTEXT_PRECISION;
    try {
        const handler = arm === "A" ? control : handleContext;
        const sessionOutput = new SessionOutput();
        // Match F0's receipt control before rendering, not by rewriting returned text.
        assert(Object.hasOwn(sessionOutput, "prefix"));
        sessionOutput["prefix"] = digest(row.id).slice(0, 10);
        const params = { action: "context", query: row.prompt, terms: [...row.terms] };
        scope.precisionTrace = [];
        const start = performance.now();
        /** @type {Awaited<ReturnType<ContextPack["handleContext"]>>} */
        let answer;
        try {
            answer = await handler(params, { engine, sessionOutput });
        } catch {
            return { ms: performance.now() - start, exception: true, text: "" };
        }
        const ms = performance.now() - start;
        assert(answer.content.length === 1 && typeof answer.content[0].text === "string");
        const relations = scope.precisionTrace;
        assert(arm === "B" || !relations.length);
        return { ms, error: !!answer.isError, text: answer.content[0].text, stages: engine.getLastNavigationMetrics(), relations };
    } finally {
        delete scope.precisionTrace;
        delete process.env.NREKI_EXP_CONTEXT_PRECISION;
    }
}

// A single unlikely word, without camel-case parts that could match real code.
const probe = { id: "warmup", prompt: "zzqvxmtkrpnfwlxgbhcsjd", terms: ["zzqvxmtkrpnfwlxgbhcsjd"] };
const workdir = process.cwd();
const trace = path.join(lab, phase + ".ndjson");
const groups = Map.groupBy(rows, row => row.root);
let count = 0;
const fd = fs.openSync(trace, "wx");
try {
    for (const [root, group] of groups) {
        check();
        assert(fs.realpathSync.native(root) === root);
        const dbPath = group[0].dbPath;
        assert(group.every(r => r.dbPath === dbPath));
        assert(path.isAbsolute(dbPath) && path.dirname(dbPath) === indexDir && fs.statSync(dbPath).isFile());
        process.chdir(root);
        const database = path.join(lab, phase === "pilot" ? "db" : "main-db", path.basename(dbPath));
        assert(fs.statSync(database).isFile());
        const engine = new NrekiEngine({ watchPaths: [root], dbPath: database });
        try {
            // Do not start the watcher or build an import graph explicitly.
            const start = performance.now();
            await engine.ensureIndexed();
            const prepareMs = performance.now() - start;
            assert(engine.hasFreshIndex());
            for (const arm of ["A", "B", "C"]) {
                const warm = await ask(engine, probe, arm);
                assert(!warm.error && !warm.exception && engine.hasFreshIndex(), "Warm-up failed");
            }
            for (const [i, row] of group.entries()) {
                check();
                const order = ["ABC", "BCA", "CAB"][count % 3];
                /** @type {{ id: string, lang: string, input: string, order: string, prepareMs?: number,
                 *   [arm: string]: string | number | Awaited<ReturnType<typeof ask>> | undefined }} */
                const record = { id: row.id, lang: row.lang, input: digest(JSON.stringify(row)), order };
                if (i === 0) record.prepareMs = prepareMs;
                for (const arm of order) record[arm] = await ask(engine, row, arm);
                fs.writeFileSync(fd, JSON.stringify(record) + "\n");
                console.log(phase, ++count, "/", rows.length);
            }
        } finally {
            engine.shutdown();
            process.chdir(workdir);
        }
    }
    assert.equal(count, rows.length);
    check();
} finally {
    fs.closeSync(fd);
    process.chdir(workdir);
}
