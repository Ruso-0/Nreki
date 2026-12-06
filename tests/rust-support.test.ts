import { afterAll, beforeAll, describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { ASTParser } from "../src/parser.js";
import { AstSandbox } from "../src/ast-sandbox.js";
import { NrekiEngine } from "../src/engine.js";
import { findDefinition } from "../src/ast-navigator.js";
import { tfcCompress } from "../src/compressor-foveal.js";
import { semanticEdit, batchSemanticEdit, detectSignatureChange } from "../src/semantic-edit.js";
import { normalizeRust2024 } from "../src/utils/rust-lexer.js";
import { discoverRustCrates, rustModuleFacts } from "../src/utils/rust-modules.js";
import { buildDependencyGraph, cleanSignature, extractSignature } from "../src/repo-map.js";
import { handlePrepareRefactor } from "../src/handlers/navigate.js";
import type { RouterDependencies } from "../src/router.js";

const parser = new ASTParser(), sandbox = new AstSandbox();
const root = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-rust-"));
const file = path.join(root, "src/lib.rs");
const source = [
    "pub struct Resolver<T>(T);", "pub enum State { Done }", "pub trait Resolve { fn run(&self); }",
    "impl<T> Resolve for Resolver<T> {", "    fn run(&self) { let value = 42; }", "}",
    "pub fn resolve_module() {}", "pub mod nested;", "type Index = usize;", "const LIMIT: usize = 42;",
    "static START: usize = 10;", "macro_rules! empty { () => {} }",
].join("\n");
let engine: NrekiEngine;
beforeAll(async () => {
    fs.mkdirSync(path.dirname(file));
    fs.writeFileSync(file, source);
    engine = new NrekiEngine({ watchPaths: [root], dbPath: path.join(root, ".nreki.db") });
    await engine.initialize();
    await engine.indexDirectory(root);
});
afterAll(() => {
    engine.shutdown();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
});

describe("Rust AST support", () => {
    it("names declarations, impl blocks and their methods independently", async () => {
        const { chunks } = await parser.parse(file, source);
        expect(chunks.map(c => c.symbolName)).toEqual([
            "Resolver", "State", "Resolve", "run", "impl Resolve for Resolver", "run", "resolve_module",
            "nested", "Index", "LIMIT", "START", "empty",
        ]);
        expect(chunks.filter(c => c.nodeType === "method").map(c => c.aliases)).toEqual([["Resolve::run"], ["Resolver::run"]]);
        for (const index of [undefined, engine]) {
            expect(await findDefinition(root, parser, "Resolver::run", "method", index)).toHaveLength(1);
            expect(await findDefinition(root, parser, "Resolver::resolve_module", "any", index)).toEqual([]);
        }
        expect((await tfcCompress(file, source, "Resolver::run", engine)).kind).not.toBe("not_found");
        expect((await tfcCompress(file, source, "Resolver::resolve_module", engine)).kind).toBe("not_found");
    });
    it("edits the struct or its implementation by the requested symbol and rejects an unrelated function", async () => {
        const edit = await semanticEdit(file, "Resolver", undefined, parser, sandbox, root, "patch", true, "(T)", "(T,T)");
        expect(edit.success, edit.error).toBe(true);
        const patch = { path: "src/lib.rs", mode: "patch" as const, symbol: "Resolver::run", search_text: "42", replace_text: "99" };
        const good = await batchSemanticEdit([patch], parser, sandbox, root, true);
        expect(good.success, good.error).toBe(true);
        expect((await batchSemanticEdit([{ ...patch, symbol: "Resolver::resolve_module" }], parser, sandbox, root, true)).success).toBe(false);
        expect((await batchSemanticEdit([{ ...patch, replace_text: "(" }], parser, sandbox, root)).success).toBe(false);
        expect(fs.readFileSync(file, "utf8")).toBe(source);
    });
    it("accepts modern extern items and raw borrows while leaving comments and literals intact", async () => {
        const literals = 'let s = r###"é 💬 unsafe extern &raw mut"###; /* /* &raw const */ unsafe extern */';
        const code = [
            'unsafe /* abi */ extern "system" {', '    safe fn get() -> i32;', '    unsafe fn set(i: i32);', '}',
            'fn pointers() {', literals, 'let mut x = 42;', 'let p = &raw const x;', 'let q = &raw mut x;', '}',
        ].join("\r\n");
        const normalized = normalizeRust2024(code);
        expect(normalized).toContain(literals);
        expect(normalized.split("\r\n").map(l => Buffer.byteLength(l))).toEqual(code.split("\r\n").map(l => Buffer.byteLength(l)));
        expect((await sandbox.validateCode(code, "rust")).valid).toBe(true);
        expect((await sandbox.validateCode(code.replace("&raw const x", "&raw const"), "rust")).valid).toBe(false);
        expect((await sandbox.validateCode("safe fn unexpected() {}", "rust")).valid).toBe(false);
    });
    it("accepts stable Rust that the 0.20 grammar rejected", async () => {
        const modern: Record<string, string> = {
            "C string": "fn f() -> &'static std::ffi::CStr {\n    c\"hello\"\n}\n",
            "raw C string": "fn f() -> &'static std::ffi::CStr {\n    cr#\"a\"b\"#\n}\n",
            "GAT with where": "trait L {\n    type Item<'a> where Self: 'a;\n}\n",
            "labeled block": "fn f() -> i32 {\n    'b: {\n        break 'b 1;\n    }\n}\n",
            "exclusive range pattern": "fn g(x: u8) -> u8 {\n    match x {\n        0..10 => 1,\n        _ => 2,\n    }\n}\n",
        };
        for (const [name, code] of Object.entries(modern)) {
            const result = await sandbox.validateCode(code, "rust");
            expect(result.valid, `${name}: ${JSON.stringify(result.errors)}`).toBe(true);
        }
    });
    it("reads `raw` after `&` as a variable where it is one, and still rejects broken code around it", async () => {
        const valid = [
            "fn f(raw: &[u8]) -> (&[u8], &[u8]) {\n    (&raw[..3], &raw[3..])\n}\n",
            "fn f(raw: S) -> u8 {\n    let p = &raw.field;\n    *p\n}\n",
            "fn f(raw: u8) {\n    g(&raw, \"x\");\n    let r = &&raw;\n    match &raw {\n        _ => {}\n    }\n}\n",
            "fn f(raw: &u8) -> &&u8 {\n    return &raw;\n}\n",
            "fn f(a: bool, raw: &[u8]) -> bool {\n    a && &raw[..1] == b\"x\"\n}\n",
            "fn f(a: &u8, raw: u8, b: bool, c: bool) -> u8 {\n    let _ = b && c;\n    let _ = a & &raw;\n    *a & raw\n}\n",
            "fn f(raw: &[u8]) -> &[u8] {\n    'a: {\n        break 'a &raw[..1];\n    }\n}\n",
            "fn f(x: &u8) {\n    let &raw = x;\n}\nstruct raw;\nfn g(x: &raw) {}\n",
        ];
        for (const code of valid) {
            const result = await sandbox.validateCode(code, "rust");
            expect(result.valid, `${code}${JSON.stringify(result.errors)}`).toBe(true);
        }
        const invalid = [
            "fn &raw() {}\n",
            "fn f(x: S) {\n    x.&raw;\n}\n",
            "fn f() {\n    a::&raw;\n}\n",
            "fn f(raw: u8) {\n    let p = &raw x;\n}\n",
        ];
        for (const code of invalid) expect((await sandbox.validateCode(code, "rust")).valid, code).toBe(false);
        // Only `&` is masked: identifiers, lengths and coordinates stay.
        expect(normalizeRust2024("let p = (&raw[..3], a & raw);")).toBe("let p = ( raw[..3], a & raw);");
    });
    it("finds every site of a variable named raw in prepare_refactor, borrowed ones included", async () => {
        const rawDir = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-rust-raw-var-"));
        const rawEngine = new NrekiEngine({ watchPaths: [rawDir], dbPath: path.join(rawDir, ".nreki.db") });
        try {
            fs.writeFileSync(path.join(rawDir, "lib.rs"), [
                "pub fn split(raw: &[u8]) -> (&[u8], &[u8]) {",
                "    let head = &raw[..3];",
                "    (head, &raw[3..])",
                "}",
            ].join("\n") + "\n");
            await rawEngine.ensureIndexed();
            const res = await handlePrepareRefactor(
                { action: "prepare_refactor", symbol: "raw" },
                { engine: rawEngine } as RouterDependencies,
            );
            const text = res.content[0].text;
            for (const line of ["lib.rs:L1", "lib.rs:L2", "lib.rs:L3"]) expect(text).toContain(line);
        } finally {
            rawEngine.shutdown();
            fs.rmSync(rawDir, { recursive: true, force: true });
        }
    });
    it("discounts only existing Rust diagnostics on unchanged code in an edit", async () => {
        const before = "fn first() {}\nfn old() { let flag = ; }\nfn last() {}";
        const after = before.replace("first() {}", "first() {\n    let x = 0;\n}").replace("last() {}", "last() { let y = 1; }");
        expect((await sandbox.validateCode(before, "rust")).valid).toBe(false);
        expect((await sandbox.validateDiff(before, after, "rust")).valid).toBe(true);
        const bad = after.replace("let y = 1;", "let y = ;");
        expect((await sandbox.validateDiff(before, bad, "rust")).valid).toBe(false);
    });
    it("discounts an existing diagnostic on an unchanged line of a declaration edited above and below it", async () => {
        // `builtin #` (nightly core syntax) is not in the grammar: the file already has that error.
        const before = [
            "fn layout() -> usize {",
            "    let base = 1;",
            "    let off = builtin # offset_of(Header, len);",
            "    base + off",
            "}",
            "",
        ].join("\n");
        expect((await sandbox.validateCode(before, "rust")).valid).toBe(false);
        const after = before.replace("let base = 1;", "let base = 2;").replace("base + off", "base + off + 1");
        expect((await sandbox.validateDiff(before, after, "rust")).valid).toBe(true);
        // A new error in the same declaration is still reported.
        const broken = await sandbox.validateDiff(before, after.replace("let base = 2;", "let base = ;"), "rust");
        expect(broken.valid).toBe(false);
        expect(broken.errors.map(e => e.line)).toContain(2);
        // So is the same unsupported construct written again elsewhere.
        const copied = after + "fn other() -> usize {\n    let off = builtin # offset_of(Header, len);\n    off\n}\n";
        expect((await sandbox.validateDiff(before, copied, "rust")).valid).toBe(false);
    });
    it("resolves grouped use trees, mod files, super and path dependency aliases within their own crates", async () => {
        const sources: Record<string, string> = {
            "app/src/lib.rs": "pub mod nested; mod other; pub use other::{Other as Alias};",
            "app/src/nested/mod.rs": "mod leaf; use super::other::Other; use dep_alias::core::Item;",
            "app/src/nested/leaf.rs": "use crate::other::{Other, nested::*};",
            "app/src/other.rs": "pub struct Other; pub mod nested {}",
            "dep/src/lib.rs": "pub mod core;",
            "dep/src/core.rs": "pub struct Item;",
        };
        for (const [dir, manifest] of [["app", '[package]\nname = "app"\n[dependencies]\ndep_alias = { package = "my-dep", path = "../dep" }'],
            ["dep", '[package]\nname = "my-dep"']]) {
            fs.mkdirSync(path.join(root, dir));
            fs.writeFileSync(path.join(root, dir, "Cargo.toml"), manifest);
        }
        const files = Object.keys(sources);
        const entries = files.map(filePath => ({ filePath, ...rustModuleFacts(sources[filePath]), signatures: [], lineCount: 1 }));
        expect(entries[0].exports).toEqual(["Alias", "nested"]);
        const graph = await buildDependencyGraph(entries, files, { rustCrates: discoverRustCrates(root, files) });
        expect(graph.importedBy.get("dep/src/core.rs")).toEqual(new Set(["app/src/nested/mod.rs", "dep/src/lib.rs"]));
        expect(graph.importedBy.get("app/src/other.rs")).toEqual(new Set(["app/src/lib.rs", "app/src/nested/leaf.rs", "app/src/nested/mod.rs"]));
        expect(graph.importedBy.get("app/src/nested/leaf.rs")).toEqual(new Set(["app/src/nested/mod.rs"]));
    });

    it("accepts Rust 2024 qualified extern statics, empty use<> bounds, and async closures while rejecting broken syntax", async () => {
        const valid2024 = [
            'unsafe extern "C" {',
            "    safe static COUNT: i32;",
            "    pub unsafe static TOTAL: u64;",
            "}",
            "pub fn nums<'a>(&'a self) -> impl Iterator<Item = usize> + use<> { std::iter::empty() }",
            "pub fn make() { let _f = async || 42; let _g = async move |x: i32| { x + 1 }; }",
        ].join("\n");
        expect((await sandbox.validateCode(valid2024, "rust")).valid).toBe(true);
        expect((await sandbox.validateCode("pub fn bad() { let _f = async |x ; }", "rust")).valid).toBe(false);
    });

    it("disambiguates multiple trait impls, generic impls, and #[cfg] functions by patch anchor or UFCS alias", async () => {
        const typesFile = path.join(root, "src/types.rs");
        const typesSource = [
            "pub struct TypeId(pub u32);",
            "impl std::fmt::Display for TypeId {",
            "    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {",
            '        write!(f, "display:{}", self.0)',
            "    }",
            "}",
            "impl std::fmt::Debug for TypeId {",
            "    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {",
            '        write!(f, "debug:{}", self.0)',
            "    }",
            "}",
            "impl From<u32> for TypeId { fn from(v: u32) -> Self { Self(v) } }",
            "impl From<usize> for TypeId { fn from(v: usize) -> Self { Self(v as u32) } }",
            "#[cfg(unix)]",
            "pub fn sep() -> char { '/' }",
            "#[cfg(windows)]",
            "pub fn sep() -> char { '\\\\' }",
        ].join("\n");
        fs.writeFileSync(typesFile, typesSource);

        const patchFmt = await semanticEdit(
            typesFile, "TypeId::fmt", undefined, parser, sandbox, root, "patch", true,
            '"debug:{}"', '"TypeId({})"',
        );
        expect(patchFmt.success, patchFmt.error).toBe(true);
        expect(patchFmt.newContent).toContain('write!(f, "display:{}", self.0)');
        expect(patchFmt.newContent).toContain('write!(f, "TypeId({})", self.0)');

        const ufcsEdit = await semanticEdit(
            typesFile, "<TypeId as Debug>::fmt", undefined, parser, sandbox, root, "patch", true,
            '"debug:{}"', '"dbg:{}"',
        );
        expect(ufcsEdit.success, ufcsEdit.error).toBe(true);

        const genericImplEdit = await semanticEdit(
            typesFile, "impl From<usize> for TypeId", undefined, parser, sandbox, root, "patch", true,
            "v as u32", "(v & 0xffff) as u32",
        );
        expect(genericImplEdit.success, genericImplEdit.error).toBe(true);

        const cfgBatch = await batchSemanticEdit(
            [{ path: "src/types.rs", mode: "patch", symbol: "sep", search_text: "'\\\\'", replace_text: "'|'" }],
            parser, sandbox, root, true,
        );
        expect(cfgBatch.success, cfgBatch.error).toBe(true);
    });

    it("handles Rust lifetimes in signatures, shorthand, and cleanSignature without regressing JS/TS", async () => {
        const twoLifeBefore = [
            "pub fn lower_stmt<'db>(",
            "    ctx: &'db mut LowerCtx,",
            ") {",
            "    if ctx.depth > 0 {",
            "        ctx.step();",
            "    }",
            "}",
        ].join("\n");
        const twoLifeBodyEdit = twoLifeBefore.replace("ctx.depth > 0", "ctx.depth > 1");
        expect(extractSignature(twoLifeBefore)).toBe("pub fn lower_stmt<'db>(\n    ctx: &'db mut LowerCtx,\n)");
        expect(detectSignatureChange(twoLifeBefore, twoLifeBodyEdit)).toBe(false);

        const threeLifeBefore = [
            "pub fn resolve<'db>(",
            "    db: &'db Database,",
            "    node: Expr<'db>,",
            ") -> Ty {",
            "    db.infer(node)",
            "}",
        ].join("\n");
        const threeLifeParamBreak = threeLifeBefore.replace("node: Expr<'db>,", "node: Stmt<'db>, flag: bool,");
        expect(detectSignatureChange(threeLifeBefore, threeLifeParamBreak)).toBe(true);
        const parsedThree = await parser.parse(path.join(root, "src/life.rs"), threeLifeBefore);
        expect(parsedThree.chunks[0]?.shorthand).toContain("node: Expr<'db>");

        expect(cleanSignature("pub enum State")).toBe("State");
        expect(cleanSignature("pub(crate) unsafe fn resolve_module() -> usize")).toBe("resolve_module() -> usize");
        expect(cleanSignature("export const mod = 1")).toBe("mod = 1");
        expect(cleanSignature("export const fn = 1")).toBe("fn = 1");
        expect(detectSignatureChange("export const mod = 1;", "export const fn = 1;")).toBe(true);
        expect(extractSignature("export function greet(msg = 'hi {there}') {\n  return msg;\n}"))
            .toBe("export function greet(msg = 'hi {there}')");
    });

    it("does not mistake the `&raw const` operator for an identifier in prepare_refactor", async () => {
        const rawDir = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-rust-raw-op-"));
        const rawEngine = new NrekiEngine({ watchPaths: [rawDir], dbPath: path.join(rawDir, ".nreki.db") });
        try {
            fs.writeFileSync(path.join(rawDir, "lib.rs"), [
                "pub fn raw() -> i32 { 1 }",
                "pub fn borrow_op() -> i32 {",
                "    let x = raw();",
                "    let _p = &raw const x;",
                "    x",
                "}",
            ].join("\n") + "\n");
            await rawEngine.ensureIndexed();
            const res = await handlePrepareRefactor(
                { action: "prepare_refactor", symbol: "raw" },
                { engine: rawEngine } as RouterDependencies,
            );
            const text = res.content[0].text;
            expect(text).toContain("lib.rs:L1");
            expect(text).toContain("lib.rs:L3");
            expect(text).not.toContain("&raw const x");
        } finally {
            rawEngine.shutdown();
            fs.rmSync(rawDir, { recursive: true, force: true });
        }
    });
});
