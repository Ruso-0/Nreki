import * as ts from "typescript";
import * as fs from "fs";
import * as path from "path";
import * as crypto from "crypto";
import type Parser from "web-tree-sitter";
import { isSensitivePath, safePath, unsafeWriteTarget, writeStateFile } from "../utils/path-jail.js";
import { signState, verifyState } from "../utils/trust.js";
import { readSource } from "../utils/read-source.js";
import { extractPythonGraphImports } from "../repo-map.js";
import { captureFileTraits, withTraits, applyModeTraits, contentDigest, readSourceForEdit } from "../utils/file-traits.js";
import { toPosix as toPosixUtil } from "../utils/to-posix.js";
import { logger, setTxId, clearTxId } from "../utils/logger.js";
import { latencyTracker } from "../utils/latency-tracker.js";
import { TsCompilerWrapper, isAdditiveDeclarationChange, type PackageCheck } from "./backends/ts-compiler-wrapper.js";
import type { LspSidecarBase } from "./backends/lsp-sidecar-base.js";
import { isJsonObject, jsonAt, type Json } from "../utils/json.js";
import { AsyncMutex } from "./mutex.js";
import type { OtherConfigImpact } from "./other-configs.js";
import { jsonProperty, readJson } from "./project-config.js";
import type {
    NrekiStructuredError, NrekiEdit,
    NrekiInterceptResult, LspDependentsCoverage, ProjectErrorCount,
    TsHealingContext, LspHealingContext, TypeRegression,
} from "./types.js";
import { detectFileSignatureRegressions, isToxicType } from "./ttrd.js";
import { dependenciesMissing, withoutEnvironmentErrors } from "./missing-dependencies.js";
import { isFlowSource } from "../utils/syntax-second-opinion.js";
import { attemptAutoHealing, attemptLspAutoHealing } from "./healer.js";
import { countErrors, errorsBeyondBaseline, type ErrorBaseline } from "./error-baseline.js";
import { formatErrorList } from "./error-format.js";
import { codeOf, messageOf } from "../utils/errors.js";
import { present } from "../utils/present.js";
import { dropOldest } from "../utils/drop-oldest.js";

export { AsyncMutex } from "./mutex.js";
export type {
    NrekiStructuredError, NrekiEdit, TypeRegression,
    NrekiInterceptResult, NrekiMode, PreEditContract, LspDependentsCoverage,
} from "./types.js";



// ─── NREKI Kernel ─────────────────────────────────────────────────
//
// Cross-file semantic and syntactic verification for AI coding agents.
// Uses the TypeScript Compiler API with a Virtual File System in RAM.
// Validates edits before they touch disk. Rolls back on failure.
//
// @author Jherson Eddie Tintaya Holguin (Ruso-0)


/**
 * LineMap — precomputes newline offsets for O(1) line extraction.
 * Used by predictBlastRadius to avoid O(N × refs) split operations.
 * Cached per ts.SourceFile via WeakMap (auto-invalidated on rebuild).
 */
/**
 * Thrown by commitToDisk() when a file changed on disk between the moment the
 * edit was computed and the commit (IDE save, formatter, another agent).
 * Nothing is written (NREKI-INT-03).
 */
export class NrekiConflictError extends Error {
    constructor(public readonly files: string[]) {
        super(
            `[NREKI] CONFLICT: ${files.join(", ")} changed on disk while NREKI was validating the edit ` +
            `(external editor, formatter or another agent). Nothing was written. Re-read the file(s) and retry.`,
        );
        this.name = "NrekiConflictError";
    }
}

/** Paths NREKI must never write as a side effect of auto-heal. */
const HEAL_FORBIDDEN_SEGMENT = /(?:^|[\\/])(?:node_modules|\.git|\.nreki)(?:[\\/]|$)/i;
/** Legit WAL backups are always <8 hex>.bak directly inside .nreki/transactions. */
const WAL_BACKUP_NAME = /^[0-9a-f]{8}\.bak$/;

const sha256File = (file: string): string => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");

/** Same folder, whatever case or slashes it was written with on a case-insensitive disk. */
function samePathLoose(a: string, b: string): boolean {
    const norm = (p: string) => {
        const s = path.resolve(p).replace(/\\/g, "/").replace(/\/+$/, "");
        return process.platform === "win32" || process.platform === "darwin" ? s.toLowerCase() : s;
    };
    return norm(a) === norm(b);
}

/** True when `pid` names a live process other than this one. */
function isLiveForeignPid(pid: Json | undefined): boolean {
    if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0 || pid === process.pid) return false;
    try {
        process.kill(pid, 0);
        return true;
    } catch (err) {
        return codeOf(err) === "EPERM";
    }
}

class LineMap {
    private offsets: number[];
    constructor(text: string) {
        this.offsets = [0];
        for (let i = 0; i < text.length; i++) {
            if (text[i] === '\n') this.offsets.push(i + 1);
        }
    }
    getLine(lineNum: number, text: string): string {
        if (lineNum < 0 || lineNum >= this.offsets.length) return "";
        const start = this.offsets[lineNum];
        const end = this.offsets[lineNum + 1] ?? text.length;
        return text.slice(start, end).replace(/\n$/, '');
    }
}

export class NrekiKernel {
    private bootedRoot?: string;
    private get projectRoot(): string {
        return present(this.bootedRoot, "The kernel is used before boot()");
    }
    private vfs = new Map<string, string | null>();
    private vfsDirectories = new Set<string>();
    private vfsClock = new Map<string, Date>();
    /** It numbers the texts of the files in memory. It never goes back: two texts with one number are the same for TypeScript. */
    private logicalTime = Date.now();

    private mutex = new AsyncMutex();
    // The config and the host are the backend's.
    private get compilerOptions(): ts.CompilerOptions { return this.tsBackend.compilerOptions; }
    private get rootNames(): Set<string> { return this.tsBackend.rootNames; }
    private get tsBuildInfoPath(): string { return this.tsBackend.tsBuildInfoPath; }
    /** For the tests: the JIT holography ones ask it for files, as the compiler does. */
    public get host(): ts.CompilerHost { return this.tsBackend.host; }
    private booted = false;
    private _healingStats = { applied: 0, failed: 0 };

    /** Read-only view of healing statistics. */
    public get healingStats(): Readonly<{ applied: number; failed: number }> {
        return { applied: this._healingStats.applied, failed: this._healingStats.failed };
    }
    private mutatedFiles = new Set<string>();
    /** The text that each file had before the session edited it, `null` for one that was not there. */
    private readonly textsAtStart = new Map<string, string | null>();

    /**
     * Monotonic per-file version for content that lives on DISK (not in the
     * VFS). Bumped whenever NREKI itself changes a file on disk (commit,
     * undo). Without it getScriptVersion() fell back to a constant "1" after
     * commitToDisk() cleared vfsClock, so a LanguageService that had cached the
     * pre-edit snapshot at version "1" kept serving it (NREKI-ROB-02).
     */
    private diskVersions = new Map<string, number>();
    private diskVersionCounter = 0;

    /** Digest of the on-disk content each pending edit was based on (NREKI-INT-03). */
    private diskExpectations = new Map<string, string>();
    /** Watcher notifications wait until an approved MCP transaction is committed. */
    private pendingExternalChanges = new Set<string>();
    private presentPythonStubs = new Set<string>();
    private nativeStubProbes = new Set<string>();
    /** Disk states discovered by this transaction before the watcher delivered the event. */
    private validatedStubChanges = new Map<string, string | null>();

    // ─── LSP Sidecars (Go, Python — async child processes) ────
    private lspSidecars = new Map<string, LspSidecarBase>();
    /** Dependents (same package + importers) a sidecar opens per edit, at most. */
    public static readonly LSP_DEPENDENT_CAP = 50;

    // ─── TypeScript Compiler Wrapper ──────────────────────────
    // Direct composition. No polymorphic interface. The kernel
    // owns the VFS + ACID; the wrapper encapsulates TS API brujería.
    private tsBackend = new TsCompilerWrapper();

    // Performance Modes
    public mode: "file" | "project" | "hologram" = "project";
    /** reviewAppliedEdits leaves the whole-project baseline to the next edit that needs it: 1.2 s on 390 files. */
    private projectBaselineStale = false;
    /** The build from before the edits that wait for their commit. */
    private buildBeforeEdits?: ts.EmitAndSemanticDiagnosticsBuilderProgram;
    /** The last edits that were checked and taken back. A native tool writes them next (see takeCheckedBuild). */
    private checkedEdits?: { build: ts.EmitAndSemanticDiagnosticsBuilderProgram; files: readonly string[] };
    /**
     * Inside reviewAppliedEdits: a declaration file's contracts are not compared. On a 2,700-line index.d.ts each side
     * took 5.8 s, and the agent waited 48 s for three checks (A/B of 2026-12-17); its new errors are still reported.
     */
    private reviewing = false;

    /** Max file size for JIT classification. Files larger than this are
     *  skipped to prevent synchronous event loop blocking during
     *  TypeScript's module resolution (readFileSync + Tree-sitter parse). */
    private static readonly JIT_MAX_FILE_SIZE = 150_000; // 150KB

    // ─── Hologram mode ─────────────────────────────────
    private prunedFiles = new Set<string>();
    private shadowContent = new Map<string, string>();  // tsPath -> .d.ts content
    private ambientFiles: string[] = [];
    private currentEditTargets = new Set<string>();
    // O(1) pre-computed lookups (built once in setShadows, rebuilt after harvest)
    private shadowDtsLookup = new Set<string>();   // .d.ts paths that exist as shadows
    private prunedTsLookup = new Set<string>();    // .ts paths that are hidden

    // ─── JIT Holography (v6.1) ─────────────────────────────────
    // On-demand shadow generation: no upfront scan needed
    private jitMode = false;           // true when booting without pre-computed shadows
    private jitParser?: Parser;        // web-tree-sitter Parser instance
    private jitTsLanguage?: Parser.Language; // web-tree-sitter Language for TypeScript
    private jitClassifiedCache = new Set<string>();  // tsPath → already classified
    private jitClassifyFn?: (filePath: string, content: string, parser: Parser, lang: Parser.Language) => { prunable: boolean; shadow: string | null };
    /** v10.5.2: cache LineMaps per SourceFile to avoid O(N × refs) splits in predictBlastRadius. */
    private lineMapCache = new WeakMap<ts.SourceFile, LineMap>();

    // P26: POSIX normalization — delegates to shared utility
    private toPosix(p: string): string { return toPosixUtil(p); }

    // P30: Only TypeScript-compatible files enter rootNames
    private isTypeScriptFile(filePath: string): boolean {
        // A-05: Specific patterns (d.ts) before general (tsx?) to avoid shadowing
        if (/\.(d\.ts|d\.mts|d\.cts|tsx?|mts|cts)$/i.test(filePath)) return true;
        // AUDIT FIX: Only allow JS files if tsconfig.json explicitly enables allowJs
        if (this.compilerOptions?.allowJs && /\.(jsx?|mjs|cjs)$/i.test(filePath)) return true;
        return false;
    }

    /**
     * Whether an import can lead elsewhere now. A package.json says where, and somebody can wait for a file that is not code
     * (`./data.json`). New code goes in as one more root.
     */
    private canMoveImports(files: Iterable<string, void, void>): boolean {
        return [...files].some(file => !this.isTypeScriptFile(file) && (path.posix.basename(file) === "package.json" || this.tsBackend.waitsFor(file)));
    }

    /**
     * Convierte una posición LSP (Línea, Carácter 0-indexed)
     * a un índice absoluto de string. Sobrevive \r\n (Windows).
     */
    private getLspOffset(content: string, line: number, character: number): number {
        let offset = 0;
        for (let currentLine = 0; currentLine < line; currentLine++) {
            const nl = content.indexOf('\n', offset);
            // LSP spec: a line past the end of the document means end of document.
            if (nl === -1) return content.length;
            offset = nl + 1;
        }
        // LSP spec: a character past the end of the line means end of line
        // (never spill into the next line, never split a \r\n pair).
        let lineEnd = content.indexOf('\n', offset);
        if (lineEnd === -1) lineEnd = content.length;
        else if (lineEnd > offset && content[lineEnd - 1] === '\r') lineEnd--;
        return Math.min(offset + Math.max(0, character), lineEnd);
    }

    // ─── Path policy helpers ──────────────────────────────────────────

    /**
     * May NREKI write `filePath` as a SIDE EFFECT (auto-heal)? Requires the
     * real path to stay inside the project (symlink-aware), not be a sensitive
     * file (.env, .git/hooks, .claude/settings.json…), and not live under
     * node_modules/.git/.nreki (NREKI-SEC-02).
     */
    private isHealWritable(filePath: string): boolean {
        try {
            const resolved = safePath(this.projectRoot, filePath);
            if (HEAL_FORBIDDEN_SEGMENT.test(path.relative(this.projectRoot, resolved))) return false;
            // A collateral file (not in this transaction's VFS) is read from disk
            // with the lenient decoder: a Latin-1 / UTF-16 file would be written
            // back with U+FFFD. Heal only files NREKI can round-trip (I-03, INT-07).
            if (!this.vfs.has(this.toPosix(resolved)) && fs.existsSync(resolved)) readSourceForEdit(resolved);
            return true;
        } catch {
            return false;
        }
    }

    /** Validate a commit target: inside the project (symlink-aware) and not sensitive. */
    private assertCommitTarget(osPath: string): void {
        safePath(this.projectRoot, osPath);
    }

    private bumpDiskVersion(posixPath: string): void {
        this.diskVersions.set(posixPath, ++this.diskVersionCounter);
    }

    /**
     * Record the disk state a pending edit is based on. An explicit
     * baseContent (what the caller actually read) always wins; otherwise the
     * current disk content is captured once.
     */
    private captureDiskExpectation(posixPath: string, baseContent?: string | null): void {
        if (baseContent !== undefined) {
            this.diskExpectations.set(posixPath, contentDigest(baseContent));
            return;
        }
        if (this.diskExpectations.has(posixPath)) return;
        let base: string | null;
        try { base = readSource(path.normalize(posixPath)); } catch { base = null; }
        this.diskExpectations.set(posixPath, contentDigest(base));
    }

    /** Files whose disk content no longer matches what the edit was computed from. */
    private findDiskConflicts(files: Iterable<string, void, void>): string[] {
        const conflicts: string[] = [];
        for (const posixPath of files) {
            const expected = this.diskExpectations.get(posixPath);
            if (expected === undefined) continue;
            let current: string | null;
            try { current = readSource(path.normalize(posixPath)); } catch { current = null; }
            if (contentDigest(current) !== expected) {
                conflicts.push(path.relative(this.projectRoot, posixPath).replace(/\\/g, "/"));
            }
        }
        return conflicts;
    }

    /**
     * Crash recovery from .nreki/transactions/wal.json.
     *
     * The WAL lives inside the repository, so it is UNTRUSTED input: a cloned
     * repo can ship one. Every entry is validated before touching the disk
     * (NREKI-SEC-01): backups must be <8hex>.bak regular files directly inside
     * the transactions dir, targets must resolve (symlink-aware) inside the
     * project, must not be sensitive and must not live under .git/.nreki.
     * A WAL owned by another live NREKI process is left alone (it is
     * mid-commit), as is its transactions directory.
     */
    private recoverFromWal(): void {
        const txDir = path.join(this.projectRoot, ".nreki", "transactions");
        if (!fs.existsSync(txDir)) return;
        // `.nreki` (or transactions/) shipped as a link: recovery would read a
        // foreign log and the cleanup below deleted the folder it points to.
        const linked = unsafeWriteTarget(this.projectRoot, txDir);
        if (linked) {
            logger.warn(`.nreki/transactions is ${linked}: WAL recovery skipped, nothing deleted.`);
            return;
        }
        let keepTxDir = false;

        // One WAL per committing process (wal-<pid>.json) so concurrent NREKI
        // instances never recover or delete each other's log; "wal.json" is the
        // pre-12.1.0 name.
        let walFiles: string[] = [];
        try {
            walFiles = fs.readdirSync(txDir).filter(n => /^wal(?:-\d+)?\.json$/.test(n));
        } catch { /* unreadable dir: nothing to recover */ }

        for (const name of walFiles) {
            const walPath = path.join(txDir, name);
            try {
                const wal = JSON.parse(fs.readFileSync(walPath, "utf-8"));
                if (isJsonObject(wal) && wal.status === "pending" && Array.isArray(wal.files)) {
                    if (isLiveForeignPid(wal.pid)) {
                        keepTxDir = true;
                        logger.warn(`WAL ${name} belongs to live process ${String(wal.pid)} (another NREKI is committing). Recovery skipped.`);
                        continue;
                    }
                    // Only a log this user's NREKI signed for THIS project is replayed.
                    // An unsigned one (written before 13.4, or shipped in a clone) or
                    // one for another folder is set aside for a person, not applied.
                    const { tag, ...body } = wal;
                    if (!verifyState("wal", JSON.stringify(body), tag) ||
                        typeof body.root !== "string" || !samePathLoose(body.root, this.projectRoot)) {
                        const kept = this.quarantineWal(walPath, wal.files, txDir);
                        if (!kept) keepTxDir = true;
                        logger.warn(`WAL ${name} is not signed for this project: NOT replayed. ` +
                            (kept ? `Moved with its backups to ${path.relative(this.projectRoot, kept).replace(/\\/g, "/")} ` +
                                `(each entry names a target and the .bak holding its previous content).`
                                : "Left in .nreki/transactions."));
                        continue;
                    }
                    logger.warn(`WAL recovery: restoring ${wal.files.length} file(s) from crashed transaction`);
                    for (const entry of wal.files) {
                        // Per-entry try-catch: one failed restore must not abort the rest.
                        try {
                            this.recoverWalEntry(entry, txDir);
                        } catch (entryErr) {
                            logger.error(`WAL recovery failed for ${String(jsonAt(entry, "target"))}: ${entryErr}`);
                        }
                    }
                }
                fs.unlinkSync(walPath);
            } catch (walErr) {
                logger.error(`WAL recovery failed: ${walErr}`);
            }
        }
        if (!keepTxDir) {
            try { fs.rmSync(txDir, { recursive: true, force: true }); } catch { /* best effort */ }
        }
    }

