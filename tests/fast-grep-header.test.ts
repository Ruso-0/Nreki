/**
 * fast_grep's header counted the candidate chunks around a match, so a class and its method
 * both counted and "N match(es) within M AST symbol(s)" could say M > N. It counts the
 * symbols its listed lines are attributed to.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { NrekiEngine } from "../src/engine.js";
import { handleFastGrep } from "../src/handlers/navigate.js";
import type { RouterDependencies } from "../src/router.js";

let root: string;
let engine: NrekiEngine;

beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-fastgrep-header-"));
    fs.writeFileSync(path.join(root, "cache.ts"), [
        "export class Cache {",
        "    load(): string {",
        "        return \"UNIQUE_HEADER_TOKEN\";",
        "    }",
        "}",
        "",
    ].join("\n"));
    engine = new NrekiEngine({ dbPath: path.join(root, ".nreki.db"), watchPaths: [root] });
    await engine.indexDirectory(root);
});

afterAll(() => {
    engine.shutdown();
    fs.rmSync(root, { recursive: true, force: true });
});

it("counts the symbols holding the listed lines, never more than the matches", async () => {
    const reply = await handleFastGrep({ action: "fast_grep", query: "UNIQUE_HEADER_TOKEN" }, { engine } as RouterDependencies);
    const text = reply.content[0].text;
    expect(text).toContain("Found 1 match(es) within 1 AST symbol(s).");
    expect(text).toContain("cache.ts :: ");
});
