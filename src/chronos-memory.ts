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
import type { PreEditContract, ProjectErrorCount, TypeRegression } from "./kernel/types.js";
import { weakenedContract } from "./kernel/contract-comparison.js";

/** A portable baseline for the comparison. Tuples keep symbol names out of JSON object keys.
 * A null arity denotes an unbounded rest parameter, which JSON cannot encode as Infinity. */
interface SavedContract {
    toxicity: number;
    hardToxicity: number;
    isUntyped: boolean;
    opaque: boolean;
    members: Array<[key: string, type: string, toxicity: number, risk: number, path: string, branch: string]>;
    inputs: Array<[key: string, nullish: number | null, toxicity: number]>;
    arity: Array<[key: string, max: number | null]>;
}

function saveContract(contract: PreEditContract): SavedContract {
    const { toxicity, hardToxicity, isUntyped, opaque } = contract;
    return {
        toxicity, hardToxicity, isUntyped, opaque,
        members: [...contract.members].map(([key, m]) =>
            [key, m.typeStr, m.toxicity, m.outputRisk ?? 0, m.path ?? key, m.branch ?? ""]),
        inputs: [...contract.objectInputs ?? []].map(([key, input]) => [key, input?.nullish ?? null, input?.toxicity ?? 0]),
        arity: [...contract.inputArity ?? []].map(([key, max]) => [key, Number.isFinite(max) ? max : null]),
    };
}

function savedContractIn(value: Json | undefined): SavedContract | undefined {
    if (!isJsonObject(value)) return;
    const { toxicity, hardToxicity, isUntyped, opaque, members, inputs, arity } = value;
    if (typeof toxicity !== "number" || typeof hardToxicity !== "number" || typeof isUntyped !== "boolean"
        || typeof opaque !== "boolean" || !Array.isArray(members) || !Array.isArray(inputs) || !Array.isArray(arity)) return;
    const saved: SavedContract = { toxicity, hardToxicity, isUntyped, opaque, members: [], inputs: [], arity: [] };
    for (const row of members) {
        if (!Array.isArray(row)) return;
        const [key, type, score, risk, field, branch] = row;
        if (typeof key !== "string" || typeof type !== "string" || typeof score !== "number"
            || typeof risk !== "number" || typeof field !== "string" || typeof branch !== "string") return;
        saved.members.push([key, type, score, risk, field, branch]);
    }
    for (const row of inputs) {
        if (!Array.isArray(row)) return;
        const [key, nullish, score] = row;
        if (typeof key !== "string" || (nullish !== null && typeof nullish !== "number") || typeof score !== "number") return;
        saved.inputs.push([key, nullish, score]);
    }
    for (const row of arity) {
        if (!Array.isArray(row)) return;
        const [key, max] = row;
        if (typeof key !== "string" || (max !== null && typeof max !== "number")) return;
        saved.arity.push([key, max]);
    }
    return saved;
}

/** Before this information was saved, only the displayed type survived. For those ledgers use
 * a strict baseline without allowances for pre-existing unsafe members. */
function originalContract(debt: TypeDebtRecord): PreEditContract {
    const b = debt.baseline;
    return {
        typeStr: debt.strictType, toxicity: b?.toxicity ?? 0, hardToxicity: b?.hardToxicity ?? 0,
        isUntyped: b?.isUntyped ?? false, opaque: b?.opaque ?? false,
        members: new Map(b?.members.map(([key, typeStr, toxicity, outputRisk, path, branch]) =>
            [key, { typeStr, toxicity, outputRisk, path, branch, optionalUnknown: 0 }])),
        objectInputs: new Map(b?.inputs.map(([key, nullish, toxicity]) =>
            [key, nullish === null ? null : { nullish, toxicity, broad: false }])),
        inputArity: new Map(b?.arity.map(([key, max]) => [key, max ?? Infinity])),
    };
}

