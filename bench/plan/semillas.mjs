// Una clave aleatoria local persistente. Nunca se incluye la clave en el informe.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export const dir = fs.realpathSync(process.env.F0_DIR);
assert.equal(path.basename(dir), "plan");
assert.equal(path.basename(path.dirname(dir)), ".nreki");
const here = fileURLToPath(import.meta.url);
const trust = path.join(dir, "trust");
const seeds = path.join(dir, "semillas");
export const sha = file => createHash("sha256").update(fs.readFileSync(file)).digest("hex");
export const corpus = path.join(dir, "corpus.json");
export const { groups, counts } = JSON.parse(fs.readFileSync(corpus));
export const key = path.join(trust, "trust.key");
export const root = name => {
    assert(/^(nreki|typescript|grep|bordes|c300-\d+)$/.test(name));
    const target = path.join(dir, "copias", name);
    assert.equal(fs.realpathSync(target), target);
    return target;
};
export const database = name => path.join(root(name), ".nreki.db");
export const seed = name => path.join(seeds, name + ".db");
export function environment(name) {
    const env = Object.fromEntries(Object.entries(process.env)
        .filter(([k]) => !/^(NREKI_|VOYAGE_|ANTHROPIC_|OPENAI_|NODE_OPTIONS$)/i.test(k)));
    return { ...env, NREKI_PROJECT_ROOT: root(name), NREKI_SEMANTIC: "off", NREKI_VOYAGE_RERANK: "0",
        NREKI_USER_HOME: path.join(dir, "home"), NREKI_TRUST_DIR: trust,
        ...(name === "grep" && { NREKI_NATIVE: "0" }) };
}

async function build(name) {
    assert.equal(process.cwd(), root(name));
    const { NrekiEngine } = await import("../../dist/engine.js");
    const { verifyState } = await import("../../dist/utils/trust.js");
    const dbPath = database(name);
    const engine = new NrekiEngine({ dbPath, watchPaths: [root(name)] });
    await engine.ensureIndexed();
    const db = engine.db;
    const id = db.getMetadata("owner_db_id");
    assert(id && verifyState("db", id, db.getMetadata("owner_tag")), "Firma inválida");
    const info = { indexed: db.getFileCount(), chunks: db.chunkCount() };
    engine.shutdown();
    if (name === "nreki") assert.deepEqual(info, { indexed: 152, chunks: 3756 });
    fs.copyFileSync(dbPath, seed(name), fs.constants.COPYFILE_EXCL);
    fs.writeFileSync(seed(name) + ".json", JSON.stringify({ ...info, sha: sha(seed(name)), key: sha(key), corpus: sha(corpus) }),
        { flag: "wx" });
}

export function verify(name) {
    const saved = JSON.parse(fs.readFileSync(seed(name) + ".json"));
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
