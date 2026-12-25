/**
 * Regression tests for the 2026-12-07 audit of the 14.0.0 candidate (5f14b35).
 * Each block names the finding it pins down.
 */
import { afterEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ASTParser } from "../src/parser.js";
import { AstSandbox } from "../src/ast-sandbox.js";
import { registerGlobalAgent } from "../src/init/global-register.js";
import { runInit } from "../src/init/init-runner.js";
import { createSetupUiController } from "../src/init/setup-ui.js";
import { dialogTexts } from "../src/init/voyage-prompt.js";
import { batchSemanticEdit, semanticEdit, type BatchEditOp } from "../src/semantic-edit.js";
import { LEGACY_TEMPLATE_LINE_HASHES } from "../src/utils/legacy-template-lines.js";
import { normalizeTemplateLine } from "../src/utils/nreki-block.js";
import { defined } from "./defined.js";

const repoRoot = path.resolve(__dirname, "..");

const tmpDirs: string[] = [];
function mkTmp(prefix: string): string {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tmpDirs.push(d);
    return d;
}

afterEach(() => {
    for (let d = tmpDirs.pop(); d; d = tmpDirs.pop()) {
        try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* best effort */ }
    }
});

const template = (name: string): string => fs.readFileSync(path.join(repoRoot, "templates", name), "utf8");

let shared: { parser: ASTParser; sandbox: AstSandbox } | null = null;
async function tools(): Promise<{ parser: ASTParser; sandbox: AstSandbox }> {
    if (!shared) {
        const parser = new ASTParser();
        const sandbox = new AstSandbox();
        await parser.initialize();
        await sandbox.initialize();
        shared = { parser, sandbox };
    }
    return shared;
}

// ─── F1 ─────────────────────────────────────────────────────────────

describe("F1: the line fingerprints cover the templates this version installs", () => {
    it("fingerprints every non-blank line of templates/CLAUDE.md, AGENTS.md and SKILL.md", () => {
        const missing: string[] = [];
        for (const name of ["CLAUDE.md", "AGENTS.md", "SKILL.md"]) {
            template(name).split(/\r?\n/).forEach((line, i) => {
                const normalized = normalizeTemplateLine(line);
                const hash = createHash("sha256").update(normalized).digest("hex").slice(0, 12);
                if (normalized !== "" && !LEGACY_TEMPLATE_LINE_HASHES.has(hash)) missing.push(`${name}:${i + 1}`);
            });
        }
        expect(missing).toEqual([]);
    });

    it("init updates a current AGENTS.md block whose sentinels were stripped and keeps the team's text", () => {
        const project = mkTmp("nreki-a1207-f1-");
        const home = mkTmp("nreki-a1207-f1-home-");
        const before = "# Team agents\n\nUse pnpm.\n\n";
        const after = "\n## After block\nMore team text.\n";
        fs.writeFileSync(path.join(project, "package.json"), "{}\n");
        fs.writeFileSync(path.join(project, "AGENTS.md"), before + template("AGENTS.md") + after);

        const res = runInit({ cwd: project, home, agent: "generic", mcp: false });

        const action = res.actions.find(a => a.path === "AGENTS.md");
        expect(action?.note).not.toMatch(/mixed with your own text/);
        expect(action?.op).toBe("rewritten");
        const text = fs.readFileSync(path.join(project, "AGENTS.md"), "utf8");
        expect(text.startsWith(before)).toBe(true);
        expect(text.endsWith(after)).toBe(true);
        expect(text.split("<!-- nreki:begin").length - 1).toBe(1);
    });
});

// ─── F3 ─────────────────────────────────────────────────────────────

