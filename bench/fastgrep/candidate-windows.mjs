// Out-of-process observations, kept separate from the timed MCP transport.
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { onText } from "../../dist/utils/chunks.js";

/**
 * @typedef {{ samples: number, otherOpsPerSec: number | null, startedAt?: number, endedAt?: number,
 *     otherOps?: number, csv?: string }} IOStats
 * @typedef {{ (): Promise<IOStats>, assertRunning(): void }} Sampler
 */

const args = ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File",
    path.join(import.meta.dirname, "candidate-sampler.ps1")];
const timeout = 30_000;

/** Refuse a Windows run unless BatteryStatus positively confirms external power. */
export function checkPower() {
    if (process.platform !== "win32") return null;
    const state = execFileSync("powershell.exe", [...args, "-PowerOnly"],
        { windowsHide: true, timeout, encoding: "utf8" });
    if (state.trim() !== "ONLINE") throw Error("PowerOnline unknown");
    return true;
}

/** @param {string} file */
function summarize(file) {
    const rows = fs.readFileSync(file, "utf8").trimEnd().split(/\r?\n/).slice(1).map(line => line.split(","));
    // The baseline has the cumulative count, but no rate until the second observation.
    if (rows.length < 2 || rows.some((r, i) => r.length !== 6 || !r[0] || !r[4] ||
        !Number.isFinite(+r[0]) || !Number.isSafeInteger(+r[4]) ||
        (i && (!r[3] || !(+r[3] >= 0) || !Number.isFinite(+r[3]))))) {
        throw Error("Missing or invalid Process V2 samples");
    }
    const startedAt = +rows[0][0], endedAt = +rows[rows.length - 1][0];
    const otherOps = +rows[rows.length - 1][4] - +rows[0][4];
    if (endedAt <= startedAt || otherOps < 0) throw Error("Invalid Process V2 interval");
    // Count delta over the measured span weights unequal sampling intervals correctly.
    return { samples: rows.length - 1, startedAt, endedAt, otherOps,
        otherOpsPerSec: otherOps * 1000 / (endedAt - startedAt), csv: path.basename(file) };
}

/** Await the baseline before ready. Call stop() in finally, before disconnecting the server. */
/** @param {number | null} pid @param {string} outputPath @returns {Promise<Sampler>} */
export async function startIOSampler(pid, outputPath) {
    if (process.platform !== "win32") {
        return Object.assign(async () => ({ samples: 0, otherOpsPerSec: null }), { assertRunning() {} });
    }
    if (pid === null || !Number.isSafeInteger(pid) || pid <= 0) throw Error("Missing MCP process ID");
    const file = path.resolve(outputPath);
    const marker = file + "." + randomUUID() + ".stop";
    const child = spawn("powershell.exe", [...args, "-ServerPid", String(pid), "-OutputFile", file, "-StopFile", marker],
        { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    /** @type {PromiseWithResolvers<void>} */
    const ready = Promise.withResolvers();
    /** @type {Error | undefined} */
    let failure;
    let stderr = "", closed = false;
    onText(child.stderr, text => { stderr = (stderr + text).slice(-1000); });
    child.once("error", error => { failure = error; });
    createInterface({ input: child.stdout }).on("line", line => {
        if (line === "READY") ready.resolve();
    });
    const exited = new Promise((/** @type {(value: void) => void} */ resolve) => child.once("close", code => {
        closed = true;
        if (code !== 0) failure ??= Error("Process V2 sampler failed: " + (stderr.trim() || code));
        ready.reject(failure ?? Error("Process V2 sampler exited before its baseline"));
        resolve();
    }));
    function deadline() {
        return setTimeout(() => {
            failure = Error("Process V2 sampler timed out");
            child.kill();
        }, timeout);
    }
    const timer = deadline();
    try { await ready.promise; } finally { clearTimeout(timer); }
    async function finish() {
        let marked = false;
        const timer = deadline();
        try {
            if (!closed) {
                fs.writeFileSync(marker, "", { flag: "wx" });
                marked = true;
            }
            await exited;
            if (failure) throw failure;
            return summarize(file);
        } finally {
            clearTimeout(timer);
            if (!closed) child.kill();
            if (marked) fs.unlinkSync(marker);
        }
    }
    /** @type {Promise<IOStats> | undefined} */
    let result;
    function stop() { return result ??= finish(); }
    stop.assertRunning = () => {
        if (failure) throw failure;
        if (closed) throw Error("Process V2 sampler stopped early");
    };
    return stop;
}
