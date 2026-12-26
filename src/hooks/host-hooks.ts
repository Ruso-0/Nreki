/**
 * host-hooks.ts — what NREKI does in Claude Code without the agent calling a tool.
 *
 * In the A/B of 2026-12-17 every edit was a native Edit: batch_edit, the only place that checked types by default,
 * was never called, so no edit was checked. And nothing gave the plan and the notes back after a compaction.
 *
 * `nreki init` registers hooks of type "mcp_tool" (Claude Code 2.1.118+): Claude Code calls this server itself, with no
 * new process (2-14 ms against ~90 ms), on a tool tools/list does not show (index.ts), so a hook costs the context
 * nothing unless it has something to say.
 *
 *   PreToolUse (Edit, Write, MultiEdit)   `pre`        refuse newly added unsafe types and suppressions.
 *   PreToolUse (Bash, PowerShell)         `shell`      refuse a script that rewrites a source file of the project: it would skip
 *                                                      all this (shell-places.ts tells where a command writes).
 *   PostToolUse (Edit, Write, MultiEdit)  `edited`     remember the file as it was before.
 *   PostToolBatch                         `batch`      check what those edits left on disk. Parallel edits are checked
 *                                                      once, together: the callers changed in the same message count.
 *   Stop                                  `stop`       errors the session's edits introduced and still leave hold the turn
 *                                                      until they are fixed. If an exported API changed, in the whole
 *                                                      program, as tsc would (not over 1,000 files: see holdsAll).
 *   SessionStart after a compaction       `compacted`  the plan, the notes and the pinned rules.
 *
 * A type error is not refused before the write: it can depend on the next edit of the same message (a signature and its
 * callers), so it is said after the batch and the agent fixes it with one more edit. An `any`, a weakened type and a
 * suppression are errors like a type error: the turn does not end while one stays.
 */
import fs from "fs";
import path from "path";
import type { RouterDependencies } from "../router.js";
import { OtherConfigScanner, type OtherConfigImpact } from "../kernel/other-configs.js";
import type { NrekiStructuredError } from "../kernel/types.js";
import { ensureKernelBooted } from "../handlers/code/kernel-bridge.js";
import { explicitAnyMessage, findNewAnys } from "../utils/any-guard.js";
import { addedSuppressions, nativeEditContent } from "./native-edit-validator.js";
import { errorText } from "../ast-sandbox.js";
import type { Json, JsonObject } from "../utils/json.js";
import { safePath } from "../utils/path-jail.js";
import { logger } from "../utils/logger.js";
import { sessionMemory } from "../session-memory.js";
import { messageOf } from "../utils/errors.js";
import { isFlowSource } from "../utils/syntax-second-opinion.js";
import { dropOldest } from "../utils/drop-oldest.js";
import { SOURCE, SOURCE_NAME, writesOutside, type ScriptFiles } from "./shell-places.js";

/** The tool Claude Code's hooks call. Kept out of tools/list: no agent calls it. */
export const HOST_HOOK_TOOL = "nreki_hook";

/** Claude Code cuts a hook's text at 10,000 characters. */
const CONTEXT_MAX_CHARS = 9_000;
const SOURCE_MAX_BYTES = 4 * 1024 * 1024;
const ERRORS_SHOWN = 8;
const MESSAGE_CHARS = 220;
const SESSIONS_MAX = 8;
/**
 * Stop holds the turn while the edits leave errors, again each time they change. The same errors, unchanged, are held
 * this many times; then the user is told, so an agent that cannot fix them does not spend the quota forever.
 */
const HOLDS_SAME = 3;
/** Holds in one turn, however the errors change. */
const HOLDS_TURN = 10;

type HookOutput = JsonObject;

interface EditedSession {
    /** Previews only become edits after the host confirms the write. Cleared at the next batch or Stop. */
    previews: Map<string, string | null>;
    /** Each natively edited file as it was before the session's first edit; null: the edit created it. */
    first: Map<string, string | null>;
    /** The same, since the last check. */
    pending: Map<string, string | null>;
    /** Retry against the original text on the next edit, or once another tool starts the compiler. */
    deferred: boolean;
    /** Tell the user once at Stop, even when syntax errors hold the turn. */
    startupNotice?: string;
    /** Errors already told to the agent and not fixed yet, by key. */
    open: Map<string, NrekiStructuredError>;
    /** The open errors Stop last held the turn for, and how many times in a row; holds in this turn. */
    heldFor: string;
    holds: number;
    turnHolds: number;
    /** The agent was told that silence means "checked, no new errors". */
    explained: boolean;
    /** Files whose types nobody checked and that were already looked at: the agent was told, unless no config selects them.
     *  CLAUDE.md says that the others are checked, and silence would mean it. */
    askedUnchecked: Set<string>;
    /** An exported API changed: files that do not import the edited ones can break too. Stop checks the whole program. */
    whole: boolean;
}

const sessionsOf = new WeakMap<RouterDependencies, Map<string, EditedSession>>();

function sessionFor(deps: RouterDependencies, id: string): EditedSession {
    let sessions = sessionsOf.get(deps);
    if (!sessions) sessionsOf.set(deps, sessions = new Map());
    let session = sessions.get(id);
    if (!session) {
        session = { first: new Map(), previews: new Map(), pending: new Map(), deferred: false, open: new Map(), heldFor: "", holds: 0, turnHolds: 0, explained: false, askedUnchecked: new Set(), whole: false };
        sessions.set(id, session);
        if (sessions.size > SESSIONS_MAX) dropOldest(sessions);
    }
    return session;
}

const text = (value: Json | undefined): string => typeof value === "string" ? value : "";

/** Current text of a project file; null when it is gone or too large to check. */
function currentText(file: string): string | null {
    try {
        return fs.statSync(file).size > SOURCE_MAX_BYTES ? null : fs.readFileSync(file, "utf8");
    } catch { return null; }
}

/** The host left the earlier text out (it does for a large file): take this one edit back from the current text. */
function takenBack(current: string, args: JsonObject): string | undefined {
    const before = text(args.old), after = text(args.new);
    if (!after || before === after) return undefined;
    if (args.all === "true") return current.split(after).join(before);
    const at = current.indexOf(after);
    return at < 0 || current.indexOf(after, at + 1) >= 0 ? undefined : current.slice(0, at) + before + current.slice(at + after.length);
}

function rememberEdit(args: JsonObject, deps: RouterDependencies, session: EditedSession): void {
    const root = deps.engine.getProjectRoot();
    const file = safePath(root, text(args.file));
    if (!deps.sandbox.detectLanguage(file)) return;
    const rel = path.relative(root, file).replace(/\\/g, "/");
    const now = currentText(file);
    if (now === null) return;
    let before: string | null | undefined = text(args.before);
    const preview = session.previews.get(rel);
    session.previews.delete(rel);
    if (text(args.kind) === "create") before = null;
    else if (before === "" || before === "null") before = preview !== undefined ? preview : takenBack(now, args);
    // Without the earlier text nothing tells an old error from a new one: that edit is left to the agent's own checks.
    if (before === undefined) return;
    if (!session.first.has(rel)) session.first.set(rel, before);
    if (!session.pending.has(rel)) session.pending.set(rel, before);
}

