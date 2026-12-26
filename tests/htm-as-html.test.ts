/**
 * .htm is HTML (audit 2026-12-07). The parser always read .htm pages as HTML, but other
 * parts named ".html" alone: `edit` refused an .htm file ("Unsupported file type for syntax
 * validation"), batch_edit and the native-edit hook wrote it without a syntax check, compress
 * and read fell back to code paths, and the map listed signatures for it.
 */
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ASTParser } from "../src/parser.js";
import { AstSandbox } from "../src/ast-sandbox.js";
import { AdvancedCompressor } from "../src/compressor.js";
import { semanticEdit } from "../src/semantic-edit.js";

const PAGE = "<main>\n  <section id=\"hero\">\n    <h1>Welcome</h1>\n  </section>\n  <footer id=\"foot\">Bye</footer>\n</main>\n";

const cleanups: Array<() => void> = [];
afterEach(() => { for (let clean = cleanups.pop(); clean; clean = cleanups.pop()) clean(); });

let parser: ASTParser;
let sandbox: AstSandbox;
beforeAll(async () => {
    parser = new ASTParser();
    sandbox = new AstSandbox();
    await parser.initialize();
    await sandbox.initialize();
});

function pages(): { dir: string; html: string; htm: string } {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-htm-"));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
    const html = path.join(dir, "page.html");
    const htm = path.join(dir, "page.htm");
    fs.writeFileSync(html, PAGE);
    fs.writeFileSync(htm, PAGE);
    return { dir, html, htm };
}

describe(".htm pages are treated as .html everywhere", () => {
    it("edit changes an .htm element as it changes the same .html element", async () => {
        const { dir, html, htm } = pages();
        const next = "<section id=\"hero\">\n    <h1>Hello</h1>\n  </section>";
        const onHtml = await semanticEdit(html, "hero", next, parser, sandbox, dir);
        const onHtm = await semanticEdit(htm, "hero", next, parser, sandbox, dir);
        expect(onHtml.success, onHtml.error).toBe(true);
        expect(onHtm.success, onHtm.error).toBe(true);
        expect(fs.readFileSync(htm, "utf8")).toBe(fs.readFileSync(html, "utf8"));
    });

    it("edits of .htm files are syntax-checked as HTML (batch_edit and the native-edit hook)", () => {
        expect(sandbox.detectLanguage("page.htm")).toBe("html");
        expect(sandbox.detectLanguage("PAGE.HTM")).toBe("html");
    });

    it("compress reads an .htm page as it reads the same .html page", async () => {
        const { html, htm } = pages();
        const big = "<main>\n" + Array.from({ length: 60 }, (_, i) =>
            `  <section id="s${i}" class="card">\n    <h2>Title ${i}</h2>\n    <p>Body text number ${i} with some words.</p>\n  </section>`).join("\n") + "\n</main>\n";
        const compressor = new AdvancedCompressor(parser);
        const a = await compressor.compress(html, big, "medium");
        const b = await compressor.compress(htm, big, "medium");
        expect(a.htmlView).toBeDefined();
        expect(b.htmlView).toBe(a.htmlView);
        expect(b.compressed).toBe(a.compressed.split("page.html").join("page.htm"));
    });
});
