import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { NrekiEngine } from "../src/engine.js";
import { ASTParser } from "../src/parser.js";
import { handleContext } from "../src/handlers/context-pack.js";
import { handleFastGrep, handleSearch } from "../src/handlers/navigate.js";
import type { RouterDependencies } from "../src/router.js";

const RUST_LIB = "struct Resolver;\nimpl Resolver {\n    fn run(&self) {}\n}\nfn resolve_module() {}\n";
const RUST_QUERIES = ["Resolver::run", "Resolver::resolve_module"];

it("with a fresh index and a slow graph, a Rust lookup is the answer it gets with the graph built, plus what was left out", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-rust-warming-"));
    const engine = new NrekiEngine({ watchPaths: [root], dbPath: path.join(root, ".nreki.db") });
    const deps = { engine } as RouterDependencies;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    try {
        fs.writeFileSync(path.join(root, "lib.rs"), RUST_LIB);
        await engine.ensureIndexed();
        const built = await Promise.all(RUST_QUERIES.map(query => handleContext({ action: "context", query }, deps)));
        const lookup = engine.getDependencyGraph.bind(engine);
        vi.spyOn(engine, "getDependencyGraph").mockImplementation(async () => { await gate; return lookup(); });
        const started = performance.now();
        const slow = await Promise.all(RUST_QUERIES.map(query => handleContext({ action: "context", query }, deps)));
        expect(performance.now() - started).toBeLessThan(2500);
        expect(slow[0].content[0].text).toContain("lib.rs:L3");
        for (const [i, answer] of slow.entries()) {
            expect(answer.content[0].text).toBe(`${built[i].content[0].text}\n\n[Left out to stay within the time budget: dependency graph (still building).]`);
        }
    } finally {
        release();
        await new Promise<void>(resolve => setImmediate(resolve));
        engine.shutdown();
        fs.rmSync(root, { recursive: true, force: true });
    }
});

it("while the index warms, a Rust lookup returns the verified method and does not mistake a free function for a method", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-rust-warming-"));
    const engine = new NrekiEngine({ watchPaths: [root], dbPath: path.join(root, ".nreki.db") });
    const deps = { engine } as RouterDependencies;
    let resume!: () => void;
    const pause = new Promise<void>(resolve => { resume = resolve; });
    const parse = ASTParser.prototype.parse;
    const parses = vi.spyOn(ASTParser.prototype, "parse").mockImplementation(async function (
        this: ASTParser, file, source, purpose = "symbols",
    ) {
        if (purpose === "index") await pause; // the reconciliation never verifies lib.rs
        return parse.call(this, file, source, purpose);
    });
    try {
        fs.writeFileSync(path.join(root, "lib.rs"), RUST_LIB);
        const started = performance.now();
        const [pos, neg] = await Promise.all(RUST_QUERIES.map(query => handleContext({ action: "context", query }, deps)));
        expect(performance.now() - started).toBeLessThan(2500);
        expect(engine.hasFreshIndex()).toBe(false);
        expect(pos.content[0].text).toContain("lib.rs:L3");
        expect(neg.content[0].text).toContain("absence not proven");
        expect(neg.content[0].text).not.toContain("lib.rs:L5");
    } finally {
        resume();
        await engine.ensureIndexed().catch(() => {});
        engine.shutdown();
        parses.mockRestore();
        fs.rmSync(root, { recursive: true, force: true });
    }
});

it("answers concurrent cold lookups from this generation and shares the complete index and graph", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-warming-"));
    const engine = new NrekiEngine({ watchPaths: [root], dbPath: path.join(root, ".nreki.db") });
    const deps = { engine } as RouterDependencies;
    const counts = { index: 0, symbols: 0 };
    let resume!: () => void;
    const pause = new Promise<void>(resolve => { resume = resolve; });
    const parse = ASTParser.prototype.parse;
    const parses = vi.spyOn(ASTParser.prototype, "parse").mockImplementation(async function (
        this: ASTParser, file, source, purpose = "symbols",
    ) {
        counts[purpose]++;
        if (purpose === "index" && counts.index === 2) await pause;
        return parse.call(this, file, source, purpose);
    });
    const reconciliation = vi.spyOn(engine, "indexDirectory");
    try {
        for (const name of ["alpha", "beta", "gamma"]) {
            fs.writeFileSync(path.join(root, name + ".ts"), `export function ${name}Needle() { return 42; }\n`);
        }
        fs.mkdirSync(path.join(root, "target"));
        fs.writeFileSync(path.join(root, "target", "hidden.ts"), "export const alphaNeedle = 'IGNORE_ME';\n");
        const started = performance.now();
        const args = { action: "context", query: "alphaNeedle" };
        const results = await Promise.all([handleContext(args, deps), handleContext(args, deps),
            handleSearch({ ...args, action: "search" }, deps), handleFastGrep({ ...args, action: "fast_grep" }, deps),
            handleFastGrep({ action: "fast_grep", query: "gammaNeedle" }, deps)]);
        const elapsed = performance.now() - started;
        expect(elapsed).toBeLessThan(2500);
        expect(engine.hasFreshIndex()).toBe(false);
        expect(engine.getIndexProgress()).toMatchObject({ filesVerified: 1, totalFiles: 3 });
        for (const [i, response] of results.entries()) {
            const text = response.content[0].text;
            expect(text).toContain("1/3 files verified");
            expect(text).toContain("absence not proven");
            expect(text).toContain(i === 4 ? "gamma.ts:L1" : "alpha.ts:L1");
            expect(text).not.toContain("IGNORE_ME");
            expect(text).not.toContain("embeddings are already cached");
        }
        expect(reconciliation).toHaveBeenCalledTimes(1);
        expect(engine.getLastNavigationMetrics()?.partial).toBe(true);
        expect(engine.getLastNavigationMetrics()?.timeToFirstMatchMs).toBeGreaterThanOrEqual(0);
        resume();
        await engine.ensureIndexed();
        const answer = await handleContext(args, deps);
        expect(answer.content[0].text).toContain("alphaNeedle");
        expect(answer.content[0].text).not.toContain("partial coverage");
        await handleSearch({ ...args, action: "search" }, deps);
        expect(counts).toEqual({ index: 3, symbols: 0 });
        expect(engine.getIndexProgress().parseCount).toBe(3);
    } finally {
        resume();
        await engine.ensureIndexed().catch(() => {});
        engine.shutdown();
        parses.mockRestore();
        fs.rmSync(root, { recursive: true, force: true });
    }
});