    /**
     * Move an unverified WAL and the backups it names (only well-formed .bak
     * files directly inside the transactions dir) to .nreki/quarantine.
     * Returns the folder, or null if anything could not be moved.
     */
    private quarantineWal(walPath: string, files: Json[], txDir: string): string | null {
        const stamp = new Date().toISOString().replace(/[:.]/g, "-");
        const dest = path.join(this.projectRoot, ".nreki", "quarantine", `${path.basename(walPath, ".json")}-${stamp}`);
        if (unsafeWriteTarget(this.projectRoot, dest)) return null;
        try { fs.mkdirSync(dest, { recursive: true }); } catch { return null; }
        let complete = true;
        const move = (file: string): void => {
            try { fs.renameSync(file, path.join(dest, path.basename(file))); } catch { complete = false; }
        };
        for (const entry of files) {
            const backup = jsonAt(entry, "backup");
            if (typeof backup !== "string") continue;
            const bak = path.resolve(backup);
            if (!samePathLoose(path.dirname(bak), txDir) || !WAL_BACKUP_NAME.test(path.basename(bak))) continue;
            try { if (!fs.lstatSync(bak).isFile()) continue; } catch { continue; }
            move(bak);
        }
        move(walPath);
        return complete ? dest : null;
    }

    private recoverWalEntry(entry: Json, txDir: string): void {
        if (!isJsonObject(entry) || typeof entry.target !== "string" || entry.target.length === 0) {
            throw new Error("malformed entry");
        }
        // Throws on traversal, symlink escape and sensitive targets.
        const target = safePath(this.projectRoot, entry.target);
        if (/(?:^|[\\/])(?:\.git|\.nreki)(?:[\\/]|$)/i.test(path.relative(this.projectRoot, target))) {
            throw new Error("refusing target inside .git/.nreki");
        }

        if (entry.backup === null || entry.backup === undefined) {
            // File was newly created in the crashed tx — remove it.
            if (fs.existsSync(target)) fs.unlinkSync(target);
            return;
        }
        if (typeof entry.backup !== "string") throw new Error("malformed backup");

        const backup = safePath(this.projectRoot, entry.backup);
        const sameDir = process.platform === "win32"
            ? path.dirname(backup).toLowerCase() === path.resolve(txDir).toLowerCase()
            : path.dirname(backup) === path.resolve(txDir);
        if (!sameDir || !WAL_BACKUP_NAME.test(path.basename(backup))) {
            throw new Error(`refusing backup outside the transactions directory: ${entry.backup}`);
        }
        if (!fs.existsSync(backup)) return;
        if (!fs.lstatSync(backup).isFile()) throw new Error("backup is not a regular file");
        // The signed log names the digest of what NREKI copied: a swapped .bak is not restored.
        if (typeof entry.sha256 !== "string" || sha256File(backup) !== entry.sha256) {
            throw new Error(`backup ${path.basename(backup)} does not match the signed log`);
        }
        fs.renameSync(backup, target);
    }

    /**
     * TTRD Sintáctico - Micro-Scanner Híbrido (O(N), Cero dependencias).
     * Extrae firmas de Python y Go crudas del VFS a prueba de
     * formateadores (Black/Ruff/gofmt) y strings embebidos.
     * Usa Regex SOLO para anclar el inicio (def/func), y un
     * Bracket Balancer para parsear el interior.
     */
    // DRY: Config loading delegated to backend (Strangler Fig Phase 2A).
    private initConfig(): void {
        this.tsBackend.initConfig(this.projectRoot);
    }

    /**
     * Hologram mode type-checks against shadow .d.ts files: keep only the .d.ts
     * roots (JIT) or the ambient files (eager), and emit declarations only. Runs
     * after the initConfig() of boot and of an outside config change (A1).
     */
    private applyHologramProgramShape(): void {
        if (this.jitMode) {
            // Keep only .d.ts/.d.mts/.d.cts from rootNames.
            this.tsBackend.rootNames = new Set(
                [...this.rootNames].filter(f => /\.d\.[mc]?ts$/i.test(f)),
            );
        } else {
            const ambientSet = new Set(
                this.ambientFiles.map(f => this.toPosix(path.resolve(this.projectRoot, f))),
            );
            this.tsBackend.rootNames = new Set(
                [...this.rootNames].filter(f => ambientSet.has(f)),
            );
        }
        // CompilerOptions: always set for hologram
        this.compilerOptions.noEmit = false;
        this.compilerOptions.declaration = true;
        this.compilerOptions.emitDeclarationOnly = true;
        this.compilerOptions.isolatedModules = false;
    }

    /** Validate cache against current TS version. Returns true if cache is usable. */
    private validateBuildInfoCache(): boolean {
        const versionFile = path.join(path.dirname(this.tsBuildInfoPath), "ts-version");
        try {
            if (!fs.existsSync(this.tsBuildInfoPath)) return false;
            // Shipped through a `.nreki` link: neither trusted nor deleted.
            if (unsafeWriteTarget(this.projectRoot, path.normalize(this.tsBuildInfoPath))) return false;
            if (!fs.existsSync(versionFile)) {
                fs.unlinkSync(this.tsBuildInfoPath);
                return false;
            }
            const cached = fs.readFileSync(versionFile, "utf-8").trim();
            if (cached !== ts.version) {
                fs.unlinkSync(this.tsBuildInfoPath);
                logger.warn(`TS version changed (${cached} -> ${ts.version}). Cache purged.`);
                return false;
            }
            return true;
        } catch {
            return false; // First boot or corrupted cache
        }
    }

    /** Write TS version guard file alongside the cache. */
    private writeTsVersionGuard(): void {
        const versionFile = path.join(path.normalize(path.dirname(this.tsBuildInfoPath)), "ts-version");
        try {
            writeStateFile(this.projectRoot, versionFile, ts.version);
        } catch { /* Non-fatal (and never through a link) */ }
    }

    /**
     * Boot the kernel. Applies CompilerHost overrides for VFS I/O.
     * Cost: ~5-10s for initial semantic graph. Runs in background.
     */
    public boot(workspacePath: string, mode?: "file" | "project" | "hologram"): void {
        if (this.booted) throw new Error("[NREKI] Kernel already booted");
        if (mode) this.mode = mode;
        logger.info(`Booting VFS-LSP Kernel (${this.mode} mode). Applying CompilerHost overrides...`);
        this.bootedRoot = this.toPosix(path.resolve(workspacePath));
        // D2: WAL-aware crash recovery. Runs FIRST so tsconfig, the program and
        // the baseline are all built from the recovered disk state.
        this.recoverFromWal();
        this.initConfig();

        // Hologram mode: override rootNames and compilerOptions
        if (this.mode === "hologram") {
            // JIT mode: no pre-computed shadows. Eager mode: pre-computed shadows available.
            this.jitMode = this.hasJitHologram() && this.prunedFiles.size === 0;
            this.applyHologramProgramShape();
            if (this.jitMode) {
                logger.info(`JIT Holography active. rootNames: ${this.rootNames.size} (.d.ts only). Shadows on-demand.`);
            }
        }

        // ─── Delegate CompilerHost creation to backend (Strangler Fig 2B) ───
        // The kernel creates VfsAdapter closures over its own state.
        // The backend uses them to create CompilerHost + LanguageService.
        // VFS, hologram, JIT state stay in the kernel. Always.
        const self = this;
        const vfsAdapter: import("./backends/ts-compiler-wrapper.js").VfsAdapter = {
            texts: this.vfs,

            readFile(fileName: string): string | undefined {
                const posixPath = self.toPosix(path.resolve(self.projectRoot, fileName));

                // HOLOGRAM INTERCEPT: serve shadow .d.ts or hide pruned .ts
                if (self.mode === "hologram") {
                    const isUnveiled = (p: string): boolean => self.currentEditTargets.has(p) || self.vfs.has(p);
                    if (/\.d\.[mc]?ts$/i.test(fileName) && !isUnveiled(posixPath)) {
                        const tsPath = posixPath.replace(/\.d\.([mc]?)ts$/i, ".$1ts");
                        const tsxPath = posixPath.replace(/\.d\.([mc]?)ts$/i, ".$1tsx");
                        if (!isUnveiled(tsPath) && !isUnveiled(tsxPath)) {
                            const shadow = self.shadowContent.get(tsPath);
                            if (shadow !== undefined) return shadow;
                            const shadow2 = self.shadowContent.get(tsxPath);
                            if (shadow2 !== undefined) return shadow2;
                            if (self.jitMode) {
                                if (!self.jitClassifiedCache.has(tsPath)) {
                                    self.jitClassifyFile(tsPath);
                                    const shadowJ = self.shadowContent.get(tsPath);
                                    if (shadowJ !== undefined) return shadowJ;
                                }
                                if (!self.jitClassifiedCache.has(tsxPath)) {
                                    self.jitClassifyFile(tsxPath);
                                    const shadowJ2 = self.shadowContent.get(tsxPath);
                                    if (shadowJ2 !== undefined) return shadowJ2;
                                }
                            }
                        }
                    }
                    if (self.prunedTsLookup.has(posixPath) && !self.currentEditTargets.has(posixPath)) {
                        // FIX: Check VFS FIRST. A pruned file that was edited in a prior
                        // transaction has real content in RAM that the compiler must see.
                        if (self.vfs.has(posixPath)) {
                            const content = self.vfs.get(posixPath);
                            return content === null ? undefined : content;
                        }
                        return undefined;
                    }
                }

                if (self.vfs.has(posixPath)) {
                    const content = self.vfs.get(posixPath);
                    return content === null ? undefined : content;
                }
                if (isSensitivePath(posixPath)) {
                    return undefined;
                }
                // Fallback to disk via backend's original readFile
                return self.tsBackend.originalReadFile(fileName);
            },

            fileExists(fileName: string): boolean {
                const posixPath = self.toPosix(path.resolve(self.projectRoot, fileName));
                // Consistent with readFile(): sensitive files do not exist for the compiler.
                if (isSensitivePath(posixPath)) return false;

                if (self.mode === "hologram") {
                    const isUnveiled = (p: string): boolean => self.currentEditTargets.has(p) || self.vfs.has(p);
                    if (isUnveiled(posixPath)) {
                        if (self.vfs.has(posixPath)) return self.vfs.get(posixPath) !== null;
                        return self.tsBackend.originalFileExists(fileName);
                    }
                    if (self.prunedTsLookup.has(posixPath)) return false;
                    if (/\.d\.[mc]?ts$/i.test(fileName)) {
                        const tsPath = posixPath.replace(/\.d\.([mc]?)ts$/i, ".$1ts");
                        const tsxPath = posixPath.replace(/\.d\.([mc]?)ts$/i, ".$1tsx");
                        if (isUnveiled(tsPath) || isUnveiled(tsxPath)) {
                            return self.tsBackend.originalFileExists(fileName);
                        }
                    }
                    if (self.shadowDtsLookup.has(posixPath)) return true;

                    if (self.jitMode) {
                        if (/\.tsx?$/.test(fileName) && !/\.d\.[mc]?ts$/i.test(fileName)) {
                            if (self.tsBackend.originalFileExists(fileName)) {
                                self.jitClassifyFile(posixPath);
                                if (self.prunedTsLookup.has(posixPath)) return false;
                            }
                        }
                        if (/\.d\.[mc]?ts$/i.test(fileName)) {
                            const tsPath = posixPath.replace(/\.d\.([mc]?)ts$/i, ".$1ts");
                            const tsxPath = posixPath.replace(/\.d\.([mc]?)ts$/i, ".$1tsx");
                            if (!self.jitClassifiedCache.has(tsPath) && self.tsBackend.originalFileExists(tsPath)) {
                                if (self.jitClassifyFile(tsPath)) return true;
                            }
                            if (!self.jitClassifiedCache.has(tsxPath) && self.tsBackend.originalFileExists(tsxPath)) {
                                if (self.jitClassifyFile(tsxPath)) return true;
                            }
                        }
                    }
                }

                if (self.vfs.has(posixPath)) return self.vfs.get(posixPath) !== null;
                return self.tsBackend.originalFileExists(fileName);
            },

            hides: this.mode !== "hologram" ? undefined : fileName => {
                const posixPath = this.toPosix(path.resolve(this.projectRoot, fileName));
                return this.prunedTsLookup.has(posixPath) && !this.currentEditTargets.has(posixPath) && !this.vfs.has(posixPath);
            },

            getModifiedTime(fileName: string): Date {
                const posixPath = self.toPosix(path.resolve(self.projectRoot, fileName));
                return self.vfsClock.get(posixPath) ?? ts.sys.getModifiedTime?.(fileName) ?? new Date();
            },

            directoryExists(dirName: string): boolean {
                const posixDir = self.toPosix(path.resolve(self.projectRoot, dirName));
                if (ts.sys.directoryExists(dirName)) return true;
                return self.vfsDirectories.has(posixDir);
            },

            getScriptVersion(fileName: string): string {
                const posixPath = self.toPosix(path.resolve(self.projectRoot, fileName));
                const staged = self.vfsClock.get(posixPath);
                if (staged) return staged.getTime().toString();
                // Disk-backed content: monotonic per file, bumped on every NREKI write.
                return `d${self.diskVersions.get(posixPath) ?? 0}`;
            },

            getScriptSnapshot(fileName: string): ts.IScriptSnapshot | undefined {
                const posixPath = self.toPosix(path.resolve(self.projectRoot, fileName));

                // HOLOGRAM INTERCEPT for LanguageService
                if (self.mode === "hologram" && /\.d\.[mc]?ts$/i.test(fileName)) {
                    const tsPath = posixPath.replace(/\.d\.([mc]?)ts$/i, ".$1ts");
                    const shadow = self.shadowContent.get(tsPath);
                    if (shadow !== undefined) return ts.ScriptSnapshot.fromString(shadow);
                    const tsxPath = posixPath.replace(/\.d\.([mc]?)ts$/i, ".$1tsx");
                    const shadow2 = self.shadowContent.get(tsxPath);
                    if (shadow2 !== undefined) return ts.ScriptSnapshot.fromString(shadow2);
                }

                if (self.vfs.has(posixPath)) {
                    const content = self.vfs.get(posixPath);
                    if (content === null || content === undefined) return undefined;
                    return ts.ScriptSnapshot.fromString(content);
                }
                // NREKI-SEC-05: the LanguageService reads through here, not readFile().
                if (isSensitivePath(posixPath)) return undefined;
                if (!self.tsBackend.originalFileExists(fileName)) return undefined;
                const content = self.tsBackend.originalReadFile(fileName);
                if (!content) return undefined;
                return ts.ScriptSnapshot.fromString(content);
            },
        };

        this.tsBackend.createCompilerInfra(this.projectRoot, vfsAdapter);

        // ──────────────────────────────────────────────────────────────

        // Incremental cache: delegate to backend
        if (this.validateBuildInfoCache()) {
            try {
                const readBuildHost: ts.ReadBuildProgramHost = {
                    useCaseSensitiveFileNames: () => ts.sys.useCaseSensitiveFileNames,
                    getCurrentDirectory: () => this.projectRoot,
                    readFile: (fileName: string) => {
                        if (fileName.endsWith(".tsbuildinfo")) {
                            return ts.sys.readFile(fileName);
                        }
                        return this.tsBackend.host.readFile(fileName);
                    },
                };
                const oldProgram = ts.readBuilderProgram(this.tsBackend.compilerOptions, readBuildHost);
                if (oldProgram) {
                    this.tsBackend.startFrom(oldProgram);
                }
            } catch {
                // Corrupted cache, cold boot — backend starts fresh
            }
        }

        this.tsBackend.updateProgram();
        // Hologram/file mode: skip boot baseline - JIT baseline in interceptAtomicBatch
        // handles it scoped to target files.
        if (this.mode === "project") {
            this.tsBackend.captureBaseline(undefined, this.mode);
        }

        this.booted = true;
        // Log backend info for diagnostics
        logger.info(`Backend: ${this.tsBackend.name} (healing: ${this.tsBackend.capabilities.supportsAutoHealing}, ttrd: ${this.tsBackend.capabilities.supportsTTRD})`);
        logger.info(
            `Kernel booted. Tracking ${this.rootNames.size} files. ` +
            `Baseline: ${this.tsBackend.baselineCount} invariants.`
        );
    }

    public isBooted(): boolean {
        return this.booted;
    }

    /**
     * Project-relative POSIX paths of the program's files that import `files`,
     * resolved by the compiler (aliases included). null: not available.
     */
    public async findTypeScriptImporters(files: string[]): Promise<string[] | null> {
        if (!this.booted || files.length === 0) return null;
        return this.mutex.withLock(async () => {
            try {
                await this.flushExternalChangesLocked();
                this.tsBackend.updateProgram();
                const targets = new Set(files.map(f => this.toPosix(path.resolve(this.projectRoot, f))));
                const found = this.tsBackend.importersOf(targets);
                return found ? found.map(f => this.toPosix(path.relative(this.projectRoot, f))) : null;
            } catch {
                return null;
            }
        });
    }

    /**
     * The project's other tsconfigs that compile `files` under stricter options
     * or hold their importers outside this program, resolved with each config's
     * own options (audit 2026-12-03 F6). null: not available.
     */
    public async findOtherConfigImpact(files: string[]): Promise<OtherConfigImpact | null> {
        if (!this.booted || files.length === 0) return null;
        return this.mutex.withLock(async () => {
            try {
                return this.tsBackend.otherConfigImpact(new Set(files.map(f => path.resolve(this.projectRoot, f))));
            } catch {
                return null;
            }
        });
    }

