// Only copy admitted bytes. Do not import, execute or install anything from the input trees.
import path from "node:path";
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { readAdmittedBytes, ReadChecks } from "../../dist/utils/safe-read.js";
import { DEFAULT_EXTENSIONS, DEFAULT_IGNORE, walkProjectFiles, ProjectFilter } from "../../dist/utils/project-filter.js";
import { ProjectTextFiles, decodeText } from "../../dist/search/text-files.js";
import { shouldProcess } from "../../dist/utils/file-filter.js";
import { createHash } from "node:crypto";
import { reserveMachine } from "./candidate-session.mjs";
import { checkPower } from "./candidate-windows.mjs";
const local = fs.realpathSync(".nreki/fgv2");
const release = reserveMachine(local);
/** @type {Record<string, [source: string, query: string, edit: string]>} */
const specs = {
    nreki: [path.join(local, "phase1b"), "physicalLinePreview", "src/handlers/navigate.ts"],
    nova: ["D:/Nova", "unsupported_feature_summary", "crates/db/src/query.rs"],
    public: ["D:/bench-repos/TypeScript", "resolveModuleNamesWorker", "tsc/internal/compiler/fileloader.go"],
};
for (const [repo,[source, query, edit]] of Object.entries(specs)) {
    if (process.argv[2] && process.argv[2] !== repo) continue;
    checkPower();
    const base = fs.realpathSync(source);
    const revision = repo === "nreki" ? "746a5b3" : execFileSync("git", ["-C", base, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    if (repo === "public" && revision !== "fa381208a351c8293d38ea796aed80374e92b87a") throw Error("Different public revision");
    const root = fs.mkdtempSync(path.join(local,"fixture-" + repo + "-"));
    const filter = new ProjectFilter(base);
    /** @type {string[]} */
    const code = [];
    const accept = (/** @type {string} */ file) => DEFAULT_EXTENSIONS.includes(path.extname(file).toLowerCase()) && shouldProcess(file, 0).process;
    for await (const file of walkProjectFiles(base, filter, {accept})) code.push(file);
    const text = await new ProjectTextFiles([base],DEFAULT_IGNORE,DEFAULT_EXTENSIONS).list();
    const seen = new Set(code);
    const input = [...new Set([...code, ...text])];
    /** @type {string[]} */
    const files = [];
    /** @type {Record<string, number>} */
    const omission = {};
    const checks = new ReadChecks(), hash = createHash("sha256");
    let bytes = 0, matching = 0;
    for (let k = 0; k < input.length; k += 32) {
        const batch = input.slice(k, k + 32);
        const reads = await Promise.all(batch.map(file => readAdmittedBytes(base,file,checks)));
        await Promise.all(batch.map(async (file, j) => {
            const read = reads[j];
            const rel = path.relative(base,file).split(path.sep).join("/");
            if (rel.startsWith("../") || path.isAbsolute(rel)) throw Error("Outside fixture");
            if ("skipped" in read) { omission[read.skipped] = (omission[read.skipped] ?? 0) + 1; return; }
            if (!seen.has(file) && decodeText(read.bytes) === null) { omission.binary = (omission.binary ?? 0) + 1; return; }
            const dest = path.join(root,rel);
            files.push(rel);
            bytes += read.bytes.length;
            hash.update(rel).update("\0").update(read.bytes).update("\0");
            if (read.bytes.includes(query)) matching++;
            await fs.promises.mkdir(path.dirname(dest),{recursive:true});
            await fs.promises.writeFile(dest,read.bytes,{flag:"wx"});
        }));
    }
    if (!files.includes(edit) || !matching || (repo === "public" && files.length < 20000)) throw Error("Incomplete fixture: " + repo);
    const result = {repo,revision,bytes,matching,total:files.length,omission,hash:hash.digest("hex")};
    fs.writeFileSync(path.join(local,repo+".fixture.json"),JSON.stringify({...result,root,files,query,edit}));
    console.log(result);
}
release();
