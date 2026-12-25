/** Run explicitly with node --import tsx scripts/benchmark-voyage-rerank.mjs --live. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { NrekiEngine } from "../src/engine.js";
import { availableVoyageKey } from "../src/utils/voyage-key.js";

if (!process.argv.includes("--live")) throw new Error("Pass --live to send this synthetic corpus to Voyage.");
if (!availableVoyageKey()) throw new Error("Configure a Voyage key for the live retrieval benchmark.");

const snippets = {
 'CertButton.tsx': "export function CertButton({open}: {open: boolean}) { return <button>{open ? 'Cerrar constancia' : 'Ver constancia completa'}</button>; }",
 'LegalCopy.ts': "export function legalCopy() { return 'Ver condiciones legales para una constancia: documentación completa y constancia vigente.'; }",
 'Cinema.ts': "export function playOpeningSequence(movie: HTMLVideoElement, logo: HTMLElement) { movie.autoplay = true; logo.hidden = true; movie.onended = () => movie.pause(); }",
 'Pause.ts': "export function pauseTask(queue: string[]) { const paused = queue.shift(); return { waiting: queue.length, paused }; }",
 'Billing.ts': "export function prorateRefund(amount: number, unusedDays: number, cycleDays: number) { return Math.round(amount * unusedDays / cycleDays); }",
 'Receipt.ts': "export function sendReceipt(amount: number, chargedOn: Date) { return { amount, chargedOn: chargedOn.toISOString(), kind: 'invoice' }; }",
 'Dates.ts': "export function formatDateOnly(iso: string) { const [year, month, day] = iso.split('-'); return [day, month, year].join('/'); }",
 'Deadline.ts': "export function isOverdue(due: Date, now: Date) { return due.getTime() < now.getTime(); }",
 'Cache.ts': "export function drainExpiredEntries(entries: Map<string, number>, now: number) { for(const [key, deadline] of entries) if (deadline < now) entries.delete(key); }",
 'Theme.ts': "export function swapNightTheme(dark: boolean) { document.documentElement.dataset.theme = dark ? 'night' : 'day'; }",
 'Reset.tsx': "export function ResetButton() { return <button aria-label='Restablecer contraseña'>Recuperar acceso</button>; }",
 'Lists.ts': "export function uniqueKeys(keys: string[]) { return Array.from(new Set(keys)); }",
};

const queries = [
    ["Ver constancia completa", "CertButton.tsx"],
    ["video autoplay inicio logo escenas pausar", "Cinema.ts"],
    ["prorrateo de devolución por días sin usar", "Billing.ts"],
    ["formatDateOnly", "Dates.ts"],
    ["drainExpiredEntries", "Cache.ts"],
    ["borrar claves caducadas en memoria", "Cache.ts"],
    ["cambiar los colores al anochecer", "Theme.ts"],
    ["Restablecer contraseña", "Reset.tsx"],
    ["detect overdue due date", "Deadline.ts"],
    ["remove repeated keys", "Lists.ts"],
];
const endpoint = new Set(["https://api.voyageai.com/v1/embeddings", "https://api.voyageai.com/v1/rerank"]);
const root = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-rr-synth-"));
/** @type {{ kind: string, status: number | string, ms: number }[]} */
const calls = [];
const fetchImpl = globalThis.fetch;
globalThis.fetch = async (/** @type {Parameters<typeof fetch>[0]} */ url, /** @type {RequestInit | undefined} */ init) => {
    if (!endpoint.has(String(url))) throw new Error("Unexpected benchmark destination");
    if (typeof init?.body !== "string") throw new Error("Expected a JSON request body");
    const kind = z.object({ input_type: z.string().optional() }).parse(JSON.parse(init.body)).input_type ?? "rerank";
    const start = performance.now();
    try {
        const res = await fetchImpl(url, init);
        calls.push({ kind, status: res.status, ms: Math.round(performance.now() - start) });
        return res;
    } catch (err) {
        calls.push({ kind, status: err instanceof Error ? err.name : String(err), ms: Math.round(performance.now() - start) });
        throw err;
    }
};

/** @param {number[]} samples */
function percentiles(samples) {
    const sorted = [...samples].sort((a, b) => a - b);
    const pick = (/** @type {number} */ q) => Number(sorted[Math.ceil(sorted.length * q) - 1].toFixed(2));
    return { p50: pick(0.5), p95: pick(0.95) };
}

/** @param {"bm25" | "dense" | "rerank"} mode */
async function run(mode) {
    process.env.NREKI_SEMANTIC = mode === "bm25" ? "off" : "voyage";
    process.env.NREKI_VOYAGE_RERANK = mode === "rerank" ? "1" : "off";
    process.env.NREKI_VOYAGE_MODEL = "voyage-code-4";
    process.env.NREKI_VOYAGE_RERANK_MODEL = "rerank-3";
    const engine = new NrekiEngine({ dbPath: path.join(root, ".nreki.db"), watchPaths: [root] });
    try {
        const before = calls.length;
        await engine.ensureIndexed();
        if (mode !== "bm25") {
            const coverage = await engine.syncSemanticIndex();
            if (!coverage?.total || coverage.embedded !== coverage.total) throw new Error("Incomplete dense index");
        }
        const firstQuery = calls.length;
        /** @type {number[]} */
        const cold = [];
        /** @type {number[]} */
        const ranks = [];
        /** @type {number[]} */
        const warm = [];
        for (const [query, target] of queries) {
            const start = performance.now();
            const hits = await engine.search(query, 10);
            cold.push(performance.now() - start);
            ranks.push(1 + hits.findIndex(hit => path.basename(hit.path) === target));
        }
        const warmStart = calls.length;
        for (const [query] of queries) {
            const start = performance.now();
            await engine.search(query, 10);
            warm.push(performance.now() - start);
        }
        const queriesSent = calls.slice(firstQuery, warmStart);
        if (calls.slice(before).some(c => c.status !== 200) ||
            (mode !== "bm25" && queriesSent.filter(c => c.kind === "query").length !== queries.length) ||
            (mode === "rerank" && !queriesSent.some(c => c.kind === "rerank"))) {
            throw new Error("Incomplete remote measurements: " + JSON.stringify(calls.slice(before)));
        }
        return {
            mode, labeledQueries: queries.length, ranks, recallAt1: ranks.filter(r => r === 1).length / ranks.length,
            recallAt3: ranks.filter(r => r > 0 && r <= 3).length / ranks.length,
            mrr: ranks.reduce((sum, r) => sum + (r ? 1 / r : 0), 0) / ranks.length,
            coldMs: percentiles(cold), warmMs: percentiles(warm), queryRequests: queriesSent,
            indexingRequests: calls.slice(before, firstQuery), warmRequests: calls.length - warmStart,
        };
    } finally {
        engine.shutdown();
    }
}

try {
    for (const [file, text] of Object.entries(snippets)) fs.writeFileSync(path.join(root, file), text);
    /** @type {Awaited<ReturnType<typeof run>>[]} */
    const results = [];
    /** @type {("bm25" | "dense" | "rerank")[]} */
    const modes = ["bm25", "dense", "rerank"];
    for (const mode of modes) results.push(await run(mode));
    console.log(JSON.stringify(results, null, 2));
} finally {
    globalThis.fetch = fetchImpl;
    fs.rmSync(root, { recursive: true, force: true });
}
