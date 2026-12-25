import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NrekiEngine } from "../src/engine.js";
import { detectMode, detectModeAsync } from "../src/detect-mode.js";
import { DEFAULT_EXTENSIONS, ProjectFilter, walkProjectFiles } from "../src/utils/project-filter.js";
import { defined } from "./defined.js";

describe("shared project discovery", () => {
    let root: string;
    let engine: NrekiEngine | undefined;
    const write = (file: string, text = "export const present = true;\n") => {
        const absolute = path.join(root, file);
        fs.mkdirSync(path.dirname(absolute), { recursive: true });
        fs.writeFileSync(absolute, text);
    };
    beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-filter-")); });
    afterEach(() => {
        engine?.shutdown();
        engine = undefined;
        fs.rmSync(root, { recursive: true, force: true });
    });

    it("prunes repository boundaries and honors scoped negations without hiding executable audit code", async () => {
        write(".gitignore", "*.ts\nnot-this/\n/at-root.js\nblocked/*\n!blocked/allowed.js\n");
        write("src/.gitignore", "!main.ts\n/only-here.js\n");
        fs.mkdirSync(path.join(root, ".git"));
        fs.mkdirSync(path.join(root, "vendored-clone", ".git"), { recursive: true });
        write("linked-tree/.git", "gitdir: elsewhere\n");
        const excluded = ["not-this/main.js", "at-root.js", "src/only-here.js", "src/other.ts",
            "vendored-clone/a.js", "linked-tree/b.js", "blocked/no.js", "audit/current/runs/a.json",
            "audit/evidence/a.json", "nested/__snapshots__/a.json", "dist/a.js"];
        // vendor, out, third_party and a target with no build tool beside it are names, not build output.
        const kept = ["src/main.ts", "src/sub/only-here.js", "blocked/allowed.js",
            "audit/current/repro/differential.cjs", "audit/current/runs/helper.tsx",
            "audit/current/probes.json", "nested/at-root.js", "nested/target/a.rs",
            "out/a.js", "vendor/a.js", "third_party/a.js"];
        for (const f of [...excluded, ...kept]) write(f);
        const filter = new ProjectFilter(root);
        const files: string[] = [];
        for await (const f of walkProjectFiles(root, filter, { accept: f => DEFAULT_EXTENSIONS.includes(path.extname(f)) })) {
            files.push(path.relative(root, f).split(path.sep).join("/"));
        }
        expect(files.slice(0, 2).every(f => f.startsWith("src/"))).toBe(true);
        expect(files.sort()).toEqual(kept.sort());
        for (const f of excluded) expect(filter.allowsPath(path.join(root, f))).toBe(false);
        for (const f of kept) expect(filter.allowsPath(path.join(root, f))).toBe(true);
    });

    const walked = async (filter: ProjectFilter) => {
        const files: string[] = [];
        for await (const f of walkProjectFiles(root, filter, { accept: f => DEFAULT_EXTENSIONS.includes(path.extname(f)) })) {
            files.push(path.relative(root, f).split(path.sep).join("/"));
        }
        return files.sort();
    };

    it("indexes code in folders named vendor, target, out or third_party; a tool's target or vendor stays out", async () => {
        fs.mkdirSync(path.join(root, ".git"));
        fs.mkdirSync(path.join(root, "vendored-clone", ".git"), { recursive: true });
        const manifests = ["crates/core/Cargo.toml", "java/pom.xml", "android/build.gradle", "go/go.mod",
            "legacy/Gopkg.toml", "php/composer.json"];
        for (const manifest of manifests) write(manifest, "{}\n");
        const kept = ["src/vendor/vendor.service.ts", "src/modules/target/aim.ts", "src/io/out/printer.ts",
            "libs/third_party/shim.ts", "crates/core/src/lib.rs", "go/main.go"];
        // Cargo, Maven and Gradle build into target beside their manifest (and at the root);
        // cargo vendor, Go (modules, dep) and Composer copy dependencies into vendor beside theirs.
        // A nested repository stays out.
        const excluded = ["target/debug/build.rs", "crates/core/target/debug/gen.rs", "java/target/classes/Gen.java",
            "android/target/Gen.kt", "crates/core/vendor/serde/src/lib.rs", "go/vendor/github.com/acme/lib/lib.go",
            "legacy/vendor/github.com/pkg/errors/errors.go", "php/vendor/acme/lib.js",
            "node_modules/pkg/index.js", "vendored-clone/a.js"];
        for (const f of [...kept, ...excluded]) write(f, "// nreki-present-marker\n");
        const filter = new ProjectFilter(root);
        expect(await walked(filter)).toEqual([...kept, "php/composer.json"].sort());
        for (const f of excluded) expect(filter.allowsPath(path.join(root, f)), f).toBe(false);
        for (const f of kept) expect(filter.allowsPath(path.join(root, f)), f).toBe(true);
        engine = new NrekiEngine({ dbPath: path.join(root, ".nreki.db"), watchPaths: [root] });
        await engine.ensureIndexed();
        const hits = await engine.fastGrep("nreki-present-marker");
        expect([...new Set(hits.map(hit => path.relative(root, hit.path).split(path.sep).join("/")))].sort()).toEqual([...kept].sort());
    });

    it("lets an explicit .gitignore negation admit a tool's folder, never node_modules", async () => {
        write(".gitignore", "!/target/\n!node_modules/\n*.service.ts\n!src/vendor/**\n");
        const kept = ["target/keep.ts", "src/vendor/vendor.service.ts"];
        const excluded = ["node_modules/pkg/index.js", "src/other.service.ts"];
        for (const f of [...kept, ...excluded]) write(f);
        const filter = new ProjectFilter(root);
        expect(await walked(filter)).toEqual([...kept].sort());
        for (const f of excluded) expect(filter.allowsPath(path.join(root, f)), f).toBe(false);
        for (const f of kept) expect(filter.allowsPath(path.join(root, f)), f).toBe(true);
    });

    it("keeps ignored JavaScript out of project mode detection", async () => {
        write(".gitignore", "generated/\n");
        write("generated/x.js");
        write("target/compile.js");
        write("clone/.git", "gitdir: elsewhere\n");
        write("clone/detect.js");
        expect(detectMode(root)).toBe("syntax");
        expect(await detectModeAsync(root)).toBe("syntax");
    });

    it("shares one lexical graph across concurrent navigation without extra WASM parses", async () => {
        write("src/a.ts", "export function sourceToken() { return true }\n");
        write("src/b.ts", "import {sourceToken} from './a.js';\nexport function beta() { return sourceToken() }\n");
        write("src/c.ts");
        write("ignored/extra.ts");
        write(".gitignore", "ignored/\n");
        engine = new NrekiEngine({ dbPath: path.join(root, ".nreki.db"), watchPaths: [root] });
        await engine.initialize();
        const parse = vi.spyOn(engine.getParser(), "parse");
        await engine.ensureIndexed();
        expect(parse).toHaveBeenCalledTimes(3);
        const [first, second] = await Promise.all([engine.getDependencyGraph(), engine.getDependencyGraph()]);
        expect(first).toBe(second);
        expect(first.importedBy.get("src/a.ts")).toEqual(new Set(["src/b.ts"]));
        expect(first.tiers.has("ignored/extra.ts")).toBe(false);
        expect(await engine.indexFile(path.join(root, "ignored/extra.ts"))).toBeNull();
        expect(parse).toHaveBeenCalledTimes(3);
    });

    // macOS FSEvents can report the .gitignore written just before the watch began. That event
    // restarts the watcher, and the reconciliation it starts indexes the new file instead of the
    // watcher: the test waited for the watcher's own call and failed on macOS (CI, 2026-12-07).
    for (const lateIgnoreEvent of [false, true]) {
        it(`applies the policy to watcher changes after its initial scan${lateIgnoreEvent ? ", also after a late .gitignore event" : ""}`, async () => {
            write("src/ok.js");
            write(".gitignore", "ignored/\n");
            engine = new NrekiEngine({ dbPath: path.join(root, ".nreki.db"), watchPaths: [root] });
            await engine.initialize();
            await engine.startWatcher();
            const watchIndex = vi.spyOn(engine, "indexFile");
            if (lateIgnoreEvent) write(".gitignore", "ignored/\n");
            write("ignored/a.js");
            write("audit/test-results/skipped.json", "{}");
            write("src/after.js");
            // The index itself, whoever filled it: a query would reconcile it on its own.
            const indexed = (file: string) => defined(engine).getChunkIdByPathAndSymbol(path.join(root, file), "present") !== null;
            await vi.waitFor(() => expect(indexed("src/after.js")).toBe(true), { timeout: 10_000 });
            expect(indexed("ignored/a.js")).toBe(false);
            expect(watchIndex.mock.calls.some(([file]) => /a\.js$|skipped\.json$/.test(file))).toBe(false);
        });
    }

    it("reconciles both exclusions and new inclusions after an ignore file changes", async () => {
        write("one/a.js");
        write("two/b.js");
        write(".gitignore", "two/\n");
        engine = new NrekiEngine({ dbPath: path.join(root, ".nreki.db"), watchPaths: [root] });
        await engine.ensureIndexed();
        await engine.startWatcher();
        write(".gitignore", "one/\n");
        const active = engine;
        await vi.waitFor(async () => {
            expect(active.hasFreshIndex()).toBe(true);
            const hits = await active.fastGrep("export const present");
            expect(hits.map(hit => path.basename(hit.path))).toEqual(["b.js"]);
        }, { timeout: 5000 });
        write("two/b.js", "export const newlyWatched = true;\n");
        await vi.waitFor(async () => expect((await active.fastGrep("newlyWatched")).length).toBe(1));
    });

    it("strips a leading UTF-8 BOM from .gitignore so a first-line negation still re-admits files", () => {
        write(".gitignore", "*.ts\n");
        write("src/.gitignore", "\uFEFF!first.ts\n!second.ts\n");
        write("src/first.ts");
        write("src/second.ts");
        write("src/blocked.ts");
        const filter = new ProjectFilter(root);
        expect(filter.allowsPath(path.join(root, "src/first.ts"))).toBe(true);
        expect(filter.allowsPath(path.join(root, "src/second.ts"))).toBe(true);
        expect(filter.allowsPath(path.join(root, "src/blocked.ts"))).toBe(false);
    });
});
