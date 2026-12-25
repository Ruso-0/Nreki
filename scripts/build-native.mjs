#!/usr/bin/env node
/**
 * build-native.mjs — Build NREKI's optional native accelerator (crates/nreki-core)
 * for this machine and put it where src/native/accelerator.ts looks for it:
 * crates/nreki-core/nreki-core.<platform>-<arch>[-abi].node. Needs Rust (cargo).
 * Without it NREKI runs the same engines in JavaScript.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const crate = path.join(root, "crates", "nreki-core");

const build = spawnSync("cargo", ["build", "--release", "--manifest-path", path.join(crate, "Cargo.toml")], { stdio: "inherit" });
if (build.error) {
    console.error(`cargo is not available: ${build.error.message}. Install Rust from https://rustup.rs to build the accelerator.`);
    process.exit(1);
}
if (build.status !== 0) process.exit(build.status ?? 1);

const library = process.platform === "win32" ? "nreki_core.dll"
    : process.platform === "darwin" ? "libnreki_core.dylib" : "libnreki_core.so";
// Same name as addonFileName() in src/native/accelerator.ts.
let abi = "";
if (process.platform === "win32") abi = "-msvc";
if (process.platform === "linux") {
    /** @type {{ header?: { glibcVersionRuntime?: string } } | undefined} */
    const report = process.report?.getReport();
    abi = report?.header?.glibcVersionRuntime ? "-gnu" : "-musl";
}
const target = path.join(crate, `nreki-core.${process.platform}-${process.arch}${abi}.node`);
fs.copyFileSync(path.join(crate, "target", "release", library), target);
console.log(`Built ${path.relative(root, target)}`);
