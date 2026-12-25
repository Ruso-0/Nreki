import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NrekiEngine } from "../src/engine.js";
import { handleFastGrep } from "../src/handlers/navigate.js";
import type { NavigateParams } from "../src/router.js";
import { partsOf } from "./router-parts.js";

const cleanups: Array<() => void> = [];
afterEach(() => {
    vi.restoreAllMocks();
    for (const clean of cleanups.splice(0)) clean();
});

async function project(cold = false) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-grep-options-"));
    const engine = new NrekiEngine({ watchPaths: [root], dbPath: path.join(root, ".nreki.db") });
    cleanups.push(() => { engine.shutdown(); fs.rmSync(root, { recursive: true, force: true }); });
    fs.mkdirSync(path.join(root, "lib"));
    const files = {
        "a.js": "export const tag = 'MARKER other';",
        "b.ts": "export const tag = 'MARKER outside';",
        "lib/foo.ts": [
            "// leading", "export const a = 'MARKER one';", "export const b = 'MARKER two';",
            "export const c = 3;", "// trailing", "// far away",
        ].join("\r\n"),
        "lib/foo.md": "first line\nMARKER markdown\nlast line",
        "lib/.env": "SECRET=MARKER",
    };
    for (const [file, body] of Object.entries(files)) fs.writeFileSync(path.join(root, file), body);
    if (cold) {
        await engine.initialize();
        vi.spyOn(engine, "ensureIndexedBackground").mockReturnValue(false);
        vi.spyOn(engine, "ensureIndexed").mockResolvedValue(undefined);
        vi.spyOn(engine, "hasFreshIndex").mockReturnValue(false);
    } else await engine.ensureIndexed();
    return async (params: Partial<NavigateParams>) => {
        const response = await handleFastGrep({ action: "fast_grep", query: "MARKER", ...params }, partsOf(engine));
        return response.content[0].text;
    };
}

describe("fast_grep file selection and neighbouring lines", () => {
    it.each([false, true])("intersects path and glob before the hit cap (cold=%s)", async cold => {
        const grep = await project(cold);
        const text = await grep({ path: "lib", glob: "*.ts", context_lines: 1, limit: 1 });
        expect(text).toContain("lib/foo.ts");
        expect(text).toContain("// leading");
        expect(text).not.toMatch(/MARKER (outside|other|markdown)|SECRET=/);
        if (cold) expect(text).toContain("partial coverage");
    });
    it("keeps neighbouring hits in order with no duplicates and unchanged totals", async () => {
        const grep = await project();
        const params = { glob: "lib/**/*.{ts,js}", context_lines: 2 };
        const text = await grep(params);
        expect(text).toMatch(/leading[\s\S]+MARKER one[\s\S]+MARKER two[\s\S]+const c[\s\S]+trailing/);
        for (const label of ["leading", "MARKER one", "MARKER two", "const c", "trailing"]) {
            expect(text.split(label)).toHaveLength(2);
        }
        expect(text).not.toMatch(/far away|MARKER outside|markdown/);
        expect(await grep({ ...params, group_by: "count", regex: true })).toContain("Exact total: 2 occurrence(s)");
        expect(await grep({ glob: "*.ts" })).not.toContain("// leading");
    });
    it("filters text files, counts only those searched and rejects malformed options", async () => {
        const grep = await project();
        const doc = await grep({ glob: "*.md", context_lines: 1, regex: true, limit: 1 });
        expect(doc).toMatch(/first line[\s\S]+MARKER markdown[\s\S]+last line/);
        expect(doc).not.toContain("foo.ts");
        expect(await grep({ glob: "*.md", query: "absent" })).toContain("0 indexed code files and 1 text file");
        expect(await grep({ glob: "**/*" })).not.toContain("SECRET=");
        expect(await grep({ glob: "" })).toContain("Invalid glob");
        expect(await grep({ context_lines: 11 })).toContain("context_lines must");
    });
});
