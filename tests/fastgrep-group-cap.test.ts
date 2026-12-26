/**
 * A grouped fast_grep (group_by count, file or match) collects every hit up to a cap. It asked
 * the engine for 100,000 hits and called whatever came back an exact, complete total: a search
 * that stopped at the cap read like one that ended there. The cap is lowered here to 3 hits.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { NrekiEngine } from "../src/engine.js";
import { handleFastGrep } from "../src/handlers/navigate.js";
import type { NavigateParams, RouterDependencies } from "../src/router.js";
import { partsOf } from "./router-parts.js";

vi.mock(import("../src/handlers/fast-grep-caps.js"), async (importOriginal) => ({
    ...await importOriginal(),
    GROUP_BY_HIT_CAP: 3,
}));

const cleanups: Array<() => void> = [];
const engines: NrekiEngine[] = [];
afterEach(() => {
    for (let engine = engines.pop(); engine; engine = engines.pop()) { try { engine.shutdown(); } catch { /* closed */ } }
    for (let clean = cleanups.pop(); clean; clean = cleanups.pop()) clean();
});

async function indexedDeps(files: Record<string, string>): Promise<RouterDependencies> {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-group-cap-"));
    cleanups.push(() => { try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* Windows lock */ } });
    for (const [rel, text] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
        fs.writeFileSync(path.join(root, rel), text);
    }
    const engine = new NrekiEngine({ dbPath: path.join(root, ".nreki.db"), watchPaths: [root] });
    engines.push(engine);
    await engine.ensureIndexed();
    return partsOf(engine);
}

async function grep(deps: RouterDependencies, query: string, extra: Partial<NavigateParams>): Promise<string> {
    const res = await handleFastGrep({ action: "fast_grep", query, ...extra }, deps);
    return res.content.map(c => c.text ?? "").join("\n");
}

// Five files, one declaration each holding the query: five hits, past a cap of 3.
const FILES = Object.fromEntries(["a", "b", "c", "d", "e"].map(name => [`src/${name}.ts`, `export const CAPPED_${name.toUpperCase()} = 1;\n`]));

describe("a grouped fast_grep that reached its hit cap", () => {
    it("is never called complete, in literal or regex mode, and says where it stopped", async () => {
        const deps = await indexedDeps(FILES);
        for (const extra of [{}, { regex: true }] as const) {
            const query = "regex" in extra ? "CAPPED_[A-E]" : "CAPPED_";
            for (const group_by of ["count", "file"] as const) {
                const text = await grep(deps, query, { ...extra, group_by });
                expect(text, `${group_by} ${query}`).not.toContain("(complete)");
                expect(text, `${group_by} ${query}`).toContain("Partial total: 3 occurrence(s) on 3 line(s) across 3 file(s) (stopped at 3 hits");
            }
            const values = await grep(deps, query, { ...extra, group_by: "match" });
            expect(values, query).not.toContain("(complete)");
            expect(values, query).toContain("Partial inventory: 3 occurrence(s)");
        }
    });

    it("stays exact and complete under the cap", async () => {
        const deps = await indexedDeps(FILES);
        expect(await grep(deps, "CAPPED_A", { group_by: "count" })).toContain("Exact total: 1 occurrence(s) on 1 line(s) across 1 file(s) (complete)");
        expect(await grep(deps, "CAPPED_[AB]", { regex: true, group_by: "match" })).toContain("Exact inventory: 2 occurrence(s), 2 distinct value(s) across 2 file(s) (complete)");
    });
});
