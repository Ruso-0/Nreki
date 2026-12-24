import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AstSandbox } from "../src/ast-sandbox.js";
import { ChronosMemory } from "../src/chronos-memory.js";
import { CircuitBreaker } from "../src/circuit-breaker.js";
import { NrekiEngine } from "../src/engine.js";
import { BATCH_HINT, handleContext } from "../src/handlers/context-pack.js";
import { CognitiveEnforcer } from "../src/hooks/cognitive-enforcer.js";
import { TokenMonitor } from "../src/monitor.js";
import type { NavigateParams, RouterDependencies } from "../src/router.js";
import { splitPassages } from "../src/search/keyword-index.js";
import { SessionOutput } from "../src/session-output.js";
import { HIDDEN_NOTE } from "../src/utils/settings-secrets.js";
import { estimateTokens } from "../src/utils/token-estimator.js";
import { readContextList } from "./context-list-reader.js";

const cleanups: Array<() => void> = [];

beforeEach(() => {
    vi.stubEnv("NREKI_SEMANTIC", "off");
    vi.stubEnv("NREKI_EXP_CONTEXT_PRECISION", "1");
    vi.stubEnv("NREKI_EXP_CONTEXT_LIST", undefined);
});

afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

async function project(files: Record<string, string>) {
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "nreki-term-precision-")));
    cleanups.push(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
    for (const [name, content] of Object.entries(files)) {
        const file = path.join(root, name);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, content);
    }
    const engine = new NrekiEngine({ watchPaths: [root], dbPath: path.join(root, ".nreki.db") });
    cleanups.push(() => engine.shutdown());
    await engine.initialize();
    await engine.indexDirectory(root);
    const deps: RouterDependencies = {
        engine, monitor: new TokenMonitor(), sandbox: new AstSandbox(), circuitBreaker: new CircuitBreaker(root),
    };
    const ask = async (params: Partial<NavigateParams>, sessionOutput = new SessionOutput()) => {
        // New session for each comparison so the one-time edit hint is identical.
        const answer = await handleContext({ action: "context", ...params }, { ...deps, sessionOutput });
        expect(answer.isError).toBeFalsy();
        return answer.content[0].text;
    };
    return { root, deps, ask };
}

/** A candidate path or an import annotation alone must never satisfy a code assertion. */
function firstBlock(text: string) {
    const code = text.split("\n```")[0];
    const match = /^\/\/ (.+?):L(\d+)-L(\d+)[^\n]*\n/m.exec(code);
    if (!match) throw new Error("Expected a source block with a line range");
    const first = Number(match[2]), last = Number(match[3]);
    const body = code.slice(match.index + match[0].length).split("\n").slice(0, last - first + 1).join("\n");
    return { file: match[1], first, last, body };
}

