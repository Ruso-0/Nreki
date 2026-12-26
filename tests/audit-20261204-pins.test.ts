/**
 * Audit 2026-12-04 M6: pinned rules were delivered once per engine. After a
 * /clear (a fresh client session on the same server) the agent no longer had
 * them, and they came back only with the drift heartbeat, 50 000 tokens later.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { NrekiEngine } from "../src/engine.js";
import { applyContextHeartbeat, type McpToolResponse, type RouterDependencies } from "../src/router.js";
import { addPin } from "../src/pin-memory.js";
import { SessionOutput } from "../src/session-output.js";
import { partsOf, routerParts } from "./router-parts.js";

const RULE = "Always answer in Spanish";
const roots: string[] = [];

afterEach(() => {
    for (let root = roots.pop(); root; root = roots.pop()) fs.rmSync(root, { recursive: true, force: true });
});

function engineFor(root: string): NrekiEngine {
    const { engine } = routerParts(root);
    vi.spyOn(engine, "getMetadata").mockReturnValue(null);
    vi.spyOn(engine, "setMetadata").mockReturnValue(undefined);
    vi.spyOn(engine, "getUsageStats").mockReturnValue({ total_input: 0, total_output: 0, total_saved: 0, tool_calls: 0 });
    return engine;
}

const depsFor = (engine: NrekiEngine, sessionOutput?: SessionOutput): RouterDependencies => partsOf(engine, { sessionOutput });

const read = (deps: RouterDependencies): string => {
    const response: McpToolResponse = { content: [{ type: "text", text: "export const a = 1;" }] };
    return applyContextHeartbeat("read", response, deps).content[0].text;
};

function pinnedProject(): string {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-m6-"));
    roots.push(root);
    addPin(root, RULE, "user");
    return root;
}

describe("M6: pins follow the client session", () => {
    it("a /clear (new SessionOutput, same engine) gets the pins again on its first read", () => {
        const engine = engineFor(pinnedProject());
        const deps = depsFor(engine, new SessionOutput());
        expect(read(deps)).toContain(RULE);
        expect(read(deps)).not.toContain(RULE);

        deps.sessionOutput = new SessionOutput(); // what withWorkspace does on /clear
        expect(read(deps)).toContain(RULE);
        expect(read(deps)).not.toContain(RULE);
    });

    it("a changed pin set is shown again in the same session", () => {
        const root = pinnedProject();
        const deps = depsFor(engineFor(root), new SessionOutput());
        expect(read(deps)).toContain(RULE);
        addPin(root, "Never commit without asking", "user");
        expect(read(deps)).toContain("Never commit without asking");
    });

    it("without session tracking the pins are still shown once per engine", () => {
        const engine = engineFor(pinnedProject());
        expect(read(depsFor(engine))).toContain(RULE);
        expect(read(depsFor(engine))).not.toContain(RULE);
    });
});
