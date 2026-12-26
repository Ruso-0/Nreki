/**
 * Regression tests for the 2026-12-03 audit of 13.3.0 + the field-report diff.
 * Each block names the finding (F1…F18) it pins down.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runInit } from "../src/init/init-runner.js";
import { registerGlobalAgent } from "../src/init/global-register.js";
import { replaceNrekiBlockSafely } from "../src/utils/nreki-block.js";
import { detectStaleInstructionFiles, formatStaleInstructionsBanner, hasDeprecatedNrekiRules } from "../src/utils/stale-instructions.js";
import { LEGACY_CLAUDE_BLOCK, LEGACY_ROOT_SKILL } from "./legacy-nreki-blocks.js";
import { NrekiDB } from "../src/database.js";

const repoRoot = path.resolve(__dirname, "..");
const tsxCli = path.join(repoRoot, "node_modules", "tsx", "dist", "cli.mjs");

const tmpDirs: string[] = [];
function mkTmp(prefix: string): string {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tmpDirs.push(d);
    return d;
}

function writeFiles(dir: string, files: Record<string, string>): void {
    for (const [rel, content] of Object.entries(files)) {
        const full = path.join(dir, rel);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, content);
    }
}

const read = (dir: string, rel: string): string => fs.readFileSync(path.join(dir, rel), "utf8");

afterEach(() => {
    vi.restoreAllMocks();
    for (let d = tmpDirs.pop(); d; d = tmpDirs.pop()) {
        try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* best effort */ }
    }
});

// ─── F5 ─────────────────────────────────────────────────────────────

describe("F5: credentials inside connection strings never leave the machine", () => {
    const pgPassword = "Tr0ub4dor-canary";
    const code = [
        "export const config = {",
        `  DATABASE_URL: "postgresql://app_admin:${pgPassword}@db.internal.example:5432/app",`,
        `  REDIS: "redis://:${pgPassword}@cache:6379/0",`,
        `  mssql: "Server=sql1;Database=app;User Id=app;Password=${pgPassword};",`,
        `  query: "https://api.example/v1?sslmode=require&password=${pgPassword}&x=1",`,
        "  plain: \"https://user@example.com/path\",",
        "};",
    ].join("\n");

    it("redactSecrets blanks user:password@ in URIs and password= in DSNs, keeping the rest", async () => {
        const { redactSecrets } = await import("../src/utils/imports.js");
        const out = redactSecrets(code);
        expect(out).not.toContain(pgPassword);
        expect(out).not.toContain("app_admin");
        expect(out).toContain("db.internal.example:5432/app");
        expect(out).toContain("https://user@example.com/path"); // no password: nothing to hide
    });

    it("the embedding document and the rerank HTTP body carry no credential", async () => {
        const { VectorIndex } = await import("../src/search/vector-index.js");
        const { VoyageReranker } = await import("../src/search/reranker.js");
        const root = path.resolve(os.tmpdir(), "f5-fixture");
        const index = new VectorIndex(new NrekiDB(), { apiKey: "synthetic-placeholder", model: "voyage-code-4" }, root, { env: {} });
        const doc = index.embedText({ id: 1, path: path.join(root, "src", "config.ts"), raw_code: code, node_type: "lexical_declaration", symbol_name: "config", context_comment: "" });
        expect(doc).toBeTruthy();
        expect(doc).not.toContain(pgPassword);

        const fetch = vi.fn(async (_url: string, _init: RequestInit) =>
            Response.json({ data: [0, 1, 2].map((index, i) => ({ index, relevance_score: 1 - i / 3 })) }));
        vi.stubGlobal("fetch", fetch);
        try {
            const rows = [0, 1, 2].map(i => ({ id: i, path: path.join(root, "src", `c${i}.ts`), symbol_name: "config", raw_code: code }));
            await new VoyageReranker("dummy-key", "rerank-3", root).rank("where is the database configured", rows, 1);
            expect(fetch).toHaveBeenCalled();
            expect(String(fetch.mock.calls[0][1].body)).not.toContain(pgPassword);
        } finally {
            vi.unstubAllGlobals();
        }
    });
});

