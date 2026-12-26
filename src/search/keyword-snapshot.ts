// Regenerable local data only. Never parse a payload before authenticating it.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isJsonObject, type Json } from "../utils/json.js";
import { unsafeWriteTarget } from "../utils/path-jail.js";
import { signState, verifyState } from "../utils/trust.js";
import type { FrozenKeywords } from "./keyword-flat.js";

const FORMAT = 4;
const TOKENIZER = "keyword-v1:code-tokenize+porter+passages";
// 269,650 TypeScript rows need ~119 MiB before the reverse lists and file table.
export const MAX_KEYWORD_ROWS = 327_680;
const MAX_BYTES = 192 * 1024 * 1024;
const TAG_BYTES = 64;
const HEADER_START = TAG_BYTES + 4;
const HEADER_LIMIT = 256 * 1024;
const BLOCK = 512 * 1024;
const SLICE_MS = 6;

export interface KeywordIdentity {
    owner: string;
    root: string;
    schema: string;
    generation: string;
    rows: string;
}

interface Header {
    format: number;
    tokenizer: string;
    identity: KeywordIdentity;
    endian: string;
    rowCount: number;
    docs: number;
    files: number;
    words: number;
    pairs: number;
    wordDocs: number;
    pairDocs: number;
}

const isCount = (value: Json | undefined): value is number =>
    typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 0xffffffff;

/** The sizes that a header gives; null when it is of another index, version or machine. */
function sizesIn(header: Json, identity: KeywordIdentity): Pick<Header, "rowCount" | "docs" | "files" | "words" | "pairs" | "wordDocs" | "pairDocs"> | null {
    if (!isJsonObject(header) || !isJsonObject(header.identity)) return null;
    if (header.format !== FORMAT || header.tokenizer !== TOKENIZER || header.endian !== os.endianness() ||
        header.identity.root !== identity.root || header.identity.owner !== identity.owner ||
        header.identity.schema !== identity.schema || header.identity.generation !== identity.generation ||
        header.identity.rows !== identity.rows) return null;
    const { rowCount, docs, files, words, pairs, wordDocs, pairDocs } = header;
    return isCount(rowCount) && isCount(docs) && isCount(files) && isCount(words) && isCount(pairs) && isCount(wordDocs) &&
        isCount(pairDocs) && rowCount <= docs ? { rowCount, docs, files, words, pairs, wordDocs, pairDocs } : null;
}

const aligned = (n: number) => Math.ceil(n / 8) * 8;

// The state directory is next to the database, which can live outside the
// indexed tree. The signed identity separately binds that tree's exact root.
function stillNamed(root: string, file: string, opened: fs.BigIntStats): boolean {
    if (unsafeWriteTarget(root, file)) return false;
    const entry = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
    return !!entry && entry.isFile() && entry.dev === opened.dev && entry.ino === opened.ino;
}

/** [64 hex digits][uint32 LE JSON byte count][JSON][zero pad to 8]
 *  [native Float64 and Uint32 columns][length-prefixed dictionaries].
 *  Authenticate the same allocation the numeric views will use. An untrusted
 *  length in the file must never determine the initial allocation. */
