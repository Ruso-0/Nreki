import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ASTParser } from "../src/parser.js";
import { AstSandbox } from "../src/ast-sandbox.js";
import { batchSemanticEdit, detectSignatureChange, semanticEdit, type BatchEditOp } from "../src/semantic-edit.js";
import { renameOverOrDiscard, writeExclusiveTemp } from "../src/utils/file-traits.js";

const parser = new ASTParser();
const sandbox = new AstSandbox();
let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-file-patch-")); });
afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
});
const patch = (file: string, search: string, replacement: string, symbol = "<top-level>"): BatchEditOp =>
    ({ path: file, symbol, mode: "patch", search_text: search, replace_text: replacement });
function fixture(name: string, content: string): string {
    const file = path.join(dir, name);
    fs.writeFileSync(file, content);
    return file;
}

describe("file-scope patch coordinates and validation", () => {
    it("requires explicit deletion and leaves every file untouched on an incomplete patch", async () => {
        const original = "export function price(value: number) { return value * 4; }";
        const a = fixture("a.ts", original);
        const b = fixture("b.ts", original);
        const single = await semanticEdit(a, "price", undefined, parser, sandbox, dir, "patch", false, " * 4");
        expect(single.error).toContain("replace_text");
        const batch = await batchSemanticEdit([
            patch("a.ts", " * 4", " * 5", "price"),
            { path: "b.ts", symbol: "", mode: "patch", search_text: " * 4" },
        ], parser, sandbox, dir);
        expect(batch.error).toContain("replace_text");
        for (const file of [a, b]) expect(fs.readFileSync(file, "utf8")).toBe(original);
        const deletion = await batchSemanticEdit([patch("a.ts", " * 4", "", "price")], parser, sandbox, dir);
        expect(deletion.success, deletion.error).toBe(true);
        expect(fs.readFileSync(a, "utf8")).toBe(original.replace(" * 4", ""));
    });
    it("counts the patch payload even when a stray new_code is also present", async () => {
        const original = "export function scale(value: number) { return value * 4; }";
        const file = fixture("scale.ts", original);
        const large = " * 4" + "\n + 1".repeat(81);
        const single = await semanticEdit(file, "scale", "", parser, sandbox, dir, "patch", false, " * 4", large);
        expect(single.error).toMatch(/limit: 80L/);
        const result = await batchSemanticEdit([
            { ...patch("scale.ts", " * 4", large, "scale"), new_code: "" },
        ], parser, sandbox, dir);
        expect(result.error).toMatch(/limit: 80L/);
        expect(fs.readFileSync(file, "utf8")).toBe(original);
    });
    it("edits a script import in an HTML file without named elements", async () => {
        const file = fixture("index.html", '<html>\r\n  <script src="old.js"></script>\r\n</html>\r\n');
        const result = await semanticEdit(file, "<top-level>", undefined, parser, sandbox, dir, "patch", false,
            '<script src="old.js">', '<script src="new.js">');
        expect(result.success, result.error).toBe(true);
        expect(fs.readFileSync(file, "utf8")).toBe('<html>\r\n  <script src="new.js"></script>\r\n</html>\r\n');
    });
    it("composes disjoint file and named patches against the original, preserving CRLF, UTF-8 and literal replacements", async () => {
        const before = "/* 🔊 */\r\n(() => {\r\n    boot();\r\n    play();\r\n})();\r\nfunction applyBeat(i) { return i; }\r\n";
        const file = fixture("hero.js", before);
        const result = await batchSemanticEdit([
            patch("hero.js", "i;", "i + 1;", "applyBeat"),
            patch("hero.js", "  boot();\n  play();", "  intro('$&');\n  play();"),
            patch("hero.js", "🔊", "🕘"),
        ], parser, sandbox, dir);
        expect(result.success, result.error).toBe(true);
        expect(fs.readFileSync(file, "utf8")).toBe(before.replace("i;", "i + 1;")
            .replace("boot();", () => "intro('$&');").replace("🔊", "🕘"));
    });
    it("accepts a unique CSS anchor within repeated selectors", async () => {
        const file = fixture("site.css", ".label { color: red; }\n.label { color: blue; }\n");
        const result = await batchSemanticEdit([patch("site.css", "color: blue", "color: green")], parser, sandbox, dir);
        expect(result.success, result.error).toBe(true);
        expect(fs.readFileSync(file, "utf8")).toBe(".label { color: red; }\n.label { color: green; }\n");
    });
    it("rejects ambiguity, same/partly overlapping ranges, and matches introduced by a previous patch", async () => {
        const before = "<p>aaaa</p><p>target only</p>";
        const file = fixture("index.html", before);
        for (const edits of [
            [patch("index.html", "aaa", "xx")],
            [patch("index.html", "target", "alpha"), patch("index.html", "target only", "beta")],
            [patch("index.html", "target", "alpha"), patch("index.html", "alpha", "beta")],
        ]) {
            const result = await batchSemanticEdit(edits, parser, sandbox, dir);
            expect(result.success).toBe(false);
            expect(fs.readFileSync(file, "utf8")).toBe(before);
        }
    });
    it("keeps named code scoped and requires patch mode and supported syntax validation", async () => {
        const file = fixture("hero.js", "boot();\nfunction applyBeat(i) { return i; }\n");
        // Text across a declaration's edge outside every declaration is a file-scope patch, which
        // edit.ts checks as a signature change.
        const crossingOps = [patch("hero.js", "boot();\nfunction applyBeat", "start();\nfunction applyBeat")];
        const crossing = await batchSemanticEdit(crossingOps, parser, sandbox, dir);
        expect(crossing.error).toBeUndefined();
        expect(crossingOps[0].symbol).toBe("<top-level>");
        expect(fs.readFileSync(file, "utf8")).toBe("start();\nfunction applyBeat(i) { return i; }\n");
        // Text inside one declaration edits that declaration, with those checks.
        const named = await batchSemanticEdit([patch("hero.js", "return i;", "return 1;")], parser, sandbox, dir);
        expect(named.error).toBeUndefined();
        expect(fs.readFileSync(file, "utf8")).toBe("start();\nfunction applyBeat(i) { return 1; }\n");
        const replace = await semanticEdit(file, "<top-level>", "", parser, sandbox, dir);
        expect(replace.error).toContain('mode:"patch"');
        const batch = await batchSemanticEdit([{ path: "hero.js", symbol: "<top-level>", new_code: "" }], parser, sandbox, dir);
        expect(batch.error).toContain('mode:"patch"');
        fixture("notes.md", "old text\n");
        const unsupported = await batchSemanticEdit([patch("notes.md", "old", "new")], parser, sandbox, dir);
        expect(unsupported.error).toContain("Unsupported");
    });
    it("validates the full HTML and JS before committing any file", async () => {
        const js = fixture("entry.js", "boot();\n");
        const html = fixture("index.html", '<meta name="description" content="old">');
        for (const [validJs, validHtml] of [[false, true], [true, false]]) {
            const result = await batchSemanticEdit([
                patch("entry.js", "boot();", validJs ? "start();" : "if ("),
                patch("index.html", 'content="old"', validHtml ? 'content="new"' : 'content="'),
            ], parser, sandbox, dir);
            expect(result.error).toContain("syntax error");
            expect(fs.readFileSync(js, "utf8")).toBe("boot();\n");
            expect(fs.readFileSync(html, "utf8")).toBe('<meta name="description" content="old">');
        }
    });
});

