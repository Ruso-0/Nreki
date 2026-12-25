import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { findNestedGitRoot, listImmediateNestedGitRepos } from "../src/utils/project-filter.js";
import { codeOf } from "../src/utils/errors.js";
import type { JsonObject } from "../src/utils/json.js";

let root: string;
let fixture: string;
let child: string;
let client: Client | undefined;

beforeEach(() => {
    fixture = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-nested-git-"));
    root = path.join(fixture, "project");
    fs.mkdirSync(root);
    child = path.join(root, "web");
    fs.mkdirSync(child);
    fs.writeFileSync(path.join(child, ".git"), "gitdir: ../worktrees/web\n");
    fs.writeFileSync(path.join(root, "copy.js"), "export const parentCopyOnly = 1;\n");
    fs.writeFileSync(path.join(child, "live.js"), "export const childLiveOnly = 2;\n");
    fs.writeFileSync(path.join(root, ".gitignore"), "ignored/\n");
    fs.mkdirSync(path.join(root, "ignored", ".git"), { recursive: true });
});

afterEach(async () => {
    await client?.close();
    client = undefined;
    fs.rmSync(fixture, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

// macOS can hand callers a /var/... spelling while the server sees /private/var/...
// as cwd. Exercise the alias on every platform, without canonicalizing the test input.
it.for([true, false])("recognizes a nested checkout through an alias above the workspace (pinned %s)", async (pinned, ctx) => {
    const container = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-parent-alias-"));
    const alias = path.join(container, "shared");
    const direct = path.join(container, "unshared");
    try {
        try {
            fs.symlinkSync(fixture, alias, process.platform === "win32" ? "junction" : "dir");
            fs.symlinkSync(root, direct, process.platform === "win32" ? "junction" : "dir");
        } catch (err) {
            if (codeOf(err) === "EPERM") return ctx.skip("directory links are unavailable");
            throw err;
        }
        const viaAlias = path.join(alias, path.basename(root), "web");
        const target = path.join(viaAlias, "live.js");
        const call = await connect(pinned);
        const denied = await call("nreki_navigate", {
            action: "search", query: "parentCopyOnly", project_root: path.join(direct, "web"),
        });
        expect(denied.error, denied.text).toBe(true);
        expect(denied.text).not.toContain("copy.js");
        if (pinned) {
            for (const selector of [{ project_root: viaAlias }, { path: target }]) {
                const result = await call("nreki_navigate", { action: "search", query: "parentCopyOnly", ...selector });
                expect(result.error, result.text).toBe(true);
                expect(result.text).toContain("NREKI_PROJECT_ROOT");
                expect(result.text).not.toContain("copy.js");
            }
        } else {
            const result = await call("nreki_navigate", { action: "outline", path: target, include_raw: false });
            expect(result.error, result.text).toBe(false);
            expect(result.text).toContain("childLiveOnly");
            const relative = await call("nreki_navigate", { action: "outline", path: "live.js", include_raw: false });
            expect(relative.text).toContain("childLiveOnly");
        }
    } finally {
        if (fs.lstatSync(alias, { throwIfNoEntry: false })?.isSymbolicLink()) fs.unlinkSync(alias);
        if (fs.lstatSync(direct, { throwIfNoEntry: false })?.isSymbolicLink()) fs.unlinkSync(direct);
        fs.rmdirSync(container);
    }
});

async function connect(pinned = false) {
    const server = new Client({ name: "nested-workspace-test", version: "1" });
    client = server;
    const transport = new StdioClientTransport({
        command: process.execPath,
        args: [path.resolve(__dirname, "../dist/index.js")],
        cwd: root,
        env: {
            VITEST: "true", NREKI_SEMANTIC: "off", NREKI_NATIVE: "0",
            NREKI_PROJECT_ROOT: pinned ? root : "", NREKI_TRUST_DIR: path.join(root, ".test-trust"),
        },
        stderr: "ignore",
    });
    await server.connect(transport);
    return async (name: string, args: JsonObject) => {
        const result = await server.callTool({ name, arguments: args });
        return { error: !!result.isError, text: JSON.stringify(result.content) };
    };
}

it("promotes gitfiles and deep Git roots only when admitted by each parent filter", () => {
    const ignored = path.join(root, "ignored");
    const deep = path.join(child, "libs", "ui");
    fs.mkdirSync(path.join(deep, ".git"), { recursive: true });
    fs.writeFileSync(path.join(child, "libs", "package.json"), "{}");
    expect(findNestedGitRoot(root, path.join(deep, "index.ts"))).toBe(deep);
    expect(findNestedGitRoot(root, ignored)).toBeNull();
    expect(findNestedGitRoot(root, child, ["web"])).toBeNull();
    expect(listImmediateNestedGitRepos(root)).toEqual(["web"]);
    fs.writeFileSync(path.join(child, "libs", ".gitignore"), "ui/\n");
    expect(findNestedGitRoot(root, deep)).toBeNull();
    fs.writeFileSync(path.join(root, "go.mod"), "module demo\n");
    fs.mkdirSync(path.join(root, "vendor", ".git"), { recursive: true });
    expect(findNestedGitRoot(root, path.join(root, "vendor"))).toBeNull();
    expect(listImmediateNestedGitRepos(root)).toEqual(["web"]);
});

it("rejects cross-repository batches in either order before activating a child", async () => {
    const call = await connect();
    const files = [path.join(root, "copy.js"), path.join(child, "live.js")];
    const original = files.map(file => fs.readFileSync(file, "utf8"));
    for (const paths of [files, [...files].reverse(), ["copy.js", "web/live.js"], [files[1], "copy.js"]]) {
        const edits = paths.map(file => ({ path: file, mode: "patch", search_text: "const", replace_text: "let" }));
        const result = await call("nreki_code", { action: "batch_edit", edits });
        expect(result.error, result.text).toBe(true);
        expect(result.text).toContain("one workspace");
        expect(fs.existsSync(path.join(child, ".nreki.db"))).toBe(false);
        expect(files.map(file => fs.readFileSync(file, "utf8"))).toEqual(original);
    }
    const ignored = path.join(root, "ignored");
    const denied = await call("nreki_navigate", { action: "search", path: ignored, query: "parentCopyOnly" });
    expect(denied.error, denied.text).toBe(true);
    expect(fs.existsSync(path.join(ignored, ".nreki.db"))).toBe(false);
    const active = await call("nreki_navigate", { action: "outline", path: "copy.js", include_raw: false });
    expect(active.text).toContain("parentCopyOnly");
});

it("checks the existing parent of a missing file reached through a directory link", async ctx => {
    const alias = path.join(root, "alias");
    try {
        fs.symlinkSync(child, alias, process.platform === "win32" ? "junction" : "dir");
    } catch (err) {
        if (codeOf(err) === "EPERM") return ctx.skip("directory links are unavailable");
        throw err;
    }
    const call = await connect();
    const result = await call("nreki_code", {
        action: "batch_edit", project_root: root,
        edits: [{ path: "alias/new/file.js", mode: "patch", search_text: "const", replace_text: "let" }],
    });
    expect(result.error, result.text).toBe(true);
    expect(result.text).toContain("one workspace");
    expect(fs.existsSync(path.join(child, "new"))).toBe(false);
});

it("does not silently serve the wrong workspace when an environment pin prevents activation", async () => {
    const call = await connect(true);
    for (const selector of [{ project_root: child }, { path: path.join(child, "live.js") }]) {
        const rejected = await call("nreki_navigate", { action: "search", query: "parentCopyOnly", ...selector });
        expect(rejected.error, rejected.text).toBe(true);
        expect(rejected.text).toContain("NREKI_PROJECT_ROOT");
        expect(rejected.text).not.toContain("copy.js");
    }
    expect(fs.existsSync(path.join(child, ".nreki.db"))).toBe(false);
    const active = await call("nreki_navigate", { action: "outline", project_root: root, path: "copy.js" });
    expect(active.text).toContain("parentCopyOnly");
});
