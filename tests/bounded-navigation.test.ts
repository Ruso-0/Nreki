import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { NrekiEngine } from "../src/engine.js";
import { estimateTokens } from "../src/utils/token-estimator.js";
import { ASTParser } from "../src/parser.js";
import { handleContext } from "../src/handlers/context-pack.js";
import { handleFastGrep, handleSearch } from "../src/handlers/navigate.js";
import type { RouterDependencies } from "../src/router.js";
import { listIn, objectIn } from "./json-file.js";

// A navigation answer from a reconciled index is the index's own answer, in the format asked
// for; only auxiliary stages (dependency graph, Voyage) have a budget, and they degrade alone.

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
});

const project = (files: Record<string, string>) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-bounded-"));
    for (const [rel, text] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
        fs.writeFileSync(path.join(root, rel), text);
    }
    cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
    return root;
};
const engineOn = (root: string) => {
    const engine = new NrekiEngine({ watchPaths: [root], dbPath: path.join(root, ".nreki.db") });
    cleanups.push(() => engine.shutdown());
    return engine;
};
it("fits fresh disk matches into the requested context budget while the index is warming", async () => {
    const source = Array.from({ length: 8 }, (_, i) =>
        "export const orderId" + i + " = buildSalesInvoice(" +
        Array.from({ length: 50 }, (_, n) => n * n).join(", ") + ");").join("\n");
    const engine = engineOn(project({ "pending.ts": source }));
    await engine.initialize();
    vi.spyOn(engine, "ensureIndexedBackground").mockReturnValue(false);
    vi.spyOn(engine, "ensureIndexed").mockResolvedValue(undefined);
    vi.spyOn(engine, "hasFreshIndex").mockReturnValue(false);
    for (const token_budget of [300, 900]) {
        const response = await handleContext({ action: "context", query: "buildSalesInvoice()", token_budget },
            { engine } as RouterDependencies);
        const text = response.content[0].text;
        expect(text).toContain("partial coverage");
        expect(text).toContain("pending.ts:L1");
        expect(text).toContain("buildSalesInvoice");
        expect(text).not.toContain("Read receipt");
        expect(estimateTokens(text)).toBeLessThanOrEqual(token_budget);
    }
});

/** Holds every dependency-graph request, as a cold graph of a large repository does. */
const stallGraph = (engine: NrekiEngine) => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const lookup = engine.getDependencyGraph.bind(engine);
    vi.spyOn(engine, "getDependencyGraph").mockImplementation(async () => {
        await gate;
        return lookup();
    });
    cleanups.push(() => release());
};
const timed = async <T>(work: Promise<T>) => {
    const started = performance.now();
    const value = await work;
    return { value, ms: performance.now() - started };
};
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
const FILES = {
    "src/pricing.ts": "export function applyDiscount(total: number, rate: number): number {\n    return total - total * rate;\n}\n",
    "src/checkout.ts": "import { applyDiscount } from \"./pricing\";\nexport function checkout(total: number): number {\n    return applyDiscount(total, 0.1);\n}\n",
};

it("returns the indexed context in one call when a nearly finished index races generic disk matches", async () => {
    const engine = engineOn(project({
        "a.ts": "export function temperatureProbe() { return 1; }",
        "b.ts": "export function pressureProbe() { return 2; }",
        "c.ts": "export function alignSensor() { return 17; }",
    }));
    let resume!: () => void;
    const pause = new Promise<void>(resolve => { resume = resolve; });
    const parse = ASTParser.prototype.parse;
    vi.spyOn(ASTParser.prototype, "parse").mockImplementation(async function (this: ASTParser, file, source, purpose = "symbols") {
        if (purpose === "index" && path.basename(file) === "c.ts") await pause;
        return parse.call(this, file, source, purpose);
    });
    const scan = engine.scanPartialNavigation.bind(engine);
    vi.spyOn(engine, "scanPartialNavigation").mockImplementation(async (...args) => {
        const matches = await scan(...args);
        setTimeout(resume, 20);
        return matches;
    });
    cleanups.push(async () => { resume(); await engine.ensureIndexed(); });
    const { value, ms } = await timed(handleContext({ action: "context", query: "alignSensor" }, { engine } as RouterDependencies));
    expect(value.content[0].text).toContain("return 17");
    expect(value.content[0].text).not.toMatch(/Index warming|Index pending/);
    expect(ms).toBeLessThan(2_500);
});

