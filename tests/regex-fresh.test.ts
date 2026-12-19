import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { NrekiEngine } from "../src/engine.js";
import { ReadChecks, readAdmittedSource } from "../src/utils/safe-read.js";

let root: string;
let engine: NrekiEngine;
const file = (name: string) => path.join(root, name);
const marker = "target\\d+";
const search = async (pattern = marker) => {
    const coverage = { examined: 0, skipped: 0, text: 0 };
    const hits = await engine.fastGrep(pattern, 200, { regex: true, text: true, coverage });
    return { coverage, files: hits.map(h => path.basename(h.path)), matches: hits.flatMap(h => h.regex_matches?.map(m => m.value) ?? []) };
};

beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-fresh-"));
    fs.writeFileSync(file("a.ts"), "export const target11 = 1;\r\n");
    fs.writeFileSync(file("b.ts"), "export const absent23 = 2;\r\n");
    fs.writeFileSync(file("c.md"), "absent34");
    engine = new NrekiEngine({ dbPath: ":memory:", watchPaths: [root] });
    await engine.ensureIndexed();
});

afterEach(() => {
    vi.restoreAllMocks();
    engine.shutdown();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 8 });
});

it("never ages a racy negative into reliable evidence, even after the clock advances", async () => {
    const name = file("b.ts");
    const atWrite = fs.statSync(name).ctimeMs;
    const clock = vi.spyOn(Date, "now").mockReturnValue(Math.floor(atWrite));
    const checks = new ReadChecks();
    let opened: fs.BigIntStats | undefined;
    checks.observed = (_, stat) => { opened = stat; };
    expect(await readAdmittedSource(root, name, checks)).toHaveProperty("text");
    if (!opened) throw Error("missing handle stamp");
    // Equal metadata models a same-tick, same-size rewrite on NTFS.
    clock.mockReturnValue(Math.floor(atWrite) + 5000);
    expect(await new ReadChecks().unchanged(root, name, opened)).toBe(false);
});

it("uses stat for negatives, reopens candidates and does a full read for an unconstrained arm", async () => {
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 5000);
    const base = await search();
    expect(base.coverage).toEqual({ examined: 2, skipped: 0, text: 1 });
    const open = vi.spyOn(fs.promises, "open");
    const stat = vi.spyOn(fs.promises, "lstat");
    expect(await search()).toEqual(base);
    const names = () => open.mock.calls.map(([name]) => path.basename(String(name))).sort();
    expect(names()).toEqual(["a.ts"]);
    for (const name of ["b.ts", "c.md"]) expect(stat.mock.calls.some(([f]) => f === file(name))).toBe(true);
    open.mockClear();
    expect((await search("target|\\d+")).files).toContain("c.md");
    expect(names()).toEqual(["a.ts", "b.ts", "c.md"]);
});

it("finds a new hit in a former negative before any watcher event, including UTF-16 text", async () => {
    expect((await search()).files).toEqual(["a.ts"]);
    const prior = fs.statSync(file("b.ts"));
    fs.writeFileSync(file("b.ts"), "export const target23 = 2;\r\n");
    fs.utimesSync(file("b.ts"), prior.atime, prior.mtime);
    fs.writeFileSync(file("c.md"), "\uFEFFtarget34\r\n", "utf16le");
    expect((await search()).matches.sort()).toEqual(["target11", "target23", "target34"]);
    fs.writeFileSync(file("a.ts"), "export const absent11 = 1;\r\n");
    fs.writeFileSync(file("c.md"), "\0target44");
    expect(await search()).toEqual({ coverage: { examined: 2, skipped: 0, text: 0 }, files: ["b.ts"], matches: ["target23"] });
});

it("checks deletion, growth, replacement and restoration of previously negative files", async () => {
    await search();
    fs.rmSync(file("b.ts"));
    fs.writeFileSync(file("c.md"), "x".repeat(500_001));
    expect((await search()).coverage).toEqual({ examined: 1, text: 0, skipped: 1 });
    fs.writeFileSync(file("b.ts"), "export const target99 = 0;");
    fs.writeFileSync(file("c.md"), "target55");
    expect((await search()).matches.sort()).toEqual(["target11", "target55", "target99"]);
});

it("preserves the counting boundary when a selective query stops after one batch", async () => {
    for (let i = 0; i < 90; i++) fs.writeFileSync(file("z" + i + ".md"), "target11");
    const limited = async () => {
        const coverage = { examined: 0, skipped: 0, text: 0 };
        await engine.fastGrep(marker, 1, { regex: true, text: true, coverage });
        return coverage;
    };
    const cold = await limited();
    await search();
    expect(cold).toEqual({ examined: 2, skipped: 0, text: 62 });
    expect(await limited()).toEqual(cold);
});
