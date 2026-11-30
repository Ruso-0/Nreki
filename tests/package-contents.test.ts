import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

it("npm packs sources without nested local indexes, test output or prior tarballs", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-pack-"));
    try {
        fs.copyFileSync(fileURLToPath(new URL("../package.json", import.meta.url)), path.join(root, "package.json"));
        fs.mkdirSync(path.join(root, "src", ".nreki"), { recursive: true });
        for (const name of ["module.ts", ".nreki/cache.json", ".nreki.db", ".nreki.db-wal", "old.tgz", "test-results.json"]) {
            fs.writeFileSync(path.join(root, "src", name), "fixture");
        }
        const args = ["pack", "--dry-run", "--ignore-scripts", "--json"];
        const win = process.platform === "win32";
        const output = execFileSync(win ? "cmd.exe" : "npm", win ? ["/d", "/c", "npm.cmd", ...args] : args,
            { cwd: root, encoding: "utf8", windowsHide: true });
        const [pack] = JSON.parse(output) as { files: { path: string }[] }[];
        expect(pack.files.map(file => file.path).sort()).toEqual(["package.json", "src/module.ts"]);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});
