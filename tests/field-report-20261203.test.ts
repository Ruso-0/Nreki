import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ListRootsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AstSandbox } from "../src/ast-sandbox.js";
import { CircuitBreaker } from "../src/circuit-breaker.js";
import { NrekiEngine } from "../src/engine.js";
import { handleBatchEdit, handleEdit } from "../src/handlers/code/edit.js";
import { handleStatus } from "../src/handlers/guard.js";
import { handleDefinition, handleFastGrep, handleSearch } from "../src/handlers/navigate.js";
import { CognitiveEnforcer } from "../src/hooks/cognitive-enforcer.js";
import { receiptFileKey, recordMac, sessionDirName, tokenId } from "../src/hooks/native-receipts.js";
import { upgradeEnforcerHook } from "../src/init/hook-upgrade.js";
import { runInit } from "../src/init/init-runner.js";
import { TokenMonitor } from "../src/monitor.js";
import { handleCode } from "../src/router.js";
import { detectStaleInstructionFiles, formatStaleInstructionsBanner } from "../src/utils/stale-instructions.js";
import { isAuditRequestAllowed, isExternalFontRequest } from "../src/web-audit.js";
import { LEGACY_CLAUDE_BLOCK } from "./legacy-nreki-blocks.js";

const repoRoot = path.resolve(__dirname, "..");
const HOOK_TEMPLATE = path.join(repoRoot, "templates", "hooks", "nreki-enforcer.mjs");

let root: string;
let engine: NrekiEngine | undefined;
const extraDirs: string[] = [];

beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-fr-20261203-"));
    vi.stubEnv("NREKI_SEMANTIC", "");
    vi.stubEnv("NREKI_VOYAGE_API_KEY", "");
    vi.stubEnv("VOYAGE_API_KEY", "");
});

afterEach(() => {
    engine?.shutdown();
    engine = undefined;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true });
    while (extraDirs.length > 0) {
        fs.rmSync(extraDirs.pop()!, { recursive: true, force: true });
    }
});

function write(rel: string, content: string, base = root): string {
    const full = path.join(base, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, "utf8");
    return full;
}

function openDeps(enforcer?: CognitiveEnforcer) {
    engine = new NrekiEngine({ dbPath: path.join(root, ".nreki.db"), watchPaths: [root] });
    return {
        engine,
        monitor: new TokenMonitor(),
        sandbox: new AstSandbox(),
        circuitBreaker: new CircuitBreaker(root),
        enforcer,
    };
}

describe("1. fast_grep line anchors (^ and $) in CSS and multi-line AST chunks", () => {
    it("matches ^\\s*--[a-z0-9-]+: and alternation inside :root on LF and CRLF CSS files with blank lines", async () => {
        write("css/base.css", [
            ":root {",
            "",
            "  --brand-blue: #0055aa;",
            "  --brand-blue-hover: #003f80;",
            "  --navy: #0f172a;",
            "  --font-sans: 'Inter', sans-serif;",
            "}",
            "",
            ".btn {",
            "  background: var(--brand-blue);",
            "  color: #ffffff;",
            "}",
        ].join("\r\n"));

        const deps = openDeps();
        await deps.engine.ensureIndexed();

        // Exact query 1 from field report
        const res1 = await handleFastGrep({
            action: "fast_grep",
            query: "^\\s*--[a-z0-9-]+:",
            regex: true,
            path: "css/base.css",
            limit: 80,
        }, deps);
        const text1 = res1.content[0].text;
        expect(res1.isError).not.toBe(true);
        expect(text1).toContain("Found 4 match(es)");
        expect(text1).toContain("css/base.css :: :root (L3): --brand-blue: #0055aa;");
        expect(text1).toContain("css/base.css :: :root (L4): --brand-blue-hover: #003f80;");
        expect(text1).toContain("css/base.css :: :root (L5): --navy: #0f172a;");
        expect(text1).toContain("css/base.css :: :root (L6): --font-sans: 'Inter', sans-serif;");
        // Must NOT match var(--brand-blue) inside .btn
        expect(text1).not.toContain("background: var(--brand-blue)");

        // Exact query 2 from field report (alternation after ^\s*--)
        const res2 = await handleFastGrep({
            action: "fast_grep",
            query: "^\\s*--(brand-blue|brand-blue-hover|title|text|muted|navy|accent):",
            regex: true,
        }, deps);
        expect(res2.content[0].text).toContain("Found 3 match(es)");
        expect(res2.content[0].text).toContain("--navy: #0f172a;");

        // End-of-line $ anchor on CRLF CSS file
        const resEnd = await handleFastGrep({
            action: "fast_grep",
            query: "#[0-9a-fA-F]{6};$",
            regex: true,
            path: "css/base.css",
        }, deps);
        expect(resEnd.content[0].text).toContain("Found 4 match(es)");
        expect(resEnd.content[0].text).toContain("color: #ffffff;");

        // Explicit multiline regex still spans across lines
        const resMulti = await handleFastGrep({
            action: "fast_grep",
            query: ":root\\s*\\{\\r?\\n\\r?\\n\\s*--brand-blue:",
            regex: true,
            path: "css/base.css",
        }, deps);
        expect(resMulti.content[0].text).toContain("Found 1 match(es)");
    });
});