    /** Whether no tsconfig is left to ask about an edit. `others`: those that `findOtherConfigImpact` gives, when what it exports changed. */
    public isAllAsked(edited: readonly string[], others: readonly string[]): boolean {
        const inFull = (names: readonly string[]): string[] => names.map(name => this.resolvePosixPath(name));
        return this.tsBackend.isAllAsked(inFull(edited), inFull(others));
    }

    /** Whether a file outside the program is checked before the turn ends, with the whole package of an edited one. */
    public isOfTheirPackage(file: string, edited: readonly string[]): boolean {
        return this.tsBackend.isOfTheirPackage(this.resolvePosixPath(file), edited.map(name => this.resolvePosixPath(name)));
    }

    /** The tsconfig the TypeScript program was built from (project-relative POSIX), if any. */
    public getValidatedConfigName(): string | undefined {
        return this.booted ? this.tsBackend.validatedConfigName() : undefined;
    }

    // ─── TTRD: Temporal Type Regression Detection ─────────────────────

    /**
     * Extract the compiler's resolved type for each locally-declared export.
     * Uses TypeChecker to read resolved types, not AST text.
     * Cost: O(K) where K = exports in the given files only.
     */
    // extractCanonicalTypes moved to backend (Strangler Fig Act 4)

    /**
     * Check if a type string contains toxic type patterns.
     * Uses word boundaries to avoid false positives on identifiers
     * like "Company" or "ManyToMany".
     *
     * Shared with file fragility tracker via static method.
     */
    public static isToxicType(typeStr: string): boolean {
        return isToxicType(typeStr);
    }

    /**
     * Walk a ts.Type tree and compute a toxicity score using TypeFlags.
     * No regex. No string matching. Reads bits directly from the TypeChecker.
     *
     * Asymmetric weights:
     *   any = 10 (disables all checking)
     *   unknown = 2 (safe but unresolved)
     *   Function = 5 (callable but untyped)
     *
     * Depth limit prevents CPU freeze on deeply nested types (Prisma, tRPC).
     * Cycle-safe via Set<ts.Type> pointer comparison (TS interns types).
     */
    // getToxicityScoreFromType + computeTypeRegressions moved to backend (Strangler Fig Act 4)

    // ─── NREKI L3.3: Self-Healing Agent Loop ─────────────────────────


    /**
     * SINGLE ENTRY POINT (P21, P22).
     * Atomic batch validation: inject all edits into VFS, evaluate macro-state.
     * Triple shield: Global → Syntactic → Semantic.
     */
    public async interceptAtomicBatch(
        edits: NrekiEdit[],
        dependents: string[] = [],
        computeDiff: boolean = false
    ): Promise<NrekiInterceptResult> {
        if (!this.booted) throw new Error("[NREKI] Kernel not booted");
        if (!edits || edits.length === 0) return { safe: true, exitCode: 0, latencyMs: "0.00" };

        return this.mutex.withLock(() => this.interceptAtomicBatchLocked(edits, dependents, computeDiff));
    }

