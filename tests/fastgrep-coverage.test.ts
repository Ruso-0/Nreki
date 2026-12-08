/**
 * fast_grep against the text a plain grep sees (2026-12-07).
 *
 * Both modes read the physical lines of the indexed files and of the project's text
 * files (search/text-files.ts, tested in fastgrep-text-files.test.ts). Literal mode
 * used to read only the code of the indexed declarations. An answer with no hit
 * used to say "0 matches means absent from indexed files" after listing all 27
 * extensions: false for text beside a declaration on its line, and ~100 tokens.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { NrekiEngine } from "../src/engine.js";
import { handleFastGrep, handlePrepareRefactor, handleReferences, handleSearch } from "../src/handlers/navigate.js";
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

/** Indexed before the first query: a first query that indexes past the 2.35 s navigation
 *  budget (eleven grammars on a busy machine) answers from partial disk evidence instead. */
async function indexedDeps(files: Record<string, string>): Promise<{ deps: RouterDependencies; root: string; engine: NrekiEngine }> {
    const root = project(files);
    const deps = depsFor(root);
    const engine = deps.engine as unknown as NrekiEngine;
    await engine.ensureIndexed();
    return { deps, root, engine };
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
    "assets/logo.png": "PNG",
};

describe("fast_grep with no hit says only what it searched", () => {
    it("literal: the indexed and text files it read, what it did not read, no extension list, and no claim of absence", async () => {
        const deps = depsFor(project(FILES));
        const text = await grep(deps, "NOWHERE_TOKEN");
        expect(text).toContain('No matches found for substring: "NOWHERE_TOKEN"');
        expect(text).toContain("Searched 2 indexed code files and 2 text files.");
        // Literal mode reads whole lines: it does not send the agent to regex:true.
        expect(text).not.toContain("beside a declaration");
        expect(text).not.toContain("regex:true");
        expect(text).toContain("Not searched: other file types");
        expect(text).not.toMatch(/absent/i);
        expect(text).not.toContain(".kts"); // the 27 indexed extensions are no longer printed
        expect(estimateTokens(text)).toBeLessThan(85);
    });

    it("regex: reads whole lines already, so it does not suggest regex:true", async () => {
        const deps = depsFor(project(FILES));
        const text = await grep(deps, "NOWHERE_\\d+", { regex: true });
        expect(text).toContain('No matches found for regex: "NOWHERE_\\d+"');
        expect(text).toContain("Searched 2 indexed code files and 2 text files.");
        expect(text).not.toContain("beside a declaration");
        expect(text).not.toContain("regex:true");
        expect(text).not.toMatch(/absent/i);
    });

    it("a path counts the files under it, not the whole project", async () => {
        const deps = depsFor(project(FILES));
        const text = await grep(deps, "NOWHERE_TOKEN", { path: "src" });
        expect(text).toContain('in "src"');
        expect(text).toContain("Searched 1 indexed code file and 0 text files.");
    });

    it("a path with no indexed file is searched as text, and one with nothing fast_grep reads says so", async () => {
        const deps = depsFor(project(FILES));
        expect(await grep(deps, "SHARED_TOKEN", { path: "README.md" })).toContain("README.md :: <text> (L1)");
        const docs = await grep(deps, "SHARED_TOKEN", { path: "docs" });
        expect(docs).toContain('in "docs"');
        expect(docs).toContain("Searched 0 indexed code files and 1 text file.");
        const assets = await grep(deps, "SHARED_TOKEN", { path: "assets" });
        expect(assets).toContain('Nothing searched in "assets"');
        expect(assets).not.toMatch(/absent/i);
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
        expect(text).toContain("Searched 1 indexed code file and 0 text files; 1 skipped");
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
        // Literal mode reads the same files (its text of gone.ts was never kept): the same count.
        const literal = await grep(deps, "export const", { group_by: "count" });
        expect(literal).not.toContain("(complete)");
        expect(literal).toContain("Total over the files read: 1 occurrence(s)");
        expect(literal).toContain("1 file(s) skipped");
    });

    // Literal mode answered a file it could not read from the file's indexed chunks: text the
    // path no longer holds, under a grouped total still called complete.
    it("literal mode does not answer from the indexed chunks of a file it cannot read now", async (ctx) => {
        const root = project({ "src/a.ts": "export const a = \"INDEXED_ONLY_3131\";\n", "lib/b.ts": "export const b = 1;\n" });
        const away = outside({ "a.ts": "export const a = \"OUTSIDE_SECRET_3132\";\n" });
        const deps = depsFor(root);
        // Indexes the project; a regex search keeps no text in RAM.
        expect(await grep(deps, "INDEXED_ONLY_\\d+", { regex: true })).toContain("src/a.ts");
        fs.renameSync(path.join(root, "src"), path.join(root, "src-old"));
        try {
            fs.symlinkSync(away, path.join(root, "src"), process.platform === "win32" ? "junction" : "dir");
        } catch (err) {
            if ((err as NodeJS.ErrnoException).code === "EPERM") { ctx.skip("cannot create a link here"); return; }
            throw err;
        }
        cleanups.push(() => { try { fs.unlinkSync(path.join(root, "src")); } catch { fs.rmdirSync(path.join(root, "src")); } });
        const old = await grep(deps, "INDEXED_ONLY_3131");
        expect(old).toContain("No matches found");
        expect(old).toContain("Searched 1 indexed code file and 0 text files; 1 skipped");
        expect(await grep(deps, "OUTSIDE_SECRET_3132")).toContain("No matches found");
        const counted = await grep(deps, "export const", { group_by: "count" });
        expect(counted).toContain("Total over the files read: 1 occurrence(s) on 1 line(s) across 1 file(s)");
        expect(counted).not.toContain("(complete)");
    });
});

