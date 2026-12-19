// Materialize a fixed tree without touching the working index or any live project.
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const local = path.resolve(".nreki/fgv2");
const ref = path.join(local, "reference");
mkdirSync(ref, { recursive: true });
const env = { ...process.env, GIT_INDEX_FILE: path.join(local, "study.index") };
const git = (...args) => execFileSync("git", args, { env });
git("read-tree", "d8a4f5f");
git("checkout-index", "--all", "--force", "--prefix=" + ref.replaceAll("\\", "/") + "/");
// Some parser assets are installed locally and gitignored. Without the same
// grammars a cold reference silently creates top_level rows for entire files.
if (!existsSync("wasm/tree-sitter-typescript.wasm")) throw Error("Install the TypeScript grammar first");
cpSync("wasm", path.join(ref, "wasm"), { recursive: true });
const root = mkdtempSync(path.join(tmpdir(), "fgv2-corpus-"));
for (const dir of ["src", "tests", "scripts"]) cpSync(path.join(ref, dir), path.join(root, dir), { recursive: true });
writeFileSync(path.join(local, "root.txt"), root);
execFileSync(process.execPath, ["node_modules/typescript/bin/tsc", "-p", ref], { stdio: "inherit" });
console.log("Prepared reference and immutable corpus in", root);