    /** Caller holds the mutex for the entire validation and its cleanup. */
    private async interceptAtomicBatchLocked(
        edits: NrekiEdit[], dependents: string[], computeDiff: boolean, allowHealing = true, isSecondLook = false,
    ): Promise<NrekiInterceptResult> {
        await this.flushExternalChangesLocked();
        const isBehind = ({ targetFile }: NrekiEdit): boolean => this.tsBackend.isBehind(this.toPosix(path.resolve(this.projectRoot, targetFile)));
        // Taking an edit back reads the tsconfig again: a file that came or went without a word enters the program then.
        if (this.mode === "project" && this.mutatedFiles.size === 0
            && (this.projectBaselineStale || edits.some(isBehind) || this.tsBackend.isBaselineOld(new Set()))) {
            this.tsBackend.updateProgram(this.takeCheckedBuild());
            this.tsBackend.captureBaseline(undefined, this.mode);
            this.projectBaselineStale = false;
        }
        if (!this.mutatedFiles.size) this.validatedStubChanges.clear();
        // Corruption guard: if a previous timeout left the VFS in a partial state, rebuild
        // Moved inside mutex to prevent concurrent purgeCache() calls.
        if (this.tsBackend.isCorrupted) {
            logger.warn("Rebuilding after timeout-corrupted state.");
            this.tsBackend.purgeCache();
            this.tsBackend.updateProgram();
        }
        const txId = crypto.randomBytes(4).toString("hex");
        setTxId(txId);
        logger.info(`interceptAtomicBatch: ${edits.length} file(s)`);
        try {
            const t0 = performance.now();

            const rollbackState = new Map<string, {
                content: string | null | undefined;
                time: Date | undefined;
                wasInRoot: boolean;
            }>();

            this.logicalTime += 1000;
            const explicitlyEditedFiles = new Set<string>();
            // A-02: Snapshot vfsDirectories for rollback
            const savedDirectories = new Set(this.vfsDirectories);

            // Track which files THIS transaction adds to mutatedFiles.
            // On rollback, only these are removed — preserving prior valid mutations.
            const transactionMutated = new Set<string>();

            // Pre-populate rollback state BEFORE
            // the hologram block modifies rootNames. This captures the TRUE
            // wasInRoot value (false for new files). phase1_injectVfs has a
            // guard (!rollbackState.has) so it won't overwrite this snapshot.
            for (const edit of edits) {
                if (edit.proposedContent !== null) {
                    const posixPath = this.toPosix(path.resolve(this.projectRoot, edit.targetFile));
                    if (!rollbackState.has(posixPath)) {
                        rollbackState.set(posixPath, {
                            content: this.vfs.has(posixPath) ? this.vfs.get(posixPath) : undefined,
                            time: this.vfsClock.get(posixPath),
                            wasInRoot: this.rootNames.has(posixPath),
                        });
                    }
                }
            }

            // HOLOGRAM: set currentEditTargets so VFS hooks show them as real .ts
            if (this.mode === "hologram") {
                for (const edit of edits) {
                    if (edit.proposedContent !== null) {
                        const posixPath = this.toPosix(path.resolve(this.projectRoot, edit.targetFile));
                        this.currentEditTargets.add(posixPath);
                        // Ensure existing edited file is in rootNames for hologram pre-edit baseline;
                        // brand-new files enter rootNames in phase1_injectVfs once VFS holds content.
                        const preExists = this.vfs.has(posixPath)
                            ? this.vfs.get(posixPath) !== null
                            : this.tsBackend.host.fileExists(posixPath);
                        if (preExists && this.isTypeScriptFile(posixPath) && !this.rootNames.has(posixPath)) {
                            this.rootNames.add(posixPath);
                        }
                    }
                }
            }

            // TTRD PRE-SCAN: Identify files that will be edited (before VFS mutation)
            for (const edit of edits) {
                if (edit.proposedContent !== null) {
                    const posixPath = this.toPosix(path.resolve(this.projectRoot, edit.targetFile));
                    explicitlyEditedFiles.add(posixPath);
                }
            }

            // Importers of Go/Python files go to their LSP sidecar (phase 2.5), in
            // every mode; the rest are TypeScript importers for file/hologram mode.
            const lspDependents: string[] = [];
            const tsDependents: string[] = [];
            for (const dep of dependents) {
                (this.lspSidecars.has(path.extname(dep).toLowerCase()) ? lspDependents : tsDependents).push(dep);
            }

            // TOPOLOGICAL INJECTION: unveil dependents in hologram mode
            const filesToEvaluate = new Set<string>(explicitlyEditedFiles);
            const temporarilyUnveiled = new Set<string>();

            // Ensure pre-existing edited TS/JS files (e.g. outsideProgram files or implicit checkJs files)
            // and file-mode direct importers enter rootNames BEFORE captureBaseline runs.
            let addedExistingRoot = false;
            const ensurePreExistingInRoots = (posixPath: string): void => {
                if (!this.isTypeScriptFile(posixPath) || this.rootNames.has(posixPath)) return;
                const preExists = this.vfs.has(posixPath)
                    ? this.vfs.get(posixPath) !== null
                    : this.tsBackend.host.fileExists(posixPath);
                if (!preExists) return;
                if (!rollbackState.has(posixPath)) {
                    rollbackState.set(posixPath, {
                        content: this.vfs.has(posixPath) ? this.vfs.get(posixPath) : undefined,
                        time: this.vfsClock.get(posixPath),
                        wasInRoot: false,
                    });
                }
                this.rootNames.add(posixPath);
                addedExistingRoot = true;
            };
            for (const posixPath of explicitlyEditedFiles) {
                ensurePreExistingInRoots(posixPath);
            }
            // One that the edit deletes too: whoever imports it had no error until now.
            for (const { targetFile, proposedContent } of this.mode === "hologram" ? [] : edits) {
                if (proposedContent === null) ensurePreExistingInRoots(this.toPosix(path.resolve(this.projectRoot, targetFile)));
            }

            if (this.mode === "file") {
                // NREKI-INT-06: file mode only type-checks the evaluated set. When the
                // caller passes the direct importers of a changed API, check them too.
                for (const dep of tsDependents) {
                    const posixDep = this.toPosix(path.resolve(this.projectRoot, dep));
                    filesToEvaluate.add(posixDep);
                    ensurePreExistingInRoots(posixDep);
                }
            } else if (this.mode === "hologram") {
                for (const dep of tsDependents) {
                    const posixDep = this.toPosix(path.resolve(this.projectRoot, dep));
                    filesToEvaluate.add(posixDep);
                    if (this.prunedTsLookup.has(posixDep)) {
                        this.currentEditTargets.add(posixDep); // Or it is hidden again when TypeScript asks for it, and not checked.
                        this.prunedTsLookup.delete(posixDep);
                        this.shadowDtsLookup.delete(posixDep.replace(/\.([mc]?)tsx?$/, ".d.$1ts"));
                        if (!this.rootNames.has(posixDep)) {
                            this.rootNames.add(posixDep);
                        }
                        temporarilyUnveiled.add(posixDep);
                    } else if (!this.rootNames.has(posixDep)) {
                        const preExists = this.vfs.has(posixDep)
                            ? this.vfs.get(posixDep) !== null
                            : this.tsBackend.originalFileExists(posixDep);
                        if (preExists && this.isTypeScriptFile(posixDep)) {
                            this.currentEditTargets.add(posixDep);
                            this.prunedTsLookup.delete(posixDep);
                            this.shadowDtsLookup.delete(posixDep.replace(/\.([mc]?)tsx?$/, ".d.$1ts"));
                            this.rootNames.add(posixDep);
                            temporarilyUnveiled.add(posixDep);
                        }
                    }
                }
            }

            // Activate ambient @types/* BEFORE baseline/surface when any TS file is involved in implicit mode,
            // so a brand-new .ts file's first native Write does not look like a global program change.
            if (this.tsBackend.implicitJsMode) {
                const touchesRealTs = [...explicitlyEditedFiles, ...filesToEvaluate]
                    .some(f => /\.(?:d\.ts|d\.mts|d\.cts|tsx?|mts|cts)$/i.test(f));
                if (touchesRealTs && this.tsBackend.ensureImplicitTsTypes(true)) {
                    addedExistingRoot = true;
                }
            }

            // JIT baseline: recapture baseline scoped to files we will evaluate
            if (this.mode === "hologram" || this.mode === "file") {
                this.tsBackend.updateProgram();
                // DR/LS synced via tsBackend
                this.tsBackend.captureBaseline(filesToEvaluate, this.mode);
            } else if (this.mode === "project" && addedExistingRoot) {
                this.tsBackend.updateProgram();
                this.tsBackend.captureBaseline(undefined, this.mode);
            }

            // Pre-edit .d.ts baseline when skipLibCheck is enabled.
            const editedDts = [...explicitlyEditedFiles].filter(f => /\.d\.[cm]?ts$/i.test(f));
            if (editedDts.length > 0) {
                if (!this.tsBackend.tsProgram) this.tsBackend.updateProgram();
                this.tsBackend.captureDtsBaseline(editedDts);
            }

            // TTRD: Extract pre-mutation type contracts (before VFS injection)
            const contractFiles = this.reviewing
                ? new Set([...explicitlyEditedFiles].filter(f => !/\.d\.[cm]?ts$/i.test(f))) : explicitlyEditedFiles;
            const preContracts = await this.tsBackend.extractCanonicalTypes(contractFiles);

            // File/hologram mode check the edited files and their direct importers;
            // native previews (!allowHealing) also compare surface for external importers.
            // Plain JS files emit no .d.ts surface unless `declaration` is explicitly enabled.
            const surfaceFiles = new Set([...explicitlyEditedFiles].filter(
                f => this.isTypeScriptFile(f) && !(!this.compilerOptions.declaration && /\.(?:jsx?|mjs|cjs)$/i.test(f)),
            ));
            const createdSurfaceFiles = new Set(
                [...surfaceFiles].filter(f => !(this.vfs.has(f) ? this.vfs.get(f) !== null : this.tsBackend.host.fileExists(f))),
            );
            const withSurfaceDecls = this.mode === "file" || !allowHealing;
            const preSurface = (this.mode === "file" || this.mode === "hologram" || !allowHealing)
                && surfaceFiles.size > 0 && edits.every(e => e.proposedContent !== null)
                ? this.tsBackend.declarationSurface(surfaceFiles, withSurfaceDecls, true)
                : null;
            const compareSurface = (): {
                exportedApiUnchanged?: boolean;
                exportedApiAdditive?: boolean;
                declaresGlobals?: boolean;
                programChanged?: boolean;
            } => {
                const post = preSurface ? this.tsBackend.declarationSurface(surfaceFiles, withSurfaceDecls, false) : null;
                if (!preSurface || !post) return {};
                // A file entering or leaving the program (beyond newly created target files
                // themselves) can change what unchecked files see in file/hologram modes.
                const allTargetsNewlyCreated = surfaceFiles.size > 0 && createdSurfaceFiles.size === surfaceFiles.size;
                let programChanged = false;
                if (withSurfaceDecls && !(allTargetsNewlyCreated && !post.globalScope && !post.anyGlobalInProgram)) {
                    const key = (p: string): string => ts.sys.useCaseSensitiveFileNames ? p : p.toLowerCase();
                    const createdKeys = new Set([...createdSurfaceFiles].map(key));
                    if (preSurface.programFileSet && post.programFileSet) {
                        const preKeys = new Set([...preSurface.programFileSet].map(key));
                        const postKeys = new Set([...post.programFileSet].map(key));
                        for (const fk of preKeys) {
                            if (!postKeys.has(fk)) { programChanged = true; break; }
                        }
                        if (!programChanged) {
                            for (const fk of postKeys) {
                                if (!preKeys.has(fk) && !createdKeys.has(fk)) {
                                    programChanged = true;
                                    break;
                                }
                            }
                        }
                    } else {
                        programChanged = preSurface.programFiles !== post.programFiles;
                    }
                }
                let exportedApiUnchanged: boolean | undefined;
                if (preSurface.declarations !== null && post.declarations !== null && !programChanged) {
                    exportedApiUnchanged = createdSurfaceFiles.size === 0 && preSurface.declarations === post.declarations;
                }
                const declaresGlobals = exportedApiUnchanged !== true && (preSurface.globalScope || post.globalScope);
                let exportedApiAdditive: boolean | undefined;
                if (
                    exportedApiUnchanged !== true
                    && !programChanged
                    && !declaresGlobals
                    && preSurface.perFile
                    && post.perFile
                ) {
                    let allAdditiveOrSame = true;
                    for (const f of surfaceFiles) {
                        const preDts = preSurface.perFile.get(f);
                        const postDts = post.perFile.get(f);
                        if (preDts === null || preDts === undefined || postDts === null || postDts === undefined) {
                            allAdditiveOrSame = false;
                            break;
                        }
                        if (preDts !== postDts && !isAdditiveDeclarationChange(preDts, postDts)) {
                            allAdditiveOrSame = false;
                            break;
                        }
                    }
                    if (allAdditiveOrSame) exportedApiAdditive = true;
                }
                return {
                    exportedApiUnchanged,
                    exportedApiAdditive,
                    declaresGlobals: declaresGlobals || undefined,
                    programChanged: programChanged || undefined,
                };
            };

            // TTRD SINTÁCTICO PRE-SCAN: Python/Go
            const preRawTexts = new Map<string, string>();
            const rootPosixTTRD = this.toPosix(path.resolve(this.projectRoot));
            for (const edit of edits) {
                if (edit.proposedContent !== null) {
                    const posixPath = this.toPosix(path.resolve(this.projectRoot, edit.targetFile));
                    // PATH JAIL: Block traversal BEFORE any I/O.
                    // Without this, the LLM can read arbitrary files via targetFile.
                    if (!posixPath.startsWith(rootPosixTTRD + "/") && posixPath !== rootPosixTTRD) {
                        continue; // Phase 1 will throw the security error — skip silently here
                    }
                    const ext = path.extname(posixPath).toLowerCase();
                    if (ext === ".py" || ext === ".pyi" || ext === ".go") {
                        const vfsEntry = this.vfs.has(posixPath) ? this.vfs.get(posixPath) : undefined;
                        const oldContent = vfsEntry !== undefined
                            ? (vfsEntry ?? "")
                            : edit.baseContent !== undefined
                                ? (edit.baseContent ?? "")
                                : (this.tsBackend.host.readFile(posixPath) ?? "");
                        preRawTexts.set(posixPath, oldContent);
                    }
                }
            }

            // ─── PRE-MUTATION TOPOLOGY (OPT-IN LATENCY SHIELD) ───
            const isStructuralBatch = computeDiff
                && explicitlyEditedFiles.size > 1
                && this.rootNames.size <= 1000;

            let preTopology: { fiedler?: number; volume: number; nodeCount: number; edgeCount: number; cyclomaticComplexity?: number; activeNodes?: number; v2?: Float64Array; lambda3?: number; v3?: Float64Array; eigenvalues?: number[]; nodeIndex?: Map<string, number> } | undefined;
            if (isStructuralBatch && this.mode === "project" && this.tsBackend.tsProgram) {
                try {
                    const { SpectralTopologist } = await import("./spectral-topology.js");
                    preTopology = SpectralTopologist.analyze(this.tsBackend.tsProgram, this.rootNames);
                } catch { /* silent on hot path */ }
            }

            // Helper DRY: reused in healed path AND clean path
            const computeArchitectureDiff = async (): Promise<string | undefined> => {
                if (!isStructuralBatch || !preTopology
                    || this.mode !== "project" || !this.tsBackend.tsProgram) return undefined;
                try {
                    const { SpectralTopologist } = await import("./spectral-topology.js");
                    const postTopology = SpectralTopologist.analyze(
                        this.tsBackend.tsProgram, this.rootNames);

                    const eulerPre = preTopology.cyclomaticComplexity ?? 0;
                    const eulerPost = postTopology.cyclomaticComplexity ?? 0;
                    const eulerShift = eulerPost - eulerPre;
                    const eulerShiftStr = eulerShift > 0 ? `+${eulerShift}` : `${eulerShift}`;
                    const eulerIcon = eulerShift < 0 ? "📉 (Decoupled)"
                        : eulerShift > 0 ? "🍝 (Tangled)"
                        : "⚖️ (Stable)";

                    const delta = SpectralTopologist.computeDelta(preTopology, postTopology);
                    const preFiedlerTopo = preTopology.fiedler ?? 0;
                    const fiedlerShift = preFiedlerTopo > 0
                        ? ((delta.fiedlerPost - delta.fiedlerPre) / preFiedlerTopo) * 100
                        : 0;
                    const icon = delta.verdict === "APPROVED" ? "✅"
                        : delta.verdict === "APPROVED_DECOUPLING" ? "🚀 DECOUPLED"
                        : "⚠️ FRACTURE RISK";

                    // Combinatorial Laplacian: λ₂ not scale-invariant across different N.
                    // Valid here: pre/post share same rootNames within a batch.
                    return `\n\n**[NREKI ARCHITECTURE DIFF]** *(symbol-level topology)*\n` +
                        `λ₂ (Algebraic Connectivity): ${delta.fiedlerPre.toFixed(4)} → ` +
                        `${delta.fiedlerPost.toFixed(4)} ` +
                        `(${fiedlerShift > 0 ? '+' : ''}${fiedlerShift.toFixed(1)}%) ${icon}\n` +
                        `Circuit Rank β₁: ${eulerPre} → ${eulerPost} ` +
                        `(${eulerShiftStr}) ${eulerIcon}\n` +
                        `Verdict: ${delta.verdict.replace(/_/g, " ")}`;
                } catch { return undefined; }
            };

            // A-01: Wrap Phase 1-4 so partial VFS mutations are rolled back on throw
            // Sidecar edits hoisted for catch-path compensatory rollback
            let sidecarEdits = new Map<LspSidecarBase, Array<{filePath: string; content: string | null}>>();
            /** Takes the edit out of memory, and out of what the sidecars hold. */
            const undo = async (): Promise<void> => {
                for (const [posixPath, state] of rollbackState.entries()) {
                    if (state.content !== undefined) this.vfs.set(posixPath, state.content);
                    else this.vfs.delete(posixPath);
                    if (state.time) this.vfsClock.set(posixPath, state.time);
                    else this.vfsClock.delete(posixPath);
                    if (state.wasInRoot) this.rootNames.add(posixPath);
                    else this.rootNames.delete(posixPath);
                }
                // Without this, the LSP's internal VFS retains the rejected
                // edit and future validations run against a phantom state.
                await this.rollbackSidecars(sidecarEdits, rollbackState);
                // Remove this transaction's files from mutatedFiles
                // to prevent ghost deletion in the next commitToDisk().
                for (const file of transactionMutated) {
                    this.mutatedFiles.delete(file);
                    this.diskExpectations.delete(file);
                }
                // A-02: Restore vfsDirectories
                this.vfsDirectories = savedDirectories;
                // FIX: Clear hologram edit targets to prevent ghost unpruning
                this.currentEditTargets.clear();
            };
            const buildBefore = this.tsBackend.tsBuilder;
            if (this.mutatedFiles.size === 0) this.buildBeforeEdits = buildBefore;
            try {

            // PHASE 1: Inject entire batch into VFS
            this.phase1_injectVfs(edits, rollbackState, transactionMutated, explicitlyEditedFiles);

            // PHASE 2: Rebuild incremental program
            this.tsBackend.updateProgram(undefined, this.canMoveImports(rollbackState.keys()));

            /** Notes again the errors from before the edit, and checks the edit with them. */
            const lookAgain = async (): Promise<NrekiInterceptResult> => {
                await undo();
                const from = this.tsBackend.hasSavedErrors ? undefined : this.takeCheckedBuild() ?? buildBefore;
                this.tsBackend.purgeCache();
                this.tsBackend.updateProgram(from, true);
                this.tsBackend.captureBaseline(undefined, this.mode);
                return this.interceptAtomicBatchLocked(edits, dependents, computeDiff, allowHealing, true);
            };
            const canLookAgain = this.mode === "project" && !isSecondLook;
            // Something else changed and nobody said so: node_modules is not watched, and the watcher tells of a file a
            // moment later. The errors that come with it are not of this edit.
            if (canLookAgain && this.tsBackend.isBaselineOld(new Set([...rollbackState.keys(), ...this.mutatedFiles]))) return await lookAgain();

            // BUG 3 FIXED: Compute AI errors exactly ONCE.
            const textsBefore = new Map([...rollbackState].map(([file, { content }]) => [file, content]));
            const { errors: originalFatalErrors, packages } = await this.errorsOf(filesToEvaluate, explicitlyEditedFiles, textsBefore);
            /** Whether a file has errors that another session did not save: a global that it uses can have gone since. */
            const hasUnsavedErrors = (file: string): boolean => {
                const program = buildBefore?.getProgram(), sf = program?.getSourceFile(file);
                return sf !== undefined && program?.getSemanticDiagnostics(sf).length !== buildBefore?.getSemanticDiagnostics(sf).length;
            };
            // What another session saved does not refuse an edit for the errors of other files.
            if (canLookAgain && this.tsBackend.hasSavedErrors && originalFatalErrors.map(e => this.toPosix(path.resolve(this.projectRoot, e.file)))
                .some(file => !explicitlyEditedFiles.has(file) || hasUnsavedErrors(file))) return await lookAgain();
            /** The exported types that the edit weakens in some files. */
            const weakenedBy = async (contracts: typeof preContracts, files: Set<string>, said: PackageCheck): Promise<TypeRegression[]> => [
                ...await this.tsBackend.regressionsAsEachConfigSays(
                    this.tsBackend.computeTypeRegressions(preContracts, contracts).filter(r => !said.judged.has(r.filePath)),
                    new Set([...files].filter(file => !said.judged.has(file))), textsBefore),
                ...said.regressions,
            ];

            // ─── Phase 2.5: LSP Sidecar Validation (Go, Python) ─────────
            const sidecarResult = await this.phase2_validateSidecars(edits, originalFatalErrors, rollbackState, lspDependents);
            sidecarEdits = sidecarResult.sidecarEdits;
            const sidecarWarnings = sidecarResult.sidecarWarnings;
            const degradedLanguages = sidecarResult.degradedLanguages.length > 0
                ? sidecarResult.degradedLanguages : undefined;
            const lspCoverage = sidecarResult.lspCoverage.length > 0
                ? sidecarResult.lspCoverage : undefined;
            const collectEvaluatedDependents = (): string[] => {
                const prog = this.tsBackend.tsProgram;
                const evalSet = new Set<string>(sidecarResult.evaluatedLspDependents);
                for (const dep of tsDependents) {
                    const posixDep = this.toPosix(path.resolve(this.projectRoot, dep));
                    if (prog?.getSourceFile(posixDep)) {
                        evalSet.add(this.toPosix(path.relative(this.projectRoot, posixDep)));
                    }
                }
                return [...evalSet];
            };
            // ─── End Phase 2.5 ───────────────────────────────────────────

            // ─── TTRD SINTÁCTICO: Evaluación Post-Mutación ───
            for (const [posixPath, oldContent] of preRawTexts.entries()) {
                const newContent = this.vfs.get(posixPath) ?? "";
                const ext = path.extname(posixPath).toLowerCase();
                for (const reg of detectFileSignatureRegressions(oldContent, newContent, ext)) {
                    sidecarWarnings.push(
                        `[⚠️ TTRD WARNING] Type degradation detected in ${path.basename(posixPath)}::${reg.symbol}().\n  Reason: ${reg.reason}\n  Old: \`${reg.oldSig}\`\n  New: \`${reg.newSig}\``
                    );
                }
            }

            // PHASE 4: Verdict
            if (originalFatalErrors.length > 0) {

                // ─── NREKI L3.3: Iterative Auto-Healing (Dual Cascade) ─────────────────
                const tHealStart = performance.now();
                const healing = allowHealing ? await this.phase4_healingCascade(
                    originalFatalErrors, explicitlyEditedFiles, filesToEvaluate, transactionMutated,
                    sidecarResult.sidecarBaselines, textsBefore,
                ) : { healed: false, appliedFixes: [], newlyTouchedFiles: new Set<string>(), finalErrors: originalFatalErrors };

                if (healing.healed) {
                    const latency = (performance.now() - t0).toFixed(2);
                    const healLatency = (performance.now() - tHealStart).toFixed(2);

                    // Patch notice: tell the agent what NOT to overwrite in its next edit
                    let extraFilesWarning = "";
                    if (healing.newlyTouchedFiles.size > 0) {
                        const files = Array.from(healing.newlyTouchedFiles)
                            .map(f => path.relative(this.projectRoot, f)).join(", ");
                        extraFilesWarning = `\nWARNING: NREKI also auto-patched collateral files: ${files}. Do NOT revert them.`;
                    }

                    const patchNotice =
                        `\n\nIMPORTANT: NREKI applied these patches automatically.\n` +
                        `Your code on disk already contains these fixes. ` +
                        `Do not revert or overwrite them in your next edit.` +
                        extraFilesWarning;

                    // Group fixes by type for readable output
                    const tsFixes = healing.appliedFixes.filter(f => !f.includes("LSP Auto-Heal"));
                    const lspFixes = healing.appliedFixes.filter(f => f.includes("LSP Auto-Heal"));

                    let fixSummary = "";
                    if (tsFixes.length > 0) {
                        fixSummary += `\n  TypeScript (CodeFix API):\n${tsFixes.join("\n")}`;
                    }
                    if (lspFixes.length > 0) {
                        fixSummary += `\n  Go/Python (LSP codeAction):\n${lspFixes.join("\n")}`;
                    }

                    // TTRD post-contracts (healed path)
                    const finalEditedFiles = new Set(explicitlyEditedFiles);
                    for (const f of healing.newlyTouchedFiles) finalEditedFiles.add(f);
                    const postContracts = await this.tsBackend.extractCanonicalTypes(finalEditedFiles);
                    const regressions = await weakenedBy(postContracts, finalEditedFiles, await this.packagesSay(finalEditedFiles, textsBefore));
                    const evaluatedDependents = collectEvaluatedDependents();
                    // The healer also edited other files: never claim an unchanged API here.
                    const { declaresGlobals, programChanged } = compareSurface();

                    this.restoreHologramVeil(temporarilyUnveiled);

                    const architectureDiff = await computeArchitectureDiff();

                    return {
                        safe: true,
                        exitCode: 0,
                        latencyMs: latency,
                        healedFiles: Array.from(healing.newlyTouchedFiles),
                        errorText:
                            `[NREKI AUTO-HEAL: ${healLatency}ms] ` +
                            `Your code had structural errors. NREKI applied deterministic fixes in RAM:\n` +
                            fixSummary +
                            patchNotice,
                        regressions: regressions.length > 0 ? regressions : undefined,
                        postContracts: postContracts.size > 0
                            ? new Map([...postContracts].map(([file, syms]) =>
                                [file, new Map([...syms].map(([sym, contract]) => [sym, contract.typeStr]))]
                              ))
                            : undefined,
                        warnings: sidecarWarnings.length > 0 ? sidecarWarnings : undefined,
                        architectureDiff,
                        degradedLanguages,
                        lspCoverage,
                        declaresGlobals,
                        programChanged,
                        evaluatedDependents,
                    };
                }
                // ─── END Auto-Healing ────────────────────────────────────

                // Healing failed. Use the ORIGINAL error matrix (do not recalculate).
                const structured = originalFatalErrors; // Already NrekiStructuredError[]

                // ACID rollback of the original edit
                await undo();
                // P17 + P2 WARM-PATH: Advance clock instead of destroying program.
                this.logicalTime += 1000;
                for (const [posixPath] of rollbackState.entries()) {
                    this.vfsClock.set(posixPath, new Date(this.logicalTime));
                }
                this.tsBackend.updateProgram(buildBefore);
                // DR/LS synced via tsBackend

                const latency = (performance.now() - t0).toFixed(2);
                latencyTracker.record("intercept", parseFloat(latency));

                this.restoreHologramVeil(temporarilyUnveiled);

                return {
                    safe: false, exitCode: 2, latencyMs: latency, structured,
                    errorText:
                        `[Edit rejected - ${latency}ms] Atomic transaction aborted. ` +
                        `${originalFatalErrors.length} violation(s) detected in RAM.\n` +
                        formatErrorList(structured, {
                            isPrimary: (e) => explicitlyEditedFiles.has(this.toPosix(path.resolve(this.projectRoot, e.file))),
                        }) +
                        `\nACTION: Disk untouched. Fix the code and retry.`,
                };
            }

            // TTRD post-contracts (clean path)
            const postContracts = await this.tsBackend.extractCanonicalTypes(contractFiles);
            const regressions = await weakenedBy(postContracts, contractFiles, packages);
            const evaluatedDependents = collectEvaluatedDependents();

            // Same declarations and same program files: nothing beyond the checked
            // files can change. Otherwise the footer asks for tsc.
            const surface = compareSurface();

            this.restoreHologramVeil(temporarilyUnveiled);

            const architectureDiff = await computeArchitectureDiff();

            return {
                safe: true,
                exitCode: 0,
                latencyMs: (() => { const l = (performance.now() - t0).toFixed(2); latencyTracker.record("intercept", parseFloat(l)); return l; })(),
                regressions: regressions.length > 0 ? regressions : undefined,
                postContracts: postContracts.size > 0
                    ? new Map([...postContracts].map(([file, syms]) =>
                        [file, new Map([...syms].map(([sym, contract]) => [sym, contract.typeStr]))]
                      ))
                    : undefined,
                warnings: sidecarWarnings.length > 0 ? sidecarWarnings : undefined,
                architectureDiff,
                degradedLanguages,
                lspCoverage,
                evaluatedDependents,
                ...surface,
            };

            } catch (phaseError) {
                // A-01: Rollback partial VFS mutations from Phase 1 on any throw
                await undo();
                this.restoreHologramVeil(temporarilyUnveiled);
                // FIX: Poison the compiler cache to force cold rebuild.
                // Without this, the TypeScript BuilderProgram retains state
                // from the failed transaction, causing phantom errors on
                // the next interceptAtomicBatch call.
                this.tsBackend.purgeCache(true);
                throw phaseError;
            }
        } finally {
            clearTxId();
        }
    }

    /**
     * What the edit in memory breaks. `before`: the edited files as they were, `undefined` for what the disk has. `isHealed`:
     * whether NREKI added something to it.
     */
    private async errorsOf(
        filesToEvaluate: Set<string>, editedFiles: Set<string>, before: ReadonlyMap<string, string | null | undefined>, isHealed = false,
    ): Promise<{ errors: NrekiStructuredError[]; packages: PackageCheck }> {
        const found = withoutEnvironmentErrors(await this.tsBackend.getDiagnostics(filesToEvaluate, editedFiles, this.mode), this.projectRoot);
        const packages = await this.packagesSay(editedFiles, before), ofPackages = withoutEnvironmentErrors(packages.errors, this.projectRoot);
        const fileOf = (e: NrekiStructuredError) => this.toPosix(path.resolve(this.projectRoot, e.file));
        const ofRoot = this.tsBackend.errorsAsEachConfigSays(
            found.filter(e => !packages.judged.has(fileOf(e))), new Set([...filesToEvaluate].filter(file => !packages.judged.has(file))),
            editedFiles, before, ofPackages.length > 0, isHealed);
        // Two programs can tell the same one.
        const seen = new Set<string>(), isNew = (e: NrekiStructuredError) => seen.size < seen.add(`${fileOf(e)}:${e.line}:${e.column}:${e.code}`).size;
        return { errors: [...ofRoot, ...ofPackages].filter(isNew), packages };
    }

    /** What the configs below the root say of the edit in memory, when the project has none or the file is of another checkout. */
    private packagesSay(editedFiles: ReadonlySet<string>, before: ReadonlyMap<string, string | null | undefined>): Promise<PackageCheck> {
        const deleted = [...before.keys()].filter(file => this.vfs.get(file) === null);
        return this.tsBackend.validateEnclosingSubconfigs([...new Set([...editedFiles, ...deleted])].map(file => ({
            targetFile: file, baseContent: before.get(file),
            proposedContent: this.vfs.has(file) ? this.vfs.get(file) ?? null : this.diskContentOrNull(file),
        })));
    }

