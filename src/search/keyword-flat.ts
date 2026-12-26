import type { LiveKeywords } from "./keyword-live.js";

/** The authenticated payload contains only fixed-width columns and string
 * dictionaries. Posting lists refer to slots, never to truncated document ids.
 * reverseWords holds the distinct words of each passage for later deletions. */
export interface FrozenKeywords {
    rowCount: number;
    docs: Float64Array;
    lengths: Uint32Array;
    fileIds: Uint32Array;
    files: string[];
    words: string[];
    wordOffsets: Uint32Array;
    wordDocs: Uint32Array;
    tf: Uint32Array;
    df: Uint32Array;
    pairs: string[];
    pairOffsets: Uint32Array;
    pairDocs: Uint32Array;
    reverseOffsets: Uint32Array;
    reverseWords: Uint32Array;
}

export const ROW_SPAN = 2 ** 32;

/** Keep the postings immutable. A replaced row hides its old slots even
 * when an insertion reuses the id. New postings follow the old live ones. */
export class FlatKeywords {
    readonly rows = new Map<number, number>();
    readonly words = new Map<string, number>();
    readonly pairs = new Map<string, number>();
    readonly removed: Uint8Array;
    totalTerms = 0;

    constructor(readonly data: FrozenKeywords) {
        this.removed = new Uint8Array(data.docs.length);
    }

    *prepare(): Generator<void, void, void> {
        const d = this.data;
        const check = (ok: boolean) => { if (!ok) throw new Error("Invalid keyword columns"); };
        const directory = function* (keys: string[], ids: Map<string, number>, offsets: Uint32Array, end: number): Generator<void, void, void> {
            check(offsets[0] === 0 && offsets[keys.length] === end);
            for (let i = 0; i < keys.length; i++) {
                check(offsets[i] <= offsets[i + 1]);
                ids.set(keys[i], i);
                if ((i & 2047) === 2047) yield;
            }
            check(ids.size === keys.length);
        };
        yield* directory(d.words, this.words, d.wordOffsets, d.wordDocs.length);
        yield* directory(d.pairs, this.pairs, d.pairOffsets, d.pairDocs.length);
        check(d.reverseOffsets[0] === 0 && d.reverseOffsets[d.docs.length] === d.reverseWords.length);
        for (let i = 0; i < d.docs.length; i++) {
            const doc = d.docs[i];
            check(Number.isSafeInteger(doc) && doc > 0 && d.fileIds[i] < d.files.length);
            if (doc < ROW_SPAN) this.rows.set(doc, i);
            else check(i > 0 && d.docs[i - 1] + ROW_SPAN === doc && d.fileIds[i - 1] === d.fileIds[i]);
            check(d.reverseOffsets[i] <= d.reverseOffsets[i + 1]);
            this.totalTerms += d.lengths[i];
            if ((i & 2047) === 2047) yield;
        }
        check(this.rows.size === d.rowCount);
        for (let i = 0; i < d.wordDocs.length; i++) {
            check(d.wordDocs[i] < d.docs.length && d.tf[i] > 0 && d.reverseWords[i] < d.words.length);
            if ((i & 32767) === 32767) yield;
        }
        for (let i = 0; i < d.pairDocs.length; i++) {
            check(d.pairDocs[i] < d.docs.length);
            if ((i & 32767) === 32767) yield;
        }
    }

    pathOf(row: number): string | undefined {
        const pos = this.rows.get(row);
        return pos === undefined ? undefined : this.data.files[this.data.fileIds[pos]];
    }

    remove(row: number, distinct: Set<string>): { count: number; length: number } | undefined {
        const start = this.rows.get(row);
        if (start === undefined) return;
        this.rows.delete(row);
        const d = this.data;
        let count = 0, length = 0;
        for (let p = start; p < d.docs.length && d.docs[p] % ROW_SPAN === row; p++) {
            this.removed[p] = 1;
            count++;
            length += d.lengths[p];
            for (let i = d.reverseOffsets[p]; i < d.reverseOffsets[p + 1]; i++) {
                distinct.add(d.words[d.reverseWords[i]]);
            }
        }
        return { count, length };
    }
}

interface Packing {
    base?: FlatKeywords;
    live: LiveKeywords;
    frequency: (term: string) => number;
    rowCount: number;
    docCount: number;
}

/** Words or pairs, with the slots of each: how `FrozenKeywords` keeps them. */
interface PackedTable {
    keys: string[];
    offsets: Uint32Array;
    postings: Uint32Array;
    counts: Uint32Array;
    freq: Uint32Array;
}

/** Repack the surviving slots followed by additions, in traversal order.
 * Never derive the snapshot from just the lists touched since restoring it.
 * The caller discards this generator on a DB revision change. */