// ─── F7 / F8 / F17: NREKI's old (pre-sentinel) blocks ──────────────

/** A team's own sections right after NREKI's old block, numbered like NREKI's. */
const TEAM_SECTIONS = [
    "## 1. Despliegue",
    "Subir con `npm run deploy` solo después de aprobar el PR.",
    "",
    "## 2. Aprobaciones",
    "- Todo cambio de precios lo aprueba Finanzas.",
    "",
    "## Contacto",
    "Canal #web-equipo.",
    "",
].join("\n");

/** What old templates said, in the words they used (fixture e894938). */
const LEGACY_PHRASES = ["NEVER run tsc", "NEVER use native Read", "NEVER use native Edit", "ZERO-CHATTER (legacy v11/v12 template)"];

describe("F7: init upgrades NREKI's old block without deleting the team's sections after it", () => {
    it("project CLAUDE.md: the numbered team sections after the legacy block are kept", () => {
        const project = mkTmp("nreki-a1203-f7-");
        const home = mkTmp("nreki-a1203-home-");
        writeFiles(project, { "package.json": "{}\n", "CLAUDE.md": `${LEGACY_CLAUDE_BLOCK}\n${TEAM_SECTIONS}` });

        const res = runInit({ cwd: project, home, agent: "claude", mcp: false });

        expect(res.actions.find(a => a.path === "CLAUDE.md")?.op).toBe("rewritten");
        const updated = read(project, "CLAUDE.md");
        expect(updated).toContain(TEAM_SECTIONS);
        expect(updated).toContain("<!-- nreki:begin -->");
        expect(updated).not.toContain("ZERO-CHATTER");
        expect(detectStaleInstructionFiles(project)).toEqual([]);
    });

    it("global ~/.claude/CLAUDE.md: the same through init --global --force", () => {
        const home = mkTmp("nreki-a1203-home-");
        writeFiles(home, { [path.join(".claude", "CLAUDE.md")]: `${LEGACY_CLAUDE_BLOCK}\n${TEAM_SECTIONS}` });

        const actions = registerGlobalAgent("claude", { home, version: "13.3.0", force: true });

        expect(actions.find(a => a.path.replace(/\\/g, "/").endsWith(".claude/CLAUDE.md"))?.op).toBe("rewritten");
        const updated = read(home, path.join(".claude", "CLAUDE.md"));
        expect(updated).toContain(TEAM_SECTIONS);
        expect(updated).not.toContain("ZERO-CHATTER");
    });

    it("an old block edited inside is left as it is, with a note, even under --force", () => {
        const project = mkTmp("nreki-a1203-f7-");
        const home = mkTmp("nreki-a1203-home-");
        const mixed = LEGACY_CLAUDE_BLOCK.replace(
            "## 3. BLAST RADIUS & TYPES\n",
            "## 3. BLAST RADIUS & TYPES\n- Pagos: revisar con Ana antes de tocar el checkout.\n",
        );
        expect(mixed).not.toBe(LEGACY_CLAUDE_BLOCK);
        writeFiles(project, { "package.json": "{}\n", "CLAUDE.md": mixed });

        for (const force of [false, true]) {
            const res = runInit({ cwd: project, home, agent: "claude", mcp: false, force });
            const action = res.actions.find(a => a.path === "CLAUDE.md");
            expect(action?.op).toBe("skipped");
            expect(action?.note).toMatch(/mixed with your own text/);
            expect(read(project, "CLAUDE.md")).toBe(mixed);
        }
        // The session note still names NREKI's outdated lines, and says to fix them by hand.
        expect(detectStaleInstructionFiles(project)).toEqual([{ relPath: "CLAUDE.md", phrases: LEGACY_PHRASES, manual: true }]);
        expect(formatStaleInstructionsBanner(project)).toContain("edit it by hand");
    });

    it("NREKI's old header over the team's own rules is theirs: nothing is swapped", () => {
        const project = mkTmp("nreki-a1203-f7-");
        const home = mkTmp("nreki-a1203-home-");
        const own = "# NREKI ACTIVE\n- Nuestro equipo corre tsc en CI antes de cada merge.\n";
        writeFiles(project, { "package.json": "{}\n", "CLAUDE.md": own });

        const res = runInit({ cwd: project, home, agent: "claude", mcp: false, force: true });

        expect(res.actions.find(a => a.path === "CLAUDE.md")?.note).toMatch(/mixed with your own text/);
        expect(read(project, "CLAUDE.md")).toBe(own);
    });
});