describe("F3: the line break that ends a payload's last line is not another line", () => {
    const SOURCE = "export function big(): number {\n    return 1;\n}\n";
    /** `count` lines, each ending in a line break; the last one keeps `return 1;`. */
    const body = (count: number): string =>
        Array.from({ length: count - 1 }, (_, i) => `    const p${i} = ${i};\n`).join("") + "    return 1;\n";

    it("accepts an 80-line patch ending in a line break, in batch_edit and in edit", async () => {
        const { parser, sandbox } = await tools();
        const project = mkTmp("nreki-a1207-f3-");
        const batchFile = path.join(project, "batch.ts");
        const singleFile = path.join(project, "single.ts");
        fs.writeFileSync(batchFile, SOURCE);
        fs.writeFileSync(singleFile, SOURCE);

        const batch = await batchSemanticEdit([
            { path: batchFile, symbol: "big", mode: "patch", search_text: "    return 1;\n", replace_text: body(80) },
        ], parser, sandbox, project);
        expect(batch.error).toBeUndefined();
        expect(fs.readFileSync(batchFile, "utf8")).toBe(SOURCE.replace("    return 1;\n", body(80)));

        const single = await semanticEdit(singleFile, "big", undefined, parser, sandbox, project,
            "patch", false, "    return 1;\n", body(80));
        expect(single.error).toBeUndefined();
        expect(fs.readFileSync(singleFile, "utf8")).toBe(SOURCE.replace("    return 1;\n", body(80)));
    });

    it("still refuses 81 lines", async () => {
        const { parser, sandbox } = await tools();
        const project = mkTmp("nreki-a1207-f3-");
        const file = path.join(project, "big.ts");
        fs.writeFileSync(file, SOURCE);
        const batch = await batchSemanticEdit([
            { path: file, symbol: "big", mode: "patch", search_text: "    return 1;\n", replace_text: body(81) },
        ], parser, sandbox, project);
        expect(batch.error).toMatch(/is 81L \(limit: 80L/);
        const single = await semanticEdit(file, "big", undefined, parser, sandbox, project,
            "patch", false, "    return 1;\n", body(81));
        expect(single.error).toMatch(/is 81L \(limit: 80L/);
        expect(fs.readFileSync(file, "utf8")).toBe(SOURCE);
    });
});

// ─── batch_edit: what a symbol-less patch's text crosses ───────────────

describe("batch_edit: a symbol-less patch is judged by its text, not the whitespace around it", () => {
    const DOC_CLASS = [
        "export class Cache {",
        "    load(dir: string): string {",
        "        return dir;",
        "    }",
        "",
        "    /** Saves the rows. */",
        "    save(dir: string): string {",
        "        return dir + \"saved\";",
        "    }",
        "}",
        "",
    ].join("\n");
    const SAVE = "    save(dir: string): string {\n        return dir + \"saved\";\n    }\n";

    it.each([
        ["a whole method with its trailing line break", "LF", SAVE, SAVE.replace("saved", "stored")],
        ["a header that starts with a line break", "LF", "\n    save(dir: string): string {", "\n    persist(dir: string): string {"],
        ["a header that starts with CRLF in a CRLF file", "CRLF", "\r\n    save(dir: string): string {", "\r\n    persist(dir: string): string {"],
    ])("attributes %s to that method (%s)", async (_name, eol, search, replace) => {
        const { parser, sandbox } = await tools();
        const project = mkTmp("nreki-a1207-patch-");
        const file = path.join(project, "cache.ts");
        const source = eol === "CRLF" ? DOC_CLASS.replace(/\n/g, "\r\n") : DOC_CLASS;
        fs.writeFileSync(file, source);
        const ops: BatchEditOp[] = [{ path: file, symbol: "", mode: "patch", search_text: search, replace_text: replace }];
        const result = await batchSemanticEdit(ops, parser, sandbox, project);
        expect(result.error).toBeUndefined();
        expect(ops[0].symbol).toBe("Cache.save");
        expect(fs.readFileSync(file, "utf8")).toBe(source.replace(search, replace));
    });

    it("text holding a whole method and its comment edits the class, as naming the class did", async () => {
        const { parser, sandbox } = await tools();
        const project = mkTmp("nreki-a1207-patch-");
        const file = path.join(project, "cache.ts");
        fs.writeFileSync(file, DOC_CLASS);
        const docAndSave = "    /** Saves the rows. */\n" + SAVE;

        const ops: BatchEditOp[] = [{ path: file, symbol: "", mode: "patch", search_text: docAndSave, replace_text: "" }];
        const byText = await batchSemanticEdit(ops, parser, sandbox, project);
        expect(byText.error).toBeUndefined();
        expect(ops[0].symbol).toBe("Cache");
        // save's own signature is not compared, so edit.ts counts the edit as a signature change.
        expect(ops[0].encloses).toBe(true);
        expect(fs.readFileSync(file, "utf8")).toBe(DOC_CLASS.replace(docAndSave, ""));

        fs.writeFileSync(file, DOC_CLASS);
        const viaParent = await batchSemanticEdit([
            { path: file, symbol: "Cache", mode: "patch", search_text: docAndSave, replace_text: "" },
        ], parser, sandbox, project);
        expect(viaParent.error).toBeUndefined();
        expect(fs.readFileSync(file, "utf8")).toBe(DOC_CLASS.replace(docAndSave, ""));

        fs.writeFileSync(file, DOC_CLASS);
        const byName = await batchSemanticEdit([
            { path: file, symbol: "Cache.save", mode: "replace", new_code: "" },
        ], parser, sandbox, project);
        expect(byName.error).toBeUndefined();
        const after = fs.readFileSync(file, "utf8");
        expect(after).not.toContain("Saves the rows");
        expect(after).not.toContain("save(");
    });
});

// ─── Branding: the 14.0 symbol and wordmark ─────────────────────────────

describe("branding: every surface shows the official NREKI symbol and a legible wordmark", () => {
    it("installs the official symbol as Antigravity's plugin icon", () => {
        const home = mkTmp("nreki-a1207-agy-");
        registerGlobalAgent("antigravity", { home, version: "14.0.0" });
        const icon = path.join(home, ".gemini", "config", "plugins", "nreki", "assets", "logo.svg");
        expect(fs.readFileSync(icon, "utf8")).toBe(template("nreki-icono.svg"));
    });

    it("keeps the setup card's wordmark in its dark-scheme colors whatever the browser's preference", async () => {
        const ctrl = createSetupUiController({ texts: dialogTexts(false, undefined, "en-US"), locale: "en-US", check: async () => ({ status: "valid" }) });
        const page = await ctrl.dispatch({ method: "GET", pathname: "/", queryToken: ctrl.token });
        const uri = /<img class="wordmark" src="data:image\/svg\+xml;base64,([^"]+)"/.exec(page.body)?.[1];
        expect(uri).toBeDefined();
        const svg = Buffer.from(defined(uri), "base64").toString("utf8");
        // The card is always dark: the dark palette applies without asking prefers-color-scheme.
        expect(svg).not.toContain("prefers-color-scheme");
        expect(svg).toBe(template("nreki-logo.svg").replace("@media (prefers-color-scheme: dark)", "@media all"));
    });
});

