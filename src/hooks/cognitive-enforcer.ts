/**
 * hooks/cognitive-enforcer.ts — Capa 2 del Escudo Cognitivo.
 * State machine en RAM. Falla en 1ms. Cero I/O pesado.
 * Sincroniza pasaportes a disco para resiliencia en reinicios MCP.
 */

import fs from "fs";
import path from "path";
import { isJsonObject, type JsonObject, withoutPrototypeKeys } from "../utils/json.js";
import { quarantineFile, signState, verifyState } from "../utils/trust.js";
import { sawSymbol, splitQualifiedName } from "../utils/qualified-name.js";
import { removeStateFile, writeStateFile } from "../utils/path-jail.js";
import { caseInsensitiveFs } from "../utils/path-case.js";
import { escapeRegExp } from "../utils/imports.js";
import { consumeToolUseBinding, isClientSessionId, isToolUseId, mergeRanges, readNativeReceipts } from "./native-receipts.js";

/** Extensions steered by NREKI's read hook (`CODE_EXTS` in nreki-enforcer.mjs). Stylesheets/HTML/JSON/Markdown are read via native Read by design. */
const BLIND_GATED_CODE_EXTS = new Set([
    ".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs",
    ".py", ".go", ".java", ".kt", ".kts",
    ".c", ".h", ".cc", ".cpp", ".cxx", ".hh", ".hpp", ".hxx",
]);

export type SymbolLineSpanResolver = (absPath: string, symbol: string) => { startLine: number; endLine: number } | null;

/** Lightweight synchronous symbol span scan when the AST index is cold. */
function findSymbolLineSpanSync(absPath: string, symbol: string): { startLine: number; endLine: number } | null {
    try {
        const stat = fs.statSync(absPath);
        if (stat.size > 2 * 1024 * 1024) return null;
        const content = fs.readFileSync(absPath, "utf-8");
        const lines = content.split("\n");
        const bare = splitQualifiedName(symbol)?.member ?? symbol.trim();
        if (!bare) return null;
        const esc = escapeRegExp(bare);
        const ext = path.extname(absPath).toLowerCase();

        if (ext === ".py" || ext === ".pyi") {
            const pyRe = new RegExp(`^([ \\t]*)(?:async\\s+)?(?:def|class)\\s+${esc}\\b`);
            for (let i = 0; i < lines.length; i++) {
                const m = pyRe.exec(lines[i]);
                if (!m) continue;
                const indent = m[1].length;
                let end = i + 1;
                for (let j = i + 1; j < lines.length; j++) {
                    const trimmed = lines[j].trim();
                    if (!trimmed || trimmed.startsWith("#")) continue;
                    const curIndent = /^([ \t]*)/.exec(lines[j])?.[1].length ?? 0;
                    if (curIndent <= indent) break;
                    end = j + 1;
                }
                return { startLine: i + 1, endLine: end };
            }
            return null;
        }

        const declRe = new RegExp(
            `^\\s*(?:(?:export|default|declare|abstract|public|private|protected|static|readonly|async|override|get|set)\\s+)*` +
            `(?:(?:function\\*?|class|interface|type|enum|namespace|const|let|var|func)\\s+(?:\\([^)]*\\)\\s*)?${esc}\\b|\\*?\\s*${esc}\\s*(?:<[^>]*>)?\\s*\\()`,
        );
        for (let i = 0; i < lines.length; i++) {
            if (!declRe.test(lines[i])) continue;
            let depth = 0;
            let sawBrace = false;
            for (let j = i; j < lines.length; j++) {
                const line = lines[j];
                for (let k = 0; k < line.length; k++) {
                    const ch = line[k];
                    if (ch === "{") { depth++; sawBrace = true; }
                    else if (ch === "}") {
                        depth--;
                        if (sawBrace && depth <= 0) return { startLine: i + 1, endLine: j + 1 };
                    }
                }
                if (!sawBrace && line.includes(";") && j >= i) {
                    return { startLine: i + 1, endLine: j + 1 };
                }
            }
            return { startLine: i + 1, endLine: lines.length };
        }
    } catch { /* unreadable */ }
    return null;
}

