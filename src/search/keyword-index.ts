/**
 * Pure JavaScript inverted index for BM25-style keyword search.
 * Replaces FTS5 entirely - no native extensions needed.
 *
 * Tokenization: lowercases, splits on non-alphanumeric chars,
 * filters stopwords, applies basic stemming (suffix removal).
 */

import { codeTokenize } from "../utils/code-tokenizer.js";
import { FlatKeywords, type FrozenKeywords, packKeywords, ROW_SPAN } from "./keyword-flat.js";
import { PorterStemmer } from "../utils/porter-stemmer.js";

/** A search for a term that so few files hold would give just those: the list of `context` always names them. */
export const FEW_FILES = 3;

export class KeywordIndex {
    // Mutable postings contain only additions to the last accepted snapshot.
    private base?: FlatKeywords;
    private invertedIndex = new Map<string, Map<number, number>>();
    private bigramIndex = new Map<string, Set<number>>();
    private docTerms = new Map<number, { terms: string[]; file: string }>();
    /** Total number of documents */
    private docCount = 0;
    /** Running total of all term counts (for O(1) avgDocLen) */
    private totalTerms = 0;
    /** Average document length in terms */
    private avgDocLen = 0;
    /** Rows indexed in more than one passage, and how many. */
    private passagesOf = new Map<number, number>();
    /** Rows that contain a term. Counted by row: the passages of one long function must not make its words look common. */
    private rowFrequency = new Map<string, number>();
    private rowCount = 0;

    private static STOPWORDS = new Set([
        "a", "an", "the", "is", "are", "was", "were", "be", "been",
        "being", "have", "has", "had", "do", "does", "did", "will",
        "would", "could", "should", "may", "might", "shall", "can",
        "to", "of", "in", "for", "on", "with", "at", "by", "from",
        "as", "into", "through", "during", "before", "after", "above",
        "below", "and", "but", "or", "not", "no", "if", "then",
        "else", "this", "that", "these", "those", "it", "its", "new", "old",
        "what", "where", "when", "which", "who", "whom", "whose", "how", "why",
        "each", "same", "some", "such", "than", "too", "very", "just", "also",
        "only", "both", "about", "between", "under", "over", "again", "further",
        "once", "here", "there", "out", "up", "down", "off", "two",
        // Unambiguous multi-letter Spanish connectors (kept strictly disjoint from
        // code identifiers such as `todo`/`todos`, `del`, `para`, `por`, `que`, `uno`):
        "sobre", "entre", "hasta", "desde", "hacia",
        "antes", "despues", "durante", "cuando", "donde", "como",
        "quien", "cual", "cuales", "porque", "aunque", "pero", "sino",
        "tambien", "ademas", "mismo", "misma", "mismos", "mismas",
    ]);

    /** Tokenize text into normalized terms with code-aware splitting. */
    tokenize(text: string, includeIgnored = false): string[] {
        // FIX 5: Apply code-aware tokenizer before stemming.
        // Accents and ñ are folded first: "configuración" was split into
        // "configuraci" + "n" and matched neither Spanish comments nor ASCII names.
        const rawTokens = text
            .normalize("NFD")
            .replace(/\p{M}/gu, "")
            .replace(/[^a-zA-Z0-9_.]/g, " ")
            .split(/\s+/)
            .filter(t => t.length > (includeIgnored ? 0 : 1));

        const allTerms: string[] = [];
        for (const raw of rawTokens) {
            // Code-aware tokenization: split identifiers
            const subTokens = codeTokenize(raw);
            if (subTokens.length > 0) {
                for (const sub of subTokens) {
                    if (includeIgnored || (sub.length > 1 && !KeywordIndex.STOPWORDS.has(sub))) {
                        allTerms.push(this.stem(sub));
                    }
                }
            } else {
                const lower = raw.toLowerCase();
                if (includeIgnored || !KeywordIndex.STOPWORDS.has(lower)) {
                    allTerms.push(this.stem(lower));
                }
            }
        }
        return allTerms;
    }

