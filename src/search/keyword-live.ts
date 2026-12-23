import { ROW_SPAN } from "./keyword-flat.js";

const BLOCK_BITS = 16;
const BLOCK = 2 ** BLOCK_BITS;
const MASK = BLOCK - 1;
/** Sizes of the slices of a list. Most pairs of words are in one passage or two; a common word fills thousands of slices. */
const SLICES = [5, 12, 24, 48, 96, 192];

/**
 * Lists of passages, each with how many times it holds a word: one to three bytes per entry instead of an object.
 * A list is a chain of slices of shared blocks. The last byte of a slice is its mark, never zero: a list that
 * reaches it goes on in a new slice, whose address takes the last four bytes of the full one.
 */
class PostingLists {
    private readonly blocks: Uint8Array[] = [];
    private used = BLOCK;
    /** Of each list: its first byte, its next free byte (0 when empty) and its last passage, counted from 1. */
    private state = new Uint32Array(3 * 64);
    count = 0;
    /** Entries in all the lists. */
    entries = 0;

    create(): number {
        if (3 * this.count + 3 > this.state.length) this.state = grown(this.state);
        return this.count++;
    }

    /** Passages must come in increasing order. */
    add(list: number, passage: number, times: number): void {
        const at = 3 * list;
        let tail = this.state[at + 1];
        if (!tail) tail = this.state[at] = this.slice(0);
        const step = passage + 1 - this.state[at + 2];
        tail = this.put(tail, step * 2 + (times === 1 ? 1 : 0));
        if (times !== 1) tail = this.put(tail, times);
        this.state[at + 1] = tail;
        this.state[at + 2] = passage + 1;
        this.entries++;
    }

    endsWith(list: number, passage: number): boolean {
        return this.state[3 * list + 2] === passage + 1;
    }

    each(list: number, visit: (passage: number, times: number) => void): void {
        const tail = this.state[3 * list + 1];
        if (!tail) return;
        let passage = -1, value = 0, shift = 0, counted = false;
        for (let at = this.state[3 * list], level = 0; ; level = Math.min(level + 1, SLICES.length - 1)) {
            const last = tail >= at && tail < at + SLICES[level];
            const block = this.blocks[at >>> BLOCK_BITS], start = at & MASK;
            const end = start + (last ? tail - at : SLICES[level] - 4);
            for (let i = start; i < end; i++) {
                const byte = block[i];
                value |= (byte & 127) << shift;
                shift += 7;
                if (byte > 127) continue;
                if (counted) {
                    visit(passage, value >>> 0);
                    counted = false;
                } else {
                    passage += value >>> 1;
                    if (value & 1) visit(passage, 1);
                    else counted = true;
                }
                value = shift = 0;
            }
            if (last) return;
            at = (block[end] | block[end + 1] << 8 | block[end + 2] << 16 | block[end + 3] << 24) >>> 0;
        }
    }

    private slice(level: number): number {
        if (this.used + SLICES[level] > BLOCK) {
            this.blocks.push(new Uint8Array(BLOCK));
            this.used = 0;
        }
        const at = (this.blocks.length - 1) * BLOCK + this.used;
        this.used += SLICES[level];
        this.blocks[this.blocks.length - 1][this.used - 1] = 16 + level;
        return at;
    }

    /** Write a number at the end of a list, seven bits per byte. Returns the new end. */
    private put(tail: number, value: number): number {
        for (;;) {
            let block = this.blocks[tail >>> BLOCK_BITS], i = tail & MASK;
            if (block[i]) {
                const address = this.slice(Math.min(block[i] - 15, SLICES.length - 1));
                const next = this.blocks[address >>> BLOCK_BITS], start = address & MASK;
                for (let k = 0; k < 3; k++) next[start + k] = block[i - 3 + k];
                for (let k = 0; k < 4; k++) block[i - 3 + k] = address >>> (8 * k);
                block = next;
                i = start + 3;
                tail = address + 3;
            }
            tail++;
            if (value < 128) {
                block[i] = value;
                return tail;
            }
            block[i] = value | 128;
            value >>>= 7;
        }
    }
}

/** Numbers one after another, seven bits per byte. */
class NumberLog {
    private readonly blocks: Uint8Array[] = [];
    length = 0;

    add(value: number): void {
        for (let more = true; more; value >>>= 7) {
            const i = this.length++ & MASK;
            if (!i) this.blocks.push(new Uint8Array(BLOCK));
            more = value > 127;
            this.blocks[this.blocks.length - 1][i] = more ? value | 128 : value;
        }
    }