export function* readKeywords(file: string, identity: KeywordIdentity): Generator<void, FrozenKeywords | null, void> {
    const root = path.dirname(path.dirname(file));
    try {
        if (unsafeWriteTarget(root, file)) return null;
        const stat = fs.lstatSync(file, { bigint: true });
        const size = Number(stat.size);
        if (!stat.isFile() || size <= HEADER_START || size > MAX_BYTES) return null;
        const hash = crypto.createHash("sha256");
        const fd = fs.openSync(file, "r");
        let data: Buffer;
        try {
            const opened = fs.fstatSync(fd, { bigint: true });
            if (opened.dev !== stat.dev || opened.ino !== stat.ino || opened.size !== stat.size) return null;
            data = Buffer.allocUnsafeSlow(size); // unpooled, 8-byte aligned
            let until = performance.now() + SLICE_MS;
            for (let at = 0; at < size;) {
                const n = fs.readSync(fd, data, at, Math.min(size - at, BLOCK), at);
                if (!n) return null;
                hash.update(data.subarray(Math.max(at, TAG_BYTES), at + n));
                at += n;
                if (performance.now() >= until) {
                    yield;
                    until = performance.now() + SLICE_MS;
                }
            }
            if (fs.fstatSync(fd, { bigint: true }).size !== stat.size || !stillNamed(root, file, opened)) return null;
        } finally {
            fs.closeSync(fd);
        }
        if (!verifyState("keyword-snapshot", hash.digest("hex"), data.toString("latin1", 0, TAG_BYTES))) return null;
        return yield* decode(data, identity);
    } catch {
        return null; // Absent, invalid or concurrently replaced: rebuild from SQLite.
    }
}

function* decode(data: Buffer, identity: KeywordIdentity): Generator<void, FrozenKeywords | null, void> {
    const n = data.readUInt32LE(TAG_BYTES);
    if (n > HEADER_LIMIT || HEADER_START + n > data.length) return null;
    const h = sizesIn(JSON.parse(data.toString("utf8", HEADER_START, HEADER_START + n)), identity);
    if (!h) return null;

    // Column lengths are determined by the dimensions, not arbitrary offsets
    // from disk. Typed array constructors reject any column outside the file.
    let at = aligned(HEADER_START + n);
    const docs = new Float64Array(data.buffer, data.byteOffset + at, h.docs);
    at += docs.byteLength;
    const column = (count: number) => {
        const view = new Uint32Array(data.buffer, data.byteOffset + at, count);
        at += view.byteLength;
        return view;
    };
    const lengths = column(h.docs), fileIds = column(h.docs);
    const wordOffsets = column(h.words + 1), wordDocs = column(h.wordDocs), tf = column(h.wordDocs);
    const df = column(h.words), pairOffsets = column(h.pairs + 1), pairDocs = column(h.pairDocs);
    const reverseOffsets = column(h.docs + 1), reverseWords = column(h.wordDocs);

    let until = performance.now() + SLICE_MS;
    function* strings(count: number, encoding: BufferEncoding): Generator<void, string[], void> {
        if (4 * count > data.length - at) throw new Error("Truncated dictionary");
        const values = new Array<string>(count);
        for (let i = 0; i < count; i++) {
            const length = data.readUInt32LE(at);
            at += 4;
            if (length > data.length - at || (encoding === "utf16le" && length % 2)) throw new Error("Invalid string length");
            values[i] = data.toString(encoding, at, at + length);
            at += length;
            if ((i & 2047) === 0 && performance.now() >= until) {
                yield;
                until = performance.now() + SLICE_MS;
            }
        }
        return values;
    }
    const files = yield* strings(h.files, "utf16le");
    const words = yield* strings(h.words, "utf8");
    const pairs = yield* strings(h.pairs, "utf8");
    if (at !== data.length) return null;
    return { rowCount: h.rowCount, docs, lengths, fileIds, files, words, wordOffsets, wordDocs, tf, df,
        pairs, pairOffsets, pairDocs, reverseOffsets, reverseWords };
}

