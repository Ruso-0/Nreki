// Regenerable local data only. Never parse a payload before authenticating it.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { unsafeWriteTarget, writeStateFile } from "../utils/path-jail.js";
import { signState, verifyState } from "../utils/trust.js";

const FORMAT = 3;
const TOKENIZER = "keyword-v1:code-tokenize+porter+passages";
const MAX_BYTES = 32 * 1024 * 1024;
export const MAX_KEYWORD_ROWS = 8192;

export interface KeywordIdentity {
    owner: string;
    root: string;
    schema: string;
    generation: string;
    rows: string;
}

export interface FrozenKeywords {
    rowCount: number;
    documents: [number, string, string, number][];
    passages: [number, number][];
    frequencies: [string, number][];
    words: string[];
    bigrams: string[];
}

// A sorted on-disk list of ASCII keys, one tab and their numeric postings.
// Materialize a Map or Set only for terms touched by a query or an edit.
// An undefined entry shadows an on-disk list deleted by the live index.
export class Postings<T extends Map<number, number> | Set<number>> {
    private readonly current = new Map<string, T | undefined>();
    private frozen: string[] = [];

    constructor(private readonly unpack: (numbers: number[]) => T) {}

    restore(frozen: string[]): void {
        this.frozen = frozen;
    }

    get(key: string): T | undefined {
        const hit = this.current.get(key);
        if (hit || !this.frozen.length || this.current.has(key)) return hit;
        const record = this.record(key);
        if (!record) return;
        const value = this.unpack(record.slice(key.length + 1).split(",").map(Number));
        this.current.set(key, value);
        return value;
    }

    private record(key: string): string | undefined {
        const prefix = key + "\t";
        let low = 0, high = this.frozen.length;
        while (low < high) {
            const mid = (low + high) >>> 1;
            if (this.frozen[mid] < prefix) low = mid + 1;
            else high = mid;
        }
        const record = this.frozen[low];
        return record?.startsWith(prefix) ? record : undefined;
    }

    set(key: string, value: T): void { this.current.set(key, value); }

    delete(key: string): void {
        if (this.record(key)) this.current.set(key, undefined);
        else this.current.delete(key);
    }

    freeze(): string[] {
        const records = this.frozen.filter(line => !this.current.has(line.slice(0, line.indexOf("\t"))));
        for (const [key, value] of this.current) {
            if (value) records.push(key + "\t" + [...value].join(","));
        }
        return records.sort();
    }
}

function digest(body: Uint8Array): string {
    return crypto.createHash("sha256").update(body).digest("hex");
}

export function readKeywords(file: string, identity: KeywordIdentity): FrozenKeywords | null {
    const root = path.dirname(path.dirname(file));
    if (unsafeWriteTarget(root, file)) return null;
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size <= 64 || stat.size > MAX_BYTES + 64) return null;
    const data = Buffer.allocUnsafe(stat.size);
    const fd = fs.openSync(file, "r");
    try {
        const opened = fs.fstatSync(fd);
        if (opened.size !== stat.size || opened.ino !== stat.ino ||
            fs.readSync(fd, data, 0, data.length, 0) !== data.length) return null;
    } finally {
        fs.closeSync(fd);
    }
    const body = data.subarray(64);
    if (!verifyState("keyword-snapshot", digest(body), data.toString("utf8", 0, 64))) return null;
    const image: { format: number; tokenizer: string; identity: KeywordIdentity; index: FrozenKeywords } =
        JSON.parse(body.toString("utf8"));
    if (image.format !== FORMAT || image.tokenizer !== TOKENIZER ||
        JSON.stringify(image.identity) !== JSON.stringify(identity)) return null;
    return image.index;
}

export function writeKeywords(file: string, identity: KeywordIdentity, index: FrozenKeywords): void {
    const body = Buffer.from(JSON.stringify({ format: FORMAT, tokenizer: TOKENIZER, identity, index }));
    if (body.length > MAX_BYTES) return;
    const tag = signState("keyword-snapshot", digest(body));
    writeStateFile(path.dirname(path.dirname(file)), file, Buffer.concat([Buffer.from(tag), body]), 0o600);
}