// 14.1: literal fast_grep reads the files' physical text, as regex does, and uses the indexed
// declarations only to name the symbol of each line. Text beside a declaration on its line (a
// trailing comment, the name a C typedef gives, a macro before a function) used to be lost.
describe("literal fast_grep reads whole physical lines", () => {
    const LANGS: Record<string, string> = {
        "src/a.ts": "export const MAX_WAIT = 2500; // [T-TS]\nconst AAAAA = 1; const BBBBB = 2; // END_MARKER\nexport function used(): number { return MAX_WAIT + AAAAA + BBBBB; }\n",
        "src/b.tsx": "export const Button = () => <b>x</b>; // [T-TSX]\n",
        "src/c.py": "def f(): return 1  # [T-PY]\n",
        "src/d.rs": "pub const MAX_WAIT: u32 = 2500; // [T-RS]\n",
        "src/e.go": "package main\n\nfunc f() int { return 1 } // [T-GO]\n",
        "src/f.css": ".btn { color: red; } /* [T-CSS] */\n",
        "src/g.json": "{ \"name\": \"x\", \"version\": \"1.0\" }\n",
        "src/h.java": "class A { int x = 1; } // [T-JAVA]\n",
        "src/i.kt": "fun f() = 1 // [T-KT]\n",
        "src/j.c": "int f(void) { return 1; } // [T-C]\ntypedef struct _ts ThreadStateT; // [T-C-TYPEDEF]\n",
        "src/k.cpp": "int g() { return 1; } // [T-CPP]\n",
    };

    it("finds a trailing comment after a one-line declaration in every indexed language, on its line", async () => {
        const { deps } = await indexedDeps(LANGS);
        const where: Record<string, string> = {
            "[T-TS]": "src/a.ts", "[T-TSX]": "src/b.tsx", "[T-PY]": "src/c.py", "[T-RS]": "src/d.rs", "[T-GO]": "src/e.go",
            "[T-CSS]": "src/f.css", "[T-JAVA]": "src/h.java", "[T-KT]": "src/i.kt", "[T-C]": "src/j.c", "[T-CPP]": "src/k.cpp",
        };
        const line: Record<string, number> = { "[T-GO]": 3 };
        for (const [marker, file] of Object.entries(where)) {
            const text = await grep(deps, marker);
            expect(text, marker).toContain("Found 1 match(es)");
            expect(text, marker).toMatch(new RegExp(`${file.replace(/[.]/g, "\\.")} :: \\S+ \\(L${line[marker] ?? 1}\\)`));
        }
        expect(await grep(deps, "[T-C-TYPEDEF]")).toMatch(/src\/j\.c :: \S+ \(L2\)/);
        // JSON: text beside a key on its line.
        expect(await grep(deps, "\"1.0\" }")).toMatch(/src\/g\.json :: \S+ \(L1\)/);
    });

    it("finds text running across two declarations, and still counts every line once", async () => {
        const { deps } = await indexedDeps(LANGS);
        expect(await grep(deps, "END_MARKER")).toContain("src/a.ts :: <top-level> (L2)");
        expect(await grep(deps, "1; const BBBBB")).toContain("src/a.ts :: <top-level> (L2)");
        const one = await grep(deps, "BBBBB");
        expect(one).toContain("src/a.ts :: BBBBB (L2)");
        expect(one).toContain("Found 2 match(es)"); // L2 and L3
        expect(await grep(deps, "BBBBB", { group_by: "count" })).toContain("Exact total: 2 occurrence(s) on 2 line(s) across 1 file(s) (complete)");
        expect(await grep(deps, "BBBBB", { group_by: "file" })).toContain("src/a.ts: 2 occurrence(s) (2 line(s))");
    });

    it("literal and regex modes report the same lines", async () => {
        const { deps } = await indexedDeps(LANGS);
        const lines = (t: string) => [...t.matchAll(/(\S+) :: \S+ \(L(\d+)\)/g)].map(m => `${m[1]}:${m[2]}`).sort();
        for (const q of ["[T-", "BBBBB", "return 1", "MAX_WAIT", "1; const", "\"version\""]) {
            const literal = lines(await grep(deps, q));
            const regex = lines(await grep(deps, q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), { regex: true }));
            expect(literal.length, q).toBeGreaterThan(0);
            expect(literal, q).toEqual(regex);
        }
    });

    it("previews the whole physical line under the symbol it names", async () => {
        const { deps } = await indexedDeps({ "src/two.ts": "export const ALPHA = 1; export const BETA = 2; // NOTE_PREVIEW\n" });
        // The line goes to the smallest named chunk with a match on it (the handler's rule since
        // before 14.1); the preview is the physical line, no longer that chunk's part of it.
        const text = await grep(deps, "export const");
        expect(text).toMatch(/src\/two\.ts :: (ALPHA|BETA) \(L1\): export const ALPHA = 1; export const BETA = 2; \/\/ NOTE_PREVIEW/);
        expect(text).toContain("Found 1 match(es)");
        expect(await grep(deps, "export const", { group_by: "count" })).toContain("Exact total: 2 occurrence(s) on 1 line(s) across 1 file(s)");
    });

    it("applies limit to hits exactly, and one file's matches do not crowd out another file", async () => {
        const many = Array.from({ length: 220 }, (_, i) => `export const v${i} = ${i}; // [LIMIT-NOTE]`).join("\n") + "\n";
        const { deps, engine } = await indexedDeps({ "src/first.ts": many, "src/second.ts": "export const w = 1; // [LIMIT-NOTE]\n" });
        expect(await engine.fastGrep("[LIMIT-NOTE]", 1)).toHaveLength(1);
        const text = await grep(deps, "[LIMIT-NOTE]");
        expect(text).toContain("src/second.ts");
        expect(await grep(deps, "[LIMIT-NOTE]", { group_by: "count" })).toContain("Exact total: 221 occurrence(s) on 221 line(s) across 2 file(s) (complete)");
    });

    it("finds the new text and forgets the old after a file is edited and reindexed", async () => {
        const { deps, root, engine } = await indexedDeps({ "src/note.ts": "export const note = 1; // OLD_NOTE\n", "src/other.ts": "export const other = 2;\n" });
        expect(await grep(deps, "OLD_NOTE")).toContain("src/note.ts");
        fs.writeFileSync(path.join(root, "src", "note.ts"), "export const note = 1; // NEW_NOTE\n");
        await engine.indexFile(path.join(root, "src", "note.ts"));
        expect(await grep(deps, "NEW_NOTE")).toContain("src/note.ts");
        expect(await grep(deps, "OLD_NOTE")).toContain("No matches found");
    });

    it("drops a text read before an edit when the read ends after it", async () => {
        const { deps, root, engine } = await indexedDeps({ "src/note.ts": "export const note = 1; // OLD_NOTE\n" });
        const file = path.join(root, "src", "note.ts");
        // note.ts is read (old text in hand) but its handle does not close until the file has
        // been edited and reindexed: the read ends after the edit.
        const open = fs.promises.open.bind(fs.promises);
        let release!: () => void;
        const gate = new Promise<void>(resolve => { release = resolve; });
        let held = false;
        const spy = vi.spyOn(fs.promises, "open").mockImplementation(async (...args: Parameters<typeof fs.promises.open>) => {
            const handle = await open(...args);
            if (!held && path.resolve(String(args[0])) === path.resolve(file)) {
                const close = handle.close.bind(handle);
                handle.close = async () => { held = true; await gate; return close(); };
            }
            return handle;
        });
        try {
            const pending = grep(deps, "_NOTE");
            await vi.waitFor(() => expect(held).toBe(true));
            fs.writeFileSync(file, "export const note = 1; // NEW_NOTE\n");
            await engine.indexFile(file);
            release();
            await pending;
        } finally {
            spy.mockRestore();
        }
        expect(await grep(deps, "NEW_NOTE")).toContain("src/note.ts");
        expect(await grep(deps, "OLD_NOTE")).toContain("No matches found");
    });

    // references picked its candidate files from the identifiers of the indexed declarations
    // and, once that found any, read no other file: a macro before C declarations in a header
    // (outside every declaration) left the header out (audit 2026-12-07).
    it("references finds a use beside a declaration, outside every indexed chunk", async () => {
        const { deps } = await indexedDeps({
            "include/api.h": "PyAPI_FUNC(int) PyFoo(void);\nPyAPI_FUNC(long) PyBar(int x);\n",
            "src/impl.c": "int probe(void) { return sizeof(PyAPI_FUNC); }\n",
        });
        const text = textOf(await handleReferences({ action: "references", symbol: "PyAPI_FUNC" }, deps));
        expect(text).toContain("impl.c");
        expect(text).toContain("api.h");
        // prepare_refactor chose its files the same way: a rename would have missed the header.
        const sites = textOf(await handlePrepareRefactor({ action: "prepare_refactor", symbol: "PyAPI_FUNC" }, deps));
        expect(sites).toContain("impl.c");
        expect(sites).toContain("api.h");
    });

    it("keeps the text it read until the file's chunks change, as the index keeps them", async () => {
        const { deps, root } = await indexedDeps({ "src/kept.ts": "export const kept = 1; // KEPT_MARK\n", "src/b.ts": "export const b = 2;\n" });
        expect(await grep(deps, "export const")).toContain("src/kept.ts");
        fs.rmSync(path.join(root, "src", "kept.ts"));
        // The watcher reindexes the deletion and the text goes with the chunks; until then
        // literal mode answers from the text it read, as the index answers from its chunks.
        expect(await grep(deps, "kept = 1")).toContain("src/kept.ts");
    });
});
