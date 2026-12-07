/**
 * Review of the 2026-12-06 closure. SECRET_NAME started with an unanchored `[\w$-]*`: a long run
 * of name characters without a secret name ("x".repeat(40_000), a hex or base64url blob) was
 * rescanned from every position, 2.4 s per 40k-character chunk. clearChunks hashes the embedding
 * input of every removed chunk once vectors exist, so each re-index or delete of such a file paid it.
 */
import { describe, expect, it } from "vitest";
import { redactSecrets } from "../src/utils/imports.js";

const CANARY = "c4nary0k";

describe("redactSecrets on long runs of name characters", () => {
    it("takes linear time on a run that holds no secret name", () => {
        for (const run of ["x".repeat(40_000), "0123456789abcdef".repeat(2_500), "Ab3_-Zz9".repeat(5_000)]) {
            const code = `const blob = "${run}";`;
            const started = performance.now();
            expect(redactSecrets(code)).toBe(code);
            expect(performance.now() - started, run.slice(0, 16)).toBeLessThan(250);
        }
    });

    it("still finds a secret name wherever it starts inside its run", () => {
        const cases: Array<[string, boolean]> = [
            [`const appDbPassword = "p-${CANARY}";`, true],
            [`const $apiKey = "k-${CANARY}";`, true],
            [`config["x-api-key"] = "h-${CANARY}";`, true],
            [`let my_private_key = "pk-${CANARY}";`, true],
            [`const ${"x".repeat(5_000)}Secret = "s-${CANARY}";`, true],
            [`const primaryKey = "id-${CANARY}";`, false],
            [`const tokens = tokenize("${CANARY}");`, false],
        ];
        for (const [code, redacted] of cases) {
            expect(redactSecrets(code).includes(CANARY), code.slice(0, 40)).toBe(!redacted);
        }
    });
});
