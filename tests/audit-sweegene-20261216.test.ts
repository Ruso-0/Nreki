/**
 * audit-sweegene-20261216.test.ts — Regression tests for the 2026-12-16 Sweegene field audit (P1–P4).
 *
 * Covers:
 * - P1: Nested `.git` repository visibility in `status` + `path` scope notes, and
 *       `project_root` / absolute `path` workspace switching into a nested `.git` repo
 *       without weakening parent/MCP-root jail boundaries.
 * - P2: `filter_output` collapsing passing test runs, preserving late failures (>100L),
 *       excluding passing files from `Affected files`, and honest `o200k_base` anti-inflation.
 * - P3: `withAuditBrowser` fail-fast (<1s vs 30s) when Chromium 136+ disables DevTools on stderr
 *       without exiting (e.g. Windows sandbox token 0x3F0).
 * - P4: `context` conceptual query ranking (`weak` prose matches in secondary files do not
 *       outrank `#1` `primarySearch`), single `fast_grep` cap footer, and `DANGER ZONES`
 *       raw-read warning threshold.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { ChildProcess } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterEach, describe, expect, it } from "vitest";
import { NrekiEngine } from "../src/engine.js";
import { CircuitBreaker } from "../src/circuit-breaker.js";
import { TokenMonitor } from "../src/monitor.js";
import { handleCode, handleGuard, handleNavigate, type RouterDependencies } from "../src/router.js";
import { estimateTokens } from "../src/utils/token-estimator.js";
import { findNestedGitRoot, ProjectFilter, walkProjectFiles } from "../src/utils/project-filter.js";
import { withAuditBrowser } from "../src/utils/audit-browser.js";

const REPO_ROOT = fileURLToPath(new URL("../", import.meta.url));

function makeDeps(engine: NrekiEngine): RouterDependencies {
    return {
        engine,
        monitor: new TokenMonitor(),
        circuitBreaker: new CircuitBreaker(),
        sandbox: {} as RouterDependencies["sandbox"],
    };
}

describe("Sweegene 2026-12-16 field audit regressions (P1–P4)", () => {
    const tempDirs: string[] = [];
    const engines: NrekiEngine[] = [];

    const mkTemp = (prefix: string): string => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
        tempDirs.push(dir);
        return dir;
    };

    afterEach(() => {
        while (engines.length > 0) {
            try { engines.pop()?.shutdown(); } catch { /* ignore */ }
        }
        while (tempDirs.length > 0) {
            const dir = tempDirs.pop()!;
            try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }); } catch { /* ignore */ }
        }
    });

    // ─── P1: Nested .git visibility & workspace routing ─────────────────

    it("P1a: surfaces skipped nested .git repos in status and path-scoped queries", async () => {
        const umbrella = mkTemp("nreki-sweegene-p1a-");
        fs.mkdirSync(path.join(umbrella, "revision"), { recursive: true });
        fs.writeFileSync(
            path.join(umbrella, "revision", "comprar.js"),
            "export function pintarTarjetaCopiaAntigua() { return 'old'; }\n",
        );
        fs.mkdirSync(path.join(umbrella, "web", ".git"), { recursive: true });
        fs.writeFileSync(
            path.join(umbrella, "web", "comprar.js"),
            "export function pintarTarjetaTiendaActiva() { return 'active'; }\n",
        );

        const filter = new ProjectFilter(umbrella);
        const walked: string[] = [];
        for await (const f of walkProjectFiles(umbrella, filter)) {
            walked.push(path.relative(umbrella, f).replace(/\\/g, "/"));
        }
        expect(walked).toEqual(["revision/comprar.js"]);
        expect([...filter.nestedGitRepos]).toEqual(["web"]);
        expect(findNestedGitRoot(umbrella, path.join(umbrella, "web", "comprar.js")))
            .toBe(path.join(umbrella, "web"));

        const engine = new NrekiEngine({ dbPath: path.join(umbrella, ".nreki.db"), watchPaths: [umbrella] });
        engines.push(engine);
        await engine.initialize();
        await engine.indexDirectory(umbrella);
        const deps = makeDeps(engine);

        const status = (await handleGuard("status", { action: "status" }, deps)).content[0].text;
        expect(status).toContain("Skipped nested Git repo(s): web");
        expect(status).toContain("project_root:");

        const ctxScoped = (await handleNavigate("context", {
            action: "context",
            path: "web",
            query: "pintarTarjetaTiendaActiva",
        }, deps)).content[0].text;
        expect(ctxScoped).toContain('nested Git repository "web"');
        expect(ctxScoped).toContain("project_root:");

        const grepScoped = (await handleNavigate("fast_grep", {
            action: "fast_grep",
            path: "web",
            query: "pintarTarjeta",
        }, deps)).content[0].text;
        expect(grepScoped).toContain('nested Git repository "web" is excluded from this index');
        expect(grepScoped).toContain("project_root:");
    });

    it("P1b: switches into a nested .git repo via project_root or absolute path while still refusing outside dirs", async () => {
        const umbrella = mkTemp("nreki-sweegene-p1b-");
        const outside = mkTemp("nreki-outside-p1b-");
        fs.writeFileSync(path.join(umbrella, "AGENTS.md"), "# Umbrella marker\n");
        fs.mkdirSync(path.join(umbrella, "revision"), { recursive: true });
        fs.writeFileSync(
            path.join(umbrella, "revision", "comprar.js"),
            "export function pintarTarjetaRevision() { return 'revision'; }\n",
        );
        const webDir = path.join(umbrella, "web");
        fs.mkdirSync(path.join(webDir, ".git"), { recursive: true });
        fs.writeFileSync(
            path.join(webDir, "comprar.js"),
            "export function pintarTarjetaActiva() { return 'tienda-activa'; }\n",
        );
        fs.writeFileSync(
            path.join(outside, "secret.js"),
            "export function outsideSecretBeacon() { return 'nope'; }\n",
        );

        const client = new Client({ name: "sweegene-audit-test", version: "1.0.0" });
        const transport = new StdioClientTransport({
            command: process.execPath,
            args: [path.join(REPO_ROOT, "dist", "index.js")],
            cwd: umbrella,
            env: {
                VITEST: "true",
                NREKI_SEMANTIC: "off",
                NREKI_NATIVE: "0",
                NREKI_TRUST_DIR: path.join(umbrella, ".nreki-trust"),
            },
            stderr: "pipe",
        });

        const call = async (tool: string, args: Record<string, unknown>) => {
            const res = await client.callTool({ name: tool, arguments: args });
            const text = (res.content as Array<{ text?: string }>).map(c => c.text ?? "").join("\n");
            return { isError: Boolean(res.isError), text };
        };

        const grepUntil = async (args: Record<string, unknown>, needle: string): Promise<string> => {
            let last = "";
            for (let i = 0; i < 25; i++) {
                const r = await call("nreki_navigate", args);
                last = r.text;
                if (!r.isError && last.includes(needle)) return last;
                await new Promise(resolve => setTimeout(resolve, 150));
            }
            return last;
        };

        try {
            await client.connect(transport);

            // Initially bound to umbrella: finds revision/, not web/.
            expect(await grepUntil({ action: "fast_grep", query: "pintarTarjeta" }, "revision/comprar.js"))
                .toContain("revision/comprar.js");

            // Passing project_root to nested web/.git switches cleanly into web/!
            const inWeb = await grepUntil(
                { action: "fast_grep", query: "pintarTarjetaActiva", project_root: webDir },
                "comprar.js",
            );
            expect(inWeb).toContain("pintarTarjetaActiva");
            expect(inWeb).not.toContain("revision/");

            // Switching back to the parent umbrella also works…
            const backInUmbrella = await grepUntil(
                { action: "fast_grep", query: "pintarTarjetaRevision", project_root: umbrella },
                "revision/comprar.js",
            );
            expect(backInUmbrella).toContain("revision/comprar.js");

            // …and an absolute file path inside web/ auto-routes back to web/…
            const viaAbsPath = await call("nreki_navigate", {
                action: "outline",
                path: path.join(webDir, "comprar.js"),
                include_raw: false,
            });
            expect(viaAbsPath.isError, viaAbsPath.text).toBe(false);
            expect(viaAbsPath.text).toContain("pintarTarjetaActiva");

            // …while escaping outside the launch-bound umbrella is still refused!
            const refused = await call("nreki_navigate", {
                action: "fast_grep",
                query: "outsideSecretBeacon",
                project_root: outside,
            });
            expect(refused.isError).toBe(true);
            expect(refused.text).toContain("outside");
        } finally {
            await client.close();
        }
    }, 60_000);

    // ─── P2: filter_output PASS collapsing, late errors & token honesty ─

    it("P2a: shrinks the 160-test 1-failure log instead of inflating it (+23.2% regression)", async () => {
        const dir = mkTemp("nreki-sweegene-p2-");
        const engine = new NrekiEngine({ dbPath: path.join(dir, ".nreki.db"), watchPaths: [dir] });
        engines.push(engine);
        await engine.initialize();
        const deps = makeDeps(engine);

        const log = Array.from(
            { length: 160 },
            (_, i) => i === 74
                ? "FAIL tests/example.ts:75 Expected 8, received 9"
                : `PASS tests/example${i}.ts (45 ms)`,
        ).join("\n");

        const inputTokens = estimateTokens(log);
        const res = await handleCode("filter_output", { action: "filter_output", output: log }, deps);
        const out = res.content[0].text;
        const outputTokens = estimateTokens(out);

        expect(out).toContain("Expected 8, received 9");
        expect(out).toContain("passing test lines omitted");
        expect(out).not.toContain("tests/example0.ts");
        expect(out).not.toContain("tests/example159.ts");
        expect(out).toContain("**Affected files:** tests/example.ts\n");
        expect(outputTokens).toBeLessThan(inputTokens * 0.2);
    });

    it("P2b: preserves a late failure past line 100 and never inflates already-short clean output", async () => {
        const dir = mkTemp("nreki-sweegene-p2b-");
        const engine = new NrekiEngine({ dbPath: path.join(dir, ".nreki.db"), watchPaths: [dir] });
        engines.push(engine);
        await engine.initialize();
        const deps = makeDeps(engine);

        // Non-PASS noise lines 0..139, then an error at line 145 (> default maxLines=100)
        const lateErrorLog = Array.from(
            { length: 155 },
            (_, i) => i === 145
                ? "FAIL src/checkout.ts:88 TypeError: Coupon total is NaN"
                : `info: step ${i} completed for order_${i}`,
        ).join("\n");
        const lateRes = await handleCode("filter_output", {
            action: "filter_output",
            output: lateErrorLog,
            max_lines: 40,
        }, deps);
        expect(lateRes.content[0].text).toContain("Coupon total is NaN");

        // An unchanged short input must not grow merely to describe zero savings.
        const shortRes = await handleCode("filter_output", {
            action: "filter_output",
            output: "Build succeeded in 120ms.",
        }, deps);
        expect(shortRes.content[0].text).toBe("Build succeeded in 120ms.");
    });

    // ─── P3: Fail-fast on Chromium 136+ DevTools refusal ────────────────

    it.each([
        { scenario: "Windows code present", prefix: "PathService (0x3F0)\n", tail: "", code: true },
        { scenario: "no Windows code", prefix: "Unable to get local app data path.\n", tail: "", code: false },
        { scenario: "large stderr chunk", prefix: "", tail: "x".repeat(4200), code: false },
    ])("P3: aborts on a split DevTools refusal with $scenario", async ({ prefix, tail, code }) => {
        let signaled = 0;
        let cancelled = 0;
        const fakeSpawn = () => {
            const proc = new ChildProcess();
            const stderr = new PassThrough();
            Object.assign(proc, {
                stderr,
                kill: () => {
                    cancelled = performance.now();
                    stderr.end();
                    setImmediate(() => proc.emit("close", 0, null));
                    return true;
                },
            });
            setImmediate(() => {
                stderr.write(prefix + "DevTools remote debugging requires ");
                signaled = performance.now();
                stderr.write("a non-default data directory. Specify this using --user-data-dir." + tail);
            });
            return proc;
        };
        const attempt = withAuditBrowser("fake-chrome", () => undefined, async () => "unreachable",
            () => true, { spawnBrowser: fakeSpawn });
        await expect(attempt).rejects.toThrow(/refused local DevTools remote debugging/);
        if (code) await expect(attempt).rejects.toThrow(/0x3F0/);
        else await expect(attempt).rejects.not.toThrow(/0x3F0/);
        expect(signaled).toBeGreaterThan(0);
        expect(cancelled).toBeGreaterThanOrEqual(signaled);
        expect(cancelled - signaled).toBeLessThan(500);
    });

    // ─── P4: context ranking, fast_grep single cap footer, DANGER ZONES ─

    it("P4a: weak prose symbol match in a secondary search hit does not outrank #1 primarySearch in context", async () => {
        const dir = mkTemp("nreki-sweegene-p4a-");
        // Secondary file defines a function literally named `modelos` (matching a lowercase prose word in the query),
        // while `ligero-3d.js` is the true #1 BM25 match for "reducir texturas de modelos en modo ligero".
        fs.writeFileSync(
            path.join(dir, "cofre-compra.js"),
            [
                "export function modelos(lista) {",
                "  return lista.length;",
                "}",
                "export function helperSecundarioTexturas() {",
                "  return modelos(['caja']);",
                "}",
            ].join("\n") + "\n",
        );
        fs.writeFileSync(
            path.join(dir, "ligero-3d.js"),
            [
                "// Reducir texturas de modelos 3D cuando el navegador activa modo ligero",
                "export function reducirTexturas(escenaModelos, modoLigero) {",
                "  if (!modoLigero) return escenaModelos;",
                "  return escenaModelos.map(m => ({ ...m, texturaReducida: true }));",
                "}",
            ].join("\n") + "\n",
        );

        const engine = new NrekiEngine({ dbPath: path.join(dir, ".nreki.db"), watchPaths: [dir] });
        engines.push(engine);
        await engine.initialize();
        await engine.indexDirectory(dir);
        const deps = makeDeps(engine);

        const query = "reducir texturas de modelos en modo ligero";
        const searchText = (await handleNavigate("search", { action: "search", query, limit: 5 }, deps)).content[0].text;
        expect(searchText.indexOf("ligero-3d.js")).toBeLessThan(searchText.indexOf("cofre-compra.js"));

        const ctxText = (await handleNavigate("context", { action: "context", query, token_budget: 900 }, deps)).content[0].text;
        const idxLigero = ctxText.indexOf("ligero-3d.js");
        const idxCofre = ctxText.indexOf("cofre-compra.js");
        expect(idxLigero).toBeGreaterThanOrEqual(0);
        if (idxCofre !== -1) {
            expect(idxLigero).toBeLessThan(idxCofre);
        }
    });

    it("P4b: fast_grep emits a single combined cap footer and status omits raw-read warning on tiny unread files", async () => {
        const dir = mkTemp("nreki-sweegene-p4b-");
        // Create 6 small files (<100 tokens each), each with 20 matching lines so both chunk limit and line cap trigger.
        for (let f = 0; f < 6; f++) {
            const lines = [
                `export function handler${f}() {`,
                ...Array.from({ length: 20 }, (_, i) => `  const beaconTokenMatch_${i} = ${f * 100 + i};`),
                `  return beaconTokenMatch_0;`,
                `}`,
            ];
            fs.writeFileSync(path.join(dir, `mod${f}.ts`), lines.join("\n") + "\n");
        }

        const engine = new NrekiEngine({ dbPath: path.join(dir, ".nreki.db"), watchPaths: [dir] });
        engines.push(engine);
        await engine.initialize();
        await engine.indexDirectory(dir);
        const deps = makeDeps(engine);

        const grepText = (await handleNavigate("fast_grep", {
            action: "fast_grep",
            query: "beaconTokenMatch_",
            limit: 5,
        }, deps)).content[0].text;
        // Should not print both "[Output capped at ..." and "[Showing first ..." separately
        const capFooters = grepText.match(/^\[(?:Output capped at|Showing first)/gm) ?? [];
        expect(capFooters.length).toBe(1);

        const statusSmall = (await handleGuard("status", { action: "status" }, deps)).content[0].text;
        expect(statusSmall).not.toContain("DANGER ZONES");
        expect(statusSmall).not.toContain("Do NOT read these raw");
        expect(statusSmall).toContain("(index skeleton ratio)");
    });
});