    each(from: number, to: number, visit: (value: number) => void): void {
        for (let i = from, value = 0, shift = 0; i < to; i++) {
            const byte = this.blocks[i >>> BLOCK_BITS][i & MASK];
            value |= (byte & 127) << shift;
            shift += 7;
            if (byte > 127) continue;
            visit(value);
            value = shift = 0;
        }
    }
}

function grown(column: Uint32Array) {
    const next = new Uint32Array(Math.ceil(column.length * 1.5));
    next.set(column);
    return next;
}

/** Odd numbers that change in every run: with fixed ones, a file could be written to send all its pairs to the same place. */
const odd = () => Math.random() * 2 ** 32 | 1;
const FIRST = odd(), SECOND = odd();
/** In place of the second word of a pair whose text is a word by itself. */
const ALONE = 0xffffffff;
/** A term without letters or digits, like `...` or `__`. */
const isMark = (term: string) => term[0] === "." || term[0] === "_";

/**
 * What was indexed since the last packing. The first indexing of a huge project puts everything here: with a Map or
 * a Set for every word and pair, one of 30,000 files ran out of memory. Passages are only added; a deleted one stays
 * hidden in the lists until they are packed or compacted.
 */
export class LiveKeywords {
    /** The number of each word, in order of appearance, and its text. */
    readonly words = new Map<string, number>();
    readonly names: string[] = [];
    readonly postings = new PostingLists();
    readonly pairs = new PostingLists();
    /** The first passage of each row. */
    readonly rows = new Map<number, number>();
    readonly files: string[] = [];
    /** Of each passage: its document (-1 once deleted), how many terms it has and the number of its file. */
    readonly docs: number[] = [];
    readonly lengths: number[] = [];
    readonly fileIds: number[] = [];
    /** Terms of all the passages, and of the deleted ones. */
    terms = 0;
    hidden = 0;

    private readonly fileNumbers = new Map<string, number>();
    /** The distinct words of each passage, one passage after another, and where each one starts. */
    private readonly log = new NumberLog();
    private readonly starts: number[] = [];
    /** Of each word: the rows with it (packed ones included), the last row counted and its uses in the passage being added. */
    private rowsWith: number[] = [];
    private readonly lastRow: number[] = [];
    private readonly uses: number[] = [];
    private row = 0;
    /** The two words of each pair, and a hash table of pair numbers from 1. */
    private pairWords = new Uint32Array(2 * 64);
    private table = new Uint32Array(128);

    /** `packedRows`: how many rows of the packed index have a word. */
    constructor(private readonly packedRows: (word: string) => number) {}

    /** The number of a word, which is new if it had none. */
    number(word: string): number {
        let id = this.words.get(word);
        if (id === undefined) {
            id = this.postings.create();
            this.words.set(word, id);
            this.names.push(word);
            this.rowsWith.push(this.packedRows(word));
            this.lastRow.push(0);
            this.uses.push(0);
        }
        return id;
    }

    /** Rows with a word now, or undefined if nothing with it changed since the last packing. */
    frequency(word: string): number | undefined {
        const id = this.words.get(word);
        return id === undefined ? undefined : this.rowsWith[id];
    }

    /** A packed row that had this word was deleted. */
    forget(word: string): void {
        this.rowsWith[this.number(word)]--;
    }

    pathOf(row: number): string | undefined {
        const passage = this.rows.get(row);
        return passage === undefined ? undefined : this.files[this.fileIds[passage]];
    }

    /** Add a passage by the numbers of its terms. Those of a row come one after another. */
    add(doc: number, terms: readonly number[], file: string): void {
        const passage = this.place(doc, terms.length, file);
        for (const word of terms) if (!this.uses[word]++) this.log.add(word);
        this.wordsOf(passage, word => {
            this.postings.add(word, passage, this.uses[word]);
            this.uses[word] = 0;
            if (this.firstInRow(word)) this.rowsWith[word]++;
        });
        for (let i = 1; i < terms.length; i++) {
            const pair = this.pair(terms[i - 1], terms[i]);
            if (!this.pairs.endsWith(pair, passage)) this.pairs.add(pair, passage, 1);
        }
    }

    /** Hide a row, with every passage of it. */
    remove(row: number): { count: number; length: number } | undefined {
        const first = this.rows.get(row);
        if (first === undefined) return;
        this.rows.delete(row);
        this.row++;
        let count = 0, length = 0;
        for (let p = first; this.docs[p] === row + count * ROW_SPAN; p++) {
            this.docs[p] = -1;
            length += this.lengths[p];
            count++;
            this.wordsOf(p, word => { if (this.firstInRow(word)) this.rowsWith[word]--; });
        }
        this.hidden += length;
        return { count, length };
    }

