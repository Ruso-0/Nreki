/**
 * Audit 2026-12-05 T1: the native accelerator loads only the addon this
 * checkout built (crates/nreki-core/<platform file>), and only when that path
 * is a regular file. No package of the @nreki npm scope is looked for: NREKI
 * does not own that scope, so whoever published @nreki/core-<platform> would
 * have run code in every NREKI process that found no local addon.
 */
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Addon } from "../src/native/accelerator.js";

/** Every specifier accelerator.ts's require() was asked for. */
const requested: string[] = [];
let requireFails = false, exportsNothing = false;
let incompatible: "abi" | "scanner" | undefined;

vi.mock(import("module"), async (importOriginal) => {
    const actual = await importOriginal();
    return {
        ...actual,
        createRequire: (from: string | URL) => {
            const real = actual.createRequire(from), load: (id: string) => Addon = real;
            return Object.assign((id: string) => {
                requested.push(id);
                if (requireFails && (id.endsWith(".node") || id.startsWith("@nreki/"))) throw new Error(`Cannot find module '${id}'`);
                if (id.endsWith(".node") && incompatible) {
                    return {
                        abiVersion() {
                            if (incompatible === "abi") throw new Error("Cannot read ABI");
                            return 2;
                        },
                        RegexScanner: incompatible === "scanner" ? class {} : class { scan() { return []; } },
                        dotTopK: () => ({ indices: [], scores: [] }),
                    };
                }
                return exportsNothing && id.endsWith(".node") ? null : load(id);
            }, real);
        },
    };
});

const realLstat = fs.lstatSync;
/** lstat answers for the addon's path only; every other path is the real one. */
function addonLstat(answer: "file" | "link" | "missing"): void {
    vi.spyOn(fs, "lstatSync").mockImplementation(target => {
        const stat = realLstat(String(target).endsWith(".node") ? __filename : target);
        if (!String(target).endsWith(".node")) return stat;
        if (answer === "missing") throw Object.assign(new Error(`ENOENT: ${String(target)}`), { code: "ENOENT" });
        return Object.assign(stat, { isFile: () => answer === "file", isSymbolicLink: () => answer === "link" });
    });
}

async function freshAccelerator() {
    vi.resetModules();
    return import("../src/native/accelerator.js");
}

const savedNative = process.env.NREKI_NATIVE;
beforeEach(() => {
    delete process.env.NREKI_NATIVE;
    requested.length = 0;
    requireFails = exportsNothing = false;
    incompatible = undefined;
});
afterEach(() => {
    vi.restoreAllMocks();
    if (savedNative === undefined) delete process.env.NREKI_NATIVE;
    else process.env.NREKI_NATIVE = savedNative;
});

describe("T1: the accelerator loads only this checkout's addon", () => {
    it("an addon that fails to load leaves JavaScript running; no @nreki/ package is looked for", async () => {
        addonLstat("file");
        requireFails = true;
        const accel = await freshAccelerator();
        expect(accel.nativeBackend()).toBe("js-fallback");
        expect(requested.filter(id => id.startsWith("@nreki/"))).toEqual([]);
        const addons = requested.filter(id => id.endsWith(".node"));
        expect(addons).toHaveLength(1);
        expect(addons[0].endsWith(path.join("crates", "nreki-core", accel.addonFileName()))).toBe(true);
    });

    it("falls back when the ABI check throws or the scanner has no scan method", async () => {
        addonLstat("file");
        incompatible = "abi";
        expect((await freshAccelerator()).nativeBackend()).toBe("js-fallback");
        incompatible = "scanner";
        expect((await freshAccelerator()).nativeBackend()).toBe("js-fallback");
    });

    it("an addon that exports nothing leaves JavaScript running", async () => {
        addonLstat("file");
        exportsNothing = true;
        const accel = await freshAccelerator();
        expect(accel.nativeBackend()).toBe("js-fallback");
        expect(requested.filter(id => id.endsWith(".node"))).toHaveLength(1);
    });

    it("a regular file under a directory pointing outside the package is never required", async () => {
        const accel = await freshAccelerator();
        const root = path.resolve(__dirname, "..");
        vi.spyOn(fs.realpathSync, "native")
            .mockReturnValueOnce(root)
            .mockReturnValueOnce(path.join(path.dirname(root), "external-addon"));
        addonLstat("file");
        requireFails = true;
        expect(accel.nativeBackend()).toBe("js-fallback");
        expect(requested.filter(id => id.endsWith(".node") || id.startsWith("@nreki/"))).toEqual([]);
    });

    it("a link or a missing file at the addon's path is never required", async () => {
        for (const answer of ["link", "missing"] as const) {
            requested.length = 0;
            vi.restoreAllMocks();
            addonLstat(answer);
            const accel = await freshAccelerator();
            expect(accel.nativeBackend(), answer).toBe("js-fallback");
            expect(requested.filter(id => id.endsWith(".node") || id.startsWith("@nreki/")), answer).toEqual([]);
        }
    });
});
