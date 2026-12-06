import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { AstSandbox } from "../src/ast-sandbox.js";
import { CircuitBreaker } from "../src/circuit-breaker.js";
import { NrekiDB } from "../src/database.js";
import { NrekiEngine } from "../src/engine.js";
import { handleContext } from "../src/handlers/context-pack.js";
import { handleEdit } from "../src/handlers/code/edit.js";
import { SpectralMath } from "../src/kernel/spectral-topology.js";
import { TokenMonitor } from "../src/monitor.js";
import { ASTParser } from "../src/parser.js";
import { getOrGenerateRepoMap } from "../src/repo-map.js";
import type { RouterDependencies } from "../src/router.js";

// Navigation reads the import graph's edges and tiers; the spectral topology (clusters, v2,
// Fiedler) is computed where it is read: the edit Bridge Guard and `map`. The map's cache is
// keyed by content, not by size and mtime.

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
});

const project = (files: Record<string, string>) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-topology-"));
    for (const [rel, text] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
        fs.writeFileSync(path.join(root, rel), text);
    }
    cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
    return root;
};
const depsOn = (root: string): RouterDependencies => {
    vi.stubEnv("NREKI_SEMANTIC", "");
    vi.stubEnv("VOYAGE_API_KEY", "");
    const engine = new NrekiEngine({ watchPaths: [root], dbPath: path.join(root, ".nreki.db") });
    cleanups.push(() => engine.shutdown());
    return { engine, monitor: new TokenMonitor(), sandbox: new AstSandbox(), circuitBreaker: new CircuitBreaker(root) };
};
const parserFor = async () => {
    const parser = new ASTParser();
    await parser.initialize();
    cleanups.push(() => parser.shutdown());
    return parser;
};
/** Rewrites `file` and gives it back the same mtime, as an editor or a checkout can. */
const PINNED = new Date("2026-01-01T00:00:00Z");
const rewrite = (file: string, text: string) => {
    fs.writeFileSync(file, text);
    fs.utimesSync(file, PINNED, PINNED);
};

/** Two groups of files that all import each other, joined by bridge.ts (a0 and b0 import it). */
const BRIDGED = (() => {
    const files: Record<string, string> = { "bridge.ts": "export function link(x: number): number {\n    return x;\n}\n" };
    for (const group of ["a", "b"]) {
        for (let i = 0; i < 3; i++) {
            const others = [0, 1, 2].filter(j => j !== i).map(j => `${group}${j}`);
            const imports = [...others.map(o => `import { ${o} } from "./${o}";`),
                ...(i === 0 ? ['import { link } from "./bridge";'] : [])];
            const uses = [...others, ...(i === 0 ? ["link"] : [])].join(", ");
            files[`${group}${i}.ts`] = `${imports.join("\n")}\nexport function ${group}${i}(): number { return 1; }\nexport const uses${i} = [${uses}];\n`;
        }
    }
    return files;
})();

it("navigation reads the import graph without solving its spectral topology", async () => {
    const root = project(BRIDGED);
    const deps = depsOn(root);
    await deps.engine.ensureIndexed();
    const spectral = vi.spyOn(SpectralMath, "analyzeTopology");
    const graph = await deps.engine.getDependencyGraph();
    expect([...(graph.importedBy.get("bridge.ts") ?? [])].sort()).toEqual(["a0.ts", "b0.ts"]);
    expect(graph.clusters).toBeUndefined();
    const answer = await handleContext({ action: "context", query: "link" }, deps);
    expect(answer.content[0].text).toContain("imported by a0.ts, b0.ts");
    expect(spectral).not.toHaveBeenCalled();
});

it("edit still names a structural bridge, from a topology computed when the edit needs it", async () => {
    const root = project(BRIDGED);
    const deps = depsOn(root);
    await deps.engine.ensureIndexed();
    await deps.engine.getDependencyGraph(); // navigation built the graph first
    const res = await handleEdit({
        action: "edit", path: "bridge.ts", symbol: "link", mode: "replace",
        new_code: "export function link(x: number): number {\n    return x * 1;\n}",
    }, deps);
    const text = res.content[0].text;
    expect(res.isError, text).not.toBe(true);
    expect(text).toContain("[BRIDGE GUARD] bridge.ts");
});

