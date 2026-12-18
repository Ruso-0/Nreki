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
 *   PreToolUse (Bash, PowerShell)         `shell`      refuse a script that rewrites a source file: it would skip all this.
 *   PostToolUse (Edit, Write, MultiEdit)  `edited`     remember the file as it was before.
 *   PostToolBatch                         `batch`      check what those edits left on disk. Parallel edits are checked
 *                                                      once, together: the callers changed in the same message count.
 *   Stop                                  `stop`       errors the session's edits introduced and still leave hold the turn
 *                                                      until they are fixed. If an exported API changed, in the whole
 *                                                      program, as tsc would.
 *   SessionStart after a compaction       `compacted`  the plan, the notes and the pinned rules.
 *
 * A type error is not refused before the write: it can depend on the next edit of the same message (a signature and its
 * callers), so it is said after the batch and the agent fixes it with one more edit. An `any`, a weakened type and a
 * suppression are errors like a type error: the turn does not end while one stays.
 */
import fs from "fs";
import path from "path";
import type { RouterDependencies } from "../router.js";
import type { NrekiInterceptResult, NrekiStructuredError } from "../kernel/types.js";
import { ensureKernelBooted } from "../handlers/code/kernel-bridge.js";
import { explicitAnyMessage, findNewAnys } from "../utils/any-guard.js";
import { addedSuppressions, nativeEditContent } from "./native-edit-validator.js";
import { safePath } from "../utils/path-jail.js";
import { logger } from "../utils/logger.js";
import { sessionMemory } from "../session-memory.js";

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

type HookOutput = Record<string, unknown>;

interface EditedSession {
    /** Previews only become edits after the host confirms the write. Cleared at the next batch or Stop. */
    previews: Map<string, string | null>;
    /** Each natively edited file as it was before the session's first edit; null: the edit created it. */
    first: Map<string, string | null>;
    /** The same, since the last check. */
    pending: Map<string, string | null>;
    /** Errors already told to the agent and not fixed yet, by key. */
    open: Map<string, NrekiStructuredError>;
    /** The open errors Stop last held the turn for, and how many times in a row; holds in this turn. */
    heldFor: string;
    holds: number;
    turnHolds: number;
    /** The agent was told that silence means "checked, no new errors". */
    explained: boolean;
    /** Files the agent was told are not type-checked: CLAUDE.md says the others are, and silence would mean it. */
    saidUnchecked: Set<string>;
    /** An exported API changed: files that do not import the edited ones can break too. Stop checks the whole program. */
    whole: boolean;
}

const sessionsOf = new WeakMap<RouterDependencies, Map<string, EditedSession>>();

function sessionFor(deps: RouterDependencies, id: string): EditedSession {
    let sessions = sessionsOf.get(deps);
    if (!sessions) sessionsOf.set(deps, sessions = new Map());
    let session = sessions.get(id);
    if (!session) {
        session = { first: new Map(), previews: new Map(), pending: new Map(), open: new Map(), heldFor: "", holds: 0, turnHolds: 0, explained: false, saidUnchecked: new Set(), whole: false };
        sessions.set(id, session);
        if (sessions.size > SESSIONS_MAX) sessions.delete(sessions.keys().next().value!);
    }
    return session;
}

const text = (value: unknown): string => typeof value === "string" ? value : "";

/** Current text of a project file; null when it is gone or too large to check. */
function currentText(file: string): string | null {
    try {
        return fs.statSync(file).size > SOURCE_MAX_BYTES ? null : fs.readFileSync(file, "utf8");
    } catch { return null; }
}

/** The host left the earlier text out (it does for a large file): take this one edit back from the current text. */
function takenBack(current: string, args: Record<string, unknown>): string | undefined {
    const before = text(args.old), after = text(args.new);
    if (!after || before === after) return undefined;
    if (args.all === "true") return current.split(after).join(before);
    const at = current.indexOf(after);
    return at < 0 || current.indexOf(after, at + 1) >= 0 ? undefined : current.slice(0, at) + before + current.slice(at + after.length);
}