/**
 * The Claude Code session that launched this server, as Claude Code tells its
 * MCP servers (CLAUDE_CODE_SESSION_ID; checked on 2.1.335, which passes no
 * CLAUDE_PID to them). Only a starting point: after /clear or a resume the
 * session changes and the server learns it per call (bindToolUse).
 */
export function initialClientSession(env: NodeJS.ProcessEnv = process.env): string | null {
    const session = env.CLAUDE_CODE_SESSION_ID;
    return isClientSessionId(session) ? session : null;
}

/** The MCP client that sends CLAUDE_CODE_SESSION_ID to its servers. */
const isClaudeCodeClient = (name: string | undefined): boolean => name === "claude-code";

/** One passport per file, whatever case its path was written in (utils/path-case.ts). */
const passportKey = (filePath: string): string => (caseInsensitiveFs() ? filePath.toLowerCase() : filePath);

/**
 * Patch 7 (v10.6.1): superset of params the enforcer inspects across
 * tools/actions. All fields optional because different tools populate
 * different subsets; the enforcer reads permissively and shortcircuits
 * on anything it doesn't recognize. The per-edit shape is wider than
 * semantic-edit's BatchEditOp (mode is plain string, not EditMode) so
 * the enforcer can consume raw router-layer input without casts.
 */
interface EnforcerInput {
    path?: string;
    symbol?: string;
    mode?: string;
    focus?: string;
    search_text?: string;
    edits?: Array<{
        path?: string;
        symbol?: string;
        mode?: string;
        search_text?: string;
        replace_text?: string;
        new_code?: string;
    }>;
    _nreki_bypass?: string;
}

interface FilePassport {
    outlined: boolean;
    rawRead: boolean;
    focusedSymbols: Set<string>;
}

interface EnforcerState {
    files: Record<string, { outlined: boolean; rawRead: boolean; focusedSymbols: string[] }>;
}

/** What the enforcer says of a call. */
type Verdict = { penalty?: number } & ({ blocked: false; errorText?: undefined } | { blocked: true; errorText: string });

export class CognitiveEnforcer {
    private passports = new Map<string, FilePassport>();
    private projectRoot: string;
    private stateFile: string;
    private sessionReadToken: string | null = null;
    private symbolSpanResolver?: SymbolLineSpanResolver;
    /** CLAUDE_CODE_SESSION_ID at start: used only while no call has bound a session and the client is Claude Code. */
    private launchSession: string | null = null;
    /** The session the latest MCP call came from (hook binding of `_meta["claudecode/toolUseId"]`). */
    private boundSession: string | null = null;
    private clientName: string | undefined;
    /** Claude Code's folder when it is not the workspace: the hook writes its receipts and bindings there (A3). */
    private hookRoot: string | null = null;

    constructor(projectRoot: string, private readonly persistence: "restore" | "new-session" = "restore") {
        this.projectRoot = projectRoot;
        this.stateFile = path.join(projectRoot, ".nreki", "enforcer-state.json");
        if (persistence === "restore") this.loadState();
        else removeStateFile(projectRoot, this.stateFile);
    }

    /**
     * The secret written to `.nreki/sessions/<pid>` (0600) that authenticates
     * native Read receipts (S-04), and the session this server was launched for.
     */
    public configureNativeReads(opts: {
        readToken?: string | null;
        resolveSymbolSpan?: SymbolLineSpanResolver;
        launchSession?: string | null;
        hookRoot?: string | null;
    }): void {
        if (opts.hookRoot !== undefined) this.hookRoot = opts.hookRoot;
        if (opts.readToken !== undefined) this.sessionReadToken = opts.readToken;
        if (opts.resolveSymbolSpan !== undefined) this.symbolSpanResolver = opts.resolveSymbolSpan;
        if (opts.launchSession !== undefined) this.launchSession = isClientSessionId(opts.launchSession) ? opts.launchSession : null;
    }

