import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NrekiKernel } from "../src/kernel/nreki-kernel.js";

const roots: string[] = [];
afterEach(() => {
    for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
});

function setup(original: string, freshClone = false) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-contract-positions-"));
    roots.push(root);
    if (freshClone) fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ dependencies: { "schema-lib": "1" } }));
    fs.writeFileSync(path.join(root, "tsconfig.json"), JSON.stringify({
        compilerOptions: { target: "ES2022", strict: true, types: [] }, files: ["api.ts"],
    }));
    fs.writeFileSync(path.join(root, "api.ts"), original);
    const kernel = new NrekiKernel();
    kernel.boot(root, "project");
    return { root, kernel };
}

function project(original: string) {
    const { root, kernel } = setup(original);
    return async (proposedContent: string) => {
        const result = await kernel.previewAtomicBatch([{ targetFile: "api.ts", proposedContent }]);
        expect(result.structured ?? []).toEqual([]);
        expect(fs.readFileSync(path.join(root, "api.ts"), "utf8")).toBe(original);
        return result.regressions ?? [];
    };
}

describe("exported types keep their guarantees at each position", () => {
    it("does not hide real implicit or inferred any behind a missing dependency", async () => {
        const { kernel } = setup("export const seed = 1;", true);
        const check = (proposedContent: string) => kernel.previewAtomicBatch([{ targetFile: "api.ts", proposedContent }]);
        const dependency = [
            "import { schema } from 'schema-lib';",
            "export const rule = schema.make().transform((list) => list.map((id) => id.trim()));",
            "function inside() { return schema.make().transform(({ x }) => x); }",
        ].join("\n");
        const missing = await check(dependency);
        expect(missing.safe, missing.errorText).toBe(true);
        const parsed = await check(dependency + "\nexport const result = JSON.parse('42');");
        expect(parsed.regressions?.map(r => r.symbol)).toEqual(["result"]);
        const implicit = await check(dependency + "\nfunction untyped(input, { raw }) { return raw || input; }");
        expect(implicit.structured?.map(e => e.code).sort()).toEqual(["TS7006", "TS7031"]);
        const nested = await check(dependency + "\nschema.run(() => { function local(x) { return x; } });");
        expect(nested.structured?.map(e => e.code)).toEqual(["TS7006"]);
        const untypedArray = await check(dependency + "\nfunction local() { const rows = []; return rows; }");
        expect(untypedArray.structured?.map(e => e.code).sort()).toEqual(["TS7005", "TS7034"]);
        const indexed = await check(dependency + "\nfunction local(record: { id: number }, key: string) { return record[key]; }");
        expect(indexed.structured?.map(e => e.code), indexed.errorText).toEqual(["TS7053"]);
    });

    it("fixing one field cannot pay for a new unknown or an inferred any in a different field", async () => {
        const check = project([
            "export interface Entry { detail?: unknown; id: string }",
            "export const cfg = { detail: JSON.parse('1'), id: 1 };",
            "export class Repo { legacy(): unknown { return 1; } id(): number { return 1; } }",
        ].join("\n"));
        const result = await check([
            "export interface Entry { detail?: string; id: unknown }",
            "export const cfg = { detail: 1, id: JSON.parse('1') };",
            "export class Repo { legacy(): number { return 1; } id(): unknown { return 1; } }",
        ].join("\n"));
        expect(result.map(r => r.symbol).sort()).toEqual(["Entry", "Repo", "cfg"]);
        expect(result.find(r => r.symbol === "Entry")?.newType).toContain("id: unknown");
    });

    it("a new exported class or object cannot hide an opaque return behind a public method", async () => {
        const check = project("export const seed = 1;");
        const result = await check([
            "export class Repo { async load(): Promise<unknown> { return 1; } }",
            "export const service = { load(): unknown { return 1; } };",
            "export const other = { load: (): unknown => 1 };",
        ].join("\n"));
        expect(result.map(r => r.symbol).sort()).toEqual(["Repo", "other", "service"]);
    });

    it("keeps prior unknowns, input validation, private helpers and new optional metadata legal", async () => {
        const before = "export interface Entry { id: number; raw: unknown }\n"
            + "export class Parser { parse(x: number) { return x; } }";
        const check = project(before);
        const result = await check([
            "export interface Entry { raw: unknown; id: number; debug?: unknown }",
            "export class Parser { parse(x: unknown) { return typeof x === 'number' ? x : 0; } }",
            "export class Importer { private input(): unknown { return 1; }",
            "    parse() { const x = this.input(); return typeof x === 'number' ? x : 0; } }",
        ].join("\n"));
        expect(result).toEqual([]);
    });
});