describe("2. Blind batch_edit accepts native Read receipts, stylesheet edits, and definition/raw search", () => {
    it("allows multi-file CSS batch_edit without demanding a redundant compress call", async () => {
        write("css/base.css", ":root {\n  --font-display: 'Inter', sans-serif;\n}\n");
        const manyRules = Array.from({ length: 60 }, (_, i) => `.rule-${i} {\n  padding: ${i}px;\n}`).join("\n");
        write("css/inicio.css", `${manyRules}\n.home-hero__slide.is-active img {\n  object-position: center center;\n}\n`);

        const enforcer = new CognitiveEnforcer(root, "new-session");
        const deps = openDeps(enforcer);

        const res = await handleCode("batch_edit", {
            action: "batch_edit",
            edits: [
                {
                    path: "css/base.css",
                    symbol: ":root",
                    mode: "patch",
                    search_text: "--font-display: 'Inter', sans-serif;",
                    replace_text: "--font-display: 'Montserrat', sans-serif;",
                },
                {
                    path: "css/inicio.css",
                    symbol: ".home-hero__slide.is-active img",
                    new_code: ".home-hero__slide.is-active img {\n  object-position: center 22%;\n}",
                },
            ],
        }, deps);

        expect(res.isError, res.content[0].text).not.toBe(true);
        expect(fs.readFileSync(path.join(root, "css/inicio.css"), "utf8")).toContain("center 22%");
    });

    it("credits Claude Code native Read (range and whole-file) via authenticated hook receipt while blocking unread symbols and forged tokens", () => {
        const lines: string[] = [];
        for (let i = 0; i < 60; i++) {
            lines.push(`export function fn${i}(x: number): number {`);
            lines.push(`  return x + ${i};`);
            lines.push(`}`);
        }
        const bigTs = write("src/service.ts", lines.join("\n") + "\n"); // 180 lines

        const readToken = crypto.randomBytes(32).toString("hex");
        const sessionsDir = path.join(root, ".nreki", "sessions");
        fs.mkdirSync(sessionsDir, { recursive: true });
        fs.writeFileSync(
            path.join(sessionsDir, String(process.pid)),
            JSON.stringify({ startedAt: new Date().toISOString(), readToken }),
            "utf8",
        );

        // The server Claude Code launched for this session (CLAUDE_CODE_SESSION_ID).
        const session = "session-fr1203-0001";
        const enforcer = new CognitiveEnforcer(root, "new-session");
        enforcer.configureNativeReads({ readToken, launchSession: session });
        enforcer.bindToolUse(undefined, "claude-code");
        const total = lines.length + 1; // Claude Code counts the empty last line too

        // Before any Read: blind replace on fn10 is blocked
        expect(enforcer.evaluate("nreki_code", "batch_edit", {
            edits: [{ path: "src/service.ts", symbol: "fn10", new_code: "export function fn10(x: number): number { return x; }" }],
        }).blocked).toBe(true);

        // Forge a receipt signed with a wrong token -> still blocked (S-04)
        const key = (process.platform === "win32" || process.platform === "darwin" ? fs.realpathSync(bigTs).toLowerCase() : fs.realpathSync(bigTs)).replace(/\\/g, "/");
        const forgedDir = path.join(root, ".nreki", "receipts", sessionDirName(session));
        fs.mkdirSync(forgedDir, { recursive: true });
        const forgedAt = Date.now();
        const wrongToken = "0".repeat(64);
        fs.writeFileSync(path.join(forgedDir, `${receiptFileKey(key)}.forged.json`), JSON.stringify({
            v: 1, session, file: key, whole: true, range: null, at: forgedAt,
            macs: { [tokenId(wrongToken)]: recordMac(wrongToken, "receipt", [session, key, true, null, forgedAt]) },
        }));
        expect(enforcer.evaluate("nreki_code", "batch_edit", {
            edits: [{ path: "src/service.ts", symbol: "fn10", new_code: "export function fn10(x: number): number { return x; }" }],
        }).blocked).toBe(true);

        // The real hook, once Claude Code returned a line-range Read covering fn10 (lines 31..33), NOT fn50 (lines 151..153)
        const hookRun = spawnSync(process.execPath, [HOOK_TEMPLATE], {
            cwd: root,
            env: { ...process.env, CLAUDE_PROJECT_DIR: root },
            input: JSON.stringify({
                hook_event_name: "PostToolUse", session_id: session, tool_name: "Read",
                tool_input: { file_path: bigTs, offset: 28, limit: 15 },
                tool_response: { type: "text", file: { filePath: bigTs, content: "…", numLines: 15, startLine: 28, totalLines: total } },
            }),
            encoding: "utf8",
        });
        expect(hookRun.status).toBe(0);

        // fn10 (inside read range 28..42) is now allowed!
        expect(enforcer.evaluate("nreki_code", "batch_edit", {
            edits: [{ path: "src/service.ts", symbol: "fn10", new_code: "export function fn10(x: number): number { return x * 2; }" }],
        }).blocked).toBe(false);

        // fn50 (lines 151..153, outside read range 28..42) is STILL blocked!
        const stillBlind = enforcer.evaluate("nreki_code", "batch_edit", {
            edits: [{ path: "src/service.ts", symbol: "fn50", new_code: "export function fn50(x: number): number { return 0; }" }],
        });
        expect(stillBlind.blocked).toBe(true);
        expect(stillBlind.errorText).toContain("fn50");

        // Whole-file native Read (under ~6k tokens) grants full passport for fn50 too
        const wholeRun = spawnSync(process.execPath, [HOOK_TEMPLATE], {
            cwd: root,
            env: { ...process.env, CLAUDE_PROJECT_DIR: root },
            input: JSON.stringify({
                hook_event_name: "PostToolUse", session_id: session, tool_name: "Read",
                tool_input: { file_path: bigTs },
                tool_response: { type: "text", file: { filePath: bigTs, content: "…", numLines: total, startLine: 1, totalLines: total } },
            }),
            encoding: "utf8",
        });
        expect(wholeRun.status).toBe(0);
        expect(enforcer.evaluate("nreki_code", "batch_edit", {
            edits: [{ path: "src/service.ts", symbol: "fn50", new_code: "export function fn50(x: number): number { return 0; }" }],
        }).blocked).toBe(false);
    });

    it("upgrades an early v6 hook lacking recordNativeRead", () => {
        const hook = write(".claude/hooks/nreki-enforcer.mjs", "#!/usr/bin/env node\n// nreki-enforcer:v6\nfunction isLinkedPackageRead() {}\n");
        const upstream = fs.readFileSync(HOOK_TEMPLATE, "utf8");
        expect(upgradeEnforcerHook(root, () => upstream)).toBe("upgraded");
        expect(fs.readFileSync(hook, "utf8")).toContain("recordNativeRead");
        expect(upgradeEnforcerHook(root, () => upstream)).toBe("current");
    });

    it("registers focused symbols on definition and search(include_raw:true)", async () => {
        const body = Array.from({ length: 120 }, (_, i) => `export function helper${i}(): number {\n  return ${i};\n}`).join("\n") + "\n";
        write("src/helpers.ts", body);
        const enforcer = new CognitiveEnforcer(root, "new-session");
        const deps = openDeps(enforcer);
        await deps.engine.ensureIndexed();

        await handleDefinition({ action: "definition", symbol: "helper5" }, deps);
        expect(enforcer.evaluate("nreki_code", "edit", { path: "src/helpers.ts", symbol: "helper5" }).blocked).toBe(false);

        await handleSearch({ action: "search", query: "helper99", include_raw: true }, deps);
        expect(enforcer.evaluate("nreki_code", "edit", { path: "src/helpers.ts", symbol: "helper99" }).blocked).toBe(false);
    });
});

