/**
 * context with `terms`: the task plus the strings the caller would have grepped for.
 *
 * In 15 recorded sessions the agent called context with the task alone, waited for the answer, and only then
 * sent the greps it already had in mind (`new Date(`, `toISOString`, `ruc`), then read the lines they pointed
 * at: 4 to 7 requests before its first edit. One call with both gives those lines. Checked on 337 queries
 * from 221 commits and on 112 issues of other projects, with terms written by a model that had not seen the code.
 *
 * The answer is short on purpose. Of what agents read after it in 20 sessions, it had shown 16%: the rest of its
 * 1,300 tokens was code nobody used. With the prices of those sessions, on 59 issues, reaching all the code to
 * change cost 39% more than an agent's own grep and ranged Read; with the best passage and the places to look, 13%.
 */
import path from "node:path";
import type { NrekiEngine } from "../engine.js";
import type { ChunkRecord } from "../database.js";
import type { ContextDependencies, McpToolResponse } from "../router.js";
import { FEW_FILES, splitPassages } from "../search/keyword-index.js";
import { visibleEngramsForFile } from "../utils/engram-identity.js";
import type { Json } from "../utils/json.js";
import { auxiliaryStage, navigationScope, TEXT_FILES } from "../utils/navigation-timing.js";
import { buildContextList, orderContextList, type PathTraits } from "./context-list.js";
import { prioritize } from "./context-precision.js";
import { HIDDEN_NOTE, shownText } from "../utils/settings-secrets.js";
import { estimateTokens } from "../utils/token-estimator.js";
import { expandSpanishContextQuery } from "../utils/spanish-query.js";

const MAX_TERMS = 12;
/** For the excerpts, once per issue of a list of separate ones (up to three). More shows more lines, for more than it saves. */
const CODE_TOKENS = 200;
const ISSUES_COUNTED = 3;
/** Helpers tend to live in short files (lib/utils.ts), and agents read those whole next. */
const SHORT_FILE_LINES = 60;
const MAX_EXCERPTS = 8;
/** Places worth a look that did not fit: a name and its lines cost a few tokens, and one exact read gets them. */
const LIST_TOKENS = 150;
const LIST_FILES = 12;
const PLACES_PER_FILE = 3;
/** Another excerpt of a file already shown has to be this much better than one of a new file. */
const SAME_FILE = 0.7;
/** What a term that is also part of the path adds. */
const PATH_MATCH = 0.15;
/** Best path prior (src/): scores stay comparable between words and exact text. */
const TOP_PATH_PRIOR = 1.35;
const EXACT_SCAN_MS = 600;
/** A document says what the code does: it comes after the code that does it. */
const PROSE = /\.(?:mdx?|markdown|txt|rst|adoc)$/i;
const PROSE_PRIOR = 0.3;
/** How long an answer waits for the text files: once read, a project of 3,900 takes 10 ms. */
const TEXT_FILES_MS = 300;

/** A text file as one row without a symbol, and which of the terms it holds. */
interface TextRow {
    row: ChunkRecord;
    holds: boolean[];
}

export interface Excerpt {
    file: string;
    rel: string;
    name: string;
    first: number;
    last: number;
    code: string;
    /** The excerpt is the whole chunk, not a passage of a long one. */
    whole: boolean;
    row: ChunkRecord;
    words: number;
    exact: number;
    score: number;
    /** The best place for one issue of a task with several, by that issue's own words. */
    leads?: true;
    /** Its code is shown without the secret values it holds. */
    hides?: boolean;
    /** One-based diagnostic location, inside this passage. */
    anchor?: number;
    passage?: number;
    pathWeight?: number;
    hits?: Map<string, number>;
}

/**
 * `ruc` is form.ruc and customer_ruc, not constructor: a short word has to stand on its own.
 * `folded` is the text in lowercase, for a caller that looks for several terms in it.
 */
function exactMatcher(term: string): (text: string, folded?: string) => boolean {
    const low = term.toLowerCase();
    if (/^[\p{L}\d]{1,4}$/u.test(term)) {
        const word = new RegExp(`(?<![\\p{L}\\d])${term}(?![\\p{L}\\d])`, "iu");
        return (text, folded) => (folded === undefined || folded.includes(low)) && word.test(text);
    }
    // A literal ASCII hit survives Unicode lowercasing. Keep the full
    // comparison on a miss and for context-sensitive non-ASCII terms.
    const ascii = /^[\x00-\x7f]+$/.test(term);
    return (text, folded) => (ascii && text.includes(term)) || (folded ?? text.toLowerCase()).includes(low);
}

