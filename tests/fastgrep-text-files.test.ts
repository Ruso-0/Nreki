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
import { handleContext } from "../src/handlers/context-pack.js";
import { RegexExecutionTimeout } from "../src/utils/regex-worker.js";
import { handleFastGrep, handlePrepareRefactor, handleReferences } from "../src/handlers/navigate.js";
import { estimateTokens } from "../src/utils/token-estimator.js";
import type { NavigateParams, RouterDependencies } from "../src/router.js";
import { partsOf } from "./router-parts.js";

const cleanups: Array<() => void> = [];
const engines: NrekiEngine[] = [];
afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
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

describe("totals beyond the preview", () => {
    it("counts each physical line once across chunks, files, filters and alternatives", async () => {
        const { deps } = await indexedDeps({
            "src/a.ts": "export const a = 'needle needle';\nexport const b = 'needle';\nexport const c = 'other';\n",
            "src/b.ts": "export const d = 'NEEDLE';\nexport const e = 'needle other';\n",
            "src/z.md": "needle\nneedle\n",
            "outside.ts": "export const ignored = 'needle';\n",
        });
        const options = { path: "src", limit: 1 };
        for (const regex of [false, true]) {
            const text = await grep(deps, regex ? "nee[d]le" : "needle", { ...options, regex });
            expect(text).toContain("Found 5 match(es)");
            expect(text).toContain("src/z.md (2)");
            expect(text).toContain("4 more match(es)");
            expect(await grep(deps, "needle", { ...options, regex, glob: "**/*.ts", ignore_case: true })).toContain("Found 4 match(es)");
        }
        expect(await grep(deps, "needle|other", options)).toContain("Found 6 match(es)");
    });

    it("counts a quoted keyword in context even after 400 chunks", async () => {
        const code = Array.from({ length: 420 }, (_, i) => `export function f${i}() { return ${i}; }\n`).join("");
        const { deps } = await indexedDeps({ "src/many.ts": code });
        const text = textOf(await handleContext({ action: "context", query: 'cambia el texto "return" por "otro" en toda la app' }, deps));
        expect(text).toContain('"return" (any case): 420 line(s) in 1 file(s)');
        expect(text).not.toContain("lists every line");
        expect(await grep(deps, "return")).toContain("Found 420 match(es)");
    });

    it("includes declarations and documentation in the same scope as fast_grep", async () => {
        const { deps } = await indexedDeps({
            "src/lib.ts": "export const ticket = 'Awaitable';\n",
            "src/lib.d.ts": "export type Awaitable = string;\n",
            "src/help.md": "an awaitable\n",
            "outside.md": "Awaitable\n",
        });
        const text = textOf(await handleContext({ action: "context", path: "src", query: 'rename "Awaitable"' }, deps));
        expect(text).toContain('"Awaitable" (any case): 3 line(s) in 3 file(s)');
    });

    it("keeps literal totals when the context budget cannot fit the locations", async () => {
        const code = Array.from({ length: 110 }, (_, i) => `    const refCount${i} = ${i};\n`).join("");
        const { deps } = await indexedDeps({ "src/many.ts": `export function measure() {\n${code}}\n` });
        const text = textOf(await handleContext({ action: "context", query: 'cambia el texto "refCount" por "otro" en toda la app', token_budget: 300 }, deps));
        expect(text).toContain('"refCount" (any case): 110 line(s) in 1 file(s)');
        expect(estimateTokens(text)).toBeLessThanOrEqual(300);
    });

    it("gives only a lower bound if the worker reaches its deadline", async () => {
        const { engine, deps } = await indexedDeps({ "file.ts": "export const x = 1;\n" });
        vi.spyOn(engine, "fastGrep").mockRejectedValueOnce(new RegexExecutionTimeout());
        const text = await grep(deps, "x+", { regex: true });
        expect(text).toContain("at least 0 match(es)");
        expect(text).toContain("timeout");
    });

    it("keeps the completed batches when the next regex batch times out", async () => {
        const { engine, deps } = await indexedDeps({ "file.ts": "export const token = 1;\n" });
        vi.spyOn(engine, "fastGrep").mockImplementationOnce(async (_query, _limit, opts) => {
            if (opts?.tally) opts.tally.interrupted = new RegexExecutionTimeout().message;
            return [{ path: path.join(engine.getProjectRoot(), "file.ts"), raw_code: "token token", start_line: 1,
                symbol_name: "token", regex_matches: [{ at: 0, len: 5 }, { at: 6, len: 5 }] }];
        });
        const text = await grep(deps, "token", { regex: true });
        expect(text).toContain("Found at least 1 match(es)");
        expect(text).toContain("timeout");
        expect(text).not.toContain("Found 1");
    });

    it("names all the files in a repeated line even beyond the fortieth", async () => {
        const { deps } = await indexedDeps(Object.fromEntries(Array.from({ length: 44 }, (_, i) => [`f${i}.md`, "ManyFiles\n"])));
        const text = await grep(deps, "ManyFiles");
        expect(text).toContain("Found 44 match(es)");
        expect(text.match(/f\d+\.md L1/g)).toHaveLength(44);
    });

    it("counts the files of a large project without naming each one", async () => {
        const { deps } = await indexedDeps({
            ...Object.fromEntries(Array.from({ length: 260 }, (_, i) => [`src/f${i}.ts`, `export const needle${i} = ${i};\n`])),
            ...Object.fromEntries(Array.from({ length: 130 }, (_, i) => [`docs/p${i}.md`, "Same line\n"])),
        });
        const rest = (text: string) => text.match(/src\/f\d+\.ts \(1\)/g);
        const short = await grep(deps, "needle", { limit: 5 });
        expect(short).toContain("Found 260 match(es)");
        expect(short).toContain("255 more match(es)");
        expect(rest(short)).toHaveLength(10);
        expect(short).toContain(", +245 more files");
        const full = await grep(deps, "needle");
        expect(full).toContain("Found 260 match(es)");
        expect(full).toContain("140 more match(es)");
        expect(rest(full)).toHaveLength(40);
        expect(full).toContain(", +100 more files");
        const same = await grep(deps, "Same line");
        expect(same).toContain("Found 130 match(es)");
        expect(same.match(/docs\/p\d+\.md L1/g)).toHaveLength(100);
        expect(same).toContain("; +30 more files");
    });
});

