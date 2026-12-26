import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";

it("wires the workspace kernel to language servers, the watcher and graceful shutdown", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-workspace-kernel-"));
    try {
        fs.writeFileSync(path.join(root, "go.mod"), "module example.test/sample\n");
        fs.writeFileSync(path.join(root, "pyproject.toml"), "[project]\nname = 'demo'\n");
        const probe = pathToFileURL(path.join(__dirname, "workspace-kernel-probe.mjs"));
        // EOF on stdin closes the workspace through the same handler as the MCP client.
        const child = spawnSync(process.execPath, [
            "--import", probe.href, path.join(__dirname, "../dist/index.js"),
        ], {
            cwd: root, input: "", encoding: "utf8", timeout: 30_000, windowsHide: true,
            env: {
                ...process.env, NREKI_PROJECT_ROOT: root, NREKI_SEMANTIC: "off",
                NREKI_TRUST_DIR: path.join(root, ".test-trust"),
            },
        });
        expect(child.status, child.stderr).toBe(0);
        const events = fs.readFileSync(path.join(root, "workspace-events.log"), "utf8").trim().split("\n");
        expect(events.slice(0, 3).sort()).toEqual(["register .go", "register .py", "register .pyi"]);
        expect(events.slice(3)).toEqual(["changed first.ts second.ts", "errors 7 3", "shutdown"]);
    } finally {
        fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
});
