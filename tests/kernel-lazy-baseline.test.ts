import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { NrekiKernel } from "../src/kernel/nreki-kernel.js";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }); });

describe("project mode takes its baseline when an edit needs it, not on every change on disk", () => {
    it("an outside change costs no full check, and the next edit still tells old errors from new ones", async () => {
        const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "nreki-lazy-baseline-")));
        dirs.push(root);
        const write = (rel: string, text: string) => { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), text); };
        write("tsconfig.json", JSON.stringify({ compilerOptions: { strict: true, types: [], skipLibCheck: true }, include: ["src"] }));
        write("src/a.ts", "export function f(x: number): number { return x; }\n");
        write("src/b.ts", 'import { f } from "./a";\nexport const y = f(1);\n');
        const kernel = new NrekiKernel();
        kernel.boot(root, "project");
        // A native tool breaks b.ts: that error is the disk's now, not the next edit's.
        write("src/b.ts", 'import { f } from "./a";\nexport const y: string = f(1);\n');
        const started = performance.now();
        await kernel.notifyExternalChange([path.join(root, "src/b.ts")]);
        expect(performance.now() - started).toBeLessThan(2000);
        const clean = await kernel.interceptAtomicBatch([{ targetFile: "src/a.ts", proposedContent: "export function f(x: number): number { return x + 1; }\n" }]);
        expect(clean.safe).toBe(true);
        await kernel.rollbackAll();
        const broken = await kernel.interceptAtomicBatch([{ targetFile: "src/a.ts", proposedContent: "export function f(x: number, z: number): number { return x + z; }\n" }]);
        expect(broken.safe).toBe(false);
        expect(broken.structured?.map(e => e.code)).toEqual(["TS2554"]);
        await kernel.rollbackAll();
    });
});
