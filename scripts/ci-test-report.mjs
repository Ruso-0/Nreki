#!/usr/bin/env node
// CI helper: read vitest's JSON reports, print one GitHub annotation per failed
// test (annotations are readable without signing in, unlike job logs) and exit 1
// when anything failed or a report is missing.
// Usage: node scripts/ci-test-report.mjs test-results.json [browser-results.json ...]
import fs from "node:fs";
import path from "node:path";

const files = process.argv.length > 2 ? process.argv.slice(2) : ["test-results.json"];
const MAX_ANNOTATIONS = 10; // GitHub shows at most 10 error annotations per step

// Workflow-command escaping (https://docs.github.com/actions/reference/workflow-commands-for-github-actions)
/** @typedef {import("../src/utils/json.js").Json} Json */
/** @typedef {import("../src/utils/json.js").JsonObject} JsonObject */

/** @param {Json | undefined} value @returns {JsonObject} */
const objectOf = (value) => {
    if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("not a vitest JSON report: an object was expected");
    return value;
};
/** @param {Json | undefined} value @returns {Json[]} */
const listOf = (value) => {
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value)) throw new Error("not a vitest JSON report: a list was expected");
    return value;
};
/** @param {Json | undefined} value @returns {string} */
const textOf = (value) => {
    if (value === undefined || value === null) return "";
    if (typeof value !== "string") throw new Error("not a vitest JSON report: a text was expected");
    return value;
};

/** @param {Json} s */
const escData = (s) => String(s).replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
/** @param {Json} s */
const escProp = (s) => escData(s).replace(/:/g, "%3A").replace(/,/g, "%2C");
/** @param {Json} s */
const clean = (s) => String(s).replace(/\u001b\[[0-9;]*m/g, "").slice(0, 1800);

let shown = 0;
/** @param {string} relFile @param {Json} title @param {Json} message */
const annotate = (relFile, title, message) => {
    if (shown >= MAX_ANNOTATIONS) return;
    shown++;
    console.log(`::error file=${escProp(relFile)},title=${escProp(title)}::${escData(clean(message))}`);
};

let failed = false;
for (const file of files) {
    if (!fs.existsSync(file)) {
        console.log(`::error title=${escProp("No test report")}::${escData(`${file} was not written: vitest stopped before reporting.`)}`);
        failed = true;
        continue;
    }
    const report = objectOf(JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "")));
    for (const suite of listOf(report.testResults).map(objectOf)) {
        const relFile = path.relative(process.cwd(), textOf(suite.name)).split(path.sep).join("/");
        const failedTests = listOf(suite.assertionResults).map(objectOf).filter((a) => a.status === "failed");
        for (const t of failedTests) {
            annotate(relFile, t.fullName ?? t.title ?? "test", listOf(t.failureMessages).join("\n") || "(no message)");
        }
        // A suite can fail without a failed test: import error, failing hook.
        if (suite.status === "failed" && failedTests.length === 0) {
            annotate(relFile, "suite failed", suite.message || "(no message)");
        }
    }
    const failedTests = Number(report.numFailedTests ?? 0);
    const failedSuites = Number(report.numFailedTestSuites ?? 0);
    if (failedTests > 0 || failedSuites > 0 || report.success === false) {
        console.error(`${file}: ${failedTests} test(s) failed, ${failedSuites} suite(s) failed`);
        failed = true;
    } else {
        // Skipped tests are named: a green step whose browser tests were skipped proves nothing.
        console.log(`${file}: ${report.numPassedTests} tests passed, ${report.numPendingTests ?? 0} skipped`);
    }
}
process.exit(failed ? 1 : 0);
