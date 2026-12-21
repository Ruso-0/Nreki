// Loaded only by candidate.mjs in its disposable stdio server. No instrumentation
// or additional MCP endpoint is installed in a normal NREKI process.
import { appendFileSync, readFileSync } from "node:fs";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { registerHooks } from "node:module";
import { Socket } from "node:net";
import { pathToFileURL } from "node:url";
import { isMainThread } from "node:worker_threads";

// Only the disposable stdio process and its workers import this module.
// Fail closed even if a later server release discovers another credential.
let networkAttempts = 0;
function offline() {
    networkAttempts++;
    throw Error("The local benchmark cannot make network requests");
}
Socket.prototype.connect = offline;
globalThis.fetch = offline;
if (process.env.NREKI_VOYAGE_API_KEY || process.env.VOYAGE_API_KEY || process.env.NREKI_SEMANTIC !== "off" ||
    !process.env.NREKI_TRUST_DIR || process.env.NREKI_TRUST_DIR !== process.env.USERPROFILE) {
    throw Error("Expected an isolated benchmark profile");
}

// Older workers inherit --import. Never install the hook or look up the
// server entry point in a worker (an eval worker need not have argv[1]).
const main = isMainThread ? pathToFileURL(process.argv[1]) : import.meta.url;
const files = new Map(["index.js", "utils/regex-worker.js", "utils/token-estimator.js", "middleware/circuit-breaker.js"]
    .map(name => [new URL(name, main).href, name]));
const blank = () => ({ searchMs: 0, listMs: 0, readMs: 0, verifyMs: 0, tokenMs: 0,
    calls: 0, mentionCalls: 0, navMs: 0, examined: 0, skipped: 0, partial: false });
let trace = blank(), engine, original, marker;
const counters = () => ({ graphResets: 0, indexCalls: 0, saves: 0, saveMs: 0 });
let activity = counters();
function memory() {
    const budget = engine?.regexTexts?.budget;
    return { rssBytes: process.memoryUsage.rss(), indexUsedBytes: budget?.usedBytes ?? 0,
        indexLimitBytes: budget?.limitBytes ?? 0 };
}
function observe(obj, method, key) {
    const fn = obj[method];
    if (typeof fn !== "function") throw Error("Missing benchmark method " + method);
    obj[method] = async function (...args) {
        const t = performance.now(), row = trace, verified = row.verifyMs;
        try {
            const result = await fn.apply(this, args);
            if (method === "fastGrep" && marker && args[1] === 400 && args[2]?.ignoreCase) {
                row.seenMarker = result.some(hit => hit.source?.includes(marker));
            }
            return result;
        }
        finally {
            row[key] += performance.now() - t - (key === "readMs" ? row.verifyMs - verified : 0);
            if (method === "fastGrep") {
                row.calls++;
                if (args[1] === 400 && args[2]?.ignoreCase) row.mentionCalls++;
                const cov = args[2]?.coverage;
                row.examined += Math.max(0, cov?.examined ?? 0) + (cov?.text ?? 0);
                row.skipped += cov?.skipped ?? 0;
            }
        }
    };
}
function attach(instance) {
    engine = instance;
    const metrics = engine.recordNavigationMetrics.bind(engine);
    engine.recordNavigationMetrics = m => {
        trace.navMs = m.responseMs;
        trace.partial = m.partial;
        return metrics(m);
    };
    // Count work from the start of each edit through the response, including
    // duplicate watcher callbacks. Keep these methods synchronous.
    for (const [target, method, field] of [[engine, "resetGraph", "graphResets"],
        [engine, "indexFile", "indexCalls"], [engine.db, "saveLocked", "saves"]]) {
        const originalFn = target[method];
        if (typeof originalFn !== "function") throw Error("Missing counter " + method);
        target[method] = function (...args) {
            activity[field]++;
            if (field !== "saves") return originalFn.apply(this, args);
            const start = performance.now();
            try { return originalFn.apply(this, args); }
            finally { activity.saveMs += performance.now() - start; }
        };
    }
    observe(engine, "fastGrep", "searchMs");
    observe(engine.textFiles, "list", "listMs");
    observe(engine, "eachIndexedText", "readMs");
    observe(engine.textFiles, "eachText", "readMs");
}