export function* packKeywords({ base, live, frequency, rowCount, docCount }: Packing): Generator<void, FrozenKeywords, void> {
    const old = base?.data;
    const docs = new Float64Array(docCount), lengths = new Uint32Array(docCount), fileIds = new Uint32Array(docCount);
    const files: string[] = [], fileMap = new Map<string, number>();
    // The new slot of each packed one and of each passage added since.
    const moved = new Uint32Array(old?.docs.length ?? 0), placed = new Uint32Array(live.docs.length);
    let pos = 0;
    const add = (doc: number, length: number, file: string) => {
        let id = fileMap.get(file);
        if (id === undefined) {
            id = files.length;
            fileMap.set(file, id);
            files.push(file);
        }
        docs[pos] = doc;
        lengths[pos] = length;
        fileIds[pos] = id;
        return pos++;
    };
    if (old && base) {
        for (let i = 0; i < old.docs.length; i++) {
            if (!base.removed[i]) moved[i] = add(old.docs[i], old.lengths[i], old.files[old.fileIds[i]]);
            if ((i & 1023) === 1023) yield;
        }
    }
    for (let i = 0; i < live.docs.length; i++) {
        if (live.docs[i] >= 0) placed[i] = add(live.docs[i], live.lengths[i], live.files[live.fileIds[i]]);
        if ((i & 1023) === 1023) yield;
    }
    if (pos !== docCount || live.rows.size + (base?.rows.size ?? 0) !== rowCount) throw new Error("Inconsistent passage count");

    const reverseOffsets = new Uint32Array(docCount + 1);
    // Upper bounds include discarded slots. Only the populated prefixes go to disk.
    function* table(words: boolean): Generator<void, PackedTable, void> {
        const packed = old && base && (words
            ? { ids: base.words, names: old.words, starts: old.wordOffsets, slots: old.wordDocs }
            : { ids: base.pairs, names: old.pairs, starts: old.pairOffsets, slots: old.pairDocs });
        const lists = words ? live.postings : live.pairs;
        const name = (list: number) => words ? live.names[list] : live.pairName(list);
        const capacity = (packed?.slots.length ?? 0) + lists.entries, max = (packed?.names.length ?? 0) + lists.count;
        const keys: string[] = [];
        const offsets = new Uint32Array(max + 1), postings = new Uint32Array(capacity);
        const counts = new Uint32Array(words ? capacity : 0), freq = new Uint32Array(words ? max : 0);
        let cursor = 0, steps = 0, paused = 0;
        const append = (slot: number, tf: number) => {
            if (words) {
                counts[cursor] = tf;
                reverseOffsets[slot + 1]++;
            }
            postings[cursor++] = slot;
        };
        const appendList = (list: number) => live.each(lists, list, (passage, tf) => append(placed[passage], tf));
        const endKey = (key: string) => {
            if (cursor === offsets[keys.length]) return;
            if (words) freq[keys.length] = frequency(key);
            keys.push(key);
            offsets[keys.length] = cursor;
        };
        // A list is copied in one go: the first words of a large project fill whole slices of time each.
        const due = () => {
            if ((++steps & 1023) !== 0 && cursor - paused < 16_384) return false;
            paused = cursor;
            return true;
        };
        // A key that was packed keeps its place, with its new entries after the old ones. The rest follow.
        const merged = new Uint8Array(lists.count);
        if (packed && old && base) {
            const added = new Uint32Array(packed.names.length);
            for (let list = 0; list < lists.count; list++) {
                const id = packed.ids.get(name(list));
                if (id !== undefined) {
                    added[id] = list + 1;
                    merged[list] = 1;
                }
                if (due()) yield;
            }
            for (let id = 0; id < added.length; id++) {
                for (let i = packed.starts[id]; i < packed.starts[id + 1]; i++) {
                    if (!base.removed[packed.slots[i]]) append(moved[packed.slots[i]], words ? old.tf[i] : 0);
                    if (due()) yield;
                }
                if (added[id]) appendList(added[id] - 1);
                endKey(packed.names[id]);
                if (due()) yield;
            }
        }
        for (let list = 0; list < lists.count; list++) {
            if (!merged[list]) {
                appendList(list);
                endKey(name(list));
            }
            if (due()) yield;
        }
        // A subarray alone retains the entire pre-deletion allocation.
        function* trim(column: Uint32Array, used: number): Generator<void, Uint32Array, void> {
            if (column.length <= used * 1.25) return column.subarray(0, used);
            const compact = new Uint32Array(used);
            for (let i = 0; i < used; i += 131072) {
                compact.set(column.subarray(i, Math.min(i + 131072, used)), i);
                yield;
            }
            return compact;
        }
        return { keys, offsets: yield* trim(offsets, keys.length + 1), postings: yield* trim(postings, cursor),
            counts: yield* trim(counts, words ? cursor : 0), freq: yield* trim(freq, words ? keys.length : 0) };
    }
    const words = yield* table(true);
    const pairs = yield* table(false);
    for (let i = 1; i <= docCount; i++) {
        reverseOffsets[i] += reverseOffsets[i - 1];
        if ((i & 32767) === 32767) yield;
    }
    const next = reverseOffsets.slice(), reverseWords = new Uint32Array(words.postings.length);
    for (let k = 0; k < words.keys.length; k++) {
        for (let i = words.offsets[k]; i < words.offsets[k + 1]; i++) {
            reverseWords[next[words.postings[i]]++] = k;
            if ((i & 8191) === 8191) yield;
        }
    }
    return { rowCount, docs, lengths, fileIds, files,
        words: words.keys, wordOffsets: words.offsets, wordDocs: words.postings, tf: words.counts, df: words.freq,
        pairs: pairs.keys, pairOffsets: pairs.offsets, pairDocs: pairs.postings, reverseOffsets, reverseWords };
}
