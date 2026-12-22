import { describe, expect, it } from "vitest";
import { redactSettings } from "../src/utils/imports.js";

describe("settings beside context excerpts", () => {
    it("redacts inline JSON and YAML settings without consuming their neighbors", () => {
        const input = [
            '{"url": "local", "credentials": {"api_key": "sample1, extra", "port": 8080}}',
            "db: {password: abc12345, timeout: 30, token: another5value}",
        ].join("\n");
        expect(redactSettings(input)).toBe([
            '{"url": "local", "credentials": {"api_key": "<redacted>", "port": 8080}}',
            "db: {password: <redacted>, timeout: 30, token: <redacted>}",
        ].join("\n"));
    });

    it("blanks the entire quoted value including spaces, delimiters and escaped quotes", () => {
        expect(redactSettings('password: "sample123 \\"extra\\" # tail, more" # keep')).toBe('password: "<redacted>" # keep');
        expect(redactSettings("token: 'sample;1''s tail'")).toBe("token: '<redacted>'");
        expect(redactSettings('api_key: "sample123 tail\nport: 8080')).toBe('api_key: "<redacted>\nport: 8080');
    });

    it("preserves references, ordinary text, and translations in a flow mapping", () => {
        const input = 'db: {token: "${BOT_TOKEN_2026}", from_secret: AWS_S3_BUCKET, password: "Contraseña", max_tokens: 4096}';
        expect(redactSettings(input)).toBe(input);
    });
});
