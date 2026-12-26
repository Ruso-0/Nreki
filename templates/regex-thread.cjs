/**
 * The thread where fast_grep runs a regex: one that would never end is stopped with its thread, and the server goes on.
 * src/utils/regex-worker.ts starts it with this text.
 *
 * @import { Json, JsonObject } from "../src/utils/json.js" with { "resolution-mode": "import" }
 * @import { Messages } from "../src/utils/messages.js" with { "resolution-mode": "import" }
 * @import { RegexMatch } from "../src/utils/regex-worker.js" with { "resolution-mode": "import" }
 */
const { parentPort } = require("node:worker_threads");

/** @param {Json | undefined} value @returns {JsonObject} */
const objectOf = (value) => {
    if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("the regex thread expected an object");
    return value;
};
/** @param {Json | undefined} value @returns {value is string[]} */
const areTexts = (value) => {
    if (Array.isArray(value) === false) return false;
    for (const text of value) if (typeof text !== "string") return false;
    return true;
};

/**
 * The matches of one text, or null past 10 000 (an inventory that would be incomplete).
 * @param {RegExp} regex @param {boolean} multiline @param {string} text @returns {RegexMatch[] | null}
 */
function scanText(regex, multiline, text) {
    /** @type {RegexMatch[]} */
    const result = [];
    /** @type {RegExpExecArray | null} */
    let match;
    if (multiline) {
        regex.lastIndex = 0;
        while ((match = regex.exec(text)) !== null) {
            result.push({ at: match.index, len: Math.max(1, match[0].length), value: match[0] });
            if (match[0].length === 0) {
                if (regex.lastIndex >= text.length) break;
                regex.lastIndex++;
            }
            if (result.length >= 10000) return null;
        }
        return result;
    }
    let pos = 0;
    while (pos < text.length) {
        const nl = text.indexOf("\n", pos);
        const lineEnd = nl === -1 ? text.length : nl;
        const cleanEnd = lineEnd > pos && text.charCodeAt(lineEnd - 1) === 13 ? lineEnd - 1 : lineEnd;
        const line = text.slice(pos, cleanEnd);
        regex.lastIndex = 0;
        while ((match = regex.exec(line)) !== null) {
            result.push({ at: pos + match.index, len: Math.max(1, match[0].length), value: match[0] });
            if (match[0].length === 0) {
                if (regex.lastIndex >= line.length) break;
                regex.lastIndex++;
            }
            if (result.length >= 10000) return null;
        }
        if (nl === -1) break;
        pos = nl + 1;
    }
    return result;
}

/** @param {Json} value @returns {{ regex: RegExp, multiline: boolean }} */
function searchOf(value) {
    const { source, flags, multiline } = objectOf(value);
    if (typeof source !== "string" || typeof flags !== "string" || typeof multiline !== "boolean") throw new Error("the regex thread got a pattern without its parts");
    const wanted = multiline ? flags.replace(/y/g, "") + "gm" : flags.replace(/[my]/g, "") + "g";
    return { regex: new RegExp(source, [...new Set(wanted)].join("")), multiline };
}

/** @param {Messages & { postMessage(answer: Json): void }} server */
function serve(server) {
    /** The pattern of the first batch, kept for the ones that come without it. @type {ReturnType<typeof searchOf> | undefined} */
    let search;
    server.on("message", (message) => {
        try {
            const { texts, pattern } = objectOf(message);
            if (pattern) search = searchOf(pattern);
            if (!search || !areTexts(texts)) throw new Error("the regex thread got a batch without a pattern or without texts");
            /** @type {RegexMatch[][]} */
            const matches = [];
            for (const text of texts) {
                const found = scanText(search.regex, search.multiline, text);
                if (found === null) return server.postMessage({ matches: [], truncated: true });
                matches.push(found);
            }
            server.postMessage({ matches, truncated: false });
        } catch (error) {
            server.postMessage({ error: error instanceof Error ? error.message : String(error) });
        }
    });
}
if (parentPort) serve(parentPort);
