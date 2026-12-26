import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ImportQuery, jsDeclarationSite, jsImportBindings } from "../src/utils/import-origin.js";

let root: string;
const file = (name: string) => path.join(root, name);
const write = (name: string, body: string) => fs.writeFileSync(file(name), body);
const site = (name: string, query = new ImportQuery(), source = "./public.js") =>
    jsDeclarationSite(root, file("use.ts"), source, name, query);

beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "imports-")); });
afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
});

it("follows aliases through cycles in statement order and never follows a star for default", () => {
    write("public.ts", 'export * from "./loop.js"; export { second as fee } from "./second.js";');
    write("loop.ts", 'export * from "./public.js"; export * from "./first.js";');
    write("first.ts", 'export default function a() {} export const fee = 1;');
    write("second.ts", "export const second = 2;");
    const query = new ImportQuery();
    expect(site("fee", query)).toEqual({ file: file("first.ts"), name: "fee" });
    expect(site("default", query)).toBeNull();
    expect(site("absent", query)).toBeNull();
    write("public.ts", 'export { fee } from "./missing.js"; export * from "./first.js";');
    expect(site("fee")).toBeNull(); // First named export wins even if unresolved.
    write("public.ts", 'import cost from "./first.js"; export { cost as fee }; export default cost;');
    for (const name of ["fee", "default"]) expect(site(name)).toEqual({ file: file("first.ts"), name: "a" });
    write("public.ts", 'export default function() {}');
    expect(site("default")).toBeNull();
});

it("reads once per request, rechecks the actual bytes and does not reuse a denied or removed file", () => {
    write("public.ts", 'export { a as fee, extra } from "./real.js";');
    const old = "export const a = 1, extra = 2;";
    write("real.ts", old);
    const stamp = new Date(1700000000000);
    fs.utimesSync(file("real.ts"), stamp, stamp);
    const original = fs.readFileSync;
    let reads = 0, denied = false;
    vi.spyOn(fs, "readFileSync").mockImplementation((name, options) => {
        if (name === file("real.ts")) {
            reads++;
            if (denied) throw Object.assign(new Error("denied"), { code: "EACCES" });
        }
        return original(name, options);
    });
    const query = new ImportQuery();
    expect(site("fee", query)?.name).toBe("a");
    expect(site("extra", query)?.name).toBe("extra");
    expect(reads).toBe(1);
    denied = true;
    const blocked = new ImportQuery();
    expect(site("fee", blocked)).toBeNull();
    expect(site("extra", blocked)).toBeNull();
    expect(reads).toBe(2);
    denied = false;
    expect(site("fee")?.name).toBe("a");
    write("real.ts", old.replace(" a ", " b "));
    fs.utimesSync(file("real.ts"), stamp, stamp);
    expect(site("fee")).toBeNull();
    expect(site("extra")?.name).toBe("extra");
    fs.unlinkSync(file("real.ts"));
    expect(site("extra")).toBeNull();
});

it("resolves paths afresh when the source file is unchanged and isolates returned bindings", () => {
    const text = 'import { item as cost } from "./items"; export default cost;';
    write("public.ts", text);
    fs.mkdirSync(file("items"));
    write("items/index.ts", "export const item = 1;");
    const query = new ImportQuery();
    jsImportBindings(file("public.ts"), text, query)[0].source = "./foreign";
    expect(site("default", query)?.file).toBe(file("items/index.ts"));
    write("items.ts", "export const item = 2;");
    expect(site("default")?.file).toBe(file("items.ts"));
    expect(jsImportBindings(file("public.ts"), text)[0].source).toBe("./items");
});

it("goes by the configs that there are now, also the one that the root sends to", () => {
    const app = (folder: string): string => JSON.stringify({ compilerOptions: { module: "ESNext", moduleResolution: "Bundler", paths: { "#shop": [folder] } } });
    const writeAt = (name: string, body: string, second: number): void => { write(name, body); fs.utimesSync(file(name), second, second); };
    write("one.ts", "export const fee = 1;");
    write("two.ts", "export const fee = 2;");
    const found = (): string | undefined => jsDeclarationSite(root, file("use.ts"), "#shop", "fee", new ImportQuery())?.file;
    expect(found()).toBeUndefined();
    writeAt("tsconfig.json", '{"files":[],"references":[{"path":"./tsconfig.app.json"}]}', 1);
    expect(found()).toBeUndefined();
    writeAt("tsconfig.app.json", app("./one.ts"), 1);
    expect(found()).toBe(file("one.ts"));
    writeAt("tsconfig.app.json", app("./two.ts"), 2);
    expect(found()).toBe(file("two.ts"));
    fs.rmSync(file("tsconfig.app.json"));
    expect(found()).toBeUndefined();
});

it("keeps a root with include and skips a broken preferred reference when the root delegates", () => {
    const references = [{ path: "./tsconfig.app.json" }, { path: "./tsconfig.lib.json" }];
    const options = (target: string) => ({ paths: { "#shop": [target] } });
    write("root.ts", "export const fee = 1;");
    write("lib.ts", "export const fee = 2;");
    write("tsconfig.lib.json", JSON.stringify({ compilerOptions: options("./lib.ts") }));
    write("tsconfig.app.json", "{");
    write("tsconfig.json", JSON.stringify({
        files: [], include: ["*.ts"], references, compilerOptions: options("./root.ts"),
    }));
    expect(site("fee", new ImportQuery(), "#shop")?.file).toBe(file("root.ts"));
    write("tsconfig.json", JSON.stringify({ files: [], references }));
    expect(site("fee", new ImportQuery(), "#shop")?.file).toBe(file("lib.ts"));
});

it("evicts by estimated bytes in least-recently-used order and skips an oversized summary", () => {
    const tables = ImportQuery["tables"];
    const body = (size: number) => 'import item from "' + "x".repeat(size) + '";';
    const add = (name: string, size: number) => jsImportBindings(file(name), body(size));
    const third = Math.floor(ImportQuery["limit"] / 5);
    add("a.ts", third);
    add("b.ts", third);
    add("a.ts", third);
    add("c.ts", third);
    expect(tables.has(file("a.ts"))).toBe(true);
    expect(tables.has(file("b.ts"))).toBe(false);
    expect(tables.has(file("c.ts"))).toBe(true);
    add("large.ts", ImportQuery["limit"] / 2);
    expect(tables.has(file("large.ts"))).toBe(false);
    expect(ImportQuery["used"]).toBeLessThanOrEqual(ImportQuery["limit"]);
    expect(ImportQuery["used"]).toBe([...tables.values()].reduce((n, t) => n + t.bytes, 0));
});
