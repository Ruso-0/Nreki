import type { BigIntStats } from "node:fs";
import type { ReadChecks } from "../utils/safe-read.js";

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

    clear(): void {
        this.entries.clear();
        this.units = 0;
    }

    /** A previous read can prove absence only. Positive candidates always
     * pass the full open/identity/size gate again, including nonindexed text. */
    async excludes(
        root: string, file: string, textFile: boolean, checks: ReadChecks,
        candidate: (text: string) => boolean,
    ): Promise<boolean> {
        const prior = this.entries.get(file);
        if (!prior || prior.textFile !== textFile || candidate(prior.text)) return false;
        return await checks.unchanged(root, file, prior.opened) && this.entries.get(file) === prior;
    }

    keep(file: string, textFile: boolean, text: string, opened: BigIntStats | undefined): void {
        this.drop(file);
        if (!opened || this.entries.size >= MAX_FILES || this.units + text.length > MAX_UNITS) return;
        this.entries.set(file, { textFile, text, opened });
        this.units += text.length;
    }
}