    /**
     * Called before each MCP call is handled. With the call's
     * `_meta["claudecode/toolUseId"]`, the hook's binding names the session that
     * made it: from then on that session's receipts count, and no other's
     * (audit 2026-12-03 F14). A new session (after /clear or a resume) has not
     * seen what the previous one read, so what this server showed before is
     * forgotten too.
     */
    public bindToolUse(toolUseId: string | undefined, clientName?: string): boolean {
        if (clientName !== undefined) this.clientName = clientName;
        if (!isToolUseId(toolUseId) || !this.sessionReadToken) return false;
        const session = consumeToolUseBinding(this.projectRoot, toolUseId, this.sessionReadToken)
            ?? (this.hookRoot ? consumeToolUseBinding(this.hookRoot, toolUseId, this.sessionReadToken) : null);
        if (!session) return false;
        const previous = this.activeClientSession();
        this.boundSession = session;
        if (previous !== null && previous !== session) {
            this.passports.clear();
            this.saveState();
            return true;
        }
        return false;
    }

    /**
     * The session whose native Reads count: the one the latest call was bound
     * to, else the launch session when the client is Claude Code (another host
     * started from a Claude Code shell inherits its variable, so it is not
     * trusted then). null: no receipt counts.
     */
    public activeClientSession(): string | null {
        if (this.boundSession) return this.boundSession;
        return this.launchSession && isClaudeCodeClient(this.clientName) ? this.launchSession : null;
    }

    /**
     * Take `session` as this workspace's client session: a workspace back from
     * the pool after a /clear elsewhere (audit 2026-12-04 M5). True when that
     * drops another session's read passports; the caller then resets its own
     * per-session state, as after bindToolUse.
     */
    public adoptClientSession(session: string | null): boolean {
        if (!isClientSessionId(session)) return false;
        const previous = this.activeClientSession();
        if (previous === session) return false;
        this.boundSession = session;
        if (previous === null) return false;
        this.passports.clear();
        this.saveState();
        return true;
    }

    private isBlindGatedCodeFile(absPath: string): boolean {
        return BLIND_GATED_CODE_EXTS.has(path.extname(absPath).toLowerCase());
    }

    private realPassportCandidates(absPath: string): string[] {
        const candidates = [passportKey(absPath.replace(/\\/g, "/"))];
        try {
            const real = passportKey(fs.realpathSync(absPath).replace(/\\/g, "/"));
            if (!candidates.includes(real)) candidates.push(real);
        } catch { /* ignore */ }
        return candidates;
    }

    /**
     * True when Claude Code's native Read (or a plain shell dump) gave THIS
     * server's client session the whole file or the symbol's line range. Only
     * receipts the hook wrote after a Read succeeded, for that session, and
     * authenticated with this server's token count (native-receipts.ts).
     */
    private checkNativeReadReceipt(absPath: string, symbol?: string, forInsert = false): boolean {
        const session = this.activeClientSession();
        if (!session || !this.sessionReadToken || !/^[a-f0-9]{64}$/.test(this.sessionReadToken)) return false;
        try {
            const keys = this.realPassportCandidates(absPath);
            const own = readNativeReceipts(this.projectRoot, session, keys, this.sessionReadToken);
            const hook = this.hookRoot ? readNativeReceipts(this.hookRoot, session, keys, this.sessionReadToken) : null;
            const rec = own && hook
                ? { whole: own.whole || hook.whole, ranges: mergeRanges([...own.ranges, ...hook.ranges]) }
                : own ?? hook;
            if (!rec) return false;
            const pass = this.getPassport(absPath.replace(/\\/g, "/"));
            if (rec.whole) {
                pass.rawRead = true;
                pass.outlined = true;
                this.saveState();
                return true;
            }
            if (forInsert) {
                pass.outlined = true;
                this.saveState();
                return true;
            }
            if (!symbol) return false;
            const span = this.symbolSpanResolver?.(absPath, symbol) ?? findSymbolLineSpanSync(absPath, symbol);
            if (span && rec.ranges.some(([s, e]) => s <= span.startLine && e >= span.endLine)) {
                pass.focusedSymbols.add(symbol);
                pass.outlined = true;
                this.saveState();
                return true;
            }
        } catch { /* unreadable receipts grant nothing */ }
        return false;
    }

