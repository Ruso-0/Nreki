import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NrekiEngine } from "../src/engine.js";
import { handleNavigate, type RouterDependencies } from "../src/router.js";
import { CircuitBreaker } from "../src/circuit-breaker.js";
import { TokenMonitor } from "../src/monitor.js";
import { AstSandbox } from "../src/ast-sandbox.js";
import { KeywordIndex } from "../src/search/keyword-index.js";

describe("retrieval scope is applied before ranking and truncation", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-retrieval-"));
    const engine = new NrekiEngine({ dbPath: path.join(root, ".nreki.db"), watchPaths: [root] });
    const deps: RouterDependencies = {
        engine, monitor: new TokenMonitor(), circuitBreaker: new CircuitBreaker(), sandbox: new AstSandbox(),
    };
    const query = "purple falcon azure";
    const run = (action: "context" | "search" | "fast_grep", scope: string) =>
        handleNavigate(action, { action, path: scope, query, limit: 1, token_budget: 900 }, deps);

    beforeAll(async () => {
        for (const d of ["src", "ui", "web/.git"]) fs.mkdirSync(path.join(root, d), { recursive: true });
        // More than the retrieval pool and the rerank window. A post-filter would lose the only valid hit.
        const copies = Array.from({ length: 220 }, (_, i) =>
            'export function copy' + i + '() { return "purple falcon azure purple falcon azure"; }');
        fs.writeFileSync(path.join(root, "src/archive.ts"), copies.join("\n"));
        fs.writeFileSync(path.join(root, "ui/current.ts"),
            'export function chosen() { return "purple falcon azure ' + "more ".repeat(85) + '"; }');
        fs.writeFileSync(path.join(root, "web/live.ts"), 'export const live = "purple falcon azure";');
        await engine.ensureIndexed();
    });
    afterAll(() => {
        engine.shutdown();
        fs.rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    });

    for (const action of ["search", "context", "fast_grep"] as const) {
        it(action + " ignores stronger matches outside the selected directory and file", async () => {
            for (const scope of ["ui", path.join(root, "ui/current.ts")]) {
                const result = await run(action, scope);
                const text = result.content[0].text;
                expect(result.isError, text).toBeFalsy();
                expect(text).toContain("ui/current.ts");
                expect(text).not.toContain("archive.ts");
                if (action === "fast_grep") expect(text).not.toContain("[Showing first");
            }
        });
        it(action + " never widens an invalid or excluded scope", async () => {
            for (const scope of ["missing", "web", "web/live.ts", "../elsewhere"]) {
                const result = await run(action, scope);
                expect(result.isError, scope).toBe(true);
                expect(result.content[0].text).not.toContain("archive.ts");
            }
        });
    }
    it.each([root, ".", "./", ".\\"])("supports a workspace directory spelling %s", async folder => {
        const result = await run("fast_grep", folder);
        expect(result.isError).toBeFalsy();
        expect(result.content[0].text).toContain("[Showing first 1 chunks");
    });
    it("excludes disallowed bigram hits, including after index changes", () => {
        const index = new KeywordIndex();
        index.insert(1, query, "copy");
        index.insert(2, query, "live");
        const scoped = () => index.search(query, 1, id => index.pathOf(id) === "live");
        expect(scoped().map(r => r.rowid)).toEqual([2]);
        index.delete(2);
        expect(scoped()).toEqual([]);
        expect(index.pathOf(2)).toBeUndefined();
    });
});
