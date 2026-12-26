/**
 * chronos-memory.ts - Historical error rate and fragility memory per file.
 *
 * Remembers the historical error rate, circuit-breaker trips, cognitive friction
 * index (CFI), auto-heals, and unpaid type debts of each file across sessions.
 */
import fs from "fs";
import path from "path";
import { isJsonObject, type Json, type JsonObject, withoutPrototypeKeys } from "./utils/json.js";
import { logger } from "./utils/logger.js";
import { quarantineFile, signState, verifyState } from "./utils/trust.js";
import { writeStateFile } from "./utils/path-jail.js";
import { sawSymbol } from "./utils/qualified-name.js";
import { messageOf } from "./utils/errors.js";
import type { ProjectErrorCount } from "./kernel/types.js";

export interface TypeDebtRecord {
    symbol: string;
    strictType: string;
    degradedType: string;
    sessionIntroduced: number;
}

export interface FileFragility {
    trips: number;
    semanticErrors: number;
    autoHeals: number;
    cfiScore: number;
    lastErrorPattern: string | null;
    lastSessionTouched: number;
    unpaidTypeDebts?: TypeDebtRecord[];
}

export interface ChronosState {
    version: 1;
    currentSessionId: number;
    /** The errors that the project had the first time that they were counted, and the day. */
    firstErrors?: { count: number; day: string };
    files: Record<string, FileFragility>;
}

/** The day here, as 2026-12-26. */
function today(): string {
    const now = new Date(), two = (n: number): string => String(n).padStart(2, "0");
    return `${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())}`;
}

const numberIn = (value: Json | undefined): number => typeof value === "number" ? value : 0;

function debtIn(value: Json): TypeDebtRecord | null {
    if (!isJsonObject(value)) return null;
    const { symbol, strictType, degradedType, sessionIntroduced } = value;
    return typeof symbol === "string" && typeof strictType === "string" && typeof degradedType === "string"
        ? { symbol, strictType, degradedType, sessionIntroduced: numberIn(sessionIntroduced) } : null;
}

/**
 * The history that a file signed on this machine holds. A field that is not there counts as nothing yet. The number that
 * older versions saved as `globalTechDebt` did not come from the errors of the project: it is left out.
 */
function stateIn(saved: JsonObject): ChronosState {
    const files: ChronosState["files"] = {};
    for (const [file, data] of Object.entries(isJsonObject(saved.files) ? saved.files : {})) {
        if (!isJsonObject(data)) continue;
        files[file] = {
            trips: numberIn(data.trips),
            semanticErrors: numberIn(data.semanticErrors),
            autoHeals: numberIn(data.autoHeals),
            cfiScore: numberIn(data.cfiScore),
            lastErrorPattern: typeof data.lastErrorPattern === "string" ? data.lastErrorPattern : null,
            lastSessionTouched: numberIn(data.lastSessionTouched),
            ...(Array.isArray(data.unpaidTypeDebts)
                ? { unpaidTypeDebts: data.unpaidTypeDebts.map(debtIn).filter(debt => debt !== null) } : {}),
        };
    }
    const first = isJsonObject(saved.firstErrors) ? saved.firstErrors : {}, { count, day } = first;
    return {
        version: 1, currentSessionId: numberIn(saved.currentSessionId),
        ...(typeof count === "number" && typeof day === "string" ? { firstErrors: { count, day } } : {}), files,
    };
}

export class ChronosMemory {
    private state: ChronosState;
    private dbPath: string;
    private projectRoot: string;
    private persistTimer: NodeJS.Timeout | null = null;
    private persistWarned = false;
    private uncompressedReads = new Set<string>();
    private readonly readSymbols = new Map<string, Set<string>>();

    // CFI Weights & Decay Configuration
    private readonly SESSION_DECAY = 0.85;
    private readonly SUCCESS_DISCOUNT = 0.50;
    private readonly W_TRIP = 10.0;
    private readonly W_ERROR = 3.0;
    private readonly W_HEAL = 1.0;
    public readonly CFI_ALERT_THRESHOLD = 15.0;

    constructor(projectRoot: string) {
        this.projectRoot = projectRoot;
        this.dbPath = path.join(projectRoot, ".nreki", "chronos-history.json");
        this.state = this.load();
        this.startSession();
    }