it("stays within the 2.5s budget and returns local evidence even while another process holds the index lock", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-lock-contention-"));
    const dbPath = path.join(root, ".nreki.db");
    const engine = new NrekiEngine({ watchPaths: [root], dbPath });
    const deps = { engine } as RouterDependencies;
    fs.writeFileSync(path.join(root, "solo.ts"), "export function contendedTarget() { return 77; }\n");
    // Another process in the middle of its save: SQLite's write lock on .nreki/index-lock.sqlite.
    fs.mkdirSync(path.join(root, ".nreki"));
    const holder = new DatabaseSync(path.join(root, ".nreki", "index-lock.sqlite"));
    holder.exec("BEGIN IMMEDIATE");
    const release = () => {
        try { holder.close(); } catch { /* released already */ }
    };
    const releaseTimer = setTimeout(release, 3_000);
    try {
        const started = performance.now();
        const res = await handleContext({ action: "context", query: "contendedTarget" }, deps);
        const elapsed = performance.now() - started;
        expect(elapsed).toBeLessThan(2_500);
        expect(res.content[0].text).toContain("contendedTarget");
    } finally {
        clearTimeout(releaseTimer);
        release();
        await engine.ensureIndexed().catch(() => {});
        engine.shutdown();
        fs.rmSync(root, { recursive: true, force: true });
    }
});

it("serves live disk bytes in warm context even before Chokidar's debounce window fires", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-live-context-"));
    const engine = new NrekiEngine({ watchPaths: [root], dbPath: path.join(root, ".nreki.db") });
    const deps = { engine } as RouterDependencies;
    const pad = Array.from({ length: 180 }, (_, i) => `export const pad_${i} = ${i};`).join("\n");
    const file = path.join(root, "large.ts");
    try {
        fs.writeFileSync(file, `${pad}\nexport function liveSymbol() {\n  return "STALE_SNAPSHOT";\n}\n`);
        await engine.ensureIndexed();
        await engine.startWatcher();
        fs.writeFileSync(file, `${pad}\nexport function liveSymbol() {\n  return "FRESH_DISK_BYTES";\n}\n`);
        const res = await handleContext({ action: "context", query: "liveSymbol" }, deps);
        expect(res.content[0].text).toContain("FRESH_DISK_BYTES");
        expect(res.content[0].text).not.toContain("STALE_SNAPSHOT");
    } finally {
        engine.shutdown();
        fs.rmSync(root, { recursive: true, force: true });
    }
});

it("surfaces definitions after top-of-file comments and beyond the first 256 files during partial scans", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-partial-deep-"));
    const engine = new NrekiEngine({ watchPaths: [root], dbPath: path.join(root, ".nreki.db") });
    try {
        for (let i = 0; i < 265; i++) {
            const name = `f_${String(i).padStart(3, "0")}.js`;
            const body = i === 260
                ? [
                    "// Module: deepParseTarget harness header",
                    ...Array.from({ length: 15 }, (_, k) => `const c_${k} = ${k};`),
                    "export function deepParseTarget(input) { return input; }",
                ].join("\n") + "\n"
                : `export const filler_${i} = ${i};\n`;
            fs.writeFileSync(path.join(root, name), body);
        }
        const hits = await engine.scanPartialNavigation(
            { terms: ["deepParseTarget"], ignoreCase: true, limit: 8 },
            Date.now() + 2_000,
        );
        expect(hits.some(h => h.includes("f_260.js:L17") && h.includes("export function deepParseTarget"))).toBe(true);
    } finally {
        engine.shutdown();
        fs.rmSync(root, { recursive: true, force: true });
    }
});
