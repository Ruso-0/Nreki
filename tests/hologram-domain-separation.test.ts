import { describe, it, expect, afterEach } from "vitest";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { NrekiKernel } from "../src/kernel/nreki-kernel.js";
import { TsCompilerWrapper } from "../src/kernel/backends/ts-compiler-wrapper.js";

function createTempProject(files: Record<string, string>): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-holo-domain-"));
    for (const [filePath, content] of Object.entries(files)) {
        const fullPath = path.join(dir, filePath);
        const dirName = path.dirname(fullPath);
        if (!fs.existsSync(dirName)) fs.mkdirSync(dirName, { recursive: true });
        fs.writeFileSync(fullPath, content);
    }
    fs.writeFileSync(path.join(dir, "tsconfig.json"), JSON.stringify({
        compilerOptions: {
            target: "ES2022", module: "commonjs", strict: true,
            noEmit: true, esModuleInterop: true, rootDir: ".", skipLibCheck: true,
        },
        include: ["./**/*.ts"],
        exclude: ["node_modules", "dist"],
    }));
    return dir;
}

const toPosix = (p: string) => path.normalize(p).replace(/\\/g, "/");

describe("hologram domain separation", () => {
    let dir: string;

    afterEach(() => {
        if (dir) {
            try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
        }
    });

    it("resolves a hidden source and its imports without changing the edit program", () => {
        dir = createTempProject({
            "api.ts": 'import { label } from "./data"; export const title = label;',
            "data.ts": 'export const label = "visible";',
        });
        const kernel = new NrekiKernel();
        kernel.setShadows(new Map(), new Set(), []);
        kernel.boot(dir, "hologram");
        const before = kernel.getProgram();
        expect(kernel.getTypeShape("api.ts", "title")).toContain("visible");
        expect(kernel.getTypeShape("api.ts", "absent")).toBeNull();
        expect(kernel.getProgram()).toBe(before);
        expect(kernel.hasRootName(toPosix(path.join(dir, "api.ts")))).toBe(false);
    });

    it.each<"file" | "project" | "hologram">(["file", "project", "hologram"])("uses the file's own paths and declarations in %s mode", mode => {
        dir = createTempProject({
            "shop/tsconfig.json": JSON.stringify({
                compilerOptions: { paths: { "@data": ["./data.ts"] }, types: [], strict: true },
                include: ["."],
            }),
            "shop/data.ts": "export interface Customer { id: number } export declare function find(): Customer;",
            "shop/order.ts": 'import { type Customer, find } from "@data"; export const first = find(); export const zone = locationCode;',
            "shop/env.d.ts": 'declare const locationCode: "shop";',
            "root.d.ts": 'declare const locationCode: "root";',
        });
        const kernel = new NrekiKernel();
        if (mode === "hologram") kernel.setShadows(new Map(), new Set(), ["root.d.ts"]);
        kernel.boot(dir, mode);
        const before = kernel.getProgram();
        expect(kernel.getTypeShape("shop/order.ts", "first")).toBe("const first: Customer");
        expect(kernel.getTypeShape("shop/order.ts", "zone")).toBe('const zone: "shop"');
        expect(kernel.getProgram()).toBe(before);
    });

    it("includes ambient declarations even when the inspected file imports nothing", () => {
        dir = createTempProject({
            "env.d.ts": 'declare const release: "stable";',
            "app.ts": "export const channel = release;",
        });
        const kernel = new NrekiKernel();
        kernel.setShadows(new Map(), new Set(), ["env.d.ts"]);
        kernel.boot(dir, "hologram");
        expect(kernel.getTypeShape("app.ts", "channel")).toBe('const channel: "stable"');
    });

    it("keeps one symbol identity for a linked package in a workspace opened through another link", () => {
        dir = createTempProject({
            "real/tsconfig.json": '{"compilerOptions":{"module":"CommonJS","types":[]}}',
            "real/pkg/index.ts": 'export declare const key: unique symbol;',
            "real/app.ts": [
                'import { key } from "./pkg";',
                'import { key as installed } from "linked";',
                'declare function match(value: typeof key): "same";',
                'declare function match(value: symbol): "different";',
                'export const identity = match(installed);',
            ].join("\n"),
        });
        const real = path.join(dir, "real"), opened = path.join(dir, "opened");
        fs.mkdirSync(path.join(real, "node_modules"));
        fs.symlinkSync(path.join(real, "pkg"), path.join(real, "node_modules", "linked"), "junction");
        fs.symlinkSync(real, opened, "junction");
        const kernel = new NrekiKernel();
        kernel.setShadows(new Map(), new Set(), []);
        kernel.boot(opened, "hologram");
        expect(kernel.getTypeShape("app.ts", "identity")).toBe('const identity: "same"');
    });

    it("distinguishes missing compiler state from a missing declaration", () => {
        const compiler = new TsCompilerWrapper();
        expect(() => compiler.getTypeShape("app.ts", "price")).toThrow("TypeScript program unavailable");
    });

    it("38. predictBlastRadius throws in hologram mode", () => {
        dir = createTempProject({
            "api.ts": `export function init(): void {}`,
        });

        const kernel = new NrekiKernel();
        kernel.setShadows(new Map(), new Set(), []);
        kernel.boot(dir, "hologram");

        expect(() => kernel.predictBlastRadius("api.ts", "init")).toThrow(
            "Cannot use predictBlastRadius in hologram mode",
        );
    });

    it("39. predictBlastRadius works in project mode (not hologram)", () => {
        dir = createTempProject({
            "api.ts": `export function init(): void {}`,
            "consumer.ts": `import { init } from "./api";\ninit();`,
        });

        const kernel = new NrekiKernel();
        kernel.boot(dir, "project");

        // Should not throw in project mode
        const result = kernel.predictBlastRadius(
            path.join(dir, "api.ts"),
            "init",
        );
        expect(result).toBeDefined();
        expect(typeof result.report).toBe("string");
    });

    it("40. interceptAtomicBatch works with shadows", async () => {
        dir = createTempProject({
            "types.ts": `export interface User { name: string; age: number; }`,
            "handler.ts": [
                `import { User } from "./types";`,
                `export function greet(u: User): string { return u.name; }`,
            ].join("\n"),
        });

        const typesPath = toPosix(path.resolve(dir, "types.ts"));
        const shadow = `export interface User { name: string; age: number; }`;

        const kernel = new NrekiKernel();
        kernel.setShadows(
            new Map([[typesPath, shadow]]),
            new Set([toPosix(path.resolve(dir, "handler.ts"))]),
            [],
        );
        kernel.boot(dir, "hologram");

        // Valid edit: handler still uses User correctly
        const result = await kernel.interceptAtomicBatch([{
            targetFile: path.join(dir, "handler.ts"),
            proposedContent: [
                `import { User } from "./types";`,
                `export function greet(u: User): string {`,
                `  return "Hello " + u.name + " (age " + u.age + ")";`,
                `}`,
            ].join("\n"),
        }]);
        expect(result.safe).toBe(true);
        await kernel.rollbackAll();

        // Breaking edit: wrong property access
        const result2 = await kernel.interceptAtomicBatch([{
            targetFile: path.join(dir, "handler.ts"),
            proposedContent: [
                `import { User } from "./types";`,
                `export function greet(u: User): string {`,
                `  return u.nonExistent;`,
                `}`,
            ].join("\n"),
        }]);
        expect(result2.safe).toBe(false);
    });
});