describe("3. Zero false-positive BLAST RADIUS on CSS selector edits across 15 HTML files", () => {
    it("does not flag 15 HTML files when changing a CSS selector or removing an override of a shared base.css class", async () => {
        write("css/base.css", [
            ".eyebrow { font-size: 0.75rem; letter-spacing: 0.08em; }",
            ".site-btn { padding: 12px 20px; }",
        ].join("\n") + "\n");

        write("css/inicio.css", [
            ".hero .eyebrow { color: #ffffff; }",
            ".inicio-only-badge { background: #0055aa; }",
        ].join("\n") + "\n");

        // index.html links both base.css and inicio.css
        write("index.html", [
            "<!doctype html><html><head>",
            '  <link rel="stylesheet" href="css/base.css">',
            '  <link rel="stylesheet" href="css/inicio.css">',
            "</head><body>",
            '  <section class="hero"><p class="eyebrow">Inicio</p><span class="inicio-only-badge">Nuevo</span></section>',
            "</body></html>",
        ].join("\n"));

        // 15 other HTML pages link ONLY base.css (and use .eyebrow!)
        for (let i = 1; i <= 15; i++) {
            const name = `page-${String(i).padStart(2, "0")}.html`;
            write(name, [
                "<!doctype html><html><head>",
                '  <link rel="stylesheet" href="css/base.css">',
                "</head><body>",
                `  <p class="eyebrow">Sección ${i}</p>`,
                `  <div class="inicio-only-badge">Unlinked mention ${i}</div>`,
                "</body></html>",
            ].join("\n"));
        }

        const deps = openDeps();
        await deps.engine.ensureIndexed();

        // 1) Refining a selector in base.css (.site-btn -> .site-btn, .site-cta) must NOT emit code [BLAST RADIUS] listing 15 HTML importers
        const refineBase = await handleEdit({
            action: "edit",
            path: "css/base.css",
            symbol: ".site-btn",
            mode: "replace",
            new_code: ".site-btn, .site-cta { padding: 12px 20px; }",
        }, deps);
        expect(refineBase.isError).not.toBe(true);
        expect(refineBase.content[0].text).not.toContain("[BLAST RADIUS]");
        expect(refineBase.content[0].text).not.toContain("[WEB BLAST RADIUS]");

        // 2) Changing `.hero .eyebrow` -> `.home-hero__eyebrow` in inicio.css while `.eyebrow` still lives in base.css:
        //    ZERO HTML pages lost `.eyebrow` styling -> NO [BLAST RADIUS] and NO [WEB BLAST RADIUS]!
        const editOverride = await handleBatchEdit({
            action: "batch_edit",
            edits: [{
                path: "css/inicio.css",
                symbol: ".hero .eyebrow",
                mode: "replace",
                new_code: ".home-hero__eyebrow { color: #ffffff; }",
            }],
        }, deps);
        expect(editOverride.isError).not.toBe(true);
        expect(editOverride.content[0].text).not.toContain("[BLAST RADIUS]");
        expect(editOverride.content[0].text).not.toContain("eyebrow");

        // 3) Removing `.inicio-only-badge` from inicio.css warns ONLY about index.html (which links inicio.css),
        //    NOT about the 15 unrelated HTML pages that only link base.css!
        const removeScoped = await handleEdit({
            action: "edit",
            path: "css/inicio.css",
            symbol: ".inicio-only-badge",
            mode: "replace",
            new_code: ".inicio-new-badge { background: #0055aa; }",
        }, deps);
        const scopedText = removeScoped.content[0].text;
        expect(scopedText).toContain("[WEB BLAST RADIUS]");
        expect(scopedText).toContain("index.html");
        expect(scopedText).not.toContain("page-01.html");
        expect(scopedText).not.toContain("[BLAST RADIUS] Signature");
    });
});

