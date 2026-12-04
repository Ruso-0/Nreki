/**
 * Audit 2026-12-03 F12/F15: [WEB BLAST RADIUS] after a CSS edit.
 * F12: a selector still defined in ANY stylesheet of the workspace silenced the
 *      warning, also for a page that never loads that stylesheet. Each page is
 *      now judged by what it loads: its <link>s, their @imports, the CSS its
 *      scripts import, and its own <style>.
 * F15: the CSS grammar ran over whole HTML lines, so prose such as "the .badge
 *      notation" in a paragraph counted as a reference. HTML is now read as
 *      tags (attributes), <style> and <script>; visible text is not a reference.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AstSandbox } from "../src/ast-sandbox.js";
import { CircuitBreaker } from "../src/circuit-breaker.js";
import { NrekiEngine } from "../src/engine.js";
import { handleBatchEdit, handleEdit } from "../src/handlers/code/edit.js";
import { TokenMonitor } from "../src/monitor.js";
import { findWebSelectorReferences, PageStyleCoverage } from "../src/utils/web-graph.js";

let root: string;
let engine: NrekiEngine | undefined;

beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-a1203-web-"));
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

/** A page that links `sheets`, with `body` inside <body> (and `head` inside <head>). */
function page(sheets: string[], body: string, head = ""): string {
    return [
        "<!doctype html><html><head>",
        ...sheets.map(href => `  <link rel="stylesheet" href="${href}">`),
        ...(head ? [head] : []),
        "</head><body>",
        body,
        "</body></html>",
    ].join("\n");
}

async function openEngine() {
    engine = new NrekiEngine({ dbPath: path.join(root, ".nreki.db"), watchPaths: [root] });
    await engine.ensureIndexed();
    return { engine, monitor: new TokenMonitor(), sandbox: new AstSandbox(), circuitBreaker: new CircuitBreaker(root) };
}

/** Rename `.label` to `.tag` in `sheet` and return the tool's text. */
async function renameLabel(sheet = "css/home.css"): Promise<string> {
    const deps = await openEngine();
    const res = await handleEdit({
        action: "edit", path: sheet, symbol: ".label", mode: "replace", new_code: ".tag { color: red; }",
    } as never, deps as never);
    expect(res.isError, res.content[0].text).not.toBe(true);
    return res.content[0].text;
}

const HOME_CSS = ".label { color: red; }\n.title { font-weight: 700; }\n";