function rememberEdit(args: Record<string, unknown>, deps: RouterDependencies, session: EditedSession): void {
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
    /** Files beyond the importers can break: a re-export, an inferred type, a global, a file that entered the program. */
    reachesFurther: boolean;
}

/** New errors of `edits` (project-relative file, its earlier text) as they are on disk now; `whole`: in any file of the program. */
async function reviewEdits(deps: RouterDependencies, edits: ReadonlyArray<readonly [string, string | null]>, whole = false): Promise<Review> {
    const root = deps.engine.getProjectRoot();
    const review: Review = { errors: [], checked: [], importers: 0, unchecked: [], reachesFurther: false };
    const typed: Array<{ targetFile: string; before: string | null }> = [];
    const usable = !!deps.kernel && deps.nrekiMode !== "syntax" && await ensureKernelBooted(deps);
    for (const [rel, before] of edits) {
        const file = path.resolve(root, rel);
        const now = currentText(file);
        if (now === null || now === before) continue;
        const language = deps.sandbox.detectLanguage(file);
        if (!language) continue;
        const syntax = await deps.sandbox.validateCode(now, language, before ?? undefined);
        if (!syntax.valid) {
            review.errors.push(...syntax.errors.slice(0, 3).map(e => ({ file: rel, line: e.line, column: e.column, code: "syntax", message: e.context })));
            continue;
        }
        review.errors.push(...await lazinessIn(deps, file, rel, language, before, now));
        const coverage = usable ? deps.kernel!.getSemanticCoverage(file, { treatAsExisting: before === null }) : { backend: null };
        if (coverage.backend === null) continue;
        if (coverage.outsideProgram) {
            review.unchecked.push(rel);
            continue;
        }
        typed.push({ targetFile: file, before });
        review.checked.push(rel);
    }
    if (typed.length === 0) return review;

    // Most edits change a body. Only a changed API can break an importer, and checking 15 React pages takes 2 s more.
    // A language server does not compare the API: its importers go in from the start.
    const kernel = deps.kernel!;
    const servers = typed.some(e => kernel.getSemanticCoverage(e.targetFile).backend === "lsp");
    const sameApi = (r: NrekiInterceptResult) => r.exportedApiUnchanged === true || r.exportedApiAdditive === true;
    let result = servers ? null : await kernel.reviewAppliedEdits(typed, [], whole);
    const importers = new Set<string>();
    let covered: string[] = [];
    if (!result || (!whole && !sameApi(result))) {
        await deps.engine.initialize();
        for (const rel of review.checked) for (const importer of await deps.engine.findDependents(rel)) importers.add(importer);
        for (const importer of await kernel.findTypeScriptImporters(typed.map(e => e.targetFile)) ?? []) importers.add(importer);
        covered = [...importers].filter(importer => {
            const c = kernel.getSemanticCoverage(importer);
            return c.backend !== null && !c.outsideProgram;
        });
        const suspects = servers ? covered : await kernel.filesWithErrors(covered);
        if (suspects.length > 0) result = await kernel.reviewAppliedEdits(typed, suspects);
        review.unchecked.push(...[...importers].filter(importer => !covered.includes(importer))
            .map(importer => path.relative(root, path.resolve(root, importer)).replace(/\\/g, "/")));
    }
    result ??= await kernel.reviewAppliedEdits(typed);
    review.importers = covered.length;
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
    review.reachesFurther = !whole && !servers && (result.declaresGlobals === true || result.programChanged === true || (importers.size > 0 && !sameApi(result)));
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

const warmed = new WeakSet<RouterDependencies>();
/**
 * The compiler takes 2 to 5 s to start, and it used to start on the first edit, which waited for it. It starts after the
 * first tools of the session instead: the model is writing its next message by then. Not over 1,000 files, where it reads
 * on demand.
 */
function warmUp(deps: RouterDependencies): void {
    if (warmed.has(deps) || !deps.kernel || deps.kernel.isBooted() || (deps.nrekiMode !== "file" && deps.nrekiMode !== "project")) return;
    warmed.add(deps);
    setTimeout(() => { void ensureKernelBooted(deps); }, 200).unref();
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
    const edits = [...(hadOpen ? session.first : pending)];
    session.pending = new Map();
    let review: Review;
    try {
        review = await reviewEdits(deps, edits, hadOpen && session.whole);
    } catch (error) {
        // A failed checker must leave the original baselines for the next batch or Stop.
        for (const [rel, before] of pending) session.pending.set(rel, before);
        throw error;
    }
    const found = new Map(review.errors.map(e => [keyOf(e), e]));
    const fresh = [...found].filter(([key]) => !session.open.has(key)).map(([, e]) => e);
    session.open = found;
    session.whole ||= review.reachesFurther;
    if (deps.editChecks) {
        deps.editChecks.reviewed = (deps.editChecks.reviewed ?? 0) + 1;
        if (fresh.length > 0) deps.editChecks.reviewedWithErrors = (deps.editChecks.reviewedWithErrors ?? 0) + 1;
    }
    const lines: string[] = [];
    if (fresh.length > 0) {
        lines.push(`NREKI type-checked the edit: ${fresh.length} new error(s).\n${errorLines(fresh)}`);
        if (fresh.some(e => NEVER.has(e.code))) lines.push(NEVER_RULE);
    } else if (found.size === 0 && review.checked.length > 0 && (hadOpen || !session.explained)) {
        const scope = names(review.checked) + (review.importers > 0 ? ` and ${review.importers} file(s) that import them` : "");
        lines.push(hadOpen ? `NREKI: the errors it reported are fixed (${scope} type-check).`
            : `NREKI type-checked the edit in memory (${scope}): no new errors.`);
        // Said once. In the first trial the agent made six requests trying to run a tsc it did not need.
        // tsc cannot be skipped for part of a change: the advice only when nothing it was given went unchecked.
        if (!session.explained) lines.push("It does this after every Edit or Write and only speaks when one breaks something" +
            (review.unchecked.length === 0 ? ", so do not run tsc for them." : "."));
        session.explained = true;
    } else if (found.size === 0 && hadOpen) {
        lines.push("NREKI: the errors it reported are fixed.");
    }
    const unsaid = review.unchecked.filter(rel => !session.saidUnchecked.has(rel));
    if (unsaid.length > 0) {
        for (const rel of unsaid) session.saidUnchecked.add(rel);
        lines.push(`NREKI did not check the types of ${names(unsaid)}: files outside this project's root tsconfig (a package or the tests with their own), ` +
            "or of a checker that is offline, need your own check.");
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
    if (session.open.size === 0 && !session.whole && session.pending.size === 0) return endTurn(session);
    const whole = session.whole || session.pending.size > 0;
    const review = await reviewEdits(deps, [...session.first], whole);
    session.pending.clear();
    session.open = new Map(review.errors.map(e => [keyOf(e), e]));
    // Repeated Stops must see the same transitive error until a real fix lands.
    session.whole = whole && session.open.size > 0;
    const set = [...session.open.keys()].sort().join("\n\n");
    if (set === "") return endTurn(session);
    session.holds = set === session.heldFor ? session.holds + 1 : 1;
    session.heldFor = set;
    session.turnHolds++;
    const left = `${review.errors.length} error(s)`;
    if (session.holds > HOLDS_SAME || session.turnHolds > HOLDS_TURN) {
        const tries = session.turnHolds - 1;
        endTurn(session);
        return { systemMessage: `NREKI: the agent's edits still leave ${left} after ${tries} tries to fix them.\n${errorLines(review.errors)}` };
    }
    return { decision: "block", reason: `NREKI: your edits leave ${left}.\n${errorLines(review.errors)}\nFix them before you finish. ${NEVER_RULE}` };
}

/**
 * All native edits are checked on their final content. MultiEdit applies changes sequentially.
 * If the host cannot supply the array, ask for an inspectable edit instead of passing it blindly.
 */
async function refuseLazyEdit(args: Record<string, unknown>, deps: RouterDependencies): Promise<HookOutput> {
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

/** A source file, by its extension. */
const SOURCE = String.raw`\.(?:[cm]?[jt]sx?|pyi?|go|rs|java|kt|cs|rb|php|swift|vue|svelte)\b(?!\.[\w-])`;
/** Shell commands that write a source file: they would skip every check above. */
const SHELL_WRITES: readonly RegExp[] = [
    new RegExp(String.raw`\b(?:sed|perl)(?:\.exe)?\b[^|;&\n]*\s-(?:[a-zA-Z]*i|-in-place)\b[^|;&\n]*` + SOURCE),
    new RegExp(String.raw`(?:^|[^<>&|0-9])>>?\s*["']?[^\s"'|;&<>]+` + SOURCE),
    new RegExp(String.raw`\btee\b(?:\s+-a)?\s+["']?[^\s"'|;&<>]+` + SOURCE),
    new RegExp(String.raw`\b(?:Set-Content|Add-Content|Out-File|WriteAllText|AppendAllText|WriteAllLines|AppendAllLines)\b[^|;\n]*` + SOURCE, "i"),
    /\bgit\s+apply\b(?![^|;&\n]*--(?:check|stat|numstat|summary))/,
    /(?:^|[\s;&|(])patch\s+(?:-\S+\s+)*-p\d/,
];
/** An inline script (python, node, …) that writes files; it counts when it names a source file. */
const SCRIPT_RUN = /\b(?:python(?:3(?:\.\d+)?)?|py|node|deno|bun|ruby)(?:\.exe)?\b[^\n]*?(?:\s(?:-[ce]|--eval)\s|\s-\s*<<|<<-?\s*['"]?\w+)/;
const SCRIPT_WRITE = /\bopen\s*\([^)]*,\s*(?:mode\s*=\s*)?['"](?:[wax+]|r[b]?\+)|\.write_text\s*\(|\.write_bytes\s*\(|\b(?:(?:write|append)File(?:Sync)?|createWriteStream)\s*\(|\bFile\.write\s*\(/;

/** Before a Bash or PowerShell command: refuse one that writes a source file, which Edit, Write and batch_edit check. */
function refuseShellWrite(args: Record<string, unknown>): HookOutput {
    const command = text(args.command);
    // A quoted search for 'git apply' is data. The same is true of separators in a sed
    // expression and spaces in a quoted path. Inspect actual script bodies separately.
    const words = command.replace(/'[^'\n]*'|"(?:\\[^\n]|[^"\\\n])*"/g, quoted =>
        quoted.replace(/[ |;&<>\t]/g, "_"));
    const nested = /\b(?:bash|zsh|sh|pwsh|powershell)(?:\.exe)?\s+(?:-\w+\s+)*-(?:[il]*c|command)\s/i.test(command);
    const writes = SHELL_WRITES.some(re => re.test(words) || (nested && re.test(command)))
        || ((SCRIPT_RUN.test(words) || (nested && SCRIPT_RUN.test(command))) && SCRIPT_WRITE.test(command) && new RegExp(SOURCE).test(command));
    if (!writes) return {};
    return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason:
        "NREKI refused this command: it writes a source file from the shell, which skips the checks for `any`, suppressions and types. " +
        "Use Edit or Write (several in one message are checked together) or nreki_code batch_edit." } };
}

/** One hook event. The answer is the JSON Claude Code reads from a hook; `{}`: nothing to say. Never throws. */
export async function handleHostHook(args: Record<string, unknown>, deps: RouterDependencies): Promise<HookOutput> {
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
                return refuseShellWrite(args);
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
        logger.warn(`Hook ${String(args.event)} skipped: ${(err as Error).message}`);
        return {};
    }
}
