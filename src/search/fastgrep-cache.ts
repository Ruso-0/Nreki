import type { FastGrepCacheRow, NrekiDB } from "../database.js";

// Singleton para slots tombstoneados. Cero alocaciones por
// tombstone (el patrón new Uint32Array(0) cada vez sería
// wasteful en sesiones con muchos saves del watcher).
const EMPTY_U32 = new Uint32Array(0);
const TOMBSTONE_COUNT_FLOOR = 1000;
const TOMBSTONE_RATIO_THRESHOLD = 0.50;

export class FastGrepRAMCache {
    public chunkIds = new Uint32Array(0);
    public startLines = new Uint32Array(0);
    public startIndexes = new Uint32Array(0);
    public endIndexes = new Uint32Array(0);
    public rawCodes: string[] = [];
    public paths: string[] = [];
    public symbols: string[] = [];
    public lineMaps: Uint32Array[] = [];
    public tombstoneCount: number = 0;
    /** Bumped by every change of the slots: append, tombstone, compact, clear, populate. */
    public version = 0;
    /** Bumped when slot indexes move or every slot is replaced (compact, clear, populate). */
    private generation = 0;
    /** Only files being read need a ticket. Dropping it invalidates outstanding reads. */
    private readonly reads = new Map<string, number>();
    private nextRevision = 0;
    /**
     * Literal fast_grep reads each file's physical text (14.1). A text is kept until its file's
     * slots change, with the slots that still slice it out (`holders`, see keepText).
     */
    private texts = new Map<string, { text: string; holders: number[]; generation: number }>();
    private readonly liveSlots = new Map<string, number[]>();
    // A chunk can be empty without being a tombstone. It must be removed with
    // its path, but must not affect search order or appear in slotsByFile().
    private readonly emptySlots = new Map<string, number[]>();

    get size(): number {
        return this.rawCodes.length;
    }

    /** Live view in cache order. Readers must not modify it. */
    slotsByFile(): Map<string, number[]> {
        return this.liveSlots;
    }

    private indexSlot(i: number): void {
        const slots = this.rawCodes[i] ? this.liveSlots : this.emptySlots;
        const file = this.paths[i];
        const list = slots.get(file);
        if (list) list.push(i);
        else slots.set(file, [i]);
    }

    /** The state a read of `file`'s text must still find to be kept (see keepText). */
    readTicket(file: string): { file: string; revision: number; generation: number } {
        let revision = this.reads.get(file);
        if (revision === undefined) this.reads.set(file, revision = ++this.nextRevision);
        return { file, revision, generation: this.generation };
    }

    /**
     * Keeps a text read with `ticket` when the file's slots did not change since, and returns it
     * with its holders: the slots whose recorded offsets still slice out their code, named before
     * unnamed and smaller first (the order fast_grep names a line's symbol in). Each holder's raw
     * code becomes a slice of the text, which shares its memory. Null when the read is stale: an
     * edit, reindex or reload landed while it was in flight.
     */
    keepText(ticket: { file: string; revision: number; generation: number }, text: string): { text: string; holders: number[] } | null {
        if (ticket.generation !== this.generation || ticket.revision !== this.reads.get(ticket.file)) return null;
        this.reads.delete(ticket.file);
        const entry = { text, holders: this.holdersOf(ticket.file, text), generation: this.generation };
        this.texts.set(ticket.file, entry);
        return entry;
    }

    /** The text kept for `file`, if any; its holders are found again after slots moved (compact). */
    textOf(file: string): { text: string; holders: number[] } | undefined {
        const entry = this.texts.get(file);
        if (entry && entry.generation !== this.generation) {
            entry.holders = this.holdersOf(file, entry.text);
            entry.generation = this.generation;
        }
        return entry;
    }

    private holdersOf(file: string, text: string): number[] {
        const holders: number[] = [];
        for (const i of this.slotsByFile().get(file) ?? []) {
            if (this.endIndexes[i] <= this.startIndexes[i]) continue;
            const slice = text.slice(this.startIndexes[i], this.endIndexes[i]);
            if (slice !== this.rawCodes[i]) continue;
            this.rawCodes[i] = slice;
            holders.push(i);
        }
        return holders.sort((a, b) => Number(!this.symbols[a]) - Number(!this.symbols[b]) ||
            (this.endIndexes[a] - this.startIndexes[a]) - (this.endIndexes[b] - this.startIndexes[b]));
    }

    /** `file`'s slots changed: its kept text no longer matches them. */
    private touch(file: string): void {
        this.reads.delete(file);
        this.texts.delete(file);
    }

    /** A literal read may have caught a transient edit before the source reverted
     * to the indexed bytes. Reject that read while keeping current texts and slots. */
    confirmUnchanged(file: string, text?: string): boolean {
        if (!this.liveSlots.has(file) && !this.emptySlots.has(file)) return false;
        this.reads.delete(file);
        const kept = this.texts.get(file);
        if (kept && text !== undefined && kept.text !== text) this.texts.delete(file);
        return true;
    }

