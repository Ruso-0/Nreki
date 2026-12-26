/**
 * context-pack.ts — `nreki_navigate action:"context"`: the code a task names, in one call.
 *
 * Where an agent's tokens go: every turn re-sends the whole conversation
 * (~20k tokens per request in the 2026-11-13 Codex A/B), and exploration
 * (map → grep → read → read…) is several turns. A turn saved is worth more
 * than any trimming of a tool's output. Given the task text, this returns,
 * within a token budget:
 *   1. every symbol the task names, verbatim, with path and line range;
 *   2. where the identifiers that are not symbols (fields, properties) occur,
 *      and, when the task names no symbol, the code that holds them;
 *   3. for every issue of the task that names no code, the best `search` hits
 *      (BM25, fused with the Voyage index when it is enabled), one search per
 *      issue, and a small file found that way shown whole; an issue with no
 *      hit is listed as such;
 *   4. per file, who imports it (what an API change can break);
 *   5. the short definitions (≤ 6 lines) of what the shown code imports.
 * `path` narrows the code found (1 to 3) to a folder or file of the project; who imports
 * that code and what it imports (4 and 5) are named wherever they are.
 *
 * 3 and 5 come from the pre-registered A/B of 2026-11-13 (tasks that name no
 * code): after `context` the agents still spent 2 turns reading — the third
 * issue of the task had no hit (4 hits went to the first two), and they read
 * whole the 20–40-line files of the hits and the helpers those import
 * (money.ts, clock.ts) before editing.
 */

import path from "path";
import type { ContextDependencies, McpToolResponse, NavigateParams } from "../router.js";
import type { ChunkRecord } from "../database.js";
import type { SearchProvenance, SearchResult } from "../engine-types.js";
import type { NrekiEngine } from "../engine.js";
import { estimateTokens } from "../utils/token-estimator.js";
import { focusExcerpts } from "../focus-excerpts.js";
import { isSecondaryPath } from "../utils/file-filter.js";
import { navigationScope, type NavigationScope } from "./navigation-scope.js";
import { readSource } from "../utils/read-source.js";
import { isSensitivePath, safePath } from "../utils/path-jail.js";
import { escapeRegExp, extractDependencies, isSensitiveSignature, redactSecrets } from "../utils/imports.js";
import { HIDDEN_NOTE, shownText } from "../utils/settings-secrets.js";
import { codeTokenize } from "../utils/code-tokenizer.js";
import { parseNavigationSource } from "../utils/navigation-parse-cache.js";
import { goPackageHolds, ImportQuery, jsDeclarationSite, jsImportBindings, pythonModuleHolds } from "../utils/import-origin.js";
import { expandSpanishContextQuery } from "../utils/spanish-query.js";
import { resolveVoyageConfig } from "../search/voyage.js";
import { formatSearchProvenance, MIN_RERANK_RELEVANCE } from "../engine/searcher.js";
import { indexedCssRules, linkedStylesheetRules, resolveWebSelectorDefs, webMentions } from "./context-web.js";
import { findWebSelectorReferences, formatWebHitLocation } from "../utils/web-graph.js";
import { qualifiedNames, visibleEngramsForFile, type VisibleEngram } from "../utils/engram-identity.js";
import type { DeliveredCode } from "../session-output.js";
import { boundedNavigation } from "./bounded-navigation.js";
import { namedExportContext } from "./context-export.js";
import { contextForTerms, listsIssues, searchTerms } from "./context-terms.js";

export { expandSpanishContextQuery } from "../utils/spanish-query.js";

/**
 * Default size of the package (estimated tokens), once per issue of the task, up to three.
 * It was 2000: more of the changed lines, at a price the agent's own grep and ranged Read do not have. On 59 issues of
 * other projects, with the prices of 20 recorded sessions, reaching all the code to change cost 90% more than without
 * NREKI; with 400, 29% more. Code the task names is seldom the wrong one, so it keeps more room.
 */
export const CONTEXT_DEFAULT_BUDGET = 400;
const CONTEXT_NAMED_BUDGET = 900;
const NAMED_TASK_CHARS = 1200;
const CONTEXT_MAX_BUDGET = 8000;
/**
 * A symbol longer than this is shown as its first line + a pointer.
 * On the same queries, 160 shows more of the changed lines in 20 and fewer in 3 for 19% more tokens; 240, in 32 and 6
 * for 32% more. Those tokens stay in the session, where they cost over twice as much as the reads they avoid.
 */
const VERBATIM_MAX_LINES = 80;
/** Shorter bodies cost less than a "same code as" pointer. */
const DUPLICATE_BODY_MIN_CHARS = 160;
/** Definitions kept per name (a name defined in more places is ambiguous). */
const DEFINITIONS_PER_NAME = 3;
/** Occurrences listed per identifier that is not a symbol. */
const OCCURRENCES_PER_NAME = 8;
/** Index lookups per call: a pasted log or long spec must not cost one query per word. */
const STRONG_LOOKUPS = 120;
const WEAK_LOOKUPS = 200;
/** A file search led to is shown whole up to this size: agents read it whole anyway. */
const WHOLE_FILE_LINES = 80;
const WHOLE_FILE_TOKENS = 900;
/**
 * Primary search files (an issue's #1 hit, its meeting file, or a module #1
 * imports) are shown whole up to 135 lines: in the 2026-11-25 v3 A/B/C, folding
 * a 117-line #1 service still triggered `compress` in 6/6 sessions (+1 turn).
 */
const PRIMARY_WHOLE_FILE_LINES = 135;
const PRIMARY_WHOLE_FILE_TOKENS = 1950;
/** Imported definitions shown under the code: short ones whole, longer called ones as a 1-line signature. */
const HELPER_MAX_LINES = 18;
const HELPERS_MAX = 15;
/** Focused interior window shown when search/occurrence lands inside a >80-line symbol. */
const LARGE_WINDOW_LINES = 28;
/** Parts of a task searched one by one, and the hits kept per part. */
const ISSUES_MAX = 6;
const HITS_PER_ISSUE = 3;
/**
 * A file that only a weaker search hit led to (not the top hit of its issue,
 * not where the hits meet, not imported by the top hit) is shown whole only up
 * to this size; above it, only the matched symbol.
 */
const SECONDARY_WHOLE_FILE_LINES = 24;
/** Minimum file size for a #1 hit to prune single-parent downstream wrapper hits. */
const CONCRETE_PRIMARY_MIN_LINES = 20;
/** A helper whose file this many project files import is boilerplate (fault, logger, assert): not inlined. */
const UBIQUITOUS_HELPER_IMPORTERS = 10;
/** Largest search/occurrence symbol whose guard runs are folded to fit VERBATIM_MAX_LINES. */
const FOLD_MAX_SOURCE_LINES = 240;

const schemaIntent = /\b(?:schemas?|types?|interfaces?|contracts?|columns?|fields?|properties|esquemas?|tipos?|contratos?|columnas?|campos?|propiedades)\b/i;
function bulkyType(kind: string, lines: number): boolean {
    return (kind === "type" || kind === "interface") && lines > VERBATIM_MAX_LINES;
}

export const CONTEXT_EDIT_HINT =
    "After batch_edit, follow [Validated]. In code mode, run outstanding checks and tests in the same cell. A rejected batch writes nothing.";

/** Words that say what to do with code, not which code: no search signal in them. */
const TASK_WORDS = new Set([
    "fix", "fixes", "fixed", "issue", "issues", "bug", "bugs", "problem", "problems", "task", "tasks", "src",
    "only", "inspect", "checker", "check", "should", "must", "need", "needs", "also", "please", "code", "change",
    "keep", "rest", "workspace", "follow", "verify", "don", "not", "does", "two", "three", "four", "five",
    "resuelve", "resolver", "incidencia", "incidencias", "corrige", "corregir", "arregla", "arreglar", "modifica",
    "modificar", "solo", "debe", "deben", "dos", "tres", "cuatro", "cinco", "código", "archivo", "archivos",
    "cambia", "cambies", "conserva", "resto", "sigue", "ejecuta", "verifica", "prueba", "pruebas", "leas",
    "preserve", "preserving", "conservar", "conservando", "mantener", "manteniendo",
]);

/**
 * "Do not read the checker", "No leas el checker", "Nunca toques…": an
 * instruction, not an issue. Spanish verbs are listed: "no" + any word ending
 * in -as/-es also dropped issues such as "No todas las facturas…".
 */
const NEGATIVE_IMPERATIVE = new RegExp(
    "^(?:do\\s+not|don['’]t|never|nunca|jam[aá]s|no\\s+(?:" +
    "leas?|lean|modifiques?|modifiquen|toques?|toquen|cambies?|cambien|uses?|usen|ejecutes?|ejecuten|" +
    "abras?|abran|inspecciones?|inspeccionen|busques?|busquen|edites?|editen|borres?|borren|elimines?|eliminen|" +
    "delegues?|deleguen|instales?|instalen|accedas?|accedan|consultes?|consulten|mires?|miren))(?=[\\s,.;:]|$)",
    "iu",
);

/** Words that are symbol names in many codebases and plain words in a task. */
const GENERIC_WORDS = new Set([
    "the", "and", "for", "with", "from", "that", "this", "into", "when", "then", "else", "true", "false", "null",
    "value", "values", "data", "item", "items", "list", "name", "names", "type", "types", "index", "key", "keys",
    "result", "results", "error", "errors", "file", "files", "path", "test", "tests", "main", "run", "get", "set",
    "init", "start", "stop", "new", "add", "update", "delete", "remove", "create", "read", "write", "load", "save",
    "user", "users", "config", "options", "state", "string", "number", "boolean", "object", "array", "function",
    "class", "default", "export", "import", "return", "async", "await", "const", "let", "var", "use", "make",
    "para", "que", "los", "las", "con", "por", "una", "uno", "del", "como", "sus", "sin", "cuando", "tests",
]);

interface Picked {
    chunk: ChunkRecord;
    issue?: string;
    /** Why it is in the package (the identifier it matched, or "search"). */
    via: string;
    /** Higher = more relevant: identifiers the task wrote like code beat plain words. */
    rank: number;
    /** Insertion index so search hits preserve relevance order instead of sorting alphabetically. */
    orderIdx: number;
}

/**
 * Identifiers in the task: code-shaped ones are strong, plain words are weak.
 * `capitalized` lists the strong ones that are only a capitalized word
 * ("Station", "Fix", "Percentiles"): a type name, or the first word of a
 * sentence. They are looked up, but never stand for the code of an issue. In
 * the third Codex holdout "Station settings …" matched the `Station` type and
 * no issue was searched: 0 of 3 files, then 5 and 7 reads.
 */
