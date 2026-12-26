/**
 * One gate for reading indexed files again at query time (utils/safe-read.ts), 14.0.
 *
 * fast_grep, references and prepare_refactor read the files the index proposes. The gate checks
 * the folders on the way before it opens a file; a folder swapped for a link after those checks
 * was followed by the open itself, on every platform (O_NOFOLLOW guards the last name only, and
 * Windows compared the file with a path that went through the same link). prepare_refactor read
 * its candidates with no gate at all: past 500 KB, and blocked for ever on a FIFO. And a short
 * name (`x`, `id`) made every file that merely contains the letters a candidate to read and parse.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { NrekiEngine } from "../src/engine.js";
import { handlePrepareRefactor, handleReferences } from "../src/handlers/navigate.js";
import { readAdmittedSource } from "../src/utils/safe-read.js";
import type { RouterDependencies } from "../src/router.js";
import { codeOf } from "../src/utils/errors.js";
import { partsOf } from "./router-parts.js";

const cleanups: Array<() => void> = [];
const engines: NrekiEngine[] = [];
afterEach(() => {
    vi.restoreAllMocks();
    for (let engine = engines.pop(); engine; engine = engines.pop()) { try { engine.shutdown(); } catch { /* closed */ } }
    for (let clean = cleanups.pop(); clean; clean = cleanups.pop()) clean();
});

function dir(prefix: string, files: Record<string, string>): string {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    cleanups.push(() => { try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* Windows lock */ } });
    for (const [rel, text] of Object.entries(files)) {
        const abs = path.join(root, rel);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, text);
    }
    return root;
}

async function indexedDeps(files: Record<string, string>): Promise<{ deps: RouterDependencies; root: string; engine: NrekiEngine }> {
    const root = dir("nreki-read-gate-", files);
    const engine = new NrekiEngine({ dbPath: path.join(root, ".nreki.db"), watchPaths: [root] });
    engines.push(engine);
    await engine.ensureIndexed();
    return { deps: partsOf(engine), root, engine };
}

const textOf = (res: { content: Array<{ text?: string }> }) => res.content.map(c => c.text ?? "").join("\n");

/** Replaces `folder` with a link to `target` (a junction on Windows); false where links cannot be made. */
function swapForLink(folder: string, target: string): boolean {
    fs.renameSync(folder, folder + "-old");
    try {
        fs.symlinkSync(target, folder, process.platform === "win32" ? "junction" : "dir");
    } catch (err) {
        fs.renameSync(folder + "-old", folder);
        if (codeOf(err) === "EPERM") return false;
        throw err;
    }
    // Remove the link itself before its parent (cleanups run last-in first-out).
    cleanups.push(() => removeLink(folder));
    return true;
}

function removeLink(link: string): void {
    try { fs.unlinkSync(link); } catch { try { fs.rmdirSync(link); } catch { /* gone */ } }
}

describe("the gate checks the file it opened, not only the folders it checked before", () => {
    it("does not hand over a file reached through a folder swapped for a link between the checks and the open", async (ctx) => {
        const root = dir("nreki-read-gate-", { "src/a.ts": "export const a = \"INSIDE\";\n" });
        const away = dir("nreki-read-away-", { "a.ts": "export const a = \"OUTSIDE_SECRET_5150\";\n" });
        const file = path.join(root, "src", "a.ts");
        const open = fs.promises.open.bind(fs.promises);
        let linked: boolean | undefined;
        vi.spyOn(fs.promises, "open").mockImplementation(async (...args: Parameters<typeof fs.promises.open>) => {
            if (linked === undefined && path.resolve(String(args[0])) === file) linked = swapForLink(path.join(root, "src"), away);
            return open(...args);
        });
        const read = await readAdmittedSource(root, file);
        if (linked === false) { ctx.skip("cannot create a link here"); return; }
        expect(linked).toBe(true);
        expect(read).toEqual({ skipped: "link" });
    });

    it("does not hand it over either when the folder is swapped back right after the open", async (ctx) => {
        const root = dir("nreki-read-gate-", { "src/a.ts": "export const a = \"INSIDE\";\n" });
        const away = dir("nreki-read-away-", { "a.ts": "export const a = \"OUTSIDE_SECRET_6161\";\n" });
        const src = path.join(root, "src");
        const file = path.join(src, "a.ts");
        const open = fs.promises.open.bind(fs.promises);
        let linked: boolean | undefined;
        vi.spyOn(fs.promises, "open").mockImplementation(async (...args: Parameters<typeof fs.promises.open>) => {
            if (linked !== undefined || path.resolve(String(args[0])) !== file) return open(...args);
            linked = swapForLink(src, away);
            const handle = await open(...args);
            if (linked) {
                removeLink(src);
                fs.renameSync(src + "-old", src);
            }
            return handle;
        });
        const read = await readAdmittedSource(root, file);
        if (linked === false) { ctx.skip("cannot create a link here"); return; }
        expect(linked).toBe(true);
        expect(read).toEqual({ skipped: "link" });
        // The real file, read again with nothing swapped, is handed over.
        expect(await readAdmittedSource(root, file)).toEqual({ text: "export const a = \"INSIDE\";\n" });
    });
});