describe("F12: a page keeps a selector only through what it loads", () => {
    it("a stylesheet home.html does not load does not silence the warning", async () => {
        write("css/home.css", HOME_CSS);
        write("css/admin.css", ".label { color: blue; }\n");
        write("home.html", page(["css/home.css"], '  <p class="label">Hola</p>'));
        write("admin.html", page(["css/admin.css"], '  <p class="label">Panel</p>'));

        const text = await renameLabel();
        expect(text).toContain('[WEB BLAST RADIUS] Selector ".label"');
        expect(text).toContain("home.html:L4");
        expect(text).not.toContain("admin.html");
        expect(text).not.toContain("css/admin.css");
    });

    it("a script on that page that adds the class is listed too; a script only admin.html loads is not", async () => {
        write("css/home.css", HOME_CSS);
        write("css/admin.css", ".label { color: blue; }\n");
        write("js/app.js", 'export function mark(el) {\n  el.classList.add("label");\n}\n');
        write("js/admin.js", 'export function flag(el) {\n  el.classList.add("label");\n}\n');
        write("home.html", page(["css/home.css"], '  <p class="title">Hola</p>\n  <script type="module" src="js/app.js"></script>'));
        write("admin.html", page(["css/admin.css"], '  <p class="title">Panel</p>\n  <script type="module" src="js/admin.js"></script>'));

        const text = await renameLabel();
        expect(text).toContain("js/app.js:L2");
        expect(text).not.toContain("js/admin.js");
        expect(text).not.toContain("admin.html");
    });

    it("moving the rule to another sheet the page links, in the same batch, is not a loss", async () => {
        write("css/home.css", HOME_CSS);
        write("css/base.css", ".title { margin: 0; }\n");
        write("css/admin.css", ".x { color: blue; }\n");
        write("home.html", page(["css/base.css", "css/home.css"], '  <p class="label">Hola</p>'));
        write("admin.html", page(["css/admin.css"], '  <p class="label">Panel</p>'));
        const deps = await openEngine();

        const moved = await handleBatchEdit({
            action: "batch_edit",
            edits: [
                { path: "css/home.css", symbol: ".label", mode: "replace", new_code: ".tag { color: red; }" },
                { path: "css/base.css", symbol: ".title", mode: "replace", new_code: ".title { margin: 0; }\n.label { color: red; }" },
            ],
        } as never, deps as never);
        expect(moved.isError, moved.content[0].text).not.toBe(true);
        expect(moved.content[0].text).not.toContain("[WEB BLAST RADIUS]");

        // ...but moving it to a sheet only admin.html links is.
        const elsewhere = await handleBatchEdit({
            action: "batch_edit",
            edits: [
                { path: "css/base.css", symbol: ".label", mode: "replace", new_code: ".chip { color: red; }" },
                { path: "css/admin.css", symbol: ".x", mode: "replace", new_code: ".x { color: blue; }\n.label { color: red; }" },
            ],
        } as never, deps as never);
        expect(elsewhere.isError, elsewhere.content[0].text).not.toBe(true);
        expect(elsewhere.content[0].text).toContain('[WEB BLAST RADIUS] Selector ".label"');
        expect(elsewhere.content[0].text).toContain("home.html:L5");
        expect(elsewhere.content[0].text).not.toContain("admin.html");
    });

    describe("no warning while the page still gets the rule, or may get it from what NREKI cannot read", () => {
        const cases: Array<[string, () => void]> = [
            ["from another stylesheet it links", () => {
                write("css/base.css", ".label { color: black; }\n");
                write("home.html", page(["css/base.css", "css/home.css"], '  <p class="label">Hola</p>'));
            }],
            ["through an @import of the edited sheet", () => {
                write("css/base.css", ".label { color: black; }\n");
                write("css/home.css", `@import "base.css";\n${HOME_CSS}`);
                write("home.html", page(["css/home.css"], '  <p class="label">Hola</p>'));
            }],
            ["through an @import chain of a sheet it links", () => {
                write("css/tokens.css", ".label { color: black; }\n");
                write("css/base.css", '@import url("tokens.css");\n');
                write("home.html", page(["css/base.css", "css/home.css"], '  <p class="label">Hola</p>'));
            }],
            ["from its own <style>", () => {
                write("home.html", page(["css/home.css"], '  <p class="label">Hola</p>', "  <style>.label { color: black; }</style>"));
            }],
            ["from CSS its module script imports", () => {
                write("src/base.css", ".label { color: black; }\n");
                write("src/home.css", HOME_CSS);
                write("src/main.js", 'import "./base.css";\nimport "./home.css";\n');
                write("index.html", '<!doctype html><html><body>\n  <p class="label">Hola</p>\n  <script type="module" src="src/main.js"></script>\n</body></html>');
            }],
            ["from a sheet linked from a web root that is not the project root", () => {
                write("public/static/base.css", ".label { color: black; }\n");
                write("home.html", page(["css/home.css", "/static/base.css"], '  <p class="label">Hola</p>'));
            }],
            ["from CSS a script brings in through an alias", () => {
                write("src/styles/base.css", ".label { color: black; }\n");
                write("js/app.js", 'import "@styles/base.css";\nexport const ready = true;\n');
                write("home.html", page(["css/home.css"], '  <p class="label">Hola</p>\n  <script type="module" src="js/app.js"></script>'));
            }],
            ["from a layout a templated page includes", () => {
                write("home.html", page(["css/home.css"], '  {% include "partials/styles.html" %}\n  <p class="label">Hola</p>'));
            }],
        ];
        it.each(cases)("%s", async (_name, setup) => {
            write("css/home.css", HOME_CSS);
            write("css/admin.css", ".label { color: blue; }\n");
            write("admin.html", page(["css/admin.css"], '  <p class="label">Panel</p>'));
            setup();
            const sheet = fs.existsSync(path.join(root, "src/home.css")) ? "src/home.css" : "css/home.css";

            const text = await renameLabel(sheet);
            expect(text).not.toContain("[WEB BLAST RADIUS]");
        });
    });
});

