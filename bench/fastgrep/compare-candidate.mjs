// node bench/fastgrep/compare-candidate.mjs pair1a,pair1b phase1b [nreki,nova,public]
// Pool raw samples, never per-process medians. Preserve all slow observations.
import assert from "node:assert/strict";
import fs from "node:fs";

// Optional fourth argument "full" measures only contexts with no omitted
// auxiliary stage or output truncation. Always publish the unfiltered run too.
const [runs, variant, repos = "nreki,nova,public", coverage = "all"] = process.argv.slice(2);
assert(["all", "full"].includes(coverage));
const tags = runs.split(",");
assert(tags.every(t => /^[a-z0-9-]+$/.test(t)) && new Set(tags).size === tags.length);
assert(["phase1b", "candidate"].includes(variant));
const percentile = (values, p) => values.toSorted((a, b) => a - b)[Math.ceil(values.length * p) - 1];
const pair = values => [0.5, 0.95].map(p => percentile(values, p));
const fmt = values => values.map(n => n.toFixed(2)).join("/");
const delta = (a, b) => (b / a - 1) * 100;
const change = (a, b) => (b > a ? "+" : "") + delta(a, b).toFixed(2) + "%";
const total = [], stages = [], edits = [], startup = [];
let failed = 0;
for (const repo of repos.split(",")) {
    assert(["nreki", "nova", "public"].includes(repo));
    const name = { nreki: "NREKI", nova: "Nova", public: "TypeScript" }[repo];
    const groups = ["base", variant].map(mode => tags.map(tag => {
        const path = ".nreki/fgv2/" + [tag, repo, mode].join("-") + ".json";
        const row = JSON.parse(fs.readFileSync(path, "utf8"));
        assert(row.complete && row.repo === repo && row.mode === mode, path);
        return row;
    }));
    const ref = groups[0][0];
    for (const group of groups) for (const r of group) {
        assert.equal(r.ready.backend, ref.ready.backend);
        assert(r.ready.semantic === "off" && r.ready.networkAttempts === 0, "Unverified offline run");
        assert.equal(r.editMode ?? "external", ref.editMode ?? "external");
        assert.equal(r.revisionTested, group[0].revisionTested);
        for (const key of ["runtime", "cpu", "seedHash", "fixtureHash", "files", "fixtureBytes"]) {
            assert(r[key] && r[key] === ref[key], key);
        }
    }
    console.log([name, ref.files, ref.ready.backend, ...groups.map(g => g[0].revisionTested)].join(" "), "\n");
    for (const group of groups) for (const r of group) {
        startup.push([name, r.revisionTested, ...["startupMs", "watcherMs", "ensureIndexedMs"].map(k => r.ready[k].toFixed(2))]);
    }
    for (const [phase, state] of [["cold", "Frío"], ["warm", "Caliente"], ["edit", "Edición"]]) {
        for (const kind of ["literal", "regex", "context"]) {
            if (coverage === "full" && kind !== "context") continue;
            const label = [name, state, kind];
            const samples = groups.map(group => group.flatMap(r => {
                const rows = r.samples[phase + "_" + kind];
                assert.equal(rows.length, r.repetitions);
                assert(rows.every(x => !x.partial && !x.unseen && !x.error && !x.empty && x.calls > 0 &&
                    (kind !== "context" || x.mentionCalls > 0)));
                return coverage === "full" ? rows.filter(x => !x.auxiliaryOmitted && !x.abridged) : rows;
            }));
            const counts = samples.map(rows => rows.length);
            assert(counts.every(n => n >= 30), [repo, phase, kind, ...counts].join(" "));
            if (coverage === "all") assert.equal(counts[0], counts[1]);
            const n = counts[0] === counts[1] ? counts[0] : counts.join("/");
            const times = key => samples.map(rows => pair(rows.map(x => x[key])));
            const [a, b] = times("totalMs");
            const fail = delta(a[0], b[0]) > 10;
            if (fail) failed++;
            total.push([...label, n, fmt(a), fmt(b), change(a[0], b[0]) + (fail ? " ⚠" : ""), change(a[1], b[1])]);
            const both = k => times(k).map(fmt).join(" → ");
            if (phase === "edit") edits.push([name, kind, both("editBarrierMs"), both("editToResponseMs")]);
            const flags = samples.map(rows => ["abridged", "auxiliaryOmitted"].map(k => rows.filter(r => r[k]).length).join("/"));
            stages.push([...label, ...["searchMs","listMs","readMs","verifyMs","tokenMs"].map(both), flags.join(" → ")]);
        }
    }
}
function table(head, rows) {
    console.log("| " + head.join(" | ") + " |");
    console.log("|" + "---|".repeat(head.length));
    for (const row of rows) console.log("| " + row.join(" | ") + " |");
    console.log();
}
table(["Repo","Estado","Consulta","n","Base","Evaluada","Δ p50","Δ p95"], total);
table(["Repo","Consulta","Escritura e índice","Desde escritura hasta respuesta"], edits);
table(["Repo","Estado","Consulta","Búsqueda","Lista","Lectura y examen local","Worker y entrega","Tokens","Recorte/auxiliar omitido"], stages);
table(["Repo","Revisión","Arranque","Watcher","Reconciliación"], startup);
console.log("Celdas con p50 sobre el límite de +10 %", failed, "/", total.length);
if (failed) process.exitCode = 1;