describe("prepare_refactor reads its candidates through the gate", () => {
    it("skips a candidate grown past the 500 KB index limit since indexing", async () => {
        const { deps, root } = await indexedDeps({
            "src/a.ts": "export function grownName(): number { return 1; }\n",
            "src/big.ts": "import { grownName } from \"./a.js\";\nexport const b = grownName();\n",
        });
        fs.writeFileSync(path.join(root, "src", "big.ts"),
            "import { grownName } from \"./a.js\";\nexport const b = grownName();\n" + "// pad\n".repeat(90_000));
        const text = textOf(await handlePrepareRefactor({ action: "prepare_refactor", symbol: "grownName" }, deps));
        expect(text).toContain("src/a.ts");
        expect(text).not.toContain("src/big.ts");
    });

    it("does not follow a folder swapped for a link to outside the project since indexing", async (ctx) => {
        const { deps, root } = await indexedDeps({
            "src/use.ts": "import { target } from \"./def.js\";\nexport const v = target();\n",
            "lib/def.ts": "export function target(): number { return 1; }\n",
        });
        const away = dir("nreki-read-away-", { "use.ts": "export const leaked = target(); // OUTSIDE_SECRET_7272\n" });
        if (!swapForLink(path.join(root, "src"), away)) { ctx.skip("cannot create a link here"); return; }
        const text = textOf(await handlePrepareRefactor({ action: "prepare_refactor", symbol: "target" }, deps));
        expect(text).toContain("lib/def.ts");
        expect(text).not.toContain("leaked");
        expect(text).not.toContain("OUTSIDE_SECRET_7272");
    });

    // A FIFO put where a source file was blocked the synchronous read for ever.
    it.skipIf(process.platform === "win32")("does not hang on a FIFO put where a candidate was", async (ctx) => {
        const { deps, root } = await indexedDeps({
            "src/a.ts": "export function piped(): number { return 1; }\n",
            "src/pipe.ts": "import { piped } from \"./a.js\";\nexport const p = piped();\n",
        });
        fs.rmSync(path.join(root, "src", "pipe.ts"));
        const { spawnSync } = await import("child_process");
        if (spawnSync("mkfifo", [path.join(root, "src", "pipe.ts")]).status !== 0) { ctx.skip("mkfifo unavailable"); return; }
        const text = textOf(await handlePrepareRefactor({ action: "prepare_refactor", symbol: "piped" }, deps));
        expect(text).toContain("src/a.ts");
    }, 15_000);
});

describe("a short name makes only the files that hold it as a word candidates", () => {
    const FILES = {
        "src/uses.ts": "export const x = 1;\nexport const id = x + 1;\n",
        "src/other.ts": "export const box = \"xx\";\nexport function index(valid: number): number { return valid; }\n",
    };

    it("filesWithWord leaves out files where the name only appears inside longer words", async () => {
        const { engine } = await indexedDeps(FILES);
        expect((await engine.filesWithWord("x")).map(f => path.basename(f))).toEqual(["uses.ts"]);
        expect((await engine.filesWithWord("id")).map(f => path.basename(f))).toEqual(["uses.ts"]);
        // An edge that is no word character (`$el`) constrains nothing on that side, as `\b` would not.
        expect(await engine.filesWithWord("$el")).toEqual([]);
    });

    it("prepare_refactor parses only those files, and references lists only their lines", async () => {
        const { deps, engine } = await indexedDeps(FILES);
        const parse = vi.spyOn(engine.getParser(), "parseRaw");
        const text = textOf(await handlePrepareRefactor({ action: "prepare_refactor", symbol: "x" }, deps));
        expect(text).toContain("src/uses.ts");
        expect(text).not.toContain("src/other.ts");
        expect(parse.mock.calls.map(call => path.basename(String(call[0])))).toEqual(["uses.ts"]);
        const refs = textOf(await handleReferences({ action: "references", symbol: "id" }, deps));
        expect(refs).toContain("uses.ts");
        expect(refs).not.toContain("other.ts");
    });
});
