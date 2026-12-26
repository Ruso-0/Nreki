/**
 * Audit 2026-12-03 F10/F11: fast_grep.
 * F10: `^` and `$` were evaluated on AST chunks, so a method in the middle of a
 *      line matched `^name`, a chunk end matched `}$`, and the blank lines
 *      between functions (never indexed) were invisible to `^$`. A regex now
 *      runs on the file's physical lines; each hit is then filed under the
 *      most specific symbol.
 * F11: a literal `a|b` alternation counted a line as one occurrence.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NrekiEngine } from "../src/engine.js";
import { handleFastGrep } from "../src/handlers/navigate.js";
import { TokenMonitor } from "../src/monitor.js";
import { AstSandbox } from "../src/ast-sandbox.js";
import { CircuitBreaker } from "../src/circuit-breaker.js";
import type { NavigateParams } from "../src/router.js";

let root: string;
let engine: NrekiEngine | undefined;

beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-a1203-grep-"));
    vi.stubEnv("NREKI_SEMANTIC", "");
    vi.stubEnv("NREKI_VOYAGE_API_KEY", "");
    vi.stubEnv("VOYAGE_API_KEY", "");
});

afterEach(() => {
    engine?.shutdown();
    engine = undefined;
    vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function write(rel: string, content: string): void {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, "utf8");
}

async function grep(args: Omit<NavigateParams, "action">): Promise<string> {
    engine ??= new NrekiEngine({ dbPath: path.join(root, ".nreki.db"), watchPaths: [root] });
    await engine.ensureIndexed();
    const deps = { engine, monitor: new TokenMonitor(), sandbox: new AstSandbox(), circuitBreaker: new CircuitBreaker(root) };
    const res = await handleFastGrep({ action: "fast_grep", ...args }, deps);
    expect(res.isError, res.content[0].text).not.toBe(true);
    return res.content[0].text;
}

describe("F10: regex anchors mean the file's lines, not AST chunk edges", () => {
    it("a method in the middle of a line does not match ^name", async () => {
        write("src/pair.ts", "export class Pair { first() { return 1; } second() { return 2; } }\n");

        expect(await grep({ query: "^first", regex: true })).not.toMatch(/Found [1-9]/);
        expect(await grep({ query: "^second", regex: true })).not.toMatch(/Found [1-9]/);
        expect(await grep({ query: "^export class", regex: true })).toContain("Found 1 match(es)");
    });

    it("}$ counts the lines that end in }, once each", async () => {
        write("src/two.ts", "export function a() { return 1; }\nexport function b() { return 2; }\n");

        const text = await grep({ query: "}$", regex: true, group_by: "count" });
        expect(text).toContain("Exact total: 2 occurrence(s) on 2 line(s)");
    });

    it("^$ finds the blank line between two functions in a CRLF file, and no phantom line after the last newline", async () => {
        write("src/crlf.ts", "export function a() {\r\n  return 1;\r\n}\r\n\r\nexport function b() {\r\n  return 2;\r\n}\r\n");

        const text = await grep({ query: "^$", regex: true, group_by: "count" });
        expect(text).toContain("Exact total: 1 occurrence(s) on 1 line(s)");
        expect(await grep({ query: "^$", regex: true })).toContain("(L4)");
    });

    it("each hit is still filed under its most specific symbol, at its physical line", async () => {
        write("src/crlf.ts", "export function a() {\r\n  return 1;\r\n}\r\n\r\nexport function b() {\r\n  return 2;\r\n}\r\n");

        const text = await grep({ query: "^\\s+return 2;$", regex: true });
        expect(text).toContain("src/crlf.ts :: b (L6): return 2;");
    });
});

describe("F11: a literal a|b alternation counts every occurrence", () => {
    it("orange apple orange: three occurrences, two values", async () => {
        write("src/fruit.ts", "export const fruits = \"orange apple orange\";\n");

        const byMatch = await grep({ query: "orange|apple", group_by: "match" });
        expect(byMatch).toContain("3 occurrence(s), 2 distinct value(s)");
        expect(byMatch).toContain("\"orange\" — 2×");
        expect(byMatch).toContain("\"apple\" — 1×");
        expect(await grep({ query: "orange|apple", group_by: "count" })).toContain("Exact total: 3 occurrence(s) on 1 line(s)");
        expect(await grep({ query: "orange|apple", group_by: "file" })).toContain("src/fruit.ts: 3 occurrence(s) (1 line(s))");
    });
});
