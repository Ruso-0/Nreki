/**
 * fast_grep against the text a plain grep sees (2026-12-07).
 *
 * Literal mode reads the code of the declarations NREKI indexed; regex mode reads
 * the physical lines of the indexed files. Neither reads files NREKI does not
 * index (.md, .yml, .d.ts, dot-folders, files over 500 KB). An answer with no hit
 * used to say "0 matches means absent from indexed files" after listing all 27
 * extensions: false for text beside a declaration on its line, and ~100 tokens.
 */
import { afterEach, describe, expect, it } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { NrekiEngine } from "../src/engine.js";
import { handleFastGrep, handleReferences, handleSearch } from "../src/handlers/navigate.js";
import { estimateTokens } from "../src/utils/token-estimator.js";
import type { NavigateParams, RouterDependencies } from "../src/router.js";

const cleanups: Array<() => void> = [];
const engines: NrekiEngine[] = [];
afterEach(() => {
    while (engines.length > 0) { try { engines.pop()!.shutdown(); } catch { /* closed */ } }
    while (cleanups.length > 0) cleanups.pop()!();
});

function project(files: Record<string, string>): string {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-grep-cover-"));
    cleanups.push(() => { try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* Windows lock */ } });
    for (const [rel, text] of Object.entries(files)) {
        const abs = path.join(root, rel);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, text);
    }
    return root;
}

function depsFor(root: string): RouterDependencies {
    const engine = new NrekiEngine({ dbPath: path.join(root, ".nreki.db"), watchPaths: [root] });
    engines.push(engine);
    return { engine } as unknown as RouterDependencies;
}

const textOf = (res: { content: Array<{ text?: string }> }) => res.content.map(c => c.text ?? "").join("\n");

async function grep(deps: RouterDependencies, query: string, extra: Partial<NavigateParams> = {}): Promise<string> {
    return textOf(await handleFastGrep({ action: "fast_grep", query, ...extra }, deps));
}

const FILES = {
    "src/a.ts": "const AAAAA = 1; const BBBBB = 2; // END_MARKER\nexport const shared = \"SHARED_TOKEN\";\n",
    "lib/b.py": "def b():\n    return 2\n",
    "README.md": "SHARED_TOKEN is documented here.\n",
    "docs/guide.md": "# Guide\n",
};

describe("fast_grep with no hit says only what it searched", () => {
    it("literal: the indexed files it read, what it did not read, no extension list, and no claim of absence", async () => {
        const deps = depsFor(project(FILES));
        const text = await grep(deps, "NOWHERE_TOKEN");
        expect(text).toContain('No matches found for substring: "NOWHERE_TOKEN"');
        expect(text).toContain("indexed code of 2 files");
        // What literal mode does not read: text beside a declaration (regex reads whole lines)...
        expect(text).toContain("beside a declaration");
        expect(text).toContain("regex:true");
        // ...and files NREKI does not index, which the agent's own grep can read.
        expect(text).toContain(".md");
        expect(text).toContain(".d.ts");
        expect(text).not.toMatch(/absent/i);
        expect(text).not.toContain(".kts"); // the 27 indexed extensions are no longer printed
        expect(estimateTokens(text)).toBeLessThan(85);
    });

    it("regex: reads whole lines already, so it does not suggest regex:true", async () => {
        const deps = depsFor(project(FILES));
        const text = await grep(deps, "NOWHERE_\\d+", { regex: true });
        expect(text).toContain('No matches found for regex: "NOWHERE_\\d+"');
        expect(text).toContain("indexed code of 2 files");
        expect(text).not.toContain("beside a declaration");
        expect(text).not.toContain("regex:true");
        expect(text).toContain(".md");
        expect(text).not.toMatch(/absent/i);
    });

    it("a path counts the indexed files under it, not the whole index", async () => {
        const deps = depsFor(project(FILES));
        const text = await grep(deps, "NOWHERE_TOKEN", { path: "src" });
        expect(text).toContain('in "src"');
        expect(text).toContain("indexed code of 1 file.");
    });

    it("a path with no indexed file says nothing was searched there", async () => {
        const deps = depsFor(project(FILES));
        for (const scope of ["README.md", "docs"]) {
            const text = await grep(deps, "SHARED_TOKEN", { path: scope });
            expect(text).toContain(`in "${scope}"`);
            expect(text).toContain(`NREKI indexes no file in "${scope}"`);
            expect(text).not.toContain("indexed code of");
            expect(text).not.toMatch(/absent/i);
        }
    });

    it("the search fallback no longer promises that 0 fast_grep hits means absent", async () => {
        const deps = depsFor(project(FILES));
        const text = textOf(await handleSearch({ action: "search", query: "qqzxv wwkjy" }, deps));
        expect(text).toContain("Fallback options");
        expect(text).not.toContain("0 = absent");
    });
});

