import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { NrekiEngine } from "../src/engine.js";
import { handleContext } from "../src/handlers/context-pack.js";
import type { RouterDependencies } from "../src/router.js";

// The file changes on disk while the index still holds the old bytes (no watcher runs here),
// so context re-indexes it and must find the asked symbol in the new version.
describe("context after a file changed before re-indexing", () => {
    let root: string;
    let engine: NrekiEngine;
    const pad = Array.from({ length: 200 }, (_, i) => `export const pad_${i} = ${i};`).join("\n");
    const widgets = (betaClass: string, betaBody: string) => `${pad}
export class Alpha {
    render(): string {
        return "ALPHA_BODY";
    }
}
export class ${betaClass} {
    render(): string {
        return "${betaBody}";
    }
}
`;
    const context = async (query: string) =>
        (await handleContext({ action: "context", query }, { engine } as RouterDependencies)).content[0].text;

    beforeEach(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-remap-"));
        engine = new NrekiEngine({ watchPaths: [root], dbPath: path.join(root, ".nreki.db") });
    });
    afterEach(() => {
        engine.shutdown();
        fs.rmSync(root, { recursive: true, force: true });
    });

    it("shows the edited Beta.render, never the Alpha.render above it", async () => {
        const file = path.join(root, "widgets.ts");
        fs.writeFileSync(file, widgets("Beta", "BETA_BODY"));
        await engine.ensureIndexed();
        fs.writeFileSync(file, widgets("Beta", "BETA_BODY_V2"));
        const text = await context("Beta.render");
        expect(text).toContain("BETA_BODY_V2");
        expect(text).not.toContain("ALPHA_BODY");
    });

    it("drops Beta.render once Beta was renamed to Gamma, and says so", async () => {
        const file = path.join(root, "widgets.ts");
        fs.writeFileSync(file, widgets("Beta", "BETA_BODY"));
        await engine.ensureIndexed();
        fs.writeFileSync(file, widgets("Gamma", "GAMMA_BODY"));
        const text = await context("Beta.render");
        expect(text).not.toContain("ALPHA_BODY");
        expect(text).not.toContain("GAMMA_BODY");
        expect(text).not.toContain("BETA_BODY");
        expect(text).toContain("Beta.render (widgets.ts)");
    });

    it("keeps same-named Rust trait methods apart by their position", async () => {
        const file = path.join(root, "meter.rs");
        const source = (debugBody: string) => `use std::fmt;
pub struct Meter(u32);
impl fmt::Display for Meter {
    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result {
        write!(f, "DISPLAY_BODY")
    }
}
impl fmt::Debug for Meter {
    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result {
        write!(f, "${debugBody}")
    }
}
${Array.from({ length: 200 }, (_, i) => `pub const PAD_${i}: u32 = ${i};`).join("\n")}
`;
        fs.writeFileSync(file, source("DEBUG_BODY"));
        await engine.ensureIndexed();
        fs.writeFileSync(file, source("DEBUG_BODY_V2"));
        const text = await context("Meter::fmt");
        expect(text).toContain("DISPLAY_BODY");
        expect(text).toContain("DEBUG_BODY_V2");
        expect(text).not.toContain("\"DEBUG_BODY\"");
    });
});
