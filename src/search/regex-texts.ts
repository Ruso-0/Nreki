import type { BigIntStats } from "node:fs";

/** Account retained payloads per engine. RSS also includes V8, thread stacks,
 * temporary buffers and the existing parser, database and symbol cache. */
export class GrepBudget {
    readonly limitBytes: number;
    private used = 0;

    constructor(setting = process.env.NREKI_FASTGREP_INDEX_MB) {
        const mb = setting?.trim() ? Number(setting) : NaN;
        const bytes = Math.floor(mb * 1024 * 1024);
        this.limitBytes = Number.isSafeInteger(bytes) && bytes >= 0 ? bytes : 128 * 1024 * 1024;
    }

    get usedBytes(): number { return this.used; }

    dropFolded?: () => void;
    dropTokens?: () => void;

    reserve(bytes: number, kind: "folded" | "tokens" | "text" = "text"): boolean {
        if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > this.limitBytes) return false;
        if (kind !== "folded" && bytes > this.limitBytes - this.used) this.dropFolded?.();
        if (kind === "text" && bytes > this.limitBytes - this.used) this.dropTokens?.();
        if (bytes > this.limitBytes - this.used) return false;
        this.used += bytes;
        return true;
    }

    release(bytes: number): void {
        if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > this.used) throw Error("Invalid grep budget release");
        this.used -= bytes;
    }
}

interface Entry { text: string; opened: BigIntStats; textFile: boolean; bytes: number }

// The literal cache follows index revisions. A regex also sees changes *before*
// a watcher event. Keep this bounded evidence separate so a regex can neither
// warm a stale literal result nor cause a subsequent literal to forget its text.
// Charge two bytes per code unit plus a conservative allowance for map entries,
// object headers, the stamp (including BigInts and dates) and the path.
const ENTRY_BYTES = 1536;

export class RegexTexts {
    private readonly entries = new Map<string, Entry>();
    private bytes = 0;
    constructor(readonly budget = new GrepBudget()) {}

    drop(file: string): void {
        const old = this.entries.get(file);
        if (old) {
            this.budget.release(old.bytes);
            this.bytes -= old.bytes;
            this.entries.delete(file);
        }
    }

    revision = 0;

    invalidate(file: string): void {
        this.revision++;
        this.drop(file);
    }

    clear(): void {
        this.revision++;
        this.entries.clear();
        this.budget.release(this.bytes);
        this.bytes = 0;
    }

    /** Only cached negatives may skip an open, and only after a fresh stat.
     * Bound both CPU work and speculative I/O. On cold or dense queries the
     * window is one batch. Adjacent batches share an I/O round for sparse hits. */
    plan(
        files: readonly { file: string; textFile: boolean }[], start: number,
        candidate: ((text: string) => boolean) | null,
    ): Array<BigIntStats | undefined> {
        const negatives: Array<BigIntStats | undefined> = [];
        let reads = 0;
        for (let i = start; i < files.length && i < start + 512; i++) {
            const { file, textFile } = files[i];
            const prior = candidate && this.entries.get(file);
            const absent = prior && prior.textFile === textFile && !candidate(prior.text);
            if (!absent && ++reads > 64) {
                negatives.length -= negatives.length % 64;
                break;
            }
            negatives.push(absent ? prior.opened : undefined);
        }
        return negatives;
    }

    keep(file: string, textFile: boolean, text: string, opened: BigIntStats | undefined): void {
        this.drop(file);
        const bytes = ENTRY_BYTES + 2 * (file.length + text.length);
        if (!opened || !this.budget.reserve(bytes)) return;
        this.entries.set(file, { textFile, text, opened, bytes });
        this.bytes += bytes;
    }
}