    /** Validate a native tool's exact proposal without committing or auto-healing. */
    public async previewAtomicBatch(edits: NrekiEdit[], dependents: string[] = []): Promise<NrekiInterceptResult> {
        if (!this.booted) throw new Error("[NREKI] Kernel not booted");
        if (edits.length === 0) return { safe: true, exitCode: 0, latencyMs: "0.00" };
        return this.mutex.withLock(async () => {
            // A MCP edit may have validated and still be awaiting its commit.
            // Never clear, incorporate or commit that transaction in a preview.
            if (this.mutatedFiles.size > 0) return {
                safe: false, exitCode: 2, latencyMs: "0.00",
                errorText: "[NREKI] Another edit is awaiting commit. Retry after it completes.",
            };
            const files = [...edits.map(e => e.targetFile), ...dependents];
            for (const file of files) safePath(this.projectRoot, file);
            await this.flushExternalChangesLocked();
            const staleFiles = files.filter(file => this.isPreviewFileStale(file));
            if (staleFiles.length > 0) {
                await this.notifyExternalChangeLocked(staleFiles);
            }
            try {
                const result = await this.interceptAtomicBatchLocked(edits, dependents, false, false);
                if (!result.safe) return result;
                const conflicts = this.findDiskConflicts(this.mutatedFiles);
                if (conflicts.length > 0) return {
                    ...result, safe: false, exitCode: 2, errorText: new NrekiConflictError(conflicts).message,
                };
                if (result.regressions?.length) return {
                    ...result, safe: false, exitCode: 2,
                    errorText: "[NREKI] Native edit weakens type safety: " + result.regressions.map(
                        r => `${r.symbol}: ${r.oldType} -> ${r.newType}`,
                    ).join("\n"),
                };
                const hasTypeScript = edits.some(e => {
                    const p = this.resolvePosixPath(e.targetFile);
                    return this.isTypeScriptFile(p) && !(!this.compilerOptions.declaration && /\.(?:jsx?|mjs|cjs)$/i.test(p));
                });
                const surfaceSafe = (result.exportedApiUnchanged === true || result.exportedApiAdditive === true)
                    && !result.declaresGlobals
                    && !result.programChanged;
                if (hasTypeScript && this.mode !== "project" && !surfaceSafe) return {
                    ...result, safe: false, exitCode: 2,
                    errorText: "[NREKI] Native edit changes declarations beyond this validation mode's coverage. Use nreki_code action:\"batch_edit\" and run the project compiler.",
                };
                // A native Write takes place after this preview releases the lock.
                const stubs = edits.filter(e => e.proposedContent !== null && /\.pyi$/i.test(e.targetFile))
                    .map(e => this.resolvePosixPath(e.targetFile)).filter(file => !fs.existsSync(file));
                for (const stub of stubs) {
                    this.nativeStubProbes.add(stub);
                    if (this.nativeStubProbes.size > 256) dropOldest(this.nativeStubProbes);
                }
                return result;
            } finally {
                // Validation, rollback and sidecar resync share one lock: a MCP
                // commit can never materialize the native tool's preview.
                await this.rollbackAllLocked(true);
            }
        });
    }

    /**
     * What edits already on disk broke. A native tool writes the file itself, so nothing is staged: the text each file
     * had before goes back in memory, its errors are the baseline, and the disk is validated as the proposal. Only the
     * edited files and `dependents` are checked, in every mode: the caller adds the importers when the API changed.
     * `whole` checks every file of the program instead, as tsc would, against the same files before the edits.
     * Writes nothing, and leaves the compiler on what the disk holds.
     */
    public async reviewAppliedEdits(
        edits: ReadonlyArray<{ targetFile: string; before: string | null }>, dependents: string[] = [], whole = false,
    ): Promise<NrekiInterceptResult> {
        if (!this.booted) throw new Error("[NREKI] Kernel not booted");
        if (edits.length === 0) return { safe: true, exitCode: 0, latencyMs: "0.00" };
        return this.mutex.withLock(async () => {
            if (this.mutatedFiles.size > 0) throw new Error("[NREKI] Another edit is awaiting commit.");
            const edited = new Set(edits.map(e => this.resolvePosixPath(safePath(this.projectRoot, e.targetFile))));
            this.noteStart(edits.map(e => [this.resolvePosixPath(safePath(this.projectRoot, e.targetFile)), e.before?.replace(/^\uFEFF/, "") ?? null]));
            // The rest of the disk first. The watcher reports these files too: their new text is the proposal below, and
            // each rebuild of the program costs ~100 ms on a 70-file React project.
            for (const file of dependents) {
                if (this.isPreviewFileStale(safePath(this.projectRoot, file))) this.pendingExternalChanges.add(this.resolvePosixPath(file));
            }
            for (const p of edited) this.pendingExternalChanges.delete(p);
            await this.flushExternalChangesLocked();
            if (edits.some(e => e.before === null)) this.tsBackend.otherConfigsSaw([], true);
            const proposals: NrekiEdit[] = [...edited].map(p => ({ targetFile: p, proposedContent: this.diskContentOrNull(p) }));
            const mode = this.mode;
            const everything = whole && mode !== "hologram";
            this.mode = everything ? "project" : mode === "project" ? "file" : mode;
            try {
                this.logicalTime += 1000;
                for (const { targetFile, before } of edits) {
                    const p = this.resolvePosixPath(targetFile);
                    this.vfs.set(p, before === null ? null : before.replace(/^\uFEFF/, ""));
                    this.vfsClock.set(p, new Date(this.logicalTime));
                    if (before === null) this.rootNames.delete(p);
                }
                if (everything) {
                    this.tsBackend.updateProgram();
                    this.tsBackend.captureBaseline(undefined, this.mode);
                }
                this.projectBaselineStale = false; // the one just taken, if any, is the right one for this call
                this.reviewing = true;
                return await this.interceptAtomicBatchLocked(proposals, dependents, false, false);
            } finally {
                this.reviewing = false;
                for (const p of edited) {
                    this.bumpDiskVersion(p);
                    this.jitClassifiedCache.delete(p);
                    this.shadowContent.delete(p);
                    this.prunedFiles.delete(p);
                }
                this.buildBeforeEdits = undefined; // the disk has the edits, as the last build does
                await this.rollbackAllLocked(true);
                this.mode = mode;
                this.projectBaselineStale = mode === "project";
            }
        });
    }

    /**
     * Of the files that use some edited ones, those that hold a type error as the disk is now, also for the tsconfig of
     * their package. One without any cannot hold a new one, so only these need the comparison with the state before an
     * edit, which checks each file twice: usually none, once the callers are updated.
     */
    public async filesWithErrors(files: readonly string[], edited: readonly string[]): Promise<string[]> {
        if (!this.booted || this.mode === "hologram") return [...files];
        return this.mutex.withLock(async () => {
            await this.flushExternalChangesLocked();
            const program = this.tsBackend.tsProgram, wrong = this.wrongForTheirConfig(files, edited);
            return files.filter(file => {
                const name = this.resolvePosixPath(file), source = program?.getSourceFile(name);
                return !program || !source || wrong.has(name) || program.getSemanticDiagnostics(source).length > 0;
            });
        });
    }

    /** Of the files that use some edited ones, those that the tsconfig of their package finds wrong. The one of the project can let them through. */
    public async wrongInTheirPackage(files: readonly string[], edited: readonly string[]): Promise<string[]> {
        if (!this.booted || this.mode === "hologram") return [];
        return this.mutex.withLock(async () => {
            await this.flushExternalChangesLocked();
            const wrong = this.wrongForTheirConfig(files, edited);
            return files.filter(file => wrong.has(this.resolvePosixPath(file)));
        });
    }

    private wrongForTheirConfig(files: readonly string[], edited: readonly string[]): ReadonlySet<string> {
        const inFull = (names: readonly string[]): string[] => names.map(name => this.resolvePosixPath(name));
        return this.tsBackend.wrongInTheirPackage(inFull(edited), inFull(files));
    }

    // ─── Extracted Phases (v8.3) ──────────────────────────────────────

    private phase1_injectVfs(
        edits: NrekiEdit[],
        rollbackState: Map<string, { content: string | null | undefined; time: Date | undefined; wasInRoot: boolean }>,
        transactionMutated: Set<string>,
        explicitlyEditedFiles: Set<string>,
    ): void {
        for (const edit of edits) {
            const posixPath = this.toPosix(path.resolve(this.projectRoot, edit.targetFile));
            const rootPosix = this.toPosix(path.resolve(this.projectRoot));

            if (!posixPath.startsWith(rootPosix + "/") && posixPath !== rootPosix) {
                throw new Error(
                    `[NREKI] Security rejection: Path traversal blocked. ` +
                    `"${edit.targetFile}" resolves outside project root.`
                );
            }

            const currentlyInRoots = this.rootNames.has(posixPath);

            if (!rollbackState.has(posixPath)) {
                rollbackState.set(posixPath, {
                    content: this.vfs.has(posixPath) ? this.vfs.get(posixPath) : undefined,
                    time: this.vfsClock.get(posixPath),
                    wasInRoot: currentlyInRoots,
                });
            }

            // INT-03: remember which disk state this edit was computed from.
            this.captureDiskExpectation(posixPath, edit.baseContent);

            this.vfs.set(posixPath, edit.proposedContent);
            this.vfsClock.set(posixPath, new Date(this.logicalTime));
            if (!this.mutatedFiles.has(posixPath)) transactionMutated.add(posixPath);
            this.mutatedFiles.add(posixPath);

            if (edit.proposedContent === null) {
                this.rootNames.delete(posixPath);
            } else {
                explicitlyEditedFiles.add(posixPath);
                if (!currentlyInRoots && this.isTypeScriptFile(posixPath)) {
                    this.rootNames.add(posixPath);
                }
                this.stageFoldersOf(posixPath);
            }
        }
    }

    /** The folders of a file in memory are there for the compiler, also when the disk does not have them. */
    private stageFoldersOf(posixPath: string): void {
        const root = this.toPosix(path.resolve(this.projectRoot));
        for (let dir = path.posix.dirname(posixPath); dir.length >= root.length && dir !== root && dir !== "."; dir = path.posix.dirname(dir)) {
            this.vfsDirectories.add(dir);
        }
    }

    private async phase2_validateSidecars(
        edits: NrekiEdit[],
        originalFatalErrors: NrekiStructuredError[],
        rollbackState: ReadonlyMap<string, { content: string | null | undefined }>,
        lspDependents: readonly string[] = [],
    ): Promise<{
        sidecarEdits: Map<LspSidecarBase, Array<{ filePath: string; content: string | null }>>;
        sidecarWarnings: string[];
        degradedLanguages: string[];
        sidecarBaselines: Map<LspSidecarBase, ErrorBaseline>;
        lspCoverage: LspDependentsCoverage[];
        evaluatedLspDependents: string[];
    }> {
        const sidecarEdits = new Map<LspSidecarBase, Array<{ filePath: string; content: string | null }>>();
        // The same files at their content BEFORE this transaction (baseline input).
        const preEdit = new Map<LspSidecarBase, Array<{ filePath: string; content: string | null }>>();
        const sidecarBaselines = new Map<LspSidecarBase, ErrorBaseline>();
        const sidecarWarnings: string[] = [];
        const degradedLanguages: string[] = [];
        const lspCoverage: LspDependentsCoverage[] = [];
        const evaluatedLspDependents: string[] = [];

        for (const edit of edits) {
            const posixPath = this.toPosix(path.resolve(this.projectRoot, edit.targetFile));
            const ext = path.extname(posixPath).toLowerCase();
            const sidecar = this.lspSidecars.get(ext);
            if (!sidecar) continue;
            const list = sidecarEdits.get(sidecar) || [];
            list.push({ filePath: posixPath, content: edit.proposedContent });
            sidecarEdits.set(sidecar, list);
            // A deletion is not opened just to be measured: it stays a no-op for
            // a file the server never had open.
            if (edit.proposedContent === null) continue;
            const staged = rollbackState.get(posixPath)?.content;
            const before = staged !== undefined ? staged
                : edit.baseContent !== undefined ? edit.baseContent
                : this.diskContentOrNull(posixPath);
            const pre = preEdit.get(sidecar) || [];
            pre.push({ filePath: posixPath, content: before });
            preEdit.set(sidecar, pre);
        }

        for (const [sidecar, scEdits] of sidecarEdits) {
            if (!sidecar.isHealthy()) {
                try {
                    await sidecar.boot();
                } catch {
                    degradedLanguages.push(sidecar.languageId);
                    sidecarWarnings.push(
                        `[⚠️ NREKI WARNING: '${sidecar.command[0]}' not found or crashed. ` +
                        `Layer 2 Semantic Shield OFFLINE for ${sidecar.languageId} files. ` +
                        `Code passed syntax only. Install to enable strict validation.]`,
                    );
                    continue;
                }
            }
            try {
                // The server reports the errors of EVERY open document. Those that
                // exist before the edit are the baseline; only what the edit adds
                // is fatal (as for TypeScript). Without it, one old error rejected
                // each later edit in that language.
                //
                // The server reports OPEN documents only, so the files that can break
                // because of this edit (same package, importers) are opened before
                // the baseline is taken: an edit that changed `Greet` to return int
                // was accepted while main.go, never opened, no longer compiled.
                const watch = this.sidecarWatchList(sidecar, scEdits, lspDependents);
                const before = [...(preEdit.get(sidecar) ?? []), ...watch.staged];
                if (sidecar.languageId === "python") this.refreshImportedStubs(sidecar, [...before, ...scEdits]);
                const baseline = countErrors(await sidecar.baselineErrors(
                    before,
                    watch.fromDisk,
                ));
                sidecarBaselines.set(sidecar, baseline);
                lspCoverage.push({
                    languageId: sidecar.languageId,
                    // A dependent the graph still lists but that is gone from disk is not open.
                    checked: watch.stagedDependents + watch.fromDisk.filter(p => sidecar.hasOpenDocument(p)).length,
                    skipped: watch.skipped,
                });
                const sidecarErrors = await sidecar.validateEdits(scEdits);
                for (const dep of lspDependents) {
                    const posixDep = this.toPosix(path.resolve(this.projectRoot, dep));
                    if (sidecar.hasOpenDocument(posixDep)) {
                        evaluatedLspDependents.push(this.toPosix(path.relative(this.projectRoot, posixDep)));
                    }
                }
                originalFatalErrors.push(...errorsBeyondBaseline(sidecarErrors, baseline));
            } catch (err) {
                const reason = messageOf(err) ?? String(err);
                degradedLanguages.push(sidecar.languageId);
                sidecarWarnings.push(
                    `[⚠️ NREKI WARNING: ${sidecar.languageId} validation failed (${reason.slice(0, 160)}). ` +
                    `Code passed without semantic check.]`,
                );
            }
        }

        return { sidecarEdits, sidecarWarnings, degradedLanguages, sidecarBaselines, lspCoverage, evaluatedLspDependents };
    }

    /**
     * The documents a sidecar must have open besides the edited ones:
     *  - `fromDisk`: dependents of the edited files — files compiled with them
     *    (sidecar.companionFiles) first, then the importers the caller found in
     *    the dependency graph — capped at LSP_DEPENDENT_CAP. The sidecar opens
     *    them from disk and keeps them equal to it.
     *  - `staged`: files of this language still staged in the VFS (an earlier
     *    uncommitted transaction), pinned at their staged content.
     */
    private sidecarWatchList(
        sidecar: LspSidecarBase,
        scEdits: ReadonlyArray<{ filePath: string }>,
        lspDependents: readonly string[],
    ): {
        fromDisk: string[];
        staged: Array<{ filePath: string; content: string | null }>;
        /** How many entries of `staged` are dependents (the rest are only pinned). */
        stagedDependents: number;
        skipped: number;
    } {
        const fold = (p: string): string => (process.platform === "win32" ? p.toLowerCase() : p);
        const rootPosix = this.toPosix(path.resolve(this.projectRoot));
        const seen = new Set(scEdits.map(e => fold(e.filePath)));
        const candidates: string[] = [];
        const consider = (raw: string): void => {
            const posixPath = this.toPosix(path.resolve(this.projectRoot, raw));
            if (!posixPath.startsWith(rootPosix + "/") || seen.has(fold(posixPath))) return;
            seen.add(fold(posixPath));
            candidates.push(posixPath);
        };
        for (const edit of scEdits) {
            for (const companion of sidecar.companionFiles(edit.filePath)) consider(companion);
        }
        for (const dep of lspDependents) {
            if (this.lspSidecars.get(path.extname(dep).toLowerCase()) === sidecar) consider(dep);
        }

        const fromDisk: string[] = [];
        const staged: Array<{ filePath: string; content: string | null }> = [];
        let skipped = 0;
        for (const posixPath of candidates) {
            if (fromDisk.length + staged.length >= NrekiKernel.LSP_DEPENDENT_CAP) { skipped++; continue; }
            if (!this.vfs.has(posixPath)) { fromDisk.push(posixPath); continue; }
            const content = this.vfs.get(posixPath);
            // A dependent pending deletion has nothing left to break.
            if (content !== null && content !== undefined) staged.push({ filePath: posixPath, content });
        }
        const stagedDependents = staged.length;
        // Not dependents, but staged: the sidecar must not reset them to the disk.
        for (const [posixPath, content] of this.vfs) {
            if (seen.has(fold(posixPath))) continue;
            if (this.lspSidecars.get(path.extname(posixPath).toLowerCase()) !== sidecar) continue;
            staged.push({ filePath: posixPath, content });
        }
        return { fromDisk, staged, stagedDependents, skipped };
    }

