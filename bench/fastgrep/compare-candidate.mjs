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
const ms = n => Number.isFinite(n) ? n.toFixed(2) : "—";
const delta = (a, b) => (b / a - 1) * 100;
const change = (a, b) => (b > a ? "+" : "") + delta(a, b).toFixed(2) + "%";
const total = [], stages = [], edits = [], startup = [], first = [], outcomes = [];
const kinds = ["regex", "literal", "context"];
const phases = [["cold", "Frío"], ["warm", "Caliente"], ["edit", "Edición"]];
const metrics = ["searchMs", "listMs", "readMs", "verifyMs", "tokenMs"];
const modes = ["base", variant];
const issues = [];
const revisions = new Map();
let access;
let failed = 0;

function valid(row, kind, phase, g5) {
    return row && !row.partial && !row.unseen && !row.error && !row.empty && row.calls > 0 &&
        (kind !== "context" || row.mentionCalls > 0) && (!g5 || row.networkAttempts === 0) &&
        Number.isFinite(row.totalMs) && row.totalMs > 0 && metrics.every(k => Number.isFinite(row[k])) &&
        (phase !== "edit" || (Number.isFinite(row.editBarrierMs) && Number.isFinite(row.editToResponseMs)));
}

function validPhase(r, phase, g5) {
    return Number.isInteger(r.repetitions) && r.repetitions > 0 && kinds.every(k => {
        const rows = r.samples?.[phase + "_" + k];
        return Array.isArray(rows) && rows.length === r.repetitions && rows.every(x => valid(x, k, phase, g5));
    });
}

// E1 uses the median of the stable cold reads from this process only.
function excess(r, kind) {
    const fsMs = x => x.listMs + x.readMs;
    const values = r.samples["cold_" + kind].map(fsMs).sort((a, b) => a - b);
    const mid = Math.floor(values.length / 2);
    const median = (values[mid] + values[Math.floor((values.length - 1) / 2)]) / 2;
    return fsMs(r.firstRound[kind]) - median;
}

function loadGroup(repo, name, mode) {
    const group = [];
    let starts = 0, firstFailures = 0, failedRuns = 0;
    for (const tag of tags) {
        const label = [tag, repo, mode].join("-");
        let r;
        try {
            r = JSON.parse(fs.readFileSync(".nreki/fgv2/" + label + ".json", "utf8"));
            if (r?.repo !== repo || r.mode !== mode || ![undefined, "g5"].includes(r.schema)) throw Error();
        } catch {
            issues.push(label + " sin informe válido");
            continue;
        }
        const g5 = r.schema === "g5";
        const condition = g5 ? r.access : "legacy";
        access ??= condition;
        const ready = r.ready;
        const timings = ["startupMs", "watcherMs", "ensureIndexedMs"].map(k => ready?.[k]);
        startup.push([name, tag, mode, r.revisionTested, condition, ...timings.map(ms)]);
        const verified = timings.every(Number.isFinite) && ready.backend && ready.semantic === "off" && ready.networkAttempts === 0;
        const conditions = !g5 || (r.aging?.access === condition && r.quarantined === false &&
            r.seed?.seedHash === r.seedHash && r.seed?.indexed > 0 && ready?.indexed === r.seed.indexed &&
            ready?.parsed === 0 && (r.platform !== "win32" ||
            (r.powerOnline === true && r.powerAfter === true && r.io?.samples > 0 && Number.isFinite(r.io.otherOpsPerSec))));
        const faults = Array.isArray(r.failures) ? r.failures : [];
        const firstOk = verified && g5 && !faults.some(f => f?.phase === "first") &&
            kinds.every(k => valid(r.firstRound?.[k], k, "first", true));
        const coldOk = validPhase(r, "cold", g5);
        const stable = coldOk && (condition === "stale" || (validPhase(r, "warm", g5) && validPhase(r, "edit", g5)));
        if (g5) {
            starts++;
            // A process that failed before ready could not complete its first round.
            if (!firstOk) firstFailures++;
            const e = firstOk && coldOk ? kinds.map(k => excess(r, k)) : [];
            first.push([name, tag, mode, condition, ...kinds.map(k => ms(r.firstRound?.[k]?.totalMs)),
                ...kinds.map((_, i) => ms(e[i])), e.length ? ms(Math.max(...e)) : "—", firstOk ? "sí" : "no"]);
        }
        if (!conditions) issues.push(label + " sin verificar alimentación, E/S, acceso o semilla");
        if (!r.complete || !verified || !conditions || !stable || faults.length || (g5 && (!firstOk || !Array.isArray(r.failures)))) {
            failedRuns++;
            issues.push(label + " incompleto o con fallos", ...faults.map(f =>
                [label, f?.phase, f?.kind, f?.index, f?.reason].join(" ")));
            continue;
        }
        if (condition !== access || (g5 && !["fresh", "stale"].includes(condition))) {
            issues.push(label + " mezcla condiciones de acceso o formatos");
            continue;
        }
        if (!revisions.has(mode)) revisions.set(mode, r.revisionTested);
        group.push(r);
    }
    if (starts) outcomes.push([name, mode, firstFailures + "/" + starts, failedRuns + "/" + starts]);
    return group;
}

