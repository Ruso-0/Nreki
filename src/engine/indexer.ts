/**
 * indexer.ts - Indexing pipeline for NREKI (v8.5+).
 *
 * Write side: file watching, AST parsing, embedding generation, batch storage.
 * Extracted from engine.ts to enforce Single Responsibility.
 */

import fs from "fs";
import path from "path";
import { isInsidePath, ProjectFilter, walkProjectFiles } from "../utils/project-filter.js";
import type { NrekiDB } from "../database.js";
import type { ASTParser, ParseResult } from "../parser.js";
import { shouldProcess } from "../utils/file-filter.js";
import { safePath } from "../utils/path-jail.js";
import { caseInsensitiveFs, onDiskCase } from "../utils/path-case.js";
import { qualifiedNames } from "../utils/engram-identity.js";
import { readSource } from "../utils/read-source.js";
import { logger } from "../utils/logger.js";
import type { EngineConfig } from "../engine-types.js";
import { isPermissionError, messageOf } from "../utils/errors.js";

/**
 * What a reconcile must also find unchanged, besides size and mtime, before it
 * skips reading a file: the change time, which no tool can set back the way
 * `touch -d` or `utimes` sets mtime, and the file's identity, which a replacing
 * rename changes.
 */
export function statKeyOf(stat: fs.Stats): string {
    return `${stat.ctimeMs}:${stat.ino}`;
}

/** Coarse file-system clocks tick every 1 s (ext3, HFS+) or 2 s (FAT). */
const SETTLE_MS = 3000;

/**
 * The key stored for a file that was just read. A file whose last change is that
 * recent may be rewritten within the same clock tick, leaving every stat field
 * equal (git's "racily clean" entries): it gets no key, so it is read again.
 */
function storedStatKey(stat: fs.Stats): string {
    return Date.now() - Math.max(stat.mtimeMs, stat.ctimeMs) >= SETTLE_MS ? statKeyOf(stat) : "";
}

export interface IndexFileOptions {
    /** Compare the content hash even when the stat matches the index row
     *  (an explicit change event: the file did change, whatever its stat says). */
    verifyContent?: boolean;
}

/** null removes the file. An unchanged row can keep its published grep slots. */
export type IndexFileResult = ParseResult | null | { unchanged: true; text?: string };

export interface IndexProgress {
    walkMs: number; reconcileMs: number; parseCount: number; filesIndexed: number; filesVerified: number;
    totalFiles: number | null; filesSkippedGitignore: number; unreadable: number;
}

export const newIndexProgress = (): IndexProgress => ({
    walkMs: 0, reconcileMs: 0, parseCount: 0, filesIndexed: 0, filesVerified: 0,
    totalFiles: null, filesSkippedGitignore: 0, unreadable: 0,
});

export class IndexPipeline {
    readonly verified = new Set<string>();
    /** Folders and files the last reconciliation could not read (EACCES/EPERM), resolved.
     * Their rows stay in SQLite, since lost access is not a deletion, but are not served. */
    readonly unreadable = new Set<string>();
    /** Resolved directory paths pruned during reconciliation because they hold their own `.git`. */
    readonly nestedGitRepos = new Set<string>();
    progress = newIndexProgress();
    constructor(
        private db: NrekiDB,
        private parser: ASTParser,
        private config: Required<EngineConfig>,
        private initCore: () => Promise<void>,
        private publishVerified: (paths: string[]) => void,
        /** Retries, later and off the event loop, a reconciliation save that failed. */
        private retrySave: () => void,
    ) {}

    async indexFile(filePath: string, options: IndexFileOptions = {}): Promise<IndexFileResult> {
        await this.initCore();
        try {
            if (!this.isIndexable(filePath)) {
                this.db.clearChunks(filePath);
                return null;
            }
            const stat = fs.statSync(filePath);
            if (!shouldProcess(filePath, stat.size).process) {
                this.db.clearChunks(filePath);
                return null;
            }
            if (!options.verifyContent && this.db.fileUnchangedByStat(filePath, stat.mtimeMs, stat.size, statKeyOf(stat))) {
                return { unchanged: true };
            }
            const content = readSource(filePath);
            const statKey = storedStatKey(stat);
            if (!this.db.fileNeedsUpdate(filePath, content)) {
                this.db.touchFileStat(filePath, stat.mtimeMs, stat.size, statKey);
                return { unchanged: true, text: content };
            }
            const ext = path.extname(filePath).toLowerCase();
            if (!this.parser.isSupported(ext)) {
                return await this.indexPlaintextFallback(filePath, content, ext, stat.mtimeMs, stat.size, statKey);
            }
            return await this.indexAstChunks(filePath, content, stat.mtimeMs, stat.size, statKey);
        } catch (error) {
            await this.initCore();
            // A file that exists but cannot be read keeps its rows; the caller stops serving them.
            if (!isPermissionError(error)) this.db.clearChunks(filePath);
            throw error;
        }
    }

