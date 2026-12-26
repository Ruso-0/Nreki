/**
 * handlers/navigate.ts - Pure navigate handlers (DAG: no circular dependencies).
 *
 * Each handler takes params + deps, returns McpToolResponse.
 * ZERO side effects beyond engine/parser calls.
 * Heartbeat wrapping is the router's responsibility.
 */

import path from "path";
import type Parser from "web-tree-sitter";
import type { McpToolResponse, NavigateParams, RouterDependencies } from "../router.js";
import { estimateTokens } from "../utils/token-estimator.js";
import { safePath } from "../utils/path-jail.js";
import { readSource } from "../utils/read-source.js";
import { UNFINISHED } from "../utils/safe-parse.js";
import { readAdmittedSource, ReadChecks } from "../utils/safe-read.js";
import { validatePath } from "../utils/path-guard.js";
import {
    findDefinition,
    findReferences,
    getFileOutline,
    type ReferenceResult,
} from "../ast-navigator.js";
import { getPinnedText } from "../pin-memory.js";
import { repoMapToText } from "../repo-map.js";
import { extractDependencies, cleanSignature, isSensitiveSignature, escapeRegExp } from "../utils/imports.js";
import { logger } from "../utils/logger.js";
import { runDefectRadar, stripForRadar } from "../utils/defect-radar.js";
import { engramHash, isImmortalEngram, placeEngrams } from "../utils/engram-identity.js";
import { isSecondaryPath } from "../utils/file-filter.js";
import { navigationScope } from "./navigation-scope.js";
import { splitQualifiedName } from "../utils/qualified-name.js";
import { declaredEntries, isConventionalEntry } from "../utils/entry-points.js";
import { ensureKernelBooted } from "./code/kernel-bridge.js";
import { formatSearchProvenance, MIN_RERANK_RELEVANCE } from "../engine/searcher.js";
import { boundedNavigation, type WarmingCoverage, type WholeAnswers } from "./bounded-navigation.js";
import { GROUP_BY_HIT_CAP } from "./fast-grep-caps.js";
import { addGrepContext, grepGlob } from "../utils/grep-options.js";
import { navigationStage } from "../utils/navigation-timing.js";
import { HIDDEN_NOTE, shownChunk, shownText, type ShownText } from "../utils/settings-secrets.js";
import { findRegexMatchesInChunk, RegexExecutionTimeout, RegexMatchLimitExceeded } from "../utils/regex-worker.js";
import { findUnreferencedMediaAssets, findWebSelectorReferences, looksLikeWebSelectorQuery } from "../utils/web-graph.js";
import { asError, messageOf } from "../utils/errors.js";
import type { FastGrepHit } from "../database.js";
import { present } from "../utils/present.js";
import type { GrepTally, NrekiEngine } from "../engine.js";

/** Shown once when references lists a word that only appears inside a JS string. */
const WEAK_JS_REF_NOTE = "[JS?] = the name only appears as a word inside a JS string: it may be data, not a class.";

/** Default cap on fast_grep output lines (~4k tokens); `limit` can raise it. */
const FAST_GREP_MAX_LINES = 120;
/** Why fast_grep did not read a file it lists, indexed or text (utils/safe-read.ts). */
const SKIP_WHY = "gone, grown past 500 KB, unreadable or now a link since NREKI listed it";

/**
 * The physical line holding offset `at` of `source`, trimmed, at most 160 characters. A match
 * past the first 160 gets a window around it (after "…"), so the preview still shows it.
 */
function physicalLinePreview(source: ShownText, at: number, len: number): LinePreview {
    const start = source.text.lastIndexOf("\n", at - 1) + 1;
    const nl = source.text.indexOf("\n", at);
    const raw = source.text.slice(start, nl === -1 ? source.text.length : nl).replace(/\r$/, "");
    const first = start + raw.length - raw.trimStart().length, last = first + raw.trim().length;
    const col = at - first;
    if (col + len <= 160) return preview(source, first, Math.min(last, first + 160));
    const from = first + Math.max(0, col - 60);
    return preview(source, from, Math.min(last, from + 159), "…");
}
/** A line to list. Its secret values are looked for when it is shown, since most lines of a long list are not. */
interface LinePreview { raw: string; show: () => string }
const preview = (source: ShownText, from: number, to: number, lead = ""): LinePreview =>
    ({ raw: lead + source.text.slice(from, to), show: () => lead + source.slice(from, to) });
/** A line repeated this often is printed once, with every location. */
const FAST_GREP_GROUP_MIN = 3;
/** Files named beside a repeated line, and after the preview. The totals always count them all. */
const FAST_GREP_GROUP_FILES = 100;
const FAST_GREP_REST_FILES = 40;
/** Definitions shown with their body; the others are listed as locations. */
const DEFINITION_BODIES = 3;

// ─── Search ─────────────────────────────────────────────────────────

/** What a search asks of its engine. The one of another program may lack the memory, and may not say where its hits came from. */
type SearchEngine = NrekiEngine | (WholeAnswers & { getEngramsForFile?: undefined; getLastSearchProvenance?: undefined } & Pick<NrekiEngine,
    "initialize" | "ensureIndexed" | "ensureIndexedBackground" | "getProjectRoot" | "getStats" | "hasFreshIndex" | "hasIndexedFiles" | "logUsage" | "search">);
type SearchDependencies = Pick<RouterDependencies, "chronos" | "enforcer" | "sessionOutput"> & { engine: SearchEngine };

export async function handleSearch(
    params: NavigateParams,
    deps: SearchDependencies,
): Promise<McpToolResponse> {
    const started = performance.now();
    const query = (params.query ?? "").trim();
    const words = query.match(/[\p{L}\p{N}_$]{3,}/gu) ?? [];
    const target = navigationScope(deps.engine.getProjectRoot(), params.path);
    if (target.error) return target.error;
    return boundedNavigation(deps.engine, "search", started, {
        scopePath: target.scopePath, accepts: target.acceptsPath,
        terms: [query, ...words.filter(word => word !== query)], ignoreCase: true, limit: params.limit,
    }, () => completeSearch(params, deps, target.acceptsPath));
}

async function completeSearch(
    params: NavigateParams, deps: SearchDependencies, acceptsPath?: (file: string) => boolean,
): Promise<McpToolResponse> {
    const { engine } = deps;
    await engine.initialize();

    const query = params.query ?? "";

    // v11.2.1: non-blocking lazy index. Pre-v11.2.1 this awaited a full
    // walk that exceeded Claude Code's tool-call timeout on large repos
    // and surfaced as EOF. The handler now returns early with a hint when
    // the index is still warming; subsequent calls progressively gain
    // coverage. fast_grep remains usable in the meantime.
    engine.ensureIndexedBackground();

    const limit = typeof params.limit === "number" ? Math.min(50, Math.max(1, params.limit)) : 10;
    // Sprint 8.0 control arm (eval-only): FOVEAL_OFF=1 forces full rawCode in
    // search results so the foveal_off arm measures a vanilla retriever. When
    // FOVEAL_OFF is unset or != "1", include_raw is governed solely by the
    // caller param (byte-identical to pre-Sprint-8.0). See
    // scripts/eval-phase8/prereg-erratum-01.md.
    const include_raw = params.include_raw === true || process.env.FOVEAL_OFF === "1";

    // A reopened index often only needs a short disk check. Give it time to
    // finish on this call, without waiting for a large cold index or serving stale rows.
    if (!engine.hasFreshIndex() && engine.hasIndexedFiles()) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            await Promise.race([
                // A failed reconciliation answers "Index pending" below instead of failing the call.
                engine.ensureIndexed().catch(() => undefined),
                new Promise<void>(resolve => { timer = setTimeout(resolve, 600); }),
            ]);
        } finally {
            clearTimeout(timer);
        }
    }
    const indexReady = engine.hasFreshIndex();
    const results = !indexReady ? [] : acceptsPath
        ? await engine.search(query, limit, { acceptsPath })
        : await engine.search(query, limit);
    const lastProv = engine.getLastSearchProvenance?.(results);
    const provenanceTag = formatSearchProvenance(lastProv);
    if (!indexReady) {
        return {
            content: [{
                type: "text" as const,
                text:
                    `Index pending for: "${query}"\n\n` +
                    `NREKI is verifying source files on disk; cached vector coverage is unverified. ` +
                    `Retry shortly, or use action:"fast_grep" for an exact substring.`,
            }],
        };
    }

    if (results.length === 0) {
        // The threshold is provisional, so the note must not claim the code is
        // absent: an exact identifier search is what settles that.
        const lowNote = lastProv?.lowConfidence
            ? ` (no clear match${lastProv.bestRerankScore !== undefined
                ? ` — best rerank relevance ${lastProv.bestRerankScore.toFixed(2)} is below ${MIN_RERANK_RELEVANCE}`
                : ""}; this does not prove absence: fast_grep a likely identifier to confirm)`
            : "";
        const hints = !deps.sessionOutput || deps.sessionOutput.changed("search-fallback", "shown");
        return {
            content: [{
                type: "text" as const,
                text:
                    `No semantic results found${lowNote} for: "${query}" ${provenanceTag}\n\n` +
                    `Indexed ${engine.getStats().filesIndexed} files with ${engine.getStats().totalChunks} chunks.` +
                    (hints ? "\n\n" +
                    `Fallback options:\n` +
                    `  - nreki_navigate action:"fast_grep" query:"<exact text>"  — exact substring/regex match in indexed code.\n` +
                    `  - Broaden the query (drop adjectives, use base word) and retry.\n` +
                    `  - As a last resort: host agent's grep over the project root.` : ""),
            }],
        };
    }

    // Engrams pinned to a result's symbol travel with it, so the agent sees the
    // invariant without a separate outline call. Read-only here: invalidation
    // stays in outline. Matched by the chunk's qualified name (Class.method), so
    // an ASSERT engram survives body edits and never lands on a same-named
    // method of another class (C-02); bare keys from older engrams need the hash.
    const engramsByFile = new Map<string, ReturnType<NrekiEngine["getEngramsForFile"]>>();
    const engramLines = (r: (typeof results)[number], indent: string): string => {
        const qualified = r.qualifiedName || "";
        const bare = r.symbolName || "";
        if (!qualified && !bare) return "";
        let stored = engramsByFile.get(r.path);
        if (!stored) {
            stored = engine.getEngramsForFile?.(r.path) ?? new Map();
            engramsByFile.set(r.path, stored);
        }
        if (stored.size === 0) return "";
        const bodyHash = engramHash(r.rawCode);
        const notes: string[] = [];
        for (const [key, memory] of stored) {
            const exact = qualified !== "" && key === qualified;
            const legacy = !exact && key === bare && memory.astHash === bodyHash;
            if (exact ? (memory.astHash === bodyHash || isImmortalEngram(memory.insight)) : legacy) notes.push(memory.insight);
        }
        return notes.map(n => `\n${indent}[Engram]: ${n}`).join("");
    };

    let hides = false;
    const visible = results.map(r => {
        const file = shownChunk(r.path, r.rawCode, () => readSource(safePath(engine.getProjectRoot(), r.path)));
        const shown = { rawCode: include_raw ? file.hideIn(r.rawCode) : "", shorthand: file.hideIn(r.shorthand) };
        hides ||= shown.shorthand !== r.shorthand || (include_raw && shown.rawCode !== r.rawCode);
        return shown;
    });
    const formatted = results.map((r, i) => {
        const cleanPath = path.relative(engine.getProjectRoot(), r.path).replace(/\\/g, "/");

        if (!include_raw) {
            const tags: string[] = [r.nodeType];
            if (r.topology && r.topology.tier !== "orphan") {
                if (r.topology.isEpicenter && r.topology.inDegree > 0) {
                    const depsStr =
                        r.topology.dependents && r.topology.dependents.length > 0
                            ? ` (${r.topology.dependents.join(", ")})`
                            : "";
                    tags.push(`EPICENTER: ${r.topology.inDegree} deps${depsStr}`);
                } else if (r.topology.isBlastRadius) {
                    tags.push("coupled");
                } else if (r.topology.inDegree > 0) {
                    tags.push(`${r.topology.inDegree} deps`);
                }
            }
            const compactShort = visible[i].shorthand
                .replace(/\{\s*\/\*\s*TG:L\d+-L\d+\s*\*\/\s*\}/g, "")
                .split("\n")
                .map(l => l.trim())
                .filter(Boolean)
                .slice(0, 2)
                .join(" ")
                .slice(0, 180);
            return `${i + 1}. ${cleanPath}:L${r.startLine}-L${r.endLine} [${tags.join(" | ")}]\n   ${compactShort}${engramLines(r, "   ")}`;
        }

        const header = `### ${i + 1}. ${cleanPath}:L${r.startLine}-L${r.endLine}`;

        let ext = path.extname(r.path).slice(1).toLowerCase();
        let lang = ext;
        let commentPrefix = "//";

        if (['ts', 'tsx', 'mts', 'cts'].includes(ext)) { lang = 'typescript'; commentPrefix = '//'; }
        else if (['js', 'jsx', 'mjs', 'cjs'].includes(ext)) { lang = 'javascript'; commentPrefix = '//'; }
        else if (ext === 'py') { lang = 'python'; commentPrefix = '#'; }
        else if (ext === 'go') { lang = 'go'; commentPrefix = '//'; }
        else if (['kt', 'kts'].includes(ext)) { lang = 'kotlin'; commentPrefix = '//'; }
        else if (ext === 'java') { lang = 'java'; commentPrefix = '//'; }
        else if (['cpp', 'cc', 'cxx', 'hpp', 'hh', 'hxx'].includes(ext)) { lang = 'cpp'; commentPrefix = '//'; }
        else if (!lang) { lang = 'typescript'; commentPrefix = '//'; }

        let sensoryTag = "";
        if (r.topology && r.topology.tier !== "orphan") {
            if (r.topology.isEpicenter && r.topology.inDegree > 0) {
                const alert = r.topology.tier === "core" ? "☢️ CRITICAL CORE" : "⚠️ LOGIC HUB";
                const depsStr = r.topology.dependents && r.topology.dependents.length > 0 ? ` (Imports: ${r.topology.dependents.join(", ")}...)` : "";
                sensoryTag = `${commentPrefix} [EPICENTER | BLAST RADIUS: ${r.topology.inDegree} dependents | ${alert}]${depsStr}\n`;
            } else if (r.topology.isBlastRadius) {
                sensoryTag = `${commentPrefix} [COUPLED CONSUMER | Affected by changes to search target]\n`;
            } else if (r.topology.inDegree > 0) {
                sensoryTag = `${commentPrefix} [DEPENDENCIES: ${r.topology.inDegree} files rely on this]\n`;
            }
        }

        const shorthand = `\`\`\`${lang}\n${sensoryTag}${visible[i].shorthand}\n\`\`\``;
        const rawSection = `\n<details><summary>Full source</summary>\n\n\`\`\`${lang}\n${visible[i].rawCode}\n\`\`\`\n</details>`;
        const score = `Score: ${r.score.toFixed(4)} | Type: ${r.nodeType}`;
        return `${header}\n${shorthand}\n${score}${engramLines(r, "")}${rawSection}`;
    });

    // "Saved" = the raw size of the matched chunks minus what this answer cost.
    // The old ×5 multiplier was invented, and with include_raw nothing is saved.
    let rawEstimate = 0;
    if (!include_raw) {
        for (const r of results) rawEstimate += estimateTokens(r.rawCode);
    } else {
        // Each full body above is in the agent's context: neither the blind-edit
        // rule nor Chronos may ask for it again (audit 2026-12-03 F13).
        for (const [i, r] of results.entries()) {
            const sym = r.qualifiedName || r.symbolName;
            if (!sym || visible[i].rawCode !== r.rawCode) continue;
            deps.enforcer?.registerFocusedSymbols(r.path, [sym]);
            deps.chronos?.markReadUncompressed(r.path, [sym]);
        }
    }

    const fileCount = new Set(results.map(r => r.path)).size;
    const joiner = include_raw ? "\n\n" : "\n";
    const resultText = `Search "${query}": ${results.length} results in ${fileCount} files ${provenanceTag}\n\n` +
        formatted.join(joiner) + (hides ? `\n${HIDDEN_NOTE}` : "");

    const searchTokens = estimateTokens(resultText);
    const saved = Math.max(0, rawEstimate - searchTokens);

    const finalText = resultText;

    engine.logUsage("nreki_search", searchTokens, searchTokens, saved);

    return {
        content: [{
            type: "text" as const,
            text: finalText,
        }],
    };
}