describe("4. Web audit external font request policy", () => {
    const localOrigin = "http://127.0.0.1:8123/index.html";

    it("blocks external fonts by default and permits only public HTTPS font stylesheets/files when allowExternalFonts is true", () => {
        expect(isExternalFontRequest("https://fonts.googleapis.com/css2?family=Inter:wght@400;700", "Stylesheet")).toBe(true);
        expect(isExternalFontRequest("https://fonts.gstatic.com/s/inter/v18/UcCO3Fwr.woff2", "Font")).toBe(true);
        expect(isExternalFontRequest("https://cdn.example.com/fonts/Podium.woff2", "Font")).toBe(true);

        // Default: blocked under local isolation
        expect(isAuditRequestAllowed(localOrigin, "https://fonts.googleapis.com/css2?family=Inter", { resourceType: "Stylesheet" })).toBe(false);
        expect(isAuditRequestAllowed(localOrigin, "https://fonts.gstatic.com/s/inter/v18/font.woff2", { resourceType: "Font" })).toBe(false);

        // Opt-in: allowed for public HTTPS fonts and known font stylesheets
        expect(isAuditRequestAllowed(localOrigin, "https://fonts.googleapis.com/css2?family=Inter", {
            allowExternalFonts: true,
            resourceType: "Stylesheet",
        })).toBe(true);
        expect(isAuditRequestAllowed(localOrigin, "https://cdn.example.com/fonts/Podium.woff2", {
            allowExternalFonts: true,
            resourceType: "Font",
        })).toBe(true);

        // Security: scripts, arbitrary stylesheets, cleartext HTTP, loopback, private IPs, and metadata stay blocked even with allowExternalFonts:true
        expect(isAuditRequestAllowed(localOrigin, "https://fonts.googleapis.com/evil.js", {
            allowExternalFonts: true,
            resourceType: "Script",
        })).toBe(false);
        expect(isAuditRequestAllowed(localOrigin, "https://evil.example.com/track.css", {
            allowExternalFonts: true,
            resourceType: "Stylesheet",
        })).toBe(false);
        expect(isAuditRequestAllowed(localOrigin, "http://fonts.gstatic.com/font.woff2", {
            allowExternalFonts: true,
            resourceType: "Font",
        })).toBe(false);
        expect(isAuditRequestAllowed(localOrigin, "https://127.0.0.1/font.woff2", {
            allowExternalFonts: true,
            resourceType: "Font",
        })).toBe(false);
        expect(isAuditRequestAllowed(localOrigin, "https://169.254.169.254/font.woff2", {
            allowExternalFonts: true,
            resourceType: "Font",
        })).toBe(false);
        expect(isAuditRequestAllowed(localOrigin, "https://192.168.1.10/font.woff2", {
            allowExternalFonts: true,
            resourceType: "Font",
        })).toBe(false);
    });
});