    /** Stem cache — deterministic function, no reason to recompute. */
    private stemCache = new Map<string, string>();

    // Bound scratch space before allocating the reverse lists and posting columns.
    canPack(maxRows: number): boolean {
        return this.rowCount > 0 && this.rowCount <= maxRows && this.docCount <= 524_288 && this.totalTerms <= 32_000_000;
    }

    pack(): Generator<void, FrozenKeywords> {
        return packKeywords({
            base: this.base, entries: this.docTerms, words: this.invertedIndex, pairs: this.bigramIndex,
            frequency: term => this.frequency(term), rowCount: this.rowCount, docCount: this.docCount,
        });
    }

    freeze(): FrozenKeywords {
        const steps = this.pack();
        let step = steps.next();
        while (!step.done) step = steps.next();
        return step.value;
    }

    static restore(snapshot: FrozenKeywords, prepared?: FlatKeywords): KeywordIndex {
        const index = new KeywordIndex();
        const base = prepared ?? new FlatKeywords(snapshot);
        if (!prepared) for (const _ of base.prepare()) { /* synchronous caller */ }
        index.base = base;
        index.totalTerms = base.totalTerms;
        index.docCount = snapshot.docs.length;
        index.rowCount = snapshot.rowCount;
        index.updateAvgDocLen();
        return index;
    }

    /** A touched term shadows the base frequency, including a zero after deletion. */
    private frequency(term: string): number {
        const changed = this.rowFrequency.get(term);
        if (changed !== undefined) return changed;
        const id = this.base?.words.get(term);
        return this.base && id !== undefined ? this.base.data.df[id] : 0;
    }

    private stem(word: string): string {
        if (word.length <= 2) return word;
        let result = this.stemCache.get(word);
        if (result === undefined) {
            result = PorterStemmer.stem(word);
            this.stemCache.set(word, result);
        }
        return result;
    }

    /**
     * Add a row to the index. A long body comes in `passages`: each is ranked on its own together with
     * `text` (path, name, signature), and the best one speaks for the row.
     */
    insert(rowid: number, text: string, file = "", passages: readonly string[] = [""]): void {
        const head = this.tokenize(text);
        const distinct = new Set(head);
        passages.forEach((passage, i) => {
            const terms = passage ? head.concat(this.tokenize(passage)) : head;
            for (const term of terms) distinct.add(term);
            this.insertTerms(rowid + i * ROW_SPAN, terms, file);
        });
        if (passages.length > 1) this.passagesOf.set(rowid, passages.length);
        for (const term of distinct) this.rowFrequency.set(term, this.frequency(term) + 1);
        this.rowCount++;
    }

    private insertTerms(doc: number, terms: string[], file: string): void {
        this.docTerms.set(doc, { terms, file });

        // Compute local TF
        const tfMap = new Map<string, number>();
        for (const term of terms) {
            tfMap.set(term, (tfMap.get(term) || 0) + 1);
        }

        // Store TF directly in inverted index for O(1) lookup
        for (const [term, tf] of tfMap) {
            let docMap = this.invertedIndex.get(term);
            if (!docMap) {
                docMap = new Map<number, number>();
                this.invertedIndex.set(term, docMap);
            }
            docMap.set(doc, tf);
        }

        // Generate bigrams for phrase search
        for (let i = 0; i < terms.length - 1; i++) {
            const bigram = terms[i] + "_" + terms[i + 1];
            let docs = this.bigramIndex.get(bigram);
            if (!docs) this.bigramIndex.set(bigram, docs = new Set());
            docs.add(doc);
        }

        this.docCount++;
        this.totalTerms += terms.length;
        this.updateAvgDocLen();
    }

    /** Reuse the lexical index's row ownership when selecting dense candidates. */
    pathOf(rowid: number): string | undefined {
        return this.docTerms.get(rowid)?.file ?? this.base?.pathOf(rowid);
    }

