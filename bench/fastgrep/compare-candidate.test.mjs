// node --test bench/fastgrep/compare-candidate.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

/** @typedef {import("./compare-candidate.mjs").Row} Row */
/** @typedef {import("./compare-candidate.mjs").Launch & { samples: Record<string, Row[]> }} Report */

/** @param {string} mode @param {string} access @returns {Report} */
function report(mode, access) {
    const phases = access === "stale" ? ["cold"] : ["cold", "warm", "edit"];
    const repetitions = access === "stale" ? 3 : 15;
    const sample = { totalMs: 100, searchMs: 8, listMs: 1, readMs: 2, verifyMs: 3, tokenMs: 4,
        editBarrierMs: 5, editToResponseMs: 105, calls: 1, mentionCalls: 1, networkAttempts: 0 };
    /** @type {Record<string, Row>} */
    const firstRound = {};
    /** @type {Record<string, Row[]>} */
    const samples = {};
    for (const kind of ["regex", "literal", "context"]) {
        firstRound[kind] = { ...sample, totalMs: mode === "base" ? 100 : 9000, readMs: 31 };
        for (const phase of phases) {
            samples[phase + "_" + kind] = Array.from({ length: repetitions }, () => ({ ...sample }));
        }
    }
    return {
        schema: "g5", repo: "public", mode, access, phases, repetitions, firstRound, samples,
        runtime: "node", cpu: "cpu", platform: "win32", seedHash: "seed", fixtureHash: "fixture",
        files: 10, fixtureBytes: 100, revisionTested: mode, complete: true, failures: [],
        powerOnline: true, powerAfter: true, io: { samples: 4, otherOpsPerSec: 0 }, aging: { access },
        seed: { indexed: 10, seedHash: "seed" }, quarantined: false,
        ready: { backend: "rust-napi", startupMs: 50, watcherMs: 10, ensureIndexedMs: 35, indexed: 10, parsed: 0,
            semantic: "off", networkAttempts: 0 },
    };
}

// Run the CLI on synthetic reports. No server or real fixture is needed.
/** @param {import("node:test").TestContext} t @param {(row: Report, tag: string) => void} edit */
function compare(t, edit, access = "fresh") {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "fg-compare-"));
    t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
    const dir = path.join(cwd, ".nreki", "fgv2");
    fs.mkdirSync(dir, { recursive: true });
    for (const tag of ["a", "b"]) for (const mode of ["base", "candidate"]) {
        const r = report(mode, access);
        edit(r, tag);
        fs.writeFileSync(path.join(dir, tag + "-public-" + mode + ".json"), JSON.stringify(r));
    }
    const cli = path.join(import.meta.dirname, "compare-candidate.mjs");
    const result = spawnSync(process.execPath, [cli, "a,b", "candidate", "public"], { cwd, encoding: "utf8" });
    assert.ifError(result.error);
    return result;
}

test("rejects a rebuild, missing counter, or power loss even when queries succeeded", t => {
    /** @type {((r: Report) => void)[]} */
    const faults = [r => { assert(r.ready); r.ready.parsed = 10; }, r => { r.io = null; }, r => { r.powerAfter = false; }];
    for (const modify of faults) {
        const result = compare(t, modify);
        assert.equal(result.status, 1);
        assert.match(result.stderr, /sin verificar/);
    }
});

test("pools stable observations, allows exactly +10% and reports both p95 and the first round separately", t => {
    const r = compare(t, (row, tag) => {
        if (row.mode === "candidate") for (const x of row.samples.cold_regex) x.totalMs = tag === "a" ? 110 : 1100;
    });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /Frío \| regex \| 30 \| 100.00\/100.00 \| 110.00\/1100.00/u);
    assert.match(r.stdout, /candidate \| fresh \| 9000.00 \| 9000.00 \| 9000.00 \| 29.00 \| 29.00 \| 29.00 \| 29.00/u);
    assert.match(r.stdout, /límite de \+10 % 0 \/ 9/u);
});

test("fails on a stable p50 regression and retains legacy runs", t => {
    const r = compare(t, row => {
        /** @type {("schema" | "access" | "firstRound" | "failures")[]} */
        const later = ["schema", "access", "firstRound", "failures"];
        for (const key of later) delete row[key];
        if (row.mode === "candidate") for (const x of row.samples.edit_context) x.totalMs = 111;
    });
    assert.equal(r.status, 1);
    assert.match(r.stdout, /límite de \+10 % 1 \/ 9/u);
    assert.doesNotMatch(r.stdout, /Regex inicial/u);
});

test("summarizes attempts including a failed launch and a failed stable query without survivor bias", t => {
    const r = compare(t, (row, tag) => {
        if (row.mode === "base") return;
        if (tag === "a") {
            delete row.ready;
            row.complete = false;
            assert(row.failures);
            row.failures.push({ phase: "ready", reason: "timeout" });
        } else row.samples.edit_literal[0].unseen = true;
    });
    assert.equal(r.status, 1);
    assert.match(r.stdout, /candidate \| 1\/2 \| 2\/2/u);
    assert.match(r.stderr, /a-public-candidate ready .*timeout/u);
    assert.doesNotMatch(r.stdout, /Celdas con p50/u);
});

test("a short stale block is diagnostic but still fails on a first-round error", t => {
    const slow = compare(t, row => {
        if (row.mode === "candidate") for (const x of row.samples.cold_literal) x.totalMs = 500;
    }, "stale");
    assert.equal(slow.status, 0, slow.stderr);
    assert.match(slow.stdout, /Frío \| literal \| 6 /u);
    assert.match(slow.stdout, /Solo diagnóstico/u);
    const bad = compare(t, row => { assert(row.firstRound); row.firstRound.regex.partial = true; }, "stale");
    assert.equal(bad.status, 1);
    assert.match(bad.stdout, /candidate \| 2\/2 \| 2\/2/u);
});

test("rejects mixed access conditions, mixed revisions and unverified network isolation", t => {
    /** @type {((row: Report) => void)[]} */
    const mixes = [
        row => { row.access = "stale"; },
        row => { row.revisionTested = "other"; },
        row => { row.samples.warm_context[0].networkAttempts = 1; },
    ];
    for (const edit of mixes) {
        const r = compare(t, (row, tag) => { if (tag === "b" && row.mode === "candidate") edit(row); });
        assert.equal(r.status, 1);
        assert.doesNotMatch(r.stdout, /Celdas con p50/u);
    }
});