describe("F8: deinit removes NREKI's skill from the root SKILL.md, not what follows it", () => {
    it("keeps the team's text before and after the legacy skill (deinit CLI)", () => {
        const project = mkTmp("nreki-a1203-f8-");
        const before = "# Habilidades del equipo\nNotas propias antes de NREKI.\n\n";
        const after = "\n## Entregas del equipo\n- Los viernes no se despliega.\n";
        writeFiles(project, { "SKILL.md": before + LEGACY_ROOT_SKILL + after });

        const r = spawnSync(process.execPath, [tsxCli, path.join(repoRoot, "src", "index.ts"), "deinit"], {
            cwd: project, env: { ...process.env, NREKI_PROJECT_ROOT: "" }, encoding: "utf-8",
        });

        expect(r.status, r.stderr).toBe(0);
        expect(read(project, "SKILL.md")).toBe(
            "# Habilidades del equipo\nNotas propias antes de NREKI.\n\n## Entregas del equipo\n- Los viernes no se despliega.\n");
    }, 60_000);

    it("CRLF text keeps its line endings; only NREKI's lines go", () => {
        const crlf = (s: string): string => s.replace(/\n/g, "\r\n");
        const text = crlf(`Notas.\n\n${LEGACY_ROOT_SKILL}\n## Entregas\n- Lunes.\n`);
        expect(replaceNrekiBlockSafely(text, ["name: nreki-optimizer"], "")).toEqual({ text: crlf("Notas.\n\n## Entregas\n- Lunes.\n") });
    });

    it("a skill edited inside is not cut: deinit reports where", () => {
        const edited = LEGACY_ROOT_SKILL.replace("## 3. BLAST RADIUS", "- Nota del equipo: no tocar /legacy.\n\n## 3. BLAST RADIUS");
        expect(edited).not.toBe(LEGACY_ROOT_SKILL);
        const line = edited.split("\n").indexOf("- Nota del equipo: no tocar /legacy.") + 1;
        expect(line).toBeGreaterThan(1);
        expect(replaceNrekiBlockSafely(`${edited}\n## Entregas\n`, ["name: nreki-optimizer"], "")).toEqual({ ambiguous: line });
    });
});

describe("F17: only NREKI's own block is judged outdated, never the team's rules", () => {
    const currentBlock = (name: string): string =>
        `<!-- nreki:begin -->\n${fs.readFileSync(path.join(repoRoot, "templates", name), "utf8")}<!-- nreki:end -->\n`;
    const teamRule = "\n## CI\n- NEVER run tsc --watch in CI: it never exits.\n";

    it("a current block next to the team's own NEVER rule raises nothing", () => {
        const project = mkTmp("nreki-a1203-f17-");
        writeFiles(project, { "AGENTS.md": currentBlock("AGENTS.md") + teamRule, "CLAUDE.md": currentBlock("CLAUDE.md") + teamRule });

        expect(detectStaleInstructionFiles(project)).toEqual([]);
        expect(formatStaleInstructionsBanner(project)).toBeNull();
        expect(hasDeprecatedNrekiRules(read(project, "CLAUDE.md"))).toBe(false);
    });

    it("NREKI's real old block is still caught, in the words old templates used", () => {
        const project = mkTmp("nreki-a1203-f17-");
        writeFiles(project, { "CLAUDE.md": LEGACY_CLAUDE_BLOCK + teamRule });

        expect(detectStaleInstructionFiles(project)).toEqual([{ relPath: "CLAUDE.md", phrases: LEGACY_PHRASES }]);
        expect(hasDeprecatedNrekiRules(read(project, "CLAUDE.md"))).toBe(true);
    });
});
