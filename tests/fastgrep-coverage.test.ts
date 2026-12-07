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
import { handleFastGrep, handleSearch } from "../src/handlers/navigate.js";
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
