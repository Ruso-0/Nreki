/**
 * Pure JavaScript inverted index for BM25-style keyword search.
 * Replaces FTS5 entirely - no native extensions needed.
 *
 * Tokenization: lowercases, splits on non-alphanumeric chars,
 * filters stopwords, applies basic stemming (suffix removal).
 */

import { codeTokenize } from "../utils/code-tokenizer.js";
import { Postings, type FrozenKeywords } from "./keyword-snapshot.js";
import { PorterStemmer } from "../utils/porter-stemmer.js";

/** Documents of one row: r, r + ROW_SPAN, r + 2·ROW_SPAN… one per passage of a long body. */
const ROW_SPAN = 2 ** 32;

export class KeywordIndex {
    /** Map from term → Map<document, TF> - unified inverted index + term frequency */
    private invertedIndex = new Postings(data => {
        const docs = new Map<number, number>();
        for (let i = 0; i < data.length; i += 2) docs.set(data[i], data[i + 1]);
        return docs;
    });
    /** Map from bigram → Set of document rowids (for phrase search) */
    private bigramIndex = new Postings(data => new Set(data));
    /** Map from rowid → tokenized terms (for delete and avgDocLen) */
    private docTerms = new Map<number, { terms: string[] | { length: number; packed: string }; file: string }>();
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

    freeze(): FrozenKeywords | null {
        // Skip oversized corpora before allocating a second representation.
        if (this.totalTerms > 1_500_000 || this.docCount > 32_768) return null;
        return {
            rowCount: this.rowCount,
            documents: Array.from(this.docTerms, ([doc, { file, terms }]) =>
                [doc, file, Array.isArray(terms) ? terms.join(" ") : terms.packed, terms.length]),
            passages: [...this.passagesOf],
            frequencies: [...this.rowFrequency],
            words: this.invertedIndex.freeze(),
            bigrams: this.bigramIndex.freeze(),
        };
    }

    static restore(snapshot: FrozenKeywords): KeywordIndex {
        const index = new KeywordIndex();
        for (const [doc, file, packed, length] of snapshot.documents) {
            // BM25 needs only the token count. Unpack terms only for deletions.
            index.docTerms.set(doc, { file, terms: { packed, length } });
            index.totalTerms += length;
        }
        index.rowCount = snapshot.rowCount;
        index.docCount = index.docTerms.size;
        index.updateAvgDocLen();
        index.passagesOf = new Map(snapshot.passages);
        index.rowFrequency = new Map(snapshot.frequencies);
        index.invertedIndex.restore(snapshot.words);
        index.bigramIndex.restore(snapshot.bigrams);
        return index;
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
        for (const term of distinct) this.rowFrequency.set(term, (this.rowFrequency.get(term) ?? 0) + 1);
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
        return this.docTerms.get(rowid)?.file;
    }

    /** Remove a row, with every passage of it. */
    delete(rowid: number): void {
        if (!this.docTerms.has(rowid)) return;
        const distinct = new Set<string>();
        for (let i = 0, n = this.passagesOf.get(rowid) ?? 1; i < n; i++) this.deleteTerms(rowid + i * ROW_SPAN, distinct);
        this.passagesOf.delete(rowid);
        for (const term of distinct) {
            const left = (this.rowFrequency.get(term) ?? 1) - 1;
            if (left > 0) this.rowFrequency.set(term, left);
            else this.rowFrequency.delete(term);
        }
        this.rowCount = Math.max(0, this.rowCount - 1);
    }

    private deleteTerms(doc: number, distinct: Set<string>): void {
        const stored = this.docTerms.get(doc)?.terms;
        if (!stored) return;
        // Tokenization emits ASCII terms without spaces.
        const terms = Array.isArray(stored) ? stored : stored.packed ? stored.packed.split(" ") : [];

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
    ): Array<{ rowid: number; passage: number; score: number }> {
        return this.scorePassages(queryText, accepts).sort((a, b) => b.score - a.score).slice(0, limit);
    }

    private scorePassages(
        queryText: string,
        accepts?: (id: number) => boolean,
    ): Array<{ rowid: number; passage: number; score: number }> {
        const rawQueryTerms = this.tokenize(queryText);
        if (rawQueryTerms.length === 0) return [];
        const queryTerms = [...new Set(rawQueryTerms)];

        const k1 = 1.8;
        const b = 0.35;
        const scores = new Map<number, number>();
        const matchedTerms = new Map<number, number>();

        for (const term of queryTerms) {
            const docMap = this.invertedIndex.get(term);
            if (!docMap) continue;

            // IDF = log((N - df + 0.5) / (df + 0.5) + 1)
            const df = this.rowFrequency.get(term) ?? docMap.size;
            const idf = Math.log(
                (this.rowCount - df + 0.5) / (df + 0.5) + 1
            );

            // TF read directly from inverted index - O(1)
            for (const [doc, tf] of docMap) {
                if (accepts && !accepts(doc % ROW_SPAN)) continue;
                const terms = this.docTerms.get(doc)?.terms;
                if (!terms) continue;
                const docLen = terms.length;

                // BM25 formula
                const tfNorm =
                    (tf * (k1 + 1)) /
                    (tf + k1 * (1 - b + b * (docLen / (this.avgDocLen || 1))));
                const score = idf * tfNorm;

                scores.set(doc, (scores.get(doc) || 0) + score);
                matchedTerms.set(doc, (matchedTerms.get(doc) || 0) + 1);
            }
        }

        // Bigram phrase boost for multi-word queries
        if (rawQueryTerms.length >= 2) {
            const bigramWeight = 0.3;
            for (let i = 0; i < rawQueryTerms.length - 1; i++) {
                const bigram = rawQueryTerms[i] + "_" + rawQueryTerms[i + 1];
                const docs = this.bigramIndex.get(bigram);
                if (!docs) continue;
                for (const doc of docs) {
                    const existing = scores.get(doc);
                    if (existing !== undefined) scores.set(doc, existing + bigramWeight);
                }
            }
        }

        // Coordination factor: reward passages matching multiple distinct query concepts
        return Array.from(scores, ([doc, base]) => {
            const matched = matchedTerms.get(doc) || 1;
            return {
                rowid: doc % ROW_SPAN, passage: Math.floor(doc / ROW_SPAN),
                score: queryTerms.length >= 2 && matched > 1 ? base * (1 + 0.25 * (matched - 1)) : base,
            };
        });
    }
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
    if (code.length <= WHOLE_BODY_CHARS || lines.length < 3) return [{ first: 0, text: lines.join("\n") }];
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
    if (out.length < MAX_PASSAGES) out.push({ first, text: lines.slice(first).join("\n") });
    return out;
}