    /** Every slot was replaced or moved. */
    private replaced(dropTexts: boolean): void {
        this.reads.clear();
        this.liveSlots.clear();
        this.emptySlots.clear();
        for (let i = 0; i < this.size; i++) this.indexSlot(i);
        this.generation++;
        this.version++;
        if (dropTexts) this.texts.clear();
    }

    clear(): void {
        this.chunkIds = new Uint32Array(0);
        this.startLines = new Uint32Array(0);
        this.startIndexes = new Uint32Array(0);
        this.endIndexes = new Uint32Array(0);
        this.rawCodes = [];
        this.paths = [];
        this.symbols = [];
        this.lineMaps = [];
        this.tombstoneCount = 0;
        this.replaced(true);
    }

    /** `keep` leaves out rows that must not be served (paths this process can no longer read). */
    populateFromDatabase(db: NrekiDB, keep?: (path: string) => boolean): void {
        const all = db.exportAllChunksForCache();
        const rows = keep ? all.filter(row => keep(row[1])) : all;
        const count = rows.length;

        this.chunkIds = new Uint32Array(count);
        this.startLines = new Uint32Array(count);
        this.startIndexes = new Uint32Array(count);
        this.endIndexes = new Uint32Array(count);
        this.rawCodes = [];
        this.paths = [];
        this.symbols = [];
        this.lineMaps = [];

        for (let i = 0; i < count; i++) {
            const row = rows[i] as FastGrepCacheRow;
            this.chunkIds[i] = row[0];
            this.startLines[i] = row[3];
            this.startIndexes[i] = row[5] ?? 0;
            this.endIndexes[i] = row[6] ?? this.startIndexes[i] + row[4].length;
            this.paths.push(row[1]);
            this.symbols.push(row[2]);
            this.rawCodes.push(row[4]);
            this.lineMaps.push(this.buildLineMap(row[4]));
        }
        this.tombstoneCount = 0;
        this.replaced(true);
    }

    /**
     * Append new chunks to the cache without rebuilding it.
     * Used after incremental indexFile to add freshly-indexed
     * chunks of a single path. The caller is responsible for
     * having tombstoned old slots of that path FIRST (otherwise
     * old + new coexist).
     *
     * Does NOT compact tombstones. Compaction is a separate
     * operation (commit 3).
     */
    appendChunks(rows: FastGrepCacheRow[]): void {
        if (
            this.tombstoneCount >= TOMBSTONE_COUNT_FLOOR &&
            this.tombstoneRatio() >= TOMBSTONE_RATIO_THRESHOLD
        ) {
            this.compact();
        }
        if (rows.length === 0) return;
        const oldSize = this.size;
        const newSize = oldSize + rows.length;

        // Repeated verified batches must not copy every preceding chunk. Public views
        // keep their exact row count while the backing arrays grow geometrically.
        const grow = (view: Uint32Array<ArrayBuffer>) => {
            const capacity = view.buffer.byteLength / Uint32Array.BYTES_PER_ELEMENT;
            if (capacity >= newSize) return new Uint32Array(view.buffer, 0, newSize);
            const storage = new Uint32Array(Math.max(newSize, capacity * 2));
            storage.set(view);
            return storage.subarray(0, newSize);
        };
        const newChunkIds = grow(this.chunkIds);
        const newStartLines = grow(this.startLines);
        const newStartIndexes = grow(this.startIndexes);
        const newEndIndexes = grow(this.endIndexes);

        for (let i = 0; i < rows.length; i++) {
            const row = rows[i];
            const slot = oldSize + i;
            newChunkIds[slot] = row[0];
            newStartLines[slot] = row[3];
            newStartIndexes[slot] = row[5] ?? 0;
            newEndIndexes[slot] = row[6] ?? newStartIndexes[slot] + row[4].length;
            this.paths.push(row[1]);
            this.symbols.push(row[2]);
            this.rawCodes.push(row[4]);
            this.lineMaps.push(this.buildLineMap(row[4]));
            this.indexSlot(slot);
        }

        this.chunkIds = newChunkIds;
        this.startLines = newStartLines;
        this.startIndexes = newStartIndexes;
        this.endIndexes = newEndIndexes;
        for (const file of new Set(rows.map(row => row[1]))) this.touch(file);
        this.version++;
    }

    /** Visit only this file's slots. Even a missing file invalidates in-flight reads. */
    tombstoneByPath(filePath: string): void {
        if (filePath === "") return;
        this.removeSlots(this.liveSlots, filePath);
        this.removeSlots(this.emptySlots, filePath);
        this.touch(filePath);
        this.version++;
    }

