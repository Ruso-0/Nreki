/**
 * Field report of 2026-11-30: an agent session on a 13-page static site
 * (HTML pages built by tools/layout.mjs, shared CSS) running NREKI 13.0.0 and
 * 13.1.0. Each block reproduces one finding:
 *   1. fast_grep ignore_case:true was dropped (the parameter was undeclared, so it arrived as text);
 *   2. compress aggressive on HTML saved 1 % and removed the <!-- layout:… --> markers;
 *   3. compress focus missed grouped/compound CSS selectors and never said what it missed;
 *   4. report counted only one compression path and called tool calls "Edits";
 *   5. the first search after a reload answered "Index pending" while status showed full coverage;
 *   6. fast_grep and context repeated the header/footer copied into every page;
 *   7. status did not show the server version, nor a pin that differs from node_modules;
 *   8. set_plan took the plan text and failed without saying it wants a file path;
 *   9. init: unannounced env_vars additions, project copies removed by --global, "Next:" repeated.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { NrekiEngine } from "../src/engine.js";
import { tfcCompress } from "../src/compressor-foveal.js";
import { handleFastGrep, handleSearch } from "../src/handlers/navigate.js";
import { handleContext } from "../src/handlers/context-pack.js";
import { handleReport, handleSetPlan, handleStatus } from "../src/handlers/guard.js";
import { TokenMonitor } from "../src/monitor.js";
import { CircuitBreaker } from "../src/circuit-breaker.js";
import { optBool, optNum } from "../src/utils/tool-args.js";
import { codexForwardedEnv, projectNrekiVersions } from "../src/init/mcp-register.js";
import { parseInitArgs, runInit } from "../src/init/init-runner.js";
import { VERSION } from "../src/version.js";
import type { RouterDependencies } from "../src/router.js";

const cleanups: Array<() => void> = [];
const engines: NrekiEngine[] = [];

beforeEach(() => {
    vi.stubEnv("NREKI_SEMANTIC", "");
    vi.stubEnv("NREKI_VOYAGE_API_KEY", "");
    vi.stubEnv("VOYAGE_API_KEY", "");
});

afterEach(() => {
    while (engines.length > 0) { try { engines.pop()!.shutdown(); } catch { /* closed */ } }
    while (cleanups.length > 0) cleanups.pop()!();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
});

function mkTmp(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    cleanups.push(() => { try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* Windows lock */ } });
    return dir;
}

function write(root: string, rel: string, text: string): string {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, text);
    return abs;
}

function open(root: string): NrekiEngine {
    const engine = new NrekiEngine({ dbPath: path.join(root, ".nreki.db"), watchPaths: [root] });
    engines.push(engine);
    return engine;
}

const textOf = (res: { content: Array<{ text?: string }> }) => res.content.map(c => c.text ?? "").join("\n");

const HEADER = [
    '<header class="site-header">',
    "  <!-- layout:header -->",
    '  <a href="index.html"><img src="assets/img/logo.svg" alt="Force Peru"></a>',
    '  <nav class="site-nav"><a href="servicios.html">Servicios</a> <a href="contacto.html">Contacto</a></nav>',
    "  <!-- /layout:header -->",
    "</header>",
];
const FOOTER = [
    '<footer class="site-footer">',
    "  <!-- layout:footer -->",
    '  <img src="assets/img/logo.svg" alt="Force Peru">',
    "  <p>Seguridad privada y limpieza industrial en todo el Perú. Atención las 24 horas, todos los días del año.</p>",
    "  <!-- /layout:footer -->",
    "</footer>",
];

function page(title: string, body: string[]): string {
    return [
        "<!doctype html>",
        '<html lang="es">',
        "<head>",
        "  <!-- layout:head -->",
        '  <meta charset="utf-8">',
        `  <title>${title}</title>`,
        '  <link rel="stylesheet" href="css/components.css">',
        "  <!-- /layout:head -->",
        "</head>",
        "<body>",
        ...HEADER,
        "<main>",
        ...body,
        "</main>",
        ...FOOTER,
        "</body>",
        "</html>",
        "",
    ].join("\n");
}

const LONG_SECTION = (id: string, heading: string) => [
    `<section id="${id}" class="section section--paper">`,
    `  <h2>${heading}</h2>`,
    ...Array.from({ length: 14 }, (_, i) =>
        `  <p>Párrafo ${i + 1} de ${heading}: supervisión, rondas, control de accesos, reportes diarios y protocolos de emergencia para cada cliente.</p>`),
    "</section>",
];