// ─── F2 ─────────────────────────────────────────────────────────────

describe("F2: Cursor and Cline rules carry no lines that only hold for Claude Code", () => {
    const claudeOnly = (text: string): string[] => text.split(/\r?\n/).filter(line => /^Hook:|ToolSearch/.test(line));

    it("leaves Claude Code's own hook and ToolSearch lines out of the project rules", () => {
        const project = mkTmp("nreki-a1207-f2-");
        const home = mkTmp("nreki-a1207-f2-home-");
        fs.writeFileSync(path.join(project, "package.json"), "{}\n");
        runInit({ cwd: project, home, agent: "cursor", mcp: false });
        runInit({ cwd: project, home, agent: "cline", mcp: false });
        for (const rel of [path.join(".cursor", "rules", "nreki.mdc"), path.join(".clinerules", "nreki.md")]) {
            const text = fs.readFileSync(path.join(project, rel), "utf8");
            expect(text).toContain("# NREKI ACTIVE");
            expect(claudeOnly(text), rel).toEqual([]);
        }
        // Claude Code itself keeps the hook line. The ToolSearch line went away with alwaysLoad:
        // with the tools already loaded, Haiku still followed it and spent a request (A/B v4 smoke).
        expect(claudeOnly(template("CLAUDE.md"))).toHaveLength(1);
    });

    it("leaves them out of the global Cursor rule", () => {
        const home = mkTmp("nreki-a1207-f2-home-");
        registerGlobalAgent("cursor", { home, version: "14.0.0" });
        const text = fs.readFileSync(path.join(home, ".cursor", "rules", "nreki.mdc"), "utf8");
        expect(text).toContain("# NREKI ACTIVE");
        expect(claudeOnly(text)).toEqual([]);
    });
});