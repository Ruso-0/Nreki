import { describe, expect, it, vi } from "vitest";
import { asError, codeOf, messageOf, placeOf, sqliteCodeOf } from "../src/utils/errors.js";
import { logger } from "../src/utils/logger.js";

const missing = Object.assign(new Error("no such file"), { code: "ENOENT" });

describe("what a catch gets", () => {
    it.each([
        ["an Error", missing, "no such file", "ENOENT"],
        ["an object with the fields of an error", { message: "stopped", code: "EXIT" }, "stopped", "EXIT"],
        ["an error with a code of another type", { message: "failed", code: 1 }, "failed", undefined],
        ["an object whose message is no text", { message: 7 }, "[object Object]", undefined],
        ["a text", "plain", "plain", undefined],
        ["nothing", undefined, "undefined", undefined],
        ["null", null, "null", undefined],
    ])("is read when it is %s", (_what, thrown, text, code) => {
        expect(messageOf(thrown)).toBe(text);
        expect(codeOf(thrown)).toBe(code);
    });

    it("uses the same values it checked even if the thrown object has getters", () => {
        let messages = 0, codes = 0, sqlite = 0, places = 0, lines = 0, columns = 0;
        const thrown = {
            get message() { return messages++ === 0 ? "denied" : null; },
            get code() { return codes++ === 0 ? "EPERM" : false; },
            get errcode() { return sqlite++ === 0 ? 261 : undefined; },
        };
        class ParseFailure extends Error {
            get loc() {
                return places++ === 0 ? {
                    get line() { return lines++ === 0 ? 3 : "bad"; },
                    get column() { return columns++ === 0 ? 0 : false; },
                } : null;
            }
        }
        expect(messageOf(thrown)).toBe("denied");
        expect(codeOf(thrown)).toBe("EPERM");
        expect(sqliteCodeOf(thrown)).toBe(5);
        expect(placeOf(new ParseFailure())).toEqual({ line: 3, column: 0 });
    });

    it("stays the same Error, and anything else is told as the cause of one", () => {
        expect(asError(missing)).toBe(missing);
        const other = asError("plain");
        expect(other).toBeInstanceOf(Error);
        expect(other.message).toBe("plain");
        expect(other.cause).toBe("plain");
    });

    it("goes to the log with its stack", () => {
        let written = "";
        const write = vi.spyOn(process.stderr, "write").mockImplementation(chunk => { written += String(chunk); return true; });
        try { logger.error("It failed:", missing); logger.error("Alone"); } finally { write.mockRestore(); }
        expect(written).toContain(`It failed: ${missing.stack}\n`);
        expect(written).toMatch(/Alone\n$/);
    });
});