// ─── 1 ──────────────────────────────────────────────────────────────

describe("1. arguments missing from a tool schema arrive as text", () => {
    it("booleans and numbers sent as text are read, anything else is ignored", () => {
        expect(optBool(true)).toBe(true);
        expect(optBool("true")).toBe(true);
        expect(optBool(" FALSE ")).toBe(false);
        expect(optBool("yes")).toBeUndefined();
        expect(optBool(1)).toBeUndefined();
        expect(optNum(3)).toBe(3);
        expect(optNum("3")).toBe(3);
        expect(optNum("-2.5")).toBe(-2.5);
        expect(optNum("3 files")).toBeUndefined();
        expect(optNum("")).toBeUndefined();
        expect(optNum(Number.POSITIVE_INFINITY)).toBeUndefined();
    });

    it("nreki_navigate declares ignore_case and reads it like the other flags", () => {
        const src = fs.readFileSync(path.join(__dirname, "..", "src", "index.ts"), "utf-8");
        expect(src).toMatch(/ignore_case: z\.boolean\(\)\.optional\(\)/);
        expect(src).not.toMatch(/const optBool = /);
    });

    it("with ignore_case, fast_grep lists the capitalized lines too", async () => {
        const root = mkTmp("nreki-1130-case-");
        write(root, "a.html", page("A", ["<p>Empresa de seguridad privada.</p>", "<p>Seguridad privada certificada.</p>"]));
        const deps = { engine: open(root) } as unknown as RouterDependencies;
        const exact = textOf(await handleFastGrep({ action: "fast_grep", query: "seguridad privada" }, deps));
        expect(exact).toContain("Empresa de seguridad privada");
        expect(exact).not.toContain("Seguridad privada certificada");
        const any = textOf(await handleFastGrep({ action: "fast_grep", query: "seguridad privada", ignore_case: optBool("true") }, deps));
        expect(any).toContain("Seguridad privada certificada");
    });
});

// ─── 2 ──────────────────────────────────────────────────────────────

describe("2. compress on HTML returns an outline that keeps template markers", () => {
    it("aggressive saves tokens, keeps every layout comment and lists each element once", async () => {
        const root = mkTmp("nreki-1130-html-");
        const file = write(root, "index.html", page("Inicio", [
            "<h1>Seguridad privada en Lima</h1>",
            ...LONG_SECTION("servicios", "Servicios"),
            ...LONG_SECTION("cobertura", "Cobertura"),
            '<dialog id="cotizar"><form method="dialog"><button>Cerrar</button></form></dialog>',
        ]));
        const engine = open(root);
        for (const level of ["medium", "aggressive"] as const) {
            const result = await engine.compressFileAdvanced(file, level);
            expect(result.htmlView).toBe("outline");
            expect(result.tokensSaved).toBeGreaterThan(0);
            for (const marker of ["<!-- layout:head -->", "<!-- /layout:head -->", "<!-- layout:header -->", "<!-- /layout:footer -->"]) {
                expect(result.compressed).toContain(marker);
            }
            expect(result.compressed).not.toContain("[class]");
            expect(result.compressed.split("Seguridad privada en Lima").length - 1).toBe(1);
            expect(result.compressed.match(/<dialog id="cotizar">/g)?.length).toBe(1);
            // Shared page furniture is folded to one line.
            expect(result.compressed).not.toContain("Atención las 24 horas");
        }
        const light = await engine.compressFileAdvanced(file, "light");
        expect(light.htmlView).toBe("source");
        expect(light.compressed).toBe(fs.readFileSync(file, "utf-8"));
    });

    it("one parse error does not cost the outline, and headings with markup keep their words", async () => {
        const root = mkTmp("nreki-1130-html-err-");
        const file = write(root, "servicios.html", page("Servicios", [
            '<h1>Servicios <span class="accent">2026</span></h1>',
            '<a href=/contacto?tipo=1&origen=web class=btn>Cotizar</a>',
            ...LONG_SECTION("vigilancia", "Vigilancia"),
        ]));
        const result = await open(root).compressFileAdvanced(file, "medium");
        expect(result.htmlView).toBe("outline");
        expect(result.compressed).toMatch(/^\[parse error near L\d+: ranges after it may be approximate\]/);
        expect(result.compressed).toContain("[element] <h1> Servicios 2026 (L");
        expect(result.compressed).toContain('<section id="vigilancia" class="section section--paper">');
    });
});