describe("5. Stale CLAUDE.md / AGENTS.md detection and automatic pre-sentinel upgrade", () => {
    it("detects deprecated 'NEVER run tsc' / 'NEVER use native Read' rules in status/banner and upgrades pre-sentinel CLAUDE.md without --force", async () => {
        const home = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-fr-home-"));
        extraDirs.push(home);

        write("package.json", "{}\n");
        write("CLAUDE.md", [
            "# Certificados Force Perú",
            "Reglas propias del proyecto.",
            "",
            // The real pre-sentinel block a v12 install left (the one in certificados-forceperu).
            LEGACY_CLAUDE_BLOCK.trimEnd(),
            "",
            "## Despliegue",
            "Usar Cloudflare Pages.",
        ].join("\n") + "\n");

        const hits = detectStaleInstructionFiles(root);
        expect(hits).toEqual([
            {
                relPath: "CLAUDE.md",
                phrases: ["NEVER run tsc", "NEVER use native Read", "NEVER use native Edit", "ZERO-CHATTER (legacy v11/v12 template)"],
            },
        ]);
        const banner = formatStaleInstructionsBanner(root);
        expect(banner).toContain("CLAUDE.md");
        expect(banner).toContain("NEVER run tsc");
        expect(banner).toContain("npx nreki init --project");

        const deps = openDeps();
        const status = await handleStatus(deps);
        expect(status.content[0].text).toContain("Outdated NREKI instructions in CLAUDE.md");

        // Running nreki init WITHOUT --force upgrades the legacy pre-sentinel block and preserves surrounding user content!
        const initRes = runInit({ cwd: root, home, agent: "claude", mcp: false });
        expect(initRes.actions.find(a => a.path === "CLAUDE.md")?.op).toBe("rewritten");
        const updated = fs.readFileSync(path.join(root, "CLAUDE.md"), "utf8");
        expect(updated).toContain("Reglas propias del proyecto.");
        expect(updated).toContain("## Despliegue\nUsar Cloudflare Pages.");
        expect(updated).not.toContain("NEVER run tsc");
        expect(updated).not.toContain("ZERO-CHATTER");
        expect(updated).toContain("<!-- nreki:begin -->");
        expect(detectStaleInstructionFiles(root)).toEqual([]);
    });
});