describe("experimental precision for context with terms", () => {
    it("falls back to a fitting function when expanding a short file would discard it", async () => {
        const target = "export function parcelDeduction() { return 'rebateMissing'; }";
        const source = [target, ...Array.from({ length: 35 }, (_, i) =>
            `export function other${i}() { return ${i} + 17; }`)].join("\n");
        expect(source.split("\n").length).toBeLessThan(60);
        expect(estimateTokens(source)).toBeGreaterThan(300);
        const { ask } = await project({
            "src/rebate.ts": source,
            "src/other.ts": "export const label = 'rebateMissing';",
        });
        const params = { query: "Why does parcelDeduction return rebateMissing?", terms: ["parcelDeduction", "rebateMissing"] };
        vi.stubEnv("NREKI_EXP_CONTEXT_PRECISION", undefined);
        const baseline = await ask(params);
        for (const flag of ["0", "true"]) {
            vi.stubEnv("NREKI_EXP_CONTEXT_PRECISION", flag);
            expect(await ask(params)).toBe(baseline);
        }
        vi.stubEnv("NREKI_EXP_CONTEXT_PRECISION", "1");
        const active = await ask(params);
        expect(firstBlock(active)).toEqual({ file: "src/rebate.ts", first: 1, last: 1, body: target });
        expect(active).not.toBe(baseline);
        vi.stubEnv("NREKI_EXP_CONTEXT_PRECISION", undefined);
        expect(await ask(params)).toBe(baseline);
    });

    it.each([43, 263])("keeps the exact line in a window of a %i-step function without granting an edit", async steps => {
        // The shorter function is dense enough to overflow but is still a single indexed passage.
        const lines = ["export function accumulate(x: number) {", "  let s = 0;",
            ...Array.from({ length: steps }, (_, i) => `  s += x * ${i} - ${i};`), "  return s;", "}"];
        const anchor = 2 + Math.floor(steps / 2);
        lines[anchor] = "  s += x * 7; // rolloverAllowance";
        const source = lines.join("\r\n");
        expect(estimateTokens(source)).toBeGreaterThan(300);
        const { ask, deps, root } = await project({ "src/total.ts": source });
        const enforcer = deps.enforcer = new CognitiveEnforcer(root);
        const chronos = deps.chronos = new ChronosMemory(root);
        const whole = vi.spyOn(enforcer, "registerRawRead");
        const focused = vi.spyOn(enforcer, "registerFocusedSymbols");
        const text = await ask({ query: "Inspect rolloverAllowance", terms: ["rolloverAllowance"], token_budget: 300 });
        const block = firstBlock(text);
        expect(block.file).toBe("src/total.ts");
        expect(block.body).toContain(lines[anchor]);
        expect(block.body).toBe(lines.slice(block.first - 1, block.last).join("\n"));
        expect(block.first).toBeGreaterThan(1);
        expect(block.last).toBeLessThan(lines.length);
        expect(estimateTokens(text)).toBeLessThanOrEqual(300);
        expect(whole).not.toHaveBeenCalled();
        expect(focused).not.toHaveBeenCalled();
        expect(chronos.hasReadUncompressed("src/total.ts", "accumulate")).toBe(false);
    });

    it("keeps two distant cited lines of one oversized passage when both windows fit", async () => {
        const lines = ["export function aggregate(x: number) {",
            ...Array.from({ length: 52 }, (_, i) => `  x += ${i} * ${i};`), "  return x;", "}"];
        expect(splitPassages(lines.join("\n"))).toHaveLength(1);
        const { ask } = await project({ "calc.ts": lines.join("\n") });
        const text = await ask({ query: "Compare calc.ts:7 and calc.ts:46", terms: ["aggregate"], token_budget: 540 });
        const code = text.split("\n```")[0];
        expect(code).toContain(lines[6]);
        expect(code).toContain(lines[45]);
        expect(code).not.toContain(lines[25]);
        expect(estimateTokens(text)).toBeLessThanOrEqual(540);
    });

    it("defers the session hint until it actually fits", async () => {
        const { ask } = await project({ "total.ts": "export const refundChannel = 'cash';" });
        const session = new SessionOutput();
        const params = { query: "Inspect refundChannel", terms: ["refundChannel"] };
        const missing = Array.from({ length: 11 }, (_, i) => `missing${i}-${"r1-t3-v9-".repeat(11)}`);
        const limited = await ask({ ...params, terms: [...params.terms, ...missing], token_budget: 300 }, session);
        expect(limited).not.toContain(BATCH_HINT);
        expect(await ask(params, session)).toContain(BATCH_HINT);
        expect(await ask(params, session)).not.toContain(BATCH_HINT);
    });

    it("prioritizes the cited file and line over a matching import and other lines in that file", async () => {
        const lines = Array.from({ length: 74 }, (_, i) =>
            `export function roundLine${i + 1}(value: number) { return value + ${i + 1}; }`);
        const { ask } = await project({
            "src/file.ts": lines.join("\n"),
            "src/caller.ts": 'import { roundLine42 } from "./file.ts"; // src/file.ts\nexport const sample = roundLine42(7);',
        });
        const block = firstBlock(await ask({
            query: "src/file.ts:42:9 reports a rounding error", terms: ["roundLine", "src/file.ts", "file.ts"],
        }));
        expect(block.file).toBe("src/file.ts");
        expect(block.first).toBeLessThanOrEqual(42);
        expect(block.last).toBeGreaterThanOrEqual(42);
        expect(block.body).toContain(lines[41]);
    });

    it("puts an explicitly requested Go test ahead of the implementation it calls", async () => {
        const testFile = "internal/billing/refund_test.go";
        const { ask } = await project({
            "internal/billing/refund.go": "package billing\n\nfunc RefundTotal(amount int) int { return amount }",
            [testFile]: [
                "package billing", "", 'import "testing"', "", "func TestRefundTotal(t *testing.T) {",
                '    if RefundTotal(2) != 2 { t.Fatal("wrong total") }', "}",
            ].join("\n"),
        });
        const block = firstBlock(await ask({
            query: `Fix the RefundTotal assertion in ${testFile}`, terms: ["RefundTotal", testFile],
        }));
        expect(block.file).toBe(testFile);
        expect(block.body).toContain("func TestRefundTotal(");
    });

    it("redacts live CRLF settings even when only a few lines fit, with or without the E10 list", async () => {
        const secret = "MockOnly7681Example";
        const lines = ["{", ...Array.from({ length: 46 }, (_, i) => `  "ordinaryField${i}": "ordinaryValue${i}",`),
            '  "lastField": 1', "}"];
        lines[24] = `  "refundChannel": { "password": "${secret}", "name": "cash" },`;
        const { ask } = await project({
            "config/settings.json": lines.join("\r\n"),
            "src/main.ts": "export const version = 1;",
        });
        const params = { query: "Inspect refundChannel", terms: ["refundChannel"], token_budget: 300 };
        const off = await ask(params);
        vi.stubEnv("NREKI_EXP_CONTEXT_LIST", "1");
        const on = await ask(params);
        expect(on.split("\n```")[0]).toBe(off.split("\n```")[0]);
        for (const text of [off, on]) {
            const block = firstBlock(text);
            expect(block.file).toBe("config/settings.json");
            expect(block.body).toContain(lines[24].replace(secret, "<redacted>"));
            expect(block.body).toBe(lines.slice(block.first - 1, block.last).join("\n").replace(secret, "<redacted>"));
            expect(text).not.toContain(secret);
            expect(estimateTokens(text)).toBeLessThanOrEqual(300);
        }
    });

    it("redacts a CRLF Secret when only a JSON pair fits and its final line has a long suffix", async () => {
        const secret = "UXdFclR5";
        const lines = ["{", '  "kind": "Secret",', '  "data": {', `    "host": "${secret}"`,
            `  }, "filler": "${"a1-".repeat(400)}"`, "}"];
        const source = lines.join("\r\n");
        expect(estimateTokens(source)).toBeGreaterThan(300);
        const { ask, deps } = await project({ "config/pod.json": source });
        // Guard the actual indexed range. The pair omits the kind and ends mid-line,
        // so a search for its LF passage in the original CRLF bytes cannot locate it.
        const index = await deps.engine.passageIndex(() => true);
        const { rows } = index.holding("host", 60, code => code.includes('"host"'));
        const pair = rows.find(row => row.start_line === 3 && row.end_line === 5);
        if (!pair) throw new Error("Expected a top-level data pair on lines 3–5");
        const passage = splitPassages(pair.raw_code)[0].text;
        const raw = lines.slice(2, 5).join("\r\n"), normalized = raw.replace(/\r\n/g, "\n");
        expect(normalized).toContain(passage);
        expect(normalized.length).toBeGreaterThan(passage.length + 400);
        expect(raw).not.toContain(passage);
        const text = await ask({ query: "Inspect host", terms: ["host"], token_budget: 300 });
        const block = firstBlock(text);
        expect(block).toMatchObject({ file: "config/pod.json", first: 3, last: 5 });
        expect(block.body).toContain('"host": "<redacted>"');
        expect(block.body).not.toContain('"filler"');
        expect(text).toContain(HIDDEN_NOTE);
        expect(text).not.toContain(secret);
    });

    it("counts the secret notice, missing terms and any edit hint in the 300-token limit with either E10 setting", async () => {
        const secret = "MockOnly7681Example";
        const { ask } = await project({
            "config/settings.json": `{"refundChannel":"cash","password":"${secret}"}`,
        });
        const missing = Array.from({ length: 11 }, (_, i) => `missing${i}-${"r1-t3-v9-".repeat(11)}`);
        expect(estimateTokens(missing.join(", "))).toBeGreaterThan(300);
        for (const flag of ["0", "1"]) {
            vi.stubEnv("NREKI_EXP_CONTEXT_LIST", flag);
            const text = await ask({ query: "Inspect refundChannel", terms: ["refundChannel", ...missing], token_budget: 300 });
            const block = firstBlock(text);
            expect(block.body).toContain('"refundChannel":"cash"');
            expect(block.body).toContain("<redacted>");
            expect(text).toContain(HIDDEN_NOTE);
            expect(text).not.toContain(secret);
            expect(estimateTokens(text)).toBeLessThanOrEqual(300);
        }
    });

    it("shows both strong files as exact lines without waiting for a graph or granting full reads", async () => {
        const source = (name: string) => [
            `export function ${name}(x: number) {`,
            ...Array.from({ length: 44 }, (_, i) => i === 20 ? "  x += sharedCharge(x);" : `  x += ${i} * x - ${i};`),
            "  return x;", "}",
        ].join("\n");
        const { ask, deps, root } = await project({ "north.ts": source("north"), "south.ts": source("south") });
        const graph = vi.spyOn(deps.engine, "findDependents");
        const focused = vi.spyOn(deps.enforcer = new CognitiveEnforcer(root), "registerFocusedSymbols");
        const text = await ask({ query: "Inspect sharedCharge", terms: ["sharedCharge"] });
        const body = text.split("\n```")[0];
        for (const file of ["north.ts", "south.ts"]) expect(body).toContain(`// ${file}:L`);
        expect(body.match(/x \+= sharedCharge\(x\);/g)).toHaveLength(2);
        expect(graph).not.toHaveBeenCalled();
        expect(focused).not.toHaveBeenCalled();
    });

    it("keeps a rare literal visible in E10 without changing the selected code", async () => {
        const rare = "config/dispatch.yml";
        const { ask } = await project({
            [rare]: "code: ERR-9187\n",
            ...Object.fromEntries(Array.from({ length: 14 }, (_, i) =>
                [`src/dispatch${i}.ts`, `export function dispatchOrder${i}() { return "ERR-90${i}"; }`])),
        });
        const params = { query: "Why does dispatchOrder report an error?", terms: ["dispatchOrder", "ERR-9187"] };
        const ordinary = await ask(params);
        vi.stubEnv("NREKI_EXP_CONTEXT_LIST", "1");
        const compact = await ask(params);
        expect(compact.split("\n```")[0]).toBe(ordinary.split("\n```")[0]);
        const { names } = readContextList(compact);
        const shown = Array.from(compact.matchAll(/^\/\/ (.+?):L\d+-L\d+/gm), m => m[1]);
        expect(names.length).toBeGreaterThan(0);
        expect(names).toHaveLength(new Set(names).size);
        expect([...shown, ...names]).toContain(rare);
    });

    it("resolves an admitted text location even if a speculative term appears only in a different file", async () => {
        const { ask } = await project({
            "config/dispatch.yml": "version: 2\nchannel: overnight\n",
            "src/other.ts": "export const speculativeGuess = 1;",
        });
        const params = { query: "Inspect config/dispatch.yml:2", terms: ["speculativeGuess"] };
        const block = firstBlock(await ask(params));
        expect(block.file).toBe("config/dispatch.yml");
        expect(block.body).toContain("channel: overnight");
        const scoped = await ask({ ...params, path: "src" });
        expect(scoped).not.toContain("overnight");
        expect(firstBlock(scoped).file).toBe("src/other.ts");
    });

    it("keeps an importer out of both the code and the candidate list when excluded", async () => {
        const { ask } = await project({
            "src/shipping.ts": "export function shippingFee() { return 11; }",
            "legacy/controller.ts": 'import { shippingFee } from "../src/shipping";\nexport const outsideScope = shippingFee();',
        });
        const params = { query: "Adjust shippingFee", terms: ["shippingFee"] };
        for (const flag of ["0", "1"]) {
            vi.stubEnv("NREKI_EXP_CONTEXT_LIST", flag);
            for (const text of [
                await ask({ ...params, path: "src" }),
                await ask({ ...params, query: params.query + ". Do not read controller.ts." }),
            ]) {
                expect(firstBlock(text).file).toBe("src/shipping.ts");
                expect(text).not.toMatch(/controller\.ts|outsideScope/);
            }
        }
    });
});