    private load(): ChronosState {
        if (fs.existsSync(this.dbPath)) {
            try {
                const parsed = JSON.parse(fs.readFileSync(this.dbPath, "utf-8"), withoutPrototypeKeys);
                const signed: JsonObject = isJsonObject(parsed) ? parsed : {};
                const { tag, ...state } = signed;
                // Its symbol/type strings reach the agent in debt warnings: only
                // a file signed on this machine is trusted (utils/trust.ts).
                if (verifyState("chronos", JSON.stringify(state), tag)) return stateIn(state);
                const moved = quarantineFile(this.dbPath);
                logger.warn(`[NREKI] ${this.dbPath} is not signed by this machine; file history starts fresh` +
                    (moved ? ` (old file moved to ${moved}).` : "."));
            } catch { /* Corrupt, start fresh */ }
        }
        return { version: 1, currentSessionId: 0, files: {} };
    }

    /** Sessions recorded so far (signed history only). */
    get sessionCount(): number {
        return this.state.currentSessionId;
    }

    // Debounced persistence (atomic write, crash-safe)
    private schedulePersist(): void {
        if (this.persistTimer) return;
        this.persistTimer = setTimeout(() => { this.forcePersist(); }, 1500);
    }

    public forcePersist(): void {
        if (this.persistTimer) { clearTimeout(this.persistTimer); this.persistTimer = null; }
        const signed = { ...this.state, tag: signState("chronos", JSON.stringify(this.state)) };
        try {
            // Never through a `.nreki` link shipped with the repository (writeStateFile).
            writeStateFile(this.projectRoot, this.dbPath, JSON.stringify(signed, null, 2));
        } catch (err) {
            // Runs from a timer: a throw here would be uncaught.
            if (!this.persistWarned) logger.warn(`[NREKI] Chronos history not saved: ${messageOf(err)}`);
            this.persistWarned = true;
        }
    }

    private startSession(): void {
        this.state.currentSessionId++;

        for (const file of Object.keys(this.state.files)) {
            // CLEANUP: Remove deleted files from state
            const absPath = path.resolve(this.projectRoot, file);
            if (!fs.existsSync(absPath)) {
                delete this.state.files[file];
                continue;
            }

            const data = this.state.files[file];
            const sessionsPassed = this.state.currentSessionId - data.lastSessionTouched;

            // A-11: Remove phantom entries (cfiScore 0, no debts) created by getFile
            if (data.cfiScore === 0 && !data.unpaidTypeDebts?.length) {
                delete this.state.files[file];
                continue;
            }

            if (sessionsPassed > 0) {
                data.cfiScore *= Math.pow(this.SESSION_DECAY, sessionsPassed);
                data.lastSessionTouched = this.state.currentSessionId;
                if (data.cfiScore < 1.0) {
                    if (!data.unpaidTypeDebts || data.unpaidTypeDebts.length === 0) {
                        delete this.state.files[file]; // Safe to forget — no outstanding debts
                    } else {
                        data.cfiScore = 0; // Keep the ledger alive — debts are eternal until paid
                    }
                }
            }
        }
        this.forcePersist();
    }

    private normalize(filePath: string): string {
        const norm = path.relative(this.projectRoot, path.resolve(this.projectRoot, filePath)).replace(/\\/g, "/");
        if (norm === "__proto__" || norm === "constructor" || norm === "prototype") {
            throw new Error(`[NREKI] Security rejection: Invalid file path "${norm}"`);
        }
        return norm;
    }

    private getFile(filePath: string): FileFragility {
        const norm = this.normalize(filePath);
        if (!this.state.files[norm]) {
            this.state.files[norm] = { trips: 0, semanticErrors: 0, autoHeals: 0, cfiScore: 0, lastErrorPattern: null, lastSessionTouched: this.state.currentSessionId };
        }
        this.state.files[norm].lastSessionTouched = this.state.currentSessionId;
        return this.state.files[norm];
    }

    // Read tracking for edit gating
    public markReadUncompressed(filePath: string, symbols?: readonly string[]): void {
        const key = this.normalize(filePath);
        if (symbols === undefined) {
            this.uncompressedReads.add(key);
        } else if (symbols.length > 0) {
            const seen = this.readSymbols.get(key) ?? new Set<string>();
            for (const symbol of symbols) seen.add(symbol);
            this.readSymbols.set(key, seen);
        }
    }

    public hasReadUncompressed(filePath: string, symbol?: string): boolean {
        const key = this.normalize(filePath);
        const seen = this.readSymbols.get(key);
        return this.uncompressedReads.has(key) || (symbol !== undefined && seen !== undefined && sawSymbol(seen, symbol));
    }

    /** Forget in-memory reads from a previous client session (e.g. after /clear on a kept MCP server). */
    public resetSessionReads(): void {
        this.uncompressedReads.clear();
        this.readSymbols.clear();
    }