    private async phase4_healingCascade(
        originalFatalErrors: NrekiStructuredError[],
        explicitlyEditedFiles: Set<string>,
        filesToEvaluate: Set<string>,
        transactionMutated: Set<string>,
        sidecarBaselines: ReadonlyMap<LspSidecarBase, ErrorBaseline>,
        before: ReadonlyMap<string, string | null | undefined>,
    ): Promise<{
        healed: boolean;
        appliedFixes: string[];
        newlyTouchedFiles: Set<string>;
        finalErrors: NrekiStructuredError[];
    }> {
        const tsOnlyErrors = originalFatalErrors.filter(e => this.isTypeScriptFile(e.file));
        const lspOnlyErrors = originalFatalErrors.filter(e => !this.isTypeScriptFile(e.file));

        let isFullyHealed = true;
        const allAppliedFixes: string[] = [];
        const allNewlyTouchedFiles = new Set<string>();

        let remainingTsErrors: NrekiStructuredError[] = tsOnlyErrors;
        if (tsOnlyErrors.length > 0) {
            const tsContext: TsHealingContext = {
                mode: this.mode,
                readContent: (p) => {
                    // v10.5.2: distinguish tombstone (null) from absent (undefined).
                    // Tombstone = file deleted in pending tx → return "" (no zombie disk read).
                    // Absent = file not in VFS → fall through to disk.
                    if (this.vfs.has(p)) {
                        const v = this.vfs.get(p);
                        return v ?? "";
                    }
                    // INT-03: a collateral file is about to be patched from its disk state.
                    this.captureDiskExpectation(p);
                    return this.tsBackend.host.readFile(p) ?? "";
                },
                // SEC-02: drop any fix that would write outside the project, through a
                // symlink, into a sensitive file, or under node_modules/.git/.nreki.
                getAutoFixes: async (f, e) => {
                    const fixes = await this.tsBackend.getAutoFixes(f, e);
                    return fixes.filter(fix => fix.changes.every(c => this.isHealWritable(c.filePath)));
                },
                createSavepoint: (p) => ({
                    content: this.vfs.has(p) ? this.vfs.get(p) : undefined,
                    time: this.vfsClock.get(p),
                    wasInRoot: this.rootNames.has(p),
                }),
                applyMicroPatch: (p, content) => {
                    if (!this.isHealWritable(p)) {
                        throw new Error(`[NREKI] Security rejection: auto-heal may not write "${p}".`);
                    }
                    this.vfs.set(p, content);
                    // Its own time: with the one of the edit, the language service went on with the text from before the
                    // patch, and the next fix was looked for in places that it does not have.
                    this.vfsClock.set(p, new Date(this.logicalTime += 1000));
                    if (this.isTypeScriptFile(p) && !this.rootNames.has(p)) {
                        this.rootNames.add(p);
                    }
                },
                recompileAndEvaluate: async (evalSet, editSet) => {
                    this.logicalTime += 1000;
                    this.tsBackend.updateProgram();
                    return (await this.errorsOf(evalSet, editSet, before, true)).errors;
                },
                executeRollback: (undoLog, isMacro) => {
                    for (const [p, state] of undoLog.entries()) {
                        if (state.content !== undefined) this.vfs.set(p, state.content);
                        else this.vfs.delete(p);
                        if (state.time) this.vfsClock.set(p, state.time);
                        else this.vfsClock.delete(p);
                        if (state.wasInRoot) this.rootNames.add(p);
                        else this.rootNames.delete(p);
                    }
                    this.logicalTime += 1000;
                    if (isMacro) {
                        for (const p of undoLog.keys()) {
                            if (this.vfs.has(p)) this.vfsClock.set(p, new Date(this.logicalTime));
                        }
                    }
                    this.tsBackend.updateProgram();
                },
                recordStat: (healed) => {
                    if (healed) this._healingStats.applied++;
                    else this._healingStats.failed++;
                },
            };

            const tsHealing = await attemptAutoHealing(
                tsOnlyErrors, explicitlyEditedFiles, filesToEvaluate, tsContext
            );
            if (!tsHealing.healed) isFullyHealed = false;
            remainingTsErrors = tsHealing.finalErrors;
            allAppliedFixes.push(...tsHealing.appliedFixes);
            for (const f of tsHealing.newlyTouchedFiles) allNewlyTouchedFiles.add(f);
            if (tsHealing.healed) {
                for (const f of tsHealing.newlyTouchedFiles) explicitlyEditedFiles.add(f);
            }
        }

        let remainingLspErrors: NrekiStructuredError[] = lspOnlyErrors;
        if (isFullyHealed && lspOnlyErrors.length > 0) {
            const errorsBySidecar = new Map<LspSidecarBase, NrekiStructuredError[]>();
            // An error no backend can fix (a global TypeScript diagnostic, the cascade
            // limit) stays an error. It used to be dropped here, and the edit was
            // reported as auto-healed with no fix applied.
            const unhealable: NrekiStructuredError[] = [];
            for (const err of lspOnlyErrors) {
                const ext = path.extname(err.file).toLowerCase();
                const sidecar = this.lspSidecars.get(ext);
                if (sidecar) {
                    const arr = errorsBySidecar.get(sidecar) || [];
                    arr.push(err);
                    errorsBySidecar.set(sidecar, arr);
                } else {
                    unhealable.push(err);
                }
            }
            remainingLspErrors = [...unhealable];
            if (unhealable.length > 0) {
                isFullyHealed = false;
                for (const errors of errorsBySidecar.values()) remainingLspErrors.push(...errors);
                errorsBySidecar.clear(); // the edit is rejected anyway: no LSP fix is tried
            }
            for (const [sidecar, errors] of errorsBySidecar.entries()) {
                const lspContext: LspHealingContext = {
                    languageId: sidecar.languageId,
                    isDead: () => sidecar.isDead,
                    readContent: (p) => {
                        const v = this.vfs.get(p);
                        if (v !== undefined && v !== null) return v;
                        this.captureDiskExpectation(p);
                        // BOM-stripped like every other NREKI read (offsets stay aligned).
                        return readSource(p);
                    },
                    // SEC-02: lexical startsWith() let symlinks and sensitive files through.
                    resolvePath: (rawPath) => {
                        const resolved = this.toPosix(path.resolve(this.projectRoot, rawPath));
                        return this.isHealWritable(resolved) ? resolved : null;
                    },
                    getLspOffset: (content, line, character) =>
                        this.getLspOffset(content, line, character),
                    // AUDIT FIX (Patch 5 / v10.5.9): `as any` removed — the
                    // sidecar now returns the canonical LspCodeAction[] shape.
                    requestCodeActions: (file, diagnostic) =>
                        sidecar.requestCodeActions(file, diagnostic),
                    validateLspEdits: async (editedFiles) => {
                        this.logicalTime += 1000;
                        const scEdits = Array.from(editedFiles).map(f => ({
                            filePath: f, content: this.vfs.get(f) ?? null,
                        }));
                        // Same baseline as the verdict: a fix is judged on the
                        // errors this transaction introduced, not on old ones.
                        return errorsBeyondBaseline(
                            await sidecar.validateEdits(scEdits),
                            sidecarBaselines.get(sidecar),
                        );
                    },
                    createSavepoint: (p) => ({
                        content: this.vfs.has(p) ? this.vfs.get(p) : undefined,
                        time: this.vfsClock.get(p),
                    }),
                    applyMicroPatch: (p, content) => {
                        if (!this.isHealWritable(p)) {
                            throw new Error(`[NREKI] Security rejection: auto-heal may not write "${p}".`);
                        }
                        this.vfs.set(p, content);
                        this.vfsClock.set(p, new Date(this.logicalTime));
                    },
                    executeRollback: async (undoLog, isMacro) => {
                        const rollbacks: Array<{ filePath: string; content: string | null }> = [];
                        for (const [p, state] of undoLog.entries()) {
                            if (state.content !== undefined) this.vfs.set(p, state.content);
                            else this.vfs.delete(p);
                            if (state.time) this.vfsClock.set(p, state.time);
                            else this.vfsClock.delete(p);
                            // undefined = not staged before the fix (a collateral file): the
                            // LSP goes back to its DISK content. `?? null` tombstoned a real
                            // file, leaving an empty overlay behind for every later edit.
                            rollbacks.push({
                                filePath: p,
                                content: state.content !== undefined ? state.content : this.diskContentOrNull(p),
                            });
                        }
                        if (isMacro) this.logicalTime += 1000;
                        if (rollbacks.length > 0) {
                            try {
                                await sidecar.validateEdits(rollbacks);
                            } catch {
                                sidecar.isDead = true;
                            }
                        }
                    },
                    recordStat: (healed) => {
                        if (healed) this._healingStats.applied++;
                        else this._healingStats.failed++;
                    },
                };

                const lspHealing = await attemptLspAutoHealing(errors, explicitlyEditedFiles, lspContext);
                if (!lspHealing.healed) {
                    isFullyHealed = false;
                    remainingLspErrors.push(...lspHealing.finalErrors);
                } else {
                    allAppliedFixes.push(...lspHealing.appliedFixes);
                    for (const f of lspHealing.newlyTouchedFiles) allNewlyTouchedFiles.add(f);
                    for (const f of lspHealing.newlyTouchedFiles) explicitlyEditedFiles.add(f);
                }
            }
        }

        const healed = isFullyHealed && (remainingTsErrors.length + remainingLspErrors.length) === 0;

        if (healed) {
            for (const f of allNewlyTouchedFiles) {
                if (!this.mutatedFiles.has(f)) transactionMutated.add(f);
                this.mutatedFiles.add(f);
            }
        }

        return {
            healed,
            appliedFixes: allAppliedFixes,
            newlyTouchedFiles: allNewlyTouchedFiles,
            finalErrors: [...remainingTsErrors, ...remainingLspErrors],
        };
    }

    /** Files currently staged in VFS for the pending commit (including Auto-Heal patches). */
    public getStagedWrites(): Array<{ filePath: string; content: string | null }> {
        return [...this.mutatedFiles].map(posixPath => ({
            filePath: path.normalize(posixPath),
            content: this.vfs.get(posixPath) ?? null,
        }));
    }

    /**
     * Two-Phase Atomic Commit with physical rollback (P2, P18, P27, P32).
     * Phase 1: Backup existing files to .bak
     * Phase 2: Write new content via temp+rename
     * Phase 3: Clean backups on success
     * On failure: restore all .bak files
     */
    public async commitToDisk(): Promise<void> {
        return this.mutex.withLock(async () => {
        const physicalUndoLog: { target: string; backup: string | null }[] = [];
        const createdTmps: string[] = [];
        const textsBefore = new Map<string, string | null>();
        // Targets Phase 2 actually changed: a backup missing for one of these
        // means the rollback cannot put it back.
        const written = new Set<string>();

        // Scope writes to files mutated in the current transaction only.
        // Prevents stale VFS entries from prior intercepts leaking into this commit.
        const filesToCommit = new Set(this.mutatedFiles);
        // Per-process WAL: a concurrent NREKI instance in the same repo must never
        // recover (or delete) a log that belongs to a commit still in flight.
        const walPath = path.join(this.projectRoot, ".nreki", "transactions", `wal-${process.pid}.json`);
        let walWritten = false;

        try {
            // PHASE 0: Pre-flight. Every target must be a legitimate project file
            // (defense in depth for SEC-02), and nothing may have changed on disk
            // since the edit was computed (INT-03 — IDE save, formatter, 2nd agent).
            for (const posixPath of filesToCommit) this.assertCommitTarget(path.normalize(posixPath));
            // An external dependency may have changed after validation. Its
            // notification was deferred to preserve this staged transaction;
            // abort rather than commit against a compiler state now outdated.
            if (filesToCommit.size > 0 && (this.pendingExternalChanges.size || this.validatedStubChanges.size)) {
                const changed = new Set(this.pendingExternalChanges);
                for (const [stub, digest] of this.validatedStubChanges) {
                    if (this.stubDiskDigest(stub) !== digest) changed.add(stub);
                    else if (!filesToCommit.has(stub)) changed.delete(stub);
                }
                if (changed.size) throw new NrekiConflictError([...changed].map(file =>
                    path.relative(this.projectRoot, file).replace(/\\/g, "/")));
            }
            const conflicts = this.findDiskConflicts(filesToCommit);
            if (conflicts.length > 0) throw new NrekiConflictError(conflicts);
            // The backups and the WAL live in .nreki/transactions: never written
            // through a `.nreki` link shipped with the repository.
            const txDir = path.dirname(walPath);
            const linkedTx = unsafeWriteTarget(this.projectRoot, walPath);
            if (linkedTx) {
                throw new Error(`.nreki/transactions is ${linkedTx}: NREKI keeps its crash-recovery log there and ` +
                    `does not write through links. Nothing was written; remove the link and retry.`);
            }

            // PHASE 1: Physical backup
            for (const posixPath of filesToCommit) {
                const osPath = path.normalize(posixPath);
                textsBefore.set(posixPath, this.diskContentOrNull(posixPath));
                if (fs.existsSync(osPath)) {
                    if (!fs.existsSync(txDir)) fs.mkdirSync(txDir, { recursive: true });
                    const bak = path.join(txDir, `${crypto.randomBytes(4).toString("hex")}.bak`);
                    fs.copyFileSync(osPath, bak, fs.constants.COPYFILE_EXCL);
                    physicalUndoLog.push({ target: osPath, backup: bak });
                } else {
                    physicalUndoLog.push({ target: osPath, backup: null });
                }
            }

            // WAL: Write intent log before destructive Phase 2.
            // If the process crashes between Phase 1 (backup) and Phase 2 (write),
            // boot() will find this WAL and automatically restore from backups.
            // The WAL is mandatory: without it a crash mid-Phase-2 leaves a
            // multi-file commit half-applied with no recovery path. A failure
            // here aborts the commit before anything destructive happens.
            if (physicalUndoLog.length > 0) {
                // Atomic write via temp+rename (writeStateFile). writeFileSync overwrites
                // in-place and is NOT atomic — OOM/crash mid-write truncates the WAL.
                // Signed with the per-user key and bound to this project, with the
                // digest of every backup: a WAL shipped inside a cloned repository
                // is never replayed at boot (audit 2026-12-03 F2).
                const body = {
                    status: "pending",
                    pid: process.pid, // lets a 2nd NREKI instance tell "crashed" from "mid-commit"
                    ts: new Date().toISOString(),
                    root: this.projectRoot,
                    files: physicalUndoLog.map(l => ({
                        target: l.target, backup: l.backup, sha256: l.backup ? sha256File(l.backup) : null,
                    })),
                };
                writeStateFile(this.projectRoot, walPath, JSON.stringify({ ...body, tag: signState("wal", JSON.stringify(body)) }));
                walWritten = true;
            }

            // PHASE 2: Destructive writes
            for (const posixPath of filesToCommit) {
                const content = this.vfs.get(posixPath) ?? null;
                const osPath = path.normalize(posixPath);
                if (content === null) {
                    if (fs.existsSync(osPath)) {
                        fs.unlinkSync(osPath);
                        written.add(osPath);
                    }
                } else {
                    const dir = path.dirname(osPath);
                    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
                    // INT-07: keep the original BOM and permission bits (+x scripts).
                    const traits = captureFileTraits(osPath);
                    const tmp = `${osPath}.nreki-${crypto.randomBytes(4).toString("hex")}.tmp`;
                    createdTmps.push(tmp); // Push BEFORE write so catch can clean up on ENOSPC
                    fs.writeFileSync(tmp, withTraits(content, traits), { encoding: "utf-8", flag: "wx" });
                    applyModeTraits(tmp, traits);
                    fs.renameSync(tmp, osPath);
                    written.add(osPath);
                    createdTmps.pop(); // Rename succeeded — no longer orphan
                }
                this.bumpDiskVersion(posixPath);
            }

            // The validated program still contains the edited sources before hologram roots are released.
            if (this.mode !== "project" && filesToCommit.size > 0) {
                this.tsBackend.captureBaseline(filesToCommit, this.mode);
            }

            // INT-02: shadows (.d.ts served for pruned files) were generated from the
            // PREVIOUS disk content. Drop them for every committed file, otherwise the
            // next edit elsewhere type-checks against the stale signature.
            if (this.mode === "hologram") {
                let shadowsChanged = false;
                for (const posixPath of filesToCommit) {
                    this.jitClassifiedCache.delete(posixPath);
                    if (this.shadowContent.delete(posixPath)) shadowsChanged = true;
                    if (this.prunedFiles.delete(posixPath)) shadowsChanged = true;
                }
                if (shadowsChanged) this.buildShadowLookups();
                this.applyHologramProgramShape();
            }

            // P18: VFS clear and rebuild
            // C-02: Save VFS state before clearing so we can restore on rebuild failure
            const savedVfs = new Map(this.vfs);
            const savedClock = new Map(this.vfsClock);
            const savedDirs = new Set(this.vfsDirectories);
            this.vfs.clear();
            this.vfsClock.clear();
            this.vfsDirectories.clear();
            this.tsBackend.purgeCache();
            try {
                this.tsBackend.updateProgram();
                // DR/LS synced via tsBackend
                if (this.mode === "project") this.tsBackend.captureBaseline(undefined, this.mode);
            } catch (rebuildErr) {
                // A-10: Force full rebuild on next operation
                this.tsBackend.purgeCache();
                // Restore VFS to pre-clear state for consistency with rolled-back disk
                for (const [k, v] of savedVfs) this.vfs.set(k, v);
                for (const [k, v] of savedClock) this.vfsClock.set(k, v);
                for (const d of savedDirs) this.vfsDirectories.add(d);
                throw rebuildErr;
            }

            // Persist build state for next session (warm boot)
            try {
                present(this.tsBackend.tsBuilder, "There is no build to save").emit(
                    undefined,
                    (fileName, text) => {
                        // Only write .tsbuildinfo, not .js/.d.ts; never through a link.
                        if (fileName.endsWith(".tsbuildinfo")) writeStateFile(this.projectRoot, path.normalize(fileName), text);
                    },
                    undefined,
                    true, // emitOnlyDtsFiles - suppresses .js output
                );
                this.writeTsVersionGuard();
            } catch { /* Non-fatal: next boot will cold-start */ }

            // COMMIT POINT (A-01: only after a successful rebuild). Retire the WAL
            // BEFORE any backup goes: deleting the backups first let one locked
            // .bak (EBUSY) throw into the rollback, which found the earlier backups
            // gone, left those files new, restored the rest and still reported
            // "restored" (audit 2026-12-03 F1). If the WAL cannot be retired, the
            // rollback below still has every backup.
            if (walWritten) this.retireWal(walPath);
            this.noteStart(textsBefore);
        } catch (error) {
            // PHYSICAL ROLLBACK
            logger.error(error instanceof NrekiConflictError || (physicalUndoLog.length === 0 && createdTmps.length === 0)
                ? `Commit aborted before any write: ${messageOf(error)}`
                : `OS write failure! Physical rollback: ${error}`);
            this.diskExpectations.clear();

            // AUDIT FIX: Clean orphan .tmp files written before the crash
            for (const tmpPath of createdTmps) {
                try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch { /* best effort */ }
            }

            // Files the rollback could not put back. A backup that is gone for a
            // file Phase 2 already changed used to be skipped in silence, and the
            // error below still said "restored" (audit 2026-12-03 F1).
            const notRestored: string[] = [];
            for (const log of physicalUndoLog) {
                try {
                    if (log.backup) {
                        if (fs.existsSync(log.backup)) fs.renameSync(log.backup, log.target);
                        else if (written.has(log.target)) notRestored.push(log.target);
                    } else {
                        if (fs.existsSync(log.target)) fs.unlinkSync(log.target);
                    }
                } catch {
                    notRestored.push(log.target); // Cascade panic — keep the WAL for the next boot
                }
                this.bumpDiskVersion(this.toPosix(log.target));
            }
            // Fully rolled back: drop the WAL so a later boot does not "recover" a
            // finished transaction (e.g. deleting a file the user re-created since).
            if (notRestored.length === 0 && walWritten) {
                try { fs.unlinkSync(walPath); } catch { /* best effort */ }
            }

            // VFS ZOMBIE FIX: Purge RAM state that never reached disk.
            // Without this, the next readFile() serves ghost content
            // desynchronized from the real filesystem.
            this.vfs.clear();
            this.vfsClock.clear();
            this.vfsDirectories.clear();
            // CRITICAL FIX: Clear mutatedFiles to prevent the next commitToDisk()
            // from iterating stale entries, reading null from empty VFS,
            // and executing fs.unlinkSync() on real user files.
            this.mutatedFiles.clear();
            this.logicalTime += 1000;

            // Restore disk roots as well as overlays after a failed commit.
            if (this.mode === "hologram") {
                this.initConfig();
                this.applyHologramProgramShape();
            }
            this.tsBackend.purgeCache();
            try {
                this.tsBackend.updateProgram();
                // DR/LS synced via tsBackend
                if (this.mode === "project") this.tsBackend.captureBaseline(undefined, this.mode);
            } catch {
                // If rebuild also fails, mark kernel for full reconstruction
                this.tsBackend.purgeCache(true);
            }

            // gopls/pyright still hold the APPROVED-but-uncommitted content as
            // open-document overlays: without this they would keep validating
            // later edits against code that never reached disk (I-01).
            await this.resyncSidecarsFromDisk(filesToCommit);

            // A conflict is not an OS failure: surface it as-is so handlers can
            // tell the agent to re-read instead of reporting a kernel crash.
            if (error instanceof NrekiConflictError) throw error;
            if (notRestored.length > 0) {
                const names = notRestored.map(t => path.relative(this.projectRoot, t).replace(/\\/g, "/")).join(", ");
                throw new Error(
                    `[NREKI] Physical ACID commit failed and the rollback is INCOMPLETE: ${names} may still hold ` +
                    `the new content (backup missing or locked). The recovery log stays in .nreki/transactions. ` +
                    `Check these files (git diff) before retrying. Reason: ${error}`,
                );
            }
            throw new Error(`[NREKI] Physical ACID commit failed. Repository and VFS restored. Reason: ${error}`);
        }

        // Past the commit point nothing may roll back: the backups are garbage
        // now (best effort; a leftover .bak is swept by the next boot).
        for (const log of physicalUndoLog) {
            if (!log.backup) continue;
            try {
                fs.unlinkSync(log.backup);
            } catch (err) {
                if (codeOf(err) !== "ENOENT") {
                    logger.warn(`Committed; could not remove backup ${path.basename(log.backup)}: ${messageOf(err)}`);
                }
            }
        }
        this.mutatedFiles.clear();
        this.diskExpectations.clear();
        this.buildBeforeEdits = undefined;
        this.checkedEdits = undefined;

        for (const { target, backup } of physicalUndoLog) {
            if (/\.pyi$/i.test(target) && (!backup || !fs.existsSync(target))) this.notifyStubPresence(target);
        }
        logger.info("Atomic commit materialized. Disk synchronized.");
        });
    }