// ─── 3 ──────────────────────────────────────────────────────────────

describe("3. compress focus finds grouped and compound CSS selectors and names what it missed", () => {
    const CSS = [
        ".section { padding: 64px 0; }",
        "",
        ".section--paper, :where(.page--light) .section {",
        "  background: #f7f3ea;",
        "  color: #1d1d1b;",
        "}",
        "",
        ":where(.section:not(.section--dark)) {",
        "  --text: #1d1d1b;",
        "  --muted: #55524b;",
        "}",
        "",
        ".media-figure--wide video { width: 100%; aspect-ratio: 16 / 9; }",
        "",
        ...Array.from({ length: 40 }, (_, i) => `.unrelated-${i} { margin: ${i}px; padding: ${i}px; border: 1px solid #ccc; }`),
        "",
    ].join("\n");

    it("matches members of a selector list and class tokens inside compound selectors", async () => {
        const root = mkTmp("nreki-1130-css-");
        const file = write(root, "css/components.css", CSS);
        const engine = open(root);
        await engine.initialize();
        const result = await tfcCompress(file, CSS, ".section--paper, .media-figure--wide, .section, .no-such-class", engine);
        expect(result.kind).toBe("success");
        if (result.kind !== "success") return;
        const out = result.data.compressed;
        expect(out).toContain("background: #f7f3ea");
        expect(out).toContain("aspect-ratio: 16 / 9");
        expect(out).toContain("--muted: #55524b");
        expect(out).not.toContain(".unrelated-12");
        expect(result.missing).toEqual([".no-such-class"]);
    });

    it("a selector list with commas inside :where() stays one focus", async () => {
        const root = mkTmp("nreki-1130-css2-");
        const file = write(root, "css/components.css", CSS);
        const engine = open(root);
        await engine.initialize();
        const result = await tfcCompress(file, CSS, ":where(.section:not(.section--dark))", engine);
        expect(result.kind).toBe("success");
        if (result.kind !== "success") return;
        expect(result.data.compressed).toContain("--text: #1d1d1b");
        expect(result.missing).toBeUndefined();
    });
});

// ─── 4 ──────────────────────────────────────────────────────────────

describe("4. report counts every compression path and labels what it counts", () => {
    it("tier compression is counted; tool calls are not called edits; no model advice", async () => {
        const root = mkTmp("nreki-1130-report-");
        const body = Array.from({ length: 60 }, (_, i) =>
            `export function step${i}(value: number): number {\n    const doubled = value * 2;\n    return doubled + ${i};\n}\n`).join("\n");
        const file = write(root, "src/steps.ts", body);
        const engine = open(root);
        const result = await engine.compressFile(file, 1);
        expect(result.tokensSaved).toBeGreaterThan(0);
        expect(engine.getSessionReport().totalTokensSaved).toBe(result.tokensSaved);

        const deps = {
            engine,
            monitor: new TokenMonitor({ logPath: path.join(root, "no-usage.jsonl") }),
            circuitBreaker: new CircuitBreaker(),
        } as unknown as RouterDependencies;
        const text = textOf(await handleReport(deps));
        expect(text).toContain(`File compression — Tokens Saved: ${result.tokensSaved.toLocaleString()}`);
        expect(text).toContain("Edit calls (edit/batch_edit):");
        expect(text).toContain("Plan reinjections: 0");
        expect(text).toContain("Output Avoided:");
        expect(text).not.toMatch(/^Edits: /m);
        expect(text).not.toContain("Model Recommendation");
    });
});

// ─── 5 ──────────────────────────────────────────────────────────────

