import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NrekiEngine } from "../src/engine.js";
import { handleContext } from "../src/handlers/context-pack.js";
import { SessionOutput } from "../src/session-output.js";
import { estimateTokens } from "../src/utils/token-estimator.js";
import { defined } from "./defined.js";
import { partsOf } from "./router-parts.js";

describe("context respects declaration boundaries and request size", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-context-boundary-"));
    const engine = new NrekiEngine({ watchPaths: [root], dbPath: path.join(root, ".nreki.db") });
    const fields = Array.from({ length: 20 }, (_, i) => "customField" + i);
    const events = Array.from({ length: 8 }, (_, i) =>
        "export function sayHello" + i + "(e: Record<string, number>) {\n" +
        fields.map(f => "    console.log(e." + f + ");").join("\n") + "\n}").join("\n");
    const row = "export function firstMethod() { return 1; } export function secondMethod() { return 2; }";

    beforeAll(async () => {
        fs.writeFileSync(path.join(root, "same.ts"), row + "\n");
        fs.writeFileSync(path.join(root, "events.ts"), events);
        fs.writeFileSync(path.join(root, "class.ts"), "export class TinyBox { addOne() { return 1; } }\n");
        await engine.ensureIndexed();
    });
    afterAll(() => {
        engine.shutdown();
        fs.rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    });
    async function answer(file: string, query: string, token_budget: number) {
        const sessionOutput = new SessionOutput();
        const response = await handleContext({ action: "context", path: file, query, token_budget },
            partsOf(engine, { sessionOutput, clientInfo: { name: "codex", version: "1" } }));
        return { text: response.content[0].text, sessionOutput };
    }
    it("shows two adjacent declarations on one line when both were explicitly requested", async () => {
        const { text } = await answer("same.ts", "firstMethod() secondMethod()", 300);
        expect(text).toContain("firstMethod() { return 1; }");
        expect(text).toContain("secondMethod() { return 2; }");
    });
    it("does not repeat the body of a method nested in a one-line class", async () => {
        const { text } = await answer("class.ts", "TinyBox addOne()", 300);
        expect(text.split("return 1;")).toHaveLength(2);
    });
    it.each([300, 900])("keeps occurrence metadata within the %i token limit without trimming read ranges", async budget => {
        const { text, sessionOutput } = await answer("events.ts", fields.join(" "), budget);
        expect(estimateTokens(text)).toBeLessThanOrEqual(budget);
        expect(text).toContain("console.log(e.customField");
        const receipt = text.match(/Read receipt: (\S+)/)?.[1];
        expect(receipt).toBeDefined();
        const delta = sessionOutput.delta(defined(receipt), path.join(root, "events.ts"), events);
        expect(delta).toBeDefined();
        const lines = events.split("\n");
        for (const [, start, end] of defined(delta).matchAll(/\[L(\d+)–L(\d+) unchanged/g)) {
            expect(text).toContain(lines.slice(Number(start) - 1, Number(end)).join("\n"));
        }
    });
});