for (const repo of repos.split(",")) {
    assert(["nreki", "nova", "public"].includes(repo));
    const name = { nreki: "NREKI", nova: "Nova", public: "TypeScript" }[repo];
    const groups = modes.map(mode => loadGroup(repo, name, mode));
    // Never recalculate a verdict using only the launches that survived.
    if (groups.some(group => group.length !== tags.length)) continue;
    const ref = groups[0][0];
    const fields = ["runtime", "cpu", "seedHash", "fixtureHash", "files", "fixtureBytes", "platform"];
    if (groups.some(group => group.some((r, i) => !r.revisionTested || r.revisionTested !== revisions.get(r.mode) ||
        r.repetitions !== groups[0][i].repetitions ||
        r.ready.backend !== ref.ready.backend || (r.editMode ?? "external") !== (ref.editMode ?? "external") ||
        fields.some(k => !r[k] || r[k] !== ref[k]) || JSON.stringify(r.phases) !== JSON.stringify(ref.phases)))) {
        issues.push(name + " con revisiones, condiciones o datos incompatibles");
        continue;
    }
    console.log([name, ref.files, ref.ready.backend, ...groups.map(g => g[0].revisionTested)].join(" "), "\n");
    for (const [phase, state] of phases) {
        if (access === "stale" && phase !== "cold") continue;
        for (const kind of ["literal", "regex", "context"]) {
            if (coverage === "full" && kind !== "context") continue;
            const label = [name, state, kind];
            const samples = groups.map(group => group.flatMap(r => {
                const rows = r.samples[phase + "_" + kind];
                return coverage === "full" ? rows.filter(x => !x.auxiliaryOmitted && !x.abridged) : rows;
            }));
            const counts = samples.map(rows => rows.length);
            if (counts.some(n => n < (access === "stale" ? 1 : 30)) ||
                (coverage === "all" && counts[0] !== counts[1])) {
                issues.push([...label, "muestras insuficientes o desiguales", ...counts].join(" "));
                continue;
            }
            const n = counts[0] === counts[1] ? counts[0] : counts.join("/");
            const times = key => samples.map(rows => pair(rows.map(x => x[key])));
            const [a, b] = times("totalMs");
            const fail = access !== "stale" && b[0] > a[0] * 1.10;
            if (fail) failed++;
            total.push([...label, n, fmt(a), fmt(b), change(a[0], b[0]) + (fail ? " ⚠" : ""), change(a[1], b[1])]);
            const both = k => times(k).map(fmt).join(" → ");
            if (phase === "edit") edits.push([name, kind, both("editBarrierMs"), both("editToResponseMs")]);
            const flags = samples.map(rows => ["abridged", "auxiliaryOmitted"].map(k => rows.filter(r => r[k]).length).join("/"));
            stages.push([...label, ...metrics.map(both), flags.join(" → ")]);
        }
    }
}
function table(head, rows) {
    if (!rows.length) return;
    console.log("| " + head.join(" | ") + " |");
    console.log("|" + "---|".repeat(head.length));
    for (const row of rows) console.log("| " + row.join(" | ") + " |");
    console.log();
}
table(["Repo","Estado","Consulta","n","Base","Evaluada","Δ p50","Δ p95"], total);
table(["Repo","Consulta","Escritura e índice","Desde escritura hasta respuesta"], edits);
table(["Repo","Estado","Consulta","Búsqueda","Lista","Lectura y examen local","Worker y entrega","Tokens","Recorte/auxiliar omitido"], stages);
table(["Repo","Bloque","Brazo","Revisión","Acceso","Arranque","Watcher","Reconciliación"], startup);
table(["Repo","Bloque","Brazo","Acceso","Regex inicial","Literal inicial","Context inicial",
    "E regex","E literal","E context","S","Inicial completa"], first);
table(["Repo","Brazo","Fallo inicial/arranques","Algún fallo/arranques"], outcomes);
if (access === "stale") console.log("Estrés con acceso viejo. Solo diagnóstico.");
else if (total.length) console.log("Celdas con p50 sobre el límite de +10 %", failed, "/", total.length);
for (const issue of issues) console.error(issue);
if (issues.length || failed) process.exitCode = 1;