describe("5. the first search after a reload", () => {
    it("serves results once a reopened index finishes its short disk check", async () => {
        const root = mkTmp("nreki-1130-reload-");
        write(root, "src/guard.ts", "export function rondaNocturna(puesto: string): string {\n    return `ronda ${puesto}`;\n}\n");
        const first = open(root);
        await first.ensureIndexed();
        first.shutdown();
        engines.pop();

        const reopened = open(root);
        expect(reopened.hasFreshIndex()).toBe(false);
        const text = textOf(await handleSearch({ action: "search", query: "rondaNocturna" }, { engine: reopened } as unknown as RouterDependencies));
        expect(text).not.toContain("Index pending");
        expect(text).toContain("rondaNocturna");
    });

    it("a failing reconciliation answers 'Index pending' instead of failing the call", async () => {
        const root = mkTmp("nreki-1130-reload-fail-");
        write(root, "src/a.ts", "export const a = 1;\n");
        const first = open(root);
        await first.ensureIndexed();
        first.shutdown();
        engines.pop();

        const reopened = open(root);
        await reopened.initialize();
        vi.spyOn(reopened, "ensureIndexed").mockRejectedValue(new Error("disk unavailable"));
        vi.spyOn(reopened, "ensureIndexedBackground").mockReturnValue(false);
        const text = textOf(await handleSearch({ action: "search", query: "a" }, { engine: reopened } as unknown as RouterDependencies));
        expect(text).toContain("Index pending");
    });
});

// ─── 6 ──────────────────────────────────────────────────────────────

describe("6. page furniture copied into every page is shown once", () => {
    it("fast_grep prints a repeated line once with every location", async () => {
        const root = mkTmp("nreki-1130-grep-dup-");
        for (const name of ["index", "servicios", "contacto", "nosotros"]) {
            write(root, `${name}.html`, page(name, [`<p id="intro-${name}">Fotos en assets/img/${name}.jpg</p>`]));
        }
        const text = textOf(await handleFastGrep({ action: "fast_grep", query: "assets/img/" }, { engine: open(root) } as unknown as RouterDependencies));
        expect(text).toContain("Found 12 match(es)");
        // The header wraps the logo in a link, so it is a different line from the footer's.
        expect(text.match(/\[4× same line\] <img src="assets\/img\/logo\.svg" alt="Force Peru"> — /g)?.length).toBe(1);
        expect(text.match(/\[4× same line\] <a href="index\.html"><img src="assets\/img\/logo\.svg"/g)?.length).toBe(1);
        expect(text).toMatch(/contacto\.html L\d+; index\.html L\d+; nosotros\.html L\d+; servicios\.html L\d+/);
        expect(text).toContain("assets/img/servicios.jpg");
        expect(text.split("\n").filter(line => line.includes("logo.svg"))).toHaveLength(2);
        expect(text).not.toContain("Output capped");
    });

    it("context points to code it already showed instead of repeating it", async () => {
        const root = mkTmp("nreki-1130-ctx-dup-");
        const shared = [
            "    const lines = ['Seguridad privada', 'Limpieza industrial', 'Atención 24 horas'];",
            "    return lines.map(line => `<li>${line}</li>`).join('');",
        ];
        write(root, "src/home.ts", ["export function renderFooterLinks(): string {", ...shared, "}", ""].join("\n"));
        write(root, "src/contact.ts", ["export function renderFooterLinks(): string {", ...shared, "}", ""].join("\n"));
        const text = textOf(await handleContext({ action: "context", query: "renderFooterLinks" }, { engine: open(root) } as unknown as RouterDependencies));
        expect(text.split("Limpieza industrial").length - 1).toBe(1);
        expect(text).toMatch(/\/\/ same code as src\/(home|contact)\.ts:L1-L4/);
    });
});

// ─── 7 ──────────────────────────────────────────────────────────────

describe("7. status shows the server version and pins that differ", () => {
    it("names each pinned version and the installed one when they differ from the server", async () => {
        const root = mkTmp("nreki-1130-pins-");
        write(root, "src/a.ts", "export const a = 1;\n");
        write(root, ".mcp.json", JSON.stringify({ mcpServers: { nreki: { command: "npx", args: ["-y", "nreki@13.0.0"] } } }));
        write(root, ".codex/config.toml", '[mcp_servers.nreki]\ncommand = "npx"\nargs = ["-y", "nreki@13.0.0"]\n');
        write(root, "node_modules/nreki/package.json", JSON.stringify({ name: "nreki", version: "13.1.0" }));

        expect(projectNrekiVersions(root)).toEqual({
            pins: [{ path: ".mcp.json", version: "13.0.0" }, { path: ".codex/config.toml", version: "13.0.0" }],
            installed: "13.1.0",
        });
        const engine = open(root);
        const monitor = new TokenMonitor({ logPath: path.join(root, "no-usage.jsonl") });
        const text = textOf(await handleStatus({ engine, monitor } as unknown as RouterDependencies));
        expect(text).toContain(`NREKI status (server v${VERSION})`);
        if (VERSION !== "13.0.0") {
            expect(text).toContain("⚠ NREKI versions differ");
            expect(text).toContain(".mcp.json pins 13.0.0");
            expect(text).toContain("node_modules/nreki is 13.1.0");
        }
    });

    it("says nothing when every pin matches the server", async () => {
        const root = mkTmp("nreki-1130-pins-ok-");
        write(root, "src/a.ts", "export const a = 1;\n");
        write(root, ".mcp.json", JSON.stringify({ mcpServers: { nreki: { command: "npx", args: ["-y", `nreki@${VERSION}`] } } }));
        const monitor = new TokenMonitor({ logPath: path.join(root, "no-usage.jsonl") });
        const text = textOf(await handleStatus({ engine: open(root), monitor } as unknown as RouterDependencies));
        expect(text).not.toContain("versions differ");
    });
});