    /** Regular file whose real location is inside the project and not sensitive (.env, keys…). */
    private isIndexable(filePath: string): boolean {
        try {
            if (fs.lstatSync(filePath).isSymbolicLink()) return false;
            safePath(this.config.watchPaths[0] ?? process.cwd(), filePath);
            return true;
        } catch (error) {
            if (isPermissionError(error)) throw error;
            return false;
        }
    }

    private async indexPlaintextFallback(
        filePath: string,
        content: string,
        ext: string,
        mtimeMs: number = 0,
        size: number = -1,
        statKey: string = "",
    ): Promise<ParseResult> {
        const lines = content.split("\n");
        const lineCount = lines.length;
        const preview = lines
            .map(l => l.trim())
            .filter(l => l.length > 0)
            .slice(0, 3)
            .join(" ")
            .slice(0, 200);
        const shorthand = preview
            ? `[file] ${path.basename(filePath)} (${lineCount} lines) — ${preview}`
            : `[file] ${path.basename(filePath)} (${lineCount} lines)`;

        this.db.clearChunks(filePath);

        this.db.insertChunk(filePath, shorthand, content, "file", 1, lineCount, 0, content.length);
        this.db.upsertFile(filePath, this.db.hashContent(content), mtimeMs, size, statKey);

        return {
            filePath,
            chunks: [{ shorthand, rawCode: content, nodeType: "file", startLine: 1, endLine: lineCount, startIndex: 0, endIndex: content.length, symbolName: "" }],
            totalLines: lineCount,
            language: ext.slice(1),
        };
    }