describe("edit signatures", () => {
    const fn = "export function applyBeat(i: number) { return i; }";
    it("ignores leading comments and private helpers and retains an actual parameter or export change", () => {
        for (const prefix of ["// heading { function fake() {}\n", "let counter = 0;\n", "const text = 'function applyBeat';\n", "function helper() {}\n"]) {
            expect(detectSignatureChange(fn, prefix + fn)).toBe(false);
            expect(detectSignatureChange(fn, prefix + fn.replace("number", "string"))).toBe(true);
            expect(detectSignatureChange(fn, prefix + fn.replace("export ", ""))).toBe(true);
            expect(detectSignatureChange(fn, prefix + fn.replace("applyBeat", "renamed"))).toBe(true);
        }
        expect(detectSignatureChange(fn, "export const extra = 0;\n" + fn)).toBe(true);
    });
});

describe("temporary source replacement", () => {
    it("cleans partial writes while preserving a colliding file it does not own", () => {
        const tmp = path.join(dir, "partial.tmp");
        const write = fs.writeFileSync;
        vi.spyOn(fs, "writeFileSync").mockImplementationOnce((fd, data) => {
            write(fd, String(data).slice(0, 2));
            throw new Error("disk full");
        });
        expect(() => writeExclusiveTemp(tmp, "source")).toThrow("disk full");
        expect(fs.existsSync(tmp)).toBe(false);
        fs.writeFileSync(tmp, "owned by another writer");
        expect(() => writeExclusiveTemp(tmp, "source")).toThrow();
        expect(fs.readFileSync(tmp, "utf8")).toBe("owned by another writer");
    });
    it("cleans a failed source rename and leaves the original untouched", async () => {
        const before = "function applyBeat(i) { return i; }\n";
        const file = fixture("hero.js", before);
        const rename = fs.renameSync;
        vi.spyOn(fs, "renameSync").mockImplementation((a, b) => {
            if (String(b) === file) throw Object.assign(new Error("test rename failure"), { code: "EIO" });
            return rename(a, b);
        });
        await expect(semanticEdit(file, "applyBeat", undefined, parser, sandbox, dir, "patch", false,
            "return i;", "return i + 1;")).rejects.toThrow("test rename failure");
        expect(fs.readdirSync(dir).filter(p => p.endsWith(".tmp"))).toEqual([]);
        expect(fs.readFileSync(file, "utf8")).toBe(before);
    });
    it.runIf(process.platform === "win32")("retries a transient Windows lock", () => {
        const file = fixture("hero.js", "old");
        const tmp = fixture("hero.tmp", "new");
        vi.spyOn(fs, "renameSync").mockImplementationOnce(() => {
            throw Object.assign(new Error("locked"), { code: "EBUSY" });
        });
        renameOverOrDiscard(tmp, file);
        expect(fs.readFileSync(file, "utf8")).toBe("new");
        expect(fs.existsSync(tmp)).toBe(false);
    });
});