    public isHighFriction(filePath: string): boolean {
        return (this.state.files[this.normalize(filePath)]?.cfiScore ?? 0) >= this.CFI_ALERT_THRESHOLD;
    }

    /** Get the CFI score for a specific file. Returns 0 if file has no history. */
    public getFileCFI(filePath: string): number {
        return this.state.files[this.normalize(filePath)]?.cfiScore ?? 0;
    }

    /** Get all tracked file paths with their CFI scores. */
    public getAllFileCFI(): Map<string, number> {
        const result = new Map<string, number>();
        for (const [file, data] of Object.entries(this.state.files)) {
            if (data.cfiScore > 0) {
                result.set(file, data.cfiScore);
            }
        }
        return result;
    }

    // Error tracking
    public recordTrip(filePath: string, errorPattern: string): void {
        const f = this.getFile(filePath);
        f.trips++; f.cfiScore += this.W_TRIP;
        f.lastErrorPattern = errorPattern.split('\n')[0].substring(0, 150);
        this.schedulePersist();
    }

    public recordSemanticError(filePath: string, firstError: string): void {
        const f = this.getFile(filePath);
        f.semanticErrors++; f.cfiScore += this.W_ERROR;
        f.lastErrorPattern = firstError.split('\n')[0].substring(0, 150);
        this.schedulePersist();
    }

    public recordHeal(filePath: string): void {
        const f = this.getFile(filePath);
        f.autoHeals++; f.cfiScore += this.W_HEAL;
        this.schedulePersist();
    }

    // SUCCESS REWARD: Successful edit on high-friction file halves CFI
    public recordSuccess(filePath: string): void {
        const norm = this.normalize(filePath);
        const f = this.state.files[norm];
        if (f && f.cfiScore > 0) {
            f.cfiScore *= this.SUCCESS_DISCOUNT;
            if (f.cfiScore < 1.0) delete this.state.files[norm];
            this.schedulePersist();
        }
    }

    /**
     * Record type regressions with submodular penalty.
     * Penalty grows logarithmically: 1 regression = 6 pts, 3 = 12, 15 = 24.
     * Stores the original strict type in a debt ledger for future restoration guidance.
     */
    public recordRegressions(filePath: string, regressions: Array<{ symbol: string; oldType: string; newType: string }>): void {
        if (!regressions || regressions.length === 0) return;
        const f = this.getFile(filePath);

        // Supermodular penalty: cost grows faster than linear.
        // 1 reg = 3.45 pts | 3 reg = 12.5 pts | 5 reg = 22.5 pts | 10 reg = 47.5 pts
        const penalty = this.W_ERROR * Math.pow(regressions.length, 1.2);
        f.cfiScore += penalty;

        // Debt ledger: store the original strict type so future agents
        // know exactly what to restore, instead of guessing.
        if (!f.unpaidTypeDebts) f.unpaidTypeDebts = [];
        for (const reg of regressions) {
            const existing = f.unpaidTypeDebts.find(d => d.symbol === reg.symbol);
            if (!existing) {
                f.unpaidTypeDebts.push({
                    symbol: reg.symbol,
                    strictType: reg.oldType.substring(0, 150),
                    degradedType: reg.newType.substring(0, 150),
                    sessionIntroduced: this.state.currentSessionId,
                });
            } else {
                // If degraded further, update current state but keep the original strict type
                existing.degradedType = reg.newType.substring(0, 150);
            }
        }

        // A-04: Cap debt ledger at 50 entries per file to prevent unbounded growth
        if (f.unpaidTypeDebts.length > 50) {
            f.unpaidTypeDebts.sort((a, b) => a.sessionIntroduced - b.sessionIntroduced);
            f.unpaidTypeDebts = f.unpaidTypeDebts.slice(-50);
        }

        f.lastErrorPattern = `[TYPE DEBT] ${regressions.length} symbol(s) weakened`;
        this.schedulePersist();
    }