it("a cached map is not served after an import changes with the same size and mtime", async () => {
    const root = project({
        "a.ts": "export const x = 1;\n",
        "b.ts": "export const x = 2;\n",
        "main.ts": "import { x } from \"./a\";\nexport const y = x;\n",
    });
    const main = path.join(root, "main.ts");
    fs.utimesSync(main, PINNED, PINNED);
    const parser = await parserFor();
    const first = await getOrGenerateRepoMap(root, parser);
    expect(first.map.graph?.importedBy.get("a.ts")?.has("main.ts")).toBe(true);
    rewrite(main, "import { x } from \"./b\";\nexport const y = x;\n");
    const second = await getOrGenerateRepoMap(root, parser);
    expect(second.fromCache).toBe(false);
    expect(second.map.graph?.importedBy.get("b.ts")?.has("main.ts")).toBe(true);
    expect(second.map.graph?.importedBy.get("a.ts")?.has("main.ts")).toBe(false);
    expect((await getOrGenerateRepoMap(root, parser)).fromCache).toBe(true);
});

it("a cached map is not served after Cargo.toml or tsconfig.json change with the same size and mtime", async () => {
    const root = project({
        "Cargo.toml": "[package]\nname = \"aaa\"\n",
        "src/lib.rs": "pub fn f() {}\n",
        "tsconfig.json": "{ \"compilerOptions\": { \"strict\": true } }\n",
        "x.ts": "export const x = 1;\n",
    });
    for (const manifest of ["Cargo.toml", "tsconfig.json"]) fs.utimesSync(path.join(root, manifest), PINNED, PINNED);
    const parser = await parserFor();
    expect((await getOrGenerateRepoMap(root, parser)).fromCache).toBe(false);
    expect((await getOrGenerateRepoMap(root, parser)).fromCache).toBe(true);
    rewrite(path.join(root, "Cargo.toml"), "[package]\nname = \"bbb\"\n");
    expect((await getOrGenerateRepoMap(root, parser)).fromCache).toBe(false);
    rewrite(path.join(root, "tsconfig.json"), "{ \"compilerOptions\": { \"strict\": false} }\n");
    expect((await getOrGenerateRepoMap(root, parser)).fromCache).toBe(false);
    expect((await getOrGenerateRepoMap(root, parser)).fromCache).toBe(true);
});

it("the engine's map takes the index's hashes only while the stat proves the file unchanged", async () => {
    const root = project({
        "a.ts": "export const x = 1;\n",
        "b.ts": "export const x = 2;\n",
        "main.ts": "import { x } from \"./a\";\nexport const y = x;\n",
    });
    const main = path.join(root, "main.ts");
    fs.utimesSync(main, PINNED, PINNED);
    // The index stores a stat key only for a file changed 3 s ago or more (racily clean otherwise).
    await new Promise<void>(resolve => setTimeout(resolve, 3_100));
    const fromIndex: string[] = [];
    const lookup = NrekiDB.prototype.unchangedHashes;
    vi.spyOn(NrekiDB.prototype, "unchangedHashes").mockImplementation(function (this: NrekiDB) {
        const hashOf = lookup.call(this);
        return (file, stat) => {
            const hash = hashOf(file, stat);
            if (hash) fromIndex.push(path.basename(file));
            return hash;
        };
    });
    const { engine } = depsOn(root);
    await engine.ensureIndexed();
    expect((await engine.getRepoMap()).fromCache).toBe(false);
    fromIndex.length = 0;
    expect((await engine.getRepoMap()).fromCache).toBe(true);
    expect(fromIndex.sort()).toEqual(["a.ts", "b.ts", "main.ts"]);
    // Rewritten with the same size and mtime; no watcher event has re-indexed it yet.
    rewrite(main, "import { x } from \"./b\";\nexport const y = x;\n");
    fromIndex.length = 0;
    const after = await engine.getRepoMap();
    expect(after.fromCache).toBe(false);
    expect(after.map.graph?.importedBy.get("b.ts")?.has("main.ts")).toBe(true);
    expect(fromIndex.sort()).toEqual(["a.ts", "b.ts"]);
}, 20_000);

it("the engine's map follows a same-size, same-mtime edit once the index has it", async () => {
    const root = project({
        "a.ts": "export const x = 1;\n",
        "b.ts": "export const x = 2;\n",
        "main.ts": "import { x } from \"./a\";\nexport const y = x;\n",
    });
    const main = path.join(root, "main.ts");
    fs.utimesSync(main, PINNED, PINNED);
    const { engine } = depsOn(root);
    await engine.ensureIndexed();
    expect((await engine.getRepoMap()).map.graph?.importedBy.get("a.ts")?.has("main.ts")).toBe(true);
    rewrite(main, "import { x } from \"./b\";\nexport const y = x;\n");
    await engine.indexFile(main); // what the watcher does on the change
    const after = await engine.getRepoMap();
    expect(after.fromCache).toBe(false);
    expect(after.map.graph?.importedBy.get("b.ts")?.has("main.ts")).toBe(true);
});
