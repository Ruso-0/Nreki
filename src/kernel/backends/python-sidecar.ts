/**
 * python-sidecar.ts — Python LSP Sidecar (basedpyright / pyright fallback)
 *
 * Spawns a Python LSP server as a child process for semantic validation.
 * PREFERS basedpyright-langserver (exposes auto-import codeActions via
 * standard LSP — unlocks full auto-healing). Falls back to pyright-
 * langserver if basedpyright is not installed (validation only, no healing).
 *
 * Capabilities:
 *   - supportsAutoHealing: true when basedpyright is active, false otherwise
 *   - supportsTTRD: false (both servers return imprecise hover for type contracts)
 *   - Diagnostics are pulled: pyright registers textDocument/diagnostic
 *     dynamically and then stops publishing (verified against pyright 1.1.414:
 *     tests/lsp-real-pyright.test.ts; basedpyright not verified)
 *
 * @author Jherson Eddie Tintaya Holguin (Ruso-0)
 */

import * as fs from "fs";
import * as path from "path";
import type { NrekiStructuredError } from "../nreki-kernel.js";
import { LspSidecarBase } from "./lsp-sidecar-base.js";
import { logger } from "../../utils/logger.js";
import { readSource } from "../../utils/read-source.js";
import { resolveExecutable } from "../../utils/safe-exec.js";

/**
 * Is basedpyright-langserver installed in a TRUSTED PATH entry?
 *
 * NREKI-SEC-03: this used to run `spawnSync("basedpyright --version",
 * { shell: true })` at MCP server start-up — no cwd, no env filter. On
 * Windows cmd.exe searches the current directory (the repository) first, so
 * a cloned repo shipping `basedpyright.cmd` got code execution with the full
 * process.env (API keys, tokens) before the user did anything. Resolving the
 * binary from PATH ourselves executes nothing.
 */
function isBasedPyrightAvailable(projectRoot: string): boolean {
    return resolveExecutable("basedpyright-langserver", { projectRoot }) !== null;
}

export class PythonLspSidecar extends LspSidecarBase {
    constructor(projectRoot: string) {
        const isBased = isBasedPyrightAvailable(projectRoot);
        const cmd = isBased
            ? ["basedpyright-langserver", "--stdio"]
            : ["pyright-langserver", "--stdio"];

        super(projectRoot, cmd, "python");

        if (!isBased) {
            logger.warn(
                "basedpyright not found. Falling back to pyright (Python Auto-Healing disabled — validation only). " +
                "Install basedpyright for full healing: npm install -g basedpyright"
            );
        }
    }

    /** A .py module and its .pyi stub are checked against each other when both exist. */
    public override companionFiles(filePath: string): string[] {
        const resolved = path.resolve(filePath);
        const lower = resolved.toLowerCase();
        const sibling = lower.endsWith(".pyi") ? resolved.slice(0, -1)
            : lower.endsWith(".py") ? `${resolved}i`
            : null;
        if (!sibling) return [];
        try {
            return fs.lstatSync(sibling).isFile() ? [this.toPosix(sibling)] : [];
        } catch {
            return [];
        }
    }

    /**
     * Pyright does not resolve `from svc import ...` in importers to an open `.pyi`
     * buffer whose path is not on disk yet (see I-01). When previewing creation of
     * a brand-new `svc.pyi` beside an existing `svc.py`, first validate `svc.pyi`
     * itself, then temporarily overlay `svc.py` with `svc.pyi`'s declarations so
     * open importers (`client.py`) are checked against the proposed stub in RAM.
     */
    public override async validateEdits(
        edits: Array<{ filePath: string; content: string | null }>,
    ): Promise<NrekiStructuredError[]> {
        const directErrors = await super.validateEdits(edits);
        const keyOf = (p: string): string => {
            const posix = this.toPosix(path.resolve(p));
            return process.platform === "win32" ? posix.toLowerCase() : posix;
        };
        const editedKeys = new Set(edits.map(e => keyOf(e.filePath)));
        const shadows: Array<{ stubKey: string; pyPath: string; pyKey: string; stubContent: string; pyDiskContent: string }> = [];

        for (const edit of edits) {
            if (edit.content === null || !edit.filePath.toLowerCase().endsWith(".pyi")) continue;
            const normStub = path.normalize(edit.filePath);
            if (fs.existsSync(normStub)) continue;
            const siblingPy = normStub.slice(0, -1);
            const pyKey = keyOf(siblingPy);
            if (editedKeys.has(pyKey)) continue;
            try {
                if (!fs.lstatSync(siblingPy).isFile()) continue;
                shadows.push({
                    stubKey: keyOf(normStub),
                    pyPath: this.toPosix(path.resolve(siblingPy)),
                    pyKey,
                    stubContent: edit.content,
                    pyDiskContent: readSource(siblingPy),
                });
            } catch { /* unreadable sibling */ }
        }

        if (shadows.length === 0) return directErrors;

        const shadowKeys = new Set(shadows.map(s => s.pyKey));
        const stubKeys = new Set(shadows.map(s => s.stubKey));
        try {
            const shadowErrors = await super.validateEdits(
                shadows.map(s => ({ filePath: s.pyPath, content: s.stubContent })),
            );
            const merged = [...directErrors];
            const seen = new Set(directErrors.map(e => `${keyOf(e.file)}:${e.line}:${e.column}:${e.message}`));
            for (const err of shadowErrors) {
                const ek = keyOf(err.file);
                // Keep importer diagnostics only; `svc.pyi` was already checked directly and `svc.py` is the carrier.
                if (shadowKeys.has(ek) || stubKeys.has(ek)) continue;
                const sig = `${ek}:${err.line}:${err.column}:${err.message}`;
                if (!seen.has(sig)) {
                    seen.add(sig);
                    merged.push(err);
                }
            }
            return merged;
        } finally {
            await super.validateEdits(
                shadows.map(s => ({ filePath: s.pyPath, content: s.pyDiskContent })),
            );
        }
    }
}
