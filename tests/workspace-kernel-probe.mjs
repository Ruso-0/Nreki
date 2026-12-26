// Preloaded in the server process only. Use deterministic watcher input and
// distinct counts so the final handoff can be observed even after process.exit.
import fs from "node:fs";
import { NrekiEngine } from "../dist/engine.js";
import { NrekiKernel } from "../dist/kernel/nreki-kernel.js";
import { ChronosMemory } from "../dist/chronos-memory.js";

/** @param {string} line */
function record(line) {
    fs.appendFileSync("workspace-events.log", line + "\n");
}

const kernel = NrekiKernel.prototype;
const register = kernel.registerSidecar;
/**
 * @this {NrekiKernel}
 * @param {string} extension
 * @param {import("../dist/kernel/backends/lsp-sidecar-base.js").LspSidecarBase} sidecar
 */
kernel.registerSidecar = function (extension, sidecar) {
    register.call(this, extension, sidecar);
    record("register " + extension);
};
const shutdown = kernel.shutdownSidecars;
/** @this {NrekiKernel} */
kernel.shutdownSidecars = function () {
    record("shutdown");
    return shutdown.call(this);
};

/** @param {(files: string[]) => Promise<void>} listener */
NrekiEngine.prototype.onExternalBatchChange = listener => {
    void listener(["first.ts", "second.ts"]);
};
/** @param {string[]} files */
kernel.notifyExternalChange = async files => {
    record("changed " + files.join(" "));
};
kernel.isBooted = () => true;
kernel.getInitialErrorCount = () => 7;
kernel.getCurrentErrorCount = () => 3;
/**
 * @param {number} initial
 * @param {number} current
 */
ChronosMemory.prototype.syncTechDebt = (initial, current) => {
    record("errors " + initial + " " + current);
};