// regex:true reads each indexed file again at query time. It opened the path the index
// stored with no check: a folder or file swapped for a link after indexing was followed out
// of the project, a file grown past 500 KB was read whole, and a file it could not read was
// dropped silently while the answer still counted it and called a grouped total complete.
describe("regex fast_grep reads a file only under the rules that admitted it", () => {
    function outside(files: Record<string, string>): string {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-grep-outside-"));
        cleanups.push(() => { try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* Windows lock */ } });
        for (const [rel, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, rel), text);
        return dir;
    }

    it("does not follow a folder swapped for a link to outside the project since indexing", async (ctx) => {
        const root = project({ "src/a.ts": "export const a = \"INSIDE_MARKER\";\n", "lib/b.ts": "export const b = 1;\n" });
        const away = outside({ "a.ts": "export const a = \"OUTSIDE_SECRET_7781\";\n" });
        const deps = depsFor(root);
        expect(await grep(deps, "INSIDE_MARK\\w+", { regex: true })).toContain("src/a.ts");
        fs.renameSync(path.join(root, "src"), path.join(root, "src-old"));
        try {
            fs.symlinkSync(away, path.join(root, "src"), process.platform === "win32" ? "junction" : "dir");
        } catch (err) {
            if ((err as NodeJS.ErrnoException).code === "EPERM") { ctx.skip("cannot create a link here"); return; }
            throw err;
        }
        // Remove the link itself before the project folder (cleanups run last-in first-out).
        cleanups.push(() => { try { fs.unlinkSync(path.join(root, "src")); } catch { fs.rmdirSync(path.join(root, "src")); } });
        const text = await grep(deps, "OUTSIDE_SECRET_\\d+", { regex: true });
        expect(text).not.toContain("OUTSIDE_SECRET_7781");
        expect(text).toContain("No matches found");
        expect(text).toContain("indexed code of 1 file");
        expect(text).toContain("1 skipped");
    });

    // references read its index candidates the same way, with readSource and no check.
    it("references does not follow a folder swapped for a link to outside the project since indexing", async (ctx) => {
        const root = project({ "src/use.ts": "import { target } from './def.js';\nexport const v = target();\n", "src/def.ts": "export function target(): number { return 1; }\n" });
        const away = outside({ "use.ts": "export const leaked = target(); // OUTSIDE_SECRET_9902\n", "def.ts": "export function target(): number { return 2; }\n" });
        const deps = depsFor(root);
        expect(textOf(await handleReferences({ action: "references", symbol: "target" }, deps))).toContain("use.ts");
        fs.renameSync(path.join(root, "src"), path.join(root, "src-old"));
        try {
            fs.symlinkSync(away, path.join(root, "src"), process.platform === "win32" ? "junction" : "dir");
        } catch (err) {
            if ((err as NodeJS.ErrnoException).code === "EPERM") { ctx.skip("cannot create a link here"); return; }
            throw err;
        }
        cleanups.push(() => { try { fs.unlinkSync(path.join(root, "src")); } catch { fs.rmdirSync(path.join(root, "src")); } });
        const text = textOf(await handleReferences({ action: "references", symbol: "target" }, deps));
        expect(text).not.toContain("OUTSIDE_SECRET_9902");
        expect(text).not.toContain("leaked");
    });

    it("does not follow a file swapped for a link to outside the project since indexing", async (ctx) => {
        const root = project({ "src/a.ts": "export const a = \"INSIDE_MARKER\";\n" });
        const away = outside({ "secret.ts": "export const s = \"OUTSIDE_SECRET_4410\";\n" });
        const deps = depsFor(root);
        expect(await grep(deps, "INSIDE_MARK\\w+", { regex: true })).toContain("src/a.ts");
        fs.rmSync(path.join(root, "src", "a.ts"));
        try {
            fs.symlinkSync(path.join(away, "secret.ts"), path.join(root, "src", "a.ts"), "file");
        } catch (err) {
            if ((err as NodeJS.ErrnoException).code === "EPERM") { ctx.skip("file symlinks need privileges here"); return; }
            throw err;
        }
        const text = await grep(deps, "OUTSIDE_SECRET_\\d+", { regex: true });
        expect(text).not.toContain("OUTSIDE_SECRET_4410");
        expect(text).toContain("1 skipped");
    });

    // A FIFO where a source file was blocked open() until something wrote to it: the search hung.
    it.skipIf(process.platform === "win32")("skips a FIFO put where an indexed file was, without hanging", async (ctx) => {
        const root = project({ "src/a.ts": "export const a = 1;\n", "src/pipe.ts": "export const pipe = 2;\n" });
        const deps = depsFor(root);
        expect(await grep(deps, "export const \\w+", { regex: true })).toContain("src/pipe.ts");
        fs.rmSync(path.join(root, "src", "pipe.ts"));
        const { spawnSync } = await import("child_process");
        if (spawnSync("mkfifo", [path.join(root, "src", "pipe.ts")]).status !== 0) { ctx.skip("mkfifo unavailable"); return; }
        const text = await grep(deps, "export const \\w+", { regex: true });
        expect(text).toContain("src/a.ts");
        expect(text).toContain("1 file(s) skipped");
    }, 15_000);

    it("skips a file grown past the 500 KB index limit since indexing, and says so", async () => {
        const root = project({ "src/a.ts": "export const a = 1;\n", "src/big.ts": "export const big = 1;\n" });
        const deps = depsFor(root);
        expect(await grep(deps, "export const \\w+", { regex: true })).toContain("src/big.ts");
        fs.writeFileSync(path.join(root, "src", "big.ts"), "export const big = \"BIG_MARKER_55\";\n" + "// pad\n".repeat(90_000));
        const text = await grep(deps, "BIG_MARKER_\\d+", { regex: true });
        expect(text).not.toContain("src/big.ts ::");
        expect(text).toContain("1 skipped");
    });

    it("counts a file deleted since indexing as skipped, and no longer calls a grouped total complete", async () => {
        const root = project({ "src/a.ts": "export const a = 1;\n", "src/gone.ts": "export const gone = 2;\n" });
        const deps = depsFor(root);
        expect(await grep(deps, "export const \\w+", { regex: true })).toContain("src/gone.ts");
        fs.rmSync(path.join(root, "src", "gone.ts"));
        const hits = await grep(deps, "export const \\w+", { regex: true });
        expect(hits).toContain("src/a.ts");
        expect(hits).toContain("1 file(s) skipped");
        const counted = await grep(deps, "export const \\w+", { regex: true, group_by: "count" });
        expect(counted).not.toContain("(complete)");
        expect(counted).toContain("1 file(s) skipped");
        // Nothing was skipped: the answer is the same as before.
        const literal = await grep(deps, "export const", { group_by: "count" });
        expect(literal).toContain("(complete)");
    });
});
