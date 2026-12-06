/**
 * download-wasm.js — Prepack script to vendor Tree-sitter WASM grammars.
 * Copies grammars from the tree-sitter-wasms devDependency into wasm/ before packing;
 * end users receive wasm/*.wasm directly in the published tarball with zero install scripts.
 */

import { existsSync, mkdirSync, copyFileSync, readdirSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath } from "url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const WASM_DIR = join(__dirname, "..", "wasm");
const WASMS_PKG = join(__dirname, "..", "node_modules", "tree-sitter-wasms", "out");

const NEEDED = [
    "tree-sitter-typescript.wasm",
    "tree-sitter-tsx.wasm",
    "tree-sitter-javascript.wasm",
    "tree-sitter-python.wasm",
    "tree-sitter-go.wasm",
    "tree-sitter-css.wasm",   // v10.11.1
    "tree-sitter-html.wasm",  // v10.11.1
    "tree-sitter-json.wasm",  // v10.11.1
    // v11.0.x multi-language activation - bundled in tree-sitter-wasms@0.1.13
    // Kotlin: Android primary (fwcd/tree-sitter-kotlin@0.3.1)
    // Java: JVM ecosystem (tree-sitter-java@0.20.2, record_declaration supported)
    // C++: Android NDK + cross-platform native (tree-sitter-cpp@0.20.4)
    "tree-sitter-kotlin.wasm",
    "tree-sitter-java.wasm",
    "tree-sitter-cpp.wasm",
    // v11.0.1: C grammar activated for NDK pure C code + headers.
    // tree-sitter-c@0.20.7 bundled via tree-sitter-wasms@0.1.13.
    // Headers .h are routed dynamically at parse time (see parser.ts
    // header-routing logic) — not statically mapped to either C or C++ grammar.
    "tree-sitter-c.wasm",
];

// Tracked in git, never copied from tree-sitter-wasms (whose tree-sitter-rust 0.20.4 rejects stable
// Rust such as c"..", labeled blocks and exclusive range patterns): tree-sitter-rust 0.23.3 from its
// npm tarball (MIT), sha256 f65f354215611fd94ad34134b3427eb3d58cbb745df7b6509ba722184db73d57.
const VENDORED = ["tree-sitter-rust.wasm"];

if (!existsSync(WASM_DIR)) {
    mkdirSync(WASM_DIR, { recursive: true });
}
for (const name of VENDORED) {
    if (!existsSync(join(WASM_DIR, name))) {
        console.warn(`  ⚠ ${name} is missing: it is tracked in git. Restore it with: git checkout -- wasm/${name}`);
    }
}

if (existsSync(WASMS_PKG)) {
    // Copy from tree-sitter-wasms npm package
    // TODO: Add SHA-256 checksum verification after copy to detect supply chain tampering.
    for (const name of NEEDED) {
        const src = join(WASMS_PKG, name);
        const dest = join(WASM_DIR, name);
        if (existsSync(dest)) {
            console.log(`  ✓ ${name} already exists, skipping.`);
            continue;
        }
        if (existsSync(src)) {
            copyFileSync(src, dest);
            console.log(`  ✓ ${name} copied from tree-sitter-wasms.`);
        } else {
            console.warn(`  ⚠ ${name} not found in tree-sitter-wasms package.`);
            console.warn(`     File extension(s) for this grammar will silently fall back to "unsupported".`);
            console.warn(`     If you need this language, upgrade: npm install tree-sitter-wasms@latest`);
        }
    }
} else {
    console.warn("  ⚠ tree-sitter-wasms package not found. Run: npm install tree-sitter-wasms");
    console.warn("  Then re-run this script: node scripts/download-wasm.js");
}

console.log("\n✅ WASM grammars ready.");
if (!process.env.CI) {
    console.log("👉 Next: run `npx nreki init` to activate NREKI globally across Claude Code, Antigravity, Cursor, and Codex (and set your Voyage API key).\n");
}

