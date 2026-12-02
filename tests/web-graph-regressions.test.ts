import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { NrekiEngine } from "../src/engine.js";
import { handlePrepareRefactor, handleReferences } from "../src/handlers/navigate.js";
import type { RouterDependencies } from "../src/router.js";
import { findUnreferencedMediaAssets, findWebSelectorReferences } from "../src/utils/web-graph.js";

const engines: NrekiEngine[] = [];
const roots: string[] = [];

afterEach(() => {
    for (const engine of engines.splice(0)) engine.shutdown();
    for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe("web graph regressions", () => {
    it("reads references from manifests, deployment files and template files", () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-web-media-"));
        roots.push(root);
        const write = (rel: string, content: string | Buffer) => {
            const file = path.join(root, rel);
            fs.mkdirSync(path.dirname(file), { recursive: true });
            fs.writeFileSync(file, content);
        };

        write("favicon.ico", Buffer.alloc(4));
        write("public/favicon.ico", Buffer.alloc(4));
        write("assets/manifest-icon.png", Buffer.alloc(4));
        write("assets/template-image.png", Buffer.alloc(4));
        write("assets/config-image.png", Buffer.alloc(4));
        write("assets/php-image.png", Buffer.alloc(4));
        write("assets/unused.png", Buffer.alloc(4));
        write("site.webmanifest", '{"icons":[{"src":"assets/manifest-icon.png"}]}');
        write("deploy.yml", "image: assets/config-image.png\n");
        write("templates/card.njk", '<img src="../assets/template-image.png">');
        write("pages/index.php", '<img src="../assets/php-image.png">');

        const result = findUnreferencedMediaAssets(root, []);
        expect(result.assets.map(asset => asset.relPath)).toEqual(["assets/unused.png"]);
        expect(result.totalCount).toBe(1);
    });

    it("does not treat a JavaScript property access as a class selector reference", async () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-web-selector-"));
        roots.push(root);
        fs.writeFileSync(path.join(root, "state.js"), [
            "if (state.active) return false;",
            "if (state?.active) return false;",
            'return document.querySelector(".active");',
        ].join("\n"));
        const engine = new NrekiEngine({ dbPath: path.join(root, ".nreki.db"), watchPaths: [root] });
        engines.push(engine);
        await engine.ensureIndexed();

        const hits = await findWebSelectorReferences(engine, root, ".active");
        expect(hits).toHaveLength(1);
        expect(hits[0]).toMatchObject({ file: "state.js", line: 3, layer: "js" });
    });

    it("finds compound selectors inside JS strings and skips call or index property reads", async () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-web-selector-"));
        roots.push(root);
        fs.writeFileSync(path.join(root, "pick.js"), [
            "export function pick(store, items, state) {",
            "  if (store.getState().active) return 1;",
            "  if (items[0].active) return 2;",
            '  const a = document.querySelector("li.active");',
            '  const b = document.querySelectorAll("nav a.active, .tab.active");',
            '  const c = "x"; if (state.active) return 3;',
            "  return [a, b, c];",
            "}",
        ].join("\n"));
        const engine = new NrekiEngine({ dbPath: path.join(root, ".nreki.db"), watchPaths: [root] });
        engines.push(engine);
        await engine.ensureIndexed();

        const hits = await findWebSelectorReferences(engine, root, ".active");
        expect(hits.map(hit => hit.line)).toEqual([4, 5]);
    });

    it("lists a bare word inside a JS string for review instead of as a rename site", async () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-web-tier-"));
        roots.push(root);
        fs.writeFileSync(path.join(root, "tier.js"), [
            "export function tier(user, el, cls) {",
            '  if (user.status === "active") return 1;',
            '  el.setAttribute("class", "btn active");',
            "  const view = `<li class=\"item active\">`;",
            '  return [view, clsx("active", cls), document.querySelector(".active")];',
            "}",
        ].join("\n"));
        const engine = new NrekiEngine({ dbPath: path.join(root, ".nreki.db"), watchPaths: [root] });
        engines.push(engine);
        await engine.ensureIndexed();

        const hits = await findWebSelectorReferences(engine, root, ".active");
        expect(hits.map(hit => [hit.line, hit.confidence])).toEqual([[2, "review"], [3, "high"], [4, "high"], [5, "high"]]);

        // The same split reaches the tools: a rename list must not carry plain data.
        const deps = { engine } as unknown as RouterDependencies;
        const prep = (await handlePrepareRefactor({ action: "prepare_refactor", symbol: ".active" }, deps)).content[0].text;
        const [high, review = ""] = prep.split("### REVIEW MANUALLY");
        expect(high).toContain("tier.js:L5");
        expect(high).not.toContain("tier.js:L2");
        expect(review).toContain("tier.js:L2");
        const refs = (await handleReferences({ action: "references", symbol: ".active" }, deps)).content[0].text;
        expect(refs).toContain('[JS?] if (user.status === "active") return 1;');
        expect(refs).toContain("[JS?] = the name only appears as a word inside a JS string");
    });
});