/** How the path of a file that the term names ends, in lowercase: `\doc\date.md` for `./doc/date.md`. */
const pathEnding = (term: string): string => path.sep + term.replace(/^\.?[\\/]+/, "").replace(/[\\/]/g, path.sep).toLowerCase();

/** The files that each term names. */
function filesNamed(terms: string[], files: string[]): Map<string, string[]> {
    const endings = terms.map(term => ({ term, ending: pathEnding(term) }));
    const names = new Set(endings.map(e => path.basename(e.ending)));
    const found = new Map<string, string[]>();
    for (const file of files) {
        const place = file.toLowerCase();
        if (!names.has(place.slice(place.lastIndexOf(path.sep) + 1))) continue;
        for (const { term, ending } of endings) if (place.endsWith(ending)) found.set(term, [...found.get(term) ?? [], file]);
    }
    return found;
}

/**
 * Which terms a whole file holds, in its text or as its name (`agentes.yaml`, `config/agentes.yaml`).
 * The case of the text is folded once: a project can have megabytes of text files.
 */
function fileSearch(terms: string[]): (file: string, text: string) => boolean[] {
    const tests = terms.map(term => ({ matches: exactMatcher(term), name: pathEnding(term) }));
    return (file, text) => {
        const folded = text.toLowerCase(), place = file.toLowerCase();
        return tests.map(t => t.matches(text, folded) || place.endsWith(t.name));
    };
}

/** The project's text files that hold some term. Their negative ids never name an indexed row. */
async function textRows(
    engine: NrekiEngine, search: ReturnType<typeof fileSearch>, accepts: (file: string) => boolean, late: () => boolean,
): Promise<TextRow[]> {
    const rows: TextRow[] = [];
    await engine.eachTextFile(accepts, (file, text) => {
        const holds = search(file, text);
        if (holds.includes(true)) {
            rows.push({ holds, row: {
                id: -1 - rows.length, path: file, shorthand: "", raw_code: text, node_type: "text", symbol_name: "",
                start_line: 1, end_line: text.split("\n").length, start_index: 0, end_index: text.length,
            } });
        }
        return late();
    });
    return rows;
}

/** Terms arrive as an array, or as one string with `|` or line breaks from clients without the schema. */
export function searchTerms(value: Json | undefined): string[] {
    const list = Array.isArray(value) ? value : typeof value === "string" ? value.split(/[|\n]/) : [];
    const terms = list.filter(t => typeof t === "string").map(t => t.trim()).filter(t => t.length >= 3 && t.length <= 120);
    return [...new Set(terms)].slice(0, MAX_TERMS);
}

/**
 * A list of separate issues ("1. … 2. …", "search filter; RUC validation"), not a report whose sentences are about one.
 * Keeping a place for each sentence of a report cost 3 points on the issues of other projects.
 */
export function listsIssues(task: string): boolean {
    return /^(?:[^\n]{0,300}\n\s*)?1[.)]\s/.test(task.trim()) || (task.length <= 200 && !task.includes("\n") && /[;,]/.test(task));
}

/** Rebuilt on each ranking attempt, including a retry after a disk change. */
interface ListEvidence {
    words: Map<string, number>[];
    textScores: Map<string, number>;
    /** The files of each term that at most FEW_FILES hold. */
    few: Set<string>;
}

const traitsByEngine = new WeakMap<NrekiEngine, Map<string, PathTraits>>();
function pathTraits(engine: NrekiEngine): Map<string, PathTraits> {
    let traits = traitsByEngine.get(engine);
    if (!traits) traitsByEngine.set(engine, traits = new Map());
    return traits;
}

