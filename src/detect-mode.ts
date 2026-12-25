/**
 * detect-mode.ts - Chooses validation depth mode depending on project size.
 *
 * Selects between "syntax", "file", "project", and "hologram" validation depth
 * based on repository file count and language markers.
 */
import fs from "fs";
import path from "path";
import { ProjectFilter, walkProjectFiles } from "./utils/project-filter.js";

/**
 * A project marker switches the kernel ON whatever the TS/JS file count:
 * Python-only and Go-only projects have zero TS files, and a TypeScript project
 * with fewer than 50 files used to get no type check at all — an edit that
 * broke its importer was written to disk with a "syntax only" footer. The
 * threshold dated from when a file-mode check cost seconds; with the parsed-file
 * cache it is ~180 ms on 48 files.
 */
const PROJECT_MARKERS = [
    "tsconfig.json", "jsconfig.json", "package.json",
    "pyproject.toml", "requirements.txt", "setup.py", "Pipfile",
    "go.mod",
];

type Mode = "syntax" | "file" | "project" | "hologram";
const isJavaScript = (file: string) => /\.(?:[cm]?js|jsx)$/i.test(file);
const isSource = (file: string) => /\.(ts|tsx|js|jsx|mts|cts|mjs|cjs)$/i.test(file) && !/\.d\.[mc]?ts$/i.test(file);

class ModeProbe {
    private readonly configured: boolean;
    private count = 0;
    mode: Mode;

    constructor(dir: string) {
        this.configured = ["tsconfig.json", "jsconfig.json"].some(m => fs.existsSync(path.join(dir, m)));
        this.mode = PROJECT_MARKERS.some(m => fs.existsSync(path.join(dir, m))) ? "file" : "syntax";
    }

    get decided(): boolean {
        return this.configured ? this.mode === "hologram" : this.mode === "file";
    }

    add(file: string): void {
        this.count++;
        if (this.configured) {
            if (this.count > 1000) this.mode = "hologram";
            else if (this.count > 200) this.mode = "project";
        } else if (this.count >= 50 || isJavaScript(file)) {
            this.mode = "file";
        }
    }
}

/** Synchronous API for callers that probe a local project directly. */
export function detectMode(dir: string): Mode {
    const filter = new ProjectFilter(dir);
    const probe = new ModeProbe(dir);
    const stack = [filter.root];
    for (let current = stack.pop(); current !== undefined && !probe.decided; current = stack.pop()) {
        let entries: fs.Dirent[];
        try { entries = fs.readdirSync(current, { withFileTypes: true }); } catch { continue; }
        for (const entry of entries) {
            if (!entry.isDirectory() && !isSource(entry.name)) continue;
            if (!filter.allowsEntry(current, entry)) continue;
            if (entry.isDirectory()) stack.push(path.join(current, entry.name));
            else probe.add(entry.name);
            if (probe.decided) break;
        }
    }
    return probe.mode;
}

/** The MCP startup path keeps servicing IO while it checks a large project. */
export async function detectModeAsync(dir: string): Promise<Mode> {
    const probe = new ModeProbe(dir);
    if (!probe.decided) {
        for await (const file of walkProjectFiles(dir, new ProjectFilter(dir), { accept: isSource })) {
            probe.add(file);
            if (probe.decided) break;
        }
    }
    return probe.mode;
}