describe("compact fast_grep", () => {
    it("retains every line past the text limit and disambiguates numeric file names", async () => {
        const { deps } = await indexedDeps({
            "3.md": "anchor\nanchor\n", "other.md": "anchor\n",
            "src/a.ts": "export function pick() { return 'anchor'; }\nexport const b = 'anchor';\n",
        });
        const normal = await grep(deps, "anchor", { limit: 1 });
        const count = await grep(deps, "anchor", { group_by: "count" });
        vi.stubEnv("NREKI_EXP_GREP_COMPACT", "1");
        const output = await grep(deps, "anchor", { limit: 1 });
        expect(output).not.toContain("Found ");
        expect(output).toContain("src/a.ts\n");
        expect(output).toContain("more lines:\n");
        expect(output).toContain("./3.md 1,2");
        expect(output).toContain("other.md 1");
        expect(output).toContain("src/a.ts 2");
        const folded = await grep(deps, "ANCHOR", { limit: 1 });
        expect(folded).toContain("No exact-case match");
        expect(folded).toContain("other.md 1");
        expect(folded).toContain("./3.md 1,2");
        expect(await grep(deps, "anchor", { group_by: "count" })).toBe(count);
        vi.stubEnv("NREKI_EXP_GREP_COMPACT", "0");
        expect(await grep(deps, "anchor", { limit: 1 })).toBe(normal);
    });

    it("redacts every occurrence before sharing a repeated preview, including neighbours", async () => {
        const secret = "not-a-real-credential-98452";
        const file = `port: 8012\npassword: ${secret}\nmode: debug\n`;
        const { deps } = await indexedDeps({ "a/config.yml": file, "b/config.yml": file, "c/config.yml": file });
        vi.stubEnv("NREKI_EXP_GREP_COMPACT", "1");
        const password = await grep(deps, "password");
        expect(password).not.toContain(secret);
        expect(password.match(/password: <redacted>/g)).toHaveLength(1);
        expect(password).toContain("= password: <redacted>");
        for (const name of ["a", "b", "c"]) expect(password).toContain(name + "/config.yml 2");
        const near = await grep(deps, "port", { context_lines: 1, glob: "b/*.yml" });
        expect(near).toContain("L2 | password: <redacted>");
        expect(near).not.toContain(secret);
    });

    it("keeps symbol spans, regular expressions and multiline locations", async () => {
        const { deps } = await indexedDeps({ "src/range.ts": "export function first() {\n  return 123;\n}\n" });
        vi.stubEnv("NREKI_EXP_GREP_COMPACT", "1");
        const text = await grep(deps, "retur[n]", { regex: true, symbol_ranges: true });
        expect(text).toContain("2 return 123; [L1-L3]");
        expect(await grep(deps, "first() {\n  return")).toContain("1 [match spans multiple lines]");
    });
});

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