// ─── Definition ─────────────────────────────────────────────────────

export async function handleDefinition(
    params: NavigateParams,
    deps: RouterDependencies,
): Promise<McpToolResponse> {
    const { engine } = deps;
    await engine.initialize();

    const symbol = params.symbol ?? "";
    const root = engine.getProjectRoot();
    const scope = navigationScope(root, params.path);
    if (scope.error) return scope.error;
    const parser = engine.getParser();
    const kind = typeof params.kind === "string" ? params.kind : "any";
    // With the engine, candidates come from the index instead of re-reading the tree.
    const found = await findDefinition(root, parser, symbol, kind, engine);
    const inScope = scope.acceptsPath ?? (() => true);
    const results = found.filter(r => inScope(r.filePath));
    const locations = (list: typeof found) => list.map(r => `${r.filePath}:L${r.startLine}-L${r.endLine} (${r.kind})`).join("; ");

    if (results.length === 0 && found.length > 0) {
        return {
            content: [{ type: "text" as const, text: `Not defined in ${JSON.stringify(params.path)}: "${symbol}". Defined at: ${locations(found)}` }],
        };
    }
    if (results.length === 0) {
        return {
            content: [{
                type: "text" as const,
                text:
                    `No definition found for symbol: "${symbol}"` +
                    (kind !== "any" ? ` (kind: ${kind})` : ""),
            }],
        };
    }

    // A name defined in many places: the first bodies, the rest as locations
    // (every body was printed, with no budget).
    const shown = results.slice(0, DEFINITION_BODIES).map(r => {
        const file = shownChunk(r.filePath, r.body, () => readSource(safePath(root, r.filePath)));
        const body = file.hideIn(r.body);
        return { ...r, body, signature: file.hideIn(r.signature), hides: body !== r.body };
    });
    const formatted = shown.map((r, i) => {
        const exported = r.exportedAs ? ` [exported: ${r.exportedAs}]` : "";
        return (
            `### ${i + 1}. ${r.filePath}:L${r.startLine}-L${r.endLine} (${r.kind}${exported})\n` +
            `**Signature:** \`${r.signature}\`\n` +
            `\`\`\`\n${r.body}\n\`\`\``
        );
    });
    if (shown.some(r => r.hides)) formatted.push(HIDDEN_NOTE);
    const others = [...results.slice(shown.length), ...found.filter(r => !inScope(r.filePath))];
    if (others.length > 0) formatted.push(`Also defined at: ${locations(others)}`);

    // Full bodies returned above count as inspected, for CognitiveEnforcer and
    // for Chronos alike (audit 2026-12-03 F13).
    for (const r of shown) {
        if (r.hides) continue;
        try {
            const abs = safePath(root, r.filePath);
            deps.enforcer?.registerFocusedSymbols(abs, [symbol]);
            deps.chronos?.markReadUncompressed(abs, [symbol]);
        } catch { /* ignore */ }
    }

    const bodyTokens = shown.reduce(
        (sum, r) => sum + estimateTokens(r.body), 0,
    );

    const autoContext = params.auto_context !== false;
    let autoContextBlock = "";
    let extraTokens = 0;

    if (autoContext && results.length > 0) {
        try {
            const targetResult = results[0];
            const ext = path.extname(targetResult.filePath).toLowerCase();
            const fileContent = readSource(safePath(root, targetResult.filePath));

            const allImports = extractDependencies(fileContent, ext);

            const usedDeps = allImports.filter(d => {
                const safeName = escapeRegExp(d.localName);
                const regex = new RegExp(`(^|[^a-zA-Z0-9_$])${safeName}(?=[^a-zA-Z0-9_$]|$)`);
                return shown.some(r => regex.test(r.body));
            });

            if (usedDeps.length > 0) {
                const rawSignatures = engine.resolveImportSignatures(usedDeps.slice(0, 10));
                const safeSigs = rawSignatures
                    .map(s => `- \`${cleanSignature(s.raw)}\` (from ${path.basename(s.path)})`)
                    .filter(s => !isSensitiveSignature(s));

                if (safeSigs.length > 0) {
                    autoContextBlock =
                        `\n\n### Related Signatures (auto-detected, may be incomplete)\n` +
                        `NREKI resolved these external dependencies used in the definition:\n` +
                        safeSigs.join("\n");
                    extraTokens = estimateTokens(autoContextBlock);
                    engine.incrementAutoContext();
                }
            }
        } catch {
            // Never crash the tool on auto-context failure
        }
    }

    engine.logUsage("nreki_navigate:definition", bodyTokens + extraTokens, bodyTokens + extraTokens, 0);

    return {
        content: [{
            type: "text" as const,
            text:
                `## Definition: ${symbol}\n` +
                `Found ${results.length} definition(s).\n\n` +
                formatted.join("\n\n") +
                autoContextBlock,
        }],
    };
}

// ─── References ─────────────────────────────────────────────────────

export async function handleReferences(
    params: NavigateParams,
    deps: RouterDependencies,
): Promise<McpToolResponse> {
    const { engine } = deps;
    await engine.initialize();

    const symbol = params.symbol ?? "";
    const root = engine.getProjectRoot();
    const scope = navigationScope(root, params.path);
    if (scope.error) return scope.error;
    const parser = engine.getParser();
    const results = await findReferences(root, parser, symbol, engine);
    let weakJsRefs = 0;
    if (looksLikeWebSelectorQuery(symbol) || results.length === 0) {
        const webRefs = await findWebSelectorReferences(engine, root, symbol);
        const existingKeys = new Set(results.map(r => `${r.filePath.replace(/\\/g, "/")}\0${r.line}`));
        for (const wr of webRefs) {
            const key = `${wr.file}\0${wr.line}`;
            if (!existingKeys.has(key)) {
                existingKeys.add(key);
                const weak = wr.confidence === "review";
                if (weak) weakJsRefs++;
                results.push({
                    filePath: wr.file,
                    line: wr.line,
                    column: 1,
                    context: `[${wr.layer.toUpperCase()}${weak ? "?" : ""}] ${wr.context}`,
                });
            }
        }
    }

    if (results.length === 0) {
        return {
            content: [{
                type: "text" as const,
                text: `No references found for: "${symbol}"`,
            }],
        };
    }

    const byFile = new Map<string, ReferenceResult[]>();
    for (const ref of results) {
        const arr = byFile.get(ref.filePath) || [];
        arr.push(ref);
        byFile.set(ref.filePath, arr);
    }

    const formatted: string[] = [];
    // `path` can also mean "the symbol defined there": its callers elsewhere are counted, never left out in silence.
    const outside: string[] = [];
    for (const [file, refs] of [...byFile.entries()].sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)) {
        if (scope.acceptsPath && !scope.acceptsPath(file)) {
            outside.push(`${file} (${refs.length})`);
            continue;
        }
        formatted.push(`### ${file} (${refs.length} reference${refs.length > 1 ? "s" : ""})`);
        for (const ref of refs) {
            formatted.push(`**L${ref.line}:**`);
            formatted.push(`\`\`\`\n${ref.context}\n\`\`\``);
        }
    }

    if (outside.length > 0) formatted.push(`Outside ${JSON.stringify(params.path)}: ${outside.join(", ")}. Omit path to see those lines.`);

    const refTokens = results.reduce(
        (sum, r) => sum + (!scope.acceptsPath || scope.acceptsPath(r.filePath) ? estimateTokens(r.context) : 0), 0,
    );

    engine.logUsage("nreki_refs", refTokens, refTokens, 0);

    const qualified = splitQualifiedName(symbol);
    return {
        content: [{
            type: "text" as const,
            text:
                `## References: ${symbol}\n` +
                (qualified ? `Matched by member name "${qualified.member}": call sites do not name the class.\n` : "") +
                `Found ${results.length} reference(s) across ${byFile.size} file(s).\n\n` +
                formatted.join("\n") +
                (weakJsRefs > 0 ? `\n\n${WEAK_JS_REF_NOTE}` : ""),
        }],
    };
}

