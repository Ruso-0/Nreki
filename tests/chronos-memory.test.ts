import { describe, it, expect, afterEach } from "vitest";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { ChronosMemory } from "../src/chronos-memory.js";
import { signState } from "../src/utils/trust.js";
import type { JsonObject } from "../src/utils/json.js";
import { numberIn, objectIn, readJson } from "./json-file.js";

let tempDir: string;

function createTempDir(): string {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "chronos-test-"));
    return tempDir;
}

afterEach(() => {
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
});

const historyOf = (dir: string): string => path.join(dir, ".nreki", "chronos-history.json");
/** What the saved history says of every file. */
const savedFiles = (dir: string): JsonObject => objectIn(readJson(historyOf(dir)), "files");

/** Changes the saved history. The file is signed (NREKI-SEC-06): it is signed again, as ChronosMemory would. */
function editHistory(dir: string, change: (state: JsonObject) => void): void {
    const { tag: _oldTag, ...state } = objectIn(readJson(historyOf(dir)));
    change(state);
    fs.writeFileSync(historyOf(dir), JSON.stringify({ ...state, tag: signState("chronos", JSON.stringify(state)) }), "utf-8");
}

describe("NREKI Chronos Memory", () => {
    it("1. Constructor creates .nreki/chronos-history.json", () => {
        const dir = createTempDir();
        const _chronos = new ChronosMemory(dir);

        expect(fs.existsSync(historyOf(dir))).toBe(true);

        const state = objectIn(readJson(historyOf(dir)));
        expect(state.version).toBe(1);
        expect(state.currentSessionId).toBe(1);
    });

    it("2. recordTrip increases CFI by W_TRIP (10.0)", () => {
        const dir = createTempDir();
        // Create a dummy file so it doesn't get cleaned up
        fs.writeFileSync(path.join(dir, "fragile.ts"), "export const x = 1;");

        const chronos = new ChronosMemory(dir);
        chronos.recordTrip(path.join(dir, "fragile.ts"), "Doom loop detected on fragile.ts");
        chronos.forcePersist();

        const file = objectIn(savedFiles(dir), "fragile.ts");
        expect(file.trips).toBe(1);
        expect(file.cfiScore).toBe(10.0);
        expect(file.lastErrorPattern).toContain("Doom loop");
    });

    it("3. recordSemanticError increases CFI by W_ERROR (3.0)", () => {
        const dir = createTempDir();
        fs.writeFileSync(path.join(dir, "broken.ts"), "export const y = 2;");

        const chronos = new ChronosMemory(dir);
        chronos.recordSemanticError(path.join(dir, "broken.ts"), "TS2345: Argument of type 'string' is not assignable");
        chronos.forcePersist();

        const file = objectIn(savedFiles(dir), "broken.ts");
        expect(file.semanticErrors).toBe(1);
        expect(file.cfiScore).toBe(3.0);
    });

    it("4. recordHeal increases CFI by W_HEAL (1.0)", () => {
        const dir = createTempDir();
        fs.writeFileSync(path.join(dir, "healed.ts"), "export const z = 3;");

        const chronos = new ChronosMemory(dir);
        chronos.recordHeal(path.join(dir, "healed.ts"));
        chronos.forcePersist();

        const file = objectIn(savedFiles(dir), "healed.ts");
        expect(file.autoHeals).toBe(1);
        expect(file.cfiScore).toBe(1.0);
    });

    it("5. recordSuccess applies success discount (CFI *= 0.50)", () => {
        const dir = createTempDir();
        fs.writeFileSync(path.join(dir, "toxic.ts"), "export const t = 1;");

        const chronos = new ChronosMemory(dir);
        // Push CFI to 20.0
        chronos.recordTrip(path.join(dir, "toxic.ts"), "loop1");
        chronos.recordTrip(path.join(dir, "toxic.ts"), "loop2");
        chronos.forcePersist();

        expect(objectIn(savedFiles(dir), "toxic.ts").cfiScore).toBe(20.0);

        // Successful edit halves CFI
        chronos.recordSuccess(path.join(dir, "toxic.ts"));
        chronos.forcePersist();

        expect(objectIn(savedFiles(dir), "toxic.ts").cfiScore).toBe(10.0);
    });

    it("6. recordSuccess on clean file does not crash or create entry", () => {
        const dir = createTempDir();
        fs.writeFileSync(path.join(dir, "clean.ts"), "export const c = 1;");

        const chronos = new ChronosMemory(dir);
        // Should not throw
        chronos.recordSuccess(path.join(dir, "clean.ts"));
        chronos.forcePersist();

        expect(savedFiles(dir)["clean.ts"]).toBeUndefined();
    });

    it("7. isHighFriction returns true when CFI >= 15.0, false when < 15.0", () => {
        const dir = createTempDir();
        fs.writeFileSync(path.join(dir, "radio.ts"), "export const r = 1;");

        const chronos = new ChronosMemory(dir);

        // CFI = 3.0, not high-friction
        chronos.recordSemanticError(path.join(dir, "radio.ts"), "err1");
        expect(chronos.isHighFriction(path.join(dir, "radio.ts"))).toBe(false);

        // CFI = 3.0 + 10.0 = 13.0, still not high-friction
        chronos.recordTrip(path.join(dir, "radio.ts"), "trip1");
        expect(chronos.isHighFriction(path.join(dir, "radio.ts"))).toBe(false);

        // CFI = 13.0 + 3.0 = 16.0, now high-friction
        chronos.recordSemanticError(path.join(dir, "radio.ts"), "err2");
        expect(chronos.isHighFriction(path.join(dir, "radio.ts"))).toBe(true);
    });

    it("8. getContextWarnings returns warning when high-friction, empty when not", () => {
        const dir = createTempDir();
        fs.writeFileSync(path.join(dir, "warn.ts"), "export const w = 1;");

        const chronos = new ChronosMemory(dir);

        // Not high-friction yet
        expect(chronos.getContextWarnings(path.join(dir, "warn.ts"))).toBe("");

        // Push above threshold (10 + 10 = 20)
        chronos.recordTrip(path.join(dir, "warn.ts"), "loop1");
        chronos.recordTrip(path.join(dir, "warn.ts"), "loop2");

        const warning = chronos.getContextWarnings(path.join(dir, "warn.ts"));
        expect(warning).toContain("NREKI CHRONOS");
        expect(warning).toContain("high error history");
        expect(warning).toContain("20.0");
    });

    it("9. Hard Block flow: high-friction + no uncompressed read = blocked, after mark = unblocked", () => {
        const dir = createTempDir();
        fs.writeFileSync(path.join(dir, "locked.ts"), "export const l = 1;");

        const chronos = new ChronosMemory(dir);

        // Make high-friction (10 + 10 = 20)
        chronos.recordTrip(path.join(dir, "locked.ts"), "loop1");
        chronos.recordTrip(path.join(dir, "locked.ts"), "loop2");

        expect(chronos.isHighFriction(path.join(dir, "locked.ts"))).toBe(true);
        expect(chronos.hasReadUncompressed(path.join(dir, "locked.ts"))).toBe(false);

        // Mark as read uncompressed
        chronos.markReadUncompressed(path.join(dir, "locked.ts"));

        expect(chronos.hasReadUncompressed(path.join(dir, "locked.ts"))).toBe(true);
    });

    it("10. Passive decay: new session applies lambda^deltaS", () => {
        const dir = createTempDir();
        fs.writeFileSync(path.join(dir, "decay.ts"), "export const d = 1;");

        const c1 = new ChronosMemory(dir);
        // CFI = 20.0
        c1.recordTrip(path.join(dir, "decay.ts"), "loop1");
        c1.recordTrip(path.join(dir, "decay.ts"), "loop2");
        c1.forcePersist();

        // Simulate 5 sessions passing: lastSessionTouched is 5 sessions ago.
        editHistory(dir, state => {
            objectIn(state, "files", "decay.ts").lastSessionTouched = numberIn(state, "currentSessionId") - 4;
        });

        // New session triggers decay: 20 * 0.85^5 ≈ 8.874
        const c2 = new ChronosMemory(dir);
        // Verify by checking isHighFriction (threshold 15.0)
        expect(c2.isHighFriction(path.join(dir, "decay.ts"))).toBe(false);

        // Verify the actual score
        const expectedScore = 20 * Math.pow(0.85, 5);
        expect(objectIn(savedFiles(dir), "decay.ts").cfiScore).toBeCloseTo(expectedScore, 2);
    });

    it("11. GC: cfiScore < 1.0 after decay removes file from state", () => {
        const dir = createTempDir();
        fs.writeFileSync(path.join(dir, "gc.ts"), "export const g = 1;");
        fs.writeFileSync(path.join(dir, "keep.ts"), "export const k = 1;");

        const c1 = new ChronosMemory(dir);
        // gc.ts: CFI = 1.0. keep.ts: CFI = 20.0 (two trips) must SURVIVE the
        // same decay, which proves GC ran instead of the whole file being reset.
        c1.recordHeal(path.join(dir, "gc.ts"));
        c1.recordTrip(path.join(dir, "keep.ts"), "loop1");
        c1.recordTrip(path.join(dir, "keep.ts"), "loop2");
        c1.forcePersist();

        // Simulate sessions passing. Without re-signing, ChronosMemory quarantines
        // the file and starts EMPTY, and this test used to pass for that reason alone.
        editHistory(dir, state => {
            const twoSessionsAgo = numberIn(state, "currentSessionId") - 2;
            objectIn(state, "files", "gc.ts").lastSessionTouched = twoSessionsAgo;
            objectIn(state, "files", "keep.ts").lastSessionTouched = twoSessionsAgo;
        });

        // gc.ts: 1.0 * 0.85^2 = 0.7225 < 1.0 → GC'd. keep.ts: 20 * 0.85^2 = 14.45 → kept.
        const c2 = new ChronosMemory(dir);
        void c2; // suppress unused

        expect(savedFiles(dir)["gc.ts"]).toBeUndefined();
        expect(savedFiles(dir)["keep.ts"]).toBeDefined();
    });

    it("12. Dead file cleanup: deleted file is removed from state on new session", () => {
        const dir = createTempDir();
        const filePath = path.join(dir, "ghost.ts");
        fs.writeFileSync(filePath, "export const ghost = 1;");

        const c1 = new ChronosMemory(dir);
        // Record errors to create a persistent entry
        c1.recordTrip(filePath, "doom");
        c1.recordTrip(filePath, "doom2");
        c1.forcePersist();

        // Verify entry exists
        expect(objectIn(savedFiles(dir), "ghost.ts").cfiScore).toBe(20.0);

        // Delete the file
        fs.unlinkSync(filePath);

        // New session should clean up the deleted file
        const c2 = new ChronosMemory(dir);
        void c2;

        expect(savedFiles(dir)["ghost.ts"]).toBeUndefined();
    });

    it("13. The debt of the project goes from the first count, over the sessions, and not from what older versions saved", () => {
        const dir = createTempDir(), day = /since \d{4}-\d{2}-\d{2} \|/;
        const debt = (memory: ChronosMemory, errors: number, before: number): string =>
            memory.getHealthReport({ errors, hidden: 0, before, files: 5, config: "tsconfig.json" }).split("\n").find(line => line.includes("Global Tech Debt")) ?? "";
        new ChronosMemory(dir);
        editHistory(dir, state => { state.globalTechDebt = 40; });

        const first = new ChronosMemory(dir);
        expect(debt(first, 13, 10)).toMatch(/ \+3 since/);
        expect(debt(first, 13, 10)).toMatch(day);
        first.forcePersist();
        expect(readJson(historyOf(dir), "globalTechDebt")).toBeUndefined();
        expect(numberIn(readJson(historyOf(dir), "firstErrors"), "count")).toBe(10);

        // Another session begins with 13: it pays six, and three of them were older.
        expect(debt(new ChronosMemory(dir), 7, 13)).toMatch(/ -3 since/);
    });

    it("14. Persistence: JSON survives reload (new ChronosMemory on same dir)", () => {
        const dir = createTempDir();
        fs.writeFileSync(path.join(dir, "persist.ts"), "export const p = 1;");

        const c1 = new ChronosMemory(dir);
        c1.recordTrip(path.join(dir, "persist.ts"), "trip1");
        c1.recordSemanticError(path.join(dir, "persist.ts"), "err1");
        c1.forcePersist();

        // Reload
        const c2 = new ChronosMemory(dir);
        // File should still be tracked with decayed score
        // Original score: 10 + 3 = 13. After 1 session decay: 13 * 0.85 = 11.05
        const warning = c2.getContextWarnings(path.join(dir, "persist.ts"));
        // Score < 15, so no warning, but file should exist
        expect(warning).toBe("");

        // But the data persists - push it over threshold to verify
        c2.recordTrip(path.join(dir, "persist.ts"), "trip2");
        // Score = 11.05 + 10 = 21.05
        expect(c2.isHighFriction(path.join(dir, "persist.ts"))).toBe(true);
    });

    it("15. getHealthReport says how the errors go, and no number of what was not counted", () => {
        const chronos = new ChronosMemory(createTempDir()), of = { hidden: 0, files: 5, config: "tsconfig.json" };

        let report = chronos.getHealthReport({ errors: 8, before: 5, ...of });
        expect(report).toContain("DEGRADING");
        expect(report).toContain("+3");
        // The rows are as wide as the box.
        expect(new Set(report.split("\n").filter(line => /^[+|]/.test(line) && !line.includes("Trend")).map(line => line.length))).toEqual(new Set([52]));

        report = chronos.getHealthReport({ errors: 7, before: 10, ...of });
        expect(report).toContain("IMPROVING");
        expect(report).toContain("-3");

        report = chronos.getHealthReport({ errors: 5, before: 5, ...of });
        expect(report).toContain("STABLE");
        expect(report).not.toContain("only when");
        expect(chronos.getHealthReport({ errors: 5, before: 5, ...of, hidden: 4 })).toContain("It shows 4 of them only when the others are fixed.");

        report = chronos.getHealthReport({ errors: 6, before: undefined, ...of });
        expect(report).toContain("not compared");
        expect(report).not.toMatch(/DEGRADING|IMPROVING|STABLE/);

        report = chronos.getHealthReport({ notCounted: "there is no tsconfig.json" });
        expect(report).toContain("Not counted: there is no tsconfig.json.");
        expect(report).not.toMatch(/DEGRADING|IMPROVING|STABLE|Delta|Debt/);
    });

    it("16. Blast Radius: recordSemanticError tracks victim files, not edited file", () => {
        const dir = createTempDir();
        fs.writeFileSync(path.join(dir, "editor.ts"), "export function edit() {}");
        fs.writeFileSync(path.join(dir, "victim1.ts"), "import { edit } from './editor';");
        fs.writeFileSync(path.join(dir, "victim2.ts"), "import { edit } from './editor';");

        const chronos = new ChronosMemory(dir);

        // Simulate: editing editor.ts caused errors in victim1.ts and victim2.ts
        chronos.recordSemanticError(path.join(dir, "victim1.ts"), "TS2345: type mismatch");
        chronos.recordSemanticError(path.join(dir, "victim2.ts"), "TS2339: property missing");
        chronos.forcePersist();

        // Victims should have CFI, editor should not
        const files = savedFiles(dir);
        expect(objectIn(files, "victim1.ts").cfiScore).toBe(3.0);
        expect(objectIn(files, "victim2.ts").cfiScore).toBe(3.0);
        expect(files["editor.ts"]).toBeUndefined();
    });
});