    /**
     * The commit point: once the new content is on disk and the program rebuilt,
     * the WAL must stop saying "pending", or the next boot would roll a finished
     * commit back. Deleted when possible; otherwise rewritten as "committed"
     * (recovery ignores it). Throws only if neither works, while every backup
     * still exists, so the caller's rollback is complete.
     */
    private retireWal(walPath: string): void {
        try {
            fs.unlinkSync(walPath);
            return;
        } catch (err) {
            if (codeOf(err) === "ENOENT") return;
            logger.warn(`Could not delete ${path.basename(walPath)} (${messageOf(err)}); marking it committed.`);
        }
        writeStateFile(this.projectRoot, walPath, JSON.stringify({
            status: "committed", pid: process.pid, ts: new Date().toISOString(), files: [],
        }));
    }

    /** Emergency rollback - purge all staged changes (P3). */
    public async rollbackAll(): Promise<void> {
        return this.mutex.withLock(() => this.rollbackAllLocked());
    }

    private async rollbackAllLocked(quiet = false): Promise<void> {
            const touched = [...this.mutatedFiles];
            this.vfs.clear();
            this.vfsClock.clear();
            this.vfsDirectories.clear();
            // CRITICAL FIX: Prevent stale mutatedFiles from deleting real files
            // in the next commitToDisk() call.
            this.mutatedFiles.clear();
            this.diskExpectations.clear();
            this.initConfig(); // Re-sync rootNames from disk
            // BUG 1: In hologram mode, re-filter rootNames
            if (this.mode === "hologram") {
                this.compilerOptions.noEmit = false;
                this.compilerOptions.declaration = true;
                this.compilerOptions.emitDeclarationOnly = true;
                this.compilerOptions.isolatedModules = false;
                if (this.jitMode) {
                    // SURGICAL JIT CACHE INVALIDATION:
                    // jitClassifyFile() reads from DISK, not VFS. Classifications
                    // remain valid after rollback because disk content is unchanged.
                    // Only invalidate files that were being edited in this transaction.
                    // This preserves the ~1.94s of accumulated JIT work.
                    for (const target of this.currentEditTargets) {
                        this.jitClassifiedCache.delete(target);
                        this.prunedFiles.delete(target);
                        this.shadowContent.delete(target);
                    }
                    this.buildShadowLookups();
                    this.currentEditTargets.clear();
                    this.tsBackend.rootNames = new Set(
                        [...this.rootNames].filter(f => /\.d\.[mc]?ts$/i.test(f)),
                    );
                } else if (this.ambientFiles.length > 0) {
                    // Eager mode: re-filter to ambient-only
                    const ambientSet = new Set(
                        this.ambientFiles.map(f => this.toPosix(path.resolve(this.projectRoot, f))),
                    );
                    this.tsBackend.rootNames = new Set(
                        [...this.rootNames].filter(f => ambientSet.has(f)),
                    );
                    this.buildShadowLookups();
                }
            }
            // WARM-PATH: Advance clock to invalidate cached files.
            // Only destroy builderProgram if it doesn't exist yet.
            this.logicalTime += 1000;
            const build = this.tsBackend.tsBuilder;
            this.checkedEdits = this.mode === "project" && this.buildBeforeEdits && build ? { build, files: touched } : undefined;
            this.tsBackend.updateProgram(this.buildBeforeEdits);
            this.buildBeforeEdits = undefined;
            // LSP overlays of the discarded transaction go back to disk content (I-01).
            await this.resyncSidecarsFromDisk(touched);
            if (!quiet) logger.warn("Hard rollback executed. VFS purged.");
    }

    /** The build of the last edits that were checked and taken back, if the disk has them now: their check is still good. */
    private takeCheckedBuild(): ts.EmitAndSemanticDiagnosticsBuilderProgram | undefined {
        const { checkedEdits } = this;
        this.checkedEdits = undefined;
        const isWritten = checkedEdits?.files.every(file => checkedEdits.build.getSourceFile(file)?.text === this.tsBackend.host.readFile(file));
        return isWritten ? checkedEdits?.build : undefined;
    }

    // ─── Utilities ─────────────────────────────────────────────────

    /**
     * Restore the hologram veil for temporarily unveiled files.
     * Re-adds files to the pruned/shadow lookups, removes them from rootNames,
     * and invalidates JIT classification cache. Clears currentEditTargets.
     */
    private restoreHologramVeil(temporarilyUnveiled: Set<string>): void {
        if (this.mode === "hologram" && temporarilyUnveiled.size > 0) {
            for (const file of temporarilyUnveiled) {
                if (this.prunedFiles.has(file)) {
                    this.prunedTsLookup.add(file);
                    this.shadowDtsLookup.add(file.replace(/\.([mc]?)tsx?$/, ".d.$1ts"));
                }
                this.rootNames.delete(file);
                this.vfsClock.set(file, new Date(this.logicalTime + 1));
                this.jitClassifiedCache.delete(file);
            }
        }
        this.currentEditTargets.clear();
    }

    /**
     * Show which files depend on a symbol before the agent edits it.
     * Uses LanguageService.findReferences(). Cost: ~20ms per call.
     */
    public predictBlastRadius(targetFile: string, symbolName: string): { safe: boolean; report: string } {
        if (this.mode === "hologram") {
            throw new Error(
                "[NREKI] Cannot use predictBlastRadius in hologram mode. " +
                "Use Layer 1 AST navigator for reference queries.",
            );
        }
        const language = this.tsBackend.tsLanguageService;
        if (!this.booted || !language || !this.tsBackend.tsBuilder) {
            throw new Error("[NREKI] Kernel or Language Service not booted.");
        }

        const posixPath = this.toPosix(path.resolve(this.projectRoot, targetFile));
        const program = language.getProgram();
        if (!program) throw new Error("[NREKI] Could not get program from LanguageService");
        const sourceFile = program.getSourceFile(posixPath);
        if (!sourceFile) throw new Error(`[NREKI] File not tracked: ${targetFile}`);

        // 1. Find the declaration's byte offset
        let targetPos = -1;
        const findNode = (node: ts.Node) => {
            if (ts.isIdentifier(node) && node.text === symbolName) {
                const parent = node.parent;
                if (parent && (
                    ts.isFunctionDeclaration(parent) || ts.isClassDeclaration(parent) ||
                    ts.isMethodDeclaration(parent) || ts.isVariableDeclaration(parent) ||
                    ts.isInterfaceDeclaration(parent) || ts.isTypeAliasDeclaration(parent) ||
                    ts.isPropertySignature(parent) || ts.isMethodSignature(parent)
                ) && parent.name === node) {
                    targetPos = node.getStart(sourceFile);
                    return;
                }
            }
            if (targetPos === -1) ts.forEachChild(node, findNode);
        };
        findNode(sourceFile);

        if (targetPos === -1) {
            throw new Error(`[NREKI] Declaration for '${symbolName}' not found in ${targetFile}`);
        }

        // 2. Fire the LanguageService reference scanner
        const references = language.findReferences(posixPath, targetPos);
        if (!references || references.length === 0) {
            return {
                safe: true,
                report: `No external references found for ${symbolName} in the current TypeScript program.`,
            };
        }

        const dependents = new Map<string, Array<{ line: number; context: string; reason: string }>>();
        const specifiers = new Set<ts.Node>();
        let totalUsages = 0;

        for (const ref of references) {
            for (const curr of ref.references) {
                if (curr.isDefinition) continue;

                const refFile = this.toPosix(path.resolve(this.projectRoot, curr.fileName));
                if (refFile === posixPath) continue;

                const refSourceFile = program.getSourceFile(refFile);
                if (!refSourceFile) continue;

                const { line } = ts.getLineAndCharacterOfPosition(refSourceFile, curr.textSpan.start);
                let lineMap = this.lineMapCache.get(refSourceFile);
                if (!lineMap) {
                    lineMap = new LineMap(refSourceFile.text);
                    this.lineMapCache.set(refSourceFile, lineMap);
                }
                const lineText = lineMap.getLine(line, refSourceFile.text).trim();

                // Extract WHY this usage matters (Demand Inference)
                let reason = "Structural usage";
                let usageNode: ts.Node | undefined;
                const findUsage = (n: ts.Node) => {
                    if (curr.textSpan.start >= n.getStart(refSourceFile) && curr.textSpan.start < n.getEnd()) {
                        usageNode = n;
                        ts.forEachChild(n, findUsage);
                    }
                };
                findUsage(refSourceFile);

                if (usageNode && usageNode.parent) {
                    const p = usageNode.parent;
                    // TypeScript can return both names of an aliased binding. Count that
                    // import/export once but keep distinct calls even on the same line.
                    if (ts.isImportSpecifier(p) || ts.isExportSpecifier(p)) {
                        if (specifiers.has(p)) continue;
                        specifiers.add(p);
                    }
                    if (ts.isCallExpression(p)) reason = "Function call (expects specific arguments/return type)";
                    else if (ts.isPropertyAccessExpression(p)) reason = "Property access";
                    else if (ts.isBinaryExpression(p)) reason = "Binary operation / Assignment";
                    else if (ts.isVariableDeclaration(p)) reason = "Assigned to explicitly typed variable";
                    else if (ts.isTypeReferenceNode(p)) reason = "Type contract (Type Reference)";
                    else if (ts.isImportSpecifier(p) || ts.isImportClause(p)) reason = "Module import";
                    else if (ts.isExportSpecifier(p) || ts.isExportAssignment(p)) reason = "Module export";
                    else if (ts.isJsxOpeningElement(p) || ts.isJsxSelfClosingElement(p)) reason = "JSX Component instantiation";
                }

                const relPath = path.relative(this.projectRoot, curr.fileName).replace(/\\/g, "/");
                const arr = dependents.get(relPath) || [];
                arr.push({ line: line + 1, context: lineText, reason });
                dependents.set(relPath, arr);
                totalUsages++;
            }
        }

        if (dependents.size === 0) {
            return {
                safe: true,
                report: `All references found to ${symbolName} are in ${path.relative(this.projectRoot, posixPath)} in the current TypeScript program.`,
            };
        }

        // 3. Format tactical report for the LLM
        const lines: string[] = [
            `${totalUsages} external references across ${dependents.size} file(s) to review for this change.`,
            `Dependent files:\n`,
        ];

        for (const [file, usages] of dependents.entries()) {
            lines.push(`${file} (${usages.length} usages)`);
            const rows = new Map<number, { context: string; reasons: Set<string> }>();
            for (const u of usages) {
                const row = rows.get(u.line) ?? { context: u.context, reasons: new Set<string>() };
                row.reasons.add(u.reason);
                rows.set(u.line, row);
            }
            for (const [line, row] of rows) {
                lines.push(`  L${line}: ${row.context} (${[...row.reasons].join(", ")})`);
            }
        }

        lines.push(
            `\nUse nreki_code action:"batch_edit" to update all dependent files in the same transaction.`,
        );

        return { safe: false, report: lines.join("\n") };
    }

    /** Resolve a file path to the kernel's internal POSIX format. */
    public resolvePosixPath(filePath: string): string {
        return this.toPosix(path.resolve(this.projectRoot, filePath));
    }

    /**
     * Which semantic checker (if any) covers a file. Used to build an honest
     * validation banner (NREKI-GAR-01): JS only counts as type-checked when
     * allowJs AND checkJs are on — with allowJs alone TS reports no semantic
     * diagnostics for .js files.
     */
    public getSemanticCoverage(
        filePath: string,
        options?: { treatAsExisting?: boolean },
    ): { backend: "typescript" | "lsp" | null; languageId?: string; outsideProgram?: boolean; implicitJs?: boolean; unconfiguredTs?: boolean } {
        const posixPath = this.resolvePosixPath(filePath);
        // Not selected by the tsconfig (excluded, or a solution-style root config
        // with "files": [] + references): the file was checked, its importers were
        // not, so the banner must not claim a project-wide check (G-01).
        const outsideProgram = () => !this.tsBackend.implicitJsMode
            && !this.tsBackend.isInConfiguredProgram(posixPath, options?.treatAsExisting === true);
        if (/\.(d\.ts|d\.mts|d\.cts|tsx?|mts|cts)$/i.test(posixPath)) {
            return {
                backend: "typescript",
                outsideProgram: outsideProgram(),
                ...(this.tsBackend.implicitJsMode ? { unconfiguredTs: true } : {}),
            };
        }
        if (/\.(jsx?|mjs|cjs)$/i.test(posixPath)) {
            // TypeScript reads a Flow annotation as an error, or a name it cannot find.
            const head = this.vfs.has(posixPath) ? this.vfs.get(posixPath) ?? "" : this.diskContentOrNull(posixPath) ?? "";
            if (isFlowSource(head)) return { backend: null };
            return this.compilerOptions?.allowJs && this.compilerOptions?.checkJs
                ? {
                    backend: "typescript",
                    outsideProgram: !this.tsBackend.implicitJsMode && outsideProgram(),
                    ...(this.tsBackend.implicitJsMode ? { implicitJs: true } : {}),
                }
                : { backend: null };
        }
        const sidecar = this.lspSidecars.get(path.extname(posixPath).toLowerCase());
        if (sidecar) return { backend: "lsp", languageId: sidecar.languageId };
        return { backend: null };
    }

    /** True only when the compiler/sidecar in-memory view of `filePath` lags current disk text. */
    private isPreviewFileStale(filePath: string): boolean {
        const p = this.resolvePosixPath(filePath);
        const sidecar = this.lspSidecars.get(path.extname(p).toLowerCase());
        if (sidecar && sidecar.isHealthy() && sidecar.hasOpenDocument(p)) return true;
        if (!this.isTypeScriptFile(p)) return false;
        const disk = this.diskContentOrNull(p);
        const sf = this.tsBackend.tsProgram?.getSourceFile(p);
        if (disk === null) {
            return this.rootNames.has(p) || sf !== undefined;
        }
        if (this.mode === "hologram") {
            if (this.jitClassifiedCache.has(p) || this.shadowContent.has(p) || this.prunedFiles.has(p)) {
                return !sf || sf.text !== disk;
            }
            return sf !== undefined && sf.text !== disk;
        }
        if (!this.rootNames.has(p)) {
            return (sf !== undefined && sf.text !== disk) || this.tsBackend.isInConfiguredProgram(p);
        }
        return !sf || sf.text !== disk;
    }

