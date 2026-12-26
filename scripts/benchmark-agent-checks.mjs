/**
 * Runs what an agent left in the current folder, and fails when it does not do what the task asks for. benchmark-agent-ab.mjs
 * starts it in the folder of each trial: that code runs in a process of its own.
 * Usage: node benchmark-agent-checks.mjs tiers|gallery
 */
import path from "node:path";
import { pathToFileURL } from "node:url";

/** @param {string} file */
const urlOf = (file) => pathToFileURL(path.resolve(file)).href;

/** @type {Record<string, () => Promise<boolean>>} */
const checks = {
    async tiers() {
        /** @type {Promise<{ first: number[], remaining: number[], tierFor(value: number, threshold: number): number }>} */
        const written = import(urlOf("tiers.mjs"));
        const { first, remaining, tierFor } = await written;
        const all = [...first, ...remaining];
        return all.length === 6000 && all.every((x, i) => x === i + 100) && [9, 10, 11].map((x) => tierFor(x, 10)).join() === "1,2,2";
    },
    /** The least of a page that its script needs: one button, clicked as soon as somebody listens to it. */
    async gallery() {
        let open = false;
        /** @param {string} event @param {() => void} listener */
        const addEventListener = (event, listener) => { if (event === "click") listener(); };
        /** @param {string} name */
        const add = (name) => { open = name === "open"; };
        /** @param {string} selector */
        const querySelector = (selector) => selector === ".gallery__open" ? { addEventListener } : null;
        Object.assign(globalThis, { document: { body: { classList: { add } }, querySelector } });
        /** @type {Promise<void>} */
        const ran = import(urlOf("gallery.js"));
        await ran;
        return open;
    },
};

if (!await checks[process.argv[2]]()) process.exit(1);
