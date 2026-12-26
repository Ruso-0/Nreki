// Una clave aleatoria local persistente. Nunca se incluye la clave en el informe.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { load, setting } from "../built.mjs";

// Lo que se escribe o se resume byte a byte se comprueba sin reconstruirlo: z cambiaría el orden de las claves.
/** @typedef {import("../../src/utils/json.js").Json} Json */
export const Args = z.object({ action: z.string() }).catchall(z.json());
const Reply = z.object({ jsonrpc: z.string(), id: z.union([z.string(), z.number()]), result: z.object({
    content: z.array(z.object({ type: z.string(), text: z.string().optional() })), isError: z.boolean().optional() }) });
export const Saved = z.object({ name: z.string(), index: z.number(), source: z.string(), args: Args, response: Reply });
/** @param {Json | undefined} value @returns {value is z.infer<typeof Reply>} */
export const isReply = value => Reply.safeParse(value).success;
/** @param {Json} value @returns {value is z.infer<typeof Saved>} */
export const isSaved = value => Saved.safeParse(value).success;
const Query = z.object({ source: z.string(), args: Args, change: z.string().optional() });
const Corpus = z.object({ counts: z.record(z.string(), z.number()), groups: z.array(z.object({
    name: z.string(), files: z.number(), hash: z.string(), queries: z.array(Query) })) });
const Seed = z.object({ indexed: z.number(), chunks: z.number(), sha: z.string(), key: z.string(), corpus: z.string() });

export const dir = fs.realpathSync(setting("F0_DIR"));
assert.equal(path.basename(dir), "plan");
assert.equal(path.basename(path.dirname(dir)), ".nreki");
const here = fileURLToPath(import.meta.url);
const trust = path.join(dir, "trust");
const seeds = path.join(dir, "semillas");
export const sha = (/** @type {string} */ file) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");
export const corpus = path.join(dir, "corpus.json");
export const { groups, counts } = Corpus.parse(JSON.parse(fs.readFileSync(corpus, "utf8")));
export const key = path.join(trust, "trust.key");
export const root = (/** @type {string} */ name) => {
    assert(/^(nreki|typescript|grep|bordes|c300-\d+)$/.test(name));
    const target = path.join(dir, "copias", name);
    assert.equal(fs.realpathSync(target), target);
    return target;
};
export const database = (/** @type {string} */ name) => path.join(root(name), ".nreki.db");
export const seed = (/** @type {string} */ name) => path.join(seeds, name + ".db");
/** @param {string} name */
export function environment(name) {
    const env = Object.fromEntries(Object.entries(process.env)
        .filter(([k]) => !/^(NREKI_|VOYAGE_|ANTHROPIC_|OPENAI_|NODE_OPTIONS$)/i.test(k)));
    return { ...env, NREKI_PROJECT_ROOT: root(name), NREKI_SEMANTIC: "off", NREKI_VOYAGE_RERANK: "0",
        NREKI_USER_HOME: path.join(dir, "home"), NREKI_TRUST_DIR: trust,
        ...(name === "grep" && { NREKI_NATIVE: "0" }) };
}

/** @param {string} name */
async function build(name) {
    assert.equal(process.cwd(), root(name));
    const { NrekiEngine } = await load(new URL("../../dist/", import.meta.url), "engine.js");
    const { verifyState } = await import("../../dist/utils/trust.js");
    const dbPath = database(name);
    const engine = new NrekiEngine({ dbPath, watchPaths: [root(name)] });
    await engine.ensureIndexed();
    const db = engine["db"];
    const id = db.getMetadata("owner_db_id");
    assert(id && verifyState("db", id, db.getMetadata("owner_tag")), "Firma inválida");
    const info = { indexed: db.getFileCount(), chunks: db.chunkCount() };
    engine.shutdown();
    if (name === "nreki") assert.deepEqual(info, { indexed: 152, chunks: 3756 });
    fs.copyFileSync(dbPath, seed(name), fs.constants.COPYFILE_EXCL);
    fs.writeFileSync(seed(name) + ".json", JSON.stringify({ ...info, sha: sha(seed(name)), key: sha(key), corpus: sha(corpus) }),
        { flag: "wx" });
}

/** @param {string} name */
export function verify(name) {
    const saved = Seed.parse(JSON.parse(fs.readFileSync(seed(name) + ".json", "utf8")));
    assert.equal(saved.corpus, sha(corpus));
    assert.equal(saved.key, sha(key));
    assert.equal(saved.sha, sha(seed(name)));
    return saved;
}

if (path.resolve(process.argv[1]) === here) {
    if (process.argv[2] === "--una") {
        await build(process.argv[3]);
    } else {
        for (const d of [trust, seeds, path.join(dir, "home")]) fs.mkdirSync(d, { recursive: true });
        if (!fs.existsSync(key)) fs.writeFileSync(key, randomBytes(32).toString("hex"), { flag: "wx", mode: 0o600 });
        assert(/^[a-f0-9]{64}$/.test(fs.readFileSync(key, "utf8").trim()));
        for (const { name } of [...groups].reverse()) {
            if (!fs.existsSync(seed(name))) {
                console.log("Preparando", name);
                execFileSync(process.execPath, [here, "--una", name], { cwd: root(name), env: environment(name), stdio: "inherit" });
            }
            const { indexed, chunks } = verify(name);
            console.log(name, indexed, chunks);
        }
    }
}