it("with a fresh index and a stalled graph, context gives the whole symbol and leaves out only its importers", async () => {
    const engine = engineOn(project(FILES));
    await engine.ensureIndexed();
    stallGraph(engine);
    const { value, ms } = await timed(handleContext({ action: "context", query: "applyDiscount" }, { engine } as RouterDependencies));
    const text = value.content[0].text;
    expect(ms).toBeLessThan(2_500);
    expect(text).toContain("return total - total * rate;");
    expect(text).not.toContain("absence not proven");
    expect(text).not.toContain("imported by");
    expect(text).toMatch(/dependency graph/i);
});

it("with a fresh index and a stalled graph, search keeps its ranked answer", async () => {
    const engine = engineOn(project(FILES));
    await engine.ensureIndexed();
    stallGraph(engine);
    const { value, ms } = await timed(handleSearch({ action: "search", query: "applyDiscount" }, { engine } as RouterDependencies));
    const text = value.content[0].text;
    expect(ms).toBeLessThan(2_500);
    expect(text).toContain("src/pricing.ts");
    expect(text).not.toContain("partial coverage");
    expect(text).toMatch(/dependency graph/i);
});

it("with a fresh index, a slow local grep is not cut short: group_by count keeps its exact format", async () => {
    const engine = engineOn(project(FILES));
    await engine.ensureIndexed();
    const grep = engine.fastGrep.bind(engine);
    vi.spyOn(engine, "fastGrep").mockImplementation(async (...args) => {
        await sleep(2_100);
        return grep(...args);
    });
    const { value } = await timed(handleFastGrep({ action: "fast_grep", query: "applyDiscount", group_by: "count" }, { engine } as RouterDependencies));
    const text = value.content[0].text;
    expect(text).toContain("## Semantic Fast Grep (count)");
    expect(text).toContain("Exact total: 3 occurrence(s) on 3 line(s) across 2 file(s) (complete).");
    expect(text).not.toContain("absence not proven");
});

it("with a fresh index and a slow Voyage query, search answers from BM25 and says Voyage was left out", async () => {
    vi.stubEnv("NREKI_SEMANTIC", "voyage");
    vi.stubEnv("VOYAGE_API_KEY", "pa-test");
    let slowQueries = 0;
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: { body: string }) => {
        const body = objectIn(JSON.parse(init.body));
        if (body.input_type === "query") {
            slowQueries++;
            await sleep(2_200); // answered, but later than the navigation budget
        }
        return {
            ok: true, status: 200, headers: new Headers(),
            json: async () => ({ data: listIn(body, "input").map((_text, index) => ({ index, embedding: [1, 0, 0, 0.05] })) }),
        };
    }));
    const engine = engineOn(project(FILES));
    await engine.syncSemanticIndex();
    const { value, ms } = await timed(handleSearch({ action: "search", query: "discount on the total" }, { engine } as RouterDependencies));
    const text = value.content[0].text;
    expect(slowQueries).toBe(1);
    expect(ms).toBeLessThan(2_500);
    expect(text).toMatch(/src\/(pricing|checkout)\.ts/);
    expect(text).not.toContain("partial coverage");
    expect(text).toMatch(/Voyage semantic recall/);
});

it("a graph already built still gives the importers after a slow local stage spent the budget, with no note", async () => {
    const engine = engineOn(project(FILES));
    await engine.ensureIndexed();
    await engine.getDependencyGraph();
    const lookup = engine.getChunksBySymbolExact.bind(engine);
    let slow = true;
    vi.spyOn(engine, "getChunksBySymbolExact").mockImplementation(async (...args) => {
        if (slow) {
            slow = false;
            await sleep(2_100); // the first symbol lookup alone spends the auxiliary budget
        }
        return lookup(...args);
    });
    const { value } = await timed(handleContext({ action: "context", query: "applyDiscount" }, { engine } as RouterDependencies));
    const text = value.content[0].text;
    expect(text).toContain("return total - total * rate;");
    expect(text).toContain("imported by src/checkout.ts");
    expect(text).not.toContain("Left out");
});