/**
 * What an edit may never add, even when it compiles: each new `any` (with a double cast through a top type and a JSDoc
 * `any`, as batch_edit counts them; Python's `Any`) and each lint or type-check suppression. Only new ones: the earlier
 * text is the baseline. An `any` is named by the text of its line, so it stays the same one when lines above it move.
 */
async function lazinessIn(deps: RouterDependencies, file: string, rel: string, language: string,
    before: string | null, now: string): Promise<NrekiStructuredError[]> {
    const found: NrekiStructuredError[] = [];
    const lines = now.split(/\r?\n/);
    for (const label of await addedSuppressions(deps.sandbox, file, rel, language, before, now)) {
        const directive = label.replace(/ \(x\d+\)$/, "");
        const at = lines.findIndex(l => l.includes(directive)) + 1 || 1;
        found.push({ file: rel, line: at, column: 1, code: "suppression",
            message: `${label} switches a check off: remove it and fix what it hid. \`${(lines[at - 1] ?? "").trim()}\`` });
    }
    const seen = new Map<string, number>();
    for (const any of await findNewAnys(file, before, now, deps.sandbox, { relPath: rel })) {
        const n = (seen.get(any.lineText) ?? 0) + 1;
        seen.set(any.lineText, n);
        const advice = explicitAnyMessage(rel, any).replace(/^NREKI: | \([^()]*:\d+:\d+\)/g, "");
        const code = any.kind === "unsafe-unknown" ? "unsafe unknown" : "any";
        found.push({ file: rel, line: any.line, column: any.column, code, message: `\`${any.lineText}\`${n > 1 ? ` (${n})` : ""}: ${advice}` });
    }
    return found;
}

interface Review {
    /** Type and syntax errors, and what is never allowed even when it compiles: a new `any`, a suppression, a weakened type. */
    errors: NrekiStructuredError[];
    /** Files whose types were checked, and the importers checked with them. */
    checked: string[];
    importers: number;
    /** Files of a typed language the checker could not cover: edited ones, and importers of a changed API. */
    unchecked: string[];
    /** The compiler did not start. Syntax and forbidden changes are still checked. */
    unavailable: string[];
    /** Whether a tsconfig that was not asked can find something: the one of another package that uses them, or of any package of TypeScript 5. */
    ofOthers: boolean;
    /** Files beyond the importers can break: a re-export, an inferred type, a global, a file that entered the program. */
    reachesFurther: boolean;
}

/**
 * Whether the compiler has every file of the project at once. Over 1,000 files it only reads the ones it is asked for, and
 * a review of "the whole program" would look at the edited ones alone: the errors of who imports them went for fixed.
 */
const holdsAll = (deps: RouterDependencies): boolean => deps.nrekiMode !== "hologram";

const NO_OTHERS: OtherConfigImpact = { configs: [], importers: [], users: [], ofUsers: [], unsearched: [] };

/** New errors of `edits` (project-relative file, its earlier text) as they are on disk now; `everywhere`: in any file of the program, if it holds all. */
async function reviewEdits(deps: RouterDependencies, edits: ReadonlyArray<readonly [string, string | null]>, everywhere = false): Promise<Review> {
    const whole = everywhere && holdsAll(deps);
    const root = deps.engine.getProjectRoot();
    const review: Review = { errors: [], checked: [], importers: 0, unchecked: [], unavailable: [], ofOthers: false, reachesFurther: false };
    const typed: Array<{ targetFile: string; before: string | null }> = [];
    const kernel = await ensureKernelBooted(deps) ? deps.kernel : undefined;
    const startupFailed = !kernel && deps.nrekiMode && deps.nrekiMode !== "syntax";
    if (startupFailed) warmups.set(deps, "attempted");
    for (const [rel, before] of edits) {
        const file = path.resolve(root, rel);
        const now = currentText(file);
        // A full revert is also a payment. Only ask again for unchanged files
        // when there is a contract to compare with the restored one.
        if (now === null || (now === before && !deps.chronos?.hasTypeDebt(file))) continue;
        const language = deps.sandbox.detectLanguage(file);
        if (!language) continue;
        if (startupFailed && /\.(?:[cm]?[jt]sx?|pyi?|go)$/i.test(rel)) review.unavailable.push(rel);
        const syntax = await deps.sandbox.validateCode(now, language, before ?? undefined);
        if (!syntax.valid) {
            review.errors.push(...syntax.errors.slice(0, 3).map(e => ({ file: rel, line: e.line, column: e.column, code: "syntax", message: errorText(e) })));
            if (!startupFailed) continue;
        }
        review.errors.push(...await lazinessIn(deps, file, rel, language, before, now));
        const coverage = kernel ? kernel.getSemanticCoverage(file, { treatAsExisting: before === null }) : { backend: null };
        if (coverage.backend === null) {
            // Flow is intentionally syntax-only even in a mixed JS project.
            if (kernel && /\.(?:[cm]?[jt]sx?|pyi?|go)$/i.test(rel)
                && !(/\.[cm]?jsx?$/i.test(rel) && isFlowSource(now))) review.unchecked.push(rel);
            continue;
        }
        if (coverage.outsideProgram) {
            review.unchecked.push(rel);
            continue;
        }
        typed.push({ targetFile: file, before });
        review.checked.push(rel);
    }
    if (!kernel || typed.length === 0) return review;

    // Most edits change a body. Only a changed API can break an importer, and checking 15 React pages takes 2 s more.
    // A language server does not compare the API: its importers go in from the start.
    const servers = typed.some(e => kernel.getSemanticCoverage(e.targetFile).backend === "lsp");
    let result = servers ? null : await kernel.reviewAppliedEdits(typed, [], whole);
    // A new file can break one too: the test that was written before it, and waits for it.
    const isSame = result?.exportedApiUnchanged === true || result?.exportedApiAdditive === true;
    const changed = isSame ? review.checked.filter((_rel, i) => typed[i]?.before === null) : review.checked;
    const importers = new Set<string>();
    let covered: string[] = [];
    // Who uses them by the name of their package, or through others, and the tsconfigs that forbid more than this program.
    const others = servers || changed.length === 0 ? NO_OTHERS : await kernel.findOtherConfigImpact(changed) ?? { ...NO_OTHERS, unsearched: ["."] };
    if (!result || (!whole && changed.length > 0)) {
        await deps.engine.initialize();
        for (const rel of changed) for (const importer of await deps.engine.findDependents(rel)) importers.add(importer);
        for (const importer of await kernel.findTypeScriptImporters(changed) ?? []) importers.add(importer);
        covered = [...importers].filter(importer => {
            const c = kernel.getSemanticCoverage(importer);
            return c.backend !== null && !c.outsideProgram;
        });
        const suspects = servers ? covered : await kernel.filesWithErrors(covered, review.checked);
        if (suspects.length > 0) result = await kernel.reviewAppliedEdits(typed, suspects);
        review.unchecked.push(...[...importers].filter(importer => !covered.includes(importer))
            .map(importer => path.relative(root, path.resolve(root, importer)).replace(/\\/g, "/")));
    } else if (changed.length > 0) {
        // The whole project was checked with its own tsconfig. That of a package can forbid more.
        const suspects = await kernel.wrongInTheirPackage(others.users, review.checked);
        const { structured = [] } = suspects.length > 0 ? await kernel.reviewAppliedEdits(typed, suspects) : {};
        const isSaid = (e: NrekiStructuredError): boolean => result?.structured?.some(one => keyOf(one) === keyOf(e) && one.line === e.line) === true;
        result = { ...result, structured: [...result.structured ?? [], ...structured.filter(e => !isSaid(e))] };
    }
    result ??= await kernel.reviewAppliedEdits(typed);
    // Only native writes can leave a weakened contract on disk. A preview or a
    // rejected MCP edit never reaches this point. Match whole exports only:
    // a member description or "(new export)" is not a restorable type.
    if (deps.chronos && result.postContracts) {
        for (const [file, contracts] of result.postContracts) {
            const weakened = (result.regressions ?? []).filter(r =>
                r.filePath === file && r.oldType !== r.newType && !/^\(new (file|export)\)$/.test(r.oldType)
                && contracts.get(r.symbol) === r.newType);
            deps.chronos.assessDebtPayments(file, result.postTypes?.get(file) ?? contracts);
            deps.chronos.recordRegressions(file, weakened);
        }
    }
    review.importers = covered.length;
    review.ofOthers = !kernel.isAllAsked(review.checked, [...others.configs, ...others.ofUsers, ...others.unsearched]);
    // Those of its package were checked with it, when no tsconfig is above them.
    review.unchecked.push(...others.importers.filter(file => !importers.has(file) && !kernel.isOfTheirPackage(file, review.checked)));
    review.errors.push(...(result.structured ?? []).map(e => ({ ...e, file: path.relative(root, path.resolve(root, e.file)).replace(/\\/g, "/") })));
    // A weakened exported type is refused by batch_edit (TTRD): here it is an error too.
    const anyIn = new Set(review.errors.filter(e => e.code === "any" || e.code === "unsafe unknown").map(e => e.file));
    for (const r of result.regressions ?? []) {
        if (anyIn.has(path.relative(root, path.resolve(root, r.filePath)).replace(/\\/g, "/"))) continue; // said with its line above
        review.errors.push({ file: path.relative(root, path.resolve(root, r.filePath)).replace(/\\/g, "/"), line: 1, column: 1, code: "weaker type",
            message: `${r.symbol}: ${r.oldType} -> ${r.newType}. Keep the stricter type and fix its callers instead.` });
    }
    const offline = result.degradedLanguages ?? [];
    if (offline.length > 0) {
        review.unchecked.push(...review.checked.filter(rel => {
            const c = kernel.getSemanticCoverage(path.resolve(root, rel));
            return c.backend === "lsp" && offline.includes(c.languageId ?? "");
        }));
        review.checked = review.checked.filter(rel => !review.unchecked.includes(rel));
    }
    review.reachesFurther = !whole && !servers && (result.declaresGlobals === true || result.programChanged === true || importers.size > 0);
    return review;
}