// ─── Outline ────────────────────────────────────────────────────────

function computeTriageRisk(name: string, cleanCode: string, linesCount: number): string {
    if (!cleanCode) return "[LOW]";
    let score = 0;
    const reasons: string[] = [];
    if (linesCount <= 3) { score -= 2; }
    else if (linesCount > 50) { score += 3; reasons.push(">50L"); }
    else if (linesCount > 20) { score += 1; }
    const branches = (cleanCode.match(/\b(if|else|switch|case|catch|for|while)\b/g) || []).length +
                     (cleanCode.match(/(?<!\?)\?(?!\.|:|\?)/g) || []).length;
    if (branches > 6) { score += 3; reasons.push(`${branches} branches`); }
    else if (branches > 2) { score += 1; }
    const calls = (cleanCode.match(/\b[a-zA-Z_]\w*\s*\(/g) || []).length;
    if (calls > 15) { score += 1; reasons.push("ext deps"); }
    const mutations = (cleanCode.match(/\+=|-=|\*=|\/=|%=|\+\+|--|\.push\(|\.pop\(|\.shift\(|\.unshift\(|\.splice\(|\.set\(|\.delete\(|\.clear\(|\.add\(/g) || []).length;
    if (mutations > 2) { score += 2; reasons.push("state mutation"); }
    else if (mutations > 0) { score += 1; reasons.push("mutates state"); }
    if (/calculate|validate|process|compute|handle|update|sync|transform|parse|execute|mutate|match/i.test(name)) {
        score += 2;
        reasons.push("biz logic");
    }
    if (/pnl|price|volume|amount|balance|margin|risk|vwap|liquidation|drawdown|position|order|fill|iceberg|trade/i.test(name)) {
        score += 2;
        reasons.push("critical domain");
    }
    const mathOps = (cleanCode.match(/(?:\w|\]|\))\s*(?:[-+*/%](?![=+*-]))\s*(?:\w|\(|\[)/g) || []).length;
    if (mathOps > 3) {
        score += 2;
        reasons.push("math heavy");
    } else if (mathOps > 0) {
        score += 1;
    }
    if (/\bas\s+any\b|:\s*any\b/.test(cleanCode)) {
        score += 2;
        reasons.push("type gap");
    }
    if (score >= 5) return `[HIGH \u2014 ${reasons.slice(0, 3).join(", ")}]`;
    if (score >= 3) return `[MED \u2014 ${reasons.slice(0, 2).join(", ")}]`;
    return `[LOW]`;
}

export async function handleOutline(
    params: NavigateParams,
    deps: RouterDependencies,
): Promise<McpToolResponse> {
    const { engine } = deps;
    await engine.initialize();

    const file = params.path ?? "";
    const root = engine.getProjectRoot();
    let resolvedPath: string;
    try {
        resolvedPath = safePath(root, file);
    } catch (err) {
        return {
            content: [{
                type: "text" as const,
                text: `Security error: ${messageOf(err)}`,
            }],
        };
    }

    const outlineGuard = validatePath({
        absolutePath: resolvedPath,
        userPath: file,
        projectRoot: root,
        toolName: "outline",
    });
    if (!outlineGuard.ok) {
        return {
            content: [{
                type: "text" as const,
                text: `${outlineGuard.error}\nHint: ${outlineGuard.hint}`,
            }],
            isError: true,
        };
    }

    const parser = engine.getParser();
    const { symbols, truncated, source, revision } = await getFileOutline(resolvedPath, parser, root);

    const relPath = path.relative(root, resolvedPath).replace(/\\/g, "/");
    const fovealOff = process.env.FOVEAL_OFF === "1";
    const query = params.query?.trim().toLowerCase();
    const inventory = params.include_raw === false;
    const explicitBudget = params.token_budget === undefined ? undefined
        : Math.max(128, Math.min(8_000, Math.floor(params.token_budget)));
    const budget = explicitBudget ?? (fovealOff ? Infinity : query ? 2_000 : 4_000);
    const matches = Array.from(symbols.keys()).filter(i => {
        if (!query) return true;
        const sym = symbols[i];
        return [sym.name, sym.qualifiedName, ...(sym.aliases ?? [])].some(s => s?.toLowerCase().includes(query));
    });
    const restart = (params.offset ?? 0) > 0 && params.revision !== undefined && params.revision !== revision;
    const offset = restart ? 0 : Math.max(0, Math.floor(params.offset ?? 0));
    const limit = Math.max(1, Math.floor(params.limit ?? matches.length));
    const page = matches.slice(offset, offset + limit);
    const count = truncated ? `${symbols.length} parsed (parser limit; total unknown)` : `${symbols.length} symbol(s)`;
    const matchCount = query ? `; ${matches.length} matches among parsed symbols` : "";
    const title = `## Outline: ${relPath}`;
    const lines = [estimateTokens(title) <= budget / 4 ? title : "## Outline", count + matchCount];
    if (restart) lines.push("Source changed: discard previous pages. Restarted at offset 0.");
    if (inventory) lines.push(params.signatures ? "Inventory: names, line ranges and signatures." : "Inventory: names and line ranges.");
    // Reserve the continuation and omitted-body notices so both always survive a full page.
    const continuation = (next: number) => `Next: offset:${next} revision:"${revision}" (same query)`;
    const omittedNotice = "[BUDGET LIMIT REACHED] Read omitted bodies with compress focus.";
    const footerRoom = explicitBudget === undefined ? 36 :
        Math.max(36, estimateTokens(`\n${omittedNotice}\n${continuation(matches.length)}`) + 2);
    let used = estimateTokens(lines.join("\n"));
    const append = (block: string): boolean => {
        if (Number.isFinite(budget)) {
            const cost = 1 + estimateTokens(block);
            if (used + cost > budget - footerRoom) return false;
            used += cost;
        }
        lines.push(block);
        return true;
    };
    if (!page.length) {
        if (matches.length > 0) lines.push("End of matches at this offset.");
        else if (truncated && query) lines.push("Search the file directly with rg to check beyond the parser limit.");
        else if (!symbols.length) lines.push(truncated ? UNFINISHED : "No symbols found. File may be empty, unsupported, or contain no declarations.");
        const tokens = estimateTokens(lines.join("\n"));
        engine.logUsage("nreki_outline", tokens, tokens, 0);
        return { content: [{ type: "text", text: lines.join("\n") }] };
    }

    const stored = inventory ? undefined : deps.engine.getEngramsForFile(resolvedPath);
    const placement = stored && placeEngrams(
        (stored.size ? symbols : []).map(s => ({ qualified: s.qualifiedName ?? s.name, bare: s.name, body: s.body, startLine: s.startLine })),
        stored,
    );
    // Each by the revision examined here, code and text: an engram another session rewrote since stays.
    const examined = (key: string) => ({ astHash: stored?.get(key)?.astHash ?? "", insight: stored?.get(key)?.insight ?? "" });
    const tidied = truncated || !placement ? undefined : deps.engine.tidyEngrams(resolvedPath,
        placement.invalidated.map(symbol => ({ symbol, ...examined(symbol) })),
        placement.rekeyed.map(({ from, to }) => ({ from, to, ...examined(from) })));
    const invalidatedCount = placement?.invalidated.length ?? 0;

    const candidates: Array<{ row: number; sym: (typeof symbols)[number]; name: string }> = [];
    // Entry files can be referenced by the runtime or test runner outside the import graph.
    const isEntryFile = /^(index|main|app|setup|server|cli|vite-env)\./i.test(path.basename(resolvedPath)) ||
                        /^(.*\.)?config\./i.test(path.basename(resolvedPath)) ||
                        /\.(test|spec)\./i.test(resolvedPath);

    const ghostCache = new Map<string, boolean>();
    let shown = 0;
    const addRow = (row: string, name: string, range: string): boolean => {
        if (!append(row)) {
            if (shown) return false;
            // A single oversized declaration must not make the cursor stall.
            const shortName = name.length <= 24 ? name : name.slice(0, 24) + "…";
            if (!append(`${range} ${shortName} (details exceed budget)`)) lines.push(range);
        }
        shown++;
        return true;
    };
    for (const symIndex of page) {
        const sym = symbols[symIndex];
        const name = sym.qualifiedName || sym.name;
        const range = `L${sym.startLine}-L${sym.endLine}`;
        if (inventory) {
            const signature = params.signatures ? `\n  \`${sym.signature}\`` : "";
            if (!addRow(`${name} ${range}${signature}`, name, range)) break;
            continue;
        }
        if (!isEntryFile && sym.exportedAs && sym.kind !== "type" && sym.kind !== "interface" && !sym.name.startsWith("_") && !ghostCache.has(sym.name)) {
            const files = await deps.engine.searchFilesBySymbol(sym.name);
            ghostCache.set(sym.name, files.some(f => path.relative(root, f).replace(/\\/g, "/") !== relPath));
        }
        const exported = sym.exportedAs ? ` [${sym.exportedAs}]` : "";
        const aliasNames = sym.aliases?.filter(alias => alias.includes(".") || alias.includes("[")) ?? [];
        const aliases = aliasNames.length ? ` [aliases: ${aliasNames.join(", ")}]` : "";
        const linesCount = sym.endLine - sym.startLine + 1;
        const stripped = stripForRadar(sym.body);
        const riskTag = computeTriageRisk(sym.name, stripped, linesCount);

        // Engrams are matched by qualified name + body hash (utils/engram-identity);
        // "ASSERT…" engrams survive body changes (v10.7.0).
        const insights = placement?.shown.get(symIndex);
        const engramLine: string | null = insights
            ? insights.map(text => `  [Engram]: ${text}`).join("\n")
            : !truncated && placement?.invalidatedAt.has(symIndex)
                ? `  [Engram invalidated: code mutated since memory was saved]`
                : null;

        // v10.7.0: parasitic defect radar + ghost tag rendered inline.
        const defects = runDefectRadar(sym.body, stripped);
        const defectTag = defects.length > 0
            ? ` ⚠️ [${defects.map(d => d.label).join(", ")}]`
            : "";
        const ghostTag = ghostCache.get(sym.name) === false
            ? " 👻 [0 ext refs]"
            : "";

        const compact = riskTag === "[LOW]" && !engramLine && !params.signatures && !defectTag && !ghostTag && !aliases;
        const row = compact ? (query ? `${name} ${range}` : name)
            : [`- **${sym.kind}** \`${name}\`${aliases}${exported} ${riskTag}${defectTag}${ghostTag} - ${range}`,
                `  \`${sym.signature}\``, ...(engramLine ? [engramLine] : [])].join("\n");
        if (!addRow(row, name, range)) break;
        if (!query && offset === 0 && (fovealOff || (riskTag.startsWith("[HIGH") && linesCount <= 150))) {
            candidates.push({ row: shown, sym, name });
        }
    }

    // Measure the assembled listing once. Independent block estimates can differ at boundaries.
    used = estimateTokens(lines.join("\n"));
    while (shown > 1 && used > budget - footerRoom) {
        lines.pop();
        shown--;
        used = estimateTokens(lines.join("\n"));
    }
    if (invalidatedCount > 0 && tidied?.state === "failed") {
        if (!append(`Note: ${invalidatedCount} obsolete engram(s) hidden because their underlying code changed; deleting them failed (${tidied.reason}), so the next outline tries again.`)) {
            append("Obsolete engrams hidden. Cleanup failed.");
        }
    } else if (invalidatedCount > 0 && tidied?.state === "saved") {
        if (tidied.forgotten > 0) append(`Note: ${tidied.forgotten} obsolete engram(s) automatically deleted because their underlying code changed.`);
        const kept = invalidatedCount - tidied.forgotten;
        if (kept > 0) append(`Note: ${kept} engram(s) were rewritten in another session after this outline read them, and were kept.`);
    }

    const heading = "--- AUTO-EXPANDED HIGH-RISK CODE ---";
    // Defaults allow extra room for bodies. An explicit ceiling covers the whole response.
    const bodyCap = Math.min(fovealOff ? Infinity : 2_000, explicitBudget === undefined
        ? Infinity : Math.max(0, explicitBudget - estimateTokens(lines.join("\n")) - footerRoom));
    let bodyUsed = estimateTokens(heading) + 2;
    let omitted = 0;
    const bodies: Array<{ startLine: number; name: string; text: string }> = [];
    for (const { row, sym, name } of candidates.sort((a, b) =>
        (b.sym.endLine - b.sym.startLine) - (a.sym.endLine - a.sym.startLine))) {
        if (row > shown) continue;
        const text = `### ${sym.name} (L${sym.startLine}-L${sym.endLine})\n\`\`\`\n${sym.body}\n\`\`\``;
        const cost = estimateTokens(text) + 2;
        if (bodyUsed + cost <= bodyCap) {
            bodies.push({ startLine: sym.startLine, name, text });
            bodyUsed += cost;
        } else omitted++;
    }
    if (bodies.length) {
        bodies.sort((a, b) => a.startLine - b.startLine);
        lines.push(heading, ...bodies.map(b => b.text));
        const expanded = bodies.map(b => b.name);
        deps.enforcer?.registerFocusedSymbols(resolvedPath, expanded);
        deps.chronos?.markReadUncompressed(resolvedPath, expanded);
    }
    if (omitted > 0) {
        lines.push(omittedNotice);
    }
    if (offset + shown < matches.length) lines.push(continuation(offset + shown));

    const outlineTokens = estimateTokens(lines.join("\n"));

    // A filtered or partial listing has no known full-file baseline.
    const complete = !inventory && !query && !truncated && offset === 0 && shown === symbols.length;
    const saved = complete ? Math.max(0, estimateTokens(source) - outlineTokens) : 0;
    engine.logUsage("nreki_outline", outlineTokens, outlineTokens, saved);

    return {
        content: [{ type: "text" as const, text: lines.join("\n") }],
    };
}

// ─── Map ────────────────────────────────────────────────────────────

export async function handleMap(
    params: NavigateParams,
    deps: RouterDependencies,
): Promise<McpToolResponse> {
    const { engine } = deps;
    await engine.initialize();

    // v11.2.1: kick off indexing in the background instead of awaiting it
    // — the repo map renders from whatever is already in the DB and the
    // next call picks up the freshly-indexed entries.
    if (typeof engine.ensureIndexed === "function") {
        await engine.ensureIndexed();
    } else if (!engine.hasIndexedFiles()) {
        engine.ensureIndexedBackground();
    }

    const refresh = params.refresh === true;
    const { text: cachedText, map } = await engine.getRepoMap(refresh);

    // Depth selection: skeleton (default) or full. Pressure >0.7 forces skeleton unless explicitly full.
    const depth = (params.depth === "full") ? "full" : "skeleton";
    const pressure = deps.pressure ?? 0;
    const effectiveDepth = pressure > 0.7 && params.depth !== "full" ? "skeleton" : depth;

    // If full depth requested, regenerate text from map (cached text is always skeleton)
    const text = effectiveDepth === "full" ? repoMapToText(map, "full", pressure) : cachedText;

    const pinnedText = getPinnedText(engine.getProjectRoot());
    const fullText = text + (pinnedText ? "\n" + pinnedText : "");
    const tokens = estimateTokens(fullText);

    engine.logUsage("nreki_map", tokens, tokens, 0);

    return {
        content: [{
            type: "text" as const,
            text: fullText,
        }],
    };
}

// ─── Prepare Refactor ───────────────────────────────────────────────

/** Node types that are dangerous for automated refactoring (strings, comments, keys). */
const DANGEROUS_REFACTOR_NODES = new Set([
    "string", "string_fragment", "string_content",
    "template_string", "template_substitution",
    "interpreted_string_literal", "raw_string_literal",
    "concatenated_string",
    "comment", "line_comment", "block_comment",
    "jsx_text",
    "property_identifier", "shorthand_property_identifier",
]);

/** Parent types that represent key-value pairs (left child = key). */
const KV_PARENTS = new Set(["pair", "dictionary", "keyed_element", "property_assignment"]);

function classifyRefactorConfidence(
    node: Parser.SyntaxNode,
): "high" | "review" {
    const nodeType = node.type;
    const parentType = node.parent?.type || "";

    if (DANGEROUS_REFACTOR_NODES.has(nodeType) || DANGEROUS_REFACTOR_NODES.has(parentType)) {
        return "review";
    }

    if (KV_PARENTS.has(parentType) && node.parent?.child(0) === node) {
        return "review";
    }

    return "high";
}

export async function handlePrepareRefactor(
    params: NavigateParams,
    deps: RouterDependencies,
): Promise<McpToolResponse> {
    const { engine } = deps;
    await engine.initialize();

    const symbolName = params.symbol;
    if (!symbolName) {
        return {
            content: [{ type: "text" as const, text: 'Error: "symbol" is required for prepare_refactor.' }],
            isError: true,
        };
    }

    // Scope the declaration, never its callers. A same-named export in another
    // file can otherwise produce a misleading "Safe to change" report.
    const projectRoot = engine.getProjectRoot();
    const scope = navigationScope(projectRoot, params.path);
    if (scope.error) return scope.error;
    const parser = engine.getParser();
    let caution = "";
    if (!looksLikeWebSelectorQuery(symbolName)) {
        try {
            const found = (await engine.getChunksBySymbolExact(symbolName)).map(c => ({
                filePath: path.relative(projectRoot, path.resolve(projectRoot, c.path)).replace(/\\/g, "/"),
                startLine: c.start_line,
            }));
            const inScope = scope.acceptsPath ?? (() => true);
            const defs = found.filter(d => inScope(d.filePath));
            const locations = (list: typeof found) => list.slice(0, 10).map(d => `${d.filePath}:L${d.startLine}`).join(", ") +
                (list.length > 10 ? ` (+${list.length - 10} more)` : "");
            if (!defs.length && found.length) {
                return { content: [{ type: "text", text:
                    `Not defined in ${JSON.stringify(params.path)}: "${symbolName}". Defined at: ${locations(found)}` }] };
            }
            if (defs.length > 1) {
                const multipleFiles = new Set(defs.map(d => d.filePath)).size > 1;
                caution = `Multiple definitions of "${symbolName}": ${locations(defs)}. ` +
                    (multipleFiles ? "Pass path for the defining file. " : "") +
                    "Verify each occurrence before renaming.";
                if (multipleFiles && deps.kernel) return { content: [{ type: "text", text: caution }] };
            }
            // A partial program cannot enumerate references. Do not boot it just
            // to hit predictBlastRadius's domain guard and log an expected error.
            if (defs.length === 1 && deps.kernel && deps.nrekiMode !== "hologram" &&
                deps.kernel.mode !== "hologram" && /\.[cm]?[jt]sx?$/i.test(defs[0].filePath) &&
                await ensureKernelBooted(deps)) {
                const targetFile = safePath(projectRoot, defs[0].filePath);
                const br = deps.kernel.predictBlastRadius(targetFile, symbolName);

                const jitWarning = deps.chronos ? deps.chronos.getContextWarnings(targetFile) : "";

                const lines: string[] = [
                    `## Refactor Simulator: \`${symbolName}\``,
                    `**Source:** \`${defs[0].filePath}\` (L${defs[0].startLine})\n`,
                    jitWarning,
                    br.report,
                ];

                return {
                    content: [{ type: "text" as const, text: lines.join("\n") }],
                };
            }
        } catch (err) {
            logger.error("Predictive Blast Radius failed:", asError(err));
            // Fallthrough to Layer 1 (AST heuristics)
        }
    }
    // ─── LAYER 1: HEURISTIC AST FALLBACK ───

    // Files whose declarations name the symbol, and those whose text holds it as a word beside one.
    const candidateFiles = new Set([
        ...await engine.searchFilesBySymbol(symbolName),
        ...await engine.filesWithWord(symbolName),
    ]);

    const highConfidence: Array<{ file: string; line: number; context: string }> = [];
    const reviewManually: Array<{ file: string; line: number; context: string; reason: string }> = [];

    // Project-relative POSIX paths: absolute Windows paths were ~3× longer and
    // doubled again by JSON escaping.
    const rel = (file: string): string => path.relative(projectRoot, file).replace(/\\/g, "/") || file;

    // Each candidate is read under the rules that indexed it (utils/safe-read.ts): never through
    // a link, never past 500 KB, and a FIFO in a file's place does not block the read.
    const checks = new ReadChecks();
    for (const filePath of candidateFiles) {
        const read = await readAdmittedSource(path.resolve(projectRoot), filePath, checks);
        if (!("text" in read)) continue;
        const content = read.text;
        const contentLines = content.split("\n");
        const fp = filePath;

        const seen = await parser.parseRaw(filePath, content, (tree: Parser.Tree) => {
            function visit(node: Parser.SyntaxNode) {
                if (
                    (node.type === "identifier" || node.type === "type_identifier" ||
                     node.type === "property_identifier" || node.type === "shorthand_property_identifier") &&
                    node.text === symbolName
                ) {
                    const line = node.startPosition.row + 1;
                    const lineContent = contentLines[node.startPosition.row]?.trim() || "";
                    const confidence = classifyRefactorConfidence(node);

                    if (confidence === "high") {
                        highConfidence.push({ file: fp, line, context: lineContent });
                    } else {
                        reviewManually.push({
                            file: fp, line, context: lineContent,
                            reason: `parent: ${node.parent?.type || "unknown"}`,
                        });
                    }
                }
                for (const child of node.children) visit(child);
            }
            visit(tree.rootNode);
            return true;
        });
        if (!seen && parser.isSupported(path.extname(filePath).toLowerCase())) {
            const line = contentLines.findIndex(text => text.includes(symbolName));
            reviewManually.push({ file: fp, line: line + 1, context: contentLines[line]?.trim() ?? "", reason: "the parser did not get to the end of this file" });
        }
    }

    // Cross-layer HTML ↔ CSS ↔ JS selector occurrences (classes, IDs, data-* attributes).
    if (looksLikeWebSelectorQuery(symbolName) || highConfidence.length === 0) {
        const webHits = await findWebSelectorReferences(engine, projectRoot, symbolName);
        // Keys from both sections: an AST review entry and a web hit on the
        // same line must not list that line twice.
        const existing = new Set([...highConfidence, ...reviewManually].map(h => `${rel(h.file)}\0${h.line}`));
        for (const wh of webHits) {
            const key = `${wh.file}\0${wh.line}`;
            if (!existing.has(key)) {
                existing.add(key);
                const entry = { file: wh.absPath, line: wh.line, context: `[${wh.layer.toUpperCase()}] ${wh.context}` };
                if (wh.confidence === "review") {
                    reviewManually.push({ ...entry, reason: "word inside a JS string; may be data, not a class" });
                } else {
                    highConfidence.push(entry);
                }
            }
        }
    }

    const lines: string[] = [`## Prepare Refactor: \`${symbolName}\``];
    if (caution) lines.push(caution);
    const partial = deps.nrekiMode === "hologram" || deps.kernel?.mode === "hologram";
    lines.push(`Name matches across the project, not checked by TypeScript${partial ? " (hologram mode)" : ""}. Verify each occurrence.`);

    if (highConfidence.length > 0) {
        lines.push(`### HIGH CONFIDENCE (${highConfidence.length} - structural usage)`);
        for (const m of highConfidence) {
            lines.push(`  ${rel(m.file)}:L${m.line} - \`${m.context}\``);
        }
    }

    if (reviewManually.length > 0) {
        lines.push(`### REVIEW MANUALLY (${reviewManually.length} - may be string/key/comment)`);
        for (const m of reviewManually) {
            lines.push(`  ${rel(m.file)}:L${m.line} - \`${m.context}\` (${m.reason})`);
        }
    }

    if (highConfidence.length === 0 && reviewManually.length === 0) {
        lines.push(`No occurrences of \`${symbolName}\` found in the project.`);
    }

    return {
        content: [{ type: "text" as const, text: lines.join("\n") }],
    };
}

// ─── Orphan Candidates Oracle (Transitive Sweep) ────────────────────

export async function handleOrphanOracle(
    _params: NavigateParams,
    deps: RouterDependencies,
): Promise<McpToolResponse> {
    const { engine } = deps;
    await engine.initialize();

    // v11.2.1: non-blocking lazy index. orphan_oracle reads whatever is
    // already in the repo map; if the index is warming, the answer may be
    // incomplete on this call but the next call will see new entries.
    if (typeof engine.ensureIndexed === "function") {
        await engine.ensureIndexed();
    } else if (!engine.hasIndexedFiles()) {
        engine.ensureIndexedBackground();
    }

    const { map } = await engine.getRepoMap();
    const graph = await engine.getDependencyGraph();

    // Roots: conventional entry names/folders (matched on the file NAME: the old
    // patterns ran on the whole path, so src/main.tsx and src/App.tsx were never
    // roots) plus what HTML pages and package.json declare (utils/entry-points.ts).
    const declared = declaredEntries(engine.getProjectRoot(), map.entries.map(e => e.filePath));

    const reachable = new Set<string>();
    const roots: string[] = [];

    // O(E) Forward graph from importedBy inversion
    const forwardGraph = new Map<string, string[]>();
    for (const entry of map.entries) {
        forwardGraph.set(entry.filePath, []);
    }
    for (const [target, consumers] of graph.importedBy.entries()) {
        for (const consumer of consumers) {
            const depsList = forwardGraph.get(consumer) || [];
            depsList.push(target);
            forwardGraph.set(consumer, depsList);
        }
    }

    // 1. Identify structural roots
    for (const entry of map.entries) {
        const file = entry.filePath;
        if (isConventionalEntry(file) || declared.has(file)) {
            roots.push(file);
            reachable.add(file);
        }
    }

    // 2. DFS Reachability (Mark) — reaching a Python module (`foo.py` or `pkg/__init__.py`)
    //    also activates its companion stub (`foo.pyi` / `pkg/__init__.pyi`) so type-only
    //    modules imported by the stub are never misclassified as dead code.
    const stack = [...roots];
    for (let current = stack.pop(); current !== undefined; current = stack.pop()) {
        if (current.endsWith(".py")) {
            const companionStub = `${current}i`;
            if (forwardGraph.has(companionStub) && !reachable.has(companionStub)) {
                reachable.add(companionStub);
                stack.push(companionStub);
            }
        }
        const neighbors = forwardGraph.get(current) || [];
        for (const n of neighbors) {
            if (!reachable.has(n)) {
                reachable.add(n);
                stack.push(n);
            }
        }
    }

    // 3. Sweep: unreachable files with exports = orphan candidates
    const orphanFiles: Array<{ file: string; lines: number; exports: string[] }> = [];
    let savedLines = 0;

    for (const entry of map.entries) {
        if (!entry.filePath.endsWith(".pyi") && !reachable.has(entry.filePath) && entry.exports.length > 0) {
            orphanFiles.push({
                file: entry.filePath,
                lines: entry.lineCount,
                exports: entry.exports,
            });
            savedLines += entry.lineCount;
        }
    }

    const unusedMedia = findUnreferencedMediaAssets(
        engine.getProjectRoot(),
        ["**/node_modules/**", "**/dist/**", "**/build/**", "**/.git/**", "**/.nreki*/**", "**/coverage/**"],
        15,
    );
    const mediaSection = unusedMedia.totalCount > 0
        ? `\n\n### Unreferenced Static Media (${unusedMedia.totalCount} file(s), ~${(unusedMedia.totalBytes / (1024 * 1024)).toFixed(2)} MB):\n` +
            unusedMedia.assets.map(a => `- \`${a.relPath}\` (${(a.bytes / 1024).toFixed(1)} KB)`).join("\n") +
            (unusedMedia.totalCount > unusedMedia.assets.length ? `\n- … +${unusedMedia.totalCount - unusedMedia.assets.length} more` : "")
        : "";

    if (orphanFiles.length === 0 && unusedMedia.totalCount === 0) {
        return {
            content: [{
                type: "text" as const,
                text: `Orphan Review\n\nTransitive reachability analysis complete. ` +
                    `Your architecture is lean. No statically isolated modules found.`,
            }],
        };
    }
    if (orphanFiles.length === 0) {
        return {
            content: [{
                type: "text" as const,
                text: `Orphan Review\n\nNo unreachable code/stylesheet modules found.${mediaSection}`,
            }],
        };
    }

    orphanFiles.sort((a, b) => b.lines - a.lines);
    // A candidate that is imported is only as dead as its importers: say who they are.
    const formatted = orphanFiles.map(df => {
        const importers = [...(graph.importedBy.get(df.file) ?? [])];
        const via = importers.length > 0
            ? `; imported only by unreachable ${importers.slice(0, 2).map(i => `\`${i}\``).join(", ")}${importers.length > 2 ? ` +${importers.length - 2}` : ""}`
            : "";
        return `- \`${df.file}\` (${df.lines} lines${via})\n  *Exports:* ` +
            `${df.exports.slice(0, 4).join(", ")}${df.exports.length > 4 ? "..." : ""}`;
    });

    return {
        content: [{
            type: "text" as const,
            text: `Orphan Candidates Oracle (Zero Static Reachability)\n\n` +
                `Found **${orphanFiles.length} unreachable module(s)/stylesheet(s)** (~${savedLines} lines). ` +
                `Verify dynamic imports/DI before deleting.\n\n` +
                `### Candidates:\n${formatted.join("\n")}${mediaSection}`,
        }],
    };
}

// ─── Type Shape Oracle ───────────────────────────────────────────────

export async function handleTypeShape(
    params: NavigateParams,
    deps: RouterDependencies,
): Promise<McpToolResponse> {
    if (!deps.kernel || deps.nrekiMode === "syntax") {
        return {
            content: [{ type: "text" as const, text: "Error: type_shape requires a TypeScript project with tsconfig.json." }],
            isError: true,
        };
    }

    // The kernel boots lazily (first edit). Asking for a type before any edit
    // used to answer "kernel not booted… retry", and retrying never helped.
    if (!(await ensureKernelBooted(deps))) {
        return {
            content: [{ type: "text" as const, text: "Error: TypeScript kernel failed to boot (see NREKI logs). Ensure tsconfig.json is valid." }],
            isError: true,
        };
    }

    const symbol = params.symbol ?? "";
    const file = params.path ?? "";
    if (!symbol || !file) {
        return {
            content: [{ type: "text" as const, text: "Error: type_shape requires both path and symbol." }],
            isError: true,
        };
    }

    const root = deps.engine.getProjectRoot();
    let resolvedPath: string;
    try {
        resolvedPath = safePath(root, file);
    } catch (err) {
        return {
            content: [{ type: "text" as const, text: `Security error: ${messageOf(err)}` }],
            isError: true,
        };
    }

    let shape: string | null;
    try {
        shape = deps.kernel.getTypeShape(resolvedPath, symbol);
    } catch (err) {
        return {
            content: [{ type: "text", text: `Cannot inspect ${file} with TypeScript: ${messageOf(err)}` }],
            isError: true,
        };
    }
    if (!shape) {
        return {
            content: [{ type: "text" as const, text: `Oracle: type shape for \`${symbol}\` not found in ${file}. Ensure the symbol is exported or declared at the top level.` }],
            isError: true,
        };
    }

    return {
        content: [{
            type: "text" as const,
            text: `Oracle: Type Shape for \`${symbol}\`\n\n\`\`\`typescript\n${shape}\n\`\`\``,
        }],
    };
}

/**
 * fast_grep: Ultra-fast exact substring match returning AST-aware coordinates.
 * Uses SQLite INSTR over the chunks.raw_code column. Each hit is reported with
 * the file path + AST symbol containing it + exact line number + context.
 *
 * Handles multi-line queries: for a query with "\n", the reported snippet is the
 * first line of the QUERY (not the chunk), since printing the first line of a large
 * chunk would be misleading when the match is deep inside.
 */
/**
 * Reject regex shapes that can make the backtracking engine explore an
 * exponential number of paths. This is deliberately conservative. A regex
 * supplied to fast_grep is run against every indexed source chunk, so a false
 * positive here is preferable to allowing one pathological input to stall the
 * MCP event loop. Escapes, character classes, named groups, bounded braces,
 * and alternation are parsed instead of being matched by a shortcut regexp.
 */
export function hasCatastrophicBacktracking(pattern: string): boolean {
    if (/\\(?:\d+|k<[^>]+>)/.test(pattern)) return true;

    type GroupFrame = {
        hasVariableQuantifier: boolean;
        hasAlternation: boolean;
    };

    const stack: GroupFrame[] = [];
    let inClass = false;
    let escaped = false;

    // `variable` marks a quantifier that changes how much a group consumes;
    // `repeats` marks one that can run the group again and again. Only a
    // repeated group multiplies the ways an inner quantifier splits the input.
    // `?` runs its group at most once, so `\d+(\.\d+)?` stays linear.
    const quantifierAt = (offset: number): { end: number; variable: boolean; repeats: boolean } | undefined => {
        const c = pattern[offset];
        if (c === "*" || c === "+") {
            return { end: offset + (pattern[offset + 1] === "?" ? 2 : 1), variable: true, repeats: true };
        }
        if (c === "?") {
            return { end: offset + 1, variable: true, repeats: false };
        }
        if (c !== "{") return undefined;
        const match = /^\{\d+(?:,(\d*))?\}/.exec(pattern.slice(offset));
        if (!match) return undefined;
        // `{n}` and `{n,m}` have a finite upper bound. `{n,}` does not.
        const unbounded = match[1] === "";
        return { end: offset + match[0].length, variable: unbounded, repeats: unbounded };
    };

    for (let i = 0; i < pattern.length; i++) {
        const c = pattern[i];
        if (escaped) {
            escaped = false;
            continue;
        }
        if (c === "\\") {
            escaped = true;
            continue;
        }
        if (inClass) {
            if (c === "]") inClass = false;
            continue;
        }
        if (c === "[") {
            inClass = true;
            continue;
        }
        if (c === "(") {
            stack.push({ hasVariableQuantifier: false, hasAlternation: false });
            // Skip the syntax marker in a non-capturing, lookaround, or named
            // group. Its `?` is group syntax, not a quantifier.
            if (pattern[i + 1] === "?") {
                let marker = i + 2;
                if (pattern[marker] === "<" && (pattern[marker + 1] === "=" || pattern[marker + 1] === "!")) {
                    marker += 2;
                } else if (pattern[marker] === "<") {
                    const close = pattern.indexOf(">", marker + 1);
                    if (close !== -1) marker = close + 1;
                } else if (pattern[marker] === "P" && pattern[marker + 1] === "<") {
                    const close = pattern.indexOf(">", marker + 2);
                    if (close !== -1) marker = close + 1;
                } else if (pattern[marker] === ":" || pattern[marker] === "=" || pattern[marker] === "!") {
                    marker++;
                }
                i = marker - 1;
            }
            continue;
        }
        if (c === "|") {
            const frame = stack[stack.length - 1];
            if (frame) frame.hasAlternation = true;
            continue;
        }
        if (c === ")") {
            const frame = stack.pop();
            if (!frame) continue;
            const quantifier = quantifierAt(i + 1);
            if (quantifier?.repeats && (frame.hasVariableQuantifier || frame.hasAlternation)) return true;
            if (quantifier) i = quantifier.end - 1;
            const parent = stack[stack.length - 1];
            if (parent) {
                parent.hasVariableQuantifier ||= frame.hasVariableQuantifier || Boolean(quantifier?.variable);
                parent.hasAlternation ||= frame.hasAlternation;
            }
            continue;
        }
        const quantifier = quantifierAt(i);
        if (quantifier?.variable) {
            const frame = stack[stack.length - 1];
            if (frame) frame.hasVariableQuantifier = true;
            i = quantifier.end - 1;
        }
    }
    return false;
}

export async function handleFastGrep(
    params: NavigateParams,
    { engine }: Pick<RouterDependencies, "engine">,
): Promise<McpToolResponse> {
    const started = performance.now();

    const query = params.query ?? "";
    const useRegex = params.regex === true;
    const groupBy = params.group_by === "match" || params.group_by === "value"
        ? "match"
        : params.group_by === "file"
            ? "file"
            : params.group_by === "count"
                ? "count"
                : undefined;
    const minLen = useRegex ? 2 : 3;
    if (query.length < minLen) {
        return {
            content: [{ type: "text" as const, text: `Error: fast_grep query must be at least ${minLen} characters.` }],
            isError: true,
        };
    }
    if (useRegex) {
        if (query.length > 400 || hasCatastrophicBacktracking(query)) {
            return {
                content: [{ type: "text" as const, text: "Error: regex rejected (too long or contains nested quantifiers risking catastrophic backtracking)." }],
                isError: true,
            };
        }
        try {
            new RegExp(query, params.ignore_case ? "gim" : "gm");
        } catch (err) {
            return {
                content: [{ type: "text" as const, text: `Error: invalid regular expression in fast_grep: ${messageOf(err)}` }],
                isError: true,
            };
        }
    }

    const root = engine.getProjectRoot();
    const target = navigationScope(root, params.path);
    if (target.error) return target.error;
    const scopePath = target.scopePath;
    const scopeRel = scopePath ? path.relative(root, scopePath).replace(/\\/g, "/") : "";
    const radius = params.context_lines ?? 0;
    if (!Number.isInteger(radius) || radius < 0 || radius > 10) {
        return { isError: true, content: [{ type: "text", text: "context_lines must be an integer from 0 to 10." }] };
    }
    let accepts: ((file: string) => boolean) | undefined;
    try { accepts = grepGlob(root, params.glob); }
    catch (err) {
        return { isError: true, content: [{ type: "text", text: "Invalid glob: " + messageOf(err) }] };
    }
    return boundedNavigation(engine, "fast_grep", started, {
        accepts, contextLines: groupBy ? 0 : radius,
        terms: [query], scopePath, regex: useRegex, ignoreCase: params.ignore_case === true, limit: params.limit,
    }, async () => present(await completeFastGrep(params, engine, root, scopeRel, scopePath, groupBy), "fast_grep gave no answer over a warm index"),
    // While the index warms, grouped counts over the files verified so far, marked partial.
    groupBy ? warming => completeFastGrep(params, engine, root, scopeRel, scopePath, groupBy, warming) : undefined);
}

interface GrepCoordinate { relPath: string; line: number }
interface CompactLine extends GrepCoordinate { body: string; name: string; original: string }

function groupGrepRows<T>(rows: readonly T[], keyOf: (row: T) => string): Map<string, T[]> {
    const grouped = new Map<string, T[]>();
    for (const row of rows) {
        const key = keyOf(row);
        const group = grouped.get(key);
        if (group) group.push(row);
        else grouped.set(key, [row]);
    }
    return grouped;
}

const grepDir = (file: string) => file.slice(0, file.lastIndexOf("/") + 1);

/** A directory prefix applies only to the following basenames. A full path
 * clears it. Escape root files that look like line numbers or other records. */
function grepPaths(files: Iterable<string, void, void>): (file: string) => string {
    const folders = groupGrepRows([...files], grepDir);
    let directory = "";
    return file => {
        const dir = grepDir(file), name = file.slice(dir.length);
        if (!dir || (folders.get(dir)?.length ?? 0) < 2 || /^[\d =]/.test(name)) {
            const escape = (!dir && directory) || /^[\d =]/.test(file);
            directory = "";
            return escape ? "./" + file : file;
        }
        const prefix = directory === dir ? "" : dir + "\n";
        directory = dir;
        return (/^[\d =]/.test(prefix) ? "./" : "") + prefix + name;
    };
}

function grepCoordinates(rows: readonly GrepCoordinate[]): string {
    const files = groupGrepRows(rows, row => row.relPath);
    const show = grepPaths(files.keys());
    return [...files].map(([file, lines]) => show(file) + " " + lines.map(h => h.line).join(",") + "\n").join("");
}

const grepName = (row: CompactLine) => row.relPath + "\0" + row.name;

/** Only masked text can enter a repeated group. A line occurring across
 * files moves to the end when sharing saves the cost of another path. */
function renderGrep(rows: readonly CompactLine[], names?: ReadonlySet<string>): string {
    const byText = groupGrepRows(rows, row => row.body);
    const byFile = groupGrepRows(rows, row => row.relPath);
    const shared = new Set<string>();
    for (const [body, group] of byText) {
        if (group.length < 3 || body.includes("\n")) continue;
        const files = new Set(group.map(row => row.relPath));
        if (files.size < 2) continue;
        let overhead = files.size + 1 + estimateTokens(body + "\n");
        for (const file of files) {
            if (byFile.get(file)?.some(row => row.body !== body)) overhead += estimateTokens(path.posix.basename(file)) + 1;
        }
        if (files.size * estimateTokens(" " + body + "\n") > overhead) shared.add(body);
    }
    const local = groupGrepRows(rows.filter(row => !shared.has(row.body)), row => row.relPath);
    const show = grepPaths(local.keys());
    const name = (row: CompactLine) => !names || names.has(grepName(row)) ? row.name : "";
    let out = "";
    for (const [file, lines] of local) {
        out += show(file) + "\n";
        let last = "";
        for (const group of groupGrepRows(lines, row => name(row) + "\0" + row.body).values()) {
            const current = name(group[0]);
            if (last !== current) {
                out += " " + (current === "-" ? "\\-" : current || "-") + "\n";
                last = current;
            }
            out += group.map(row => row.line).join(",") + " " + group[0].body + "\n";
            if (group[0].body.includes("\n")) last = "\0"; // repeat the symbol after neighbouring lines
        }
    }
    for (const body of shared) out += "= " + body + "\n" + grepCoordinates(byText.get(body) ?? []);
    return out;
}

/** Reserve every coordinate first. Pay for names with the difference
 * between our answer and rg -n. Use the original lines only to price rg. */
function compactGrep(rows: CompactLine[], extra: GrepCoordinate[], options: boolean, notice: string): string {
    let budget = 6000 - estimateTokens(notice);
    const more = (rest: GrepCoordinate[]) => rest.length ? "more lines:\n" + grepCoordinates(rest) : "";
    const suffix = more(extra);
    if (estimateTokens(suffix) >= budget) return more([...rows, ...extra]);
    if (!options) {
        // Price in batches and stop at the budget. For the unseen tail even
        // charging only the path and line number gives a conservative bound.
        let cap = 0;
        for (let i = 0; i < rows.length && cap < budget; i += 128) {
            cap += estimateTokens(rows.slice(i, i + 128).map(row => row.relPath + ":" + row.line + ":" + row.original + "\n").join(""));
        }
        if (cap < budget && extra.length) cap += estimateTokens(extra.map(row => row.relPath + ":" + row.line + ":\n").join(""));
        budget = Math.min(budget, cap);
    }
    const full = renderGrep(rows) + suffix;
    if (estimateTokens(full) <= budget) return full;
    const names = new Set<string>();
    let answer = renderGrep(rows, names) + suffix;
    if (estimateTokens(answer) <= budget) {
        const groups = groupGrepRows(rows.filter(row => row.name), grepName);
        const ranked = [...groups].map(([key, hits]) => ({
            key, score: hits.length / estimateTokens(" " + hits[0].name + "\n"),
        })).sort((a, b) => b.score - a.score);
        // Only a few names normally need to be dropped. Bound the work for a file
        // that declares a different short symbol on every line.
        for (const { key } of ranked.slice(0, 96)) {
            names.add(key);
            const candidate = renderGrep(rows, names) + suffix;
            if (estimateTokens(candidate) <= budget) answer = candidate;
            else names.delete(key);
        }
        return answer;
    }
    const prefix = (n: number) => renderGrep(rows.slice(0, n)) + more([...rows.slice(n), ...extra]);
    let lo = 0, hi = rows.length;
    while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        if (estimateTokens(prefix(mid)) <= budget) lo = mid;
        else hi = mid - 1;
    }
    return prefix(lo);
}

type FastGrepGrouping = "match" | "file" | "count" | undefined;
/** With `warming` (grouped answers only), it counts only the verified files, and finding
 *  nothing there gives null. */
async function completeFastGrep(
    params: NavigateParams, engine: NrekiEngine, root: string, scopeRel: string, scopePath: string | undefined,
    groupBy: FastGrepGrouping, warming?: WarmingCoverage,
): Promise<McpToolResponse | null> {
    await engine.initialize();
    const query = params.query ?? "";
    const useRegex = params.regex === true;
    const explicitLimit = typeof params.limit === "number" ? Math.min(500, Math.max(1, params.limit)) : null;
    // A grouped answer counts every hit up to GROUP_BY_HIT_CAP (inventories such as 309 colors
    // across 27 files are whole). One hit more is asked for, so a search that reached the cap is
    // told from one that ended there.
    const compact = !groupBy && process.env.NREKI_EXP_GREP_COMPACT === "1";
    const limit = groupBy ? GROUP_BY_HIT_CAP : (explicitLimit ?? (compact ? 2000 : 200));
    const fetchLimit = limit + 1;
    const accepts = grepGlob(root, params.glob);
    let regexFailure: string | undefined;
    let truncated = false;
    // The indexed and text files the searches read, and those they could not read again under the
    // index's rules (examined -1: not reported). Every search reads the same files: the largest
    // counts stand.
    const readCoverage = { examined: -1, skipped: 0, text: 0 };
    const tally: GrepTally = { lines: new Map() };
    const runGrep = async (q: string, ignoreCase: boolean) => {
        const pattern = useRegex ? new RegExp(q, ignoreCase ? "im" : "m") : undefined;
        const coverage = { examined: -1, skipped: 0, text: 0 };
        try {
            // The project's text files NREKI does not index are searched too, after the code.
            const hits = await navigationStage("searchMs", () => engine.fastGrep(q, groupBy ? fetchLimit : limit, {
                ignoreCase, scopePath, regex: useRegex, pattern, ...(warming ? { onlyFiles: warming.files } : {}),
                text: true, coverage, accepts, tally: groupBy ? undefined : tally,
            }));
            if (tally.interrupted) regexFailure = tally.interrupted;
            readCoverage.examined = Math.max(readCoverage.examined, coverage.examined);
            readCoverage.skipped = Math.max(readCoverage.skipped, coverage.skipped);
            readCoverage.text = Math.max(readCoverage.text, coverage.text);
            if (groupBy && hits.length > GROUP_BY_HIT_CAP) truncated = true;
            return hits;
        } catch (error) {
            if (error instanceof RegexExecutionTimeout || error instanceof RegexMatchLimitExceeded) {
                regexFailure = error.message;
                return [];
            }
            throw error;
        }
    };

    // engine.fastGrep shares the same first-use reconciliation as search.

    // Output cap: a broad query ("const ", "return ") over 200 chunks printed
    // 10-20k tokens. Hits past the cap are summarized per file instead. An
    // explicit `limit` raises the cap for agents that really want every line.
    const maxLines = Math.max(FAST_GREP_MAX_LINES, explicitLimit ?? 0);
    // Exact case first. With no exact hit, any case: "LIMPIEZA" found nothing in
    // a site that says "Limpieza", and the agent had to guess "impieza" (2026-11-27).
    let ignoreCase = params.ignore_case === true;
    let chunks = await runGrep(query, ignoreCase);
    let caseNote = "";
    const pipeMatchers: RegExp[] = [];
    if (chunks.length === 0 && !regexFailure && !ignoreCase && query.toLowerCase() !== query.toUpperCase()) {
        chunks = await runGrep(query, true);
        if (chunks.length > 0) {
            ignoreCase = true;
            caseNote = "No exact-case match; these match ignoring case.\n";
        }
    }

    // Agents frequently pass regex alternation ("verify-layout|contact-layout|...")
    // to fast_grep. If the literal string has 0 matches, split unescaped single "|"
    // into literal terms so the agent gets all matches in one call instead of
    // falling back to host Grep.
    if (!useRegex && chunks.length === 0 && !query.includes("\n") && query.includes("|") && !query.includes("||")) {
        // Consume escape pairs together so only an unescaped pipe starts a new term.
        const terms = [""];
        for (const token of query.match(/\\.|[^\\|]+|./g) ?? []) {
            if (token === "|") terms.push("");
            else terms[terms.length - 1] += token === "\\|" ? "|" : token;
        }
        const pipeTerms = [...new Set(terms.map(t => t.trim()))];
        if (pipeTerms.length >= 2 && pipeTerms.length <= 12 &&
            pipeTerms.every(t => t.length >= 2) && pipeTerms.some(t => t.length >= 3)) {
            tally.all = true;
            const seenChunk = new Set<string>();
            const merged: typeof chunks = [];
            const matchedTerms: string[] = [];
            const missedTerms: string[] = [];
            const hitGroups: (typeof chunks)[] = [];
            let anyTermFolded = params.ignore_case === true;
            for (const term of pipeTerms) {
                let termHits = await runGrep(term, params.ignore_case === true);
                if (regexFailure) break;
                let termFolded = params.ignore_case === true;
                if (termHits.length === 0 && !termFolded && term.toLowerCase() !== term.toUpperCase()) {
                    termHits = await runGrep(term, true);
                    if (regexFailure) break;
                    if (termHits.length > 0) termFolded = true;
                }
                if (termHits.length > 0) {
                    matchedTerms.push(term);
                    if (termFolded) anyTermFolded = true;
                    pipeMatchers.push(new RegExp(escapeRegExp(term), termFolded ? "gi" : "g"));
                    hitGroups.push(termHits);
                } else {
                    missedTerms.push(term);
                }
            }
            // Share the output limit across terms, even if the first term is very common.
            for (let i = 0; merged.length < fetchLimit && hitGroups.some(group => i < group.length); i++) {
                for (const group of hitGroups) {
                    const hit = group[i];
                    if (!hit || merged.length === fetchLimit) continue;
                    const key = JSON.stringify([hit.path, hit.start_line, hit.symbol_name, hit.raw_code.length]);
                    if (seenChunk.has(key)) continue;
                    seenChunk.add(key);
                    merged.push(hit);
                }
            }
            if (merged.length > 0) {
                chunks = merged;
                ignoreCase = anyTermFolded;
                const missedNote = missedTerms.length > 0
                    ? `; 0 hits for ${missedTerms.map(t => `"${t}"`).join(", ")}`
                    : "";
                caseNote = `No literal match for "|"; matched any of: ${matchedTerms.map(t => `"${t}"`).join(", ")}${missedNote}.\n`;
            }
        }
    }

    // Fetch one extra match, including for an ungrouped query ending exactly at the limit.
    if (chunks.length > limit) {
        truncated = true;
        chunks = chunks.slice(0, limit);
    }

    const scopeSuffix = (scopeRel ? ` in "${scopeRel}"` : "") + (params.glob ? ` glob "${params.glob}"` : "");
    if (chunks.length === 0) {
        // Nothing in the verified files proves nothing yet: the caller looks on disk instead.
        if (warming && !regexFailure) return null;
        if (regexFailure) {
            return {
                isError: true,
                content: [{ type: "text" as const, text: `Error: ${regexFailure}. ${groupBy ? "" : "Incomplete search: at least 0 match(es). "}Narrow the scope or simplify the pattern.` }],
            };
        }
        const tried = ignoreCase || query.toLowerCase() !== query.toUpperCase() ? " (in any case)" : "";
        const regexHint = !useRegex && /[|\\^$[\](){}?*+]/.test(query)
            ? "\nHint: fast_grep matches literal substrings, not regular expressions (pass regex:true for regular expressions, or use term1|term2 to search several literal terms at once)."
            : "";
        // Only what was read, never "absent" (2026-12-07): both modes read the physical lines of
        // the indexed files and of the project's text files, minus the files they could not read
        // again under the index's rules. What the rules leave out is named, not counted.
        const files = readCoverage.examined >= 0
            ? readCoverage.examined
            : engine.countIndexedFiles?.(scopePath) ?? engine.getStats().filesIndexed;
        const texts = readCoverage.text;
        const skipped = readCoverage.skipped > 0 ? `; ${readCoverage.skipped} skipped (${SKIP_WHY})` : "";
        const coverage = files === 0 && texts === 0 && readCoverage.skipped === 0 && scopeRel
            ? `Nothing searched in "${scopeRel}": fast_grep reads no indexed code or text file there; use your own grep.`
            : `Searched ${files} indexed code file${files === 1 ? "" : "s"} and ${texts} text file${texts === 1 ? "" : "s"}${skipped}. ` +
              "Not searched: other file types, ignored or generated files, lockfiles, binary or sensitive files, files over 500 KB.";
        const missText = compact && !skipped && !regexHint && (files || texts)
            ? `No matches${tried ? " (any case)" : ""} in ${files} code and ${texts} text files. Not searched: other types, ignored, generated, lockfiles, binary, sensitive, >500 KB.`
            : `No matches found for ${useRegex ? "regex" : "substring"}: "${query}"${scopeSuffix}${tried}.\n${coverage}${regexHint}`;
        const missTok = estimateTokens(missText);
        engine.logUsage?.("nreki_fast_grep", missTok, missTok, 0);
        return {
            content: [{ type: "text" as const, text: missText }],
        };
    }
    const fallbackRegexCache = new WeakMap<FastGrepHit, Array<{ at: number; len: number; value?: string }>>();
    const anyCase = !useRegex && ignoreCase ? new RegExp(escapeRegExp(query), "gi") : null;
    /** Next match of the query in `raw` from `from`: its offset (-1 = none) and length. */
    const nextMatch = (
        raw: string,
        from: number,
        safeMatches?: Array<{ at: number; len: number; value?: string }>,
        cacheKey?: FastGrepHit,
    ): { at: number; len: number; value?: string } => {
        if (useRegex) {
            let computed = safeMatches;
            if (!computed && cacheKey) {
                computed = fallbackRegexCache.get(cacheKey);
                if (!computed) {
                    computed = findRegexMatchesInChunk(query, ignoreCase ? "i" : "", raw).matches;
                    fallbackRegexCache.set(cacheKey, computed);
                }
            } else if (!computed) {
                computed = findRegexMatchesInChunk(query, ignoreCase ? "i" : "", raw).matches;
            }
            const match = computed.find(item => item.at >= from);
            return match ?? { at: -1, len: 0 };
        }
        if (pipeMatchers.length) {
            // The leftmost occurrence of any term (the first term on a tie, as a
            // regex alternation would), each with its own case policy. The next
            // search starts past THIS occurrence: advancing to the end of the line
            // counted "orange apple orange" once (audit 2026-12-03 F11). Lines are
            // still reported once each by the caller.
            let best: { at: number; len: number; value: string } | null = null;
            for (const pattern of pipeMatchers) {
                pattern.lastIndex = from;
                const m = pattern.exec(raw);
                if (m && (best === null || m.index < best.at)) best = { at: m.index, len: Math.max(1, m[0].length), value: m[0] };
            }
            return best ?? { at: -1, len: 0 };
        }
        if (!anyCase) {
            const idx = raw.indexOf(query, from);
            return idx !== -1 ? { at: idx, len: query.length, value: query } : { at: -1, len: 0 };
        }
        anyCase.lastIndex = from;
        const m = anyCase.exec(raw);
        return m ? { at: m.index, len: Math.max(1, m[0].length), value: m[0] } : { at: -1, len: 0 };
    };

    const byFile = new Map<string, typeof chunks>();
    for (const c of chunks) {
        const arr = byFile.get(c.path) || [];
        arr.push(c);
        byFile.set(c.path, arr);
    }

    // Chunks can overlap each other and the first file past the preview limit.
    // Subtract every physical line we actually list before adding the remainder.
    const remaining = new Map<string, Set<number>>();
    for (const [file, rows] of tally.lines) remaining.set(path.relative(root, file).replace(/\\/g, "/"), rows);

    const skippedFiles = readCoverage.skipped > 0 ? `${readCoverage.skipped} file(s) skipped: ${SKIP_WHY}` : "";
    // A grouped total is partial while the index warms, past the hit cap, or over skipped files.
    const capNote = truncated ? `stopped at ${GROUP_BY_HIT_CAP.toLocaleString("en-US")} hits: narrow the query or path` : "";
    const partialWhy = [capNote, skippedFiles].filter(Boolean).join("; ");
    const lines = [`## Semantic Fast Grep: "${query}"${useRegex ? " [regex]" : ""}${scopeSuffix}${ignoreCase ? " (any case)" : ""}\n${caseNote}` +
        (skippedFiles ? `${skippedFiles}.\n` : "")];
    let matchCount = 0;
    let totalOccurrenceCount = 0;
    let shownCount = 0;
    let coveredCount = 0;
    const overflow = new Map<string, number>();
    type GrepHit = { relPath: string; line: number; text: () => string; context?: LinePreview };
    const compactRows: CompactLine[] = [];
    const hitsByFile: Array<{ relPath: string; hits: GrepHit[]; occurrenceCount: number }> = [];
    // The symbols the listed lines are attributed to. The candidate chunks around a match overlap
    // (a class and its method), so counting them made "within M AST symbol(s)" exceed the matches.
    const symbolsHit = new Set<string>();
    // Lines of the project's text files have no symbol: those files are counted apart.
    const textFilesHit = new Set<string>();
    const valueGroups = new Map<string, { count: number; files: Set<string>; samples: string[] }>();

    const isMultiLine = query.includes("\n");
    let multiLineSnippet = "";
    if (isMultiLine) {
        const nlIdx = query.indexOf("\n");
        const preview = (nlIdx === -1 ? query : query.substring(0, nlIdx)).trim();
        multiLineSnippet = preview.length > 80 ? preview.substring(0, 80) + "..." : preview + "...";
    }

    // Production code first, then tests/scripts/docs, then the project's text files NREKI does not
    // index; alphabetical inside each group.
    const orderedFiles = [...byFile.entries()]
        .map(([file, fileChunks]) => ({
            fileChunks, relPath: path.relative(root, file).replace(/\\/g, "/"), textFile: fileChunks[0].text_file === true,
        }))
        .sort((a, b) =>
            Number(a.textFile) - Number(b.textFile) ||
            Number(isSecondaryPath(a.relPath)) - Number(isSecondaryPath(b.relPath)) ||
            a.relPath.localeCompare(b.relPath));

    const radius = groupBy ? 0 : params.context_lines ?? 0;
    let contextLeft = 80, omittedContext = false;
    const sources: ShownText[] = [];
    for (const { fileChunks, relPath } of orderedFiles) {
        const source = shownText(relPath, fileChunks[0].source ?? "");
        sources.push(source);

        // Sort chunks from most specific (innermost method/function) to broadest (enclosing class)
        // and prefer named symbols over top-level gap chunks so each line is reported once under
        // its most specific AST symbol.
        const sortedChunks = [...fileChunks].sort((a, b) => {
            const aNamed = a.symbol_name ? 0 : 1;
            const bNamed = b.symbol_name ? 0 : 1;
            if (aNamed !== bNamed) return aNamed - bNamed;
            return a.raw_code.length - b.raw_code.length;
        });

        const reportedLines = new Set<number>();
        const countedOccurrences = new Set<string>();
        let fileOccurrences = 0;
        const fileHits: GrepHit[] = [];

        for (const chunk of sortedChunks) {
            const symName = chunk.text_file ? "<text>" : chunk.symbol_name || "<top-level>";
            let match = nextMatch(chunk.raw_code, 0, chunk.regex_matches, chunk);
            let scanPos = match.at;
            if (scanPos === -1) continue;
            // Where the chunk is in its file's text, when the hit carries it.
            const inSource = chunk.source !== undefined && typeof chunk.start_index === "number" ? chunk.start_index : null;
            const shown = inSource === null ? shownText(relPath, chunk.raw_code) : source;
            if (shown !== source) sources.push(shown);

            // Off by default. Only named, ungrouped, indexed chunks have a useful span.
            // An LF terminating the chunk does not make the next line part of it.
            let range = "";
            if (params.symbol_ranges && !groupBy && chunk.symbol_name && !chunk.text_file) {
                let end = chunk.start_line;
                for (let at = chunk.raw_code.indexOf("\n"); at !== -1 && at + 1 < chunk.raw_code.length;
                    at = chunk.raw_code.indexOf("\n", at + 1)) end++;
                range = " [L" + chunk.start_line + "-L" + end + "]";
            }
            let currentLineOffset = 0;
            let currentLineStart = 0;
            let nextNl = chunk.raw_code.indexOf("\n");

            while (scanPos !== -1) {
                while (nextNl !== -1 && nextNl < scanPos) {
                    currentLineOffset++;
                    currentLineStart = nextNl + 1;
                    nextNl = chunk.raw_code.indexOf("\n", currentLineStart);
                }

                const exactLine = chunk.start_line + currentLineOffset;
                const colInLine = scanPos - currentLineStart;
                // AST chunks overlap. A nested chunk's line and column are
                // relative to that chunk, so they can identify one source hit
                // twice. Indexed hits carry their absolute source offset.
                const occKey = typeof chunk.start_index === "number"
                    ? String(chunk.start_index + scanPos)
                    : `${exactLine}:${colInLine}`;
                if (!countedOccurrences.has(occKey)) {
                    countedOccurrences.add(occKey);
                    totalOccurrenceCount++;
                    fileOccurrences++;
                    if (groupBy === "match" && match.value !== undefined) {
                        const valKey = shown.slice((inSource ?? 0) + scanPos, (inSource ?? 0) + scanPos + match.value.length);
                        let entry = valueGroups.get(valKey);
                        if (!entry) {
                            entry = { count: 0, files: new Set(), samples: [] };
                            valueGroups.set(valKey, entry);
                        }
                        entry.count++;
                        entry.files.add(relPath);
                        const loc = `${relPath}:L${exactLine}`;
                        if (entry.samples.length < 4 && !entry.samples.includes(loc)) {
                            entry.samples.push(loc);
                        }
                    }
                }

                if (!reportedLines.has(exactLine)) {
                    reportedLines.add(exactLine);
                    if (remaining.size) remaining.get(relPath)?.delete(exactLine);
                    matchCount++;
                    if (chunk.text_file) textFilesHit.add(relPath);
                    else symbolsHit.add(`${relPath}\u0000${symName}`);

                    if (compact) {
                        const at = (inSource ?? 0) + scanPos;
                        const nl = shown.text.indexOf("\n", at);
                        const original = shown.text.slice(shown.text.lastIndexOf("\n", at - 1) + 1, nl < 0 ? undefined : nl).replace(/\r$/, "");
                        const body = isMultiLine
                            ? "[match spans multiple lines] " + physicalLinePreview(shown, at, match.len).show()
                            : physicalLinePreview(shown, at, match.len).show();
                        compactRows.push({ relPath, line: exactLine, original, body: body + range,
                            name: chunk.text_file ? "" : shown.hideIn(chunk.symbol_name ?? "").replace(/[\r\n]/g, " ") });
                    }
                    if (isMultiLine) {
                        fileHits.push({
                            relPath, line: exactLine,
                            text: () => `${relPath} :: ${symName} (L${exactLine}) [match spans multiple lines]: ${multiLineSnippet}${range}`,
                        });
                    } else {
                        const own = chunk.raw_code.slice(currentLineStart, nextNl !== -1 ? nextNl : undefined);
                        const from = currentLineStart + own.length - own.trimStart().length;
                        // The whole physical line when the hit carries its file's text: a chunk
                        // that starts or ends mid-line used to cut a second declaration or a comment.
                        const context = inSource !== null
                            ? physicalLinePreview(shown, inSource + scanPos, match.len)
                            : preview(shown, from, from + Math.min(160, own.trim().length));
                        fileHits.push({
                            relPath, line: exactLine, context,
                            text: () => `${relPath} :: ${symName} (L${exactLine}): ${context.show()}${range}`,
                        });
                    }
                }

                match = nextMatch(chunk.raw_code, scanPos + match.len, chunk.regex_matches, chunk);
                scanPos = match.at;
            }
        }

        fileHits.sort((a, b) => a.line - b.line);
        if (radius && fileChunks[0].source !== undefined) {
            const window = addGrepContext(source, fileHits, radius, contextLeft);
            contextLeft = window.remaining;
            omittedContext ||= window.omitted;
        }
        if (fileHits.length > 0) {
            hitsByFile.push({ relPath, hits: fileHits, occurrenceCount: fileOccurrences });
        }
    }

    // While the index warms, a total covers only the files verified so far.
    const partialOver = warming
        ? `Partial (index warming), over ${warming.files.size}/${warming.total ?? "?"} files verified:`
        : "";
    if (groupBy === "count" || groupBy === "file") {
        const totals = `${totalOccurrenceCount} occurrence(s) on ${matchCount} line(s) across ${hitsByFile.length} file(s)`;
        const header =
            `## Semantic Fast Grep (${groupBy}): "${query}"${useRegex ? " [regex]" : ""}${scopeSuffix}\n` +
            (warming ? `${partialOver} ${totals}.\n`
                : capNote ? `Partial total: ${totals} (${partialWhy}).\n`
                : skippedFiles ? `Total over the files read: ${totals} (${skippedFiles}).\n`
                : `Exact total: ${totals} (complete).\n`);
        const fileLines = [...hitsByFile]
            .sort((a, b) => b.occurrenceCount - a.occurrenceCount || a.relPath.localeCompare(b.relPath))
            .slice(0, groupBy === "count" ? 30 : Math.max(100, explicitLimit ?? 100))
            .map(f => `  ${f.relPath}: ${f.occurrenceCount} occurrence(s) (${f.hits.length} line(s))`);
        const extra = hitsByFile.length > fileLines.length ? `\n  … +${hitsByFile.length - fileLines.length} more file(s)` : "";
        const outText = header + (groupBy === "count" && hitsByFile.length > 30 ? fileLines.join("\n") + extra : fileLines.join("\n") + extra);
        const tok = estimateTokens(outText);
        engine.logUsage?.("nreki_fast_grep", tok, tok, 0);
        return { content: [{ type: "text" as const, text: outText }] };
    }

    if (groupBy === "match") {
        const sortedValues = [...valueGroups.entries()]
            .sort((a, b) => b[1].count - a[1].count || a[0].localeCompare(b[0]));
        const cap = Math.max(100, explicitLimit ?? 100);
        const rows = sortedValues.slice(0, cap).map(([val, info]) =>
            `  ${JSON.stringify(val)} — ${info.count}× in ${info.files.size} file(s) (${info.samples.join(", ")}${info.files.size > info.samples.length ? ", …" : ""})`);
        const extra = sortedValues.length > rows.length ? `\n  … +${sortedValues.length - rows.length} more distinct value(s)` : "";
        const inventory = `${totalOccurrenceCount} occurrence(s), ${sortedValues.length} distinct value(s) across ${hitsByFile.length} file(s)`;
        const outText =
            `## Semantic Fast Grep (grouped by match): "${query}"${useRegex ? " [regex]" : ""}${scopeSuffix}\n` +
            (warming ? `${partialOver} ${inventory}.\n`
                : capNote ? `Partial inventory: ${inventory} (${partialWhy}).\n`
                : skippedFiles ? `Inventory over the files read: ${inventory} (${skippedFiles}).\n`
                : `Exact inventory: ${inventory} (complete).\n`) +
            rows.join("\n") + extra + (sources.some(source => source.hid) ? `\n${HIDDEN_NOTE}` : "");
        const tok = estimateTokens(outText);
        engine.logUsage?.("nreki_fast_grep", tok, tok, 0);
        return { content: [{ type: "text" as const, text: outText }] };
    }

    if (compact && !regexFailure) {
        // Sort within files, preserving production, secondary and text file order.
        const order = new Map(orderedFiles.map((file, i) => [file.relPath, i]));
        compactRows.sort((a, b) => (order.get(a.relPath) ?? 0) - (order.get(b.relPath) ?? 0) || a.line - b.line);
        if (radius) {
            const neighbours = hitsByFile.flatMap(file => file.hits);
            compactRows.forEach((row, i) => {
                const lines = neighbours[i].text().split("\n").filter(line => /^  L\d+ \| /.test(line));
                if (lines.length) row.body += "\n" + lines.join("\n");
            });
        }
        const extra: GrepCoordinate[] = [];
        for (const [relPath, numbers] of remaining) {
            for (const line of [...numbers].sort((a, b) => a - b)) extra.push({ relPath, line });
        }
        // Notes precede the first file. A coordinate list consumes all rows
        // until the next list, so trailing notes would look like file names.
        const notice = [caseNote.trim(), skippedFiles, sources.some(source => source.hid) ? HIDDEN_NOTE : "",
            omittedContext ? "Neighbouring lines capped at 80. Narrow the query or path for more." : ""]
            .filter(Boolean).map(note => "  [" + note + "]\n").join("");
        const answer = notice + compactGrep(compactRows, extra, Boolean(radius || params.symbol_ranges || isMultiLine), notice);
        const tokens = estimateTokens(answer);
        engine.logUsage?.("nreki_fast_grep", tokens, tokens, 0);
        return { content: [{ type: "text", text: answer }] };
    }

    // Shared page furniture (a header logo copied into every page) repeats one
    // line dozens of times: print it once with every location instead.
    const repeated = new Map<string, GrepHit[]>();
    for (const { hits } of hitsByFile) {
        for (const hit of hits) {
            if (!radius && hit.context?.raw) repeated.set(hit.context.raw, [...(repeated.get(hit.context.raw) ?? []), hit]);
        }
    }
    const printedGroups = new Set<string>();
    for (const { relPath, hits } of hitsByFile) {
        let hidden = 0;
        for (const hit of hits) {
            const { context } = hit, group = context && repeated.get(context.raw);
            if (!context || !group || group.length < FAST_GREP_GROUP_MIN) {
                if (shownCount >= maxLines) { hidden++; continue; }
                shownCount++;
                lines.push(hit.text());
                coveredCount++;
                continue;
            }
            if (printedGroups.has(context.raw)) continue;
            if (shownCount >= maxLines) { hidden++; continue; }
            shownCount++;
            printedGroups.add(context.raw);
            coveredCount += group.length;
            const files = new Map<string, number[]>();
            for (const h of group) files.set(h.relPath, [...(files.get(h.relPath) ?? []), h.line]);
            const where = [...files].slice(0, FAST_GREP_GROUP_FILES).map(([file, at]) => `${file} L${at.join(",")}`).join("; ");
            const moreFiles = files.size > FAST_GREP_GROUP_FILES ? `; +${files.size - FAST_GREP_GROUP_FILES} more files` : "";
            lines.push(`[${group.length}× same line] ${context.show()} — ${where}${moreFiles}`);
        }
        if (hidden > 0) overflow.set(relPath, hidden);
    }

    for (const [relPath, rows] of remaining) {
        if (!rows.size) continue;
        truncated = true;
        matchCount += rows.size;
        overflow.set(relPath, (overflow.get(relPath) ?? 0) + rows.size);
    }
    if (sources.some(source => source.hid)) lines.push(HIDDEN_NOTE);
    if (omittedContext) lines.push("[Neighbouring lines capped at 80. Narrow the query or path for more.]");
    const inTextFiles = textFilesHit.size > 0 ? ` and ${textFilesHit.size} text file(s)` : "";
    const summary = truncated || regexFailure ? "" : ` within ${symbolsHit.size} AST symbol(s)${inTextFiles}`;
    lines.splice(1, 0, `Found ${regexFailure ? "at least " : ""}${matchCount} match(es)${summary}.\n`);
    if (regexFailure) lines.push(`[Incomplete search: ${regexFailure}. Narrow the scope or simplify the pattern.]`);
    if (overflow.size > 0) {
        const hidden = matchCount - coveredCount;
        // A name per file would fill the answer in a large project. A small limit asks for a short one.
        const named = [...overflow].slice(0, Math.min(FAST_GREP_REST_FILES, Math.max(10, limit)));
        const unnamed = overflow.size > named.length ? `, +${overflow.size - named.length} more files` : "";
        const listed = named.map(([file, count]) => `${file} (${count})`).join(", ") + unnamed;
        const cap = truncated && shownCount < maxLines ? `Showing first ${chunks.length} chunks (limit=${limit})` : `Output capped at ${shownCount} lines`;
        lines.push(
            `\n[${cap}. ${hidden} more match(es) in: ${listed}. ` +
            `Pass limit (up to 500), group_by:"count"|"match", or refine query.]`,
        );
    } else if (truncated) {
        lines.push(`\n[Showing first ${chunks.length} chunks (limit=${limit}). Pass limit (up to 500), group_by:"count"|"match", or refine query.]`);
    }

    const finalText = lines.join("\n");
    const grepTok = estimateTokens(finalText);
    engine.logUsage?.("nreki_fast_grep", grepTok, grepTok, 0);

    return {
        content: [{ type: "text" as const, text: finalText }],
    };
}