it("an index that goes stale during an answer and cannot reconcile in time is answered from disk within the budget", async () => {
    const engine = engineOn(project(FILES));
    let resume!: () => void;
    const pause = new Promise<void>(resolve => { resume = resolve; });
    const reconcile = engine.indexDirectory.bind(engine);
    vi.spyOn(engine, "indexDirectory").mockImplementation(async (...args) => {
        await pause; // a reconciliation a peer's save or a .gitignore change started
        return reconcile(...args);
    });
    cleanups.push(async () => {
        resume();
        await engine.ensureIndexed().catch(() => {});
    });
    // The answer begins on what looked like a reconciled index.
    vi.spyOn(engine, "hasFreshIndex").mockReturnValue(true);
    const { value, ms } = await timed(handleSearch({ action: "search", query: "applyDiscount" }, { engine } as RouterDependencies));
    const text = value.content[0].text;
    expect(ms).toBeLessThan(2_500);
    expect(text).toContain("src/pricing.ts");
    expect(text).toContain("absence not proven");
});

it("while the index warms, fast_grep group_by count gives partial counts over the verified files, with coverage", async () => {
    const root = project(Object.fromEntries(["alpha", "beta", "gamma"].map(name =>
        [`${name}.ts`, `export function ${name}Needle() { return 42; }\n`])));
    const engine = engineOn(root);
    let resume!: () => void;
    const pause = new Promise<void>(resolve => { resume = resolve; });
    let indexParses = 0;
    const parse = ASTParser.prototype.parse;
    vi.spyOn(ASTParser.prototype, "parse").mockImplementation(async function (this: ASTParser, file, source, purpose = "symbols") {
        if (purpose === "index" && ++indexParses === 3) await pause;
        return parse.call(this, file, source, purpose);
    });
    cleanups.push(async () => {
        resume();
        await engine.ensureIndexed().catch(() => {});
    });
    const { value } = await timed(handleFastGrep({ action: "fast_grep", query: "Needle", group_by: "count" }, { engine } as RouterDependencies));
    const text = value.content[0].text;
    expect(engine.hasFreshIndex()).toBe(false);
    expect(text).toContain("## Semantic Fast Grep (count)");
    expect(text).toContain("2/3 files verified");
    // beta.ts is verified a few ms after alpha.ts: it counts as soon as it is verified.
    expect(text).toContain("2 occurrence(s) on 2 line(s) across 2 file(s)");
    expect(text).toContain("alpha.ts: 1 occurrence(s)");
    expect(text).toContain("beta.ts: 1 occurrence(s)");
    expect(text).toMatch(/partial/i);
    expect(text).not.toContain("(complete)");
});

it("a file the watcher indexes during the pass is counted once in a partial count", async () => {
    const root = project(Object.fromEntries(["a", "b", "c", "d"].map(name =>
        [`${name}.ts`, `export function ${name}Needle() { return 42; }\n`])));
    const engine = engineOn(root);
    /** Holds the pass at a file's first index parse: `reached` when it gets there, `open` lets it on. */
    const gate = () => {
        let open!: () => void, arrived!: () => void;
        const opened = new Promise<void>(resolve => { open = resolve; });
        const reached = new Promise<void>(resolve => { arrived = resolve; });
        return { open, opened, arrived, reached, passed: false };
    };
    const atB = gate(), atD = gate();
    const gates = new Map([["b.ts", atB], ["d.ts", atD]]);
    const parse = ASTParser.prototype.parse;
    vi.spyOn(ASTParser.prototype, "parse").mockImplementation(async function (this: ASTParser, file, source, purpose = "symbols") {
        const gate = gates.get(path.basename(file));
        if (purpose === "index" && gate && !gate.passed) {
            gate.passed = true;
            gate.arrived();
            await gate.opened;
        }
        return parse.call(this, file, source, purpose);
    });
    cleanups.push(async () => {
        for (const gate of gates.values()) gate.open();
        await engine.ensureIndexed().catch(() => {});
    });
    engine.ensureIndexedBackground();
    await atB.reached;
    await engine.indexFile(path.join(root, "c.ts")); // the watcher, before the pass gets to c.ts
    // c.ts changes again; the pass reads the new text before the watcher's next event.
    fs.writeFileSync(path.join(root, "c.ts"), "// moved down a line\nexport function cNeedle() { return 42; }\n");
    atB.open();
    await atD.reached;
    const { value } = await timed(handleFastGrep({ action: "fast_grep", query: "Needle", group_by: "count" }, { engine } as RouterDependencies));
    const text = value.content[0].text;
    expect(text).toContain("3/4 files verified");
    expect(text).toContain("3 occurrence(s) on 3 line(s) across 3 file(s)");
    expect(text).toContain("c.ts: 1 occurrence(s) (1 line(s))");
});
