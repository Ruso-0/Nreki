import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { NrekiKernel } from "../src/kernel/nreki-kernel.js";

describe("TypeScript code actions applied during edits", () => {
    const base = "class Base { run() {} }\n";
    const check = async (code: string, insertion?: string) => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-fixes-"));
        const targetFile = path.join(root, "test.ts");
        try {
            fs.writeFileSync(path.join(root, "tsconfig.json"), JSON.stringify({
                compilerOptions: { strict: true, types: [], target: "ES2022", noImplicitOverride: true },
            }));
            fs.writeFileSync(targetFile, base);
            const kernel = new NrekiKernel();
            kernel.boot(root, "project");
            const result = await kernel.interceptAtomicBatch([{ targetFile, proposedContent: base + code }]);
            expect(result.safe, result.errorText).toBe(insertion !== undefined);
            if (insertion !== undefined) {
                await kernel.commitToDisk();
                expect(fs.readFileSync(targetFile, "utf8")).toBe(base + insertion);
            } else {
                expect(fs.readFileSync(targetFile, "utf8")).toBe(base);
            }
        } finally {
            fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
        }
    };

    it("adds a missing override", () =>
        check("class Sub extends Base { run() {} }", "class Sub extends Base { override run() {} }"));
    it("never removes an invalid override", () => check("class Sub extends Base { override typo() {} }"));
    it("supplies the omitted void type parameter", () =>
        check("new Promise(resolve => resolve());", "new Promise<void>(resolve => resolve());"));
    it("never widens an explicit promise", () => check("new Promise<number>(resolve => resolve());"));
});