    private loadState() {
        try {
            if (fs.existsSync(this.stateFile)) {
                const parsed = JSON.parse(fs.readFileSync(this.stateFile, "utf-8"), withoutPrototypeKeys);
                const signed: JsonObject = isJsonObject(parsed) ? parsed : {};
                const { tag, ...data } = signed;
                // A passport file shipped with a repo would pre-grant "already read"
                // for any file and switch off the blind-edit rule (S-04): only a
                // state signed on this machine is loaded (utils/trust.ts).
                if (!verifyState("enforcer", JSON.stringify(data), tag)) {
                    quarantineFile(this.stateFile);
                    return;
                }
                for (const [filePath, p] of Object.entries(isJsonObject(data.files) ? data.files : {})) {
                    if (!isJsonObject(p)) continue;
                    // State written before keys were case-folded can hold one file twice: merge.
                    const pass = this.getPassport(filePath);
                    pass.outlined ||= p.outlined === true;
                    pass.rawRead ||= p.rawRead === true;
                    for (const s of Array.isArray(p.focusedSymbols) ? p.focusedSymbols : []) {
                        if (typeof s === "string") pass.focusedSymbols.add(s);
                    }
                }
            }
        } catch {}
    }

    private saveState() {
        if (this.persistence === "new-session") return;
        try {
            const data: EnforcerState = { files: {} };
            for (const [filePath, p] of this.passports.entries()) {
                if (p.outlined || p.rawRead || p.focusedSymbols.size > 0) {
                    data.files[filePath] = {
                        outlined: p.outlined,
                        rawRead: p.rawRead,
                        focusedSymbols: Array.from(p.focusedSymbols)
                    };
                }
            }
            // A fixed temporary name could be planted as a link; never through a
            // `.nreki` link shipped with the repository either (writeStateFile).
            writeStateFile(this.projectRoot, this.stateFile,
                JSON.stringify({ ...data, tag: signState("enforcer", JSON.stringify(data)) }));
        } catch {}
    }

    private getPassport(filePath: string): FilePassport {
        const key = passportKey(filePath);
        let pass = this.passports.get(key);
        if (!pass) {
            pass = { outlined: false, rawRead: false, focusedSymbols: new Set() };
            this.passports.set(key, pass);
        }
        return pass;
    }

    private countLines(filePath: string): number {
        try {
            const buf = fs.readFileSync(filePath);
            let lines = 1;
            for (let i = 0; i < buf.length; i++) {
                if (buf[i] === 10) lines++;
                if (lines >= 100) return lines;
            }
            return lines;
        } catch { return 0; }
    }

    /**
     * LEY 0: a file under 1 KB, or under 100 lines and 50 KB, fits in one read,
     * so the blind-edit rule does not apply. Shared by edit and batch_edit:
     * batch_edit had no such bypass and demanded a compress focus on a 7-line
     * file (one extra turn on the path AGENTS.md tells agents to use), while
     * edit let through a 200 KB file as long as it had few lines (minified or
     * generated code). 50 KB is the bound the blind-insert rule already uses.
     */
    private isSmallFile(absPath: string, size: number): boolean {
        if (size < 1024) return true;
        if (size >= 50000) return false; // also keeps countLines from reading huge files
        return this.countLines(absPath) < 100;
    }