    /**
     * Check if previously degraded types were restored or removed.
     * If the symbol's type is no longer toxic: debt paid, score reduced.
     * If the symbol was deleted entirely: debt cancelled (demolition is valid).
     * Returns list of symbols that were resolved.
     */
    public assessDebtPayments(filePath: string, currentContracts: Map<string, string> | undefined): string[] {
        const norm = this.normalize(filePath);
        const f = this.state.files[norm];
        if (!f || !f.unpaidTypeDebts || f.unpaidTypeDebts.length === 0) return [];

        // AUDIT FIX: If contracts unavailable (syntax error, parse failure),
        // preserve all debts intact. Without this, a syntax error erases all penalties.
        if (!currentContracts) return [];

        const paidSymbols: string[] = [];

        f.unpaidTypeDebts = f.unpaidTypeDebts.filter(debt => {
            const currentType = currentContracts ? currentContracts.get(debt.symbol) : undefined;

            // If the symbol no longer exists in the file exports,
            // it was deleted. Deletion is a valid way to remove debt.
            if (!currentType) {
                paidSymbols.push(`${debt.symbol} (removed)`);
                return false;
            }

            // Only exact restoration clears debt. The previous
            // `!isToxicType` branch allowed gaming: UserConfig → any → string
            // cleared the debt because isToxicType("string") = false.
            // The agent must restore the ORIGINAL type to clear the penalty.
            if (currentType.trim() === debt.strictType.trim()) {
                paidSymbols.push(debt.symbol);
                return false; // Debt cleared: exact type restored
            }

            return true; // Still toxic, debt remains
        });

        if (paidSymbols.length > 0) {
            // Each paid debt reduces the friction score
            f.cfiScore *= Math.pow(this.SUCCESS_DISCOUNT, paidSymbols.length);
            if (f.unpaidTypeDebts.length === 0) delete f.unpaidTypeDebts;
            this.schedulePersist();
        }

        return paidSymbols;
    }

    public getContextWarnings(filePath: string): string {
        const norm = this.normalize(filePath);
        const f = this.state.files[norm];
        if (!f || f.cfiScore < this.CFI_ALERT_THRESHOLD) return "";

        let warning = `\n\n**[NREKI CHRONOS]** High friction file detected.\n` +
               `File \`${norm}\` has a high error history (CFI Score: ${f.cfiScore.toFixed(1)}).\n` +
               `Past sessions: ${f.trips} circuit breaker trips, ${f.semanticErrors} cross-file type errors, ${f.autoHeals} auto-heals.\n` +
               `Last error: "${f.lastErrorPattern || 'Unknown'}".\n` +
               `**Required**: Read this file uncompressed before editing (\`nreki_code action:"read" compress:false _nreki_bypass:"chronos_recovery"\`). Use \`batch_edit\` if changing signatures.\n`;

        // Type debt details: tells the agent exactly what to restore
        if (f.unpaidTypeDebts && f.unpaidTypeDebts.length > 0) {
            warning += `\n**[UNPAID TYPE DEBT]**\n` +
                       `A previous AI agent weakened type contracts in this file. Restore strict typing:\n`;
            for (const d of f.unpaidTypeDebts.slice(-5)) {
                warning += `  - \`${d.symbol}\`: restore to \`${d.strictType}\` (currently \`${d.degradedType}\`)\n`;
            }
            warning += `Do not build on degraded contracts. Fix these first.\n`;
        }

        return warning;
    }

    /** What the errors of the project say of the session. The first count of a project is kept, to tell how they go from then on. */
    public getHealthReport(count: ProjectErrorCount): string {
        const row = (label: string, value: string | number): string => `|  ${`${label}:`.padEnd(24)}${String(value).padStart(23)} |`;
        const change = (n: number): string => n > 0 ? `+${n}` : String(n);
        const rows = [row("Session ID", this.state.currentSessionId)];
        let note: string;
        if ("notCounted" in count) {
            rows.push(row("Current Project Errors", "not counted"));
            note = `Not counted: ${count.notCounted}.`;
        } else {
            const { errors, hidden, before, files, config } = count;
            if (!this.state.firstErrors) {
                this.state.firstErrors = { count: before ?? errors, day: today() };
                this.schedulePersist();
            }
            const first = this.state.firstErrors, delta = errors - (before ?? errors);
            rows.push(
                row("Without Session Edits", before ?? "not compared"),
                row("Current Project Errors", errors),
                row("Session Delta", before === undefined ? "not compared" : change(delta)),
                row("Global Tech Debt", `${change(errors - first.count)} since ${first.day}`),
                ...(before === undefined ? [] : [row("Project Trend", delta < 0 ? "🟢 IMPROVING" : delta > 0 ? "🔴 DEGRADING" : "⚪ STABLE")]),
            );
            note = `Errors as \`tsc -p ${config}\` finds them in the ${files} files that it selects.`
                + (hidden > 0 ? ` It shows ${hidden} of them only when the others are fixed.` : "")
                + (before === undefined ? " This session changed the tsconfig, so what it added is not compared." : "");
        }
        const line = `+${"-".repeat(50)}+`;
        return [line, "|          NREKI CHRONOS HEALTH SCORE              |", line, ...rows, line, note].join("\n");
    }
}