describe("6. Multi-repo workspace guidance (/add-dir, silent roots refresh, NREKI_EXTRA_ROOTS) & one-time stale notice", () => {
    it("gives actionable /add-dir hint when refused, refreshes roots/list even without notification, honors NREKI_EXTRA_ROOTS, and emits stale CLAUDE.md notice once", async () => {
        const siblingRepo = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-fr-sibling-"));
        const extraRepo = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-fr-extra-"));
        extraDirs.push(siblingRepo, extraRepo);

        write("index.ts", 'export const mainSite = "Force Peru S A C";\n', root);
        write("verify.ts", 'export const certBanner = "Certificado verificado";\n', siblingRepo);
        write("CLAUDE.md", LEGACY_CLAUDE_BLOCK, siblingRepo);
        write("extra.ts", 'export const extraToken = "AuthorizedExtraRepo";\n', extraRepo);

        let sharedRoots = [root];
        const transport = new StdioClientTransport({
            command: process.execPath,
            args: [path.join(repoRoot, "dist", "index.js")],
            cwd: root,
            env: {
                ...getDefaultEnvironment(),
                VITEST: "true",
                NREKI_SEMANTIC: "off",
                NREKI_EXTRA_ROOTS: extraRepo,
                NREKI_TRUST_DIR: path.join(root, ".nreki-trust"),
            },
            stderr: "ignore",
        });
        const client = new Client(
            { name: "claude-code", version: "1.0.0" },
            { capabilities: { roots: { listChanged: true } } },
        );
        client.setRequestHandler(ListRootsRequestSchema, async () => ({
            roots: sharedRoots.map(dir => ({ uri: pathToFileURL(dir).href, name: path.basename(dir) })),
        }));

        await client.connect(transport);
        try {
            const callNav = async (args: Record<string, unknown>) => {
                const r = await client.callTool({ name: "nreki_navigate", arguments: args });
                return {
                    isError: r.isError === true,
                    text: (r.content as Array<{ text: string }>).map(c => c.text).join("\n"),
                };
            };

            // 1. Before /add-dir: refused with actionable /add-dir + native fallback hint
            const refused = await callNav({
                action: "fast_grep",
                query: "Certificado verificado",
                project_root: siblingRepo,
            });
            expect(refused.isError).toBe(true);
            expect(refused.text).toContain("outside the workspace folders");
            expect(refused.text).toContain(`/add-dir "${siblingRepo}"`);
            expect(refused.text).toContain("native Read/Grep/Edit");

            // 2. Host adds siblingRepo to roots/list WITHOUT sending notifications/roots/list_changed:
            //    NREKI refreshes roots/list on demand, switches cleanly, and emits the stale CLAUDE.md warning ONCE!
            sharedRoots = [root, siblingRepo];
            const firstHit = await callNav({
                action: "fast_grep",
                query: "Certificado verificado",
                project_root: siblingRepo,
            });
            expect(firstHit.isError, firstHit.text).toBe(false);
            expect(firstHit.text).toContain("verify.ts");
            expect(firstHit.text).toContain("Outdated NREKI block in CLAUDE.md");

            // Second call in the same workspace does NOT repeat the stale-instruction banner
            const secondHit = await callNav({
                action: "fast_grep",
                query: "Certificado verificado",
                project_root: siblingRepo,
            });
            expect(secondHit.isError).toBe(false);
            expect(secondHit.text).not.toContain("Outdated NREKI block in CLAUDE.md");

            // 3. NREKI_EXTRA_ROOTS allows switching to extraRepo even when not in MCP roots/list
            const extraHit = await callNav({
                action: "fast_grep",
                query: "AuthorizedExtraRepo",
                project_root: extraRepo,
            });
            expect(extraHit.isError, extraHit.text).toBe(false);
            expect(extraHit.text).toContain("extra.ts");

            // 4. roots/list_changed with the same shared folders keeps the workspace NREKI_EXTRA_ROOTS
            //    granted: a call without project_root still answers from extraRepo (13.4.2 moved it
            //    back to the first shared root).
            await client.sendRootsListChanged();
            const stillExtra = await callNav({ action: "fast_grep", query: "AuthorizedExtraRepo" });
            expect(stillExtra.isError, stillExtra.text).toBe(false);
            expect(stillExtra.text).toContain("extra.ts");
        } finally {
            await client.close();
        }
    }, 60_000);
});
