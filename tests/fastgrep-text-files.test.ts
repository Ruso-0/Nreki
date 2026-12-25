/**
 * fast_grep over the project's text files NREKI does not index (14.0).
 *
 * fast_grep searched the indexed code only, and an agent fell back to its own grep for the
 * project's documentation, configuration and scripts. Those files are now searched as plain text,
 * through the same read gate and the same exclusions as the index (.gitignore, build and
 * dependency folders, lockfiles, sensitive paths, binary files, files over 500 KB), and listed
 * after the code. Nothing of them is parsed, stored in .nreki.db or sent to Voyage.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { NrekiEngine } from "../src/engine.js";
import { handleFastGrep, handlePrepareRefactor, handleReferences } from "../src/handlers/navigate.js";
import { estimateTokens } from "../src/utils/token-estimator.js";
import type { NavigateParams, RouterDependencies } from "../src/router.js";
import { partsOf } from "./router-parts.js";

const cleanups: Array<() => void> = [];
const engines: NrekiEngine[] = [];
afterEach(() => {
    vi.restoreAllMocks();
    for (let engine = engines.pop(); engine; engine = engines.pop()) { try { engine.shutdown(); } catch { /* closed */ } }
    for (let clean = cleanups.pop(); clean; clean = cleanups.pop()) clean();
});

async function indexedDeps(files: Record<string, string | Buffer>): Promise<{ deps: RouterDependencies; root: string; engine: NrekiEngine }> {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-text-files-"));
    cleanups.push(() => { try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* Windows lock */ } });
    for (const [rel, content] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
        fs.writeFileSync(path.join(root, rel), content);
    }
    const engine = new NrekiEngine({ dbPath: path.join(root, ".nreki.db"), watchPaths: [root] });
    engines.push(engine);
    await engine.ensureIndexed();
    return { deps: partsOf(engine), root, engine };
}

const textOf = (res: { content: Array<{ text?: string }> }) => res.content.map(c => c.text ?? "").join("\n");
const grep = async (deps: RouterDependencies, query: string, extra: Partial<NavigateParams> = {}) =>
    textOf(await handleFastGrep({ action: "fast_grep", query, ...extra }, deps));
const escape = (q: string) => q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const lines = (t: string) => [...t.matchAll(/(\S+) :: \S+ \(L(\d+)\)/g)].map(m => `${m[1]}:${m[2]}`).sort();

const FILES: Record<string, string | Buffer> = {
    "src/app.ts": "export const SHARED_WORD = 1; // in code\nexport function app(): number { return SHARED_WORD; }\n",
    "README.md": "# Project\nSHARED_WORD is documented here.\nREADME_ONLY_TOKEN appears in the docs.\n",
    "docs/guide.md": "Guide line with DOCS_TOKEN_42.\n",
    "types/api.d.ts": "export declare function dtsOnly(DTS_TOKEN_7: string): void;\n",
    "templates/setup.ps1": "Write-Host 'PS1_TOKEN_9'\n",
    // Windows PowerShell 5.1 saves UTF-16 LE with a BOM.
    "templates/utf16.ps1": Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("Write-Host 'UTF16_TOKEN_4'\r\n", "utf16le")]),
    "Cargo.toml": "[package]\nname = \"toml_token_5\"\n",
    ".github/workflows/ci.yml": "name: CI\non: [push]\njobs: { test: { runs-on: CI_TOKEN_3 } }\n",
    ".github/scripts/check.js": "console.log('GH_JS_TOKEN_8');\n",
    ".vscode/settings.json": "{ \"editor.rulers\": [\"VSCODE_SETTINGS_TOKEN\"] }\n",
    ".gitignore": "ignored/\n",
    // Never read.
    ".env": "SECRET_ENV_TOKEN=1\n",
    ".mcp.json": "{ \"x\": \"SECRET_MCP_TOKEN\" }\n",
    ".claude/settings.json": "{ \"x\": \"SECRET_CLAUDE_TOKEN\" }\n",
    ".vscode/tasks.json": "{ \"x\": \"SECRET_TASKS_TOKEN\" }\n",
    "package-lock.json": "{ \"x\": \"SECRET_LOCK_TOKEN\" }\n",
    "pnpm-lock.yaml": "x: SECRET_PNPM_TOKEN\n",
    "ignored/notes.md": "SECRET_IGNORED_TOKEN\n",
    ".nreki/notes.md": "SECRET_NREKI_TOKEN\n",
    "node_modules/pkg/readme.md": "SECRET_NODE_MODULES_TOKEN\n",
    "dist/out.md": "SECRET_DIST_TOKEN\n",
    "docs/blob.txt": Buffer.from("\0\0BIN\0 SECRET_BINARY_TOKEN\n"),
    "docs/big.md": "SECRET_BIG_TOKEN\n" + "x".repeat(600_000),
};