export function extractTaskIdentifiers(rawTask: string): { strong: string[]; weak: string[]; pathHints: string[]; capitalized: string[] } {
    // "Configuración" was cut at the accent into "Configuraci" + "n".
    const task = webMentions(rawTask).rest.normalize("NFD").replace(/\p{M}/gu, "");
    const strong = new Set<string>();
    const weak = new Set<string>();
    const capitalized = new Set<string>();
    // `inBackticks`, call-like `name(` and `Class.method` are written as code.
    for (const m of task.matchAll(/`([^`\n]{1,80})`/g)) {
        for (const w of m[1].match(/[A-Za-z_$][\w$]*/g) ?? []) if (w.length >= 3) strong.add(w);
    }
    for (const m of task.matchAll(/([A-Za-z_$][\w$]*)\s*\(/g)) if (m[1].length >= 3) strong.add(m[1]);
    for (const m of task.matchAll(/\b[A-Z][\w$]*(?:\.|::|#|->)[A-Za-z_$][\w$]*/g)) {
        for (const w of m[0].split(/\.|::|#|->/)) if (w.length >= 3) strong.add(w);
    }
    for (const w of task.match(/[A-Za-z_$][\w$]*/g) ?? []) {
        if (w.length < 3 || strong.has(w)) continue;
        // camelCase, PascalCase with an inner capital, snake_case, digits, $: written as code.
        if (/[a-z][A-Z]/.test(w) || /^[A-Z][a-z0-9]+[A-Z]/.test(w) || /_/.test(w) || /\d/.test(w) || w.includes("$")) {
            strong.add(w);
        } else if (/^[A-Z][a-z0-9]+$/.test(w)) {
            strong.add(w);
            capitalized.add(w);
        } else if (!GENERIC_WORDS.has(w.toLowerCase()) && !TASK_WORDS.has(w.toLowerCase())) {
            weak.add(w);
        }
    }
    const pathHints = [...new Set((task.match(/(?:[.#])?[\w.-]*[/\\-][\w./\\-]*/g) ?? [])
        .filter(h => !h.startsWith("#") && !/^\.[A-Za-z_-][\w-]*$/.test(h))
        .map(h => h.replace(/\\/g, "/").replace(/^[./]+|[./]+$/g, "").toLowerCase())
        .filter(h => h.length >= 3))];
    return { strong: [...strong], weak: [...weak], pathHints, capitalized: [...capitalized] };
}

/**
 * The issues of a task that lists several, each with at least 3 words that can
 * point at code. The coarsest split that gives two or more wins: list items
 * (`1.`, `-`), else lines, else sentences, else `;` — so an item is not cut at
 * its own `;`, nor a sentence (a paragraph with one issue per sentence and a
 * `;` inside one was cut in two). Instructions are not issues: parts with no
 * words that point at code, and negative imperatives ("Do not read …"). One part: [].
 */
export function splitTaskIssues(task: string): string[] {
    const contentWords = (part: string): number => (part.match(/[\p{L}_$][\p{L}\p{N}_$]*/gu) ?? [])
        .filter(w => w.length >= 3 && !GENERIC_WORDS.has(w.toLowerCase()) && !TASK_WORDS.has(w.toLowerCase())).length;
    const keep = (parts: string[]): string[] => parts
        .map(p => p.replace(/^\s*(?:\d+[.)]|[-*•])\s*/, "").trim())
        .filter(p => contentWords(p) >= 3 && !NEGATIVE_IMPERATIVE.test(p));
    const lines = task.split(/\r?\n/);
    const items = lines.filter(l => /^\s*(?:\d+[.)]|[-*•])\s+/.test(l));
    for (const parts of [items, lines, task.split(/(?<=[.!?])\s+/)]) {
        const issues = keep(parts);
        if (issues.length >= 2) return issues.slice(0, ISSUES_MAX);
    }
    // A delimited list of short topics can include two-word fragments. Preserve the
    // existing semicolon split for longer prose or lists containing negative instructions.
    const prose = task.trim().replace(/[.]$/, "");
    const label = /^(?:issues|bugs|topics|incidencias|problemas|temas)\s*:\s*/iu.exec(prose);
    const delimiter = prose.includes(";") ? ";" : ",";
    const topics = prose.slice(label?.[0].length ?? 0).split(delimiter).map(p => p.trim());
    const clauses = delimiter === ";" ? keep(topics) : [];
    const fallback = clauses.length >= 2 ? clauses.slice(0, ISSUES_MAX) : [];
    if (topics.length < (label || delimiter === ";" ? 2 : 3) || topics.length > ISSUES_MAX) return fallback;
    const proseStart = /^(?:if|when|then|while|because|unless|although|after|before|including|and|or|copy|compare|list|show|use|the|si|cuando|entonces|porque|mientras|incluyendo|compara|copia|usa|y|o)\b/iu;
    const isTopic = (p: string): boolean => /^[\p{L}\p{N}_$ /-]+$/u.test(p) && p.split(/\s+/).length <= 14 && contentWords(p) <= 8
        && contentWords(p) >= 2 && !proseStart.test(p) && !NEGATIVE_IMPERATIVE.test(p);
    if (!topics.every(isTopic)) return fallback;
    // Variants of one field ("home address, billing address, shipping address") stay together.
    const heads = new Set(topics.map(p => p.split(/\s+/).at(-1)?.toLowerCase()));
    return label || heads.size > 1 ? topics : fallback;
}

/**
 * Search hits for the task, best first; for a task with several issues, the
 * top hit of every issue before the second hit of any (one search for the
 * whole task gave all its hits to the first two issues). After each issue's
 * hits, the file where they meet (see meetingFile).
 */
async function searchTask(
    engine: NrekiEngine, root: string, issues: string[], scope: Scope, allowRerank: boolean, modes: Set<string>,
    fullTask?: string,
): Promise<{
    hits: Array<ChunkRecord & { issue?: string }>;
    files: Set<string>;
    empty: string[];
    primary: Set<string>;
    epicenters: Set<string>;
}> {
    // Up to 3 issues fit within Voyage's 3-RPM free-tier window per call;
    // 4+ issues run unreranked per-issue and fuse via one combined rerank pass below.
    const perIssueRerank = allowRerank && issues.length <= 3;
    const unrerankedReason = !allowRerank
        ? "disabled"
        : issues.length > 3
            ? `${issues.length} sub-issues`
            : undefined;
    // Apply the scope to both retrieval pools before either top-k cut.
    const retrievals: SearchProvenance[] = [];
    const find = async (query: string, k: number): Promise<SearchResult[]> => {
        // Dense embeddings already understand Spanish; keep their input unchanged.
        const searchQuery = resolveVoyageConfig() ? query : expandSpanishContextQuery(query);
        const found = perIssueRerank && searchQuery === query && !scope
            ? await engine.search(query, k)
            : await engine.search(searchQuery, k, {
                acceptsPath: scope ?? undefined,
                phrase: query,
                rerank: perIssueRerank,
                ...(unrerankedReason && !perIssueRerank ? { unrerankedReason } : {}),
            });
        retrievals.push(engine.getLastSearchProvenance?.(found) ?? { mode: "bm25" });
        const hits = (scope ? found.filter(r => scope(r.path)) : found).slice(0, k);
        // Keep the provider's order within each group. A large structural declaration
        // often shares the words of a behavior issue without implementing that behavior.
        if (!schemaIntent.test(query) && hits.some(r => r.nodeType === "func" || r.nodeType === "method")) {
            const structural = (r: SearchResult) => Number(bulkyType(r.nodeType, r.endLine - r.startLine + 1));
            hits.sort((a, b) => structural(a) - structural(b));
        }
        return hits;
    };
    const primary = new Set<string>();
    const epicenters = new Set<string>();
    if (issues.length === 1) {
        const all = await find(issues[0], 6);
        if (retrievals[0].mode.startsWith("bm25") && !schemaIntent.test(issues[0])) {
            prioritizeNamedImplementation(issues[0], all);
        }
        modes.add(formatSearchProvenance(retrievals[0]));
        const refined = await refineIssueHits(engine, root, all.slice(0, 5), scope);
        for (const p of refined.primaryRels) primary.add(p);
        for (const e of refined.epicenterRels) epicenters.add(e);
        const hits = refined.kept.slice(0, 4).map(fromSearch);
        if (refined.meeting) {
            hits.push(refined.meeting);
            primary.add(relOf(root, refined.meeting.path));
            epicenters.add(relOf(root, refined.meeting.path));
        }
        return { hits, files: new Set(all.map(r => r.path)), empty: all.length === 0 ? issues : [], primary, epicenters };
    }
    const lists: SearchResult[][] = [];
    for (const issue of issues) lists.push(await find(issue, 4)); // sequential: Voyage rate limits
    let reportedModes = retrievals;
    if (allowRerank && !perIssueRerank && fullTask && typeof engine.rerankCandidates === "function") {
        const byId = new Map<number, ChunkRecord>();
        for (const r of lists.flat()) {
            if (r.chunkId !== undefined && !byId.has(r.chunkId)) {
                byId.set(r.chunkId, fromSearch(r));
            }
        }
        const combined = await engine.rerankCandidates(fullTask, [...byId.values()], retrievals);
        if (combined) reportedModes = combined.modes;
        const scores = combined?.scores;
        if (scores) {
            const score = (r: SearchResult) => r.chunkId === undefined ? undefined : scores.get(r.chunkId);
            for (let i = 0; i < lists.length; i++) {
                lists[i] = lists[i]
                    .filter(r => (score(r) ?? 1) >= MIN_RERANK_RELEVANCE)
                    .sort((a, b) => (score(b) ?? 0) - (score(a) ?? 0));
            }
        }
    }
    for (const mode of reportedModes) modes.add(formatSearchProvenance(mode));
    const refinedLists: Array<Awaited<ReturnType<typeof refineIssueHits>>> = [];
    for (const list of lists) {
        const ref = await refineIssueHits(engine, root, list, scope);
        for (const p of ref.primaryRels) primary.add(p);
        for (const e of ref.epicenterRels) epicenters.add(e);
        refinedLists.push(ref);
    }
    const hits: Array<ChunkRecord & { issue?: string }> = [];
    for (let rank = 0; rank < HITS_PER_ISSUE; rank++) {
        for (const [i, ref] of refinedLists.entries()) {
            if (ref.kept[rank]) hits.push({ ...fromSearch(ref.kept[rank]), issue: issues[i] });
        }
    }
    for (const ref of refinedLists) {
        if (ref.meeting) {
            hits.push(ref.meeting);
            primary.add(relOf(root, ref.meeting.path));
            epicenters.add(relOf(root, ref.meeting.path));
        }
    }
    return {
        hits,
        files: new Set(lists.flat().map(r => r.path)),
        empty: issues.filter((_, i) => lists[i].length === 0),
        primary,
        epicenters,
    };
}

/** `path` passed to context: only code under it is shown (agents pass path:"src"). Takes absolute paths. */
type Scope = ((file: string) => boolean) | null;

/** Files explicitly forbidden by a negative imperative in the prompt ("Do not read verify.mjs", "No leas verify.mjs"). */
function extractForbiddenFiles(task: string): Set<string> {
    const out = new Set<string>();
    for (const clause of task.split(/(?<=[.!?;\n])\s+/)) {
        const trimmed = clause.trim().replace(/^\s*(?:\d+[.)]|[-*•])\s*/, "");
        if (!NEGATIVE_IMPERATIVE.test(trimmed)) continue;
        // Any extension: only a file of exactly that name is left out.
        for (const m of trimmed.matchAll(/`?([\w./\\-]+\.[a-z][a-z\d]{0,9})(?![\w])`?/gi)) {
            const norm = m[1].replace(/\\/g, "/").replace(/^[./]+/, "").toLowerCase();
            if (norm) {
                out.add(norm);
                out.add(path.posix.basename(norm));
            }
        }
    }
    return out;
}

/**
 * Extract a compact interior window around query-matching lines inside a >80-line symbol.
 * `shown` lines are already in the answer (a function nested in the symbol, given whole):
 * the window looks elsewhere instead of repeating them. `size` is its length in lines.
 */
function focusedLargeSymbolWindow(
    rawCode: string,
    startLine: number,
    name: string,
    queryTerms: ReadonlySet<string>,
    spread: boolean,
    shown: (line: number) => boolean,
    size = LARGE_WINDOW_LINES,
): { body: string; matchedSlice: string | null; ranges?: Array<{ start: number; body: string }> } {
    const lines = rawCode.replace(/\r\n/g, "\n").split("\n");
    const fallback = `${lines[0]}\n// … ${lines.length} lines: compress focus:"${name}"`;
    if (lines.length <= 2 || queryTerms.size === 0) return { body: fallback, matchedSlice: null };

    const terms = [...queryTerms];
    const lineScores = new Int32Array(lines.length);
    let anyMatch = false;
    for (let i = 1; i < lines.length; i++) {
        if (shown(startLine + i)) continue;
        const lower = lines[i].toLowerCase();
        let score = 0;
        for (const t of terms) {
            if (lower.includes(t)) score++;
        }
        lineScores[i] = score;
        if (score > 0) anyMatch = true;
    }
    if (!anyMatch) return { body: fallback, matchedSlice: null };

    // A dense cluster in a large function can hide a second, distant operation.
    // Reserve at most 33 source lines for disjoint matches, favoring distinguishing terms.
    if (spread && lines.length > FOLD_MAX_SOURCE_LINES && terms.length > 1 && terms.length <= 32) {
        const frequencies = terms.map(() => 0);
        const candidates: Array<{ row: number; matched: number[]; score: number }> = [];
        for (let row = 1; row < lines.length; row++) {
            if (!lineScores[row]) continue;
            const lower = lines[row].toLowerCase();
            const matched = terms.flatMap((term, i) => lower.includes(term) ? [i] : []);
            for (const i of matched) frequencies[i]++;
            candidates.push({ row, matched, score: 0 });
        }
        const weights = frequencies.map(n => Math.log1p(lines.length / Math.max(1, n)));
        for (const hit of candidates) hit.score = hit.matched.reduce((sum, i) => sum + weights[i], 0);
        candidates.sort((a, b) => b.score - a.score || a.row - b.row);
        const peaks: number[] = [];
        for (const { row } of candidates) {
            if (peaks.every(p => Math.abs(p - row) > 10)) peaks.push(row);
            if (peaks.length === 3) break;
        }
        if (peaks.length >= 2 && Math.max(...peaks) - Math.min(...peaks) >= LARGE_WINDOW_LINES) {
            const ranges = peaks.sort((a, b) => a - b).map(row => {
                let first = row, last = row;
                while (first > Math.max(1, row - 5) && !shown(startLine + first - 1)) first--;
                while (last < Math.min(lines.length - 1, row + 5) && !shown(startLine + last + 1)) last++;
                return { start: startLine + first, end: startLine + last, body: lines.slice(first, last + 1).join("\n") };
            });
            const excerpts = ranges.map(r => `${name} L${r.start}-L${r.end}\n${r.body}`).join("\n");
            return { body: `${lines[0]}\n// source excerpts; full body: compress focus:"${name}"\n${excerpts}`,
                matchedSlice: ranges.map(r => r.body).join("\n"), ranges };
        }
    }

    // The window stays inside one run of lines not shown yet: without any, the whole symbol.
    let clusterStart = 1, runFirst = 1, runLast = lines.length - 1, bestSum = 0;
    for (let first = 1; first < lines.length; first++) {
        if (shown(startLine + first)) continue;
        let last = first;
        while (last + 1 < lines.length && !shown(startLine + last + 1)) last++;
        let running = 0;
        for (let i = first; i <= last; i++) {
            running += lineScores[i];
            if (i - size >= first) running -= lineScores[i - size];
            if (running > bestSum) {
                bestSum = running;
                clusterStart = Math.max(first, i - size + 1);
                runFirst = first;
                runLast = last;
            }
        }
        first = last;
    }
    const winLen = Math.min(size, runLast - runFirst + 1);
    const clusterEnd = Math.min(runLast, clusterStart + winLen - 1);
    let mFirst = clusterStart;
    let mLast = clusterStart;
    let seenMatch = false;
    for (let i = clusterStart; i <= clusterEnd; i++) {
        if (lineScores[i] > 0) {
            if (!seenMatch) { mFirst = i; seenMatch = true; }
            mLast = i;
        }
    }
    const matchSpan = Math.min(winLen, mLast - mFirst + 1);
    const lead = Math.floor((winLen - matchSpan) * 0.35);
    const bestStart = Math.max(runFirst, Math.min(runLast - winLen + 1, mFirst - lead));
    const winEnd = Math.min(runLast, bestStart + winLen - 1);
    const slice = lines.slice(bestStart, winEnd + 1).join("\n");
    const fileStart = startLine + bestStart;
    const fileEnd = startLine + winEnd;
    return {
        body: `${lines[0]}\n// … L${fileStart}-L${fileEnd} (matched window of ${lines.length}L; mode:"patch" works directly on visible lines, or full body: compress focus:"${name}")\n${slice}`,
        matchedSlice: slice, ranges: [{ start: fileStart, body: slice }],
    };
}

