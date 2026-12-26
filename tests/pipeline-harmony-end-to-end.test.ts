import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NrekiEngine } from "../src/engine.js";
import { AstSandbox } from "../src/ast-sandbox.js";
import { CircuitBreaker } from "../src/circuit-breaker.js";
import { ChronosMemory } from "../src/chronos-memory.js";
import { CognitiveEnforcer } from "../src/hooks/cognitive-enforcer.js";
import { TokenMonitor } from "../src/monitor.js";
import { handleCode, handleGuard, handleNavigate, type RouterDependencies } from "../src/router.js";
import { applyAutoVoyageRuntimeDefaults, resolveVoyageConfig } from "../src/search/voyage.js";
import { estimateTokens } from "../src/utils/token-estimator.js";
import { defined } from "./defined.js";

function textOf(r: { content: Array<{ text?: string }> }): string {
    return r.content.map(c => c.text ?? "").join("\n");
}

describe("End-to-end NREKI pipeline harmony", () => {
    let root: string;
    const engines: NrekiEngine[] = [];

    beforeEach(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-harmony-"));
        vi.stubEnv("NREKI_SEMANTIC", "");
        vi.stubEnv("NREKI_VOYAGE_API_KEY", "");
        vi.stubEnv("VOYAGE_API_KEY", "");
        vi.stubEnv("NREKI_VOYAGE_RERANK", "");
    });

    afterEach(() => {
        for (const engine of engines.splice(0)) engine.shutdown();
        fs.rmSync(root, { recursive: true, force: true });
        vi.unstubAllEnvs();
        vi.restoreAllMocks();
    });

    function buildDeps(engine: NrekiEngine): RouterDependencies {
        return {
            engine,
            monitor: new TokenMonitor(),
            sandbox: new AstSandbox(),
            circuitBreaker: new CircuitBreaker(root),
        };
    }

    it("1. Auto-activates voyage-code-4 + rerank-3 from NREKI-owned keys, while respecting opt-outs and generic VOYAGE_API_KEY privacy", () => {
        // Saved ~/.nreki/voyage.key auto-activates both dense search and rerank-3 at server startup
        const envSaved: NodeJS.ProcessEnv = { NREKI_TEST_AUTO_VOYAGE: "1" };
        const r1 = applyAutoVoyageRuntimeDefaults(envSaved, () => "pa-saved-key-1234567890");
        expect(r1).toEqual({ activatedSemantic: true, activatedRerank: true });
        expect(envSaved.NREKI_SEMANTIC).toBe("voyage");
        expect(envSaved.NREKI_VOYAGE_RERANK).toBe("1");

        // NREKI_VOYAGE_API_KEY in user env also auto-activates both
        const envExplicit: NodeJS.ProcessEnv = {
            NREKI_TEST_AUTO_VOYAGE: "1",
            NREKI_VOYAGE_API_KEY: "pa-user-env-key-1234567890",
        };
        applyAutoVoyageRuntimeDefaults(envExplicit, () => null);
        expect(resolveVoyageConfig(envExplicit)).toEqual({
            apiKey: "pa-user-env-key-1234567890",
            model: "voyage-code-4",
            rerankModel: "rerank-3",
        });

        // Generic VOYAGE_API_KEY alone does NOT auto-activate without NREKI_SEMANTIC=voyage
        const envForeign: NodeJS.ProcessEnv = {
            NREKI_TEST_AUTO_VOYAGE: "1",
            VOYAGE_API_KEY: "pa-foreign-tool-key",
        };
        applyAutoVoyageRuntimeDefaults(envForeign, () => null);
        expect(resolveVoyageConfig(envForeign)).toBeNull();

        // Explicit opt-outs (`NREKI_SEMANTIC=off` or `NREKI_VOYAGE_RERANK=0`) are strictly respected
        const envNoRerank: NodeJS.ProcessEnv = {
            NREKI_TEST_AUTO_VOYAGE: "1",
            NREKI_VOYAGE_API_KEY: "pa-user-env-key-1234567890",
            NREKI_VOYAGE_RERANK: "0",
        };
        applyAutoVoyageRuntimeDefaults(envNoRerank, () => null);
        expect(resolveVoyageConfig(envNoRerank)).toEqual({
            apiKey: "pa-user-env-key-1234567890",
            model: "voyage-code-4",
        });

        const envOff: NodeJS.ProcessEnv = {
            NREKI_TEST_AUTO_VOYAGE: "1",
            NREKI_SEMANTIC: "off",
            NREKI_VOYAGE_API_KEY: "pa-user-env-key-1234567890",
        };
        applyAutoVoyageRuntimeDefaults(envOff, () => "pa-saved-key-1234567890");
        expect(resolveVoyageConfig(envOff)).toBeNull();
    });

    it("2. fast_grep honors path scope (folder or file) together with '|' multi-term alternation", async () => {
        fs.mkdirSync(path.join(root, "css"), { recursive: true });
        fs.writeFileSync(path.join(root, "css", "components.css"), ".contact-layout { display: grid; }\n");
        fs.writeFileSync(path.join(root, "css", "capacitacion.css"), ".course-layout { display: grid; }\n");

        const engine = new NrekiEngine({ dbPath: path.join(root, ".nreki.db"), watchPaths: [root] });
        engines.push(engine);
        await engine.ensureIndexed();
        const deps = buildDeps(engine);

        const scoped = textOf(await handleNavigate("fast_grep", {
            action: "fast_grep",
            query: "contact-layout|course-layout",
            path: "css/components.css",
        }, deps));
        expect(scoped).toContain('in "css/components.css"');
        expect(scoped).toContain("css/components.css :: .contact-layout");
        expect(scoped).not.toContain("capacitacion.css");

        const escaped = await handleNavigate("fast_grep", {
            action: "fast_grep",
            query: "grid",
            path: "../outside",
        }, deps);
        expect(escaped.isError).toBe(true);
        expect(textOf(escaped)).toContain("Security error");
    });

    it("3. Naming an HTML id anchor (#verify-page) inside a conceptual task keeps hybrid search + CSS coupling active", async () => {
        fs.mkdirSync(path.join(root, "css"), { recursive: true });
        fs.writeFileSync(
            path.join(root, "verificar.html"),
            [
                "<!doctype html>",
                "<html><head>",
                '  <link rel="stylesheet" href="css/components.css">',
                '  <link rel="stylesheet" href="css/verificar.css">',
                "</head><body>",
                '  <main id="verify-page">',
                '    <section class="contact-layout"><div class="verify-card">Verificar</div></section>',
                "  </main>",
                "</body></html>",
            ].join("\n"),
        );
        fs.writeFileSync(
            path.join(root, "css", "components.css"),
            ".contact-layout {\n  display: grid;\n  grid-template-columns: 1.2fr 0.8fr;\n}\n",
        );
        fs.writeFileSync(
            path.join(root, "css", "verificar.css"),
            "/* Diseño responsivo de verificación */\n@media (max-width: 900px) {\n  .contact-layout { grid-template-columns: 1fr; }\n}\n",
        );

        const engine = new NrekiEngine({ dbPath: path.join(root, ".nreki.db"), watchPaths: [root] });
        engines.push(engine);
        await engine.ensureIndexed();
        const deps = buildDeps(engine);

        const text = textOf(await handleNavigate("context", {
            action: "context",
            query: "En #verify-page se rompe el diseño de dos columnas en verificación",
        }, deps));

        expect(text).toContain('id="verify-page"');
        expect(text).toContain("css/verificar.css");
        expect(text).toContain("grid-template-columns: 1.2fr 0.8fr;");
    });

    it("4. Connects Engrams end-to-end: guard(engram) -> navigate(context) -> code(compress) -> code(batch_edit)", async () => {
        fs.mkdirSync(path.join(root, "src"), { recursive: true });
        // >100 lines so compress runs foveal mode instead of raw small-file bypass
        const filler = Array.from({ length: 95 }, (_, i) => `export const pad_${i} = ${i};`).join("\n");
        fs.writeFileSync(
            path.join(root, "src", "billing.ts"),
            [
                "export class Billing {",
                "    computeTotal(subtotal: number, tax: number): number {",
                "        return Math.round(subtotal + tax);",
                "    }",
                "    clampFloor(amount: number): number {",
                "        return Math.max(0, amount);",
                "    }",
                "}",
                filler,
                "",
            ].join("\n"),
        );

        const engine = new NrekiEngine({ dbPath: path.join(root, ".nreki.db"), watchPaths: [root] });
        engines.push(engine);
        await engine.ensureIndexed();
        const deps = buildDeps(engine);

        // Step A: Save one mutable engram and one immortal ASSERT engram
        const e1 = await handleGuard("engram", {
            action: "engram",
            path: "src/billing.ts",
            symbol: "Billing.computeTotal",
            text: "Round half-even before applying regional surcharge",
        }, deps);
        expect(e1.isError).not.toBe(true);

        const e2 = await handleGuard("engram", {
            action: "engram",
            path: "src/billing.ts",
            symbol: "Billing.clampFloor",
            text: "ASSERT: clamped amount must never be negative",
        }, deps);
        expect(e2.isError).not.toBe(true);

        // Step B: context surfaces both engrams right on the returned blocks
        const ctxText = textOf(await handleNavigate("context", {
            action: "context",
            query: "Inspect Billing.computeTotal and Billing.clampFloor",
        }, deps));
        expect(ctxText).toContain("[Engram Billing.computeTotal]: Round half-even before applying regional surcharge");
        expect(ctxText).toContain("[Engram Billing.clampFloor]: ASSERT: clamped amount must never be negative");

        // Step C: compress surfaces the focused symbol's engram
        const compText = textOf(await handleCode("compress", {
            action: "compress",
            path: "src/billing.ts",
            focus: "Billing.computeTotal",
        }, deps));
        expect(compText).toContain("[Engram Billing.computeTotal]: Round half-even before applying regional surcharge");

        // Step D: batch_edit warns that Billing.computeTotal's engram is now stale AND reminds of Billing.clampFloor's ASSERT
        const editRes = await handleCode("batch_edit", {
            action: "batch_edit",
            edits: [
                {
                    path: "src/billing.ts",
                    symbol: "Billing.computeTotal",
                    mode: "patch",
                    search_text: "Math.round(subtotal + tax)",
                    replace_text: "Math.round((subtotal + tax) * 100) / 100",
                },
                {
                    path: "src/billing.ts",
                    symbol: "Billing.clampFloor",
                    mode: "patch",
                    search_text: "Math.max(0, amount)",
                    replace_text: "amount < 0 ? 0 : amount",
                },
            ],
        }, deps);
        expect(editRes.isError).not.toBe(true);
        const editText = textOf(editRes);
        expect(editText).toContain('[Engram stale on Billing.computeTotal]: "Round half-even before applying regional surcharge"');
        expect(editText).toContain("[Engram ASSERT on Billing.clampFloor]: ASSERT: clamped amount must never be negative");
    });

    it("keeps same-body methods separate through focused reads, class edits, adjacent insertions and no-op patches", async () => {
        const pathName = "jobs.ts";
        const jobs = ["export class Alpha {", "    run() { return 1; }", "}",
            "export class Beta {", "    run() { return 1; }", "}"];
        const filler = Array.from({ length: 140 }, (_, i) => `export const pad_${i} = ${i};`);
        fs.writeFileSync(path.join(root, pathName), [...jobs, ...filler].join("\n"));
        const engine = new NrekiEngine({ dbPath: path.join(root, ".nreki.db"), watchPaths: [root] });
        engines.push(engine);
        await engine.ensureIndexed();
        const deps = buildDeps(engine);
        const usage = vi.spyOn(engine, "logUsage");
        await handleCode("compress", { action: "compress", path: pathName, focus: "Alpha.run" }, deps);
        const before = defined(usage.mock.calls.find(([tool]) => tool === "nreki_compress_tfc"));
        usage.mockClear();
        for (const [symbol, text] of [["Alpha.run", "alpha return value"], ["Beta.run", "ASSERT beta return value"]]) {
            expect((await handleGuard("engram", { action: "engram", path: pathName, symbol, text }, deps)).isError).not.toBe(true);
        }
        const comp = textOf(await handleCode("compress", { action: "compress", path: pathName, focus: "Alpha.run" }, deps));
        expect(comp).toContain("[Engram Alpha.run]");
        expect(comp).not.toContain("[Engram Beta.run]");
        const after = defined(usage.mock.calls.find(([tool]) => tool === "nreki_compress_tfc"));
        expect(after[2] - before[2]).toBe(estimateTokens("\n[Engram Alpha.run]: alpha return value"));
        for (const opts of [{ tier: 1 }, { level: "aggressive" }]) {
            const summary = textOf(await handleCode("compress", { action: "compress", path: pathName, ...opts }, deps));
            expect(summary).toContain("[Engram Alpha.run]");
            expect(summary).toContain("[Engram Beta.run]");
        }
        const classBlock = textOf(await handleNavigate("context", { action: "context", query: "Inspect `Alpha`" }, deps));
        expect(classBlock).toContain("class Alpha");
        expect(classBlock).toContain("[Engram Alpha.run]");

        const patch = { path: pathName, symbol: "Alpha", mode: "patch" as const, search_text: "return 1;", replace_text: "return 1;" };
        const noop = await handleCode("edit", { action: "edit", ...patch }, deps);
        expect(noop.isError).not.toBe(true);
        expect(textOf(noop)).not.toContain("[Engram");
        const adjacent = await handleCode("edit", { action: "edit", path: pathName, symbol: "Alpha", mode: "insert_after",
            new_code: "export const extra = true;" }, deps);
        expect(adjacent.isError).not.toBe(true);
        expect(textOf(adjacent)).not.toContain("[Engram");
        const edit = await handleCode("edit", { action: "edit", ...patch, replace_text: "return 2;" }, deps);
        expect(edit.isError).not.toBe(true);
        expect(textOf(edit).match(/\[Engram stale on Alpha\.run\]/g)).toHaveLength(1);
        expect(textOf(edit)).not.toContain("[Engram ASSERT on Beta.run]");
        const batch = await handleCode("batch_edit", { action: "batch_edit", edits: [
            { ...patch, symbol: "Beta.run", search_text: "return", replace_text: "return " },
            { ...patch, symbol: "Beta.run", search_text: "1;", replace_text: "3;" },
        ] }, deps);
        expect(batch.isError).not.toBe(true);
        expect(textOf(batch).match(/\[Engram ASSERT on Beta\.run\]/g)).toHaveLength(1);
        expect(textOf(batch)).not.toContain("[Engram stale on Alpha.run]");
    });

    it("shows valid notes for the whole source, even when search only picked a sibling, and omits removed ASSERT owners", async () => {
        const pathName = "settlement.ts";
        const file = path.join(root, pathName);
        fs.writeFileSync(file, [
            "export function settle() { return 'regional settlement payout'; }",
            "export function round() { return 2; }",
            "export function retired() { return 1; }",
        ].join("\n"));
        const engine = new NrekiEngine({ dbPath: path.join(root, ".nreki.db"), watchPaths: [root] });
        engines.push(engine);
        await engine.ensureIndexed();
        const deps = buildDeps(engine);
        for (const [symbol, text] of [["round", "round precisely"], ["retired", "ASSERT removed owner"]]) {
            expect((await handleGuard("engram", { action: "engram", path: pathName, symbol, text }, deps)).isError).not.toBe(true);
        }
        const edit = await handleCode("edit", { action: "edit", path: pathName, symbol: "retired", mode: "replace", new_code: "" }, deps);
        expect(edit.isError).not.toBe(true);
        const ctx = textOf(await handleNavigate("context", { action: "context", query: "Investigate regional settlement payout" }, deps));
        const raw = textOf(await handleCode("compress", { action: "compress", path: pathName }, deps));
        const shield = textOf(await handleCode("compress", { action: "compress", path: pathName, focus: "settle,round" }, deps));
        expect(ctx).toContain("whole file");
        expect(shield).toContain("whole file");
        for (const block of [ctx, raw, shield]) {
            expect(block.match(/\[Engram round\]: round precisely/g)).toHaveLength(1);
            expect(block).not.toContain("ASSERT removed owner");
        }
    });

    it("only reports committed changes and keeps identically named notes distinct across files", async () => {
        const files = ["first.ts", "second.ts"];
        const source = "export function settle() { return 1; }\n";
        for (const file of files) fs.writeFileSync(path.join(root, file), source);
        const engine = new NrekiEngine({ dbPath: path.join(root, ".nreki.db"), watchPaths: [root] });
        engines.push(engine);
        await engine.ensureIndexed();
        const deps = buildDeps(engine);
        for (const file of files) {
            expect((await handleGuard("engram", { action: "engram", path: file, symbol: "settle", text: "Keep the rounding unit" }, deps)).isError).not.toBe(true);
        }
        const edits = files.map(file => ({
            path: file, symbol: "settle", mode: "patch" as const, search_text: "settle()", replace_text: "commitPayout()",
        }));
        const failed = await handleCode("batch_edit", { action: "batch_edit", edits: [
            edits[0], { ...edits[1], search_text: "missing anchor" },
        ] }, deps);
        expect(failed.isError).toBe(true);
        expect(textOf(failed)).not.toContain("[Engram");
        for (const file of files) {
            expect(fs.readFileSync(path.join(root, file), "utf8")).toBe(source);
            const raw = textOf(await handleCode("compress", { action: "compress", path: file }, deps));
            expect(raw).toContain("[Engram settle]: Keep the rounding unit");
        }
        const committed = await handleCode("batch_edit", { action: "batch_edit", edits }, deps);
        expect(committed.isError).not.toBe(true);
        const notices = textOf(committed);
        expect(notices.match(/\[Engram stale on settle\]/g)).toHaveLength(2);
        for (const file of files) {
            expect(notices).toContain(`${file}\n[Engram stale on settle]`);
            const raw = textOf(await handleCode("compress", { action: "compress", path: file }, deps));
            expect(raw).toContain("function commitPayout()");
            expect(raw).not.toContain("[Engram");
        }
    });

    it("shares full-symbol reads between context, compress, the enforcer and Chronos", async () => {
        const file = "bank.ts";
        fs.writeFileSync(path.join(root, file), [
            "export function settleOrder() { return 10; }",
            "export function reloadOrder() { return 20; }",
            ...Array.from({ length: 125 }, (_, i) => `export const unrelated${i} = ${i};`),
        ].join("\n"));
        const engine = new NrekiEngine({ dbPath: path.join(root, ".nreki.db"), watchPaths: [root] });
        engines.push(engine);
        const chronos = new ChronosMemory(root);
        const deps = { ...buildDeps(engine), enforcer: new CognitiveEnforcer(root), chronos };
        try {
            chronos.recordTrip(file, "test fixture");
            chronos.recordTrip(file, "test fixture");
            await handleNavigate("context", { action: "context", query: "Inspect settleOrder" }, deps);
            expect(chronos.hasReadUncompressed(file, "settleOrder")).toBe(true);
            expect(chronos.hasReadUncompressed(file, "reloadOrder")).toBe(false);
            expect(chronos.hasReadUncompressed(file)).toBe(false);
            const change = (symbol: string) => handleCode("batch_edit", { action: "batch_edit", edits: [{
                path: file, symbol, new_code: `export function ${symbol}() { return 30; }`,
            }] }, deps);
            expect((await change("reloadOrder")).isError).toBe(true);
            expect((await change("settleOrder")).isError).not.toBe(true);
            await handleCode("compress", { action: "compress", path: file, focus: "reloadOrder" }, deps);
            expect(chronos.hasReadUncompressed(file, "reloadOrder")).toBe(true);
            expect((await change("reloadOrder")).isError).not.toBe(true);
        } finally {
            chronos.forcePersist();
        }
    });

    it("shows new pins on the next context, then includes them with plans and notes at the heartbeat", async () => {
        const plan = "Keep the billing currency stable.";
        const pin = "Use integer cents.";
        fs.writeFileSync(path.join(root, "plan.md"), plan);
        fs.writeFileSync(path.join(root, "money.ts"), "export function billOrder() { return 10; }");
        const engine = new NrekiEngine({ dbPath: path.join(root, ".nreki.db"), watchPaths: [root] });
        engines.push(engine);
        const deps = buildDeps(engine);
        await handleGuard("set_plan", { action: "set_plan", text: "plan.md" }, deps);
        await handleGuard("memorize", { action: "memorize", text: "Review rounding" }, deps);
        await handleGuard("pin", { action: "pin", text: pin }, deps);
        const request = () => handleNavigate("context", { action: "context", query: "billOrder" }, deps);
        expect(textOf(await request())).toContain(pin);
        expect(textOf(await request())).not.toContain(pin);
        vi.stubEnv("NREKI_DRIFT_THRESHOLD", "1");
        const beat = textOf(await request());
        for (const term of [plan, pin, "Review rounding", "<nreki_heartbeat"]) expect(beat).toContain(term);
        expect(textOf(await handleNavigate("map", { action: "map" }, deps)).split(pin)).toHaveLength(2);
    });

    it("5. Context Heartbeat fires on context, compress and fast_grep after enough token drift", async () => {
        vi.stubEnv("NREKI_DRIFT_THRESHOLD", "50");
        fs.mkdirSync(path.join(root, "src"), { recursive: true });
        fs.writeFileSync(
            path.join(root, "src", "service.ts"),
            "export function processOrder(id: string): string {\n    return id.trim();\n}\n",
        );

        const engine = new NrekiEngine({ dbPath: path.join(root, ".nreki.db"), watchPaths: [root] });
        engines.push(engine);
        await engine.ensureIndexed();
        const deps = buildDeps(engine);

        await handleGuard("memorize", {
            action: "memorize",
            text: "CRITICAL GOAL: preserve idempotency key in processOrder",
        }, deps);

        // Accumulate >50 output tokens so heartbeat triggers on `context`
        engine.logUsage("nreki_seed", 120, 120, 0);
        const ctxReply = textOf(await handleNavigate("context", {
            action: "context",
            query: "Inspect processOrder",
        }, deps));
        expect(ctxReply).toContain("<nreki_heartbeat");
        expect(ctxReply).toContain("CRITICAL GOAL: preserve idempotency key in processOrder");

        // Accumulate >50 more output tokens so heartbeat also triggers on `compress`
        engine.logUsage("nreki_seed", 120, 120, 0);
        const compReply = textOf(await handleCode("compress", {
            action: "compress",
            path: "src/service.ts",
            focus: "processOrder",
        }, deps));
        expect(compReply).toContain("<nreki_heartbeat");
        expect(compReply).toContain("CRITICAL GOAL: preserve idempotency key in processOrder");
        engine.logUsage("nreki_seed", 120, 120, 0);
        const grepReply = textOf(await handleNavigate("fast_grep", { action: "fast_grep", query: "id.trim" }, deps));
        expect(grepReply).toContain("<nreki_heartbeat");
        expect(grepReply).toContain("CRITICAL GOAL: preserve idempotency key in processOrder");
    });
});