    private removeSlots(index: Map<string, number[]>, file: string): void {
        const slots = index.get(file);
        if (!slots) return;
        index.delete(file);
        for (const i of slots) {
            this.rawCodes[i] = "";
            this.paths[i] = "";
            this.symbols[i] = "";
            this.lineMaps[i] = EMPTY_U32;
            this.startLines[i] = 0;
            this.startIndexes[i] = 0;
            this.endIndexes[i] = 0;
            this.chunkIds[i] = 0;
        }
        this.tombstoneCount += slots.length;
    }

    tombstoneRatio(): number {
        if (this.size === 0) return 0;
        return this.tombstoneCount / this.size;
    }

    /**
     * Copy-and-swap to dense arrays, discarding tombstones.
     * Called automatically from appendChunks when the threshold
     * is crossed. Can also be called manually (e.g. tests).
     */
    compact(): void {
        if (this.tombstoneCount === 0) return;
        const liveSize = this.size - this.tombstoneCount;
        if (liveSize < 0) {
            // Defensive: tombstoneCount drift detected, do nothing
            // rather than corrupt cache.
            return;
        }
        const newChunkIds = new Uint32Array(liveSize);
        const newStartLines = new Uint32Array(liveSize);
        const newStartIndexes = new Uint32Array(liveSize);
        const newEndIndexes = new Uint32Array(liveSize);
        const newPaths: string[] = [];
        const newSymbols: string[] = [];
        const newRawCodes: string[] = [];
        const newLineMaps: Uint32Array[] = [];

        let writeIdx = 0;
        for (let i = 0; i < this.size; i++) {
            if (this.paths[i] !== "") {
                newChunkIds[writeIdx] = this.chunkIds[i];
                newStartLines[writeIdx] = this.startLines[i];
                newStartIndexes[writeIdx] = this.startIndexes[i];
                newEndIndexes[writeIdx] = this.endIndexes[i];
                newPaths.push(this.paths[i]);
                newSymbols.push(this.symbols[i]);
                newRawCodes.push(this.rawCodes[i]);
                newLineMaps.push(this.lineMaps[i]);
                writeIdx++;
            }
        }

        this.chunkIds = newChunkIds;
        this.startLines = newStartLines;
        this.startIndexes = newStartIndexes;
        this.endIndexes = newEndIndexes;
        this.paths = newPaths;
        this.symbols = newSymbols;
        this.rawCodes = newRawCodes;
        this.lineMaps = newLineMaps;
        this.tombstoneCount = 0;
        this.replaced(false); // same texts, new slot indexes: holders are found again on use
    }

    private buildLineMap(rawCode: string): Uint32Array {
        const offsets: number[] = [];
        let pos = rawCode.indexOf("\n");
        while (pos !== -1) {
            offsets.push(pos);
            pos = rawCode.indexOf("\n", pos + 1);
        }
        return Uint32Array.from(offsets);
    }

    /**
     * Autotest de integridad. Re-ejecuta el SELECT y compara
     * cada campo del cache contra la fila correspondiente en DB.
     * Lanza Error en cualquier discrepancia.
     *
     * NO usar en hot path. Costoso (full SELECT + N comparaciones
     * de strings). Solo para debugging / autotests post-populate.
     */
    public validateAgainstDatabase(db: NrekiDB): void {
        const rows = db.exportAllChunksForCache();
        if (this.size !== rows.length) {
            throw new Error(`[Validation] Size mismatch: DB=${rows.length}, RAM=${this.size}`);
        }
        for (let i = 0; i < this.size; i++) {
            const r = rows[i];
            if (this.chunkIds[i] !== r[0]) throw new Error(`ID mismatch at index ${i}: DB=${r[0]} RAM=${this.chunkIds[i]}`);
            if (this.paths[i] !== r[1]) throw new Error(`Path mismatch at index ${i}`);
            if (this.symbols[i] !== r[2]) throw new Error(`Symbol mismatch at index ${i}`);
            if (this.startLines[i] !== r[3]) throw new Error(`StartLine mismatch at index ${i}: DB=${r[3]} RAM=${this.startLines[i]}`);
            if (this.startIndexes[i] !== (r[5] ?? 0)) throw new Error(`StartIndex mismatch at index ${i}: DB=${r[5] ?? 0} RAM=${this.startIndexes[i]}`);
            if (this.endIndexes[i] !== (r[6] ?? this.startIndexes[i] + r[4].length)) throw new Error(`EndIndex mismatch at index ${i}: DB=${r[6] ?? this.startIndexes[i] + r[4].length} RAM=${this.endIndexes[i]}`);
            if (this.rawCodes[i] !== r[4]) throw new Error(`RawCode mismatch at index ${i}`);

            const expectedNl = (r[4].match(/\n/g) || []).length;
            if (this.lineMaps[i].length !== expectedNl) {
                throw new Error(`LineMap length mismatch at index ${i}: expected=${expectedNl} got=${this.lineMaps[i].length}`);
            }
        }
    }
}