/** Repeated paths can pay for a source line from each file a named definition missed. */
function occurrenceLocations(word: string, hits: Array<{ file: string; line: number; source: string }>, showSource: boolean): string {
    const suffix = hits.length >= OCCURRENCES_PER_NAME ? ", …" : "";
    const format = (locations: string) => `${word} at: ${locations}${suffix}`;
    const plain = format(hits.map(h => `${h.file}:L${h.line}`).join(", "));
    if (!showSource || hits.length < 2) return plain;

    const files = new Map<string, typeof hits>();
    for (const hit of hits) {
        const group = files.get(hit.file);
        if (group) group.push(hit);
        else files.set(hit.file, [hit]);
    }
    if (files.size === hits.length) return plain;
    const groups = [...files.values()];
    const rows = groups.map(group => `${group[0].file}:${group.map(h => `L${h.line}`).join(",")}`);
    const budget = estimateTokens(plain);
    for (const [i, group] of groups.entries()) {
        const { line, source } = group[0];
        if (source.length > 160) continue;
        const location = rows[i];
        rows[i] += ` (L${line}: ${source})`;
        if (estimateTokens(format(rows.join("; "))) > budget) rows[i] = location;
    }
    return format(rows.join("; "));
}

/** A call that only validates: requireX(…), assertX(…), invariant(…), ensureX(…), checkX(…). */
const GUARD_CALL = /^(?:(?:require|assert|invariant|ensure|check)[A-Z_]\w*|assert|invariant)\s*\(/;

/**
 * Index of the last line of the statement starting at `from` (brackets
 * balanced, strings and line comments skipped), or -1 past `maxLines`.
 */
function statementEnd(lines: string[], from: number, maxLines = 40): number {
    let depth = 0;
    let quote = "";
    for (let i = from; i < lines.length && i < from + maxLines; i++) {
        const line = lines[i];
        let code = "";
        for (let k = 0; k < line.length; k++) {
            const ch = line[k];
            if (quote) {
                if (ch === "\\") { k++; continue; }
                if (ch === quote) quote = "";
                continue;
            }
            if (ch === "/" && line[k + 1] === "/") break;
            if (ch === "'" || ch === "\"" || ch === "`") { quote = ch; code += ch; continue; }
            if (ch === "(" || ch === "[" || ch === "{") depth++;
            else if (ch === ")" || ch === "]" || ch === "}") depth--;
            code += ch;
        }
        if (quote === "'" || quote === "\"") quote = ""; // an unterminated plain string does not span lines
        if (depth <= 0 && !quote && /[;)}]\s*$/.test(code.trimEnd())) return i;
    }
    return -1;
}

/** Last line of the guard statement starting at `from` (a validating call, or an `if` whose body only throws/validates), or -1. */
function guardStatementEnd(lines: string[], from: number): number {
    const t = lines[from].trim();
    if (GUARD_CALL.test(t)) return statementEnd(lines, from);
    if (!/^if\s*\(/.test(t)) return -1;
    const end = statementEnd(lines, from);
    if (end < 0 || /^else\b/.test(lines[end + 1]?.trim() ?? "")) return -1;
    if (end === from) {
        // `if (cond) throw …;` / `if (cond) requireX(…);` on one line.
        return /\)\s*(?:throw\b|(?:require|assert|invariant|ensure|check)[A-Z_]?\w*\s*\()/.test(t) && !/\{/.test(t) ? end : -1;
    }
    if (!/\{\s*$/.test(t) || lines[end].trim() !== "}") return -1;
    let j = from + 1;
    let statements = 0;
    while (j < end) {
        const body = lines[j].trim();
        if (body === "") { j++; continue; }
        const e = body.startsWith("throw ") || body.startsWith("throw(") ? statementEnd(lines, j) : GUARD_CALL.test(body) ? statementEnd(lines, j) : -1;
        if (e < 0 || e >= end) return -1;
        statements++;
        j = e + 1;
    }
    return statements > 0 ? end : -1;
}

/**
 * A >80-line symbol with its runs of guard statements (≥ 3 statements or ≥ 4
 * lines of requireX/assertX/`if (…) throw`) folded into one marked line each,
 * when that brings it to VERBATIM_MAX_LINES; else null. In the 2026-11-25
 * Codex A/B/C every NREKI session ran a `compress` on a 105-line function
 * whose lines 19–67 were preconditions and whose bug sat at line 85.
 */
export function foldGuardStatements(rawCode: string, startLine: number, name: string): string | null {
    const lines = rawCode.replace(/\r\n/g, "\n").split("\n");
    const out: string[] = [];
    let folded = false;
    let i = 0;
    while (i < lines.length) {
        let end = i > 0 ? guardStatementEnd(lines, i) : -1;
        if (end < 0) { out.push(lines[i]); i++; continue; }
        const runStart = i;
        let count = 0;
        let lastEnd = end;
        let j = i;
        while (j < lines.length) {
            if (lines[j].trim() === "") {
                let k = j;
                while (k < lines.length && lines[k].trim() === "") k++;
                if (k >= lines.length || guardStatementEnd(lines, k) < 0) break;
                j = k;
                continue;
            }
            end = guardStatementEnd(lines, j);
            if (end < 0) break;
            count++;
            lastEnd = end;
            j = end + 1;
        }
        const span = lastEnd - runStart + 1;
        if (count >= 3 || span >= 4) {
            const indent = /^\s*/.exec(lines[runStart])?.[0] ?? "";
            out.push(`${indent}// L${startLine + runStart}-L${startLine + lastEnd}: ${span} validation/guard lines omitted (full body: compress focus:"${name}")`);
            folded = true;
        } else {
            out.push(...lines.slice(runStart, lastEnd + 1));
        }
        i = lastEnd + 1;
    }
    return folded && out.length <= VERBATIM_MAX_LINES ? out.join("\n") : null;
}

/** A compound name can identify the implementation more precisely than prose in a caller.
 * Keep the leading file unless its close runner-up matches the entire compound name. */
function prioritizeNamedImplementation(query: string, hits: SearchResult[]): void {
    if (hits.length < 2) return;
    const terms = new Set(codeTokenize(query.normalize("NFD").replace(/\p{M}/gu, ""))
        .filter(t => t.length >= 4 && !GENERIC_WORDS.has(t) && !TASK_WORDS.has(t)));
    if (terms.size < 2) return;
    const head = hits[0];
    const names = hits.map(hit => [...new Set(codeTokenize((hit.symbolName ?? "").normalize("NFD").replace(/\p{M}/gu, "")))]);
    const overlap = names.map(words => words.filter(word => terms.has(word)).length);
    let best = 0;
    for (let i = 1; i < hits.length; i++) {
        const hit = hits[i];
        if (hit.nodeType !== "func" && hit.nodeType !== "method") continue;
        if (overlap[i] < 2 || overlap[i] <= overlap[best]) continue;
        if (hit.path !== head.path) {
            if (i !== 1 || hit.score < head.score * 0.9 || overlap[i] !== names[i].length) continue;
            if (hits.some(other => other.path === head.path && other.symbolName === hit.symbolName)) continue;
        }
        best = i;
    }
    if (best > 0) hits.unshift(hits.splice(best, 1)[0]);
}

/**
 * Topology pass over an issue's search hits:
 *  1. Modules imported by the #1 hit (`coveredByTop`) are promoted to `primary`
 *     so core domain helpers (e.g. local-calendar.ts) are shown whole instead
 *     of being truncated as weak rank-2/3 noise.
 *  2. When #1 is a concrete implementation (≥20L, non-type), lower-ranked hits
 *     that merely import #1 without bridging any hit outside `coveredByTop` are
 *     pruned (their paths already appear in `#1`'s `imported by` header).
 *  3. Finds a `meetingFile` when an issue's hits are disjoint leaves (e.g.
 *     rates.ts + days.ts -> late-fee.ts), ignoring adapters whose imported hits
 *     are already united by #1.
 */
async function refineIssueHits(
    engine: NrekiEngine,
    root: string,
    list: SearchResult[],
    scope: Scope,
): Promise<{ kept: SearchResult[]; primaryRels: string[]; epicenterRels: string[]; meeting: ChunkRecord | null }> {
    if (list.length === 0) return { kept: [], primaryRels: [], epicenterRels: [], meeting: null };
    const top = list[0];
    const topRel = relOf(root, top.path);
    const hitRels = [...new Set(list.map(r => relOf(root, r.path)))];
    const importersByHit = new Map<string, Set<string>>();
    const importedHitsOf = new Map<string, string[]>();
    for (const rel of hitRels) {
        let deps: string[] = [];
        try { deps = await engine.findDependents(rel); } catch { deps = []; }
        const normSet = new Set(deps.map(d => d.replace(/\\/g, "/")));
        importersByHit.set(rel, normSet);
        for (const imp of normSet) {
            const arr = importedHitsOf.get(imp) ?? [];
            arr.push(rel);
            importedHitsOf.set(imp, arr);
        }
    }

    const fileLines = (rel: string): number => readFileText(root, rel)?.trimEnd().split("\n").length ?? 0;
    const isConcrete = (r: SearchResult, rel: string): boolean =>
        r.nodeType !== "interface" && r.nodeType !== "type" && fileLines(rel) >= CONCRETE_PRIMARY_MIN_LINES;

    // When #1 is a small leaf helper (e.g. 12L unit-share.ts) and #2 in `list` is
    // the concrete service importing it (e.g. 117L reconcile-return.ts), treat that
    // service as the issue's concrete anchor as well.
    let anchorRel = topRel;
    let anchorConcrete = isConcrete(top, topRel);
    if (!anchorConcrete) {
        const topDeps = importersByHit.get(topRel);
        const caller = list.slice(1).find(r => {
            const rel = relOf(root, r.path);
            return topDeps?.has(rel) && isConcrete(r, rel);
        });
        if (caller) {
            anchorRel = relOf(root, caller.path);
            anchorConcrete = true;
        }
    }

    const epicenterRels = new Set<string>([topRel, anchorRel]);
    const coveredByAnchor = new Set<string>([topRel, anchorRel]);
    for (const rel of hitRels) {
        if (importersByHit.get(rel)?.has(anchorRel)) coveredByAnchor.add(rel);
    }
    const primaryRels = [...coveredByAnchor];

    const anchorImporters = importersByHit.get(anchorRel) ?? new Set<string>();
    const kept = list.filter((r, idx) => {
        if (idx === 0) return true;
        const rRel = relOf(root, r.path);
        if (rRel === topRel || rRel === anchorRel) return true;
        if (anchorConcrete && anchorImporters.has(rRel)) {
            const imports = importedHitsOf.get(rRel) ?? [];
            if (imports.every(h => coveredByAnchor.has(h))) return false;
        }
        return true;
    });

    let meeting: ChunkRecord | null = null;
    if (hitRels.length >= 2) {
        const ranked = [...importedHitsOf.entries()]
            .filter(([rel, hits]) =>
                hits.length >= 2
                && !hits.every(h => coveredByAnchor.has(h))
                && !isSecondaryPath(rel)
                && (!scope || scope(path.resolve(root, rel))),
            )
            .sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]));
        for (const [rel] of ranked) {
            const text = readFileText(root, rel);
            if (text === null) continue;
            const body = text.trimEnd();
            const lines = body.split("\n");
            if (lines.length > WHOLE_FILE_LINES || estimateTokens(body) > WHOLE_FILE_TOKENS) continue;
            const logic = lines.filter(l => l.trim() && !/^\s*(?:import\b|export\s+(?:\*|\{[^}]*\})\s+from\b|\/\/|\/\*|\*|#)/.test(l));
            if (logic.length === 0) continue;
            const hit = kept.find(r => relOf(root, r.path) === rel) ?? list.find(r => relOf(root, r.path) === rel);
            meeting = hit ? fromSearch(hit) : {
                id: 0, path: path.resolve(root, rel), shorthand: "", raw_code: body, node_type: "file",
                start_line: 1, end_line: lines.length, start_index: 0, end_index: 0, symbol_name: "",
            };
            break;
        }
    }
    return { kept, primaryRels, epicenterRels: [...epicenterRels], meeting };
}

const fromSearch = (r: SearchResult): ChunkRecord => ({
    id: r.chunkId ?? 0, path: r.path, shorthand: r.shorthand, raw_code: r.rawCode, node_type: r.nodeType,
    start_line: r.startLine, end_line: r.endLine, start_index: 0, end_index: 0,
    symbol_name: r.symbolName ?? "", qualified_name: r.qualifiedName ?? "",
});

/** The file's text, LF, when it is inside the project, not a secrets path, and readable. */
function readFileText(root: string, file: string, normalize = true): string | null {
    try {
        const abs = safePath(root, file);
        if (isSensitivePath(abs)) return null;
        const source = readSource(abs);
        return normalize ? source.replace(/\r\n/g, "\n") : source;
    } catch {
        return null;
    }
}

/**
 * `prev` in its file's current version, or undefined when no chunk is certainly it
 * (renamed, removed, ambiguous). A same-named method of another class never matches.
 */
function currentChunk(
    prev: ChunkRecord, before: readonly ChunkRecord[], after: readonly ChunkRecord[], used: ReadonlySet<number>,
): ChunkRecord | undefined {
    if (prev.qualified_name) {
        const now = after.filter(c => c.qualified_name === prev.qualified_name);
        const then = before.filter(c => c.qualified_name === prev.qualified_name);
        let match: ChunkRecord | undefined;
        if (now.length === 1 && then.length <= 1) match = now[0];
        // Several definitions can share a name (Rust trait impls, overloads): the same
        // position among them while their number is unchanged, otherwise identical code.
        else if (then.length === now.length) match = now[then.findIndex(c => c.id === prev.id)];
        if (!match) {
            const same = now.filter(c => !used.has(c.id) && c.raw_code === prev.raw_code);
            if (same.length === 1) match = same[0];
        }
        return match && !used.has(match.id) ? match : undefined;
    }
    const free = after.filter(c => !used.has(c.id));
    const unique = (list: ChunkRecord[]) => (list.length === 1 ? list[0] : undefined);
    if (prev.symbol_name) {
        return unique(free.filter(c => c.symbol_name === prev.symbol_name && c.node_type === prev.node_type))
            ?? unique(free.filter(c => c.symbol_name === prev.symbol_name));
    }
    return free.find(c => c.node_type === prev.node_type && c.start_line <= prev.end_line && c.end_line >= prev.start_line);
}

const JS_EXTS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);

