import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NrekiEngine } from "../src/engine.js";
import type { RouterDependencies } from "../src/router.js";
import { extractTaskIdentifiers, handleContext } from "../src/handlers/context-pack.js";
import { webMentions } from "../src/handlers/context-web.js";
import { estimateTokens } from "../src/utils/token-estimator.js";

describe("CSS selector evidence", () => {
    let root: string, engine: NrekiEngine;
    beforeAll(async () => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-css-refs-"));
        const files = {
            "site/index.html": [
                "<!-- <link rel=stylesheet href=/noise.css> -->",
                "<base href=/assets/>",
                "<link href='base.css?version=4' rel='alternate StyleSheet'>",
                "<link href='page.css' rel='stylesheet'>",
                "<link data-rel='stylesheet' href='/noise.css'>",
                "<link rel='stylesheet' data-href='/noise.css'>",
                "<script>const note = '<link rel=stylesheet href=/noise.css>';</script>",
                "<main id='home-shell' class='panel-card verify-layout'><article>Content</article></main>",
                "<div id='badge'></div>",
                "<footer class='footer-layout'></footer>",
            ].join("\n"),
            "alone.html": "<link rel='stylesheet' href='https://example.org/noise.css'><main id='alone-shell' class='panel-card'></main>",
            "assets/base.css": [
                "/* Base styles */\n".repeat(82),
                "button.badge.active { color: teal; }",
                ".badge { color: red; }",
                "#badge { color: blue; }",
                ".panel-card.hot { display: grid; gap: 7px; }",
                ".panel-card { grid-template-columns: minmax(0, 3fr) 1fr; }",
                ".footer-layout { grid-template-columns: auto auto auto; }",
            ].join("\n"),
            "assets/page.css": "@media (min-width: 1000px) {\n  .verify-layout { align-items: stretch; }\n}",
            "noise.css": ".panel-card { display: grid; gap: 999px; }",
            "flags.ts": [
                "export function badge() { return 33; }",
                "export const PAY_CAP = 22;",
                "export interface FeeInfo { amount: number }",
                "export type FeeItem = number;",
                "export function computeFee() { return PAY_CAP; }",
            ].join("\n"),
            "labels.ts": Array.from({ length: 8 }, (_, i) =>
                "export function label" + i + "() { return '" + "a b c d e ".repeat(8) + "'; }").join("\n"),
        };
        for (const [name, content] of Object.entries(files)) {
            const file = path.join(root, name);
            fs.mkdirSync(path.dirname(file), { recursive: true });
            fs.writeFileSync(file, content);
        }
        engine = new NrekiEngine({ dbPath: path.join(root, ".nreki.db"), watchPaths: [root] });
        await engine.ensureIndexed();
    });
    afterAll(() => {
        engine.shutdown();
        fs.rmSync(root, { recursive: true, force: true });
    });
    afterEach(() => vi.restoreAllMocks());

    async function context(query: string) {
        return (await handleContext({ action: "context", query }, { engine } as RouterDependencies)).content[0].text;
    }
    it("keeps compound selectors and backticked kebab names out of path and identifier matching", () => {
        const query = "Adjust .panel-card.hot, #home-shell and `panel-card` in assets/foo-bar.css, Obj.prop, .js .css .html.";
        for (const selector of [".panel-card.hot", "#home-shell", "panel-card"]) expect(webMentions(query).selectors).toContain(selector);
        expect(webMentions(query).selectors).toHaveLength(3);
        expect(extractTaskIdentifiers(query).pathHints).toEqual(["assets/foo-bar.css"]);
        expect(extractTaskIdentifiers(query).weak).not.toContain("panel");
    });
    it("distinguishes same-spelled IDs, classes, qualified compounds and JS functions", async () => {
        const search = vi.spyOn(engine, "search");
        const byClass = await context("Inspect .badge.");
        expect(byClass).toContain("color: red");
        expect(byClass).toContain("button.badge.active");
        expect(byClass).not.toContain("color: blue");
        expect(byClass).not.toContain("flags.ts");
        const byId = await context("Inspect #badge");
        expect(byId).toContain("color: blue");
        expect(byId).not.toContain("color: red");
        const compound = await context("Inspect `.badge.active`");
        expect(compound).toContain("color: teal");
        expect(compound).not.toContain("color: red");
        expect(search).not.toHaveBeenCalled();
    });
    it("uses link and class attributes from real HTML nodes, including base URL and token-list rel", async () => {
        vi.spyOn(engine, "search").mockResolvedValue([]);
        const result = await context("Fix narrow columns in #home-shell");
        expect(result).toContain("assets/base.css");
        expect(result).toContain("gap: 7px");
        expect(result).not.toContain("gap: 999px");
        const none = await context("Fix narrow columns in #alone-shell");
        expect(none).toContain("alone.html");
        expect(none).not.toContain(".css (whole file");
        expect(none).not.toContain("display: grid");
    });
    it("follows a page-only media override to the grid on the same HTML element and omits the footer", async () => {
        const hit = (await engine.getChunksBySymbolExact("verify-layout"))[0];
        vi.spyOn(engine, "search").mockResolvedValue([{
            path: hit.path, shorthand: hit.shorthand, rawCode: hit.raw_code, nodeType: hit.node_type,
            startLine: hit.start_line, endLine: hit.end_line, symbolName: hit.symbol_name, score: 1,
        }]);
        const result = await context("diseño de dos columnas de verificación");
        expect(result).toContain("site/index.html");
        expect(result).toContain("minmax(0, 3fr) 1fr");
        expect(result).not.toContain("gap: 999px");
        expect(result).not.toContain("auto auto auto");
    });
    it("accounts for framing when several matched functions nearly fill the requested budget", async () => {
        const query = Array.from({ length: 8 }, (_, i) => "label" + i + "()").join(" ");
        const result = (await handleContext({ action: "context", query, token_budget: 440 }, { engine } as RouterDependencies)).content[0].text;
        expect(result).toContain("function label0");
        expect(estimateTokens(result)).toBeLessThanOrEqual(440);
    });
    it.each(["PAY_CAP", "FeeInfo", "FeeItem"])("searches a brief behavioral issue naming only %s", async symbol => {
        const search = vi.spyOn(engine, "search").mockResolvedValue([]);
        await context("`" + symbol + "` skips Sundays");
        expect(search).toHaveBeenCalledTimes(1);
        search.mockClear();
        await context("Inspect computeFee() rounding");
        expect(search).not.toHaveBeenCalled();
    });
});
