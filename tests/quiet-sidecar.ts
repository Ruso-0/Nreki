/** quiet-sidecar.ts — a Python language server that no program runs: always ready, and it finds nothing until a test says so. */
import { LspSidecarBase } from "../src/kernel/backends/lsp-sidecar-base.js";
import type { NrekiStructuredError } from "../src/kernel/nreki-kernel.js";

export class QuietSidecar extends LspSidecarBase {
    constructor(projectRoot: string) { super(projectRoot, ["fake-pyright"], "python"); }
    override async boot(): Promise<void> {}
    override async shutdown(): Promise<void> {}
    override isHealthy(): boolean { return true; }
    override hasOpenDocument(): boolean { return true; }
    override companionFiles(): string[] { return []; }
    override async baselineErrors(): Promise<NrekiStructuredError[]> { return []; }
    override async validateEdits(): Promise<NrekiStructuredError[]> { return []; }
}