/** One import the shown code uses, and how to tell the file that declares it. */
interface UsedImport {
    localName: string;
    /** The name looked up in the index (the declared one for TS/JS). */
    symbol: string;
    /** Is `defRel` (project-relative POSIX) the declaring file? */
    holds: (defRel: string) => boolean;
}

/** The imports of `fileText` that `code` uses; TS/JS ones resolved to their declaration (unresolved ones dropped). */
function usedImports(root: string, file: string, fileText: string, code: string, imports: ImportQuery): UsedImport[] {
    const uses = (name: string): boolean => new RegExp(`(^|[^\\w$])${escapeRegExp(name)}(?![\\w$])`).test(code);
    const ext = path.extname(file).toLowerCase();
    const same = (a: string, b: string): boolean => (process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b);
    if (JS_EXTS.has(ext)) {
        const out: UsedImport[] = [];
        for (const b of jsImportBindings(path.join(root, file), fileText, imports)) {
            if (!uses(b.local)) continue;
            const site = jsDeclarationSite(root, path.join(root, file), b.source, b.imported, imports);
            if (!site) continue; // a package, an unresolved alias: never a homonym from elsewhere
            const siteRel = relOf(root, site.file);
            out.push({ localName: b.local, symbol: site.name, holds: rel => same(rel, siteRel) });
        }
        return out;
    }
    return extractDependencies(fileText, ext).flatMap(({ localName, symbol, source }): UsedImport[] => source === undefined || !uses(localName) ? [] : [{
        localName,
        symbol,
        holds: ext === ".go" ? rel => goPackageHolds(root, source, rel) : rel => pythonModuleHolds(source, file, rel),
    }]);
}

/**
 * Short definitions (≤ HELPER_MAX_LINES) of what `code` uses from the imports
 * of `fileText` — the helpers an agent opened next in the A/B. Only from the
 * file that declares the import (see utils/import-origin.ts); none that looks
 * like a credential; none from a file already shown whole.
 */