/** An error is the same one after its line moved. A weakened symbol is, whatever its type was before. */
const keyOf = (e: NrekiStructuredError): string =>
    `${e.file}\n${e.code}\n${e.code === "weaker type" ? e.message.split(":")[0] : e.message}`;

function errorLines(errors: readonly NrekiStructuredError[]): string {
    const line = (e: NrekiStructuredError) => {
        const message = e.message.replace(/\s+/g, " ");
        return `  ${e.file}:${e.line}:${e.column} ${e.code} ${message.length > MESSAGE_CHARS ? `${message.slice(0, MESSAGE_CHARS)}…` : message}`;
    };
    const rest = errors.length - ERRORS_SHOWN;
    const where = [...new Set(errors.slice(ERRORS_SHOWN).map(e => e.file))];
    return errors.slice(0, ERRORS_SHOWN).map(line).join("\n") +
        (rest > 0 ? `\n  +${rest} more in ${where.slice(0, 6).join(", ")}${where.length > 6 ? ", …" : ""}` : "");
}

const names = (files: readonly string[]): string =>
    files.slice(0, 3).map(f => path.posix.basename(f)).join(", ") + (files.length > 3 ? ` +${files.length - 3}` : "");

const warmups = new WeakMap<RouterDependencies, "scheduled" | "attempted">();
/**
 * The compiler takes 2 to 5 s to start, and it used to start on the first edit, which waited for it. It starts after the
 * first tools of the session instead: the model is writing its next message by then. Not over 1,000 files, where it reads
 * on demand.
 */
function warmUp(deps: RouterDependencies): void {
    if (warmups.has(deps) || !deps.kernel || deps.kernel.isBooted() || (deps.nrekiMode !== "file" && deps.nrekiMode !== "project")) return;
    warmups.set(deps, "scheduled");
    setTimeout(() => {
        if (warmups.get(deps) !== "scheduled") return;
        warmups.set(deps, "attempted");
        void ensureKernelBooted(deps);
    }, 200).unref();
}

function rememberStartupFailure(session: EditedSession, review: Review): void {
    session.deferred = review.unavailable.length > 0;
    session.startupNotice = session.deferred
        ? `NREKI could not check the types of ${review.unavailable.join(", ")}. The compiler did not start. Run the project's type checker.`
        : undefined;
}

