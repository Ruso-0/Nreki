import type { BigIntStats } from "node:fs";


interface Entry { text: string; opened: BigIntStats; textFile: boolean }

// The literal cache follows index revisions. A regex also sees changes *before*
// a watcher event. Keep this bounded evidence separate so a regex can neither
// warm a stale literal result nor cause a subsequent literal to forget its text.
const MAX_UNITS = 32 * 1024 * 1024;
const MAX_FILES = 32_768;

export class RegexTexts {
    private readonly entries = new Map<string, Entry>();
    private units = 0;

    drop(file: string): void {
        const old = this.entries.get(file);
        if (old) {
            this.units -= old.text.length;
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
        this.units = 0;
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
        if (!opened || this.entries.size >= MAX_FILES || this.units + text.length > MAX_UNITS) return;
        this.entries.set(file, { textFile, text, opened });
        this.units += text.length;
    }
}