describe("F12: PageStyleCoverage judges only pages whose loads it can read", () => {
    it("a static page's sheets are known; a source it cannot see counts as keeping the selector", () => {
        write("css/home.css", ".title { margin: 0; }\n");
        write("css/base.css", '@import "tokens.css";\n');
        write("css/tokens.css", ".label { color: black; }\n");
        const script = (name: string, code: string): string => {
            write(`js/${name}.js`, code);
            return page(["css/home.css"], `  <script type="module" src="js/${name}.js"></script>`);
        };
        write("known.html", page(["css/home.css"], '  <p class="label">x</p>\n  <script src="js/plain.js"></script>'));
        write("js/plain.js", 'import { x } from "./util.js";\nexport const y = x;\n');
        write("js/util.js", "export const x = 1;\n");
        write("chain.html", page(["css/home.css", "css/base.css"], '  <p class="label">x</p>'));
        write("web-root.html", page(["css/home.css", "/static/base.css"], '  <p class="label">x</p>'));
        write("templated.html", page(["css/home.css"], '  <?php include "head.php"; ?>\n  <p class="label">x</p>'));
        write("alias.html", script("alias", 'import "@styles/base.css";\n'));
        write("package.html", script("package", 'import { createApp } from "vue";\ncreateApp({}).mount("#app");\n'));
        write("runtime.html", script("runtime", 'const link = document.createElement("link");\nlink.rel = "stylesheet";\n'));
        write("computed.html", script("computed", "export const load = name => import(`./views/${name}.js`);\n"));
        write("vue.html", script("vue-entry", 'import App from "./App.vue";\nexport default App;\n'));
        write("js/App.vue", "<template><p class=\"label\">x</p></template>\n<style>.label { color: black; }</style>\n");

        const coverage = new PageStyleCoverage(root, new Map());
        expect(coverage.keeps("known.html", ".label")).toBe(false);
        expect(coverage.keeps("chain.html", ".label")).toBe(true);
        for (const unknown of ["web-root.html", "templated.html", "alias.html", "package.html", "runtime.html", "computed.html", "vue.html"]) {
            expect(coverage.keeps(unknown, ".label"), unknown).toBe(true);
        }
    });

    it("reads an edited file as it is after the edit", () => {
        write("css/home.css", ".label { color: red; }\n");
        write("home.html", page(["css/home.css"], '  <p class="label">x</p>'));

        expect(new PageStyleCoverage(root, new Map()).keeps("home.html", ".label")).toBe(true);
        expect(new PageStyleCoverage(root, new Map([["css/home.css", ".tag { color: red; }\n"]])).keeps("home.html", ".label")).toBe(false);
    });
});

describe("F15: visible text is not a selector reference", () => {
    it("a paragraph that explains the .badge notation is not cited", async () => {
        write("css/ui.css", ".badge { color: red; }\n");
        write("page.html", page(["css/ui.css"], [
            '  <section class="docs">',
            "    <p>Use the .badge notation for counters, e.g. <code>.badge</code>.</p>",
            "    <p>",
            "      The #badge anchor and .badge class are documented here.",
            "    </p>",
            "  </section>",
        ].join("\n")));
        const deps = await openEngine();

        const res = await handleEdit({
            action: "edit", path: "css/ui.css", symbol: ".badge", mode: "replace", new_code: ".pill { color: red; }",
        } as never, deps as never);
        expect(res.isError, res.content[0].text).not.toBe(true);
        expect(res.content[0].text).not.toContain("[WEB BLAST RADIUS]");
        const hits = await findWebSelectorReferences(deps.engine, root, ".badge");
        expect(hits.filter(h => h.file === "page.html")).toEqual([]);
    });

    it("attributes, inline <style> and inline <script> still count, also across lines", async () => {
        write("css/ui.css", ".badge { color: red; }\n");
        write("page.html", page(["css/ui.css"], [
            '  <span class="badge">3</span>',
            '  <button data-target=".badge">Open</button>',
            "  <div",
            '    class="card badge">',
            "  </div>",
            "  <p>Prose about .badge is not a reference.</p>",
            "  <script>",
            '    document.querySelector(".badge").textContent = "4";',
            "  </script>",
        ].join("\n"), "  <style>\n    .card .badge { margin: 0; }\n  </style>"));
        const deps = await openEngine();

        const hits = await findWebSelectorReferences(deps.engine, root, ".badge");
        expect(hits.filter(h => h.file === "page.html").map(h => h.line)).toEqual([4, 7, 8, 10, 14]);
    });
});