function* blocks(identity: KeywordIdentity, index: FrozenKeywords): Generator<Buffer, void, void> {
    const { rowCount, docs, lengths, fileIds, files, words, wordOffsets, wordDocs, tf, df,
        pairs, pairOffsets, pairDocs, reverseOffsets, reverseWords } = index;
    const header: Header = {
        format: FORMAT, tokenizer: TOKENIZER, identity, endian: os.endianness(), rowCount,
        docs: docs.length, files: files.length, words: words.length, pairs: pairs.length,
        wordDocs: wordDocs.length, pairDocs: pairDocs.length,
    };
    const json = Buffer.from(JSON.stringify(header));
    if (json.length > HEADER_LIMIT) throw new Error("Oversized keyword header");
    const prefix = Buffer.alloc(aligned(4 + json.length));
    prefix.writeUInt32LE(json.length);
    json.copy(prefix, 4);
    yield prefix;
    for (const c of [docs, lengths, fileIds, wordOffsets, wordDocs, tf, df, pairOffsets, pairDocs, reverseOffsets, reverseWords]) {
        yield Buffer.from(c.buffer, c.byteOffset, c.byteLength);
    }

    // Paths preserve every JS code unit. Tokens are ASCII. A byte count
    // precedes each entry, including empty strings, newlines and NULs.
    const scratch = Buffer.allocUnsafe(BLOCK);
    for (const [strings, encoding] of [[files, "utf16le"], [words, "utf8"], [pairs, "utf8"]] as const) {
        let used = 0;
        for (let i = 0; i < strings.length; i++) {
            const value = strings[i];
            const length = Buffer.byteLength(value, encoding);
            if (used && (used + 4 + length > BLOCK || !(i % 4096))) {
                yield scratch.subarray(0, used);
                used = 0;
            }
            scratch.writeUInt32LE(length, used);
            used += 4;
            if (length > BLOCK - 4) {
                yield scratch.subarray(0, used);
                used = 0;
                yield Buffer.from(value, encoding);
            } else {
                used += scratch.write(value, used, length, encoding);
            }
        }
        if (used) yield scratch.subarray(0, used);
    }
}

/** A cancelled generator must be closed with return() (also done by for-of
 * on break). Never unlink a temp created by a different writer. */
export function* writeKeywords(file: string, identity: KeywordIdentity, index: FrozenKeywords,
    current: () => boolean, commit: (publish: () => void) => boolean): Generator<void, boolean | "oversized", void> {
    const root = path.dirname(path.dirname(file));
    const temp = `${file}.${crypto.randomBytes(12).toString("hex")}.tmp`;
    let fd: number | undefined, opened: fs.BigIntStats | undefined;
    let published = false;
    try {
        if (!current() || unsafeWriteTarget(root, file)) return false;
        fs.mkdirSync(path.dirname(file), { recursive: true });
        if (unsafeWriteTarget(root, temp)) return false;
        fd = fs.openSync(temp, "wx", 0o600);
        opened = fs.fstatSync(fd, { bigint: true });
        const hash = crypto.createHash("sha256");
        let position = TAG_BYTES, until = performance.now() + SLICE_MS;
        for (const block of blocks(identity, index)) {
            if (position + block.length > MAX_BYTES) return "oversized";
            for (let at = 0; at < block.length;) {
                const n = fs.writeSync(fd, block, at, Math.min(BLOCK, block.length - at), position);
                if (!n) return false;
                hash.update(block.subarray(at, at + n));
                position += n;
                at += n;
                if (performance.now() >= until) {
                    yield;
                    if (!current()) return false;
                    until = performance.now() + SLICE_MS;
                }
            }
        }
        yield;
        if (!current()) return false;
        const tag = Buffer.from(signState("keyword-snapshot", hash.digest("hex")), "ascii");
        if (fs.writeSync(fd, tag, 0, tag.length, 0) !== TAG_BYTES || fs.fstatSync(fd).size !== position) return false;
        fs.closeSync(fd);
        fd = undefined;
        if (!current() || unsafeWriteTarget(root, file) || !stillNamed(root, temp, opened)) return false;
        published = commit(() => fs.renameSync(temp, file));
        return published;
    } catch {
        // A failed optional write must leave the previous snapshot available.
        return false;
    } finally {
        if (fd !== undefined) {
            try { fs.closeSync(fd); } catch { /* best effort after a disk error */ }
        }
        if (opened && !published) {
            try { if (stillNamed(root, temp, opened)) fs.unlinkSync(temp); } catch { /* already gone or inaccessible */ }
        }
    }
}
