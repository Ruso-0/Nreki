// Materialize a fixed tree without touching the working index or any live project.
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { builds } from "./candidate-builds.mjs";
import { reserveMachine } from "./candidate-session.mjs";
import { checkPower } from "./candidate-windows.mjs";

const local = path.resolve(".nreki/fgv2");
mkdirSync(local, { recursive: true });
const release = reserveMachine(local);
const env = { ...process.env, GIT_INDEX_FILE: path.join(local, "study.index") };
const git = (/** @type {string[]} */ ...args) => execFileSync("git", args, { env });
// Some parser assets are installed locally and gitignored. Without the same
// grammars a cold reference silently creates top_level rows for entire files.
if (!existsSync("wasm/tree-sitter-typescript.wasm")) throw Error("Install the TypeScript grammar first");
/** @param {string} name @param {string} revision */
function compile(name, revision) {
    checkPower();
    const dir = path.join(local, name);
    mkdirSync(dir, { recursive: true });
    git("read-tree", revision);
    git("checkout-index", "--all", "--force", "--prefix=" + dir.replaceAll("\\", "/") + "/");
    cpSync("wasm", path.join(dir, "wasm"), { recursive: true });
    execFileSync(process.execPath, ["node_modules/typescript/bin/tsc", "-p", dir], { stdio: "inherit" });
    return dir;
}
// A local addon changes the default path. Use the same binary in both
// exports when measuring those revisions on a machine with an addon.
const { addonFileName } = await import("../../dist/native/accelerator.js");
const addon = path.join("crates", "nreki-core", addonFileName());
if (process.argv.includes("--g5")) {
    for (const { dir, revision } of Object.values(builds)) {
        git("merge-base", "--is-ancestor", "ade52a4", revision);
        git("diff", "--exit-code", revision, "HEAD", "--", "crates", "src/native");
        const server = compile(dir, revision);
        if (existsSync(addon)) cpSync(addon, path.join(server, addon));
        console.log("Prepared", dir, revision);
    }
} else {
    const ref = compile("reference", "d8a4f5f");
    compile("phase1", "ac0d3a3");
    const phase1b = compile("phase1b", "746a5b3");
    if (existsSync(addon)) {
        git("diff", "--exit-code", "d8a4f5f", "746a5b3", "--", "crates", "src/native");
        for (const dir of [ref, phase1b]) cpSync(addon, path.join(dir, addon));
    }
    const root = mkdtempSync(path.join(tmpdir(), "fgv2-corpus-"));
    for (const dir of ["src", "tests", "scripts"]) cpSync(path.join(ref, dir), path.join(root, dir), { recursive: true });
    writeFileSync(path.join(local, "root.txt"), root);
    console.log("Prepared reference and immutable corpus in", root);
}
release();