    /**
     * A file changed on disk outside interceptAtomicBatch/commitToDisk (e.g.
     * nreki_code action:"undo"). Re-synchronize every cache that would
     * otherwise keep validating against the old content (NREKI-INT-05):
     * VFS entries, LanguageService version, hologram shadows, the project-mode
     * baseline and the LSP sidecars' open-document overlays.
     */
    public async notifyExternalChange(filePaths: string[]): Promise<void> {
        if (!this.booted || filePaths.length === 0) return;
        return this.mutex.withLock(async () => {
            for (const file of filePaths) this.pendingExternalChanges.add(this.resolvePosixPath(file));
            await this.flushExternalChangesLocked();
        });
    }

    private async flushExternalChangesLocked(): Promise<void> {
        if (this.mutatedFiles.size > 0) return;
        // Nobody tells of what is in node_modules: the config that this one extends, or another TypeScript.
        const config = this.tsBackend.changedConfig();
        if (config) this.pendingExternalChanges.add(config);
        if (this.pendingExternalChanges.size === 0) return;
        const changed = [...this.pendingExternalChanges];
        // Watcher batches coalesce add/change events. A stub now present on disk
        // may be new even when its implementation and importers were already open.
        for (const file of changed) {
            if (/\.pyi$/i.test(file)) this.notifyStubPresence(file);
        }
        await this.notifyExternalChangeLocked(changed);
        for (const file of changed) this.pendingExternalChanges.delete(file);
    }

    private pythonStubRoots(): string[] {
        const roots = new Set([this.projectRoot, path.posix.join(this.projectRoot, "src")]);
        const config = readJson(path.posix.join(this.projectRoot, "pyrightconfig.json"));
        const items = (list?: ts.Expression): readonly ts.Expression[] => list && ts.isArrayLiteralExpression(list) ? list.elements : [];
        const add = (folder?: ts.Expression): void => {
            if (folder && ts.isStringLiteral(folder)) roots.add(this.resolvePosixPath(folder.text));
        };
        for (const folder of items(jsonProperty(config, "extraPaths"))) add(folder);
        for (const env of items(jsonProperty(config, "executionEnvironments"))) {
            add(jsonProperty(env, "root"));
            for (const folder of items(jsonProperty(env, "extraPaths"))) add(folder);
        }
        return [...roots];
    }

    /** Undefined means unreadable. Such a watcher event must remain a conflict. */
    private stubDiskDigest(file: string): string | null | undefined {
        try {
            const target = safePath(this.projectRoot, file);
            return sha256File(target);
        } catch (err) {
            return codeOf(err) === "ENOENT" ? null : undefined;
        }
    }

    /** Flush local stub additions/removals before Pyright takes the transaction baseline. */
    private refreshImportedStubs(sidecar: LspSidecarBase, docs: ReadonlyArray<{ filePath: string; content: string | null }>): void {
        const candidates = new Set(this.nativeStubProbes);
        const configuredRoots = this.pythonStubRoots();
        for (const doc of docs) {
            if (!doc.content) continue;
            const dir = path.posix.dirname(doc.filePath);
            for (const spec of extractPythonGraphImports(doc.content)) {
                const dots = spec.match(/^\.+/)?.[0].length ?? 0;
                const modulePath = spec.slice(dots).replaceAll(".", "/");
                const roots = dots ? [this.toPosix(path.resolve(dir, "../".repeat(dots - 1)))]
                    : [dir, ...configuredRoots];
                for (const root of roots) {
                    const base = path.posix.join(root, modulePath);
                    if (base !== this.projectRoot && !base.startsWith(this.projectRoot + "/")) continue;
                    if (modulePath) candidates.add(base + ".pyi");
                    candidates.add(path.posix.join(base, "__init__.pyi"));
                }
            }
        }
        for (const file of candidates) {
            const present = ts.sys.fileExists(file);
            if (present) this.nativeStubProbes.delete(file);
            if (present === this.presentPythonStubs.has(file)) continue;
            // A late watcher event is redundant only if the same bytes still exist at commit.
            const digest = this.stubDiskDigest(file);
            if (digest !== undefined) this.validatedStubChanges.set(file, digest);
            sidecar.notifyFilePresence(file, present);
            if (present) this.presentPythonStubs.add(file);
            else this.presentPythonStubs.delete(file);
        }
    }

    private notifyStubPresence(file: string): void {
        const sidecar = this.lspSidecars.get(".pyi");
        if (!sidecar?.isHealthy()) return;
        const present = ts.sys.fileExists(file);
        sidecar.notifyFilePresence(file, present);
        const key = this.resolvePosixPath(file);
        if (present) this.presentPythonStubs.add(key);
        else this.presentPythonStubs.delete(key);
        if (present) this.nativeStubProbes.delete(key);
    }

    private async notifyExternalChangeLocked(filePaths: string[]): Promise<void> {
            const changed = filePaths.map(p => this.resolvePosixPath(p));
            this.tsBackend.otherConfigsSaw(changed.filter(p => this.isTypeScriptFile(p)));
            let touchesTypeScript = false;
            let touchesConfig = false;
            for (const p of changed) {
                this.vfs.delete(p);
                this.vfsClock.delete(p);
                this.mutatedFiles.delete(p);
                this.diskExpectations.delete(p);
                this.bumpDiskVersion(p);
                const isTsRelated = this.isTypeScriptFile(p) || /\.json$/i.test(p);
                if (isTsRelated) touchesTypeScript = true;
                if (this.tsBackend.isConfigFile(p)) touchesConfig = true;
                if (this.mode === "hologram") {
                    this.jitClassifiedCache.delete(p);
                    this.shadowContent.delete(p);
                    this.prunedFiles.delete(p);
                } else if (this.isTypeScriptFile(p)) {
                    if (!fs.existsSync(p)) this.rootNames.delete(p);
                    else if (this.tsBackend.isInConfiguredProgram(p)) this.rootNames.add(p);
                }
            }
            if (touchesTypeScript) {
                // compilerOptions and the root files come from the config: read it
                // again, as boot does, or edits are checked under the old options (A1).
                if (touchesConfig) {
                    this.initConfig();
                    if (this.mode === "hologram") this.applyHologramProgramShape();
                }
                if (this.mode === "hologram") this.buildShadowLookups();
                this.logicalTime += 1000;
                this.tsBackend.updateProgram(this.takeCheckedBuild(), this.canMoveImports(changed));
                // Taken by the next edit that needs it. Taken here, it held the server 1 s after every native Edit
                // of a 390-file project once the compiler had started, and the agent's next hook waited for it.
                if (this.mode === "project") this.projectBaselineStale = true;
            }

            await this.resyncSidecarsFromDisk(changed);
    }

    /**
     * Push the DISK content of `paths` into every LSP sidecar that has them open.
     * Caller must hold the mutex. A sidecar that cannot be resynced is marked
     * dead (validation then reports "LSP offline") rather than left validating
     * against content that never reached disk.
     */
    private async resyncSidecarsFromDisk(paths: Iterable<string, void, void>): Promise<void> {
        for (const p of paths) {
            const sidecar = this.lspSidecars.get(path.extname(p).toLowerCase());
            if (!sidecar || !sidecar.isHealthy() || !sidecar.hasOpenDocument(p)) continue;
            try { await sidecar.validateEdits([{ filePath: p, content: this.diskContentOrNull(p) }]); }
            catch { sidecar.isDead = true; }
        }
    }

    /** BOM-stripped disk content (LSP offsets stay aligned), or null when the file is absent. */
    private diskContentOrNull(p: string): string | null {
        try { return readSource(path.normalize(p)); } catch { return null; }
    }

    public getTypeShape(targetFile: string, symbolName: string): string | null {
        if (!this.booted) throw new Error("Kernel not booted.");
        const posixPath = this.resolvePosixPath(targetFile);
        return this.tsBackend.getTypeShape(posixPath, symbolName);
    }

    /** Files staged in the VFS. Read by tests only. */
    public getStagingSize(): number { return this.vfs.size; }
    /** Files of the program that the edits are checked with, and not of the config: `countProjectErrors` has those. Read by tests only. */
    public getTrackedFiles(): number { return this.rootNames.size; }
    /**
     * @internal
     * For test assertions only. Checks if a file is currently tracked in rootNames.
     */
    public hasRootName(filePath: string): boolean {
        return this.rootNames.has(this.resolvePosixPath(filePath));
    }
    /** How many errors an edit is compared with. They are not the ones of the project: `countProjectErrors` has those. Read by tests only. */
    public getBaselineErrorCount(): number {
        return this.tsBackend.getBaselineErrorCount();
    }

    /** Keeps what the session finds in each file that it edits. What it adds to the errors of the project is told from there. */
    private noteStart(texts: Iterable<readonly [string, string | null], void, void>): void {
        for (const [file, text] of this.mode === "hologram" ? [] : texts) {
            if (!this.textsAtStart.has(file) && (this.isTypeScriptFile(file) || /\.json$/i.test(file))) this.textsAtStart.set(file, text);
        }
    }

    /**
     * How many errors `tsc` finds in the project, and how many it would find without the edits of this session: what others
     * change counts in both. It is for the reports, and not for an edit: it can take as long as `tsc`.
     */
    public async countProjectErrors(): Promise<ProjectErrorCount> {
        if (!this.booted) return { notCounted: "the check of types has not started: it does with the first edit" };
        if (this.mode === "hologram") return { notCounted: "in hologram mode, for more than 1,000 files, NREKI checks the ones that an edit reaches. For the whole project, run tsc" };
        return this.mutex.withLock(async () => {
            if (this.vfs.size > 0) return { notCounted: "an edit is waiting to be written" };
            try {
                await this.flushExternalChangesLocked();
                const config = this.tsBackend.validatedConfigName();
                if (config === undefined) return { notCounted: "there is no tsconfig.json at the root to say which files are of the project" };
                if (dependenciesMissing(path.join(this.projectRoot, config), this.projectRoot)) {
                    return { notCounted: "the packages of package.json are not installed, and tsc would give errors for that" };
                }
                const edited = [...this.textsAtStart].filter(([file, text]) => this.diskContentOrNull(file) !== text);
                const isSameConfig = !edited.some(([file]) => this.tsBackend.isConfigFile(file));
                const old = isSameConfig && edited.length > 0 ? this.withTexts(edited, () => this.tsBackend.projectErrors()) : undefined;
                // In file mode, the build of the edits knows next to nothing of the project.
                const now = this.tsBackend.projectErrors(this.mode === "file" ? old?.build : undefined);
                if (!now) return { notCounted: `${config} selects no files` };
                const before = edited.length > 0 ? old?.errors ?? 0 : now.errors;
                return { errors: now.errors, hidden: now.hidden, before: isSameConfig ? before : undefined, files: now.files, config };
            } catch (err) {
                return { notCounted: `TypeScript failed: ${messageOf(err)}` };
            }
        });
    }

    /** What `look` says while some files have another text for the compiler. Nothing may be staged. */
    private withTexts<T>(texts: ReadonlyArray<readonly [string, string | null]>, look: () => T): T {
        const clock = new Map(this.vfsClock), folders = new Set(this.vfsDirectories);
        this.logicalTime += 1000;
        for (const [file, text] of texts) {
            this.vfs.set(file, text);
            this.vfsClock.set(file, new Date(this.logicalTime));
            if (text !== null) this.stageFoldersOf(file);
        }
        try {
            return look();
        } finally {
            this.vfs.clear();
            this.vfsClock = clock;
            this.vfsDirectories = folders;
        }
    }

    // ─── Hologram mode API ─────────────────────────────────

    /** Receive shadow scan results BEFORE boot(). */
    public setShadows(
        prunable: Map<string, string>,
        _unprunable: Set<string>,
        ambientFiles: string[],
    ): void {
        this.prunedFiles = new Set(prunable.keys());
        this.shadowContent = new Map(prunable);
        this.ambientFiles = ambientFiles;
        this.buildShadowLookups();
    }

    /** Check if shadows have been loaded. */
    public hasShadows(): boolean {
        return this.prunedFiles.size > 0;
    }

    /** Set JIT parser for on-demand shadow generation. Call BEFORE boot(). */
    public setJitParser(parser: Parser, tsLanguage: Parser.Language): void {
        this.jitParser = parser;
        this.jitTsLanguage = tsLanguage;
    }

    /** Set JIT classifier function (classifyAndGenerateShadow). */
    public setJitClassifier(fn: (filePath: string, content: string, parser: Parser, lang: Parser.Language) => { prunable: boolean; shadow: string | null }): void {
        this.jitClassifyFn = fn;
    }

    /** Check if JIT hologram mode is initialized. */
    public hasJitHologram(): boolean {
        return !!this.jitParser && !!this.jitClassifyFn;
    }

    /** Get number of files classified on-demand by JIT. Read by tests only. */
    public getJitCacheSize(): number {
        return this.jitClassifiedCache.size;
    }

    /** The monotonic logical clock that stamps VFS writes. Read by tests only. */
    public getLogicalTime(): number {
        return this.logicalTime;
    }

    /** Get the current TypeScript Program (for harvester .d.ts emission). */
    public getProgram(): ts.Program | undefined {
        return this.tsBackend.tsProgram;
    }

    /**
     * JIT classify a single .ts/.tsx file and populate shadow data structures.
     * Returns true if file was prunable (shadow generated), false otherwise.
     * Synchronous: reads file from disk, classifies with pre-loaded tree-sitter parser.
     */
    private jitClassifyFile(tsPath: string): boolean {
        if (this.jitClassifiedCache.has(tsPath)) return this.prunedTsLookup.has(tsPath);
        if (!this.jitParser || !this.jitTsLanguage || !this.jitClassifyFn) return false;

        this.jitClassifiedCache.add(tsPath);

        // SIZE GUARD: Skip large auto-generated files (GraphQL codegen,
        // Prisma client, protobuf output) that would block the event loop.
        try {
            const stat = fs.statSync(path.normalize(tsPath));
            if (stat.size > NrekiKernel.JIT_MAX_FILE_SIZE) return false;
        } catch { return false; }

        let content: string;
        try { content = readSource(path.normalize(tsPath)); }
        catch { return false; }

        const result = this.jitClassifyFn(tsPath, content, this.jitParser, this.jitTsLanguage);
        if (result.prunable && result.shadow) {
            this.prunedFiles.add(tsPath);
            this.shadowContent.set(tsPath, result.shadow);
            const dtsPath = tsPath.replace(/\.([mc]?)tsx?$/, ".d.$1ts");
            this.shadowDtsLookup.add(dtsPath);
            this.prunedTsLookup.add(tsPath);
            return true;
        }
        return false;
    }

    private buildShadowLookups(): void {
        this.shadowDtsLookup.clear();
        this.prunedTsLookup.clear();
        for (const tsPath of this.prunedFiles) {
            const dtsPath = tsPath.replace(/\.([mc]?)tsx?$/, ".d.$1ts");
            this.shadowDtsLookup.add(dtsPath);
            this.prunedTsLookup.add(tsPath);
        }
    }

    // ─── LSP Sidecar Management ─────────────────────────────────────

    /**
     * Compensatory Rollback — heal sidecar VFS on ACID abort.
     *
     * When `interceptAtomicBatch` rejects a transaction, the TypeScript VFS
     * is rolled back via the `rollbackState` map. But LSP sidecars (gopls,
     * pyright) have their OWN VFS in RAM. If we don't re-inject the original
     * content, the sidecar's next `validateEdits` call will run against the
     * phantom (rejected) code, causing a brain-split.
     *
     * Awaits all rollbacks via Promise.all to ensure sidecar VFS consistency
     * before returning. If a rollback fails, marks the sidecar dead for respawn.
     */
    private async rollbackSidecars(
        sidecarEdits: Map<LspSidecarBase, Array<{filePath: string; content: string | null}>>,
        rollbackState: Map<string, {content: string | null | undefined; time: Date | undefined; wasInRoot: boolean}>,
    ): Promise<void> {
        if (sidecarEdits.size === 0) return;

        const promises: Promise<void | NrekiStructuredError[]>[] = [];
        for (const [sidecar, scEdits] of sidecarEdits) {
            if (sidecar.isDead) continue;
            const rollbacks: Array<{filePath: string; content: string | null}> = [];

            for (const edit of scEdits) {
                const posixPath = this.toPosix(path.resolve(this.projectRoot, edit.filePath));
                const state = rollbackState.get(posixPath);

                // Not staged before the transaction: the disk content (null when absent).
                const originalContent = state && state.content !== undefined
                    ? state.content
                    : this.diskContentOrNull(edit.filePath);

                rollbacks.push({ filePath: edit.filePath, content: originalContent });
            }

            if (rollbacks.length > 0) {
                promises.push(
                    sidecar.validateEdits(rollbacks).catch(() => {
                        sidecar.isDead = true;
                    })
                );
            }
        }
        await Promise.all(promises);
    }

    /**
     * Register an LSP sidecar for a file extension.
     * Called during initialization (index.ts) when project markers are detected.
     * Example: kernel.registerSidecar(".go", new GoLspSidecar(root));
     */
    public registerSidecar(ext: string, sidecar: LspSidecarBase): void {
        this.lspSidecars.set(ext, sidecar);
    }

    /**
     * Shutdown all LSP sidecars (kill child processes).
     * Called on MCP server close to prevent orphan processes.
     */
    public async shutdownSidecars(): Promise<void> {
        const unique = new Set(this.lspSidecars.values());
        for (const sidecar of unique) {
            try { await sidecar.shutdown(); } catch { /* best effort */ }
        }
        this.lspSidecars.clear();
    }
}