/** `texts`: the files that are not code and hold some term (SQL, YAML, components NREKI does not parse, documents). */
async function rankExcerpts(
    engine: NrekiEngine, root: string, issues: string[], separate: boolean, terms: string[], accepts: (file: string) => boolean,
    texts: TextRow[], precision?: { task: string; read: (rel: string) => string | null; locations: RegExpMatchArray[] },
): Promise<{ ranked: Excerpt[]; absent: string[]; asked: string[]; notice: string; evidence?: ListEvidence }> {
    const index = await engine.passageIndex(accepts);
    texts = texts.filter(t => accepts(t.row.path));
    const files = [...index.files(), ...texts.map(t => t.row.path)];
    const locations = precision?.locations ?? [];
    const byName = filesNamed(locations.length ? [...new Set([...terms, ...locations.map(m => m[1])])] : terms, files);
    const evidence: ListEvidence | undefined = process.env.NREKI_EXP_CONTEXT_LIST === "1"
        ? { words: [], textScores: new Map(), few: new Set() } : undefined;
    const found = new Map<string, Excerpt>();
    const passages = new Map<number, ReturnType<typeof splitPassages>>();
    const cut = (row: ChunkRecord) => {
        let parts = passages.get(row.id);
        if (!parts) passages.set(row.id, parts = splitPassages(row.raw_code));
        return parts;
    };
    const at = (row: ChunkRecord, i: number): Excerpt | null => {
        if (row.node_type === "html_anchor") return null;
        const key = `${row.id}:${i}`;
        const known = found.get(key);
        if (known) return known;
        const part = cut(row)[i];
        if (!part) return null;
        const excerpt: Excerpt = {
            file: row.path, rel: path.relative(root, row.path).replace(/\\/g, "/"), name: row.qualified_name || row.symbol_name || "",
            first: row.start_line + part.first, last: row.start_line + part.first + part.text.split("\n").length - 1,
            code: part.text, whole: cut(row).length === 1, row, words: 0, exact: 0, score: 0,
        };
        if (precision) excerpt.passage = i;
        found.set(key, excerpt);
        return excerpt;
    };

    for (const issue of issues) {
        const bestByFile = evidence && new Map<string, number>();
        if (bestByFile) evidence.words.push(bestByFile);
        const hits = index.byWords(`${expandSpanishContextQuery(issue)} ${terms.join(" ")}`, 160, bestByFile);
        const best = hits[0]?.score ?? 1;
        for (const hit of hits) {
            const excerpt = at(hit.row, hit.passage);
            if (excerpt) excerpt.words = Math.max(excerpt.words, hit.score / best);
        }
        // The terms of the other issues can bury this one: its own words keep one place for it.
        if (separate && issues.length > 1) {
            const own = index.byWords(expandSpanishContextQuery(issue), 1)[0];
            const lead = own && at(own.row, own.passage);
            if (lead) lead.leads = true;
        }
    }

    // BM25 splits `new Date(` into common words. As exact text it names a few lines.
    const absent: string[] = [];
    // Text files have weights of their own, so that they never change how the code ranks.
    const weights: number[] = [], textWeights: number[] = [];
    const common = Math.max(60, Math.floor(index.total * 0.08));
    const started = performance.now();
    /** Gives a term's weight to the passages of a row that hold it; false when none does. */
    const add = (row: ChunkRecord, matches: (text: string) => boolean, weight: number, term: string): boolean => {
        const hits = cut(row).flatMap((part, i) => matches(part.text) ? at(row, i) ?? [] : []);
        for (const excerpt of hits) {
            excerpt.exact += weight;
            if (precision) (excerpt.hits ??= new Map<string, number>()).set(term, weight);
        }
        return hits.length > 0;
    };
    let notice = "";
    for (const [i, term] of terms.entries()) {
        if (performance.now() - started > EXACT_SCAN_MS) {
            notice = `Exact search reached its ${EXACT_SCAN_MS} ms limit. Terms left unchecked: ${terms.slice(i).join(", ")}`;
            break;
        }
        const matches = exactMatcher(term);
        const { rows, total, beyond } = index.holding(term, common, matches);
        const holders = texts.filter(t => t.holds[i]);
        const all = total + holders.length;
        if (all === 0) {
            absent.push(term);
            continue;
        }
        if (evidence) {
            const inCode = beyond?.files ?? [...new Set(rows.map(row => row.path))], count = beyond?.count ?? inCode.length;
            // fileSearch also admits a filename alone. It cannot disqualify a different file's literal.
            const ending = pathEnding(term);
            const literals = count > FEW_FILES ? [] : holders.filter(({ row }) => !row.path.toLowerCase().endsWith(ending) || matches(row.raw_code));
            if (count + literals.length <= FEW_FILES) {
                for (const file of inCode) evidence.few.add(file);
                for (const { row } of literals) evidence.few.add(row.path);
            }
            const weight = Math.log1p(files.length / (count + holders.length));
            for (const { row } of holders) {
                evidence.textScores.set(row.path, (evidence.textScores.get(row.path) ?? 0) + weight);
            }
        }
        if (total > 0) {
            const weight = Math.log(1 + index.total / total) / Math.log(1 + index.total);
            let credited = false;
            for (const row of rows) {
                // A class repeats the text of its methods, which are rows of their own.
                if (row.node_type === "class" && rows.some(o => o !== row && o.path === row.path && o.start_line >= row.start_line && o.end_line <= row.end_line)) continue;
                if (add(row, matches, weight, term)) credited = true;
            }
            if (!precision || credited) weights.push(weight);
        }
        const size = index.total + texts.length;
        const weight = Math.log(1 + size / all) / Math.log(1 + size);
        let creditedText = false;
        if (all <= common) for (const { row } of holders) {
            if (add(row, matches, weight, term)) { creditedText = true; continue; }
            // Only its name holds the term: its first lines stand for it.
            const start = at(row, 0);
            if (start) {
                start.exact += weight;
                if (precision) (start.hits ??= new Map<string, number>()).set(term, weight);
                creditedText = true;
            }
        }
        if (!precision || creditedText) textWeights.push(weight);
    }
    const top = (list: number[]) => list.sort((a, b) => b - a).slice(0, 3).reduce((sum, w) => sum + w, 0) || 1;
    const strongest = top(weights), strongestInText = top(textWeights);
    const pathTerms = terms.filter(t => /^[\w./-]+$/.test(t)).map(t => t.toLowerCase());
    for (const e of found.values()) {
        const text = e.row.node_type === "text";
        const prior = engine.pathPrior(e.file, e.row.node_type) / TOP_PATH_PRIOR * (text && PROSE.test(e.rel) ? PROSE_PRIOR : 1);
        const named = pathTerms.some(t => e.rel.toLowerCase().includes(t)) ? PATH_MATCH : 0;
        e.score = e.words + (Math.min(1, e.exact / (text ? strongestInText : strongest)) + named) * prior;
        if (precision) {
            e.pathWeight = prior;
            if (e.hits) {
                for (const [term, value] of e.hits) e.hits.set(term, value / (text ? strongestInText : strongest));
            }
        }
    }
    const ranked = [...found.values()].sort((a, b) => b.score - a.score || (a.last - a.first) - (b.last - b.first));
    const inPath = (term: string) => byName.has(term) || ranked.some(e => e.rel.toLowerCase().includes(term.toLowerCase()));
    // The file with that whole path, or the few whose path ends so: `index.ts` names too many to say anything.
    const asked = [...byName].flatMap(([term, files]) => {
        const whole = files.filter(file => file.length === root.length + pathEnding(term).length);
        return whole.length > 0 ? whole : files.length <= PLACES_PER_FILE ? files : [];
    });
    if (precision) {
        for (const [, name, lineText] of locations) {
            const candidates = byName.get(name);
            if (candidates?.length !== 1) continue;
            const file = candidates[0], line = Number(lineText);
            if (!accepts(file) || engine.isUnreadable(file)) continue;
            const hit = ranked.find(e => e.file === file && e.first <= line && e.last >= line);
            if (hit) {
                if (hit.anchor === undefined) hit.anchor = line;
                else if (!ranked.some(e => e.file === file && e.anchor === line)) ranked.push({ ...hit, anchor: line });
                continue;
            }
            // A compiler's line can be outside the lexical hits. Read only a uniquely
            // resolved, admitted file. This window must never confer a symbol read.
            const rel = path.relative(root, file).replace(/\\/g, "/");
            const source = precision.read(rel);
            if (!source) continue;
            const lines = source.replace(/\r\n/g, "\n").split("\n");
            if (line > lines.length) continue;
            const first = Math.max(1, line - 8), last = Math.min(lines.length, line + 9);
            const code = lines.slice(first - 1, last).join("\n");
            const row: ChunkRecord = {
                id: Number.MIN_SAFE_INTEGER + ranked.length, path: file, shorthand: "", raw_code: code,
                node_type: "top_level", symbol_name: "", start_line: first, end_line: last, start_index: 0, end_index: 0,
            };
            ranked.push({ file, rel, name: "", first, last, code, row, whole: false, words: 0, exact: 0, score: 0, anchor: line });
        }
        prioritize(ranked, precision.task, new Set(asked), terms, engine.fgCache);
    }
    return { ranked, absent: absent.filter(term => !inPath(term)), asked: [...new Set(asked)], notice, evidence };
}