async function importedHelpers(
    engine: NrekiEngine, root: string, file: string, fileText: string, code: string,
    skipFiles: Set<string>, seen: Set<string>, imports: ImportQuery,
    allowDef: (def: ChunkRecord) => Promise<boolean>,
): Promise<Array<{ text: string; definition?: ChunkRecord }>> {
    const out: Array<{ text: string; definition?: ChunkRecord }> = [];
    const used = usedImports(root, file, fileText, code, imports);
    // Functions the code calls first, in the order it calls them; types and
    // constants after. Import order put the 3-line function holding a bug last.
    const firstUse = (name: string): number => {
        const call = new RegExp(`(^|[^\\w$.])${escapeRegExp(name)}\\s*\\(`).exec(code);
        if (call) return call.index;
        const any = new RegExp(`(^|[^\\w$])${escapeRegExp(name)}(?![\\w$])`).exec(code);
        return code.length + (any?.index ?? code.length);
    };
    used.sort((a, b) => firstUse(a.localName) - firstUse(b.localName));
    for (const dep of used) {
        const symbol = dep.symbol.replace(/^type\s+/, "");
        const rawDefs = (await engine.getChunksBySymbolExact(symbol, true)).filter(c =>
            c.symbol_name === symbol && !skipFiles.has(relOf(root, c.path)) && dep.holds(relOf(root, c.path)));
        const defPathsLower = new Set(rawDefs.map(d => d.path.replace(/\\/g, "/").toLowerCase()));
        // A companion .pyi stub duplicates its .py module's symbol names; keep the implementation when both match.
        const defs = rawDefs.filter(d => {
            const lp = d.path.replace(/\\/g, "/").toLowerCase();
            return !(lp.endsWith(".pyi") && defPathsLower.has(lp.slice(0, -1)));
        });
        if (defs.length === 0 || new Set(defs.map(d => d.path)).size !== 1) continue;
        // Prefer the longest body when TypeScript merges overloads or interface + value in one file.
        const def = [...defs].sort((a, b) => (b.end_line - b.start_line) - (a.end_line - a.start_line))[0];
        const key = chunkLocation(def);
        if (seen.has(key)) continue;
        if (isSensitivePath(def.path) || isSensitiveSignature(def.raw_code)) continue;
        if (!(await allowDef(def))) continue;
        let engramSuffix = "";
        try {
            const src = readFileText(root, relOf(root, def.path), false);
            if (src) {
                const defNotes = (await visibleEngramsForFile(engine, def.path, src))
                    .filter(n => n.qualified === (def.qualified_name || def.symbol_name));
                if (defNotes.length > 0) {
                    engramSuffix = defNotes.map(n => `\n// [Engram ${n.qualified}]: ${n.insight}`).join("");
                }
            }
        } catch { /* optional engram enrichment */ }
        const defLines = def.end_line - def.start_line + 1;
        const alias = dep.localName !== symbol && !dep.localName.endsWith(`.${symbol}`) ? ` (imported as ${dep.localName})` : "";
        if (defLines > HELPER_MAX_LINES) {
            const isCalled = new RegExp(`(^|[^\\w$.])${escapeRegExp(dep.localName)}\\s*\\(`).test(code);
            if (!isCalled && def.node_type !== "interface" && def.node_type !== "type") continue;
            const sigLine = def.raw_code.replace(/\r\n/g, "\n").split("\n")[0]?.replace(/\s*\{\s*$/, "").trim();
            if (!sigLine) continue;
            seen.add(key);
            out.push({ text: `// ${relOf(root, def.path)}:L${def.start_line}-L${def.end_line}${alias} (${defLines}L; signature)${engramSuffix}\n${sigLine}` });
            continue;
        }
        seen.add(key);
        // JSON can be imported too, and holds secrets under names that say nothing.
        const body = def.raw_code.replace(/\r\n/g, "\n"), shown = shownText(def.path, body).slice();
        out.push({
            ...(shown === body ? { definition: def } : {}),
            text: `// ${relOf(root, def.path)}:L${def.start_line}-L${def.end_line}${alias}${engramSuffix}\n${shown}`,
        });
    }
    return out;
}

function relOf(root: string, p: string): string {
    return path.relative(root, p).replace(/\\/g, "/");
}

function chunkLocation(c: ChunkRecord): string {
    return `${c.path}\u0000${c.start_line}\u0000${c.end_line}\u0000${c.qualified_name || c.symbol_name}`;
}

/** Lines listed per literal term, and literal terms per task. */
const LITERAL_LINES_MAX = 40;
const LITERAL_TERMS_MAX = 3;
interface LiteralMention { head: string; full: string; short: string }
const RENAME_VERB = new RegExp(
    "(?:^|[^\\p{L}])(?:rename|replace|change|cambiar|cambia|cambie|cambiá|reemplazar|reemplaza|reemplace|" +
    "renombrar|renombra|renombre|sustituir|sustituye|sustituya)\\s+" +
    "(?:(?:all|every|the|of|word|text|label|occurrences|mentions|instances|todas?|todos?|el|la|los|las|de|del|" +
    "palabra|texto|t[eé]rmino|nombre|apariciones|ocurrencias|menciones)\\s+){0,4}" +
    "[\"“«']?([\\p{L}\\p{N}_$][\\p{L}\\p{N}_$-]{2,39})",
    "giu",
);

/**
 * Text the task asks to change wherever it appears: a quoted string
 * ("…", “…”, «…», '…'), or the capitalized object of rename/replace/cambiar/
 * reemplazar/renombrar ("cambiar Limpieza en toda la página" → "Limpieza").
 * A lower-case object ("change the label") is a plain word, not a literal.
 */
export function extractLiteralTerms(task: string): string[] {
    const terms: string[] = [];
    const add = (t: string, explicit = false) => {
        const term = t.trim();
        if (term.length < 3 || term.length > 60) return;
        if (!explicit && (GENERIC_WORDS.has(term.toLowerCase()) || TASK_WORDS.has(term.toLowerCase()))) return;
        if (!terms.some(x => x.toLowerCase() === term.toLowerCase())) terms.push(term);
    };
    // A quoted value in a bug report ('"status" is "pending" instead of "paid"')
    // names data, not text to change: quotes count when the task asks for a
    // text change, or when the text is distinctive (a capital, a digit, a
    // space, a non-ASCII letter: "Servicios Generales", "LIMPIEZA").
    RENAME_VERB.lastIndex = 0;
    const asksForTextChange = RENAME_VERB.test(task) || TEXT_CHANGE.test(task);
    RENAME_VERB.lastIndex = 0;
    const distinctive = (t: string) => /[\p{Lu}\d\s]|[^\x20-\x7e]/u.test(t);
    const quoted = (t: string) => { if (asksForTextChange || distinctive(t)) add(t, asksForTextChange); };
    for (const m of task.matchAll(/["“«]([^"”»\n]{3,60})["”»]/g)) quoted(m[1]);
    for (const m of task.matchAll(/(?<![\p{L}\p{N}])'([^'\n]{3,60})'(?![\p{L}\p{N}])/gu)) quoted(m[1]);
    for (const m of task.matchAll(RENAME_VERB)) if (/\p{Lu}|\d/u.test(m[1])) add(m[1]);
    return terms.slice(0, LITERAL_TERMS_MAX);
}

/** "should say …", "debería decir …": a text change without a rename verb. */
const TEXT_CHANGE = /\b(?:should (?:say|read|show)|must (?:say|read|show))\b|deber[ií]a (?:decir|mostrar)|debe (?:decir|mostrar)/iu;

/**
 * Every line of the project holding `term`, any case, grouped by file:
 * `"Limpieza" (any case): 23 lines in 9 files — src/a.tsx:L3,L40; …`. A task
 * such as "cambiar Limpieza en toda la página" got one search symbol from
 * context, and the agent needed fast_grep to find the 20+ lines (2026-11-27).
 */
async function literalMentions(
    engine: NrekiEngine, root: string, term: string, inScope: (file: string) => boolean, scopePath?: string,
): Promise<LiteralMention | null> {
    const remaining = new Map<string, Set<number>>();
    const hits = await engine.fastGrep(term, 400, { ignoreCase: true, scopePath, accepts: inScope, text: true, tally: { lines: remaining } });
    const anyCase = new RegExp(escapeRegExp(term), "i");
    const byFile = new Map<string, Set<number>>();
    for (const [file, lines] of remaining) byFile.set(relOf(root, file), lines);
    for (const h of hits) {
        if (!inScope(h.path)) continue;
        const rel = relOf(root, h.path);
        const rows = h.raw_code.split("\n");
        for (let i = 0; i < rows.length; i++) {
            if (!anyCase.test(rows[i])) continue;
            const lines = byFile.get(rel) ?? new Set<number>();
            lines.add(h.start_line + i);
            byFile.set(rel, lines);
        }
    }
    if (byFile.size === 0) return null;
    const files = [...byFile.entries()].sort((a, b) =>
        Number(isSecondaryPath(a[0])) - Number(isSecondaryPath(b[0])) || a[0].localeCompare(b[0]));
    const total = files.reduce((n, [, lines]) => n + lines.size, 0);
    const shown: string[] = [];
    let listed = 0;
    for (const [rel, lines] of files) {
        if (listed >= LITERAL_LINES_MAX) break;
        const sorted = [...lines].sort((a, b) => a - b).slice(0, LITERAL_LINES_MAX - listed);
        listed += sorted.length;
        shown.push(`${rel}:${sorted.map(l => `L${l}`).join(",")}${sorted.length < lines.size ? ",…" : ""}`);
    }
    const more = listed < total
        ? ` … (${total - listed} more: fast_grep query:"${term}" ignore_case:true for a preview)`
        : "";
    const head = `"${term}" (any case): ${total} line(s) in ${files.length} file(s)`;
    return {
        head,
        full: `${head} — ${shown.join("; ")}${more}`,
        short: `${head}: fast_grep query:"${term}" ignore_case:true for a preview`,
    };
}

/** Prefer production code and files whose path the task mentions. */
function definitionOrder(root: string, pathHints: string[]) {
    const score = (c: ChunkRecord): number => {
        const rel = relOf(root, c.path).toLowerCase();
        let s = 0;
        for (const h of pathHints) if (rel.includes(h)) s += 10;
        if (isSecondaryPath(rel)) s -= 5;
        return s;
    };
    return (a: ChunkRecord, b: ChunkRecord) => score(b) - score(a) || a.path.localeCompare(b.path) || a.start_line - b.start_line;
}

export async function handleContext(params: NavigateParams, deps: ContextDependencies): Promise<McpToolResponse> {
    const started = performance.now();
    const task = (params.query ?? "").trim();
    if (task.length < 3) return completeContext(params, deps);
    const { engine } = deps;
    const root = engine.getProjectRoot();
    const { strong, weak, pathHints } = extractTaskIdentifiers(task);
    const rustNames: string[] = task.match(/\b[A-Z][\w]*::[A-Za-z_][\w]*\b/g) ?? [];
    const target = navigationScope(root, params.path);
    if (target.error) return target.error;
    const scope = target.acceptsPath;
    const forbidden = extractForbiddenFiles(task);
    return boundedNavigation(engine, "context", started, {
        outputBudget: params.token_budget === undefined ? undefined : Math.min(CONTEXT_MAX_BUDGET, Math.max(300, Math.floor(params.token_budget))),
        terms: [...searchTerms(params.terms), ...(rustNames.length ? rustNames : strong.length ? strong : weak.length ? weak : [task])],
        pathHints,
        definitionOffsets: rustNames.length ? async (file, source) => {
            if (!rustNames.some(name =>
                name.split("::").every(part => source.includes(part)))) return [];
            const { chunks } = await engine.getParser().parse(file, source);
            return chunks.filter(chunk => chunk.aliases?.some(alias => rustNames.includes(alias))).map(chunk => chunk.startIndex);
        } : undefined,
        ignoreCase: true,
        scopePath: target.scopePath,
        accepts: file => {
            const rel = relOf(root, file).toLowerCase();
            return !forbidden.has(rel) && !forbidden.has(path.posix.basename(rel)) && (!scope || scope(file));
        },
    }, () => completeContext(params, deps, target));
}

/**
 * Said once, next to the code to change: CLAUDE.md already asked for batch_edit, and in 10 sessions nobody used it.
 * Each call costs about 190 tokens besides its arguments, so from the third edit on one batch is cheaper, and checked.
 */
export const BATCH_HINT =
    "3 or more edits: one nreki_code batch_edit, edits:[{path, search_text, replace_text}]. They are checked together before writing.";
const editHintFor = (deps: ContextDependencies): string => deps.sessionOutput && !/codex/i.test(deps.clientInfo?.name ?? "")
    ? BATCH_HINT
    : CONTEXT_EDIT_HINT;

async function completeContext(
    params: NavigateParams, deps: ContextDependencies, target: NavigationScope = {},
): Promise<McpToolResponse> {
    const { engine } = deps;
    const task = (params.query ?? "").trim();
    if (task.length < 3) {
        return { content: [{ type: "text" as const, text: `Error: context needs query:"<the task or question>".` }], isError: true };
    }
    const root = engine.getProjectRoot();
    const { strong, weak, pathHints, capitalized } = extractTaskIdentifiers(task);
    const order = definitionOrder(root, pathHints);
    const scope = target.acceptsPath;
    const forbiddenFiles = extractForbiddenFiles(task);
    const isForbidden = (file: string): boolean => {
        if (forbiddenFiles.size === 0) return false;
        const rel = relOf(root, file).toLowerCase();
        return forbiddenFiles.has(rel) || forbiddenFiles.has(path.posix.basename(rel));
    };
    const inScope = (file: string): boolean => !isForbidden(file) && (!scope || scope(file));
    const effectiveScope: Scope = scope || forbiddenFiles.size > 0 ? inScope : null;

    // The caller knows what it would grep for. Without those terms, or when nothing holds them, the task alone decides.
    let fallbackNotice = "";
    const terms = searchTerms(params.terms);
    if (terms.length > 0) {
        const parts = splitTaskIssues(task);
        const budget = params.token_budget === undefined ? undefined : Math.min(CONTEXT_MAX_BUDGET, Math.max(300, Math.floor(params.token_budget)));
        const answer = await contextForTerms(deps, task, parts.length > 0 ? parts : [task], terms, inScope,
            file => readFileText(root, file, false), editHintFor(deps), budget);
        if ("content" in answer) return answer;
        fallbackNotice = answer.fallbackNotice;
    }

    const picked: Picked[] = [];
    const seen = new Set<string>();
    const keyOf = chunkLocation;
    const take = (c: ChunkRecord, via: string, rank: number, issue?: string): void => {
        const k = keyOf(c);
        if (seen.has(k)) return;
        seen.add(k);
        picked.push({ chunk: c, via, rank, issue, orderIdx: picked.length });
    };

    // 1. Symbols the task names. A code-shaped name, or a plain word defined
    // under a path the task gives, names the code of its issue (rank 2). A
    // capitalized word or another plain word may only be a word (rank 1).
    const notSymbols: string[] = [];
    const naming = new Set<string>();
    const isCapitalized = new Set(capitalized);
    const resolvedParts = new Set<string>();
    const { selectors, rest } = webMentions(task);
    let remainingTask = rest;
    let cssRules: ReturnType<typeof indexedCssRules> | undefined;
    const getCssRules = () => cssRules ??= indexedCssRules(engine, inScope);

    // 1a. Explicit CSS/HTML selectors (`.contact-layout`, `#verify-card`, `` `contact-layout` ``).
    for (const sel of selectors.slice(0, STRONG_LOOKUPS)) {
        const defs = await resolveWebSelectorDefs(engine, sel, inScope, order, getCssRules);
        if (defs.length === 0) {
            if (!sel.startsWith(".") && !sel.startsWith("#") && sel.length >= 3) {
                const hint = sel.toLowerCase();
                if (!pathHints.includes(hint)) pathHints.push(hint);
            }
            continue;
        }
        // A 1-line HTML id anchor (`<main id="verify-page">`) shows where the section is,
        // while the styling/logic to fix lives in CSS/JS: keep searching when only html_anchor matched.
        const anchorOnly = defs.every(c => /\.html?$/i.test(c.path));
        if (!anchorOnly) naming.add(sel);
        for (const c of defs) take(c, sel, 2);
    }

    // 1a-bis. Cross-layer HTML/CSS/JS occurrences for explicit web selectors (e.g. `.gallery__button`),
    // so pages or scripts sharing a class/ID are listed even when semantically distant.
    const webCouplings: string[] = [];
    for (const sel of selectors.slice(0, 6)) {
        const refs = (await findWebSelectorReferences(engine, root, sel, { maxHits: 24 }))
            .filter(r => inScope(r.absPath));
        if (refs.length === 0) continue;
        const layers = new Set(refs.map(r => r.layer));
        if (layers.size >= 2 || refs.some(r => r.layer !== "css")) {
            const shownLocs = refs.slice(0, OCCURRENCES_PER_NAME).map(formatWebHitLocation);
            webCouplings.push(`${sel} across ${[...layers].join("+")}: ${shownLocs.join(", ")}${refs.length > OCCURRENCES_PER_NAME ? ", …" : ""}`);
        }
    }

    // Try an explicit JS assignment name before looking up its individual words.
    const dottedNames = [...new Set(remainingTask.match(/(?<![\w$./\\#-])[A-Za-z_$][\w$]*(?:(?:\.|::)[A-Za-z_$][\w$]*)+(?![\w$/\\-])/g) ?? [])]
        .filter(name => !/\.(?:[cm]?[jt]sx?|html?|css|json|md|pyi?|go|rs)$/i.test(name));
    const conceptTerms = new Set((remainingTask.toLowerCase().match(/[\p{L}_$][\p{L}\p{N}_$]*/gu) ?? [])
        .filter(w => w.length >= 3 && !GENERIC_WORDS.has(w) && !TASK_WORDS.has(w) &&
            !/^(?:show|find|locate|where|definition|display)$/.test(w)));
    for (const [words, strength] of [[dottedNames.slice(0, STRONG_LOOKUPS), 2], [strong.slice(0, STRONG_LOOKUPS), 2], [weak.slice(0, WEAK_LOOKUPS), 1]] as const) {
        for (const word of words) {
            if (resolvedParts.has(word) && !new RegExp(`(^|[^\\w$])${escapeRegExp(word)}(?![\\w$])`).test(remainingTask)) continue;
            const rawMatches = (await engine.getChunksBySymbolExact(word, true)).filter(c => inScope(c.path));
            const rawLower = new Set(rawMatches.map(d => d.path.replace(/\\/g, "/").toLowerCase()));
            const wantsPyi = pathHints.some(h => h.endsWith(".pyi"));
            const defs = wantsPyi
                ? rawMatches
                : rawMatches.filter(d => {
                    const lp = d.path.replace(/\\/g, "/").toLowerCase();
                    return !(lp.endsWith(".pyi") && rawLower.has(lp.slice(0, -1)));
                });
            if (defs.length === 0) {
                if (strength === 2) notSymbols.push(word);
                continue;
            }
            if (word.includes(".")) {
                for (const part of word.split(".")) resolvedParts.add(part);
                remainingTask = remainingTask.replace(new RegExp(`(^|[^\\w$])${escapeRegExp(word)}(?![\\w$])`, "g"), "$1 ");
            }
            defs.sort(order);
            // A plain word defined in many places is a word, not a reference.
            const hinted = defs.filter(c => pathHints.some(h => relOf(root, c.path).toLowerCase().includes(h)));
            if (strength === 1 && defs.length > 2 && hinted.length === 0) continue;
            const kept = (hinted.length > 0 ? hinted : defs).slice(0, DEFINITIONS_PER_NAME);
            const explicit = strength === 2 ? !isCapitalized.has(word) : hinted.length > 0;
            // A named interface, type, HTML anchor or constant is shown, while the
            // behaviour to fix lives in the code that uses it: "OrderItem discounts
            // round each line" or "DAILY_LATE_FEE_CENTS charges weekends" must still
            // be searched when the prompt describes behaviour beyond the name itself.
            const describesBehavior = conceptTerms.size > (conceptTerms.has(word.toLowerCase()) ? 1 : 0);
            const nonBehavioral = describesBehavior && kept.every(c =>
                ["interface", "type", "html_anchor", "var"].includes(c.node_type));
            if (explicit && !nonBehavioral) naming.add(word);
            for (const c of kept) take(c, word, explicit ? 2 : 1);
        }
    }

    // 1b. Every issue that names no code is searched (top 3 each). A plain word
    // that is also a method name ("size", "missing", "server") used to win over
    // search (5 of 20 conceptual questions on NREKI's own code), and one named
    // type used to stand for a whole three-issue task (third Codex holdout). A
    // rank-1 match stays only when search lands in its file.
    const taskIssues = splitTaskIssues(task);
    const issueTexts = taskIssues.length > 0 ? taskIssues : [task];
    const issueCount = issueTexts.length;
    const mentions = (text: string, word: string): boolean =>
        word.startsWith(".") || word.startsWith("#") || word.includes("-")
            ? new RegExp(`(^|[^\\w$-])${escapeRegExp(word)}(?![\\w$-])`).test(text)
            : new RegExp(`(^|[^\\w$])${escapeRegExp(word)}(?![\\w$])`).test(text);
    const unnamed = issueTexts.filter(t => ![...naming].some(w => mentions(t, w)));
    let conceptual = false;
    let searched: string[] = [];
    let unfound: string[] = [];
    const searchModes = new Set<string>();
    const primarySearch = new Set<string>(); // project-relative POSIX paths
    const epicenterSearch = new Set<string>();
    if (picked.length > 0 && unnamed.length > 0) {
        conceptual = true;
        searched = unnamed;
        const { hits, files, empty, primary, epicenters } = await searchTask(engine, root, unnamed, effectiveScope, true, searchModes, task);
        for (const f of primary) primarySearch.add(f);
        for (const e of epicenters) epicenterSearch.add(e);
        unfound = empty;
        const kept = picked.filter(p => p.rank === 2 || files.has(p.chunk.path));
        picked.length = 0;
        seen.clear();
        // take() deduplicates by range. A prose match must not mask the search rank of that same range.
        for (const p of kept) if (p.rank === 2) take(p.chunk, p.via, p.rank);
        for (const r of hits) take(r, "search", primarySearch.has(relOf(root, r.path)) ? 0.5 : 0, r.issue);
        for (const p of kept) if (p.rank < 2) take(p.chunk, p.via, 0.25);
    } else if (picked.some(p => p.rank >= 2) && picked.some(p => p.rank < 2)) {
        // Every issue already named an explicit symbol: prune unhinted lowercase weak words,
        // while keeping PascalCase types/classes (e.g. `interface Invoice`) named by the task.
        const explicitFiles = new Set(picked.filter(p => p.rank >= 2 || isCapitalized.has(p.via)).map(p => p.chunk.path));
        const kept = picked.filter(p => p.rank >= 2 || isCapitalized.has(p.via) || explicitFiles.has(p.chunk.path));
        picked.length = 0;
        seen.clear();
        for (const p of kept) take(p.chunk, p.via, p.rank);
    }

    // 2. Identifiers that are not symbols (fields, properties): where they occur.
    const occurrences: string[] = [];
    const enclosing: ChunkRecord[] = []; // named chunks holding those occurrences
    for (const word of notSymbols) {
        // Property-shaped only (camelCase / snake_case): a PascalCase word that is
        // no symbol here is usually a product or library name found in comments.
        if (!/^[a-z][a-z0-9]*[A-Z_]/.test(word) && !/_/.test(word)) continue;
        let hits = await engine.fastGrep(word, 60, { scopePath: target.scopePath });
        if (engine.refreshFileChunksIfStale && hits.length > 0) {
            const seenFiles = new Set<string>();
            let staleHit = false;
            for (const h of hits) {
                if (!inScope(h.path) || seenFiles.has(h.path)) continue;
                seenFiles.add(h.path);
                const live = readFileText(root, relOf(root, h.path), false);
                if ((await engine.refreshFileChunksIfStale(h.path, live)) !== null) staleHit = true;
            }
            if (staleHit) hits = await engine.fastGrep(word, 60, { scopePath: target.scopePath });
        }
        const whole = new RegExp(`(^|[^\\w$])${escapeRegExp(word)}(?![\\w$])`);
        const at: Array<{ file: string; line: number; source: string }> = [];
        const lines = new Set<string>();
        for (const h of hits) {
            if (!inScope(h.path)) continue;
            const rel = relOf(root, h.path);
            const rows = h.raw_code.split("\n");
            let inChunk = false;
            for (let i = 0; i < rows.length && at.length < OCCURRENCES_PER_NAME; i++) {
                if (!whole.test(rows[i])) continue;
                inChunk = true;
                const loc = `${rel}:L${h.start_line + i}`;
                if (lines.has(loc)) continue;
                lines.add(loc);
                at.push({ file: rel, line: h.start_line + i, source: rows[i].trim() });
            }
            if (inChunk && h.symbol_name) {
                enclosing.push({
                    id: 0, path: h.path, shorthand: "", raw_code: h.raw_code, node_type: "",
                    start_line: h.start_line, end_line: h.start_line + rows.length - 1,
                    start_index: 0, end_index: 0, symbol_name: h.symbol_name,
                });
            }
        }
        if (at.length > 0) {
            const uncovered = picked.length > 0 && !picked.some(p => p.chunk.raw_code.includes(word));
            occurrences.push(occurrenceLocations(word, at, uncovered));
        }
    }

    // 3. No symbol named, but fields/properties are: the code that holds them.
    let viaOccurrence = false;
    if (picked.length === 0 && enclosing.length > 0) {
        viaOccurrence = true;
        // Innermost first (a method before its class), production before tests.
        enclosing.sort((a, b) => order(a, b) || (a.end_line - a.start_line) - (b.end_line - b.start_line));
        for (const c of enclosing.slice(0, 4)) {
            // Grep hits omit node_type. Recover it for selected HTML IDs so a
            // short opening tag cannot authorize replacing the whole element.
            const indexed = /\.html?$/i.test(c.path) ? (await engine.getChunksBySymbolExact(c.symbol_name, true))
                .find(row => row.path === c.path && row.start_line === c.start_line && row.raw_code === c.raw_code) : undefined;
            take(indexed ?? c, "occurrence", 1);
        }
    }

    // 4. Nothing named at all: concept search (BM25 + Voyage when enabled).
    let viaSearch = false;
    if (picked.length === 0 && !conceptual) {
        viaSearch = true;
        searched = issueTexts;
        const { hits, empty, primary, epicenters } = await searchTask(engine, root, issueTexts, effectiveScope, true, searchModes, task);
        for (const f of primary) primarySearch.add(f);
        for (const e of epicenters) epicenterSearch.add(e);
        unfound = empty;
        for (const r of hits) take(r, "search", primarySearch.has(relOf(root, r.path)) ? 0.5 : 0, r.issue);
    }

    // 4b. When search landed on HTML/CSS files, pull in coupled base CSS rules
    // (e.g. `.contact-layout` in `components.css` overridden by `@media` in
    // `verificar.css` or used on `verificar.html`) and prune unlinked CSS tail noise.
    if ((viaSearch || conceptual) && picked.some(p => /\.(?:html?|css)$/i.test(p.chunk.path))) {
        const taskWords = new Set(expandSpanishContextQuery(task).normalize("NFD").replace(/\p{M}/gu, "")
            .toLowerCase().match(/[a-z0-9]{3,}/g) ?? []);
        const { rules, isLinked } = await linkedStylesheetRules(engine, root, picked, getCssRules,
            file => inScope(file) ? readFileText(root, file) : null, taskWords);
        if (isLinked) {
            const kept = picked.filter(p => p.via !== "search" || !/\.css$/i.test(p.chunk.path) ||
                isLinked(p.chunk.path) || (issueCount > 1 && p.rank > 0));
            picked.length = 0;
            seen.clear();
            for (const p of kept) take(p.chunk, p.via, p.rank, p.issue);
        }
        for (const rule of rules) take(rule, "css-coupled", 0.55);
    }

    // A method inside a class that is also in the package is shown once, in the class.
    const contains = (outer: ChunkRecord, inner: ChunkRecord): boolean => {
        if (outer === inner || outer.path !== inner.path ||
            outer.start_line > inner.start_line || outer.end_line < inner.end_line) return false;
        if (outer.end_index > outer.start_index && inner.end_index > inner.start_index) {
            return outer.start_index <= inner.start_index && outer.end_index >= inner.end_index &&
                (outer.start_index < inner.start_index || outer.end_index > inner.end_index);
        }
        // Search results may lack offsets. Sharing a line does not imply containment.
        return outer.raw_code.length > inner.raw_code.length && outer.raw_code.includes(inner.raw_code);
    };
    const kept = picked.filter(p => !picked.some(o => contains(o.chunk, p.chunk) &&
        o.chunk.end_line - o.chunk.start_line + 1 <= VERBATIM_MAX_LINES));

    // 5. Render: most relevant first, then by file. Over budget → one-line pointers.
    // The default grows with the issues of the task (up to 3): one issue's worth each.
    // A terse list needs one search per topic, within the same response budget as its unsplit form.
    const briefTopics = issueCount > 1 && task.length <= 200 && !task.includes("\n") && /[,;]/.test(task);
    // A pasted report names code all over: what it names is not what to change.
    const named = naming.size > 0 && searched.length === 0 && task.length <= NAMED_TASK_CHARS;
    // What search guessed keeps to its size like a budget the caller gave. Code the task names may exceed it once.
    const strict = params.token_budget !== undefined || !named;
    const budget = Math.min(CONTEXT_MAX_BUDGET, Math.max(300, Math.floor(
        params.token_budget ?? (named ? CONTEXT_NAMED_BUDGET
            : CONTEXT_DEFAULT_BUDGET * Math.min(3, searched.length > 0 && !briefTopics && listsIssues(task) ? issueCount : 1)))));
    kept.sort((a, b) => b.rank - a.rank || (a.via === "search" && b.via === "search" ? a.orderIdx - b.orderIdx : order(a.chunk, b.chunk)));
    const byFile = new Map<string, Picked[]>();
    for (const p of kept) {
        const arr = byFile.get(relOf(root, p.chunk.path)) ?? [];
        arr.push(p);
        byFile.set(relOf(root, p.chunk.path), arr);
    }

    // Search chose the code, so the agent cannot trust a lone chunk of it: a
    // small file is shown whole (in the A/B they read each such file next).
    const searchLed = viaSearch || conceptual || viaOccurrence;
    const blocksByFile: string[][] = [];
    let nBlocks = 0;
    // Only part of a symbol over VERBATIM_MAX_LINES is shown. A window of a 189-line function
    // once took the room of the next hit, which fitted whole: these wait for the whole ones.
    const partsLast: Array<() => void> = [];
    const bestHits = new Set([kept[0], ...searched.map(issue => kept.find(p => p.via === "search" && p.issue === issue))]);
    const pointers: string[] = [];
    // The response header, fences and edit hint are part of an explicit caller budget.
    const editHint = editHintFor(deps);
    const delivered: DeliveredCode[] = [];
    let used = !strict ? 0 : estimateTokens(editHint) + (deps.sessionOutput ? 54 : 30);
    const shownByFile = new Map<string, string[]>();
    const wholeShown = new Set<string>();
    const shownCode: Array<{ file: string; text: string; code: string; family?: { name: string; notes: VisibleEngram[] } }> = [];
    // Multiple code identifiers can describe a workflow; a single exact lookup should stay small.
    const asksForFamily = /\b(?:siblings?|variants?|variantes?|herman[ao]s|overloads)\b/i.test(task)
        || notSymbols.some(word => strong.includes(word) && !isCapitalized.has(word));
    // Page furniture copied into many files (a site footer) is shown once.
    const shownBodies = new Map<string, string>();
    let hasPartialBlocks = false, hides = false;
    const literalTerms = extractLiteralTerms(task);
    // The totals must survive even if the final budget drops a whole row of
    // locations. Reserve them before admitting code covered by a read receipt.
    const literalCounts: LiteralMention[] = [];
    for (const term of literalTerms) {
        const mention = await literalMentions(engine, root, term, inScope, target.scopePath);
        if (mention) literalCounts.push(mention);
    }
    const literalHeads = literalCounts.map(mention => mention.head);
    const reserved = strict && literalCounts.length ? estimateTokens(literalHeads.join("\n")) + 1 : 0;
    used += reserved;
    const preferImplementation = !schemaIntent.test(task) &&
        kept.some(p => p.chunk.node_type === "func" || p.chunk.node_type === "method");
    const excerptTerms = [...new Set([...literalTerms, ...strong.filter(term => !capitalized.includes(term))])];
    const termsForWindow = (query: string) => new Set(
        ((query.length <= 200 ? expandSpanishContextQuery(query) : query)
            .normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().match(/[a-z_$][a-z0-9_$]*/g) ?? [])
            .filter(w => w.length >= 3 && !GENERIC_WORDS.has(w) && !TASK_WORDS.has(w)),
    );
    const windowQueryTerms = termsForWindow(task);
    const engramComments = (notes: VisibleEngram[]) =>
        notes.map(note => `\n// [Engram ${note.qualified}]: ${note.insight}`).join("");

    const rawFiles: string[] = [];
    const gone: string[] = []; // asked symbols absent from the file's current version
    for (const [file, items] of byFile) { // file: project-relative, POSIX
        const absWhole = path.resolve(root, file);
        const source = readFileText(root, file, false);
        const refreshed = await engine.refreshFileChunksIfStale?.(absWhole, source) ?? null;
        if (refreshed !== null) {
            const remapped: Picked[] = [];
            const usedIds = new Set<number>();
            for (const p of items) {
                const match = currentChunk(p.chunk, refreshed.before, refreshed.after, usedIds);
                if (match) {
                    usedIds.add(match.id);
                    remapped.push({ ...p, chunk: match });
                } else if (p.chunk.qualified_name || p.chunk.symbol_name) {
                    gone.push(`${p.chunk.qualified_name || p.chunk.symbol_name} (${file})`);
                }
            }
            if (remapped.length === 0) continue;
            items.splice(0, items.length, ...remapped);
        }
        // Spend the budget on the strongest search evidence before earlier, less relevant declarations.
        if (!items.some(p => p.via === "search")) items.sort((a, b) => a.chunk.start_line - b.chunk.start_line);
        else {
            // The functions picked inside a large symbol go before it, so its window shows other lines.
            const holdsAnother = (p: Picked) => items.some(o => contains(p.chunk, o.chunk));
            items.sort((a, b) => Number(holdsAnother(a)) - Number(holdsAnother(b)));
        }
        const fileBlocks: string[] = [];
        blocksByFile.push(fileBlocks);
        const addBlock = (block: string): void => { fileBlocks.push(block); nBlocks++; };
        const shownLines: Array<{ first: number; last: number }> = [];
        const rel = file;
        let importers = "";
        try {
            // Who breaks if this file changes: `path` narrows the code shown, never this warning.
            // A file the task forbids is not named either (its path is evidence too).
            const deps2 = (await engine.findDependents(rel)).map(d => d.replace(/\\/g, "/"))
                .filter(d => !isForbidden(path.resolve(root, d)));
            if (deps2.length > 0) {
                importers = deps2.length <= 4
                    ? ` — imported by ${deps2.join(", ")}`
                    : ` — imported by ${deps2.length} files: ${deps2.slice(0, 4).join(", ")}, …`;
            }
        } catch { /* graph unavailable: no importer line */ }
        const fileText = source?.replace(/\r\n/g, "\n") ?? null;
        if (fileText !== null) rawFiles.push(fileText); // byFile has one entry per relative path
        const visible = shownText(file, fileText ?? "");
        const notes = source ? await visibleEngramsForFile(engine, absWhole, source) : [];
        // Epicenters up to 135L whole; upstream helpers up to 80L whole; secondary tail up to 24L whole.
        const isEpicenter = epicenterSearch.has(rel);
        const secondaryOnly = items.every(p => p.via === "search" && !primarySearch.has(rel));
        if (searchLed && fileText !== null) {
            const body = fileText.trimEnd();
            const lines = body.split("\n").length;
            const maxItemLines = items.reduce((max, p) => Math.max(max, p.chunk.end_line - p.chunk.start_line + 1), 0);
            const dominantEpicenter = isEpicenter && maxItemLines >= lines * 0.85;
            const wholeLimit = dominantEpicenter ? PRIMARY_WHOLE_FILE_LINES : secondaryOnly ? SECONDARY_WHOLE_FILE_LINES : WHOLE_FILE_LINES;
            const wholeTokLimit = dominantEpicenter ? PRIMARY_WHOLE_FILE_TOKENS : WHOLE_FILE_TOKENS;
            const bodyTokens = lines > wholeLimit ? Infinity : engine.fileTokens.count(body, body === fileText ? "lf" : "lf-trimmed");
            const header = `// ${rel} (whole file, ${lines}L)${importers}${engramComments(notes)}`;
            const cost = estimateTokens(header) + bodyTokens + 2;
            if (bodyTokens <= wholeTokLimit &&
                (used + cost <= budget || (nBlocks === 0 && !strict))) {
                used += cost;
                const shown = visible.hideIn(body);
                if (shown !== body) {
                    // Without its secret values it was not read whole: no receipt, and no blind replace.
                    addBlock(`${header.replace("(whole file, ", "(")}\n${shown}`);
                    hasPartialBlocks = hides = true;
                    shownByFile.set(file, []);
                    continue;
                }
                addBlock(`${header}\n${body}`);
                if (deps.sessionOutput) delivered.push({ file: absWhole, start: 1, body });
                wholeShown.add(file);
                shownByFile.set(file, items.map(p => p.chunk.qualified_name || p.chunk.symbol_name).filter(Boolean));
                if (!secondaryOnly) shownCode.push({ file, text: fileText, code: body });
                continue;
            }
        }
        const show = (p: Picked): void => {
            const c = p.chunk;
            const lineCount = c.end_line - c.start_line + 1;
            const name = c.qualified_name || c.symbol_name || "(top level)";
            const chunkNotes = notes.filter(note => {
                if (lineCount > VERBATIM_MAX_LINES) return note.qualified === (c.qualified_name || c.symbol_name);
                if (c.end_index > c.start_index) return note.startIndex >= c.start_index && note.endIndex <= c.end_index;
                return note.startLine >= c.start_line && note.endLine <= c.end_line && c.raw_code.includes(note.body);
            });
            const header = `// ${rel}:L${c.start_line}-L${c.end_line}${importers}${engramComments(chunkNotes)}`;
            const fallbackPointer = `${c.raw_code.split("\n")[0]}\n// … ${lineCount} lines: compress focus:"${name}"`;
            // The best hit may go over the default budget, never over one the caller set: then only part of it is shown.
            const mayExceed = nBlocks === 0 && !strict;
            let body: string;
            let codeForImports: string | null = null;
            let excerptRanges: Array<{ start: number; body: string }> = [];
            if (c.node_type === "html_anchor") {
                body = `${c.raw_code}\n// full body: compress focus:"${name}"`;
            } else if (p.via === "search" && preferImplementation && bulkyType(c.node_type, lineCount)) {
                body = fallbackPointer;
            } else if (lineCount <= VERBATIM_MAX_LINES && (nBlocks > 0 || mayExceed || used + estimateTokens(header) + estimateTokens(c.raw_code) + 2 <= budget)) {
                body = c.raw_code;
                codeForImports = c.raw_code;
            } else {
                const inferred = p.via === "search" || p.via === "occurrence" || lineCount <= VERBATIM_MAX_LINES;
                const isShown = (line: number) => shownLines.some(r => line >= r.first && line <= r.last);
                const nestedShown = shownLines.some(r => r.first >= c.start_line && r.last <= c.end_line);
                // Preconditions folded first: the whole algorithm, top to bottom, in one call.
                const foldedBody = inferred && !nestedShown && lineCount <= FOLD_MAX_SOURCE_LINES
                    ? foldGuardStatements(c.raw_code, c.start_line, name) : null;
                const foldCost = foldedBody !== null ? estimateTokens(header) + estimateTokens(foldedBody) + 2 : Infinity;
                if (foldedBody !== null && (used + foldCost <= budget || mayExceed)) {
                    body = foldedBody;
                    codeForImports = foldedBody;
                } else {
                    body = fallbackPointer;
                    // An explicit, unambiguous interior term can occur in several distant branches.
                    // Use the same bounded source windows as compress(search_text) in this response.
                    const terms = excerptTerms.length <= 12 ? excerptTerms.filter(term =>
                        !name.split(/\.|::/).includes(term) && c.raw_code.includes(term)) : [];
                    if (terms.length === 1) {
                        const literal = terms[0];
                        const excerpt = focusExcerpts(new Set([{ rawCode: c.raw_code, symbolName: name,
                            startLine: c.start_line, startIndex: c.start_index, endIndex: c.end_index,
                        }]), literal, path.extname(file));
                        const howToRead = /\.html?$/i.test(file) ? ` (${lineCount} lines: compress focus:"${name}")` : "";
                        const snippet = `// excerpts for ${JSON.stringify(literal)}${howToRead}\n${excerpt.text}`;
                        if (excerpt.delivered.length && used + estimateTokens(header) + estimateTokens(snippet) + 2 <= budget) {
                            body = snippet;
                            codeForImports = excerpt.delivered.map(r => r.body).join("\n");
                            excerptRanges = excerpt.delivered;
                        }
                    }
                    if (inferred && body === fallbackPointer && (foldedBody === null || nBlocks === 0)) {
                        const terms = p.issue ? termsForWindow(p.issue) : windowQueryTerms;
                        // A best hit over the caller's budget was left out, with no code at all: its window shrinks first.
                        const sizes = nBlocks === 0 && !mayExceed ? [LARGE_WINDOW_LINES, LARGE_WINDOW_LINES / 2, LARGE_WINDOW_LINES / 4] : [LARGE_WINDOW_LINES];
                        for (const size of sizes) {
                            const win = focusedLargeSymbolWindow(c.raw_code, c.start_line, name, terms,
                                size === LARGE_WINDOW_LINES && task.length <= 200, isShown, size);
                            if (win.matchedSlice === null) break;
                            if (used + estimateTokens(header) + estimateTokens(win.body) + 2 > budget && !mayExceed) continue;
                            body = win.body;
                            // The first source line is also visible and can reference imported types.
                            codeForImports = c.raw_code.split("\n", 1)[0] + "\n" + win.matchedSlice;
                            excerptRanges = win.ranges ?? [];
                            break;
                        }
                    }
                }
            }
            const shown = visible.hideIn(body);
            if (shown !== body) {
                // Lines without their secret values were not read: no receipt, and no blind replace.
                body = shown;
                hides = true;
                excerptRanges = [];
            }
            const location = `${rel}:L${c.start_line}-L${c.end_line}`;
            const bodyKey = body.replace(/\s+/g, " ").trim();
            const sameAs = bodyKey.length >= DUPLICATE_BODY_MIN_CHARS ? shownBodies.get(bodyKey) : undefined;
            if (sameAs !== undefined) {
                // Not read here: it unlocks no blind replace and adds no imported helpers.
                const pointer = `${header}\n// same code as ${sameAs}`;
                const pointerCost = estimateTokens(pointer) + 1;
                if (used + pointerCost <= budget) {
                    used += pointerCost;
                    addBlock(pointer);
                    importers = ""; // once per file
                    hasPartialBlocks = true;
                } else {
                    pointers.push(`${name} ${location}`);
                }
                return;
            }
            const cost = estimateTokens(header) + estimateTokens(body) + 2;
            if (nBlocks === 0 && used + cost > budget && (strict || cost > CONTEXT_MAX_BUDGET)) {
                // A minified one-line function can exceed the entire budget. A pointer is not a read.
                const sig = visible.hideIn(c.raw_code.match(/^[^\n{]{1,120}(?=\s*\{)/)?.[0].trim() ?? "");
                const label = sig ? `${sig} …` : name;
                const pointer = `// ${location} — ${label} (over budget, not shown: compress focus:${JSON.stringify(name)})`;
                used += estimateTokens(pointer) + 1;
                addBlock(pointer);
                hasPartialBlocks = true;
                return;
            }
            if (used + cost > budget && nBlocks > 0) {
                pointers.push(`${name} ${rel}:L${c.start_line}-L${c.end_line}`);
                return;
            }
            used += cost;
            addBlock(`${header}\n${body}`);
            importers = ""; // once per file
            if (body === c.raw_code) shownLines.push({ first: c.start_line, last: c.end_line });
            else for (const r of excerptRanges) shownLines.push({ first: r.start, last: r.start + r.body.split("\n").length - 1 });
            if (body !== c.raw_code || c.node_type === "html_anchor") hasPartialBlocks = true;
            if (deps.sessionOutput && c.node_type !== "html_anchor" && body === c.raw_code) {
                delivered.push({ file: absWhole, start: c.start_line, body });
            } else if (deps.sessionOutput) {
                for (const range of excerptRanges) delivered.push({ file: absWhole, ...range });
            }
            if (bodyKey.length >= DUPLICATE_BODY_MIN_CHARS) shownBodies.set(bodyKey, location);
            const names = shownByFile.get(file) ?? [];
            // A symbol cut to its first line or a partial window was not read whole: it must not unlock a blind replace.
            const symKey = c.qualified_name || c.symbol_name;
            if (symKey && c.node_type !== "html_anchor" && body === c.raw_code) names.push(symKey);
            shownByFile.set(file, names);
            if (!secondaryOnly && fileText !== null && codeForImports !== null) {
                const family = asksForFamily && p.rank === 2 && c.node_type === "func" && (!c.qualified_name || c.qualified_name === c.symbol_name)
                    && fileText.split("\n").length <= WHOLE_FILE_LINES && engine.fileTokens.count(fileText, "lf") <= WHOLE_FILE_TOKENS
                    ? { name, notes } : undefined;
                shownCode.push({ file, text: fileText, code: codeForImports, family });
            }
        };
        for (const p of items) {
            const partial = p.chunk.end_line - p.chunk.start_line + 1 > VERBATIM_MAX_LINES;
            // The best hit of each issue keeps its turn: waiting, the second issue of a task was left without code.
            if (partial && p.via === "search" && !bestHits.has(p)) partsLast.push(() => show(p));
            else show(p);
        }
    }
    for (const showPart of partsLast) showPart();
    const blocks = blocksByFile.flat();

    // What the shown code imports, when it is short: in the A/B the agents
    // opened money.ts and clock.ts for a 3-line percentOf and a constant.
    // Shared among the symbols shown, one round at a time: given file by file,
    // the first two symbols' types took the whole cap, and the 3-line function
    // holding the third bug was never shown (measured pair of 2026-11-14).
    const helperSeen = new Set(kept.map(p => chunkLocation(p.chunk)));
    // Never from a forbidden file; never a function from a module most of the
    // project imports (fault.ts, logger.ts): it crowded out the domain helpers.
    const dependentsOf = new Map<string, number>();
    const allowDef = async (def: ChunkRecord): Promise<boolean> => {
        if (isForbidden(def.path)) return false;
        if (def.node_type === "interface" || def.node_type === "type") return true;
        const defRel = relOf(root, def.path);
        let n = dependentsOf.get(defRel);
        if (n === undefined) {
            try { n = (await engine.findDependents(defRel)).length; } catch { n = 0; }
            dependentsOf.set(defRel, n);
        }
        return n < UBIQUITOUS_HELPER_IMPORTERS;
    };
    const stripImports = (src: string): string =>
        src.replace(/^\s*import\b[\s\S]*?from\s+['"][^'"]+['"]\s*;?/gm, "")
            .replace(/^\s*(?:const|let|var)\s+[\w${},\s:]+\s*=\s*require\s*\([^)]+\)\s*;?\s*$/gm, "")
            .split("\n").filter(l => !/^\s*(?:import|from)\s/.test(l)).join("\n");
    const imports = new ImportQuery();
    const perSymbol: Awaited<ReturnType<typeof importedHelpers>>[] = [];
    for (const { file, text, code } of shownCode) {
        perSymbol.push(await importedHelpers(engine, root, file, text, stripImports(code), wholeShown, helperSeen, imports, allowDef));
    }
    const helpers: string[] = [];
    for (let round = 0; helpers.length < HELPERS_MAX && perSymbol.some(list => list.length > round); round++) {
        for (const list of perSymbol) {
            const h = list[round];
            if (!h || helpers.length >= HELPERS_MAX) continue;
            const cost = estimateTokens(h.text) + 1;
            if (used + cost > budget) continue;
            used += cost;
            helpers.push(h.text);
            if (h.definition) {
                if (deps.sessionOutput) delivered.push({ file: h.definition.path, start: h.definition.start_line, body: h.definition.raw_code });
                const file = relOf(root, h.definition.path);
                const names = shownByFile.get(file) ?? [];
                names.push(h.definition.qualified_name || h.definition.symbol_name);
                shownByFile.set(file, names);
            }
        }
    }

    // Text the task asks to change wherever it appears: every line holding it, any
    // case, within token_budget (over it, one line saying where to get the list).
    const literals: string[] = [];
    used -= reserved;
    for (const mention of literalCounts) {
        const fullCost = estimateTokens(mention.full) + 1;
        const line = used + fullCost <= budget || (blocks.length === 0 && literals.length === 0) ? mention.full : mention.short;
        used += estimateTokens(line) + 1;
        literals.push(line);
    }

    for (const wc of webCouplings) {
        const cCost = estimateTokens(wc) + 1;
        if (used + cCost <= budget) {
            used += cCost;
            occurrences.push(wc);
        }
    }

    const provBadge = [...searchModes].map(mode => ` ${mode}`).join("");
    if (blocks.length === 0 && occurrences.length === 0 && literals.length === 0) {
        const fromExport = await namedExportContext(task, target.scopePath,
            new Set([...strong, ...weak]), inScope, budget, deps);
        const suffix = fallbackNotice ? "\n" + fallbackNotice : "";
        if (fromExport) return { content: [{ type: "text", text: fromExport + suffix }] };
        return {
            content: [{
                type: "text" as const,
                text: `context${provBadge}: nothing in the index matches this task. Try fast_grep with an exact string, or search with other words.` +
                    (gone.length > 0 ? `\nno longer in the current file (it changed since indexing): ${gone.join("; ")}` : "") + suffix,
            }],
        };
    }

    // Only spend remaining room on related functions after named code, occurrences and imports.
    const siblings: string[] = [];
    let room = Math.min(360, budget - used - 15);
    for (const { file, text, family } of shownCode) {
        if (!family || room <= 0) continue;
        const terms = codeTokenize(family.name).filter(t => t.length >= 3 && !GENERIC_WORDS.has(t));
        if (terms.length < 2) continue;
        const absolute = path.resolve(root, file);
        const parsed = await parseNavigationSource(engine.getParser(), absolute, text);
        const qualified = qualifiedNames(parsed.chunks);
        const visible = shownByFile.get(file) ?? [];
        for (const [index, c] of parsed.chunks.entries()) {
            if (c.nodeType !== "func" || qualified[index] !== c.symbolName || visible.includes(c.symbolName)) continue;
            const nameWords = codeTokenize(c.symbolName);
            const signature = codeTokenize(c.rawCode.split(/[\n{]/, 1)[0]);
            if (!terms.some(t => nameWords.includes(t)) || terms.filter(t => signature.includes(t)).length < 2) continue;
            if (isSensitiveSignature(c.rawCode) || redactSecrets(c.rawCode) !== c.rawCode) continue;
            const notes = family.notes.filter(n => n.qualified === c.symbolName);
            const block = `// ${file}:L${c.startLine}-L${c.endLine}${engramComments(notes)}\n${c.rawCode}`;
            const cost = estimateTokens(block) + 2;
            if (cost > room) continue;
            room -= cost;
            siblings.push(block);
            visible.push(c.symbolName);
            if (deps.sessionOutput) delivered.push({ file: absolute, start: c.startLine, body: c.rawCode });
        }
    }

    // What was shown in full counts as read for the blind-edit rule.
    for (const file of wholeShown) {
        const absolute = path.resolve(root, file);
        engine.markFileRead?.(absolute);
        deps.enforcer?.registerRawRead(absolute);
        deps.chronos?.markReadUncompressed(absolute);
    }
    for (const [file, names] of shownByFile) {
        deps.enforcer?.registerFocusedSymbols(file, names);
        deps.chronos?.markReadUncompressed(path.resolve(root, file), names);
    }

    const parts: string[] = [];
    const nSymbols = blocks.length;
    // Say what the agent holds: in the A/B, agents re-read the four bodies
    // they had just received (one more turn, ~20k tokens re-sent).
    const complete = pointers.length === 0 && !hasPartialBlocks;
    const holding = complete
        ? "current and complete code; no further read is needed for the symbols shown"
        : "partial coverage; see the source ranges below";
    const wholeNote = wholeShown.size > 0 ? ` — a "whole file" block is the complete current file: no further read of it is needed` : "";
    parts.push(nSymbols === 0
        ? `context${provBadge}: no code block to show; where the text the task names appears:`
        : conceptual && naming.size > 0
        ? `context (the symbols the task names, plus best search hits for the ${searched.length} of its ${issueCount} issues that name no code${provBadge}): ${nSymbols} block(s)${wholeNote}`
        : viaSearch || conceptual
            ? `context (no symbol named in the task; best search hits${issueCount > 1 ? `, each of its ${issueCount} issues searched` : ""}${provBadge}): ${nSymbols} block(s)${wholeNote}`
            : viaOccurrence
                ? `context (no symbol named in the task; code holding the names it mentions): ${nSymbols} block(s) — ${holding}`
                : `context: ${nSymbols} symbol(s) the task names — ${holding}`);
    if (blocks.length > 0) parts.push("```\n" + blocks.join("\n\n") + "\n```");
    if (helpers.length > 0) parts.push("what that code imports (short definitions):\n```\n" + helpers.join("\n") + "\n```");
    if (siblings.length > 0) parts.push("related functions in the same module:\n```\n" + siblings.join("\n\n") + "\n```");
    if (hides) parts.push(HIDDEN_NOTE);
    if (fallbackNotice) parts.push(fallbackNotice);
    const firstNote = parts.length;
    if (occurrences.length > 0) parts.push(occurrences.join("\n"));
    const literalIndex = parts.length;
    if (literals.length > 0) parts.push(literals.join("\n"));
    if (pointers.length > 0) parts.push(`over budget, not shown: ${pointers.join("; ")}`);
    // Say which issues have no evidence, instead of a package that reads as complete.
    if (unfound.length > 0) {
        parts.push(`no code found for: ${unfound.map(i => `"${i.length > 70 ? `${i.slice(0, 70)}…` : i}"`).join("; ")}`);
    }
    if (gone.length > 0) parts.push(`no longer in the current file (it changed since indexing): ${gone.join("; ")}`);

    const afterNotes = parts.length;
    // In the Codex A/Bs agents sent batch_edit alone and ran the checker on the
    // next turn (~20k tokens re-sent); with apply_patch they did both in one cell.
    // Tool descriptions are not sent in code mode, so this result is where it can be said.
    if (deps.sessionOutput && delivered.length) parts.push(`Read receipt: ${deps.sessionOutput.remember(delivered)}`);
    if (!deps.sessionOutput || deps.sessionOutput.changed("context-edit", editHint)) parts.push(editHint);
    // Metadata has a variable cost (especially the receipt and pointer list).
    // Compact only prose. Code already granted a receipt must remain byte-for-byte visible.
    let text = parts.join("\n");
    let tokens = estimateTokens(text);
    if (strict && tokens > budget && nSymbols > 0) {
        const heading = `context${provBadge}: ${nSymbols} block(s), ${complete ? "complete" : "partial coverage"}`;
        if (heading.length < parts[0].length) parts[0] = heading;
        const index = parts.findIndex(part => part.startsWith("over budget, not shown:"));
        if (index >= 0 && pointers.length > 1 && estimateTokens(parts.join("\n")) > budget) {
            parts[index] = `over budget, not shown: ${pointers[0]} (+${pointers.length - 1} more)`;
        }
        text = parts.join("\n");
        tokens = estimateTokens(text);
    }
    if (strict && tokens > budget && firstNote < afterNotes) {
        // Long lists of field locations, literals and unresolved symbols may overflow the
        // estimate. Keep source and receipts intact. Admit only complete rows of notes.
        const notes = parts.slice(firstNote, afterNotes).flatMap((part, i) =>
            literals.length && firstNote + i === literalIndex ? [] : part.split("\n"));
        notes.unshift(...literalHeads);
        const base = ["context: partial coverage (notes omitted to fit budget)", ...parts.slice(1, firstNote)];
        const tail = parts.slice(afterNotes);
        let left = 0, right = notes.length;
        while (left < right) {
            const mid = Math.ceil((left + right) / 2);
            const candidate = [...base, ...notes.slice(0, mid), ...tail].join("\n");
            if (estimateTokens(candidate) <= budget) left = mid;
            else right = mid - 1;
        }
        text = [...base, ...notes.slice(0, left), ...tail].join("\n");
        tokens = estimateTokens(text);
    }
    engine.logContextUsage(tokens, rawFiles, "lf");
    return { content: [{ type: "text" as const, text }] };
}