const FOUND: Record<string, string> = {
    README_ONLY_TOKEN: "README.md", DOCS_TOKEN_42: "docs/guide.md", DTS_TOKEN_7: "types/api.d.ts",
    PS1_TOKEN_9: "templates/setup.ps1", UTF16_TOKEN_4: "templates/utf16.ps1", toml_token_5: "Cargo.toml",
    CI_TOKEN_3: ".github/workflows/ci.yml", GH_JS_TOKEN_8: ".github/scripts/check.js",
    VSCODE_SETTINGS_TOKEN: ".vscode/settings.json",
};

describe("fast_grep searches the project's text files NREKI does not index", () => {
    it("finds text in docs, configs, scripts, .d.ts and project dot-folders, on the same lines in both modes", async () => {
        const { deps } = await indexedDeps(FILES);
        for (const [token, file] of Object.entries(FOUND)) {
            const literal = await grep(deps, token);
            expect(literal, token).toContain(`${file} :: <text> (L`);
            expect(lines(await grep(deps, escape(token), { regex: true })), token).toEqual(lines(literal));
        }
        expect(await grep(deps, "SHARED_WORD is documented")).toContain("README.md :: <text> (L2): SHARED_WORD is documented here.");
    });

    it("searches a path that holds only text files: one file, a folder, a project dot-folder", async () => {
        const { deps } = await indexedDeps(FILES);
        expect(await grep(deps, "README_ONLY_TOKEN", { path: "README.md" })).toContain("README.md :: <text> (L3)");
        expect(await grep(deps, "DOCS_TOKEN_42", { path: "docs" })).toContain("docs/guide.md :: <text> (L1)");
        expect(await grep(deps, "CI_TOKEN_\\d", { path: ".github", regex: true })).toContain(".github/workflows/ci.yml :: <text> (L3)");
        // A text file outside the path stays out.
        expect(await grep(deps, "README_ONLY_TOKEN", { path: "docs" })).toContain("No matches found");
    });

    it("never reads sensitive, ignored, generated, lockfile, binary or oversized files", async () => {
        const { deps } = await indexedDeps(FILES);
        for (const token of ["SECRET_ENV_TOKEN", "SECRET_MCP_TOKEN", "SECRET_CLAUDE_TOKEN", "SECRET_TASKS_TOKEN", "SECRET_LOCK_TOKEN",
            "SECRET_PNPM_TOKEN", "SECRET_IGNORED_TOKEN", "SECRET_NREKI_TOKEN", "SECRET_NODE_MODULES_TOKEN", "SECRET_DIST_TOKEN",
            "SECRET_BINARY_TOKEN", "SECRET_BIG_TOKEN"]) {
            expect(await grep(deps, token), token).toContain("No matches found");
            expect(await grep(deps, escape(token), { regex: true }), token).toContain("No matches found");
        }
        // Left out by policy, not skipped: a grouped total over the rest stays complete.
        expect(await grep(deps, "TOKEN", { group_by: "count" })).toContain("(complete)");
    });

    it("lists code before text files, and counts the text files apart from AST symbols", async () => {
        const { deps } = await indexedDeps(FILES);
        const text = await grep(deps, "SHARED_WORD");
        expect(text.indexOf("src/app.ts ::")).toBeGreaterThan(-1);
        expect(text.indexOf("src/app.ts ::")).toBeLessThan(text.indexOf("README.md ::"));
        expect(text).toContain("Found 3 match(es) within 2 AST symbol(s) and 1 text file(s).");
        expect(await grep(deps, "SHARED_WORD", { group_by: "count" }))
            .toContain("Exact total: 3 occurrence(s) on 3 line(s) across 2 file(s) (complete)");
        const regex = await grep(deps, "SHARED_\\w+", { regex: true });
        expect(regex.indexOf("src/app.ts ::")).toBeLessThan(regex.indexOf("README.md ::"));
    });

    it("says what it searched when nothing matches, in under 85 tokens", async () => {
        const { deps } = await indexedDeps(FILES);
        const text = await grep(deps, "NOWHERE_TOKEN_0");
        expect(text).toContain("Searched 1 indexed code file and 10 text files.");
        expect(text).not.toMatch(/absent/i);
        expect(estimateTokens(text)).toBeLessThan(85);
        const scoped = await grep(deps, "NOWHERE_TOKEN_0", { path: "package-lock.json" });
        expect(scoped).toContain("Nothing searched in \"package-lock.json\"");
        expect(estimateTokens(scoped)).toBeLessThan(85);
    });

    it("keeps references and prepare_refactor to the indexed code", async () => {
        const { deps } = await indexedDeps(FILES);
        const refs = textOf(await handleReferences({ action: "references", symbol: "SHARED_WORD" }, deps));
        expect(refs).toContain("app.ts");
        expect(refs).not.toContain("README.md");
        const sites = textOf(await handlePrepareRefactor({ action: "prepare_refactor", symbol: "SHARED_WORD" }, deps));
        expect(sites).toContain("src/app.ts");
        expect(sites).not.toContain("README.md");
    });
});