/** Keep complete lines around a cited line or a literal. A partial view never counts as reading the symbol. */
function focus(e: Excerpt, matches: Array<(s: string) => boolean>, room: number): Excerpt | null {
    if (room <= 22 || e.code.length > 64_000) return null;
    const lines = e.code.split("\n");
    let center = e.anchor === undefined ? -1 : e.anchor - e.first;
    if (center < 0) {
        let best = 0;
        for (const [i, line] of lines.entries()) {
            const count = matches.reduce((sum, match) => sum + Number(match(line)), 0);
            if (count > best) { best = count; center = i; }
        }
    }
    if (center < 0 || center >= lines.length) return null;
    // Grow around the match, never truncate the line or synthesize ellipses in source.
    let lo = center, hi = center;
    for (let n = 1; n < 18; n++) {
        const up = lo > 0 && (hi + 1 >= lines.length || n % 2 === 0);
        if (up) lo--;
        else if (hi + 1 < lines.length) hi++;
        else break;
    }
    while (lo <= hi) {
        const code = lines.slice(lo, hi + 1).join("\n");
        if (code.length / 128 + 22 <= room && estimateTokens(code) + 22 <= room && code.trim()) {
            return { ...e, code, first: e.first + lo, last: e.first + hi, whole: false };
        }
        if (hi - center >= center - lo) hi--;
        else lo++;
    }
    return null;
}