if (isMainThread && process.env.FG_LOG) {
    const loop = monitorEventLoopDelay({ resolution: 20 });
    loop.enable();
    setInterval(() => {
        const progress = engine?.getIndexProgress();
        appendFileSync(process.env.FG_LOG, JSON.stringify({time: Date.now(), cpu: process.cpuUsage(), ...memory(),
            loopMaxMs: loop.max / 1e6, verified: progress?.filesVerified, calls: trace.calls }) + "\n");
        loop.reset();
    },5000).unref();
}
if (isMainThread) globalThis.fgLatency = {
    async control(op, instance, nextMarker) {
        if (!engine) attach(instance);
        if (instance !== engine) throw Error("Workspace changed");
        const t = performance.now();
        const extra = {};
        if (op === "ready") {
            extra.backend = (await import(new URL("native/accelerator.js", main))).nativeBackend();
            const ready = engine.startWatcher();
            await ready;
            extra.watcherMs = performance.now() - t;
            const start = performance.now();
            await engine.ensureIndexed();
            // A policy notification during startup may queue a second pass
            // behind the first one. Never time a partial/warming index.
            await new Promise(resolve => setImmediate(resolve));
            await engine.startWatcher();
            await engine.ensureIndexed();
            if (engine.backgroundIndexPromise) await engine.backgroundIndexPromise;
            extra.ensureIndexedMs = performance.now() - start;
            extra.semantic = engine.navigationVoyageState();
            extra.networkAttempts = networkAttempts;
            extra.indexed = engine.db.getFileCount();
            extra.parsed = engine.getIndexProgress().parseCount;
            if (!engine.hasFreshIndex() || !engine.hasIndexedFiles() || !engine.getIndexProgress().filesVerified) throw Error("Index not ready");
        } else if (op === "cold") {
            // Preserve the reconciled symbol index and watcher. Reset the
            // text corpus, file lists, worker and acceleration structures.
            engine.regexTexts?.clear();
            engine.fgCache.texts.clear();
            engine.literalOrder = null;
            engine.textFiles.setLive(true);
            await this.closeIdle?.();
        } else if (op === "plan") {
            marker = nextMarker;
            activity = counters();
            if (process.env.FG_EDIT === "internal") {
                original ??= readFileSync(process.env.FG_LATENCY_EDIT, "utf8");
                engine.expectInternalEdit(process.env.FG_LATENCY_EDIT,
                    original + "\n// " + process.env.FG_QUERY + " " + marker + "\n");
            }
        } else if (op === "edit") {
            await engine.indexFile(process.env.FG_LATENCY_EDIT, { verifyContent: true });
        } else if (op === "gc") {
            if (!globalThis.gc) throw Error("Start the benchmark server with --expose-gc");
            for (let i = 0; i < 2; i++) {
                globalThis.gc();
                await new Promise(resolve => setImmediate(resolve));
            }
            globalThis.gc();
            const mem = process.memoryUsage();
            Object.assign(extra, { heapUsedBytes: mem.heapUsed, heapTotalBytes: mem.heapTotal,
                externalBytes: mem.external, arrayBuffersBytes: mem.arrayBuffers });
        }
        trace = blank();
        const data = { elapsedMs: performance.now() - t, ...memory(), ...extra };
        return { content: [{ type: "text", text: JSON.stringify(data) }] };
    },
    token(fn, args) {
        const t = performance.now();
        try { return fn(...args); }
        finally { trace.tokenMs += performance.now() - t; }
    },
    async regex(fn, source, flags, next, ...args) {
        const t = performance.now(), row = trace;
        let load = 0;
        try {
            return await fn(source, flags, async () => {
                const from = performance.now();
                try { return await next(); }
                finally { load += performance.now() - from; }
            }, ...args);
        } finally {
            row.readMs += load;
            row.verifyMs += performance.now() - t - load;
        }
    },
    finish() {
        const row = trace;
        row.networkAttempts = networkAttempts;
        if (marker) Object.assign(row, activity);
        trace = blank();
        // Do not measure RSS until the tool response is on its way.
        setImmediate(() => console.error("FG_LATENCY " + JSON.stringify({ ...row, ...memory() })));
    },
};

if (isMainThread) registerHooks({
    load(url, context, next) {
        const loaded = next(url, context);
        const name = files.get(url);
        if (!name) return loaded;
        let source = loaded.source.toString();
        const replace = (marker, replacement) => {
            if (!source.includes(marker)) throw Error("Missing timing boundary in " + name);
            source = source.replace(marker, replacement);
        };
        if (name === "index.js") {
            const register = 'server.registerTool("nreki_navigate",';
            replace(register, 'server.registerTool("latency_control", { inputSchema: z.object({ ' +
                'op: z.enum(["ready","cold","reset","plan","edit","gc"]), marker: z.string().optional() }) }, ' +
                '({op,marker}) => globalThis.fgLatency.control(op, currentWorkspace.deps.engine, marker));\n' + register);
        } else if (name === "utils/regex-worker.js") {
            replace("export async function runRegexOverBatches(",
                "export function runRegexOverBatches(...args) { return globalThis.fgLatency.regex(originalBatches, ...args); }\n" +
                "async function originalBatches(");
            if (source.includes("async function closeIdle(")) source += "\nglobalThis.fgLatency.closeIdle = closeIdle;\n";
        } else if (name === "utils/token-estimator.js") {
            replace("export function estimateTokens(",
                "export function estimateTokens(...args) { return globalThis.fgLatency.token(originalCount, args); }\nfunction originalCount(");
        } else {
            const marker = "recordCall(toolAction, startedAt, response);";
            replace(marker, marker + " globalThis.fgLatency.finish();");
        }
        return { ...loaded, source };
    },
});