    /** Extract top-of-file header comments (up to first 25 lines). */
    private extractFileHeaderComment(lines: string[]): string {
        const collected: string[] = [];
        let inBlock = false;
        const maxScan = Math.min(lines.length, 25);
        for (let i = 0; i < maxScan; i++) {
            const trimmed = lines[i].trim();
            if (!inBlock) {
                if (trimmed === "" || trimmed.startsWith("#!")) continue;
                if (trimmed.startsWith("//") || trimmed.startsWith("#")) {
                    collected.push(trimmed.replace(/^(?:\/\/|#)+\s*/, ""));
                    continue;
                }
                if (trimmed.startsWith("/*")) {
                    inBlock = true;
                    const cleaned = trimmed.replace(/^\/\*+\s*/, "").replace(/\*+\/\s*$/, "").trim();
                    if (cleaned) collected.push(cleaned);
                    if (trimmed.includes("*/")) inBlock = false;
                    continue;
                }
                break;
            } else {
                const cleaned = trimmed.replace(/^\*+\/?\s*/, "").replace(/\*+\/\s*$/, "").trim();
                if (cleaned) collected.push(cleaned);
                if (trimmed.includes("*/")) inBlock = false;
            }
        }
        return collected.join(" ").slice(0, 600);
    }

    /** Extract contiguous comment block immediately preceding a 1-based startLine. */
    private extractPrecedingComment(lines: string[], startLine: number): string {
        const collected: string[] = [];
        let idx = startLine - 2; // 0-based line immediately above startLine
        // Allow skipping decorator lines (@...) right above declaration
        while (idx >= 0 && lines[idx].trim().startsWith("@")) {
            idx--;
        }
        if (idx < 0) return "";

        // Bounded walk: a code line that merely ENDS with "*/" (e.g. inside a
        // string) must not make every chunk rescan the file up to line 1.
        const floor = Math.max(0, idx - 80);
        const firstAbove = lines[idx].trim();
        if (firstAbove.endsWith("*/")) {
            while (idx >= floor) {
                const t = lines[idx].trim();
                const cleaned = t
                    .replace(/^\/\*+\s*/, "")
                    .replace(/\*+\/\s*$/, "")
                    .replace(/^\*+\s?/, "")
                    .trim();
                if (cleaned) collected.unshift(cleaned);
                if (t.startsWith("/*")) break;
                idx--;
            }
        } else if (firstAbove.startsWith("//") || firstAbove.startsWith("#")) {
            while (idx >= floor) {
                const t = lines[idx].trim();
                if (t.startsWith("//") || t.startsWith("#")) {
                    const cleaned = t.replace(/^(?:\/\/|#)+\s*/, "").trim();
                    if (cleaned) collected.unshift(cleaned);
                    idx--;
                } else {
                    break;
                }
            }
        }
        return collected.join(" ").slice(0, 600);
    }

    private async indexAstChunks(
        filePath: string,
        content: string,
        mtimeMs: number = 0,
        size: number = -1,
        statKey: string = "",
    ): Promise<ParseResult | null> {
        const ext = path.extname(filePath).toLowerCase();
        const isHtml = ext === ".html" || ext === ".htm";
        const isJavaScript = /^\.[cm]?js$/.test(ext);
        this.progress.parseCount++;
        const result = await this.parser.parse(filePath, content, "index");
        await this.initCore();
        const lines = content.split("\n");
        const totalLines = lines.length;
        const fileHeader = this.extractFileHeaderComment(lines);

        const lineStart = new Array<number>(totalLines);
        for (let i = 0, off = 0; i < totalLines; i++) {
            lineStart[i] = off;
            off += lines[i].length + 1;
        }

        // An inline HTML ID or JS assignment can cover only part of its line. Keep the whole
        // physical line searchable, including adjacent markup and visible text.
        const lineBounds = isHtml || isJavaScript ? lines.map((line, i) => ({
            first: lineStart[i] + line.length - line.trimStart().length,
            end: lineStart[i] + line.trimEnd().length,
        })) : null;
        const covered = new Uint8Array(totalLines + 1);
        for (const chunk of result.chunks) {
            const s = Math.max(1, chunk.startLine);
            const e = Math.min(totalLines, chunk.endLine);
            for (let ln = s; ln <= e; ln++) {
                const bounds = lineBounds?.[ln - 1];
                if (!bounds || (chunk.startIndex <= bounds.first && chunk.endIndex >= bounds.end)) covered[ln] = 1;
            }
        }

        const chunkData: Array<{
            path: string;
            shorthand: string;
            rawCode: string;
            nodeType: string;
            startLine: number;
            endLine: number;
            startIndex: number;
            endIndex: number;
            symbolName: string;
            aliases?: string[];
            contextComment?: string;
            qualifiedName?: string;
        }> = [];

        const qualified = qualifiedNames(result.chunks);
        for (const [i, chunk] of result.chunks.entries()) {
            const preceding = this.extractPrecedingComment(lines, chunk.startLine);
            const contextComment = [fileHeader, preceding].filter(Boolean).join("\n");
            chunkData.push({
                qualifiedName: qualified[i],
                path: filePath,
                shorthand: chunk.shorthand,
                rawCode: chunk.rawCode,
                nodeType: chunk.nodeType,
                startLine: chunk.startLine,
                endLine: chunk.endLine,
                startIndex: chunk.startIndex,
                endIndex: chunk.endIndex,
                symbolName: chunk.symbolName,
                aliases: chunk.aliases,
                contextComment,
            });
        }

        // Capture uncovered top-level line ranges (imports, headers, JSDoc blocks,
        // module-level calls like server.tool(...) / describe(...)) so fast_grep
        // and searchRawCode achieve 100% lexical coverage of the file.
        let gapStart = 0;
        for (let ln = 1; ln <= totalLines + 1; ln++) {
            const isUncovered = ln <= totalLines && covered[ln] === 0;
            // Preserve the HTML cutoff. For JavaScript, stop before the next line
            // would exceed the limit; keep an oversized line intact for lexical coverage.
            let full = false;
            if (isUncovered && gapStart > 0 && (isHtml || isJavaScript)) {
                const gapLength = lineStart[ln - 1] - lineStart[gapStart - 1];
                full = isHtml ? gapLength >= 2_000 : gapLength + lines[ln - 1].length > 2_500;
            }
            if (isUncovered && !full) {
                if (gapStart === 0) gapStart = ln;
            } else if (gapStart > 0) {
                const gapEnd = ln - 1;
                const gapLines = lines.slice(gapStart - 1, gapEnd);
                const gapRaw = gapLines.join("\n");
                if (gapRaw.trim().length > 0) {
                    const preview = gapLines
                        .map(l => l.trim())
                        .filter(l => l.length > 0 && !l.startsWith("import "))
                        .slice(0, 2)
                        .join(" ")
                        .slice(0, 140);
                    const shorthand = preview
                        ? `[top_level] ${path.basename(filePath)}:L${gapStart}-L${gapEnd} — ${preview}`
                        : `[top_level] ${path.basename(filePath)}:L${gapStart}-L${gapEnd}`;
                    chunkData.push({
                        path: filePath,
                        shorthand,
                        rawCode: gapRaw,
                        nodeType: "top_level",
                        startLine: gapStart,
                        endLine: gapEnd,
                        startIndex: lineStart[gapStart - 1],
                        endIndex: lineStart[gapStart - 1] + gapRaw.length,
                        symbolName: "",
                        contextComment: gapStart === 1 ? fileHeader : "",
                    });
                }
                gapStart = isUncovered ? ln : 0;
            }
        }

        if (chunkData.length === 0) {
            this.db.clearChunks(filePath);
            return result;
        }

        this.db.clearChunks(filePath);

        const chunkIds = this.db.insertChunksBatch(chunkData);

        // Type Ledger: persist consumes/produces relations from parser.
        const ioRows: Array<{ chunkId: number; ioType: "consumes" | "produces"; typeName: string }> = [];
        for (let i = 0; i < result.chunks.length; i++) {
            const chunk = result.chunks[i];
            const chunkId = chunkIds[i];
            if (chunk.consumes !== undefined && chunk.consumes.length > 0) {
                for (const typeName of chunk.consumes) {
                    ioRows.push({ chunkId, ioType: "consumes", typeName });
                }
            }
            if (chunk.produces !== undefined && chunk.produces.length > 0) {
                for (const typeName of chunk.produces) {
                    ioRows.push({ chunkId, ioType: "produces", typeName });
                }
            }
        }
        if (ioRows.length > 0) {
            this.db.insertSymbolIosBulk(ioRows);
        }

        this.db.upsertFile(filePath, this.db.hashContent(content), mtimeMs, size, statKey);

        if (result.chunks.length === 0 && chunkData.length > 0) {
            return {
                ...result,
                chunks: chunkData.map(c => ({
                    shorthand: c.shorthand,
                    rawCode: c.rawCode,
                    nodeType: c.nodeType,
                    startLine: c.startLine,
                    endLine: c.endLine,
                    startIndex: c.startIndex,
                    endIndex: c.endIndex,
                    symbolName: c.symbolName,
                })),
            };
        }

        return result;
    }

    async indexDirectory(dirPath: string): Promise<{ indexed: number; skipped: number; errors: number }> {
        await this.initCore();
        const started = performance.now();
        this.verified.clear();
        this.progress = newIndexProgress();

        let indexed = 0;
        let skipped = 0;
        let errors = 0;
        let processedCount = 0;

        // Walk the on-disk spelling, so every row is keyed one way (utils/path-case.ts).
        const walkRoot = path.isAbsolute(dirPath) ? onDiskCase(dirPath) : dirPath;
        const root = path.resolve(walkRoot);
        // Paths this pass cannot read. They replace the previous pass's entries under
        // `root` only at the end, so lookups meanwhile keep excluding what was unreadable.
        const unreadable = new Set<string>();
        const nestedGit = new Set<string>();
        const files = await this.walkDirectory(walkRoot, unreadable, nestedGit);
        this.progress.totalFiles = files.length;
        this.progress.walkMs = Math.round(performance.now() - started);
        const watchRoots = this.config.watchPaths.map(w => path.resolve(w));
        const isInsideDir = (parent: string, candidate: string): boolean => isInsidePath(parent, path.resolve(candidate));
        const lostAccess = (file: string) => [...unreadable].some(entry => isInsideDir(entry, file));
        // Exact spelling: a row for d:\p\a.ts next to the walked D:\p\a.ts is the
        // same file indexed twice (a 12.3.0 DB held 186 rows for 93 files, and
        // the stale twin kept serving renamed files and old text). It is cleared
        // here and the walked spelling is re-indexed below.
        const current = new Set(files.map(file => path.resolve(file)));
        let lastYield = performance.now();
        for (const previous of this.db.getIndexedPaths()) {
            const insideTarget = isInsideDir(root, previous);
            const insideWatched = insideTarget || watchRoots.some(w => isInsideDir(w, previous));
            // Not walked because it cannot be read: a permission change, not a deletion.
            if (!insideWatched || (insideTarget && !current.has(path.resolve(previous)) && !lostAccess(previous))) {
                this.db.removeInventoryFile(previous);
            }
            if (performance.now() - lastYield >= 20) {
                await new Promise<void>(resolve => setImmediate(resolve));
                await this.initCore();
                lastYield = performance.now();
            }
        }

        for (const file of files) {
            try {
                const result = await this.indexFile(file);
                // Searchable as soon as it counts as verified: a partial count covers exactly these files.
                this.publishVerified([file]);
                this.verified.add(file);
                this.progress.filesVerified++;
                if (result && "chunks" in result && result.chunks.length > 0) indexed++;
                else skipped++;
            } catch (err) {
                await this.initCore();
                if (isPermissionError(err)) {
                    unreadable.add(path.resolve(file));
                } else {
                    logger.error(`Error indexing ${file}: ${messageOf(err)}`);
                    errors++;
                }
            }
            // FIX 3: Yield event loop every 100 files to avoid blocking
            if (++processedCount % 100 === 0 || performance.now() - lastYield >= 20) {
                await new Promise<void>(resolve => setImmediate(resolve));
                lastYield = performance.now();
            }
        }

        await this.initCore();
        for (const entry of [...this.unreadable]) if (isInsideDir(root, entry)) this.unreadable.delete(entry);
        for (const entry of unreadable) this.unreadable.add(entry);
        for (const entry of [...this.nestedGitRepos]) if (isInsideDir(root, entry)) this.nestedGitRepos.delete(entry);
        for (const entry of nestedGit) this.nestedGitRepos.add(entry);
        this.progress.unreadable = unreadable.size;
        if (unreadable.size > 0) {
            const shown = [...unreadable].slice(0, 5).map(entry => path.relative(root, entry) || ".").join(", ");
            logger.warn(`${unreadable.size} path(s) could not be read (permission denied); their indexed rows are kept but not served: ${shown}${unreadable.size > 5 ? ", …" : ""}`);
        }
        this.db.finishInventoryRemoval();
        // The reconciled index is served from memory from here on; the disk copy only spares the
        // next start a re-read, so a failed save is retried instead of failing reconciliation.
        this.db.saveIndexChangesSoon(err => {
            logger.warn(`Saving the reconciled index failed; it is served from memory and the save will be retried: ${err.message}`);
            this.retrySave();
        });
        this.progress.filesIndexed = this.db.getFileCount();
        this.progress.reconcileMs = Math.round(performance.now() - started);
        logger.info(JSON.stringify({ event: "index.reconciled", ...this.progress, errors }));
        return { indexed, skipped, errors };
    }

    private async walkDirectory(dirPath: string, unreadable: Set<string>, nestedGit?: Set<string>): Promise<string[]> {
        const absolute = path.resolve(dirPath);
        const watchRoot = this.config.watchPaths.map(root => path.resolve(root)).find(root => {
            const rel = path.relative(root, absolute);
            return !rel || (!path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + path.sep));
        }) ?? absolute;
        const filter = new ProjectFilter(watchRoot, this.config.ignorePaths);
        const fold = (file: string) => caseInsensitiveFs() ? path.resolve(file).toLowerCase() : path.resolve(file);
        const known = new Set(this.db.getIndexedPaths().map(fold));
        const accept = (file: string) => this.config.extensions.includes(path.extname(file).toLowerCase()) || known.has(fold(file));
        const files: string[] = [];
        for await (const file of walkProjectFiles(absolute, filter, { accept })) {
            files.push(path.isAbsolute(dirPath) ? file : path.join(dirPath, path.relative(absolute, file)));
        }
        this.progress.filesSkippedGitignore = filter.filesSkippedGitignore;
        for (const entry of filter.unreadable) unreadable.add(path.resolve(entry));
        if (nestedGit) {
            for (const rel of filter.nestedGitRepos) nestedGit.add(path.resolve(watchRoot, rel));
        }
        return files;
    }
}