/** Best first, with a discount for each excerpt a file already has, until the budget is spent. Each issue's lead goes before. */
function choose(ranked: Excerpt[], budget: number, costs: Map<string, number>, small: (e: Excerpt) => Excerpt | null,
    terms?: string[], explicit = false): Excerpt[] {
    const pool = ranked.filter((e, i) => i < 200 || e.leads);
    const matches = terms?.map(exactMatcher);
    const measure = (e: Excerpt, room: number) => {
        if (e.code.length / 128 + 22 > room) return Infinity;
        const cost = costs.get(e.code) ?? (estimateTokens(e.code) + 22);
        costs.set(e.code, cost);
        return cost;
    };
    const perFile = new Map<string, number>();
    const value = (e: Excerpt) => (e.anchor ? 20 : e.leads ? 10 : 0) + e.score * SAME_FILE ** (perFile.get(e.rel) ?? 0);
    const chosen: Excerpt[] = [];
    let used = 0;
    // Reserve space only when both distinct files really fit. A failed attempt
    // must not shorten an otherwise deliverable first result or consume a lead.
    const first = pool[0];
    if (matches && first && budget > 135 && first.score > 0 && !first.anchor && !pool.some(e => e.leads)) {
        const second = pool.find(e => e.file !== first.file);
        if (second && second.score >= 0.78 * first.score && measure(first, 135) > 135) {
            const a = focus(first, matches, 125);
            if (a) {
                const left = budget - measure(a, 125);
                const b = measure(second, left) <= left ? second : focus(second, matches, left);
                if (b && measure(b, left) <= left) {
                    chosen.push(a, b);
                    used = budget - left + measure(b, left);
                    perFile.set(a.rel, 1);
                    perFile.set(b.rel, 1);
                    pool.splice(pool.indexOf(second), 1);
                    pool.shift();
                }
            }
        }
    }
    while (chosen.length < MAX_EXCERPTS && pool.length > 0) {
        let best = 0;
        for (let i = 1; i < pool.length; i++) if (value(pool[i]) > value(pool[best])) best = i;
        const [found] = pool.splice(best, 1);
        if (matches && !found.anchor && chosen.some(o => o.rel === found.rel && o.anchor)) continue;
        let e = small(found) ?? found;
        const room = chosen.length ? budget - used : matches && explicit ? budget : budget * 1.5;
        if (chosen.some(o => holds(o, e) || holds(e, o))) {
            if (!matches || e === found) continue;
            e = found;
        }
        // No o200k_base token spans more than 128 bytes. Even a short file
        // can contain a minified line that cannot fit, including its heading.
        let cost = measure(e, room);
        if (matches && cost > room) {
            if (e !== found) {
                e = found;
                cost = measure(e, room);
            }
            if (cost > room && (found === ranked[0] || found === ranked[1] || found.anchor !== undefined)) {
                const window = focus(found, matches, room);
                if (window) { e = window; cost = measure(e, room); }
            }
        }
        if (matches && chosen.some(o => o.rel === e.rel && o.first <= e.last && e.first <= o.last)) continue;
        if (cost > room) {
            if (used > budget * 0.8) break;
            continue;
        }
        chosen.push(e);
        used += cost;
        perFile.set(e.rel, (perFile.get(e.rel) ?? 0) + 1);
    }
    return chosen;
}

const holds = (outer: Excerpt, inner: Excerpt): boolean =>
    outer.rel === inner.rel && inner.first >= outer.first && inner.last <= outer.last;

/** The first name a passage declares: a handler inside a component says more than the component. */
function placeName(e: Excerpt): string {
    if (e.whole || PROSE.test(e.rel)) return e.name;
    return /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function\s*\*?\s*|def\s+|fn\s+|func\s+|(?:const|let|var)\s+(?:mut\s+)?)(?:\[\s*)?([\w$]+)/m.exec(e.code)?.[1] || e.name;
}