async function reviewBatch(deps: RouterDependencies, session: EditedSession): Promise<string> {
    session.previews.clear();
    if (session.pending.size === 0) {
        warmUp(deps);
        return "";
    }
    // Never discard an early file in a large batch. While errors remain open we compare
    // every edited file to its first version, including fixes made in later messages.
    const hadOpen = session.open.size > 0;
    const pending = session.pending;
    const edits = [...(hadOpen || session.deferred ? session.first : pending)];
    session.pending = new Map();
    let review: Review;
    try {
        review = await reviewEdits(deps, edits, hadOpen && session.whole);
    } catch (error) {
        // A failed checker must leave the original baselines for the next batch or Stop.
        for (const [rel, before] of pending) session.pending.set(rel, before);
        throw error;
    }
    rememberStartupFailure(session, review);
    const found = new Map(review.errors.map(e => [keyOf(e), e]));
    const fresh = [...found].filter(([key]) => !session.open.has(key)).map(([, e]) => e);
    session.open = found;
    session.whole ||= review.reachesFurther && holdsAll(deps);
    if (deps.editChecks) {
        deps.editChecks.reviewed = (deps.editChecks.reviewed ?? 0) + 1;
        if (fresh.length > 0) deps.editChecks.reviewedWithErrors = (deps.editChecks.reviewedWithErrors ?? 0) + 1;
    }
    const lines: string[] = [];
    if (fresh.length > 0) {
        const checked = review.checked.length > 0 ? "type-checked" : "checked the syntax of";
        lines.push(`NREKI ${checked} the edit: ${fresh.length} new error(s).\n${errorLines(fresh)}`);
        if (fresh.some(e => NEVER.has(e.code))) lines.push(NEVER_RULE);
    } else if (found.size === 0 && review.checked.length > 0 && (hadOpen || !session.explained)) {
        const scope = names(review.checked) + (review.importers > 0 ? ` and ${review.importers} file(s) that import them` : "");
        lines.push(hadOpen ? `NREKI: the errors it reported are fixed (${scope} type-check).`
            : `NREKI type-checked the edit in memory (${scope}): no new errors.`);
        // Said once. In the first trial the agent made six requests trying to run a tsc it did not need.
        // tsc cannot be skipped for part of a change: the advice only when nothing it was given went unchecked, or was
        // checked without the rules of its own package.
        if (!session.explained) lines.push("It does this after every Edit or Write and only speaks when one breaks something" +
            (!holdsAll(deps) ? ". With over 1,000 files it looks no further than who imports the edited ones: if you change what a file exports, run tsc once at the end."
                : review.unchecked.length === 0 && !review.ofOthers ? ", so do not run tsc for them." : "."));
        session.explained = true;
    } else if (found.size === 0 && hadOpen) {
        lines.push("NREKI: the errors it reported are fixed.");
    }
    if (session.startupNotice) lines.push(session.startupNotice);
    // JavaScript outside every config is intentionally syntax-only. This applies to importers too. Asking all the configs
    // takes 0.2 s in a project with many folders: once per file, whatever they say.
    let selected: ((file: string) => boolean) | undefined;
    const unasked = review.unchecked.filter(rel => !session.askedUnchecked.has(rel));
    for (const rel of unasked) session.askedUnchecked.add(rel);
    const unsaid = unasked.filter(rel => {
        if (/\.[cm]?jsx?$/i.test(rel) === false) return true;
        const root = deps.engine.getProjectRoot();
        selected ??= new OtherConfigScanner(root).projectSelection();
        return selected(path.resolve(root, rel));
    });
    if (unsaid.length > 0) {
        lines.push(`NREKI did not check the types of ${names(unsaid)}: files outside this project's root tsconfig (a package or the tests with their own), ` +
            "or without an active checker, need your own check.");
    }
    return lines.join("\n").replace(/\nIt does this/, " It does this").slice(0, CONTEXT_MAX_CHARS);
}

/** What no edit may leave, even when it compiles. */
const NEVER = new Set(["any", "unsafe unknown", "suppression", "weaker type"]);
const NEVER_RULE = "Write the real types: no `any`, no cast through `unknown`, no suppression, no weaker type. " +
    "Narrow `unknown` with a type guard, declare the interface, or fix the type where it comes from. The turn does not end while these stay.";

/** A turn that ends with nothing open, or that the user is told about, leaves the next one free to hold again. */
function endTurn(session: EditedSession): HookOutput {
    session.heldFor = "";
    session.holds = 0;
    session.turnHolds = 0;
    return {};
}

/**
 * The turn does not end while the session's edits leave an error: it is held again whenever the errors change, so an
 * agent that is fixing them goes on. The same errors, unchanged, are held HOLDS_SAME times, and a turn HOLDS_TURN times;
 * then the user is told what stays, rather than the agent trying forever.
 */
async function reviewAtStop(deps: RouterDependencies, session: EditedSession): Promise<HookOutput> {
    session.previews.clear();
    // PostToolBatch may be absent, or it may have failed. Check pending edits here too.
    const recheck = session.deferred ? deps.kernel?.isBooted() : session.whole || session.open.size > 0;
    if (session.pending.size > 0 || recheck) {
        const whole = session.whole || session.pending.size > 0 || session.deferred;
        const review = await reviewEdits(deps, [...session.first], whole);
        rememberStartupFailure(session, review);
        session.pending.clear();
        session.open = new Map(review.errors.map(e => [keyOf(e), e]));
        // Repeated Stops must see the same transitive error until a real fix lands.
        session.whole = whole && session.open.size > 0;
    }
    const notice = session.startupNotice;
    session.startupNotice = undefined;
    const set = [...session.open.keys()].sort().join("\n\n");
    if (set === "") {
        endTurn(session);
        return notice ? { systemMessage: notice } : {};
    }
    session.holds = set === session.heldFor ? session.holds + 1 : 1;
    session.heldFor = set;
    session.turnHolds++;
    const errors = [...session.open.values()];
    const left = `${errors.length} error(s)`;
    if (session.holds > HOLDS_SAME || session.turnHolds > HOLDS_TURN) {
        const tries = session.turnHolds - 1;
        endTurn(session);
        return { systemMessage: `NREKI: the agent's edits still leave ${left} after ${tries} tries to fix them.\n${errorLines(errors)}${notice ? "\n" + notice : ""}` };
    }
    return { decision: "block", reason: `NREKI: your edits leave ${left}.\n${errorLines(errors)}\nFix them before you finish. ${NEVER_RULE}`,
        ...(notice && { systemMessage: notice }) };
}

/**
 * All native edits are checked on their final content. MultiEdit applies changes sequentially.
 * If the host cannot supply the array, ask for an inspectable edit instead of passing it blindly.
 */
async function refuseLazyEdit(args: JsonObject, deps: RouterDependencies): Promise<HookOutput> {
    const target = text(args.file);
    if (!target) return {};
    const root = deps.engine.getProjectRoot();
    const file = safePath(root, target);
    const language = deps.sandbox.detectLanguage(file);
    if (!language) return {};
    const tool = text(args.tool) || (Array.isArray(args.edits) || text(args.edits) ? "MultiEdit"
        : text(args.old) || text(args.new) ? "Edit" : "Write");
    if (tool !== "Edit" && tool !== "Write" && tool !== "MultiEdit") return {};
    const deny = (reason: string): HookOutput => ({
        hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason.slice(0, CONTEXT_MAX_CHARS) },
    });
    const before = currentText(file);
    if (before === null && fs.existsSync(file)) {
        return deny("NREKI could not read the source before this edit (4 MiB limit). Use nreki_code batch_edit.");
    }
    let after: string | null;
    try {
        let edits = args.edits;
        if (tool === "MultiEdit" && typeof edits === "string") edits = JSON.parse(edits);
        after = nativeEditContent({ tool_name: tool, tool_input: {
            file_path: file, old_string: text(args.old), new_string: text(args.new), edits,
            replace_all: args.all === true || args.all === "true", content: text(args.content),
        } }, before);
    } catch {
        if (tool === "MultiEdit") return deny("NREKI could not verify the MultiEdit entries. Use nreki_code batch_edit or individual Edit calls.");
        return {}; // Claude Code refuses a non-matching old_string itself.
    }
    if (after === null || after === before) return {};
    if (Buffer.byteLength(after) > SOURCE_MAX_BYTES) {
        return deny("NREKI cannot verify this source after writing it (4 MiB limit). Use nreki_code batch_edit.");
    }
    const rel = path.relative(root, file).replace(/\\/g, "/");
    const found = await lazinessIn(deps, file, rel, language, before, after);
    if (found.length === 0) {
        // Write and MultiEdit may have no originalFile in their result, and a deletion cannot be undone from new_string.
        const session = sessionFor(deps, text(args.session) || "session");
        session.previews.set(rel, before);
        return {};
    }
    const reason = `NREKI refused this ${tool}: it adds what no edit may add.\n${errorLines(found)}\n${NEVER_RULE.replace(/ The turn.*$/, "")} Send it again without them.`;
    return deny(reason);
}

