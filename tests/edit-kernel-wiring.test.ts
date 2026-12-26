import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { NrekiEngine } from "../src/engine.js";
import { NrekiKernel } from "../src/kernel/nreki-kernel.js";
import { handleEdit, handleBatchEdit } from "../src/handlers/code/edit.js";
import { handleUndo } from "../src/handlers/code/utils.js";
import { handleTypeShape } from "../src/handlers/navigate.js";
import { validateNativeEdit } from "../src/hooks/native-edit-validator.js";
import { batchSemanticEdit } from "../src/semantic-edit.js";
import { partsOf } from "./router-parts.js";

const cleanup: Array<() => void> = [];
afterEach(() => {
    vi.restoreAllMocks();
    for (const close of cleanup.splice(0).reverse()) close();
});

const original = "export function count(): number { return 1; }\n";
const replacement = { path: "total.ts", symbol: "count", new_code: original.replace("1", "2") };

async function fixture() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-edit-kernel-"));
    const file = path.join(root, "total.ts");
    fs.writeFileSync(file, original);
    fs.writeFileSync(path.join(root, "usage.ts"), 'import { count } from "#lib"; export const value: number = count();\n');
    fs.writeFileSync(path.join(root, "tsconfig.json"), JSON.stringify({
        compilerOptions: {
            module: "ESNext", moduleResolution: "Bundler", target: "ES2022", strict: true,
            types: [], paths: { "#lib": ["./total.ts"] },
        },
        include: ["*.ts"],
    }));
    const engine = new NrekiEngine({ watchPaths: [root], dbPath: path.join(root, ".nreki.db") });
    const kernel = new NrekiKernel();
    const deps = partsOf(engine, { kernel, nrekiMode: "file" });
    cleanup.push(() => {
        engine.shutdown();
        deps.sandbox.shutdown();
        fs.rmSync(root, { recursive: true, force: true, maxRetries: 10 });
    });
    await engine.initialize();
    // Only the compiler's path mapping finds usage.ts.
    vi.spyOn(engine, "findDependents").mockResolvedValue([]);
    return { root, file, deps, kernel, engine };
}

it("checks the return contract in a standalone batch before writing", async () => {
    const { root, file, deps, engine } = await fixture();
    const result = await batchSemanticEdit([{
        path: "total.ts", symbol: "count", mode: "replace",
        new_code: "export function count(): object { return {}; }",
    }], engine.getParser(), deps.sandbox, root);
    expect(result.error).toContain("count");
    expect(fs.readFileSync(file, "utf8")).toBe(original);
});

it("native preview includes compiler-only importers and returns their diagnostics", async () => {
    const { deps, file } = await fixture();
    const result = await validateNativeEdit({
        tool_name: "Write", tool_input: {
            file_path: file, content: 'export function count(): string { return "one"; }',
        },
    }, deps);
    expect(result.status).toBe("deny");
    expect(result.error).toContain("usage.ts");
    expect(fs.readFileSync(file, "utf8")).toBe(original);
});

it("the file-mode handler checks compiler-only importers and reports stricter configs", async () => {
    const { deps, kernel, file } = await fixture();
    const result = await handleEdit({
        action: "edit", ...replacement, new_code: 'export function count(): string { return "one"; }',
    }, deps);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("usage.ts");
    expect(fs.readFileSync(file, "utf8")).toBe(original);
    vi.spyOn(kernel, "findOtherConfigImpact").mockResolvedValue({
        configs: ["tsconfig.extra.json"], importers: [], users: [], ofUsers: [], unsearched: [],
    });
    const good = await handleEdit({ action: "edit", ...replacement }, deps);
    expect(good.content[0].text).toContain("tsconfig.extra.json");
});

it("reports the unavailable file separately from an absent symbol", async () => {
    const { deps } = await fixture();
    const request = { action: "type_shape", symbol: "missing" };
    const unavailable = await handleTypeShape({ ...request, path: "unavailable.ts" }, deps);
    expect(unavailable.isError).toBe(true);
    expect(unavailable.content[0].text).toContain("Cannot inspect unavailable.ts with TypeScript: File unavailable");
    const absent = await handleTypeShape({ ...request, path: "total.ts" }, deps);
    expect(absent.isError).toBe(true);
    expect(absent.content[0].text).toContain("not found in total.ts");
});

it("uses the compiler for a type shape before the first edit", async () => {
    const { deps } = await fixture();
    const answer = await handleTypeShape({ action: "type_shape", path: "total.ts", symbol: "count" }, deps);
    expect(answer.content[0].text).toContain("number");
});

it.each(["single", "batch"])("%s edit registers staged bytes once, names the config and resyncs on undo", async kind => {
    const { deps, kernel, engine, file } = await fixture();
    const expected = vi.spyOn(engine, "expectInternalEdit");
    const result = kind === "single" ? await handleEdit({ action: "edit", ...replacement }, deps)
        : await handleBatchEdit({ action: "batch_edit", edits: [replacement] }, deps);
    expect(result.content[0].text).toContain("tsconfig.json");
    const written = fs.readFileSync(file, "utf8");
    expect(written).toContain("return 2");
    expect(expected).toHaveBeenCalledExactlyOnceWith(file, written);
    const sync = vi.spyOn(kernel, "notifyExternalChange");
    const undo = await handleUndo({ action: "undo", path: replacement.path }, deps);
    expect(undo.content[0].text).toContain("SUCCESS");
    expect(sync).toHaveBeenCalledWith([file]);
    expect(fs.readFileSync(file, "utf8")).toBe(original);
});

it.each(["single", "batch"])("%s edit resets the kernel after a failed intercept", async kind => {
    const { deps, kernel, file } = await fixture();
    vi.spyOn(kernel, "interceptAtomicBatch").mockRejectedValueOnce(new Error("intercept unavailable"));
    const reset = vi.spyOn(kernel, "rollbackAll");
    const result = kind === "single" ? await handleEdit({ action: "edit", ...replacement }, deps)
        : await handleBatchEdit({ action: "batch_edit", edits: [replacement] }, deps);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("intercept unavailable");
    expect(reset).toHaveBeenCalledOnce();
    expect(fs.readFileSync(file, "utf8")).toBe(original);
});