    // Patch 7 (v10.6.1): edit shape pulled from EnforcerInput so the enforcer
    // stays internally self-consistent without importing semantic-edit types.
    private validateSingleBatchEdit(edit: NonNullable<EnforcerInput["edits"]>[number]): Verdict {
        // Patch mode has its own anti-ambiguity (occurrences === 1). Safe to pass through.
        if (edit.mode === "patch") return { blocked: false };

        if (edit.mode === "insert_before" || edit.mode === "insert_after") {
            if (!edit.path) return { blocked: false };
            const ip = path.resolve(this.projectRoot, edit.path).replace(/\\/g, "/");
            if (!this.isBlindGatedCodeFile(ip)) return { blocked: false };
            try {
                const insertSize = fs.statSync(ip).size;
                if (insertSize < 50000) return { blocked: false };
            } catch { return { blocked: false }; }
            const ipass = this.getPassport(ip);
            if (!ipass.outlined && !ipass.rawRead && !this.checkNativeReadReceipt(ip, edit.symbol, true)) {
                return {
                    blocked: true,
                    errorText: `Blocked: Blind insert on large file (${edit.path}). Run outline or compress focus:"..." first.`,
                };
            }
            return { blocked: false };
        }

        if (edit.symbol && edit.path) {
            try {
                const p = path.resolve(this.projectRoot, edit.path).replace(/\\/g, "/");
                if (!this.isBlindGatedCodeFile(p)) return { blocked: false };
                // Same small-file bypass as a single edit. A missing file throws
                // here and stays permissive (the edit itself reports it).
                if (this.isSmallFile(p, fs.statSync(p).size)) return { blocked: false };
                const pass = this.getPassport(p);
                if (!sawSymbol(pass.focusedSymbols, edit.symbol) && !pass.rawRead && !this.checkNativeReadReceipt(p, edit.symbol)) {
                    return {
                        blocked: true,
                        errorText: `Blocked: Blind batch_edit on "${edit.symbol}" in ${edit.path}. Run compress focus:"${edit.symbol}" first.`,
                    };
                }
            } catch { /* stat/path errors fall through as permissive */ }
        }
        return { blocked: false };
    }

    public evaluate(tool: string, action: string, params: EnforcerInput): Verdict {
        if (tool !== "nreki_code") return { blocked: false };
        if (!["read", "compress", "edit", "batch_edit"].includes(action)) return { blocked: false };

        // LEY 3.5: Anti-Contrabando. Valida TODO edit del batch, no solo length===1.
        // Fix round-5: antes, un batch de 2+ eludía el cortafuegos (1 real blind + 1 dummy).
        if (action === "batch_edit" && params.edits) {
            for (const edit of params.edits) {
                const result = this.validateSingleBatchEdit(edit);
                if (result.blocked) return result;
            }
            return { blocked: false };
        }

        if (!params.path) return { blocked: false };

        let absPath: string;
        let size = 0;
        try {
            absPath = path.resolve(this.projectRoot, params.path).replace(/\\/g, "/");
            size = fs.statSync(absPath).size;
        } catch { return { blocked: false }; }

        // LEY 0: Fast bypass
        if (!this.isBlindGatedCodeFile(absPath) || this.isSmallFile(absPath, size)) return { blocked: false };

        const passport = this.getPassport(absPath);

        // Escape hatch: SOLO para read/compress. Cobra peaje. Nunca para edit.
        const isEscapeHatch = params._nreki_bypass === "chronos_recovery" && (action === "read" || action === "compress");
        if (isEscapeHatch) {
            return { blocked: false, penalty: 0.3 };
        }

        // LEYES 1 y 2 (read / compress sin focus) retiradas en v12.1.0: bloqueaban
        // TODO read y todo compress sin focus en archivos de código de 100+ líneas,
        // así que el contrato de read (verbatim por defecto; AUTO-SHIELD comprimido
        // por encima de 12k tokens, en handleRead) era inalcanzable por MCP, y cada
        // bloqueo costaba 1–2 turnos (outline → compress) para leer lo mismo.
        // El tamaño lo controla handleRead; aquí solo queda la regla de seguridad.
        if (action === "read" || action === "compress") return { blocked: false };

        // LEY 3: Edit a ciegas BLOQUEADO. Visa Dorada (rawRead) da inmunidad.
        if (action === "edit" && params.symbol) {
            if (params.mode === "patch") {
                return { blocked: false };
            }
            if (params.mode === "insert_before" || params.mode === "insert_after") {
                if (size < 50000) return { blocked: false };
                if (!passport.outlined && !passport.rawRead && !this.checkNativeReadReceipt(absPath, params.symbol, true)) {
                    return { blocked: true, errorText: `Blocked: Blind insert on large file. Run outline or compress focus:"${params.symbol}" first.` };
                }
                return { blocked: false };
            }
            if (!sawSymbol(passport.focusedSymbols, params.symbol) && !passport.rawRead && !this.checkNativeReadReceipt(absPath, params.symbol)) {
                return { blocked: true, errorText: `Blocked: Blind edit. Run compress focus:"${params.symbol}" first.` };
            }
        }

        return { blocked: false };
    }