    /**
     * How many files these rows are in, and their names when they are few. A common word can reach most of the rows:
     * files count by number. An edit gives new ids to all the rows of its file, so none is in both halves.
     */
    filesOf(rowids: number[]): { count: number; files: string[] } {
        const base = this.base, seen = base && new Uint8Array(base.data.files.length);
        const live = new Set<string>(), files: string[] = [];
        let count = 0;
        const add = (file: string) => {
            if (++count <= FEW_FILES) files.push(file);
        };
        for (const rowid of rowids) {
            const added = this.docTerms.get(rowid);
            const at = added ? undefined : base?.rows.get(rowid);
            if (added) {
                if (!live.has(added.file)) add(added.file);
                live.add(added.file);
            } else if (base && seen && at !== undefined) {
                const id = base.data.fileIds[at];
                if (!seen[id]) add(base.data.files[id]);
                seen[id] = 1;
            }
        }
        return { count, files: count <= FEW_FILES ? files : [] };
    }

    /** Remove a row, with every passage of it. */
    delete(rowid: number): void {
        const distinct = new Set<string>();
        if (this.docTerms.has(rowid)) {
            for (let i = 0, n = this.passagesOf.get(rowid) ?? 1; i < n; i++) this.deleteTerms(rowid + i * ROW_SPAN, distinct);
            this.passagesOf.delete(rowid);
        } else {
            const removed = this.base?.remove(rowid, distinct);
            if (!removed) return;
            this.totalTerms -= removed.length;
            this.docCount -= removed.count;
            this.updateAvgDocLen();
        }
        for (const term of distinct) {
            const left = this.frequency(term) - 1;
            if (left > 0 || this.base?.words.has(term)) this.rowFrequency.set(term, left);
            else this.rowFrequency.delete(term);
        }
        this.rowCount = Math.max(0, this.rowCount - 1);
    }

    private deleteTerms(doc: number, distinct: Set<string>): void {
        const terms = this.docTerms.get(doc)?.terms;
        if (!terms) return;

        for (const term of terms) {
            distinct.add(term);
            const docMap = this.invertedIndex.get(term);
            if (docMap) {
                docMap.delete(doc);
                if (docMap.size === 0) {
                    this.invertedIndex.delete(term);
                }
            }
        }

        // Clean up bigram entries
        for (let i = 0; i < terms.length - 1; i++) {
            const bigram = terms[i] + "_" + terms[i + 1];
            const docs = this.bigramIndex.get(bigram);
            if (docs) {
                docs.delete(doc);
                if (docs.size === 0) {
                    this.bigramIndex.delete(bigram);
                }
            }
        }

        this.docTerms.delete(doc);
        this.totalTerms -= terms.length;
        this.docCount = Math.max(0, this.docCount - 1);
        this.updateAvgDocLen();
    }

    deleteBulk(rowids: number[]): void {
        for (const id of rowids) {
            this.delete(id);
        }
    }

    private updateAvgDocLen(): void {
        // O(1): uses running total instead of iterating all documents.
        // Before this fix, every insert/delete triggered O(N) iteration —
        // causing O(N²) during bulk indexing (20K chunks = 200M iterations).
        this.avgDocLen = this.docCount > 0 ? this.totalTerms / this.docCount : 0;
    }

    /**
     * BM25 search with bigram phrase boosting.
     * Code-tuned parameters: k1 = 1.8, b = 0.35
     * Multi-word queries get a 0.3 weight bigram boost.
     * Each row scores as its best passage.
     */
    search(
        queryText: string,
        limit: number,
        accepts?: (id: number) => boolean,
    ): Array<{ rowid: number; score: number }> {
        const best = new Map<number, number>();
        for (const { rowid, score } of this.scorePassages(queryText, accepts)) {
            if (score > (best.get(rowid) ?? -Infinity)) best.set(rowid, score);
        }
        return Array.from(best, ([rowid, score]) => ({ rowid, score }))
            .sort((a, b) => b.score - a.score)
            .slice(0, limit);
    }

