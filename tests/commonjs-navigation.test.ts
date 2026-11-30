import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { findDefinition } from "../src/ast-navigator.js";
import { NrekiEngine } from "../src/engine.js";
import { handleContext } from "../src/handlers/context-pack.js";
import type { RouterDependencies } from "../src/router.js";

describe("qualified CommonJS navigation", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-qualified-js-"));
    const engine = new NrekiEngine({ dbPath: path.join(dir, "index.db"), watchPaths: [dir] });

    beforeAll(async () => {
        fs.writeFileSync(path.join(dir, "request.cjs"), "req.get = req.header = function (name) { return this.headers[name]; };");
        fs.writeFileSync(path.join(dir, "other.cjs"), "other.header = function () { return 'unrelated'; };");
        await engine.ensureIndexed();
    });
    afterAll(() => {
        engine.shutdown();
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it("resolves the chain by its qualified alias with either SQLite or a parser walk", async () => {
        for (const index of [engine, undefined]) {
            const results = await findDefinition(dir, engine.getParser(), "req.header", "function", index);
            expect(results.map(r => [r.filePath, r.name])).toEqual([["request.cjs", "req.get"]]);
        }
    });

    it("answers an explicit qualified name in one context call without a semantic search", async () => {
        const search = vi.spyOn(engine, "search");
        try {
            const reply = await handleContext({ action: "context", query: "Inspect req.header" }, { engine } as RouterDependencies);
            const text = reply.content.map(c => c.text).join("\n");
            expect(text).toContain("return this.headers[name]");
            expect(text).not.toContain("return 'unrelated'");
            expect(search).not.toHaveBeenCalled();
        } finally {
            search.mockRestore();
        }
    });
});