    /**
     * Claude Code's native Read gave the agent the whole file, or (with `symbol`)
     * a line range holding that symbol's span, in this session. ChronosMemory
     * asks this too before it demands a full read of a high-friction file: the
     * hook's receipt used to reach this passport only (audit 2026-12-03 F13).
     */
    public hasNativeRead(absPath: string, symbol?: string): boolean {
        return this.checkNativeReadReceipt(path.resolve(this.projectRoot, absPath).replace(/\\/g, "/"), symbol);
    }

    /** The agent received the whole file verbatim (handleRead): its symbols are not blind. */
    public registerRawRead(absPath: string): void {
        const p = path.resolve(this.projectRoot, absPath).replace(/\\/g, "/");
        this.getPassport(p).rawRead = true;
        this.getPassport(p).outlined = true;
        this.saveState();
    }

    /** Symbols whose full body was shown (e.g. outline auto-expansion) count as focused. */
    public registerFocusedSymbols(absPath: string, symbols: ReadonlyArray<string>): void {
        if (symbols.length === 0) return;
        const pass = this.getPassport(path.resolve(this.projectRoot, absPath).replace(/\\/g, "/"));
        for (const s of symbols) pass.focusedSymbols.add(s);
        this.saveState();
    }

    // LEY 5: Amnesia Quirúrgica
    public registerSuccess(tool: string, action: string, params: EnforcerInput) {
        // A literal excerpt only shows nearby lines, even when the symbol was found.
        if (tool === "nreki_code" && (action === "read" || action === "compress") && params.search_text !== undefined) return;
        let changed = false;
        try {
            if (tool === "nreki_navigate" && action === "outline" && params.path) {
                const p = path.resolve(this.projectRoot, params.path).replace(/\\/g, "/");
                this.getPassport(p).outlined = true;
                changed = true;
            } else if (tool === "nreki_code") {
                if ((action === "read" || action === "compress") && params._nreki_bypass === "chronos_recovery" && params.path) {
                    const p = path.resolve(this.projectRoot, params.path).replace(/\\/g, "/");
                    this.getPassport(p).rawRead = true;
                    changed = true;
                } else if ((action === "compress" || action === "read") && params.focus && params.path) {
                    // read + focus is served as compress focus (handlers/code/read.ts).
                    const p = path.resolve(this.projectRoot, params.path).replace(/\\/g, "/");
                    // v10.13.1: parse CSV — "A, B, C" registra los tres símbolos separados.
                    for (const raw of params.focus.split(",")) {
                        const clean = raw.trim();
                        if (clean) this.getPassport(p).focusedSymbols.add(clean);
                    }
                    this.getPassport(p).outlined = true;
                    changed = true;
                } else if (action === "edit" && params.symbol && params.path) {
                    // v10.13.1: passport persiste post-edit. El LLM tiene el símbolo fresco
                    // en su ventana de contexto tras haberlo escrito. Forzar recompress
                    // generaba deadlocks en refactors multi-paso. Capas AST + TS-RAM +
                    // Cache Tickets cubren correctitud e invalidación por edits externos.
                } else if (action === "batch_edit" && params.edits) {
                    // v10.13.1: idem — ver F2 arriba.
                }
            }
        } catch {}
        if (changed) this.saveState();
    }
}