/** Shell commands that write a source file: they would skip every check above. */
const SHELL_WRITES: readonly RegExp[] = [
    new RegExp(String.raw`\b(?:sed|perl)(?:\.exe)?\b[^|;&\n]*\s-(?:[a-zA-Z]*i|-in-place)\b[^|;&\n]*` + SOURCE),
    new RegExp(String.raw`(?:^|[^<>&|0-9])>>?\s*["']?[^\s"'|;&<>]+` + SOURCE),
    new RegExp(String.raw`\btee\b(?:\s+-a)?\s+["']?[^\s"'|;&<>]+` + SOURCE),
    new RegExp(String.raw`\b(?:Set-Content|Add-Content|Out-File|WriteAllText|AppendAllText|WriteAllLines|AppendAllLines)\b[^|;\n]*` + SOURCE, "i"),
    /\bgit\s+apply\b(?![^|;&\n]*--(?:check|stat|numstat|summary))/,
    /(?:^|[\s;&|(])patch\s+(?:-\S+\s+)*-p\d/,
];
/** An interpreter that runs inline code; not the `py` of `fix.py`. */
const INTERPRETER = String.raw`(?<![\w.-])(?:python(?:3(?:\.\d+)?)?|py|node|deno|bun|ruby)(?:\.exe)?\b`;
/** An inline script: code after `-c`/`-e`/`--eval`, in a heredoc, or piped in (PowerShell `@'…'@ | node -`). */
const SCRIPT_RUN = new RegExp(INTERPRETER + String.raw`[^\n]*?(?:\s(?:-[ce]|--eval)\s|\s-\s*<<|<<-?\s*['"]?\w+)|\|\s*` + INTERPRETER
    + String.raw`(?![^\n|;&]*\s-m\s)(?:\s+-[-\w]+(?:[= ][\w.]+)?)*(?:\s+-)?\s*(?:$|[\n;&|)])`);
/**
 * A file write in a script. The file may be a call (`open(os.path.join(d, 'a.ts'), 'w')`), and the mode may be quoted
 * as \"w\", `"w`" or ""w"" inside another shell's quotes.
 */
const SCRIPT_WRITE = /\bopen\s*\((?:[^()]|\((?:[^()]|\([^()]*\))*\))*,\s*(?:mode\s*=\s*)?(?:\\|`)?['"]{1,2}(?:[wax+]|r[b]?\+)|\.write_text\s*\(|\.write_bytes\s*\(|\b(?:(?:write|append)File(?:Sync)?|createWriteStream)\s*\(|\bFile\.write\s*\(/;
/** Ways a script changes files besides the writes it is judged by, or runs other code: a script with any is judged as before. */
const OTHER_EFFECTS = new RegExp([
    String.raw`\b(?:shutil|subprocess|child_process|fileinput|tempfile|FileIO|FileUtils|importlib|runpy)\b`,
    String.raw`\bos\s*\.\s*(?:renames?|replace|link|symlink|system|popen|exec\w*|spawn\w*)\b`,
    String.raw`(?<![\w$.])(?:exec|eval|compile|__import__|globals|system)\s*\(`,
    String.raw`\b(?:rename|copyFile|cp|symlink|link|outputFile|writeTextFile)(?:Sync)?\s*\(|\.(?:rename|symlink_to|hardlink_to)\s*\(`,
    String.raw`\bnew\s+Function\b|\bvm\s*\.\s*run|\bDeno\s*\.\s*(?:run|Command)\b|\bBun\s*\.\s*(?:write|spawn)|\bIO\s*\.\s*(?:binwrite|write)\b|\$\s*\u0000`,
].join("|"));
/** One literal that names a source file or a glob of them: no space, a source extension at its end. */
const SOURCE_PATH = new RegExp(String.raw`^[^\s'"\`|;&<>]*` + SOURCE + "$");
/** One literal that is a full path, of a file or a folder. */
const FULL_PATH = /^(?:[A-Za-z]:[\\/]|\/)[^\s'"`|;&<>]*$/;
/** Imports, and calls that only read the file they name, in a script's code (see scriptCode). */
const READ_CALLS = /\b(?:import|require|(?:read\w*|exists|stat)(?:Sync)?)\s*\((?:[^()]|\([^()]*\))*\)|\b(?:from|import)\s*\u0000\d+\u0000|\bopen\s*\(\s*\u0000\d+\u0000\s*(?:,\s*(?:encoding|errors|newline)\s*=\s*[^(),]*)*\)/g;
/** A document or data file, which none of NREKI's checks read: what a notes or report script writes. */
const DOC_NAME = /\.(?:md|markdown|txt|rst|adoc|json|jsonc|jsonl|ndjson|csv|tsv|html?|css|scss|xml|svg|ya?ml|toml|ini|cfg|conf|log|diff|patch|lock|tex|bib|srt|vtt)$/i;
/** Calls whose value is the file their last argument names: Path(d, 'a.md'), path.join(d, 'a.md'), p.with_suffix('.md'). */
const PATH_CALL = /(?:^|\.)(?:Path|PurePath|PosixPath|WindowsPath|join|joinpath|resolve|abspath|normpath|realpath|expanduser|with_name|with_suffix)$/;
/** Where a literal stood in a script's code (see scriptCode). */
const LITERAL_MARK = /\u0000(\d+)\u0000/g;

/** An inline script's code without comments, each string literal replaced by \0<index>\0, the literals' text, and its language. */
interface ScriptCode { skeleton: string; literals: string[]; unterminated: boolean; js: boolean }

/** A piece of code a command runs inline: in JavaScript or not, and shell code when no interpreter runs it (`bash -c`). */
interface ScriptBody { code: string; js: boolean; shell: boolean }

/**
 * The code a command runs inline (a heredoc or PowerShell here-string fed to an interpreter, a `-c`/`-e`/`--eval`
 * argument); the command without any of it (`rest`); and the command without what interpreters run (`shell`), which
 * is all the shell itself reads. With no inline code found, the whole command is the code.
 */
function scriptBodies(command: string): { bodies: ScriptBody[]; rest: string; shell: string } {
    const bodies: ScriptBody[] = [];
    let rest = command, shell = command;
    const blank = (text: string, from: number, to: number): string => text.slice(0, from) + " ".repeat(to - from) + text.slice(to);
    const add = (code: string, from: number, to: number, runner: string | undefined): void => {
        rest = blank(rest, from, to);
        if (runner !== undefined) shell = blank(shell, from, to);
        bodies.push({ code, js: runner !== undefined && /^(?:node|deno|bun)/.test(runner), shell: runner === undefined });
    };
    const runnerIn = (text: string): string | undefined => [...text.matchAll(new RegExp(INTERPRETER, "g"))].pop()?.[0];
    for (const m of command.matchAll(/<<-?[ \t]*(['"]?)([\w-]+)\1[^\n]*\n([\s\S]*?)\n[ \t]*\2[ \t]*(?:\n|$)/g)) {
        const start = m.index + m[0].indexOf("\n") + 1;
        // A heredoc is code when its line feeds it to an interpreter; `cat > notes.md <<EOF` writes text.
        const runner = runnerIn(command.slice(command.lastIndexOf("\n", m.index) + 1, start));
        if (runner !== undefined) add(m[3], start, start + m[3].length, runner);
        else rest = blank(rest, start, start + m[3].length);
    }
    for (const m of command.matchAll(/@(['"])\r?\n([\s\S]*?)\r?\n\1@/g)) {
        const start = m.index + m[0].indexOf("\n") + 1;
        const runner = new RegExp(String.raw`^[ \t]*\|[ \t]*(` + INTERPRETER + ")").exec(command.slice(m.index + m[0].length))?.[1];
        if (runner !== undefined) add(m[2], start, start + m[2].length, runner);
        else rest = blank(rest, start, start + m[2].length);
    }
    for (const m of command.matchAll(/\s(?:-[ce]|--eval)\s+(?:"((?:\\[\s\S]|[^"\\])*)"|'([^']*)')/g)) {
        const raw = m[1] !== undefined ? m[1] : m[2];
        const end = m.index + m[0].length - 1;
        const code = m[1] !== undefined ? m[1].replace(/\\(["\\$`])/g, "$1") : raw;
        // The program the flag belongs to: `python3 -X utf8 -c`, not a `node` earlier on the line before `bash -c`.
        const runner = new RegExp("(" + INTERPRETER + String.raw`)(?:\s+-[-\w]+(?:[= ][\w.]+)?)*$`).exec(command.slice(0, m.index))?.[1];
        add(code, end - raw.length, end, runner);
    }
    if (bodies.length > 0) return { bodies, rest, shell };
    const js = /\b(?:node|deno|bun)(?:\.exe)?\b/.test(command) && !/\b(?:python(?:3(?:\.\d+)?)?|py|ruby)(?:\.exe)?\b/.test(command);
    return { bodies: [{ code: rest, js, shell: true }], rest: "", shell };
}

/**
 * Python, JavaScript, Ruby and shell quoting: '…', "…", `…`, '''…''' and """…""". Comments are dropped: `//` and block
 * comments in JavaScript, `#` ones otherwise (in Python `//` divides: `n // 2; open('a.py', 'w')` is code). A quote left
 * open means the code was not read the way it runs.
 */
function scriptCode(code: string, js: boolean): ScriptCode {
    const literals: string[] = [];
    let skeleton = "", unterminated = false;
    for (let i = 0; i < code.length;) {
        const c = code[i];
        if (js && c === "/" && code[i + 1] === "*") {
            const end = code.indexOf("*/", i + 2);
            i = end < 0 ? code.length : end + 2;
        } else if (js ? c === "/" && code[i + 1] === "/" : c === "#") {
            const end = code.indexOf("\n", i);
            i = end < 0 ? code.length : end;
        } else if (c === "'" || c === "\"" || c === "`") {
            const quote = c !== "`" && code.startsWith(c.repeat(3), i) ? c.repeat(3) : c;
            let j = i + quote.length;
            // A one-line quote ends at its line: an unclosed one never swallows the rest of the script.
            while (j < code.length && !code.startsWith(quote, j) && (quote.length === 3 || c === "`" || code[j] !== "\n")) {
                j += code[j] === "\\" ? 2 : 1;
            }
            const closed = code.startsWith(quote, j);
            if (!closed) unterminated = true;
            literals.push(code.slice(i + quote.length, Math.min(j, code.length)));
            skeleton += `\u0000${literals.length - 1}\u0000`;
            i = closed ? j + quote.length : j;
        } else {
            skeleton += c;
            i++;
        }
    }
    return { skeleton, literals, unterminated, js };
}

/** The top-level arguments of the call whose argument list starts at `start`, just after its "(". */
function callArgs(skeleton: string, start: number): string[] {
    const end = closingParen(skeleton, start);
    const args: string[] = [];
    let depth = 0, from = start;
    for (let i = start; i < end; i++) {
        const c = skeleton[i];
        if (c === "(" || c === "[" || c === "{") depth++;
        else if (c === ")" || c === "]" || c === "}") depth--;
        else if (c === "," && depth === 0) {
            args.push(skeleton.slice(from, i).trim());
            from = i + 1;
        }
    }
    args.push(skeleton.slice(from, end).trim());
    return args;
}

/** The index of the ")" that closes the argument list starting at `start`, or the end of the code. */
function closingParen(skeleton: string, start: number): number {
    let depth = 0;
    for (let i = start; i < skeleton.length; i++) {
        const c = skeleton[i];
        if (c === "(" || c === "[" || c === "{") depth++;
        else if (c === ")" || c === "]" || c === "}") {
            if (depth === 0) return i;
            depth--;
        }
    }
    return skeleton.length;
}

/** The expression a method is called on: `Path('a.ts')` in `Path('a.ts').write_text(…)`. */
function receiverBefore(skeleton: string, dot: number): string {
    let depth = 0, i = dot - 1;
    for (; i >= 0; i--) {
        const c = skeleton[i];
        if (c === ")" || c === "]") depth++;
        else if (c === "(" || c === "[") {
            if (depth === 0) break;
            depth--;
        } else if (depth === 0 && !/[\w$.\u0000]/.test(c)) break;
    }
    return skeleton.slice(i + 1, dot).trim();
}

/**
 * The target of each file write in a script: open(…, 'w'), Path(…).open('w'), writeFileSync(…), Path(…).write_text(…).
 * null stands for a write the code does not spell out: a mode in a variable, a call left open, Path.replace(…).
 */
function writeTargets(code: ScriptCode): Array<string | null> {
    const { skeleton } = code;
    const literal = (expr: string | undefined): string | null => {
        const m = /^[rbuf]{0,2}\u0000(\d+)\u0000$/i.exec(expr?.trim() ?? "");
        return m ? code.literals[Number(m[1])] : null;
    };
    const closed = (start: number): boolean => closingParen(skeleton, start) < skeleton.length;
    const targets: Array<string | null> = [];
    for (const m of skeleton.matchAll(/\bopen(?:Sync)?\s*\(/g)) {
        const start = m.index + m[0].length;
        if (!closed(start)) {
            targets.push(null);
            continue;
        }
        const args = callArgs(skeleton, start);
        const named = args.find(a => /^mode\s*=/.test(a));
        const mode = named !== undefined ? named.replace(/^mode\s*=\s*/, "") : args[1] !== undefined && !/^\w+\s*=/.test(args[1]) ? args[1] : undefined;
        const first = literal(args[0]);
        if (skeleton[m.index - 1] === "." && mode === undefined && first !== null && /^[rwxabtU+]{1,4}$/.test(first)) {
            // Path(…).open('w'): the mode comes first, and the file is what the method is called on.
            if (/[wax+]/.test(first)) targets.push(receiverBefore(skeleton, m.index - 1));
        } else if (mode !== undefined) {
            const text = literal(mode);
            if (text === null) targets.push(null);
            else if (/[wax+]/.test(text)) targets.push(args[0]);
        }
    }
    for (const m of skeleton.matchAll(/\b(?:(?:write|append)File(?:Sync)?|createWriteStream|File\.write)\s*\(/g)) {
        const start = m.index + m[0].length;
        targets.push(closed(start) ? callArgs(skeleton, start)[0] : null);
    }
    for (const m of skeleton.matchAll(/\.write_(?:text|bytes)\s*\(/g)) targets.push(receiverBefore(skeleton, m.index));
    // Path.replace(target) moves a file over another one; str.replace always takes two arguments.
    for (const m of skeleton.matchAll(/\.replace\s*\(/g)) {
        const start = m.index + m[0].length;
        if (!closed(start) || callArgs(skeleton, start).length < 2) targets.push(null);
    }
    return targets;
}

/** The index of the bracket that opens the one closing `expr`, or -1. */
function openingParen(expr: string): number {
    let depth = 0;
    for (let i = expr.length - 1; i >= 0; i--) {
        const c = expr[i];
        if (c === ")" || c === "]" || c === "}") depth++;
        else if (c === "(" || c === "[" || c === "{") {
            depth--;
            if (depth === 0) return i;
        }
    }
    return -1;
}

/** `expr` without what its brackets hold (`Path(a, b) / x` → `Path() / x`); null when they do not balance. */
function topLevel(expr: string): string | null {
    let depth = 0, out = "";
    for (const c of expr) {
        if (c === "(" || c === "[" || c === "{") {
            if (depth === 0) out += c;
            depth++;
        } else if (c === ")" || c === "]" || c === "}") {
            depth--;
            if (depth < 0) return null;
            if (depth === 0) out += c;
        } else if (depth === 0) out += c;
    }
    return depth === 0 ? out : null;
}

/**
 * Whether a write's target is a source file: true; false for a document or data file the script spells out; null when
 * it does not spell out one file (`argv[1] if … else 'a.md'`, a loop variable, a call it cannot follow).
 */
function targetIsSource(target: string | null, code: ScriptCode, depth = 0): boolean | null {
    if (target === null) return null;
    let expr = target.trim();
    const keepsName = /\.(?:resolve|absolute|expanduser)\s*\(\s*\)$/;
    for (let m = keepsName.exec(expr); m; m = keepsName.exec(expr)) expr = expr.slice(0, m.index).trim();
    if ([...expr.matchAll(LITERAL_MARK)].some(m => SOURCE_PATH.test(code.literals[Number(m[1])].trim()))) return true;
    const top = topLevel(expr);
    // A choice of values (`?:`, `??`, `or`, `if … else`) or any operator but + and / does not name one file.
    if (top === null || /[^\w$.\s\u0000+/()[\]{}]/.test(top) || /\b(?:if|else|or|and|not|in|is|lambda|await|yield|new|typeof)\b/.test(top)) return null;
    const literal = /(?:^|[\s+/])[rbuf]{0,2}\u0000(\d+)\u0000$/i.exec(expr);
    if (literal) {
        const name = code.literals[Number(literal[1])].trim();
        return SOURCE_NAME.test(name) ? true : DOC_NAME.test(name) ? false : null;
    }
    if (expr.endsWith(")")) {
        const open = openingParen(expr);
        const before = expr.slice(0, Math.max(open, 0)).trimEnd();
        const callee = /[\w$.]*$/.exec(before)?.[0] ?? "";
        const args = callArgs(expr, open + 1);
        // A path call is the file its last argument names; plain brackets hold one value.
        const follows = callee !== "" ? PATH_CALL.test(callee) : args.length === 1 && (before === "" || /[\s+/]$/.test(before));
        return open >= 0 && follows ? targetIsSource(args[args.length - 1], code, depth) : null;
    }
    const name = /(?:^|[\s+/])([A-Za-z_$][\w$]*)$/.exec(expr)?.[1];
    const values = name !== undefined && depth < 2 ? plainValues(name, code) : null;
    if (values === null) return null;
    let verdict: boolean | null = false;
    for (const value of values) {
        const v = targetIsSource(value, code, depth + 1);
        if (v === true) return true;
        if (v === null) verdict = null;
    }
    return verdict;
}

/**
 * The values a script gives `name`, when it gives them only by plain assignment (`p = 'notes.md'`, `const p = …`) and
 * uses the name only to reach that file: open(p), readFileSync(p), Path(p), p.read_text(), print(p). null for anything
 * else (a loop, a parameter, `as`, `+=`, a tuple, another use), where the name may hold a file the script does not spell out.
 */
function plainValues(name: string, code: ScriptCode): string[] | null {
    const n = name.replace(/\$/g, "\\$");
    const count = (source: string): number => [...code.skeleton.matchAll(new RegExp(source, "g"))].length;
    // In JavaScript `let p = 'a.md', s = …` declares two names.
    const values = [...code.skeleton.matchAll(new RegExp(String.raw`(?:^|[;\n{])[ \t]*(?:(?:const|let|var)\s+)?${n}[ \t]*=(?![=>])([^\n;]*)`, "g"))]
        .map(m => code.js ? callArgs(m[1], 0)[0] : m[1]);
    const uses = count(String.raw`\b(?:open(?:Sync)?|(?:read|write|append)File(?:Sync)?|create(?:Read|Write)Stream|exists(?:Sync)?|isfile|Path|File\.(?:read|write))\s*\(\s*${n}\s*[,)]`)
        + count(String.raw`(?<![\w$.])${n}\s*\.\s*(?:read_text|read_bytes|write_text|write_bytes|exists|is_file|open)\s*\(`)
        + count(String.raw`\b(?:print|console\.log)\s*\((?:[^()\n]*?,)?\s*${n}\s*[,)]`);
    return values.length > 0 && values.length + uses === count(String.raw`(?<![\w$.])${n}(?![\w$])`) ? values : null;
}

/**
 * Whether an inline script writes a source file. One whose every write goes to a document or data file it spells out
 * (`open('NOTES.md', 'w')`, `p = 'notes.md'`, `path.join(dir, 'report.json')`) does not, whatever its text says: notes
 * that mention `musica.js` are notes. Anything it cannot follow (a target it does not spell out, a loop, sys.argv, code
 * inside a string, a rename or a subprocess, another shell's quoting) is judged as before: a source file named anywhere
 * in the command counts.
 */
function scriptWritesSource(command: string): boolean {
    const asBefore = new RegExp(SOURCE).test(command);
    const { bodies, rest } = scriptBodies(command);
    // A write outside the code it found: a script in a form it cannot read. A source file the rest of the command
    // names (an argument, a test run) cannot reach a write whose file is spelled out, so it does not count here.
    if (SCRIPT_WRITE.test(rest)) return asBefore;
    let writes = 0;
    for (const body of bodies) {
        const code = scriptCode(body.code, body.js);
        if (code.unterminated || OTHER_EFFECTS.test(code.skeleton) || code.literals.some(t => SCRIPT_WRITE.test(t))) return asBefore;
        // Shell code (`bash -c '…'`, or a command whose script it could not find) passes its words to programs it runs.
        if (body.shell && new RegExp(SOURCE).test(code.skeleton)) return asBefore;
        for (const target of writeTargets(code)) {
            const verdict = targetIsSource(target, code);
            if (verdict !== false) return verdict ?? asBefore;
            writes++;
        }
    }
    return writes > 0 ? false : asBefore;
}

/** The files a script writes, when it spells out every one (`p = 'C:/notes/a.mjs'`, `open(p, 'w')`), and the paths it names. */
function scriptFiles(text: string, js: boolean): ScriptFiles {
    if (!SCRIPT_WRITE.test(text)) return { files: [], names: [] };
    const code = scriptCode(text, js);
    // What it imports or only reads is not edited.
    const used = code.skeleton.replace(READ_CALLS, " ");
    const names = [...used.matchAll(LITERAL_MARK)].map(m => code.literals[Number(m[1])].trim()).filter(t => SOURCE_PATH.test(t) || FULL_PATH.test(t));
    if (code.unterminated || OTHER_EFFECTS.test(code.skeleton)) return { files: null, names };
    const spelled = (expr: string | null, depth: number): Array<string | null> => {
        const literal = /^[rbu]{0,2}\u0000(\d+)\u0000$/i.exec(expr?.trim() ?? "");
        if (literal) {
            const name = code.literals[Number(literal[1])];
            return [name.includes("${") ? null : name];
        }
        const name = /^[A-Za-z_$][\w$]*$/.exec(expr?.trim() ?? "")?.[0];
        const values = name !== undefined && depth < 2 ? plainValues(name, code) : null;
        return values?.flatMap(v => spelled(v, depth + 1)) ?? [null];
    };
    const files = [...new Set(writeTargets(code))].flatMap(target => spelled(target, 0));
    return { files: files.length > 0 && files.every(f => f !== null) ? files.filter(f => !DOC_NAME.test(f)) : null, names };
}

/** Before a Bash or PowerShell command: refuse one that writes a source file of the project, which Edit, Write and batch_edit check. */
function refuseShellWrite(args: JsonObject, root: string): HookOutput {
    const command = text(args.command);
    // A quoted search for 'git apply' is data. The same is true of separators in a sed expression, spaces in a quoted
    // path and `r=>r.ts` in the code an interpreter runs, which the shell never reads. Script bodies are judged apart.
    const shellText = new RegExp(INTERPRETER).test(command) ? scriptBodies(command).shell : command;
    // The `"@` that ends a text of several lines in PowerShell opens no quote.
    const words = shellText.replace(/^["']@(?![\w/"'])|'[^'\n]*'|"(?:\\[^\n]|[^"\\\n])*"/gm, quoted => quoted.replace(/[ |;&<>\t]/g, "_"));
    const nested = /\b(?:bash|zsh|sh|pwsh|powershell)(?:\.exe)?\s+(?:-\w+\s+)*-(?:[il]*c|command)\s/i.test(command);
    const inScript = (SCRIPT_RUN.test(words) || (nested && SCRIPT_RUN.test(command))) && SCRIPT_WRITE.test(command) && scriptWritesSource(command);
    // Where each write was seen: its command and the file.
    const places = SHELL_WRITES.flatMap(re => [...words.matchAll(new RegExp(re, `g${re.flags}`))]
        .flatMap(m => [m.index + m[0].search(/[\w>]/), m.index + m[0].length - 1]))
        .concat(inScript ? [...command.matchAll(new RegExp(SCRIPT_WRITE, "g"))].map(m => m.index) : []);
    if (nested ? places.length === 0 && !SHELL_WRITES.some(re => re.test(command))
        : places.length === 0 || writesOutside(command, places, root, scriptFiles)) return {};
    return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason:
        "NREKI refused this command: it writes a source file from the shell, which skips the checks for `any`, suppressions and types. " +
        "Use Edit or Write (several in one message are checked together) or nreki_code batch_edit. " +
        "Files outside the project go through when the command, and any script that it writes and runs, gives their full paths." } };
}

/** One hook event. The answer is the JSON Claude Code reads from a hook; `{}`: nothing to say. Never throws. */
export async function handleHostHook(args: JsonObject, deps: RouterDependencies): Promise<HookOutput> {
    const id = text(args.session) || "session";
    try {
        switch (args.event) {
            case "edited":
                rememberEdit(args, deps, sessionFor(deps, id));
                return {};
            case "batch": {
                const additionalContext = await reviewBatch(deps, sessionFor(deps, id));
                return additionalContext ? { hookSpecificOutput: { hookEventName: "PostToolBatch", additionalContext } } : {};
            }
            case "pre":
                return await refuseLazyEdit(args, deps);
            case "shell":
                return refuseShellWrite(args, deps.engine.getProjectRoot());
            case "stop":
                // stop_hook_active is not a reason to let errors through: reviewAtStop bounds the holds itself.
                return await reviewAtStop(deps, sessionFor(deps, id));
            case "compacted": {
                await deps.engine.initialize();
                const memory = sessionMemory(deps, { planMaxChars: 5_000 }).text.trim();
                if (!memory) return {};
                // The heartbeat counts from here: it would give the same notes again a moment later.
                deps.engine.setMetadata("nreki_plan_last_drift", String(deps.engine.getUsageStats().total_output));
                return { hookSpecificOutput: { hookEventName: "SessionStart",
                    additionalContext: `What you asked NREKI to keep across compactions:\n${memory}`.slice(0, CONTEXT_MAX_CHARS) } };
            }
            default:
                return {};
        }
    } catch (err) {
        logger.warn(`Hook ${String(args.event)} skipped: ${messageOf(err)}`);
        // The host has already written the files. Silence would be taken as a
        // successful review. Keep the technical exception in the log.
        const notice = "NREKI could not check the native edits. Run the project's type checker before finishing.";
        if (args.event === "batch") {
            return { hookSpecificOutput: { hookEventName: "PostToolBatch", additionalContext: notice } };
        }
        if (args.event === "stop") return { systemMessage: notice };
        return {};
    }
}