export async function contextForTerms(
    deps: ContextDependencies, task: string, issues: string[], terms: string[], accepts: (file: string) => boolean,
    readCode: (rel: string) => string | null, editHint: string, tokenBudget?: number,
): Promise<McpToolResponse | { fallbackNotice: string }> {
    const { engine } = deps;
    const root = engine.getProjectRoot();
    const sources = new Map<string, string | null>();
    const separate = listsIssues(task);
    const shares = separate ? Math.min(ISSUES_COUNTED, Math.max(1, issues.length)) : 1;
    // A caller that states a budget wants that much: the excerpts take two thirds, the places to look the rest.
    const codeTokens = tokenBudget === undefined ? CODE_TOKENS * shares : Math.floor((tokenBudget - 60) * 0.66);
    const listTokens = tokenBudget === undefined ? LIST_TOKENS * shares : Math.floor((tokenBudget - 60) * 0.34);
    const costs = new Map<string, number>();
    const preciseTerms = process.env.NREKI_EXP_CONTEXT_PRECISION === "1" ? terms : undefined;
    const locations = preciseTerms ? [...task.matchAll(/(?:^|[\s("'`])((?:[\w.-]+[\\/])*[\w-]+\.[\w.-]+):L?([1-9]\d{0,7})\b/g)].slice(0, MAX_TERMS) : [];
    // Append names only for admission. The first terms.length flags retain their
    // exact meanings, including for a document named only by a diagnostic.
    const literals = fileSearch(terms);
    const endings = locations.map(m => pathEnding(m[1]));
    const search = !endings.length ? literals : (file: string, text: string) =>
        [...literals(file, text), endings.some(end => file.toLowerCase().endsWith(end))];
    const texts = await auxiliaryStage(TEXT_FILES, late => textRows(engine, search, accepts, late), null, undefined, TEXT_FILES_MS);
    const textOf = new Map(texts?.map(t => [path.relative(root, t.row.path).replace(/\\/g, "/"), t]));
    const read = (rel: string): string | null => textOf.get(rel)?.row.raw_code ?? readCode(rel);
    /** The file says something else on disk by now: its chunks, or its text, are the current ones after this. */
    const refreshed = async (e: Excerpt, source: string | null): Promise<boolean> => {
        const text = textOf.get(e.rel);
        if (!text) return await engine.refreshFileChunksIfStale(e.file, source) !== null;
        const now = await engine.currentText(e.file);
        if (now === source) return false;
        sources.set(e.rel, now);
        text.row.raw_code = now ?? "";
        text.holds = search(e.file, text.row.raw_code);
        return true;
    };
    const precision = preciseTerms ? { task, read, locations } : undefined;
    let { ranked, absent, asked, notice, evidence } = await rankExcerpts(engine, root, issues, separate, terms, accepts, texts ?? [], precision);
    let chosen: Excerpt[] = [];
    const small = (e: Excerpt, preview?: Map<string, string>): Excerpt | null => {
        const raw = read(e.rel);
        if (preview && (!preview.size || preview.has(e.rel))) {
            if (raw === null) preview.delete(e.rel);
            else preview.set(e.rel, raw);
        }
        const source = raw?.trimEnd();
        if (!source) return null;
        let last = 1;
        for (let pos = source.indexOf("\n"); pos !== -1; pos = source.indexOf("\n", pos + 1)) {
            if (++last > SHORT_FILE_LINES) return null;
        }
        return { ...e, first: 1, last, code: source.replace(/\r\n/g, "\n"), name: "", whole: true };
    };
    // The index may be behind the disk for a moment. Files shown are compared with it, and ranked again once if one changed.
    for (let attempt = 0; attempt < 2; attempt++) {
        // Reuse at most one admitted read between synchronous selection and
        // the first disk check. Never use it after an await or a new ranking.
        const preview = new Map<string, string>();
        chosen = choose(ranked, codeTokens, costs, e => small(e, preview), preciseTerms, tokenBudget !== undefined);
        let changed = false;
        for (const e of chosen) {
            if (sources.has(e.rel)) continue;
            const source = preview.get(e.rel) ?? read(e.rel);
            preview.clear();
            sources.set(e.rel, source);
            if (await refreshed(e, source)) changed = true;
        }
        if (!changed && [...sources.values()].every(s => s !== null)) break;
        ({ ranked, absent, asked, notice, evidence } = await rankExcerpts(engine, root, issues, separate, terms, file => accepts(file) && sources.get(path.relative(root, file).replace(/\\/g, "/")) !== null, texts ?? [], precision));
        chosen = choose(ranked, codeTokens, costs, small, preciseTerms, tokenBudget !== undefined);
    }
    /** The excerpt as whole lines of the current file, or nothing when the file says something else there. */
    const current = (e: Excerpt): Excerpt[] => {
        const source = sources.get(e.rel) ?? read(e.rel);
        if (source === null) return [];
        sources.set(e.rel, source);
        // Only normalize the requested lines. Splitting an entire CRLF file
        // would allocate a temporary copy and an array per source per query.
        let start = 0, end = -1;
        for (let line = 1; line <= e.last; line++) {
            if (line === e.first) start = end + 1;
            end = source.indexOf("\n", end + 1);
            if (end === -1) {
                if (line < e.first) return [];
                end = source.length;
                break;
            }
        }
        if (end < source.length && source[end - 1] === "\r") end--;
        const raw = source.slice(start, end), lines = raw.replace(/\r\n/g, "\n");
        if (!lines.includes(e.code)) return [];
        // A symbol can start after its indentation: with it, the text can be patched as shown. Not a minified line.
        const wide = lines.length <= e.code.length + 400, part = wide ? 0 : raw.indexOf(e.code);
        // Settings, data and documents hold passwords beside what was asked for. The whole file says which of its values are.
        if (part === -1) {
            // A multiline LF passage can match only after CRLF normalization.
            // Its enclosing document may be what identifies the value as a secret.
            const normalized = source.replace(/\r\n/g, "\n");
            const offset = source.slice(0, start).replace(/\r\n/g, "\n").length + lines.indexOf(e.code);
            const code = shownText(e.rel, normalized).slice(offset, offset + e.code.length);
            return [{ ...e, code, hides: code !== e.code }];
        }
        const shown = shownText(e.rel, source).slice(start + part, wide ? end : start + part + e.code.length).replace(/\r\n/g, "\n");
        return [{ ...e, code: shown, hides: shown !== (wide ? lines : e.code) }];
    };
    chosen = chosen.flatMap(current);
    if (chosen.length === 0) return { fallbackNotice: notice };

    const blocks: string[] = [];
    const rendered: Excerpt[] = [];
    for (const rel of new Set(chosen.map(e => e.rel))) {
        const notes = await visibleEngramsForFile(engine, path.resolve(root, rel), sources.get(rel) ?? "");
        const inFile = chosen.filter(e => e.rel === rel).sort((a, b) => a.first - b.first);
        const runs: Excerpt[] = [];
        for (const e of inFile) {
            const previous = runs.at(-1);
            if (previous && previous.row.id === e.row.id && e.first === previous.last + 1) {
                previous.code += `\n${e.code}`;
                previous.last = e.last;
                previous.hides ||= e.hides;
            } else runs.push({ ...e });
        }
        const read: string[] = [];
        for (const e of runs) {
            const place = e.name && !e.whole ? ` in ${e.name} (L${e.row.start_line}-L${e.row.end_line})` : "";
            const noted = notes.filter(n => n.qualified === e.name).map(n => `\n// [Engram ${n.qualified}]: ${n.insight}`).join("");
            blocks.push(`// ${rel}:L${e.first}-L${e.last}${place}${noted}\n${e.code}`);
            if (precision) rendered.push(e);
            if (e.whole && e.name && !e.hides) read.push(e.name);
        }
        if (!precision && read.length > 0) {
            deps.enforcer?.registerFocusedSymbols(rel, read);
            deps.chronos?.markReadUncompressed(path.resolve(root, rel), read);
        }
    }

    // No receipt here: in 110 recorded sessions one call used one, and its line came with every answer.
    let hint = precision || !deps.sessionOutput || deps.sessionOutput.changed("context-edit", editHint) ? editHint : "";
    const skipped = navigationScope.getStore()?.skipped;
    const suffix = skipped?.size ? `\n\n[Left out to stay within the time budget: ${[...skipped].join("; ")}.]` : "";
    let missing = absent.length ? `not in the ${texts ? "files NREKI reads" : "indexed code"}: ${absent.join(", ")}` : "";
    const render = (list: string) => [
        `\`\`\`\n${blocks.join("\n\n")}\n\`\`\``,
        ...(chosen.some(e => e.hides) ? [HIDDEN_NOTE] : []),
        ...(list ? [list] : []),
        ...(missing ? [missing] : []),
        ...(notice ? [notice] : []),
        ...(hint ? [hint] : []),
    ].join("\n");
    if (precision && tokenBudget !== undefined && estimateTokens(render("") + suffix) > tokenBudget) {
        // Account for the rendered header, engrams, long absent terms, skipped
        // stages and masks before granting any symbol reads.
        if (missing) missing = `${absent.length} term(s) not found.`;
        if (notice) notice = "Exact search reached its time limit. Some terms were not checked.";
        hint = "";
        for (const [i, e] of rendered.entries()) blocks[i] = `// ${e.rel}:L${e.first}-L${e.last}\n${e.code}`;
        while (blocks.length > 1 && estimateTokens(render("") + suffix) > tokenBudget) {
            blocks.pop();
            rendered.pop();
            chosen = rendered;
        }
        if (estimateTokens(render("") + suffix) > tokenBudget) {
            const message = ["No complete excerpt fits the token budget.", notice].filter(Boolean).join("\n");
            return { content: [{ type: "text", text: message }] };
        }
    }
    // Do not consume the session's first edit hint when the budget discarded it.
    if (precision && hint && deps.sessionOutput && !deps.sessionOutput.changed("context-edit", editHint)) hint = "";
    let text: string;
    if (evidence) {
        const prefix = root.endsWith(path.sep) ? root : root + path.sep;
        const rel = (file: string) => (file.startsWith(prefix) ? file.slice(prefix.length) : path.relative(root, file)).replace(/\\/g, "/");
        const verdicts = new Map<string, boolean>();
        const allowed = (file: string) => {
            let ok = verdicts.get(file);
            if (ok === undefined) verdicts.set(file, ok = !engine.isUnreadable(file) && accepts(file));
            return ok;
        };
        const shown = new Set(chosen.map(e => e.file));
        for (const file of evidence.textScores.keys()) if (!allowed(file)) evidence.textScores.delete(file);
        // The word search already left out what this request cannot read: only the files that enter the list are asked again.
        const candidates = orderContextList({
            ranked: ranked.filter(e => allowed(e.file)), chosen, requested: asked.filter(f => !shown.has(f) && allowed(f)),
            few: [...evidence.few].filter(allowed), textScores: evidence.textScores, issues: evidence.words,
            relative: rel, allowed, prior: file => engine.pathPrior(file, "function"), traits: pathTraits(engine),
        });

        // boundedNavigation appends the skipped-stage note after this handler returns.
        let budget = tokenBudget === undefined ? Infinity : Math.min(listTokens, tokenBudget - estimateTokens(render("") + suffix));
        for (;;) {
            const list = buildContextList({ ...candidates, budget });
            text = render(list.text);
            if (!list.text || tokenBudget === undefined) break;
            const over = estimateTokens(text + suffix) - tokenBudget;
            if (over <= 0) break;
            budget -= over;
        }
    } else {
        const places = new Map<string, Excerpt[]>();
        for (const e of ranked) {
            if (chosen.some(o => holds(o, e))) continue;
            const list = places.get(e.rel);
            if (list) {
                if (list.length < PLACES_PER_FILE && !list.some(o => holds(o, e) || holds(e, o))) list.push(e);
            } else if (places.size < LIST_FILES) places.set(e.rel, [e]);
        }
        const line = (rel: string, list: Excerpt[]): string => {
            const where = list.sort((a, b) => a.first - b.first).map(e => `${placeName(e)} L${e.first}-L${e.last}`.trim()).join(", ");
            return where ? `${rel}: ${where}` : rel;
        };
        const rows: string[] = [];
        const shown = new Set(chosen.map(e => e.rel));
        let listed = 0;
        const entries = precision ? [...places].sort(([a], [b]) => Number(shown.has(a)) - Number(shown.has(b))) : places;
        for (const [rel, list] of entries) {
            const row = precision ? `${rel}:L${list[0].first}-L${list[0].last}` : line(rel, list);
            const cost = estimateTokens(row) + 1;
            if (precision && listed + cost > listTokens) continue;
            if (listed + cost > listTokens) break;
            listed += cost;
            rows.push(row);
            shown.add(rel);
        }
        // A file asked for by its name is always there: the caller would have to look whether it exists.
        for (const file of asked) {
            const rel = path.relative(root, file).replace(/\\/g, "/");
            if (!shown.has(rel)) rows.push(line(rel, places.get(rel) ?? ranked.filter(e => e.rel === rel).slice(0, 1)));
        }
        const list = () => rows.length ? `more candidates, best first:\n${rows.join("\n")}` : "";
        text = render(list());
        while (tokenBudget !== undefined && rows.length > 0 && estimateTokens(precision ? text + suffix : text) > tokenBudget) {
            rows.pop();
            text = render(list());
        }
    }
    if (precision) {
        for (const rel of new Set(rendered.map(e => e.rel))) {
            const names = rendered.filter(e => e.rel === rel && e.whole && e.name && !e.hides).map(e => e.name);
            if (!names.length) continue;
            deps.enforcer?.registerFocusedSymbols(rel, names);
            deps.chronos?.markReadUncompressed(path.resolve(root, rel), names);
        }
    }
    const tokens = estimateTokens(text);
    const originals = [...new Set(chosen.map(e => e.rel))].map(rel => sources.get(rel) ?? "");
    engine.logContextUsage(tokens, originals, "original");
    return { content: [{ type: "text", text }] };
}