    /** The passages themselves, best first: a long function can have several. */
    searchPassages(
        queryText: string,
        limit: number,
        accepts?: (id: number) => boolean,
        bestByFile?: Map<string, number>,
    ): Array<{ rowid: number; passage: number; score: number }> {
        return this.scorePassages(queryText, accepts, limit, bestByFile);
    }

    private scorePassages(
        queryText: string,
        accepts?: (id: number) => boolean,
        limit?: number,
        bestByFile?: Map<string, number>,
    ): Array<{ rowid: number; passage: number; score: number }> {
        const rawQueryTerms = this.tokenize(queryText);
        if (rawQueryTerms.length === 0) return [];
        const queryTerms = [...new Set(rawQueryTerms)];

        const k1 = 1.8;
        const b = 0.35;
        const scores = new Map<number, { score: number; matched: number }>();
        // The file of each score, in the same order: its number, or its path when it was indexed after packing.
        const owners: (number | string)[] | undefined = bestByFile && [];
        const base = this.base, d = base?.data;
        for (const term of queryTerms) {
            const df = this.frequency(term);
            if (!df) continue;
            const idf = Math.log((this.rowCount - df + 0.5) / (df + 0.5) + 1);
            const score = (doc: number, tf: number, docLen: number, owner: number | string) => {
                if (accepts && !accepts(doc % ROW_SPAN)) return;
                const tfNorm = (tf * (k1 + 1)) / (tf + k1 * (1 - b + b * (docLen / (this.avgDocLen || 1))));
                const value = idf * tfNorm;
                const hit = scores.get(doc);
                if (hit) {
                    hit.score += value;
                    hit.matched++;
                } else {
                    scores.set(doc, { score: value, matched: 1 });
                    owners?.push(owner);
                }
            };
            const id = base?.words.get(term);
            if (base && d && id !== undefined) {
                for (let i = d.wordOffsets[id]; i < d.wordOffsets[id + 1]; i++) {
                    const slot = d.wordDocs[i];
                    if (!base.removed[slot]) score(d.docs[slot], d.tf[i], d.lengths[slot], d.fileIds[slot]);
                }
            }
            const added = this.invertedIndex.get(term);
            if (added) for (const [doc, tf] of added) {
                const { terms, file } = this.docTerms.get(doc)!;
                score(doc, tf, terms.length, file);
            }
        }

        const boost = (doc: number) => {
            const hit = scores.get(doc);
            if (hit) hit.score += 0.3;
        };
        for (let i = 0; i < rawQueryTerms.length - 1; i++) {
            const pair = rawQueryTerms[i] + "_" + rawQueryTerms[i + 1];
            const id = base?.pairs.get(pair);
            if (base && d && id !== undefined) {
                for (let j = d.pairOffsets[id]; j < d.pairOffsets[id + 1]; j++) {
                    const slot = d.pairDocs[j];
                    if (!base.removed[slot]) boost(d.docs[slot]);
                }
            }
            const added = this.bigramIndex.get(pair);
            if (added) for (const doc of added) boost(doc);
        }

        if (!bestByFile || !owners) return rankScores(scores, limit);
        // Request-local maxima include permitted passages below the cut, without fetching their bodies.
        // By file number: a path per passage would cost more than ranking them.
        const best = new Float64Array(d?.files.length ?? 0);
        const keep = (file: string, score: number) => {
            if (score > (bestByFile.get(file) ?? -Infinity)) bestByFile.set(file, score);
        };
        const ranked = rankScores(scores, limit, (i, score) => {
            const file = owners[i];
            if (typeof file === "string") keep(file, score);
            else if (score > best[file]) best[file] = score;
        });
        if (d) for (let i = 0; i < best.length; i++) if (best[i] > 0) keep(d.files[i], best[i]);
        return ranked;
    }
}

type Scored = { doc: number; score: number; order: number };

/** Preserve stable sort ties by discovery order. For context we only need
 * the best 320 passages, including any permission filter applied above.
 * `observe` gets every score, with its place in that order. */
