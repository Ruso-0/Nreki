import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NrekiEngine } from "../src/engine.js";
import { CognitiveEnforcer } from "../src/hooks/cognitive-enforcer.js";
import { handleContext } from "../src/handlers/context-pack.js";
import type { RouterDependencies } from "../src/router.js";
import { SessionOutput } from "../src/session-output.js";
import { estimateTokens } from "../src/utils/token-estimator.js";

describe("context for related functions in a small module", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-context-siblings-"));
    const file = path.join(dir, "labels.ts");
    const source = [
        "export function renderLabel(label: string) { return label; }",
        "export function renderCompactLabel(label: string) { return label.trim(); }",
        "export function renderDetailed(label: string) { return label.toUpperCase(); }",
        "export function renderInvoice(price: number) { return Math.round(price); }",
        "export function renderPrivateLabel(label: string) { const apiKey = 'fixture'; return apiKey + label; }",
        "export class Other { renderStoreLabel(label: string) { return label.repeat(2); } }",
    ].join("\n");
    const engine = new NrekiEngine({ dbPath: path.join(dir, ".nreki.db"), watchPaths: [dir] });
    beforeAll(async () => {
        fs.writeFileSync(file, source);
        await engine.indexDirectory(dir);
    });
    afterAll(() => {
        engine.shutdown();
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    });
    async function ask(query: string, token_budget?: number) {
        const sessionOutput = new SessionOutput();
        const enforcer = new CognitiveEnforcer(dir, "new-session");
        const focused = vi.spyOn(enforcer, "registerFocusedSymbols");
        const raw = vi.spyOn(enforcer, "registerRawRead");
        const deps = { engine, sessionOutput, enforcer } as RouterDependencies;
        const response = await handleContext({ action: "context", path: "labels.ts", query, token_budget }, deps);
        const text = response.content[0].text;
        const receipt = /Read receipt: (\S+)/.exec(text)?.[1] ?? "";
        return { text, delta: sessionOutput.delta(receipt, file, source), focused: focused.mock.calls.flatMap(([, names]) => names), raw: raw.mock.calls.length };
    }
    it("delivers and credits related variants, excluding nested, unrelated and sensitive functions", async () => {
        const { text, delta, focused, raw } = await ask("Inspect renderLabel and its variants");
        expect(text).toContain("return label.trim()");
        expect(text).toContain("return label.toUpperCase()");
        expect(text).not.toMatch(/Math\.round|renderPrivateLabel|renderStoreLabel/);
        expect(delta).toContain("return Math.round");
        expect(delta).not.toContain("return label.toUpperCase()");
        expect(focused.sort()).toEqual(["renderCompactLabel", "renderDetailed", "renderLabel"]);
        expect(raw).toBe(0);
    });
    it("keeps a single-name lookup focused and respects the requested budget", async () => {
        const exact = await ask("Inspect renderLabel");
        expect(exact.text).not.toContain("renderCompactLabel");
        expect(exact.delta).toContain("return label.trim()");
        const tight = await ask("Inspect renderLabel and its variants", 300);
        expect(estimateTokens(tight.text)).toBeLessThanOrEqual(300);
    });
});