    /** The passages of a list that are not hidden, in the order they were added. */
    each(lists: PostingLists, list: number, visit: (passage: number, times: number) => void): void {
        lists.each(list, (passage, times) => { if (this.docs[passage] >= 0) visit(passage, times); });
    }

    /** The list of a pair of terms, if any passage had it. */
    findPair(first: string, second: string): number | undefined {
        const alone = isMark(first) && isMark(second);
        const a = this.words.get(alone ? `${first}_${second}` : first), b = alone ? ALONE : this.words.get(second);
        if (a === undefined || b === undefined) return;
        const pair = this.table[this.find(a, b)];
        return pair ? pair - 1 : undefined;
    }

    pairName(pair: number): string {
        const a = this.names[this.pairWords[2 * pair]], b = this.pairWords[2 * pair + 1];
        return b === ALONE ? a : `${a}_${this.names[b]}`;
    }

    /** The same index without the hidden passages. */
    compact(): LiveKeywords {
        const next = new LiveKeywords(this.packedRows), moved = new Uint32Array(this.docs.length);
        for (const word of this.names) next.number(word);
        next.rowsWith = this.rowsWith;
        for (let p = 0; p < this.docs.length; p++) {
            if (this.docs[p] < 0) continue;
            moved[p] = next.place(this.docs[p], this.lengths[p], this.files[this.fileIds[p]]);
            this.wordsOf(p, word => next.log.add(word));
        }
        for (let word = 0; word < this.names.length; word++) {
            this.each(this.postings, word, (p, times) => next.postings.add(word, moved[p], times));
        }
        for (let pair = 0; pair < this.pairs.count; pair++) {
            const a = this.pairWords[2 * pair], b = this.pairWords[2 * pair + 1];
            this.each(this.pairs, pair, p => next.pairs.add(next.numberPair(a, b), moved[p], 1));
        }
        return next;
    }

    private place(doc: number, terms: number, file: string): number {
        let id = this.fileNumbers.get(file);
        if (id === undefined) {
            id = this.files.length;
            this.fileNumbers.set(file, id);
            this.files.push(file);
        }
        const passage = this.docs.length;
        if (doc < ROW_SPAN) {
            this.rows.set(doc, passage);
            this.row++;
        }
        this.docs.push(doc);
        this.lengths.push(terms);
        this.fileIds.push(id);
        this.starts.push(this.log.length);
        this.terms += terms;
        return passage;
    }

    private wordsOf(passage: number, visit: (word: number) => void): void {
        this.log.each(this.starts[passage], this.starts[passage + 1] ?? this.log.length, visit);
    }

    /** A word counts once per row, however many of its passages have it. */
    private firstInRow(word: number): boolean {
        const first = this.lastRow[word] !== this.row;
        this.lastRow[word] = this.row;
        return first;
    }

    /** Pairs are told apart by their text, `a_b`. That of two marks can be read in more than one way: it is a word by itself. */
    private pair(a: number, b: number): number {
        const first = this.names[a], second = this.names[b];
        return isMark(first) && isMark(second)
            ? this.numberPair(this.number(`${first}_${second}`), ALONE)
            : this.numberPair(a, b);
    }

    private numberPair(a: number, b: number): number {
        const at = this.find(a, b);
        if (this.table[at]) return this.table[at] - 1;
        const pair = this.pairs.create();
        if (2 * pair + 2 > this.pairWords.length) this.pairWords = grown(this.pairWords);
        this.pairWords[2 * pair] = a;
        this.pairWords[2 * pair + 1] = b;
        this.table[at] = pair + 1;
        if (4 * pair > 3 * this.table.length) {
            this.table = new Uint32Array(2 * this.table.length);
            for (let i = 0; i <= pair; i++) this.table[this.find(this.pairWords[2 * i], this.pairWords[2 * i + 1])] = i + 1;
        }
        return pair;
    }

    /** Where a pair is in the table, or the free place it would take. */
    private find(a: number, b: number): number {
        let hash = Math.imul(a, FIRST) ^ Math.imul(b, SECOND);
        hash = Math.imul(hash ^ hash >>> 15, 0x2c1b3c6d);
        const mask = this.table.length - 1;
        for (let at = (hash ^ hash >>> 13) & mask; ; at = (at + 1) & mask) {
            const pair = this.table[at];
            if (!pair || (this.pairWords[2 * pair - 2] === a && this.pairWords[2 * pair - 1] === b)) return at;
        }
    }
}