function rankScores(scores: Map<number, { score: number; matched: number }>, limit?: number,
    observe?: (order: number, score: number) => void) {
    const heap: Scored[] = [];
    const bounded = limit !== undefined && Number.isSafeInteger(limit) && limit >= 0 && limit < scores.size;
    if (limit === 0 && !observe) return [];
    const worse = (a: Scored, b: Scored) => a.score < b.score || (a.score === b.score && a.order > b.order);
    let order = 0;
    for (const [doc, hit] of scores) {
        const score = hit.matched > 1 ? hit.score * (1 + 0.25 * (hit.matched - 1)) : hit.score;
        const seq = order++;
        observe?.(seq, score);
        if (limit === 0) continue;
        if (!bounded) {
            heap.push({ doc, score, order: seq });
        } else if (heap.length < limit) {
            const row = { doc, score, order: seq };
            let i = heap.length;
            while (i > 0) {
                const parent = (i - 1) >>> 1;
                if (!worse(row, heap[parent])) break;
                heap[i] = heap[parent];
                i = parent;
            }
            heap[i] = row;
        } else if (score > heap[0].score) {
            const row = { doc, score, order: seq };
            let i = 0;
            while (2 * i + 1 < heap.length) {
                let child = 2 * i + 1;
                if (child + 1 < heap.length && worse(heap[child + 1], heap[child])) child++;
                if (!worse(heap[child], row)) break;
                heap[i] = heap[child];
                i = child;
            }
            heap[i] = row;
        }
    }
    // Search by row reduces to the best passage first, in discovery order.
    if (limit !== undefined) heap.sort((a, b) => b.score - a.score || a.order - b.order);
    if (limit !== undefined && !bounded && !(limit >= heap.length)) heap.length = heap.slice(0, limit).length;
    return heap.map(({ doc, score }) => ({ rowid: doc % ROW_SPAN, passage: Math.floor(doc / ROW_SPAN), score }));
}

/** A body up to this many characters is one passage. */
const WHOLE_BODY_CHARS = 1700;
const PASSAGE_CHARS = 1200;
/** A bundle pasted into one function: what follows is not indexed. */
const MAX_PASSAGES = 250;
/** Most of a passage that is indexed: only a minified line is longer. */
export const PASSAGE_INDEX_CHARS = 4000;

/**
 * Runs of lines of a chunk, about PASSAGE_CHARS each, cut at a blank line or at a statement of the body's own level.
 * Only the first 4,000 characters of a chunk used to be indexed: half of the code of a React project (its pages
 * are single components) could not be found. `first` is the line offset inside the chunk.
 */
export function splitPassages(code: string): Array<{ first: number; text: string }> {
    const lines = code.replace(/\r\n/g, "\n").split("\n");
    // Code outside functions is stored without its last "\n", so in a CRLF file it ends in a lone "\r" that is not
    // in the line. Taken off once the cuts are made: saved indexes number their passages with it counted.
    const toEnd = (from: number) => lines.slice(from).join("\n").replace(/\r$/, "");
    if (code.length <= WHOLE_BODY_CHARS || lines.length < 3) return [{ first: 0, text: toEnd(0) }];
    const indent = (line: string) => line.length - line.trimStart().length;
    let level = Infinity;
    for (let i = 1; i < lines.length - 1; i++) if (lines[i].trim()) level = Math.min(level, indent(lines[i]));
    const out: Array<{ first: number; text: string }> = [];
    let first = 0, chars = 0;
    for (let i = 0; i < lines.length && out.length < MAX_PASSAGES; i++) {
        const startsStatement = lines[i].trim() !== "" && indent(lines[i]) <= level;
        if (chars > 0 && (chars + lines[i].length > PASSAGE_CHARS * 1.4 || (chars >= PASSAGE_CHARS * 0.6 && startsStatement))) {
            out.push({ first, text: lines.slice(first, i).join("\n") });
            first = i;
            chars = 0;
        }
        chars += lines[i].length + 1;
    }
    if (out.length < MAX_PASSAGES) out.push({ first, text: toEnd(first) });
    return out;
}
