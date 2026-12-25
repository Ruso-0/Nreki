import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NrekiEngine } from "../src/engine.js";
import { handleFastGrep } from "../src/handlers/navigate.js";
import type { NavigateParams } from "../src/router.js";
import { partsOf } from "./router-parts.js";

describe("fast_grep symbol_ranges", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "fg-range-"));
    const engine = new NrekiEngine({ dbPath: ":memory:", watchPaths: [root] });
    beforeAll(async () => {
        fs.writeFileSync(path.join(root, "file.ts"), [
            "export class Sample {", "    find() {", "        const x = 'needle';", "        return x;", "    }", "}",
            "export function one() { return 'alone'; }", "// topLevelNote", "",
        ].join("\r\n"));
        fs.writeFileSync(path.join(root, "other.md"), "needle");
        await engine.ensureIndexed();
    });
    afterAll(() => {
        engine.shutdown();
        fs.rmSync(root, { recursive: true, force: true, maxRetries: 8 });
    });

    async function grep(extra: Partial<NavigateParams> = {}) {
        return (await handleFastGrep({ action: "fast_grep", query: "needle", ...extra }, partsOf(engine))).content[0].text;
    }

    it.each([false, true])("keeps the match line and adds only the innermost named range (regex=%s)", async regex => {
        const plain = await grep({ regex });
        expect(await grep({ regex, symbol_ranges: false })).toBe(plain);
        const ranged = await grep({ regex, symbol_ranges: true });
        expect(ranged).toContain("(L3): const x = 'needle'; [L2-L5]");
        expect(ranged.replace(" [L2-L5]", "")).toBe(plain);
        expect(await grep({ regex, symbol_ranges: true, context_lines: 1 })).toContain("[L2-L5]");
    });

    it("uses inclusive ends and does not invent a range for unowned lines", async () => {
        expect(await grep({ query: "alone", symbol_ranges: true })).toContain("[L7-L7]");
        expect(await grep({ query: "topLevelNote", symbol_ranges: true })).not.toMatch(/\[L\d+-L\d+\]/);
    });

    it.each(["count", "file", "match"])("leaves %s inventories unchanged", async group_by => {
        expect(await grep({ group_by, symbol_ranges: true })).toBe(await grep({ group_by }));
    });
});
