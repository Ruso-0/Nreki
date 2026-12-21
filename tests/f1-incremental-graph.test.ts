import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { NrekiEngine } from "../src/engine.js";
import { generateDependencyGraph, type DependencyGraph } from "../src/repo-map.js";

let root: string;
let engine: NrekiEngine;
const put = (file: string, text: string) => fs.writeFileSync(path.join(root, file), text);
const moduleText = (name: string) => 'import { value } from "./' + name + '";\nexport const copy = value;\n';
const shape = (graph: DependencyGraph) => ({
    importedBy: [...graph.importedBy].map(([key, sources]) => [key, [...sources]]),
    inDegree: [...graph.inDegree], tiers: [...graph.tiers],
});

beforeEach(async () => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nreki-f1-graph-")));
    for (const name of ["a", "b"]) put(name + ".ts", "export const value = 1;\n");
    put("c.ts", moduleText("a"));
    put("d.ts", moduleText("b"));
    put("z.ts", moduleText("a"));
    engine = new NrekiEngine({ dbPath: path.join(root, ".nreki.db"), watchPaths: [root] });
    await engine.ensureIndexed();
});

afterEach(() => {
    engine.shutdown();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
});

it("reuses the graph after a body change and keeps old snapshots immutable when the edge changes", async () => {
    const before = await engine.getDependencyGraph();
    expect([...before.importedBy.get("a.ts") ?? []]).toEqual(["c.ts", "z.ts"]);
    const original = shape(before);
    const body = moduleText("a") + "// café\r\n";
    put("c.ts", body);
    await engine.refreshFileChunksIfStale(path.join(root, "c.ts"), body);
    expect(await engine.getDependencyGraph()).toBe(before);
    put("c.ts", moduleText("b"));
    await engine.indexFile(path.join(root, "c.ts"), { verifyContent: true });
    const after = await engine.getDependencyGraph();
    expect(shape(after)).toEqual(shape(await generateDependencyGraph(root)));
    expect([...after.importedBy.get("b.ts") ?? []]).toEqual(["c.ts", "d.ts"]);
    expect(shape(before)).toEqual(original);
});

it("reconciles changed imports and deletions discovered by context itself", async () => {
    await engine.getDependencyGraph();
    const file = path.join(root, "c.ts");
    const body = moduleText("b") + "// changed target\n";
    put("c.ts", body);
    expect(await engine.refreshFileChunksIfStale(file, body)).not.toBeNull();
    expect(shape(await engine.getDependencyGraph())).toEqual(shape(await generateDependencyGraph(root)));
    fs.unlinkSync(file);
    expect(await engine.refreshFileChunksIfStale(file, null)).not.toBeNull();
    expect(shape(await engine.getDependencyGraph())).toEqual(shape(await generateDependencyGraph(root)));
});

it("coalesces successive invalidations even while the first refresh is pending", async () => {
    await engine.getDependencyGraph();
    put("c.ts", moduleText("b"));
    engine.invalidateCachedGraph([path.join(root, "c.ts")]);
    const pending = engine.getDependencyGraph();
    put("d.ts", moduleText("a"));
    engine.invalidateCachedGraph([path.join(root, "d.ts")]);
    const current = await engine.getDependencyGraph();
    expect(shape(await pending)).toEqual(shape(current));
    expect(shape(current)).toEqual(shape(await generateDependencyGraph(root)));
});

it("rebuilds when a rename, removal or new target changes an unchanged importer's resolution", async () => {
    await engine.getDependencyGraph();
    const a = path.join(root, "a.ts"), renamed = path.join(root, "other.ts");
    fs.renameSync(a, renamed);
    engine.invalidateCachedGraph([a, renamed]);
    expect(shape(await engine.getDependencyGraph())).toEqual(shape(await generateDependencyGraph(root)));
    fs.unlinkSync(renamed);
    engine.invalidateCachedGraph([renamed]);
    expect(shape(await engine.getDependencyGraph())).toEqual(shape(await generateDependencyGraph(root)));
    put("a.ts", "export const value = 2;\n");
    engine.invalidateCachedGraph([a]);
    expect(shape(await engine.getDependencyGraph())).toEqual(shape(await generateDependencyGraph(root)));
});

it("preserves importer order across nested directories and similarly named files", async () => {
    fs.mkdirSync(path.join(root, "p"));
    put("p/uso.ts", moduleText("a").replace("./a", "../a"));
    put("p.ts", moduleText("b"));
    await engine.getDependencyGraph();
    put("p.ts", moduleText("a"));
    await engine.indexFile(path.join(root, "p.ts"), { verifyContent: true });
    const current = await engine.getDependencyGraph();
    expect(current.importedBy.get("a.ts")?.has("p/uso.ts")).toBe(true);
    expect(shape(current)).toEqual(shape(await generateDependencyGraph(root)));
});

it("updates Python package imports and Go package targets with full-build ordering", async () => {
    put("py_a.py", "value = 1\n");
    put("py_b.py", "value = 2\n");
    put("read.py", "from py_a import value\n");
    put("go.mod", "module local.test\n");
    for (const pkg of ["first", "second"]) {
        fs.mkdirSync(path.join(root, pkg));
        put(pkg + "/one.go", "package " + pkg + "\n");
        put(pkg + "/two.go", "package " + pkg + "\n");
    }
    put("main.go", 'package main\nimport "local.test/first"\n');
    await engine.getDependencyGraph();
    put("read.py", "from py_b import value\n");
    put("main.go", 'package main\nimport "local.test/second"\n');
    engine.invalidateCachedGraph(["main.go", "read.py"]);
    const current = await engine.getDependencyGraph();
    expect(shape(current)).toEqual(shape(await generateDependencyGraph(root)));
    expect(current.importedBy.get("py_b.py")?.has("read.py")).toBe(true);
    expect(current.importedBy.get("second/two.go")?.has("main.go")).toBe(true);
});