// ─── 8 ──────────────────────────────────────────────────────────────

describe("8. set_plan says it wants a file path", () => {
    it("plan text gets an explanation, not a path error", async () => {
        const root = mkTmp("nreki-1130-plan-");
        write(root, "src/a.ts", "export const a = 1;\n");
        const res = await handleSetPlan({ action: "set_plan", text: "1. Crear página\n2. Revisar CSS" }, { engine: open(root) } as unknown as RouterDependencies);
        expect(res.isError).toBe(true);
        expect(textOf(res)).toContain("takes the path of a plan file inside the project, not the plan itself");
    });
});

// ─── 9 ──────────────────────────────────────────────────────────────

describe("9. init announces what it changes", () => {
    it("codex env_vars keeps the user's entries and reports the ones it adds", () => {
        const kept = codexForwardedEnv(['env_vars = ["MY_TOKEN", "VOYAGE_API_KEY"] # mine']);
        expect(kept.added).toEqual(["NREKI_VOYAGE_API_KEY", "NREKI_SEMANTIC", "NREKI_VOYAGE_RERANK"]);
        expect(kept.line).toContain('"MY_TOKEN"');
        expect(kept.line).toContain("# mine");
        expect(codexForwardedEnv([kept.line]).added).toEqual([]);
    });

    it("--global from inside a project reports the project's copies and keeps them", () => {
        vi.stubEnv("CLAUDE_CONFIG_DIR", "");
        delete process.env.CLAUDE_CONFIG_DIR;
        const project = mkTmp("nreki-1130-global-");
        const home = mkTmp("nreki-1130-global-home-");
        write(project, "package.json", "{}");
        runInit({ cwd: project, home, agent: "claude", mcp: false });
        const before = fs.readFileSync(path.join(project, "CLAUDE.md"), "utf8");

        const result = runInit({ cwd: project, home, global: true, agent: "claude", mcp: true });
        expect(result.actions.filter(a => a.op === "removed" && !a.path.startsWith("~"))).toEqual([]);
        expect(fs.readFileSync(path.join(project, "CLAUDE.md"), "utf8")).toBe(before);
        expect(fs.existsSync(path.join(project, ".claude", "hooks", "nreki-enforcer.mjs"))).toBe(true);
        const note = result.notes.find(n => n.startsWith("Both the project and user Claude installations cover")) ?? "";
        expect(note).toContain("CLAUDE.md");
        expect(note).toContain("--migrate-project");
    });

    it("a project init names what the user-scope install already covers", () => {
        vi.stubEnv("CLAUDE_CONFIG_DIR", "");
        delete process.env.CLAUDE_CONFIG_DIR;
        const project = mkTmp("nreki-1130-dup-");
        const home = mkTmp("nreki-1130-dup-home-");
        write(project, "package.json", "{}");
        runInit({ cwd: mkTmp("nreki-1130-elsewhere-"), home, global: true, agent: "claude", mcp: true });
        const result = runInit({ cwd: project, home, agent: "claude", mcp: false });
        const note = result.notes.find(n => n.startsWith("Both the project and user Claude installations cover")) ?? "";
        expect(note).toContain("CLAUDE.md");
        expect(note).toContain(".claude/settings.json");
    });

    it("--migrate-project needs --global with Claude", () => {
        expect(parseInitArgs(["--migrate-project"]).error).toMatch(/requires --global/);
        expect(parseInitArgs(["--global", "--migrate-project", "--agent", "codex"]).error).toMatch(/requires --global/);
        expect(parseInitArgs(["--global", "--migrate-project"]).error).toBeUndefined();
    });
});
