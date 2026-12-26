/**
 * Second review of the 2026-12-16 changes: what they had left out or broken, each reproduced
 * against the previous build before it was fixed.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { CircuitBreaker } from "../src/circuit-breaker.js";
import { NrekiEngine } from "../src/engine.js";
import { handleRead } from "../src/handlers/code/read.js";
import { handleFilterOutput } from "../src/handlers/code/utils.js";
import { handleContext } from "../src/handlers/context-pack.js";
import { handleDefinition, handleReferences } from "../src/handlers/navigate.js";
import { wrapWithCircuitBreaker } from "../src/middleware/circuit-breaker.js";
import { filterTerminalOutput } from "../src/terminal-filter.js";
import { estimateTokens } from "../src/utils/token-estimator.js";
import { CognitiveEnforcer } from "../src/hooks/cognitive-enforcer.js";
import { partsOf, routerParts } from "./router-parts.js";
import { atAgentPace } from "./agent-pace.js";
import type { JsonObject } from "../src/utils/json.js";
import { toolText } from "./tool-text.js";
import { ChronosMemory } from "../src/chronos-memory.js";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
    vi.restoreAllMocks();
});

function project(files: Record<string, string>): string {
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "nreki-followup-")));
    for (const [rel, text] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
        fs.writeFileSync(path.join(root, rel), text);
    }
    cleanups.push(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
    return root;
}
async function indexed(files: Record<string, string>) {
    const root = project(files);
    const engine = new NrekiEngine({ watchPaths: [root], dbPath: path.join(root, ".nreki.db") });
    cleanups.push(() => engine.shutdown());
    await engine.initialize();
    await engine.indexDirectory(root);
    return { root, engine, deps: partsOf(engine) };
}
const textOf = (r: { content: Array<{ text?: string }> }) => r.content.map(c => c.text ?? "").join("\n");

describe("path narrows what is found, not the warnings about it", () => {
    const files = {
        "src/pay/price.ts": "import { roundMoney } from \"../util/money\";\nexport function cardPrice(n: number): number {\n    return roundMoney(n * 1.05);\n}\n",
        "src/util/money.ts": "export function roundMoney(n: number): number {\n    return Math.round(n * 100) / 100;\n}\n",
        "src/ui/checkout.ts": "import { cardPrice } from \"../pay/price\";\nexport const total = (n: number): number => cardPrice(n);\n",
        "tools/own.ts": "export function cardPrice(): string {\n    return \"tools\";\n}\n",
    };

    it("an identifier search stays inside the path, also when the best definition is outside", async () => {
        const { root, engine } = await indexed(files);
        const inTools = (file: string) => file.startsWith(path.join(root, "tools"));
        for (const limit of [1, 10]) {
            const hits = await engine.search("cardPrice", limit, { acceptsPath: inTools });
            expect(hits.map(h => path.relative(root, h.path).replace(/\\/g, "/"))).toEqual(["tools/own.ts"]);
        }
    });

    it("context still says who imports the code and what it imports, from outside the path", async () => {
        const { deps } = await indexed(files);
        const text = textOf(await handleContext({ action: "context", query: "cardPrice", path: "src/pay/price.ts" }, deps));
        expect(text).toContain("return roundMoney(n * 1.05);");
        expect(text).toContain("imported by src/ui/checkout.ts");
        expect(text).toContain("return Math.round(n * 100) / 100;");
        expect(text).not.toContain("return \"tools\"");
    });

    it("definition answers from the path and says where else the name is defined", async () => {
        const { deps } = await indexed(files);
        const inside = textOf(await handleDefinition({ action: "definition", symbol: "cardPrice", path: "tools" }, deps));
        expect(inside).toContain("return \"tools\";");
        expect(inside).not.toContain("roundMoney(n * 1.05)");
        expect(inside).toContain("Also defined at: src/pay/price.ts:L2-L4");
        const none = textOf(await handleDefinition({ action: "definition", symbol: "cardPrice", path: "src/util" }, deps));
        expect(none).toContain("Not defined in \"src/util\"");
        expect(none).toContain("tools/own.ts:L1-L3");
    });

    it("references lists the path first and never hides the callers outside it", async () => {
        const { deps } = await indexed(files);
        const text = textOf(await handleReferences({ action: "references", symbol: "cardPrice", path: "src/pay/price.ts" }, deps));
        expect(text).toContain("### src/pay/price.ts");
        expect(text).toMatch(/Outside "src\/pay\/price\.ts": .*src\/ui\/checkout\.ts \(2\)/);
        expect(text).not.toContain("### src/ui/checkout.ts");
    });

    it.each([["definition", handleDefinition], ["references", handleReferences]] as const)(
        "%s does not answer from the parent for a nested repository or a path that is not there", async (action, handle) => {
            const { deps } = await indexed({ ...files, "web/.git": "gitdir: ../.git/worktrees/web\n", "web/price.ts": "export const cardPrice = 1;\n" });
            for (const where of ["web", "missing"]) {
                const result = await handle({ action, symbol: "cardPrice", path: where }, deps);
                expect(result.isError, where).toBe(true);
                expect(textOf(result)).toContain("Nothing searched");
                expect(textOf(result)).not.toContain("tools/own.ts");
            }
        });
});

describe("context spends its budget on code not shown yet", () => {
    const nested = [
        "  async function loadDance() {",
        "    if (loading) return;",
        "    loading = true;",
        "    const { prepareAvocado } = await import('./avocado.js');",
        "    dance = await prepareAvocado(model);",
        "    in3D = true;",
        "    model.addEventListener('webglcontextlost', useFrames, { once: true });",
        "  }",
    ];
    const filler = (n: number, from: number) => Array.from({ length: n }, (_, i) =>
        `  surface.paintRipple(${from + i}, canvas.width * 0.${from + i}, 'ripple layer number ${from + i}', motion.reduced);`);
    const pool = ["export function poolLight(canvas, motion) {", "  let model = canvas.querySelector('.avocado'), dance, loading = false, in3D = false;",
        ...filler(6, 10), ...nested, ...filler(96, 20), "}"].join("\n");
    const avocado = ["export async function prepareAvocado(canvas) {", "  const { scene: model, animations } = await loader.loadAsync('avocado dance.glb');",
        ...Array.from({ length: 16 }, (_, i) => `  const light${i} = new DirectionalLight(0xfff4d${i % 10}, ${i}.5);`),
        "  return seconds => mixer.setTime(seconds);", "}"].join("\n");

    async function answer(order: string[], budget = 900) {
        const { engine, deps } = await indexed({ "pool.js": pool + "\n".repeat(90) + "// end\n", "avocado.js": avocado + "\n".repeat(120) + "// end\n" });
        const hits = await Promise.all(order.map(async (name, i) => {
            const [c] = await engine.getChunksBySymbolExact(name, true);
            return { path: c.path, shorthand: c.shorthand, rawCode: c.raw_code, nodeType: c.node_type, startLine: c.start_line,
                endLine: c.end_line, symbolName: c.symbol_name, score: 100 - i };
        }));
        vi.spyOn(engine, "search").mockResolvedValue(hits);
        return textOf(await handleContext({ action: "context", query: "dancing avocado model of the swimming pool", token_budget: budget }, deps));
    }
    const times = (text: string, needle: string) => text.split(needle).length - 1;

    it.each([
        [["loadDance", "poolLight", "prepareAvocado"]],
        [["poolLight", "loadDance", "prepareAvocado"]],
    ])("shows the next whole hit instead of repeating a nested function in its container's window (%j)", async order => {
        const text = await answer(order);
        expect(times(text, "dance = await prepareAvocado(model);")).toBe(1);
        expect(text).toContain("return seconds => mixer.setTime(seconds);");
    });

    it("with room for both, the window of the large function shows other lines of it", async () => {
        const text = await answer(["loadDance", "poolLight", "prepareAvocado"], 2500);
        expect(times(text, "dance = await prepareAvocado(model);")).toBe(1);
        expect(text).toContain("export function poolLight(canvas, motion) {");
        expect(text).toContain("L2-L8 (matched window of 113L"); // loadDance starts at L9
        expect(text).toContain("return seconds => mixer.setTime(seconds);");
    });

    it("a large function that is the best hit still opens the answer", async () => {
        const text = await answer(["poolLight", "prepareAvocado"], 2500);
        expect(text.indexOf("export function poolLight")).toBeGreaterThan(0);
        expect(text.indexOf("export function poolLight")).toBeLessThan(text.indexOf("export async function prepareAvocado"));
    });

    it.each(["supplier refund ledger; tower crane maintenance window",
        "1. The supplier refund ledger total is wrong.\n2. The tower crane maintenance window is drawn twice."])(
        "shows code for the best hit of every issue, also when it is a large function (%#)", async query => {
            const fn = (name: string, words: string[], n: number) => [`export function ${name}(a, b) {`,
                ...Array.from({ length: n }, (_, i) => `  const ${words[i % words.length]}Step${i} = a + b * ${i}; // ${words.join(" ")}`), "  return a;", "}"].join("\n") + "\n";
            const { deps } = await indexed({
                "src/refund.js": fn("refundSupplier", ["supplier", "refund", "ledger"], 30),
                "src/tower.js": fn("renderTowerSchedule", ["tower", "crane", "maintenance", "window"], 150),
                ...Object.fromEntries(Array.from({ length: 4 }, (_, i) => [`src/refund-note${i}.js`, fn(`refundNote${i}`, ["supplier", "refund", "note"], 40)])),
                ...Object.fromEntries(Array.from({ length: 4 }, (_, i) => [`src/tower-note${i}.js`, fn(`towerNote${i}`, ["tower", "crane"], 45)])),
            });
            const text = textOf(await handleContext({ action: "context", query, token_budget: 1500 }, deps));
            expect(text).toContain("export function refundSupplier");
            expect(text).toMatch(/const (?:tower|crane|maintenance|window)Step\d+ = /);
        });

    const long = (name: string, guards: number, at: string) => [
        `export function ${name}(subtotal, taxRateOffset, ${Array.from({ length: 14 }, (_, i) => `param_${i}`).join(", ")}) {`,
        ...Array.from({ length: guards }, (_, i) => `  if (!param_${i}) return 0;`),
        ...Array.from({ length: 100 - guards }, (_, i) => i === 20 ? at : `  const runningTotalOfLine${i} = subtotal + (${i} * 19) + taxRateOffset;`),
        "  return subtotal;", "}"].join("\n") + "\n";

    it.each([[14, 400], [14, 700], [0, 400], [0, 600]])("a small budget shortens the best hit instead of dropping it (%i guards, %i tokens)", async (guards, budget) => {
        const { deps } = await indexed({ "billing.js": long("calculateCheckout", guards, "  const voucherDiscount = subtotal * 0.85; // loyalty voucher for gold members") });
        const text = textOf(await handleContext({ action: "context", query: "loyalty voucher discount for gold members", token_budget: budget }, deps));
        expect(text).toContain("subtotal * 0.85");
        expect(text).not.toContain("not shown");
        expect(estimateTokens(text)).toBeLessThanOrEqual(budget);
    });

    it.each([[30, 400], [60, 400], [60, 900], [78, 900]])(
        "a small budget shows the part of a %i-line function that matches, and does not count it as read (%i tokens)", async (lines, budget) => {
            const body = ["export function loyaltyTotal(subtotal, taxRateOffset) {", ...Array.from({ length: lines - 3 }, (_, i) => i === lines >> 1
                ? "  const voucherDiscount = subtotal * 0.85; // loyalty voucher for gold members"
                : `  const runningTotalOfLine${i} = subtotal + (${i} * 19) + taxRateOffset;`), "  return subtotal;", "}"].join("\n");
            const { root, deps } = await indexed({ "src/loyalty.js": body + "\n".repeat(90) + "// end\n" });
            const enforcer = new CognitiveEnforcer(root), read = vi.spyOn(enforcer, "registerFocusedSymbols");
            const ask = async (query: string, token_budget?: number) => textOf(await handleContext({ action: "context", query, token_budget }, { ...deps, enforcer }));
            for (const query of ["loyalty voucher discount for gold members", "fix the gold voucher in loyaltyTotal"]) {
                read.mockClear();
                const part = await ask(query, budget);
                expect(part).toContain("subtotal * 0.85");
                expect(estimateTokens(part)).toBeLessThanOrEqual(budget);
                if (!part.includes(body)) expect(read.mock.calls.flatMap(([, names]) => names)).not.toContain("loyaltyTotal");
                expect(await ask(query, 3000)).toContain(body);
                expect(read.mock.calls.flatMap(([, names]) => names)).toContain("loyaltyTotal");
            }
        });

    it("a second function of the best file is not pushed behind weaker files", async () => {
        const fn = (name: string, words: string) => `export function ${name}() {\n    return "${words}";\n}\n`;
        const { root, engine } = await indexed({
            "src/ledger.ts": fn("openLedger", "reconcile supplier refund ledger month") + fn("closeMonth", "reconcile supplier refund ledger month end"),
            // Most of the same words in a longer text: at 0.55 all five of these went before the second function.
            ...Object.fromEntries(Array.from({ length: 5 }, (_, i) =>
                [`src/note${i}.ts`, fn(`note${i}`, "supplier refund ledger month shelf paper tray drawer")])),
            ...Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`src/job${i}.ts`, fn(`job${i}`, "reconcile shelf tray")])),
        });
        const hits = await engine.search("reconcile the supplier refund ledger of the month", 2);
        expect(hits.map(h => path.basename(h.path)), root).toEqual(["ledger.ts", "ledger.ts"]);
    });
});

describe("filter_output tells failures from prose", () => {
    const noise = (n: number, line: (i: number) => string) => Array.from({ length: n }, (_, i) => line(i));
    const breaker = () => {
        const deps = routerParts(os.tmpdir()), { circuitBreaker } = deps;
        vi.spyOn(deps.engine, "logUsage").mockReturnValue(undefined);
        return (output: string) => wrapWithCircuitBreaker(circuitBreaker, "nreki_code", "filter_output",
            () => handleFilterOutput({ action: "filter_output", output }, deps));
    };

    it.each([
        ["rustc", "error[E0308]: mismatched types", "   Compiling crate"],
        ["gcc", "src/parse.c:88:17: error: 'tokn' undeclared (first use in this function)", "[9/200] Building C object f.c.o"],
        ["msvc", "C:\\app\\parse.cpp(88): error C2065: 'tokn': undeclared identifier", "  file.cpp"],
        ["go build", "./main.go:14:9: undefined: cfgg", "go: downloading example.com/mod"],
        ["go test", "--- FAIL: TestRound (0.00s)", "=== RUN   TestOk"],
        ["kotlinc", "e: file:///app/src/Main.kt:14:9 Unresolved reference: cfgg", "> Task :app:step UP-TO-DATE"],
        ["maven", "[ERROR] /app/src/Cart.java:[41,13] cannot find symbol", "[INFO] Building module"],
        ["unknown tool", "the widget compiler reported a fatal problem near line 8", "working on widget"],
    ])("keeps a %s failure past the line limit", (_tool, failure, filler) => {
        const log = [...noise(140, i => `${filler} ${String.fromCharCode(97 + i % 26)}${i}`), failure, ...noise(30, i => `cleaning ${i}${i}`)].join("\n");
        const result = filterTerminalOutput(log, 100);
        expect(result.filtered_text).toContain(failure);
        expect(result.filtered_text.split("\n").length).toBeLessThanOrEqual(101);
        if (_tool !== "unknown tool") expect(result.error_summary.firstError).toBe(failure);
    });

    it("keeps the outcome a long successful run prints last", () => {
        const part = noise(140, i => `compiling part ${String.fromCharCode(97 + i % 26)}${i}`);
        const vitest = [...part, "Test Files  233 passed (233)", "Tests  2638 passed (2646)"].join("\n");
        expect(filterTerminalOutput(vitest, 100).filtered_text).toContain("Tests  2638 passed (2646)");
        const node = [...part, "# tests 131", "# suites 0", "# pass 131", "# fail 0", "# cancelled 0", "# skipped 0", "# todo 0", "# duration_ms 88.1"].join("\n");
        expect(filterTerminalOutput(node, 40).filtered_text).toContain("# pass 131");
    });

    it("gives the truncation note a line of its own, inside the limit", () => {
        const log = [...noise(150, i => `step ${i}: built item_${i * 7}`), "Tests  1 failed | 149 passed (150)"].join("\n");
        const lines = filterTerminalOutput(log, 20).filtered_text.split("\n");
        expect(lines).toHaveLength(20);
        expect(lines.at(-2)).toBe("Tests  1 failed | 149 passed (150)");
        expect(lines.at(-1)).toBe("  [... truncated to 19 lines, 132 lines omitted]");
    });

    it.each([100, 40])("keeps where a Python error happened, which is printed above it (%i lines)", limit => {
        const frame = (file: string, line: number, code: string) => [`  File "${file}", line ${line}, in run`, `    ${code}`, "    ~~~~^^^^^^"];
        const log = [
            ...noise(150, i => `INFO order ${i} charged`), "ERROR could not charge order 150", "Traceback (most recent call last):",
            ...["main", "server", "router", "orders"].flatMap((name, i) => frame(`/app/${name}.py`, i + 6, `${name}_step(order)`)),
            ...frame("/app/shop/coupons.py", 3, "return order['amount'] / order['parts']"),
            ...frame("/usr/lib/python3.13/site-packages/ledger/core.py", 88, "return a / b"),
            "ZeroDivisionError: division by zero", ...noise(149, i => `INFO order ${i + 151} charged`), "300 orders processed",
        ].join("\n");
        const text = filterTerminalOutput(log, limit).filtered_text;
        expect(text).toContain("ZeroDivisionError: division by zero");
        expect(text).toContain("  File \"/app/shop/coupons.py\", line 3, in run\n    return order['amount'] / order['parts']");
        expect(text).toContain("300 orders processed");
        expect(text.split("\n").length).toBeLessThanOrEqual(limit);
    });

    it.each([
        "# Subtest: handles failed payments\nok 1 - handles failed payments\n1..1\n# fail 0",
        "12 passed, 0 failed tests",
        "Passed: 12\nFailed: 0\nFAILED: 0\nBuild succeeded.\n    0 Error(s)",
        "info: reprocessing failed jobs: 0",
    ])("three green runs never trip the breaker (case %#)", async log => {
        const filter = breaker();
        expect(filterTerminalOutput(log).error_summary.errorCount).toBe(0);
        for (let run = 0; run < 3; run++) expect((await filter(log)).isError).toBeFalsy();
    });

    it("a tripped breaker still shows the values of the failure", async () => {
        const filter = breaker();
        const log = "FAIL tests/cart.test.ts\n  ● totals\n\n    Expected: 9\n    Received: 4\n";
        await filter(log);
        await filter(log);
        const tripped = await filter(log);
        expect(tripped.isError).toBe(true);
        expect(textOf(tripped)).toContain("Received: 4");
        expect(textOf(tripped)).toContain("BREAK & BUILD");
    });

    it("the warning of a tripped breaker stays out of the code block cut before it", async () => {
        onTestFinished(atAgentPace());
        const filter = breaker();
        const log = [...noise(120, i => `  ✓ tests/unit-${i}.test.ts (3 tests) ${i}ms`), "FAIL tests/cart.test.ts",
            ...noise(60, i => `    ${i}| const value_${i} = compute(${i}, "argument number ${i}");`)].join("\n");
        const other = new CircuitBreaker();
        const rejected = () => wrapWithCircuitBreaker(other, "nreki_code", "batch_edit", async () => ({
            isError: true, content: [{ type: "text" as const, text: `Patch failed:\n\`\`\`\n${"const a = 1;\n".repeat(300)}\`\`\`` }],
        }));
        for (const run of [() => filter(log), rejected]) {
            await run();
            await run();
            const text = textOf(await run());
            expect(text).toContain("BREAK & BUILD");
            const before = text.slice(0, text.indexOf("**BREAK & BUILD"));
            expect(before.match(/^```/gm)).toHaveLength(2);
        }
    });
});

it("a compressed read over the size limit keeps the notice of a fragile file", async () => {
    const { root, deps } = await indexed({
        "big.ts": Array.from({ length: 900 }, (_, i) => `export function handler${i}(input: number): number {\n    const doubled = input * ${i};\n    return doubled + ${i};\n}`).join("\n"),
    });
    const chronos = new ChronosMemory(root);
    vi.spyOn(chronos, "getContextWarnings").mockReturnValue("\n**[NREKI CHRONOS]** High friction file detected.\n");
    const text = textOf(await handleRead({ action: "read", path: "big.ts", compress: true }, { ...deps, chronos }));
    expect(text).toContain("AUTO-SHIELD");
    expect(text).toContain("High friction file detected");
});

describe("which repository a call works in", () => {
    const app = (value: string) => `export function appMain() {\n    return '${value}';\n}\n`;
    function umbrella(extra: Record<string, string> = {}) {
        const root = project({
            "src/app.js": app("parent"), "web/.git/HEAD": "ref: refs/heads/main\n", "web/src/app.js": app("web"), "web/live.js": app("live"), ...extra,
        });
        return { root, read: (file: string) => fs.readFileSync(path.join(root, file), "utf8") };
    }
    async function connect(root: string, env: Record<string, string> = {}) {
        const client = new Client({ name: "followup-test", version: "1" });
        cleanups.push(() => client.close());
        await client.connect(new StdioClientTransport({
            command: process.execPath, args: [path.resolve(__dirname, "../dist/index.js")], cwd: root, stderr: "ignore",
            env: { VITEST: "true", NREKI_SEMANTIC: "off", NREKI_NATIVE: "0", NREKI_TRUST_DIR: path.join(root, ".test-trust"), ...env },
        }));
        return async (name: string, args: JsonObject) => {
            const result = await client.callTool({ name, arguments: args });
            return { error: !!result.isError, text: toolText(result) };
        };
    }
    const patch = (file: string, from: string) => ({ path: file, mode: "patch", search_text: `'${from}'`, replace_text: "'edited'" });

    it("an edit by relative path never lands in a repository that a read by absolute path entered", async () => {
        const { root, read } = umbrella({ "package.json": "{}" });
        const call = await connect(root);
        const seen = await call("nreki_code", { action: "read", path: path.join(root, "web", "live.js") });
        expect(seen.error, seen.text).toBe(false);
        expect(seen.text).toContain(`project_root:${JSON.stringify(root)}`);
        const unclear = await call("nreki_code", { action: "batch_edit", edits: [patch("src/app.js", "web")] });
        expect(unclear.error, unclear.text).toBe(true);
        expect(unclear.text).toContain("Nothing was written");
        expect([read("src/app.js"), read("web/src/app.js")]).toEqual([app("parent"), app("web")]);
        // Only the checkout has live.js, so this path has one meaning.
        const clear = await call("nreki_code", { action: "batch_edit", edits: [patch("live.js", "live")] });
        expect(clear.error, clear.text).toBe(false);
        const named = await call("nreki_code", { action: "batch_edit", project_root: root, edits: [patch("src/app.js", "parent")] });
        expect(named.error, named.text).toBe(false);
        expect([read("src/app.js"), read("web/src/app.js"), read("web/live.js")]).toEqual([app("edited"), app("web"), app("edited")]);
    });

    it("keeps a worktree and its own submodule in separate write transactions", async () => {
        const tree = ".claude/worktrees/feat";
        const paths = [`${tree}/src/app.js`, `${tree}/lib/src/app.js`];
        const { root, read } = umbrella({
            "package.json": "{}",
            [`${tree}/.git`]: "gitdir: ../../../.git/worktrees/feat\n",
            [`${tree}/lib/.git`]: "gitdir: ../.git/modules/lib\n",
            [paths[0]]: app("same"), [paths[1]]: app("same"),
        });
        const call = await connect(root);
        const edits = paths.map(file => patch(path.join(root, file), "same"));
        for (const edit of edits) expect((await call("nreki_code", { action: "read", path: edit.path })).error).toBe(false);
        for (const ordered of [edits, [...edits].reverse()]) {
            const result = await call("nreki_code", { action: "batch_edit", edits: ordered });
            expect(result.error, result.text).toBe(true);
            expect(result.text).toContain("one workspace");
            expect(paths.map(read)).toEqual([app("same"), app("same")]);
        }
    });

    it.each(["web/lib", "other"])("retains ambiguity after two implicit moves through web to %s", async next => {
        const { root, read } = umbrella({
            "package.json": "{}", "web/deep.js": app("same"),
            [`${next}/.git`]: "gitdir: ../.git/modules/lib\n", [`${next}/deep.js`]: app("same"),
        });
        const call = await connect(root);
        for (const repo of ["web", next]) {
            const seen = await call("nreki_code", { action: "read", path: path.join(root, repo, "deep.js") });
            expect(seen.error, seen.text).toBe(false);
        }
        const edit = { action: "batch_edit", edits: [patch("deep.js", "same")] };
        const blocked = await call("nreki_code", edit);
        expect(blocked.error, blocked.text).toBe(true);
        expect(blocked.text).toContain("project_root");
        expect([read("web/deep.js"), read(`${next}/deep.js`)]).toEqual([app("same"), app("same")]);
        const named = await call("nreki_code", { ...edit, project_root: path.join(root, "web") });
        expect(named.error, named.text).toBe(false);
        expect([read("web/deep.js"), read(`${next}/deep.js`)]).toEqual([app("edited"), app("same")]);
    });

    it("checks the worktree's stricter tsconfig without moving the next call into that checkout", async () => {
        const tree = ".claude/worktrees/feat";
        const config = (strict: boolean) => JSON.stringify({ compilerOptions: { strict, noEmit: true }, include: ["src/**/*.ts"] });
        const before = 'export const v: string = "okay";\n';
        const { root, read } = umbrella({
            "tsconfig.json": config(false), "src/test.ts": before,
            [`${tree}/.git`]: "gitdir: ../../../.git/worktrees/feat\n", [`${tree}/tsconfig.json`]: config(true),
            [`${tree}/src/test.ts`]: before,
        });
        const call = await connect(root);
        const file = path.join(root, tree, "src/test.ts");
        expect((await call("nreki_code", { action: "read", path: file })).error).toBe(false);
        const change = (value: string) => call("nreki_code", { action: "batch_edit", edits: [
            { path: file, mode: "patch", search_text: '"okay"', replace_text: value },
        ] });
        const invalid = await change("null");
        expect(invalid.error, invalid.text).toBe(true);
        expect(invalid.text).toContain("TS2322");
        expect(read(`${tree}/src/test.ts`)).toBe(before);
        const valid = await change('"changed"');
        expect(valid.error, valid.text).toBe(false);
        expect(read(`${tree}/src/test.ts`)).toBe(before.replace("okay", "changed"));
        const parent = await call("nreki_code", { action: "read", path: "src/test.ts" });
        expect(parent.text).toContain('"okay"');
        expect(read("src/test.ts")).toBe(before);
    });

    it("a folder without a project marker stays one project after a visit to a checkout in it", async () => {
        const { root } = umbrella({ "light/package.json": "{}", "light/opt.js": "export const opt = 1;\n" });
        const call = await connect(root);
        await call("nreki_navigate", { action: "outline", path: path.join(root, "web", "live.js") });
        const sibling = await call("nreki_code", { action: "read", path: path.join(root, "light", "opt.js") });
        expect(sibling.error, sibling.text).toBe(false);
        expect(fs.existsSync(path.join(root, "light", ".nreki.db"))).toBe(false);
        const status = await call("nreki_guard", { action: "status" });
        expect(status.text.split("\n").map(line => line.trim())).toContain(`Watched: ${root}`);
    });

    it("the files of a Claude Code worktree are read and edited by absolute path, apart from the main checkout", async () => {
        const tree = ".claude/worktrees/feat";
        const { root, read } = umbrella({ "package.json": "{}", [`${tree}/.git`]: "gitdir: ../../../.git/worktrees/feat\n", [`${tree}/src/app.js`]: app("worktree") });
        const call = await connect(root);
        const file = path.join(root, tree, "src", "app.js");
        expect((await call("nreki_code", { action: "read", path: file })).text).toContain("'worktree'");
        const mixed = await call("nreki_code", { action: "batch_edit", edits: [patch(file, "worktree"), patch(path.join(root, "src", "app.js"), "parent")] });
        expect(mixed.error, mixed.text).toBe(true);
        expect([read(`${tree}/src/app.js`), read("src/app.js")]).toEqual([app("worktree"), app("parent")]);
        const alone = await call("nreki_code", { action: "batch_edit", edits: [patch(file, "worktree")] });
        expect(alone.error, alone.text).toBe(false);
        expect([read(`${tree}/src/app.js`), read("src/app.js")]).toEqual([app("edited"), app("parent")]);
        // It has no index: answering from the main checkout would pass its code off as the worktree's.
        const search = await call("nreki_navigate", { action: "context", query: "appMain", project_root: path.join(root, tree) });
        expect(search.error, search.text).toBe(true);
        expect(search.text).toContain("no index");
        const grep = await call("nreki_navigate", { action: "fast_grep", query: "appMain", path: path.join(root, tree) });
        expect(grep.error, grep.text).toBe(true);
        expect(grep.text).toContain("Nothing searched");
    });

    it("a rejected edit in a submodule names the repository and the project_root to use", async () => {
        const { root, read } = umbrella({ "package.json": "{}" });
        const call = await connect(root);
        const result = await call("nreki_code", { action: "batch_edit", edits: [patch("web/live.js", "live")] });
        expect(result.error, result.text).toBe(true);
        expect(result.text).toContain(`project_root:${JSON.stringify(path.join(root, "web"))}`);
        expect(read("web/live.js")).toBe(app("live"));
    });

    it("a pinned server accepts a project_root that names the pinned project", async () => {
        const { root } = umbrella({ "package.json": "{}" });
        const call = await connect(root, { NREKI_PROJECT_ROOT: root });
        for (const project_root of [root, path.join(root, "src"), "."]) {
            const result = await call("nreki_navigate", { action: "outline", path: "src/app.js", include_raw: false, project_root });
            expect(result.error, result.text).toBe(false);
            expect(result.text).toContain("appMain");
        }
        const other = await call("nreki_navigate", { action: "outline", path: "live.js", project_root: path.join(root, "web") });
        expect(other.error, other.text).toBe(true);
        expect(other.text).toContain("NREKI_PROJECT_ROOT");
    });
});
