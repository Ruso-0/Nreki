import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { AstSandbox } from "../src/ast-sandbox.js";
import { CircuitBreaker } from "../src/circuit-breaker.js";
import { NrekiEngine } from "../src/engine.js";
import { NrekiKernel } from "../src/kernel/nreki-kernel.js";
import { TokenMonitor } from "../src/monitor.js";
import { handleNavigate, type RouterDependencies } from "../src/router.js";

describe("prepare_refactor resolves the declaration before finding callers", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-refactor-scope-"));
    const engine = new NrekiEngine({ watchPaths: [root], dbPath: path.join(root, ".nreki.db") });
    const deps: RouterDependencies = {
        engine, kernel: new NrekiKernel(), nrekiMode: "file", monitor: new TokenMonitor(),
        circuitBreaker: new CircuitBreaker(root), sandbox: new AstSandbox(),
    };
    const prepare = (file?: string, active = deps) => handleNavigate("prepare_refactor", {
        action: "prepare_refactor", symbol: "price", path: file,
    }, active);

    beforeAll(async () => {
        fs.mkdirSync(path.join(root, "shop"));
        fs.writeFileSync(path.join(root, "tsconfig.json"), '{"compilerOptions":{"strict":true,"types":[]}}');
        fs.writeFileSync(path.join(root, "archive.ts"), "export function price() { return 42; }");
        fs.writeFileSync(path.join(root, "invoice.py"), "def calculate_tax(value):\n    return value * 2\n");
        fs.writeFileSync(path.join(root, "shop/math.ts"), "export function price(n: number) { return n * 4; }");
        fs.writeFileSync(path.join(root, "bill.ts"), 'import { price } from "./shop/math";\nexport const total = price(2);');
        fs.writeFileSync(path.join(root, "quotes.ts"),
            "export class Cart { quote() { return 1; } }\nexport class Invoice { quote() { return 2; } }");
        fs.writeFileSync(path.join(root, "alias.ts"),
            'import { price as cost } from "./shop/math"; export const net = cost(1) + cost(3);');
        await engine.ensureIndexed();
    });
    afterAll(() => {
        engine.shutdown();
        deps.sandbox.shutdown();
        fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
    });

    it("selects either file and keeps callers outside the source directory", async () => {
        for (const file of ["shop/math.ts", "shop", path.join(root, "shop/math.ts")]) {
            const result = await prepare(file);
            const text = result.content[0].text;
            expect(result.isError, text).toBeFalsy();
            expect(text).toContain("shop/math.ts");
            expect(text).toContain("bill.ts");
            expect(text).toContain("price(2)");
            expect(text).not.toContain("archive.ts");
        }
        const other = (await prepare("archive.ts")).content[0].text;
        expect(other).toContain("archive.ts");
        expect(other).not.toContain("bill.ts");
    });

    it("counts an aliased import once, keeps both calls and prints each source line once", async () => {
        const text = (await prepare("shop/math.ts")).content[0].text;
        expect(text).toContain("alias.ts (3 usages)");
        expect(text.split("price as cost")).toHaveLength(2);
        expect(text).toContain("Module import");
        expect(text).toContain("Function call");
        expect(text).not.toContain("will break");
    });

    it("reports ambiguous definitions instead of simulating the first one", async () => {
        for (const active of [deps, { ...deps, kernel: undefined }]) {
            const text = (await prepare(undefined, active)).content[0].text;
            expect(text).toContain("archive.ts:L1");
            expect(text).toContain("shop/math.ts:L1");
            expect(text).toContain("path");
            expect(text).not.toContain("Refactor Simulator");
            expect(text).not.toContain("Safe to change");
        }
    });

    it("does not silently widen the search when given a caller or an invalid path", async () => {
        const caller = (await prepare("bill.ts")).content[0].text;
        expect(caller).toContain('Not defined in "bill.ts"');
        expect(caller).not.toContain("Refactor Simulator");
        for (const file of ["missing.ts", "../outside.ts"]) {
            const result = await prepare(file);
            expect(result.isError).toBe(true);
            expect(result.content[0].text).not.toContain("archive.ts");
        }
    });

    it("warns when two methods still share a name in the requested file", async () => {
        const result = await handleNavigate("prepare_refactor", {
            action: "prepare_refactor", symbol: "quote", path: "quotes.ts",
        }, deps);
        const text = result.content[0].text;
        expect(text).toContain("Multiple definitions");
        expect(text).toContain("quotes.ts:L1");
        expect(text).toContain("quotes.ts:L2");
        expect(text).not.toContain("Refactor Simulator");
    });

    it("declares the name search without asking a partial program for references", async () => {
        const kernel = new NrekiKernel();
        kernel.setShadows(new Map(), new Set(), []);
        kernel.boot(root, "hologram");
        const text = (await prepare("shop/math.ts", { ...deps, kernel, nrekiMode: "hologram" })).content[0].text;
        expect(text).toContain("not checked by TypeScript");
        expect(text).toContain("hologram");
        expect(text).toContain("bill.ts");
        expect(text).not.toContain("Refactor Simulator");
    });

    it("does not start TypeScript to search a large workspace or a Python definition", async () => {
        const kernel = new NrekiKernel();
        const boot = vi.spyOn(kernel, "boot");
        const impact = vi.spyOn(kernel, "predictBlastRadius");
        const large = await prepare("shop/math.ts", { ...deps, kernel, nrekiMode: "hologram" });
        expect(large.content[0].text).toContain("bill.ts");
        expect(large.content[0].text).toContain("not checked by TypeScript");
        expect(boot).not.toHaveBeenCalled();
        const python = await handleNavigate("prepare_refactor", {
            action: "prepare_refactor", symbol: "calculate_tax", path: "invoice.py",
        }, { ...deps, kernel });
        expect(python.content[0].text).toContain("invoice.py");
        expect(python.content[0].text).toContain("not checked by TypeScript");
        expect(boot).not.toHaveBeenCalled();
        expect(impact).not.toHaveBeenCalled();
    });

    it("labels name-only matches when the kernel is unavailable", async () => {
        const text = (await prepare("shop/math.ts", { ...deps, kernel: undefined })).content[0].text;
        expect(text).toContain("Name matches");
        expect(text).toContain("bill.ts");
        expect(text).not.toContain("Safe to change");
    });
});