export interface TypeDebtRecord {
    symbol: string;
    strictType: string;
    degradedType: string;
    sessionIntroduced: number;
    baseline?: SavedContract;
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
        ? { symbol, strictType, degradedType, sessionIntroduced: numberIn(sessionIntroduced), baseline: savedContractIn(value.baseline) } : null;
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
            if (f.cfiScore < 1.0 && !f.unpaidTypeDebts?.length) delete this.state.files[norm];
            this.schedulePersist();
        }
    }

    public hasTypeDebt(filePath: string): boolean {
        return Boolean(this.state.files[this.normalize(filePath)]?.unpaidTypeDebts?.length);
    }

    /** Repeated reviews of the same on-disk change must not charge it again. */
    public recordRegressions(filePath: string, regressions: ReadonlyArray<Omit<TypeRegression, "filePath">>): void {
        if (!regressions || regressions.length === 0) return;
        const f = this.getFile(filePath);

        let added = 0;
        // Only the displayed warnings are capped. Truncating unpaid symbols
        // would charge them as new on every review of the same change.
        if (!f.unpaidTypeDebts) f.unpaidTypeDebts = [];
        const bySymbol = new Map(f.unpaidTypeDebts.map(debt => [debt.symbol, debt]));
        for (const reg of regressions) {
            const existing = bySymbol.get(reg.symbol);
            if (!existing) {
                added++;
                const debt = {
                    symbol: reg.symbol,
                    strictType: reg.oldType.substring(0, 150),
                    degradedType: reg.newType.substring(0, 150),
                    sessionIntroduced: this.state.currentSessionId,
                    baseline: reg.before && saveContract(reg.before),
                };
                f.unpaidTypeDebts.push(debt);
                bySymbol.set(reg.symbol, debt);
            } else if (existing.degradedType !== reg.newType.substring(0, 150)) {
                // If degraded further, update current state but keep the original strict type
                existing.degradedType = reg.newType.substring(0, 150);
                this.schedulePersist();
            }
        }
        if (added === 0) return;
        f.cfiScore += this.W_ERROR * Math.pow(added, 1.2);

        f.lastErrorPattern = `[TYPE DEBT] ${added} symbol(s) weakened`;
        this.schedulePersist();
    }

    /**
     * Check if previously degraded types were restored or removed.
     * If the symbol's type is no longer toxic: debt paid, score reduced.
     * If the symbol was deleted entirely: debt cancelled (demolition is valid).
     * Returns list of symbols that were resolved.
     */
    public assessDebtPayments(filePath: string, currentContracts: ReadonlyMap<string, string | PreEditContract> | undefined): string[] {
        const norm = this.normalize(filePath);
        const f = this.state.files[norm];
        if (!f || !f.unpaidTypeDebts || f.unpaidTypeDebts.length === 0) return [];

        // AUDIT FIX: If contracts unavailable (syntax error, parse failure),
        // preserve all debts intact. Without this, a syntax error erases all penalties.
        if (!currentContracts) return [];

        const paidSymbols: string[] = [];

        f.unpaidTypeDebts = f.unpaidTypeDebts.filter(debt => {
            const current = currentContracts.get(debt.symbol);

            // If the symbol no longer exists in the file exports,
            // it was deleted. Deletion is a valid way to remove debt.
            if (current === undefined) {
                paidSymbols.push(`${debt.symbol} (removed)`);
                return false;
            }

            // A direct edit to this type would incur no debt. Older clients
            // sending only display strings can still prove an exact repair.
            const displayed = typeof current === "string" ? current : current.typeStr;
            const paid = typeof current === "string" || !debt.baseline && displayed === debt.strictType
                ? displayed.trim() === debt.strictType.trim()
                : !weakenedContract(originalContract(debt), current);
            if (paid) {
                paidSymbols.push(debt.symbol);
                return false;
            }
            if (debt.degradedType !== displayed) {
                debt.degradedType = displayed;
                this.schedulePersist();
            }
            return true;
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