describe("text files with the watcher running", () => {
    it("are kept between searches, and the watcher's events keep them current", async () => {
        const { deps, root, engine } = await indexedDeps({ "src/a.ts": "export const a = 1;\n", "README.md": "LIVE_OLD_TOKEN\n", "docs/keep.md": "keep\n" });
        await engine.startWatcher();
        expect(await grep(deps, "LIVE_OLD_TOKEN")).toContain("README.md :: <text> (L1)");
        // A second search walks no folder and opens no file: the list and the texts are kept.
        const readdir = vi.spyOn(fs.promises, "readdir");
        const open = vi.spyOn(fs.promises, "open");
        expect(await grep(deps, "LIVE_OLD_TOKEN")).toContain("README.md :: <text> (L1)");
        expect(readdir).not.toHaveBeenCalled();
        expect(open).not.toHaveBeenCalled();
        vi.restoreAllMocks();

        fs.writeFileSync(path.join(root, "README.md"), "LIVE_NEW_TOKEN\n");
        await vi.waitFor(async () => expect(await grep(deps, "LIVE_NEW_TOKEN")).toContain("README.md :: <text> (L1)"), { timeout: 10_000, interval: 100 });
        expect(await grep(deps, "LIVE_OLD_TOKEN")).toContain("No matches found");

        fs.writeFileSync(path.join(root, "docs", "added.md"), "LIVE_ADDED_TOKEN\n");
        await vi.waitFor(async () => expect(await grep(deps, "LIVE_ADDED_TOKEN")).toContain("docs/added.md :: <text> (L1)"), { timeout: 10_000, interval: 100 });
        fs.rmSync(path.join(root, "docs", "added.md"));
        await vi.waitFor(async () => expect(await grep(deps, "LIVE_ADDED_TOKEN")).toContain("No matches found"), { timeout: 10_000, interval: 100 });

        // A folder created with a text file inside is found too.
        fs.mkdirSync(path.join(root, "notes"));
        fs.writeFileSync(path.join(root, "notes", "n.md"), "LIVE_FOLDER_TOKEN\n");
        await vi.waitFor(async () => expect(await grep(deps, "LIVE_FOLDER_TOKEN")).toContain("notes/n.md :: <text> (L1)"), { timeout: 10_000, interval: 100 });
    }, 60_000);

    it("can be read ahead: the first search after that walks no folder and opens none of them", async () => {
        const { deps, engine } = await indexedDeps({ "src/a.ts": "export const a = 1;\n", "README.md": "AHEAD_TOKEN\n", "docs/guide.md": "guide\n" });
        await engine.startWatcher();
        await engine.loadTextFiles();
        const readdir = vi.spyOn(fs.promises, "readdir");
        const open = vi.spyOn(fs.promises, "open");
        expect(await grep(deps, "AHEAD_TOKEN")).toContain("README.md :: <text> (L1)");
        expect(readdir).not.toHaveBeenCalled();
        // The code is read once more under the index's rules, as in every first search.
        expect(open.mock.calls.map(([file]) => path.basename(String(file)))).toEqual(["a.ts"]);
    });

    it("are walked and read again for each search while no watcher runs", async () => {
        const { deps, root } = await indexedDeps({ "src/a.ts": "export const a = 1;\n", "README.md": "COLD_OLD_TOKEN\n" });
        expect(await grep(deps, "COLD_OLD_TOKEN")).toContain("README.md");
        fs.writeFileSync(path.join(root, "README.md"), "COLD_NEW_TOKEN\n");
        fs.writeFileSync(path.join(root, "added.md"), "COLD_ADDED_TOKEN\n");
        expect(await grep(deps, "COLD_NEW_TOKEN")).toContain("README.md");
        expect(await grep(deps, "COLD_OLD_TOKEN")).toContain("No matches found");
        expect(await grep(deps, "COLD_ADDED_TOKEN")).toContain("added.md");
    });
});
