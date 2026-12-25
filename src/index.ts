#!/usr/bin/env node

/**
 * index.ts - NREKI MCP Server entry point.
 *
 * Exposes 3 router tools to Claude Code (replaces 16 individual tools):
 *
 *   1. nreki_navigate - AST-powered code navigation, semantic search, and refactor analysis
 *   2. nreki_code     - Read, compress, surgically edit, and batch edit code files
 *   3. nreki_guard    - Safety controls, session monitoring, and persistent memory
 *
 * Middleware (runs automatically, not exposed as tools):
 *   - AST Validation: validates code before disk writes (inside nreki_code edit/batch_edit)
 *   - Circuit Breaker: detects and stops infinite failure loops
 *   - File Lock: prevents concurrent edit corruption
 *
 * All processing is local. Zero cloud dependencies.
 */

// First import: switches to NREKI_PROJECT_ROOT before any module reads process.cwd().
import "./bootstrap-root.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { RootsListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import crypto from "crypto";
import os from "os";
import path from "path";
import fs from "fs";
import { VERSION } from "./version.js";
import { optBool, optNum, optStr } from "./utils/tool-args.js";

import { NrekiEngine } from "./engine.js";
import { TokenMonitor } from "./monitor.js";
import { AstSandbox } from "./ast-sandbox.js";
import { CircuitBreaker } from "./circuit-breaker.js";
import {
    handleNavigate,
    handleCode,
    handleGuard,
    type RouterDependencies,
    type NavigateParams,
    type CodeParams,
    type GuardParams,
    type McpToolResponse,
} from "./router.js";
import { wrapWithCircuitBreaker } from "./middleware/circuit-breaker.js";
import { CognitiveEnforcer, initialClientSession } from "./hooks/cognitive-enforcer.js";
import { sweepNativeReceipts } from "./hooks/native-receipts.js";
import { hookDirFor, publishHookMarker } from "./hooks/hook-dir.js";
import { SessionOutput } from "./session-output.js";
import { NrekiKernel } from "./kernel/nreki-kernel.js";
import { ChronosMemory } from "./chronos-memory.js";
import { isJsonObject, type Json, type JsonObject } from "./utils/json.js";
import { logFailure, logger } from "./utils/logger.js";
import { isSensitivePath, unsafeWriteTarget, writeStateFile } from "./utils/path-jail.js";
import { onDiskCase } from "./utils/path-case.js";
import { ensureGitExcludes, removeStaleTemps } from "./utils/state-hygiene.js";
import { latencyTracker } from "./utils/latency-tracker.js";
import { upgradeEnforcerHook } from "./init/hook-upgrade.js";
import { detectMode as detectModePure, detectModeAsync } from "./detect-mode.js";
import { startNativeEditServer, type NativeEditServer } from "./hooks/native-edit-ipc.js";
import { validateNativeEdit } from "./hooks/native-edit-validator.js";
import { handleHostHook, HOST_HOOK_TOOL } from "./hooks/host-hooks.js";
import { ensureHologramReady } from "./handlers/code/kernel-bridge.js";
import { sawSymbol } from "./utils/qualified-name.js";
import { formatStaleInstructionsBanner } from "./utils/stale-instructions.js";
import { slimToolList } from "./utils/tool-list-slim.js";
import { IDLE_TTL_MS, WorkspacePool, maxWorkspaces } from "./workspace-pool.js";
import { isInsidePath, nestedGitBoundary } from "./utils/project-filter.js";
import { nestedRepoHint } from "./handlers/navigation-scope.js";
import {
    canonicalPath,
    decideProjectRoot,
    hasProjectMarker,
    inferProjectRootFromPath,
    isNonProjectLaunchDir,
    isSameOrInside,
    pickRootsFromMcpRoots,
    sameDir,
} from "./project-root.js";


// ─── Performance Mode Auto-Detection ────────────────────────────────

// Bounded DFS. Uses stack.pop() which is O(1) in V8.
// Array.shift() is O(N) in V8 because it reindexes the contiguous memory block.
// Do not change pop() to shift().
export function detectMode(dir: string): "syntax" | "file" | "project" | "hologram" {
    return detectModePure(dir);
}

// ─── CLI Flag Parsing ───────────────────────────────────────────────

const args = process.argv.slice(2);

if (args.includes("--version") || args.includes("-v")) {
    console.log(VERSION);
    process.exit(0);
}

if (args.includes("--help") || args.includes("-h")) {
    console.log(`
NREKI v${VERSION} - Semantic validation MCP server for AI coding agents

Usage:
  npx nreki                               Start MCP server (default)
  npx nreki init [options]                Install NREKI globally for your user across
                                          Claude Code, Antigravity, Cursor, Codex & VS Code
                                          (opens a setup box for your Voyage API key)
  npx nreki key                           Open the Voyage API key setup box anytime
  npx nreki deinit [--global]             Safely remove NREKI hooks and MCP registrations
  npx nreki trust-db                      Review and restore quarantined engrams/notes/pins
                                          (interactive terminal only)

\`init\` options:
  --global, -g          Install globally at user scope for all agents (default in a terminal;
                        no per-project .mcp.json approval needed)
  --project, --local    Install inside this project folder only
  --migrate-project     With --global, remove redundant NREKI Claude entries from this project
  --agent <names>       Agents to install for, comma-separated:
                        claude | codex | antigravity | cursor | cline | copilot | generic
  --voyage              Turn on Voyage semantic search in the registrations
  --no-voyage           Turn it off again
  --prompt              Always open the Voyage API key setup box
  --no-prompt           Never open the Voyage API key setup box
  --no-mcp              Write the instructions only, do not register the MCP server
  --force               Rewrite existing NREKI blocks and replace custom "nreki" MCP entries
  --dry-run             Print plan only, no filesystem writes

Environment:
  NREKI_PROJECT_ROOT    Absolute path of the project folder (optional; global servers auto-detect
                        the open workspace via MCP roots/list or project_root)

Global flags:
  --help, -h            Show this help message
  --version, -v         Show version
    `);
    process.exit(0);
}

// ─── Uninstall Subcommand (deinit) ───────────────────────────────
// Safely removes NREKI hooks before npm uninstall to prevent
// orphaned PreToolUse references from bricking Claude Code tools.
// Idempotent — safe to run multiple times or when nothing is installed.
if (args[0] === "deinit") {
    logger.info("Uninstalling NREKI hooks and configuration...");
    const cwd = process.cwd();
    let modified = false;
    // Never through a symbolic link, never outside the project (unsafeWriteTarget).
    const touchable = (p: string): boolean => {
        const why = unsafeWriteTarget(cwd, p);
        if (why) logger.warn(`${path.relative(cwd, p)} is ${why}: not touched.`);
        return why === null;
    };

    // 1. Remove NREKI's hook commands from .claude/settings.json and
    //    settings.local.json. Only NREKI's command goes: a hook of the user's
    //    that shares its matcher entry (a Bash guard, say) stays. The whole
    //    entry used to go, the user's hook with it (fixed for --global in 12.5.1).
    {
        const { stripNrekiHookCommands } = await import("./init/init-runner.js");
        for (const rel of [path.join(".claude", "settings.json"), path.join(".claude", "settings.local.json")]) {
            try {
                const { action } = stripNrekiHookCommands(cwd, rel, false, "removed");
                if (!action) continue;
                if (action.op === "removed") {
                    logger.info(`${rel}: ${action.note}`);
                    modified = true;
                } else {
                    logger.warn(`${rel}: ${action.note}`);
                }
            } catch (err) {
                logger.error(`Failed to clean ${rel}: ${(err as Error).message}`);
            }
        }
    }

    // 2. Delete enforcer hook script
    const hookPath = path.join(cwd, ".claude", "hooks", "nreki-enforcer.mjs");
    if (fs.existsSync(hookPath) && touchable(hookPath)) {
        try {
            fs.unlinkSync(hookPath);
            const { removeEmptyDirs } = await import("./init/mcp-register.js");
            removeEmptyDirs(cwd, path.dirname(hookPath));
            logger.info("Deleted .claude/hooks/nreki-enforcer.mjs");
            modified = true;
        } catch (err) {
            logger.error(`Failed to delete hook script: ${(err as Error).message}`);
        }
    }

    // 3-4. Instruction files `init` wrote: NREKI's block in CLAUDE.md, AGENTS.md and
    //      .github/copilot-instructions.md (the user's content is kept), and the
    //      files NREKI owns (Claude skill, Cursor rule, Cline rule).
    try {
        const { removeInstructions } = await import("./init/init-runner.js");
        for (const action of removeInstructions(cwd)) {
            if (action.op === "removed") {
                logger.info(`${action.path}: ${action.note}`);
                modified = true;
            } else {
                logger.warn(`${action.path}: ${action.note}`);
            }
        }
    } catch (err) {
        logger.error(`Failed to clean instruction files: ${(err as Error).message}`);
    }

    // 5. The root SKILL.md v10.16 appended NREKI's skill to: only NREKI's own
    //    lines go. Everything after the skill used to be cut off with it
    //    (audit 2026-12-03 F8); text NREKI did not write is never removed.
    const skillMdPath = path.join(cwd, "SKILL.md");
    if (fs.existsSync(skillMdPath) && touchable(skillMdPath)) {
        try {
            const content = fs.readFileSync(skillMdPath, "utf-8").replace(/^\uFEFF/, "");
            const { replaceNrekiBlockSafely } = await import("./utils/nreki-block.js");
            const result = replaceNrekiBlockSafely(content, ["name: nreki-optimizer"], "");
            if (result && "ambiguous" in result) {
                logger.warn(`SKILL.md: NREKI's skill is mixed with your own text near line ${result.ambiguous}: ` +
                    "not touched. Remove it by hand.");
            } else if (result) {
                const rest = result.text.replace(/\s+$/, "");
                if (rest === "") {
                    fs.unlinkSync(skillMdPath);
                    logger.info("Deleted SKILL.md (it only held NREKI's skill)");
                } else {
                    fs.writeFileSync(skillMdPath, rest + (content.includes("\r\n") ? "\r\n" : "\n"), "utf-8");
                    logger.info("Removed NREKI's skill from SKILL.md; your content kept");
                }
                modified = true;
            }
        } catch (err) {
            logger.error(`Failed to clean SKILL.md: ${(err as Error).message}`);
        }
    }

    // 6. Clean .nreki/sessions (server markers), .nreki/receipts (native Read
    //    receipts) and .nreki/bindings (MCP call → session), all written by the hook or server.
    for (const [folder, what] of [["sessions", "session markers"], ["receipts", "native Read receipts"], ["bindings", "MCP call bindings"]] as const) {
        const dir = path.join(cwd, ".nreki", folder);
        if (!fs.existsSync(dir) || !touchable(dir)) continue;
        try {
            fs.rmSync(dir, { recursive: true, force: true });
            logger.info(`Removed .nreki/${folder} (${what})`);
            modified = true;
        } catch (err) {
            logger.error(`Failed to clean ${what}: ${(err as Error).message}`);
        }
    }

    // 7. Remove the MCP server entries `nreki init` wrote (only entries that launch
    //    the nreki package; a user's own "nreki" entry is left alone).
    {
        const { MCP_HOSTS, unregisterMcp } = await import("./init/mcp-register.js");
        for (const host of MCP_HOSTS) {
            try {
                const removed = unregisterMcp(host, cwd);
                if (!removed) continue;
                if (removed.op === "removed") {
                    logger.info(`Removed NREKI MCP registration from ${removed.path} (${removed.note})`);
                    modified = true;
                } else {
                    logger.warn(`${removed.path}: ${removed.note}`);
                }
            } catch (err) {
                logger.error(`Failed to clean ${host} MCP registration: ${(err as Error).message}`);
            }
        }
    }

    // 8. When `--global` / `-g` / `--all` is passed, also remove user-scoped registrations.
    if (args.includes("--global") || args.includes("-g") || args.includes("--all")) {
        try {
            const { unregisterGlobalAll } = await import("./init/global-register.js");
            const userHome = process.env.NREKI_USER_HOME ? path.resolve(process.env.NREKI_USER_HOME) : os.homedir();
            for (const removed of unregisterGlobalAll(userHome)) {
                if (removed.op === "removed") {
                    logger.info(`Removed global registration ${removed.path} (${removed.note})`);
                    modified = true;
                } else {
                    logger.warn(`${removed.path}: ${removed.note}`);
                }
            }
        } catch (err) {
            logger.error(`Failed to clean global registrations: ${(err as Error).message}`);
        }
    }

    if (modified) {
        logger.info("NREKI deinit complete. Your environment is clean.");
    } else {
        logger.info("No active NREKI configuration found. Nothing to clean.");
    }

    process.exit(0);
}

// ─── trust-db Subcommand (NREKI-SEC-06) ─────────────────────────────
// A person reviews and restores memory quarantined because it was not signed
// on this machine (interactive terminal only; see init/trust-db.ts).
if (args[0] === "trust-db") {
    const { runTrustDbCli } = await import("./init/trust-db.js");
    process.exit(await runTrustDbCli(process.cwd()));
}

// ─── Voyage Key Subcommand (`npx nreki key`) ────────────────────────
if (args[0] === "key") {
    try {
        const { promptForVoyage } = await import("./init/voyage-prompt.js");
        const { runInit, formatAction } = await import("./init/init-runner.js");
        const answer = await promptForVoyage();
        for (const line of answer.lines) process.stderr.write(`${line}\n`);
        if (answer.voyage !== undefined) {
            const userHome = process.env.NREKI_USER_HOME ? path.resolve(process.env.NREKI_USER_HOME) : os.homedir();
            // cwd = home: changing the key only updates the user-scope entries; it
            // must not migrate the .mcp.json of whatever folder `key` runs in.
            const result = runInit({ global: true, home: userHome, cwd: userHome, voyage: answer.voyage });
            for (const action of result.actions) {
                if (action.op !== "skipped") process.stderr.write(`  ${formatAction(action)}\n`);
            }
        }
        process.exit(0);
    } catch (err) {
        process.stderr.write(`nreki key failed: ${(err as Error).message}\n`);
        process.exit(1);
    }
}

// ─── Init Subcommand ────────────────────────────────────────────────

if (args[0] === "init") {
    const { parseInitArgs, runInit, formatAction } = await import("./init/init-runner.js");
    const parsed = parseInitArgs(args.slice(1));
    if (parsed.error) {
        process.stderr.write(`nreki init: ${parsed.error}\n`);
        process.stderr.write(
            "\nUsage: nreki init [--global|--project] [--agent <claude,codex,antigravity,cursor,cline,copilot,generic>]" +
            " [--voyage|--no-voyage] [--prompt|--no-prompt] [--no-mcp] [--migrate-project] [--force] [--dry-run]\n",
        );
        process.exit(2);
    }

    try {
        const opts = parsed.opts;
        const userHome = process.env.NREKI_USER_HOME ? path.resolve(process.env.NREKI_USER_HOME) : os.homedir();
        opts.home = userHome;

        // In a person's terminal, default to the user-scope install so Claude Code,
        // Antigravity, Cursor, and Codex work across all projects without per-repo
        // `.mcp.json` approval prompts (`--project` opts into repo-local).
        // --prompt/--no-prompt only control the Voyage box, never the scope.
        const { initTerminalDefaults, promptForVoyage } = await import("./init/voyage-prompt.js");
        const defaults = initTerminalDefaults(opts);
        opts.global = defaults.global;
        const interactive = defaults.showVoyageBox;

        const voyageLines: string[] = [];
        if (interactive && !opts.dryRun && opts.mcp !== false && opts.voyage !== false) {
            const { availableVoyageKey } = await import("./utils/voyage-key.js");
            if (!(opts.voyage === true && availableVoyageKey() !== null)) {
                const answer = await promptForVoyage();
                if (answer.voyage !== undefined) opts.voyage = answer.voyage;
                voyageLines.push(...answer.lines);
            }
        }

        const result = runInit(opts);
        for (const line of voyageLines) process.stderr.write(`${line}\n`);
        process.stderr.write(`nreki init: ${result.reason}\n`);
        process.stderr.write(`  agents: ${result.agents.join(", ")}${parsed.opts.dryRun ? " (dry-run)" : ""}\n`);
        for (const action of result.actions) {
            process.stderr.write(`  ${formatAction(action)}\n`);
        }
        if (result.notes.length > 0) {
            process.stderr.write("\nNotes:\n");
            for (const note of result.notes) process.stderr.write(`  - ${note}\n`);
        }
        if (result.agent === "generic" && !parsed.opts.agent) {
            process.stderr.write(
                "\nNo agent detected in this project or on this computer. If you use Claude Code / Codex /\n" +
                "Antigravity / Cursor / Cline / Copilot, re-run with --agent <name>.\n",
            );
        }
        process.exit(0);
    } catch (err) {
        process.stderr.write(`nreki init failed: ${(err as Error).message}\n`);
        process.exit(1);
    }
}

// ─── Dynamic Workspace Runtime (supports Global MCP + MCP roots/list) ───────

{
    const { applyAutoVoyageRuntimeDefaults } = await import("./search/voyage.js");
    applyAutoVoyageRuntimeDefaults();
}

/**
 * Who chose the workspace. It bounds every read and write (safePath), so a tool
 * argument may only move it when the host did not choose: "env" (pinned by
 * NREKI_PROJECT_ROOT), "roots" (the client's MCP roots) and "launch" (started in
 * a folder with a project marker) hold; "guess" (started in an unmarked folder)
 * and "explicit" (named by project_root or a path) can be replaced.
 */
type WorkspaceSource = "env" | "roots" | "launch" | "guess" | "explicit";

interface WorkspaceRuntime {
    root: string;
    source: WorkspaceSource;
    deps: RouterDependencies;
    liveBooted: boolean;
    /** Session marker, native-edit endpoint and installed-hook check; after suspendLive, marker and endpoint only. */
    bootLive: () => Promise<void>;
    /** File watcher and WASM preload: only once the transport is connected (v11.2.1). */
    startBackground: () => void;
    /** Parked by a switch: no marker, no native-edit endpoint; index, kernel and session state stay (M5). */
    suspendLive: () => void;
    shutdown: () => void;
}

const pinnedByEnv = decideProjectRoot(process.env.NREKI_PROJECT_ROOT).kind === "apply";
let currentWorkspace: WorkspaceRuntime | null = null;
let liveTransportConnected = false;
let connectedClient: RouterDependencies["clientInfo"];
/** Latest client session known to this MCP server process (starts from CLAUDE_CODE_SESSION_ID, follows /clear bindings across workspace switches). */
let currentClientSession: string | null = initialClientSession();
/**
 * Authenticates the hook's native-Read receipts and MCP-call bindings
 * (hooks/native-receipts.ts). One per process: what the hook signed before a
 * workspace switch still verifies after it (audit 2026-12-04 A3).
 */
const processReadToken = crypto.randomBytes(32).toString("hex");
let transportReady = false;
let clientRootDirs: string[] = [];
let switchChain: Promise<void> = Promise.resolve();
const activeCalls = new Set<Promise<void>>();
let rootsSync: Promise<void> | null = null;
/**
 * The client answered roots/list with a folder NREKI can use. From then on its
 * roots (and NREKI_EXTRA_ROOTS) alone grant folders, and an answer without the
 * bound folder takes it back (audit 2026-12-03 F3). A client that never shares
 * a folder keeps the project_root fallback.
 */
let rootsGovernBinding = false;
/**
 * roots/list answers can arrive out of order (two roots/list_changed in a row,
 * an inline refresh racing a sync). Each query takes the next number; an answer
 * to a query older than the last one applied is stale and changes nothing, so a
 * late answer cannot give back a folder the client has since stopped sharing.
 */
let rootsQuerySeq = 0;
let rootsAppliedSeq = 0;
/** Open workspaces at most, the current one included (NREKI_MAX_WORKSPACES). */
const MAX_WORKSPACES = maxWorkspaces();
/**
 * Workspaces a switch left, kept warm (audit 2026-12-04 M5): the next switch to
 * their folder takes them back. One closes when MAX_WORKSPACES would be
 * exceeded (least recently used first), after IDLE_TTL_MS unused, when the
 * client stops sharing its folder, and at exit.
 */
const warmWorkspaces = new WorkspacePool<WorkspaceRuntime>({
    max: MAX_WORKSPACES,
    idleMs: IDLE_TTL_MS,
    onIdle: runtime => {
        queueWorkspace(async () => {
            if (!warmWorkspaces.remove(runtime)) return;
            runtime.shutdown();
            logger.info(`Workspace ${runtime.root} closed: unused for ${IDLE_TTL_MS / 60_000} minutes.`);
        }).catch(() => { /* logged by queueWorkspace */ });
    },
});

async function buildWorkspaceRuntime(targetDir: string, source: WorkspaceSource): Promise<WorkspaceRuntime> {
    // VS Code starts servers in d:\p and terminals in D:\p: one spelling for the
    // index, the session marker and every path NREKI prints (utils/path-case.ts).
    const root = onDiskCase(targetDir);
    if (path.resolve(process.cwd()) !== root) process.chdir(root);

    const engine = new NrekiEngine({
        dbPath: path.join(root, ".nreki.db"),
        watchPaths: [root],
    });
    // The session starts with this engine (engine.getSessionStart()). The old
    // setMetadata("nreki_session_start") here ran before the DB was open: a no-op.
    // A new workspace is a new session for status/report as well.
    latencyTracker.reset();

    const monitor = new TokenMonitor();
    const sandbox = new AstSandbox();
    const circuitBreaker = new CircuitBreaker(root);
    const chronos = new ChronosMemory(root);

    let kernel: NrekiKernel | undefined;
    let nrekiMode: "syntax" | "file" | "project" | "hologram" = "syntax";

    const hasTsConfig = fs.existsSync(path.join(root, "tsconfig.json")) ||
                        fs.existsSync(path.join(root, "jsconfig.json"));
    const hasJsProject = fs.existsSync(path.join(root, "package.json"));
    const hasGoProject = fs.existsSync(path.join(root, "go.mod"));
    const pyMarkers = ["pyproject.toml", "requirements.txt", "setup.py", "Pipfile"];
    const hasPyProject = pyMarkers.some(f => fs.existsSync(path.join(root, f)));

    nrekiMode = await detectModeAsync(root);
    if (nrekiMode !== "syntax") {
        const envs = [
            hasTsConfig ? "TS/JS" : hasJsProject || (!hasPyProject && !hasGoProject) ? "JS (implicit checkJs)" : "",
            hasPyProject ? "Python" : "",
            hasGoProject ? "Go" : "",
        ].filter(Boolean).join(", ");
        logger.info(`${nrekiMode.toUpperCase()} mode detected (${envs}). Kernel boots on first edit.`);
        kernel = new NrekiKernel();
    } else {
        logger.info(
            "No JavaScript sources or semantic project markers found. " +
            "Semantic verification disabled. Operating in Tree-sitter-only mode (Layer 1).",
        );
    }

    if (kernel) {
        if (hasGoProject) {
            try {
                const { GoLspSidecar } = await import("./kernel/backends/go-sidecar.js");
                kernel.registerSidecar(".go", new GoLspSidecar(root));
                logger.info("Go project detected (go.mod). gopls sidecar registered.");
            } catch (err) {
                logger.error(`Failed to load Go sidecar: ${(err as Error).message}`);
            }
        }
        if (hasPyProject) {
            try {
                const { PythonLspSidecar } = await import("./kernel/backends/python-sidecar.js");
                const pySidecar = new PythonLspSidecar(root);
                kernel.registerSidecar(".py", pySidecar);
                kernel.registerSidecar(".pyi", pySidecar);
                logger.info(`Python project detected. ${pySidecar.command[0]} sidecar registered.`);
            } catch (err) {
                logger.error(`Failed to load Python sidecar: ${(err as Error).message}`);
            }
        }
    }

    const enforcer = new CognitiveEnforcer(root, "new-session");
    enforcer.configureNativeReads({
        resolveSymbolSpan: (absPath, sym) => {
            const cache = engine.fgCache;
            if (!cache || cache.size === 0) return null;
            const normTarget = process.platform === "win32"
                ? path.resolve(absPath).replace(/\\/g, "/").toLowerCase()
                : path.resolve(absPath).replace(/\\/g, "/");
            let best: { startLine: number; endLine: number; len: number } | null = null;
            for (let i = 0; i < cache.size; i++) {
                const cp = cache.paths[i];
                const raw = cache.rawCodes[i];
                const cSym = cache.symbols[i];
                if (!cp || !raw || !cSym) continue;
                const normCp = process.platform === "win32"
                    ? path.resolve(cp).replace(/\\/g, "/").toLowerCase()
                    : path.resolve(cp).replace(/\\/g, "/");
                if (normCp !== normTarget) continue;
                if (!sawSymbol(new Set([cSym]), sym)) continue;
                const startLine = cache.startLines[i];
                let newlines = 0;
                for (let k = 0; k < raw.length; k++) if (raw.charCodeAt(k) === 10) newlines++;
                const endLine = startLine + newlines;
                if (!best || raw.length < best.len) best = { startLine, endLine, len: raw.length };
            }
            return best ? { startLine: best.startLine, endLine: best.endLine } : null;
        },
    });
    const editChecks = { listening: false, allow: 0, deny: 0, skip: 0, accepted: 0, rejected: 0 };
    const deps: RouterDependencies = { engine, monitor, sandbox, circuitBreaker, kernel, chronos, nrekiMode, enforcer, editChecks,
        sessionOutput: new SessionOutput(), clientInfo: connectedClient };
    engine.onExternalBatchChange(async files => { await kernel?.notifyExternalChange(files); });

    let nativeEdits: NativeEditServer | undefined;
    let removeSessionMarker: (() => void) | null = null;
    let closed = false;
    let backgroundStarted = false;
    let hygieneDone = false;

    const runtime: WorkspaceRuntime = {
        root,
        source,
        deps,
        liveBooted: false,
        bootLive: async () => {
            if (runtime.liveBooted || closed) return;
            runtime.liveBooted = true;

            // ─── SESSION MARKER (read by the Claude Code enforcer hook) ───
            const sessionMarker = path.join(root, ".nreki", "sessions", String(process.pid));
            try {
                if (!unsafeWriteTarget(root, sessionMarker)) {
                    const sessionsDir = path.dirname(sessionMarker);
                    if (fs.existsSync(sessionsDir)) {
                        for (const entry of fs.readdirSync(sessionsDir)) {
                            if (!/^\d+$/.test(entry)) continue;
                            const pid = Number(entry);
                            if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid) continue;
                            try {
                                process.kill(pid, 0);
                            } catch (err) {
                                if ((err as NodeJS.ErrnoException).code === "ESRCH") {
                                    const stale = path.join(sessionsDir, entry);
                                    if (!unsafeWriteTarget(root, stale)) {
                                        try { fs.unlinkSync(stale); } catch { /* raced */ }
                                    }
                                }
                            }
                        }
                    }
                    if (process.env.NREKI_NATIVE_PREFLIGHT === "1") {
                        try {
                            nativeEdits = await startNativeEditServer(root, async request => {
                                const { pending } = await queueWorkspace(async () => ({
                                    pending: closed || !runtime.liveBooted ? Promise.resolve({ status: "deny" as const, error: "Workspace closed." })
                                        : trackWorkspaceCall(validateNativeEdit(request, deps)),
                                }));
                                const result = await pending;
                                editChecks[result.status]++;
                                return result;
                            });
                        } catch (ipcErr) {
                            logger.warn(`Native edit IPC server unavailable (falling back to session-only marker): ${(ipcErr as Error).message}`);
                        }
                    }
                }
                // The read token authenticates the hook's native-Read receipts and
                // MCP-call bindings for this server (hooks/native-receipts.ts).
                enforcer.configureNativeReads({ readToken: processReadToken, launchSession: currentClientSession });
                // 0600 from its creation: it holds the read token and the native-edit token.
                writeStateFile(root, sessionMarker, JSON.stringify({
                    startedAt: new Date().toISOString(), token: nativeEdits?.token, readToken: processReadToken,
                }), 0o600);
                editChecks.listening = nativeEdits !== undefined;
                removeSessionMarker = () => { try { fs.unlinkSync(sessionMarker); } catch { /* already gone */ } };
            } catch {
                try { nativeEdits?.close(); } catch { /* already closed */ }
            }
            // Claude Code's hook looks for servers in its own folder: when this
            // workspace is another one, publish there too (hooks/hook-dir.ts, A3).
            const hookDir = hookDirFor(root);
            if (hookDir) {
                try {
                    const removeHookMarker = publishHookMarker(hookDir, processReadToken);
                    enforcer.configureNativeReads({ readToken: processReadToken, hookRoot: hookDir });
                    const removeOwnMarker = removeSessionMarker;
                    removeSessionMarker = () => { removeOwnMarker?.(); removeHookMarker(); };
                } catch { /* never block boot: the hook then sees no server there, as before */ }
                // The hook writes its receipts and bindings there: expired ones go too.
                try { sweepNativeReceipts(hookDir); } catch { /* never block boot */ }
            }
            try { sweepNativeReceipts(root); } catch { /* never block boot */ }

            // A workspace back from the pool only publishes itself again (M5).
            if (hygieneDone) return;
            hygieneDone = true;

            // ─── STATE HYGIENE: abandoned temporaries; keep .nreki.db and .nreki/ out of git ───
            try {
                const stale = removeStaleTemps(root);
                if (stale > 0) logger.info(`Removed ${stale} abandoned NREKI temporary file(s).`);
                if (ensureGitExcludes(root) === "added") {
                    logger.info("Listed .nreki.db and .nreki/ in .git/info/exclude (this clone only; .gitignore untouched).");
                }
            } catch { /* never block boot */ }

            // A read-only session may point at a committed hook or a worktree.
            try {
                const upgrade = upgradeEnforcerHook(root, () => fs.readFileSync(
                    new URL("../templates/hooks/nreki-enforcer.mjs", import.meta.url), "utf-8",
                ), true);
                if (upgrade === "available") logger.warn("A newer enforcer hook is available. Update it with nreki init --project --agent claude.");
                if (upgrade === "unsafe-path") logger.warn(".claude/hooks/nreki-enforcer.mjs is a symbolic link or leaves the project: not upgraded.");
            } catch { /* Fail silently, never block boot */ }
        },
        // v11.2.1: the watcher's first directory walk must never run before the
        // MCP handshake (Claude Code reported the silence as "connection closed:
        // EOF"), and it is not awaited: tool handlers index on first use.
        startBackground: () => {
            if (backgroundStarted || closed) return;
            backgroundStarted = true;

            const watcherReady = engine.startWatcher();
            watcherReady.then(
                () => {
                    logger.info("File watcher started (reactive mode).");
                    // From here its events keep them current: the first question finds them read.
                    engine.loadTextFiles().catch((err: Error) => logger.warn(`Text files not read ahead: ${err.message}`));
                },
                (err: Error) => logger.error(`File watcher failed (non-fatal): ${err.message}`),
            );

            // A reopened index only needs a disk check: run it now, so the first
            // search after a reload does not answer "Index pending" while status
            // already shows full coverage. A cold project still indexes on first use.
            void engine.initialize().then(() => {
                if (!closed && engine.hasIndexedFiles()) engine.ensureIndexedBackground(true);
            }).catch((err: Error) => logger.warn(`Index reconciliation at startup skipped: ${err.message}`));

            if (nrekiMode === "hologram" && kernel) {
                setImmediate(async () => {
                    if (closed) return;
                    try {
                        await ensureHologramReady(kernel!, nrekiMode, root);
                        logger.info("WASM parser pre-loaded. JIT Holography ready.");
                    } catch (err) {
                        logger.warn(`WASM pre-load failed: ${(err as Error).message}`);
                    }
                });
            }
        },
        // Only the current workspace is live: a parked one keeps its index, kernel
        // and session state, without marker or native-edit endpoint (M5).
        suspendLive: () => {
            if (!runtime.liveBooted) return;
            runtime.liveBooted = false;
            try { removeSessionMarker?.(); } catch { /* already gone */ }
            removeSessionMarker = null;
            try { nativeEdits?.close(); } catch { /* already closed */ }
            nativeEdits = undefined;
            editChecks.listening = false;
        },
        shutdown: () => {
            if (closed) return;
            closed = true;
            try {
                if (kernel && kernel.isBooted()) {
                    chronos.syncTechDebt(
                        kernel.getInitialErrorCount(),
                        kernel.getCurrentErrorCount(),
                    );
                }
                chronos.forcePersist();
            } catch { /* never block shutdown on telemetry */ }
            try { removeSessionMarker?.(); } catch { /* already gone */ }
            try { nativeEdits?.close(); } catch { /* already closed */ }
            try { engine.shutdown(); } catch { /* swallow */ }
            // Its parser pool and tree-sitter queries too: a workspace the pool
            // evicts must not hold them until the process exits (M5).
            try { sandbox.shutdown(); } catch { /* swallow */ }
            // A switched-away workspace must not keep its gopls/pyright running
            // until the process exits (their exit hooks only fire then).
            if (kernel) void kernel.shutdownSidecars().catch(() => { /* best effort */ });
        },
    };
    return runtime;
}

function queueWorkspace<T>(action: () => Promise<T>): Promise<T> {
    const next = switchChain.then(action);
    switchChain = logFailure(next, logger.error, "Workspace setup failed");
    return next;
}

function trackWorkspaceCall<T>(pending: Promise<T>): Promise<T> {
    const finished = pending.then(() => {}, () => {});
    activeCalls.add(finished);
    void finished.then(() => activeCalls.delete(finished));
    return pending;
}

/**
 * A parked workspace becomes the current one again (M5). Its folder becomes the
 * working directory, and a /clear that happened while it was parked drops its
 * read credits and receipts, as bindToolUse does for the current one.
 */
function resumeWorkspace(runtime: WorkspaceRuntime, source: WorkspaceSource): WorkspaceRuntime {
    try {
        if (path.resolve(process.cwd()) !== runtime.root) process.chdir(runtime.root);
    } catch (err) {
        runtime.shutdown();
        throw err;
    }
    runtime.source = source;
    runtime.deps.clientInfo = connectedClient;
    // As for a workspace built now: status/report start a new session here.
    latencyTracker.reset();
    if (runtime.deps.enforcer?.adoptClientSession(currentClientSession)) {
        runtime.deps.chronos?.resetSessionReads();
        runtime.deps.sessionOutput = new SessionOutput();
    }
    return runtime;
}

async function switchWorkspace(targetDir: string, source: WorkspaceSource): Promise<void> {
    const resolved = path.resolve(targetDir);
    if (currentWorkspace && sameDir(currentWorkspace.root, resolved)) {
        if (liveTransportConnected && !currentWorkspace.liveBooted) {
            await currentWorkspace.bootLive();
        }
        if (transportReady) currentWorkspace.startBackground();
        return;
    }
    // Handlers share process.cwd() and the current engine. Calls in one root
    // can overlap, but the next root must wait for them before it takes over.
    await Promise.allSettled(activeCalls);
    const previous = currentWorkspace;
    currentWorkspace = null;
    enteredFrom = [];
    // Taken out before the previous one is parked, so parking cannot close it (M5).
    const warm = warmWorkspaces.take(resolved);
    if (previous) {
        previous.suspendLive();
        for (const closing of warmWorkspaces.park(previous)) {
            closing.shutdown();
            if (closing !== previous) {
                logger.info(`Workspace ${closing.root} closed: the warm-workspace limit (${MAX_WORKSPACES}) was reached.`);
            }
        }
    }
    currentWorkspace = warm ? resumeWorkspace(warm, source) : await buildWorkspaceRuntime(resolved, source);
    if (liveTransportConnected) await currentWorkspace.bootLive();
    if (transportReady) currentWorkspace.startBackground();
    logger.info(`Workspace bound to ${resolved}${warm ? " (warm)" : ""}`);
}

/**
 * The workspace a `project_root` (or a path's enclosing project) may bind, or
 * why not. Inside the current workspace: keep it. Otherwise it must be inside
 * one of the client's MCP roots; when the host chose the folder (pinned, its
 * MCP roots, or started in a project) it cannot be left; a folder named by the model is
 * never the home folder, a folder above it, a hidden folder in it or a system
 * folder (a prompt injection would otherwise point NREKI at ~/.claude or ~/.ssh).
 */
function configuredExtraRootDirs(): string[] {
    const raw = (process.env.NREKI_EXTRA_ROOTS ?? "").trim();
    if (!raw) return [];
    const out: string[] = [];
    for (const part of raw.split(path.delimiter)) {
        const trimmed = part.trim();
        if (!trimmed) continue;
        const d = decideProjectRoot(trimmed);
        if (d.kind === "apply" && !isNonProjectLaunchDir(d.dir) && !out.includes(d.dir)) {
            out.push(d.dir);
        }
    }
    return out;
}

function howToShareFolderHint(dir: string): string {
    return `Add it in Claude Code with \`/add-dir "${dir}"\` (or \`claude --add-dir "${dir}"\`), add the folder to your editor workspace, or set NREKI_EXTRA_ROOTS. Until added, use native Read/Grep/Edit on that folder directly.`;
}

/** Inside a folder the client shares now, or one NREKI_EXTRA_ROOTS names. */
function grantedFolder(dir: string): boolean {
    return clientRootDirs.some((r) => isSameOrInside(dir, r)) || configuredExtraRootDirs().some((r) => isSameOrInside(dir, r));
}

/** Once the client governs roots, the bound folder must be one it still shares. */
function currentWorkspaceGranted(): boolean {
    return !currentWorkspace || !rootsGovernBinding || grantedFolder(currentWorkspace.root);
}

const NO_SHARED_FOLDER = "No folder is shared with NREKI right now: the editor stopped sharing its workspace folders. " +
    "Share the folder again (Claude Code: /add-dir \"<folder>\"; an editor: add it to the workspace) or set NREKI_EXTRA_ROOTS. " +
    "Until then, use native Read/Grep/Edit.";

/**
 * Record a roots/list answer (inside the workspace queue). A runtime whose
 * folder the client no longer shares is closed once its calls end. A failed
 * roots/list is not an answer and never gets here: it takes nothing back.
 * `seq` is the query's number: an answer older than the last one applied is
 * ignored (false).
 */
async function applyClientRoots(roots: ReadonlyArray<{ uri: string; name?: string }> | undefined, seq: number): Promise<boolean> {
    if (seq < rootsAppliedSeq) {
        logger.info(`Ignored a stale roots/list answer (query ${seq}; query ${rootsAppliedSeq} is already applied).`);
        return false;
    }
    rootsAppliedSeq = seq;
    clientRootDirs = pickRootsFromMcpRoots(roots).filter((dir) => !isNonProjectLaunchDir(dir));
    if (clientRootDirs.length > 0) rootsGovernBinding = true;
    // A parked workspace in a folder the client stopped sharing closes now (M5).
    if (rootsGovernBinding) {
        for (const parked of warmWorkspaces.removeWhere(r => !grantedFolder(r.root))) {
            parked.shutdown();
            logger.info(`Workspace ${parked.root} is no longer shared by the client: closed.`);
        }
    }
    const revoked = currentWorkspace;
    if (!revoked || currentWorkspaceGranted()) return true;
    await Promise.allSettled(activeCalls);
    if (currentWorkspace !== revoked) return true;
    revoked.shutdown();
    currentWorkspace = null;
    logger.info(`Workspace ${revoked.root} is no longer shared by the client: closed.`);
    return true;
}

/**
 * A link above the workspace (e.g. /var -> /private/var) can change the prefix
 * without changing the project. Match the exact physical root and leave all
 * components below it untouched for the Git filters and safePath.
 */
function workspacePath(root: string, file: string): string | null {
    if (isInsidePath(root, file)) return file;
    let real: string;
    try { real = fs.realpathSync.native(root); } catch { return null; }
    let prefix = path.resolve(file);
    for (;;) {
        try {
            if (fs.realpathSync.native(prefix) === real) {
                // A link directly to the root must itself be shared by the client.
                if (fs.lstatSync(prefix).isSymbolicLink()) {
                    const granted = pinnedByEnv ? [process.env.NREKI_PROJECT_ROOT!] : [...clientRootDirs, ...configuredExtraRootDirs()];
                    if (!granted.some(dir => path.relative(dir, prefix) === "")) return null;
                }
                return path.join(root, path.relative(prefix, file));
            }
        } catch { /* The target or one of its parents may not exist yet. */ }
        const parent = path.dirname(prefix);
        if (parent === prefix) return null;
        prefix = parent;
    }
}

/** `named`: the call passed this folder as project_root, not a path inside it. */
function workspaceTarget(requested: string, named: boolean): { dir: string; source: WorkspaceSource } | { error: string } {
    const dir = path.resolve(requested);
    const under = (root: string, source: WorkspaceSource) => {
        const local = workspacePath(root, dir);
        if (!local) return { error: `Cannot resolve ${dir} under ${root}. Use the shared workspace path.` };
        const nested = nestedGitBoundary(root, local);
        if (nested?.excluded && named) {
            return {
                error: `${nested.root} is a Git checkout this workspace's filters leave out (a dot folder or an ignore rule), ` +
                    "so it has no index. Read and edit its files by absolute path; to search it, start NREKI in that folder.",
            };
        }
        return { dir: nested?.within ?? root, source };
    };
    if (currentWorkspace && isSameOrInside(dir, currentWorkspace.root) && currentWorkspaceGranted()) {
        return under(currentWorkspace.root, currentWorkspace.source);
    }
    const extraRoots = configuredExtraRootDirs();
    const extraMatch = extraRoots.find((r) => isSameOrInside(dir, r));
    if (extraMatch) return under(extraMatch, "roots");

    if (clientRootDirs.length > 0) {
        const root = clientRootDirs.find((r) => isSameOrInside(dir, r));
        if (root) return under(root, "roots");
        return {
            error: `project_root "${dir}" is outside the workspace folders your editor shared with NREKI ` +
                `(${clientRootDirs.join(", ")}). ${howToShareFolderHint(dir)}`,
        };
    }
    if (rootsGovernBinding) {
        return { error: `project_root "${dir}": your editor shares no folder with NREKI now. ${howToShareFolderHint(dir)}` };
    }
    if (launchBoundRoot) {
        if (isSameOrInside(dir, launchBoundRoot)) {
            return under(launchBoundRoot, "launch");
        }
        return {
            error: `NREKI is bound to ${launchBoundRoot}, the project it was started in; ` +
                `project_root "${dir}" is outside it. ${howToShareFolderHint(dir)}`,
        };
    }
    if (inStartFolder(dir)) return under(initialWorkspaceRoot, "guess");
    if (currentWorkspace && currentWorkspace.source !== "guess" && currentWorkspace.source !== "explicit") {
        const chosenBy = currentWorkspace.source === "launch" ? "the project it was started in"
            : currentWorkspace.source === "env" ? "the project NREKI_PROJECT_ROOT names"
            : "the project your editor opened";
        return {
            error: `NREKI is bound to ${currentWorkspace.root}, ${chosenBy}; ` +
                `project_root "${dir}" is outside it. ${howToShareFolderHint(dir)}`,
        };
    }
    if (isNonProjectLaunchDir(dir)) {
        return {
            error: `project_root "${dir}" is a home, hidden or system folder, not a project. ` +
                "Pass the absolute path of the project folder.",
        };
    }
    return { dir, source: "explicit" };
}

// Boot immediately when started inside a folder that can be a project (or pinned
// by NREKI_PROJECT_ROOT). When a global host launches NREKI inside its own config
// dir (`~/.gemini/config/plugins/nreki`, `~`, `/`, etc.), defer until MCP
// roots/list or `project_root` arrives so that folder is never polluted.
const initialWorkspaceRoot = path.resolve(process.cwd());
const startedInFolder = !pinnedByEnv && !isNonProjectLaunchDir(process.cwd());
const launchBoundRoot = startedInFolder && hasProjectMarker(process.cwd()) ? initialWorkspaceRoot : null;
/**
 * Started in a folder without a project marker, and still in it or in a checkout nested in it: the rest of
 * the folder is that same project. Inferring a root again bound NREKI to the first subfolder with a package.json.
 */
function inStartFolder(dir: string): boolean {
    return currentWorkspace !== null && startedInFolder && launchBoundRoot === null &&
        isSameOrInside(currentWorkspace.root, initialWorkspaceRoot) && isSameOrInside(dir, initialWorkspaceRoot);
}
/**
 * A relative write can still refer to any root visited since the last explicit selection.
 */
let enteredFrom: readonly string[] = [];
let moveNotice = "";
if (pinnedByEnv) {
    currentWorkspace = await buildWorkspaceRuntime(process.cwd(), "env");
} else if (startedInFolder) {
    currentWorkspace = await buildWorkspaceRuntime(process.cwd(), launchBoundRoot ? "launch" : "guess");
}

const server = new McpServer({
    name: "NREKI",
    version: VERSION,
}, {
    // The client sends this with every session, next to CLAUDE.md or AGENTS.md, which say the rest: 116 tokens became 60.
    instructions: 'nreki_navigate action:"context" query terms: finds the code of a task when you do not know where it is. '
        + 'Native Edit for one or two edits. nreki_code action:"batch_edit" for a multi-file change or 3 or more: one call, checked together before anything is written.',
});

logger.info(
    "NREKI edit-safety MCP. Retrieval via search (BM25 + topology, optional Voyage semantic index) + fast_grep (RAM-resident). "
    + "v11.0.0 removed ONNX embeddings; v12.0.0 removed hybrid_search.",
);

// ─── Tool 1: nreki_navigate ───────────────────────────────────────────


const MISSING_WORKSPACE = "NREKI was started outside a workspace without MCP roots. Re-run this call with " +
    "project_root:\"<absolute workspace path>\" once to bind the active project.";

/** Refresh MCP client roots inline (called inside queueWorkspace on a workspace miss, e.g. after `/add-dir`). */
async function refreshClientRootsInline(): Promise<void> {
    if (pinnedByEnv || !liveTransportConnected || !server.server.getClientCapabilities()?.roots) return;
    let res: Awaited<ReturnType<typeof server.server.listRoots>>;
    const seq = ++rootsQuerySeq;
    try {
        res = await server.server.listRoots({}, { timeout: 1500 });
    } catch {
        return; // keep the previous snapshot: a failed roots/list takes nothing back
    }
    await applyClientRoots(res?.roots, seq);
}

/** Check every target before switching cwd, opening a database or granting read credits.
 * Relative paths stay relative to the active workspace unless project_root was explicit. */
function checkWriteWorkspace(args: JsonObject, root: string): string | null {
    const action = args.action;
    if (action !== "batch_edit" && action !== "edit" && action !== "undo") return null;
    const files: string[] = [];
    if (action === "batch_edit" && Array.isArray(args.edits)) {
        for (const edit of args.edits) {
            if (isJsonObject(edit) && typeof edit.path === "string") files.push(edit.path);
        }
    } else if (typeof args.path === "string") files.push(args.path);
    const conflict = `${action} must target one workspace. Use one project_root per repository and paths relative to it.`;
    const from = (base: string, file: string) => path.resolve(base, file.normalize("NFC").replace(/\\/g, "/"));
    if (!optStr(args.project_root)?.trim() && currentWorkspace) {
        const relative = files.filter(file => !path.isAbsolute(file));
        if (!sameDir(root, currentWorkspace.root) && relative.length > 0) return conflict;
        // An absolute path moved the session here. `src/app.js` used to name a file of the root it left,
        // and the same edit would now land in this repository.
        for (const left of enteredFrom) {
            if (sameDir(root, left) || (rootsGovernBinding && !grantedFolder(left))) continue;
            const unclear = relative.find(file => fs.existsSync(from(left, file)) || !fs.existsSync(from(root, file)));
            if (unclear !== undefined) {
                return `Nothing was written: ${JSON.stringify(unclear)} can be in ${root} (active since an absolute path named it) ` +
                    `or in ${left}. Pass project_root or an absolute path.`;
            }
        }
    }
    let realRoot: string;
    try { realRoot = fs.realpathSync.native(root); } catch { return conflict; }
    let owner: string | undefined;
    for (const file of new Set(files)) {
        const resolved = from(root, file);
        if (!isSameOrInside(resolved, realRoot)) return conflict;
        // A shared root can have multiple spellings. Also check links within the root.
        const nested = nestedGitBoundary(realRoot, canonicalPath(resolved));
        if (nested && !nested.excluded) {
            return `${conflict} ${JSON.stringify(file)} belongs to the nested Git repository ${nested.root}. ${nestedRepoHint(root, nested.root)}`;
        }
        // A checkout without an index of its own (a worktree under .claude/) is edited from here, alone.
        const repo = nested?.root ?? realRoot;
        if (owner !== undefined && owner !== repo) return conflict;
        owner = repo;
    }
    return null;
}

/** The dependencies of the workspace this call runs in, or why there is none. */
async function resolveWorkspaceDeps(rawArgs: JsonObject): Promise<RouterDependencies | string> {
    const explicit = optStr(rawArgs.project_root)?.trim();
    if (pinnedByEnv && currentWorkspace) {
        const root = currentWorkspace.root;
        const targetPath = optStr(rawArgs.path);
        // "." or a subfolder still names the pinned project.
        const named = explicit ? path.resolve(root, explicit) : root;
        const local = isSameOrInside(named, root) ? workspacePath(root, named) : null;
        const target = targetPath && path.isAbsolute(targetPath) && isSameOrInside(targetPath, root)
            ? workspacePath(root, targetPath) : root;
        const nested = target && target !== root ? nestedGitBoundary(root, target) : null;
        if (!local || !target || nestedGitBoundary(root, local) || (nested && !nested.excluded)) {
            return `NREKI_PROJECT_ROOT pins this server to ${root}. Start it with the requested project as NREKI_PROJECT_ROOT or remove that setting to switch workspaces.`;
        }
    } else if (!pinnedByEnv) {
        let requested: string | null = null;
        const extraRoots = configuredExtraRootDirs();
        if (explicit) {
            const d = decideProjectRoot(explicit);
            if (d.kind === "ignore") return d.reason.replace(/^NREKI_PROJECT_ROOT\b/, "project_root");
            if (d.kind === "apply") requested = d.dir;
        } else {
            const firstEdit = Array.isArray(rawArgs.edits) ? rawArgs.edits.at(0) : undefined;
            const firstEditPath = isJsonObject(firstEdit) ? optStr(firstEdit.path) : undefined;
            const targetPath = optStr(rawArgs.path) ?? firstEditPath;
            const relative = currentWorkspace && targetPath && path.isAbsolute(targetPath)
                ? path.relative(currentWorkspace.root, targetPath) : "";
            const outside = relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative);
            if (currentWorkspace && targetPath && path.isAbsolute(targetPath) &&
                isSameOrInside(targetPath, currentWorkspace.root)) {
                requested = targetPath;
            } else if (targetPath && path.isAbsolute(targetPath) && (!currentWorkspace || outside)) {
                const extraHit = extraRoots.find(dir => isSameOrInside(targetPath, dir)) ?? null;
                if (extraHit) {
                    requested = targetPath;
                } else if (clientRootDirs.length || server.server.getClientCapabilities()?.roots) {
                    const matchedRoot = clientRootDirs.find(dir => isSameOrInside(targetPath, dir)) ?? null;
                    requested = matchedRoot ? targetPath : null;
                    if (!requested) {
                        await refreshClientRootsInline();
                        const refreshedRoot = clientRootDirs.find(dir => isSameOrInside(targetPath, dir)) ?? null;
                        requested = refreshedRoot ? targetPath : null;
                    }
                    if (!requested && clientRootDirs.length) {
                        const inferred = inferProjectRootFromPath(targetPath) ?? path.dirname(targetPath);
                        return `The absolute path is outside the workspace folders your editor shared with NREKI (${clientRootDirs.join(", ")}). ${howToShareFolderHint(inferred)}`;
                    }
                }
                if (!requested) {
                    if ((launchBoundRoot && isSameOrInside(targetPath, launchBoundRoot)) || inStartFolder(targetPath)) {
                        requested = targetPath;
                    } else if (!currentWorkspace || currentWorkspace.source === "explicit" || currentWorkspace.source === "guess") {
                        requested = inferProjectRootFromPath(targetPath);
                        if (!requested) return "Cannot infer a project for this absolute path. Pass an existing project_root.";
                    } else {
                        const inferred = inferProjectRootFromPath(targetPath) ?? path.dirname(targetPath);
                        const boundTo = launchBoundRoot ?? currentWorkspace.root;
                        return `NREKI is bound to ${boundTo}. The absolute path is outside that project. ${howToShareFolderHint(inferred)}`;
                    }
                }
            }
        }
        if (requested) {
            const named = Boolean(explicit);
            let target = workspaceTarget(requested, named);
            if ("error" in target && server.server.getClientCapabilities()?.roots) {
                await refreshClientRootsInline();
                target = workspaceTarget(requested, named);
            }
            if ("error" in target) return target.error;
            const conflict = checkWriteWorkspace(rawArgs, target.dir);
            if (conflict) return conflict;
            const here = currentWorkspace?.root ?? null;
            const previous = enteredFrom;
            await switchWorkspace(target.dir, target.source);
            if (named) {
                enteredFrom = [];
            } else if (here && !sameDir(here, target.dir)) {
                // Record intermediate checkouts too. Siblings can have the same relative
                // filename even when the original parent has no file by that name.
                const prior = previous.filter(dir => !sameDir(dir, target.dir));
                enteredFrom = prior.some(dir => sameDir(dir, here)) ? prior : [...prior, here];
                const parent = enteredFrom.find(dir => isSameOrInside(target.dir, dir));
                if (parent) {
                    moveNotice = `[Workspace: now ${JSON.stringify(path.basename(target.dir))}, a Git repository nested in ${parent}. ` +
                        `Relative paths and searches use it until a call passes project_root:${JSON.stringify(parent)}.]\n`;
                }
            }
        }
        if (currentWorkspace && !currentWorkspaceGranted()) {
            return `${currentWorkspace.root} is no longer among the folders your editor shares with NREKI. ${howToShareFolderHint(currentWorkspace.root)}`;
        }
        if (!currentWorkspace && rootsGovernBinding && clientRootDirs.length === 0) return NO_SHARED_FOLDER;
    }
    if (!currentWorkspace) return MISSING_WORKSPACE;
    return checkWriteWorkspace(rawArgs, currentWorkspace.root) ?? currentWorkspace.deps;
}

function workspaceError(text: string) {
    return { isError: true, content: [{ type: "text" as const, text }] };
}

/**
 * Claude Code names each MCP call with the id of its tool_use block
 * (`_meta["claudecode/toolUseId"]`, the hook payload's `tool_use_id`).
 */
function toolUseIdOf(extra: { _meta?: Record<string, unknown> } | undefined): string | undefined {
    const id = extra?._meta?.["claudecode/toolUseId"];
    return typeof id === "string" ? id : undefined;
}

/** A relative `path` (or edits[].path) resolves in the active workspace, whichever it is now (A3). */
function namesRelativePath(args: JsonObject): boolean {
    const edits = Array.isArray(args.edits) ? args.edits : [];
    const paths = [args.path, ...edits.map(e => isJsonObject(e) ? e.path : undefined)];
    return paths.some(p => typeof p === "string" && p.trim() !== "" && !path.isAbsolute(p.trim()));
}

/** Rebase a shared root's alias, leaving all components below it for safePath. */
function rebaseWorkspacePaths(args: JsonObject, root: string): void {
    const fields: Json[] = [args, ...(Array.isArray(args.edits) ? args.edits : [])];
    for (const field of fields) {
        if (!isJsonObject(field) || typeof field.path !== "string") continue;
        const file = field.path;
        if (path.isAbsolute(file) && !isSensitivePath(file)) field.path = workspacePath(root, file) ?? file;
    }
}

async function withWorkspace(
    args: JsonObject,
    run: (deps: RouterDependencies) => Promise<McpToolResponse>,
    toolUseId?: string,
): Promise<McpToolResponse> {
    if (rootsSync) await rootsSync;
    // Only admission is queued. Releasing the queue once the handler starts
    // keeps parallel searches in a single workspace concurrent.
    const { pending, label, staleNotice } = await queueWorkspace(async () => {
        moveNotice = "";
        const deps = await resolveWorkspaceDeps(args);
        if (typeof deps === "string") return { pending: Promise.resolve(workspaceError(deps)), label: "", staleNotice: "" };
        // The session this call comes from decides whose native Reads count (F14).
        // When the client starts a fresh session on this server (/clear, resume),
        // Chronos read credits and SessionOutput receipts from the old session go too.
        try {
            if (deps.enforcer?.bindToolUse(toolUseId, connectedClient?.name)) {
                deps.chronos?.resetSessionReads();
                deps.sessionOutput = new SessionOutput();
            }
            const active = deps.enforcer?.activeClientSession();
            if (active) currentClientSession = active;
        } catch { /* never block a call */ }
        const showRoot = clientRootDirs.length > 1 || currentWorkspace?.source === "explicit" || currentWorkspace?.source === "roots" ||
            (currentWorkspace?.source === "launch" && currentWorkspace.root !== launchBoundRoot) ||
            (currentWorkspace?.source === "guess" && currentWorkspace.root !== initialWorkspaceRoot);
        let label = moveNotice;
        const root = deps.engine.getProjectRoot();
        rebaseWorkspacePaths(args, root);
        if (!label && showRoot && (["context", "search", "fast_grep"].includes(String(args.action)) || namesRelativePath(args))) {
            const name = path.basename(root);
            const ambiguous = clientRootDirs.filter(dir => path.basename(dir) === name).length > 1;
            label = `[Workspace: ${JSON.stringify(ambiguous ? root : name)}]\n`;
        }
        let staleNotice = "";
        if (String(args.action) !== "status") {
            const banner = formatStaleInstructionsBanner(root);
            if (banner && (deps.sessionOutput?.changed("stale-instructions", banner) ?? true)) {
                staleNotice = `\n\n${banner}`;
            }
        }
        return { pending: trackWorkspaceCall(run(deps)), label, staleNotice };
    });
    const response = await pending;
    if (response.content[0]) {
        if (label) response.content[0].text = label + response.content[0].text;
        if (staleNotice && !response.isError) response.content[0].text += staleNotice;
    }
    return response;
}

const plainValue = z.union([z.string(), z.number(), z.boolean(), z.null()]);
/**
 * An argument that a tool takes without saying so: a value or a list of values. Anything else counts as not sent, and
 * never makes the call fail. The schema that the client sees leaves it open.
 */
const UNLISTED_ARGUMENT = z.unknown().pipe(z.union([plainValue, z.array(plainValue.catch(null))]).optional().catch(undefined));

server.registerTool(
    "nreki_navigate",
    {
        description:
            "context: task + terms. fast_grep: text/regex. search: concept. outline: path, include_raw:false for ranges. " +
            "prepare_refactor: symbol + defining path before rename. type_graph: type_name. orphan_oracle: unreachable files.",
        inputSchema: z.object({
            action: z.enum(["context", "search", "definition", "references", "outline", "map", "prepare_refactor", "orphan_oracle", "type_shape", "fast_grep", "type_graph"]),
            query: z.string().optional(),
            symbol: z.string().optional(),
            path: z.string().optional(),
            glob: z.string().optional(),
            context_lines: z.number().int().min(0).max(10).optional(),
            ignore_case: z.boolean().optional(),
            regex: z.boolean().optional(),
            symbol_ranges: z.boolean().optional().describe("fast_grep: append [Lstart-Lend] for named symbols."),
            group_by: z.enum(["match", "file", "count", "value"]).optional(),
            terms: z.array(z.string()).optional(),
            limit: z.number().optional(),
            project_root: z.string().optional(),
        }).catchall(UNLISTED_ARGUMENT),
    },
    (args, extra) => withWorkspace(args, async (activeDeps) => {
        const a: JsonObject = args;
        const params: NavigateParams = {
            action: args.action, query: args.query, symbol: args.symbol, path: args.path, limit: args.limit,
            include_raw: optBool(a.include_raw), kind: optStr(a.kind), signatures: optBool(a.signatures),
            refresh: optBool(a.refresh), auto_context: optBool(a.auto_context), depth: optStr(a.depth),
            type_name: optStr(a.type_name), walk_depth: optNum(a.walk_depth), direction: optStr(a.direction),
            max_nodes: optNum(a.max_nodes), token_budget: optNum(a.token_budget), offset: optNum(a.offset), revision: optStr(a.revision),
            glob: args.glob, context_lines: args.context_lines ?? optNum(a.context) ?? optNum(a["-C"]),
            ignore_case: args.ignore_case, regex: optBool(a.regex), group_by: optStr(a.group_by),
            symbol_ranges: args.symbol_ranges,
            terms: args.terms,
        };
        return wrapWithCircuitBreaker(
            activeDeps.circuitBreaker,
            "nreki_navigate",
            args.action,
            () => handleNavigate(args.action, params, activeDeps),
            undefined, undefined, activeDeps.chronos,
        );
    }, toolUseIdOf(extra)),
);

// ─── Tool 2: nreki_code ───────────────────────────────────────────────

server.registerTool(
    "nreki_code",
    {
        description:
            "read: offset (1-based), limit or since:receipt. compress: focus + optional search_text. " +
            "batch_edit: edits checked together, nothing is written on error. patch: search_text + replace_text, symbol optional if unique. " +
            "Empty replacement deletes. undo: path. filter_output: output.",
        inputSchema: z.object({
            action: z.enum(["read", "compress", "edit", "batch_edit", "undo", "filter_output"]),
            path: z.string().optional(),
            offset: z.number().optional(),
            limit: z.number().optional(),
            symbol: z.string().optional(),
            focus: z.string().optional(),
            mode: z.enum(["replace", "insert_before", "insert_after", "patch"]).optional(),
            new_code: z.string().optional(),
            search_text: z.string().optional(),
            replace_text: z.string().optional(),
            edits: z.preprocess(
                (val) => {
                    if (typeof val !== "string") return val;
                    try { return JSON.parse(val); } catch { return val; }
                },
                z.array(z.object({
                    path: z.string(),
                    symbol: z.string().optional(),
                    new_code: z.string().optional(),
                    mode: z.enum(["replace", "insert_before", "insert_after", "patch"]).optional(),
                    search_text: z.string().optional(),
                    replace_text: z.string().optional(),
                }))
            ).optional(),
            output: z.string().optional(),
            project_root: z.string().optional(),
        }).catchall(UNLISTED_ARGUMENT),
    },
    (args, extra) => withWorkspace(args, async (activeDeps) => {
        const a: JsonObject = args;
        const params: CodeParams = {
            action: args.action, path: args.path, symbol: args.symbol, focus: args.focus, mode: args.mode,
            new_code: args.new_code, search_text: args.search_text, replace_text: args.replace_text,
            edits: args.edits, output: args.output,
            offset: args.offset, limit: args.limit,
            compress: optBool(a.compress), level: optStr(a.level), tier: optNum(a.tier), max_lines: optNum(a.max_lines),
            auto_context: optBool(a.auto_context), compute_diff: optBool(a.compute_diff),
            _nreki_bypass: optStr(a._nreki_bypass), max_cross_file: optNum(a.max_cross_file),
            walk_depth: optNum(a.walk_depth), since: optStr(a.since), force: optBool(a.force),
        };
        return wrapWithCircuitBreaker(
            activeDeps.circuitBreaker,
            "nreki_code",
            args.action,
            () => handleCode(args.action, params, activeDeps),
            args.path ?? args.edits?.[0]?.path,
            args.symbol ?? args.edits?.[0]?.symbol,
            activeDeps.chronos,
            args.action === "edit" || args.action === "batch_edit" ? JSON.stringify(args) : undefined,
        );
    }, toolUseIdOf(extra)),
);

// ─── Tool 3: nreki_guard ──────────────────────────────────────────────

server.registerTool(
    "nreki_guard",
    {
        description:
            "pin text, unpin index, set_plan path, memorize text, engram path/symbol/text. reset: circuit breaker. " +
            "audit: repo, HTML path or url. Non-loopback requires allow_remote:true and NREKI_AUDIT_ALLOW_REMOTE=1.",
        inputSchema: z.object({
            action: z.enum(["pin", "unpin", "status", "report", "reset", "set_plan", "memorize", "audit", "engram"]),
            text: z.string().optional(),
            path: z.string().optional(),
            symbol: z.string().optional(),
            index: z.number().optional(),
            project_root: z.string().optional(),
            allow_remote: z.boolean().optional(),
        }).catchall(UNLISTED_ARGUMENT),
    },
    (args, extra) => withWorkspace(args, async (activeDeps) => {
        const a: JsonObject = args;
        const { action, text, index, path: guardPath, symbol } = args;
        const viewports = Array.isArray(a.viewports)
            ? a.viewports.filter((n): n is number => typeof n === "number" && Number.isFinite(n))
            : undefined;
        const params: GuardParams = {
            action, text, index, id: optStr(a.id), path: guardPath, url: optStr(a.url),
            allow_remote: a.allow_remote === true,
            allow_external_fonts: optBool(a.allow_external_fonts),
            viewports,
            symbol,
        };
        return wrapWithCircuitBreaker(
            activeDeps.circuitBreaker,
            "nreki_guard",
            action,
            () => handleGuard(action, params, activeDeps),
            undefined, undefined, activeDeps.chronos,
        );
    }, toolUseIdOf(extra)),
);

// ─── Claude Code's hooks (hooks/host-hooks.ts) ────────────────────────

/** A hook never moves the session to another project: what happens outside the active one is not NREKI's to check. */
async function runHostHook(args: JsonObject): Promise<McpToolResponse> {
    let output: JsonObject = {};
    try {
        const { pending } = await queueWorkspace(async () => {
            const active = currentWorkspace;
            const file = optStr(args.file);
            const ours = active && currentWorkspaceGranted() && (!file || isSameOrInside(path.resolve(file), active.root));
            return { pending: ours ? trackWorkspaceCall(handleHostHook(args, active.deps)) : Promise.resolve({}) };
        });
        output = await pending;
    } catch (err) {
        logger.warn(`Hook skipped: ${(err as Error).message}`);
    }
    return { content: [{ type: "text" as const, text: JSON.stringify(output) }] };
}

server.registerTool(
    HOST_HOOK_TOOL,
    { description: "Called by Claude Code's hooks, not by agents.", inputSchema: z.object({ event: z.string() }).catchall(z.json().optional()) },
    args => runHostHook(args),
);

// ─── Server Startup ─────────────────────────────────────────────────

async function main(): Promise<void> {
    const transport = new StdioServerTransport();
    // The client re-sends the tool list with every request: drop the SDK's no-op fields.
    const sendMessage = transport.send.bind(transport);
    transport.send = message => sendMessage(slimToolList(message));
    let _shuttingDown = false;

    // Every open workspace, the parked ones too: markers, watchers, gopls/pyright (M5).
    const shutdownWorkspaces = (): void => {
        try { currentWorkspace?.shutdown(); } catch { /* swallow */ }
        for (const parked of warmWorkspaces.drain()) {
            try { parked.shutdown(); } catch { /* swallow */ }
        }
    };
    const gracefulShutdown = () => {
        if (_shuttingDown) return;
        _shuttingDown = true;
        shutdownWorkspaces();
        process.exit(0);
    };

    process.on("SIGINT",  gracefulShutdown);
    process.on("SIGTERM", gracefulShutdown);
    process.on("SIGHUP",  gracefulShutdown);
    process.on("exit", shutdownWorkspaces);

    process.stdin.on("close", gracefulShutdown);
    process.stdin.on("end",   gracefulShutdown);

    // ─── Parent Process Watchdog ────────────────────────────────────
    const initialPpid = process.ppid;
    if (initialPpid && initialPpid !== 1) {
        const PARENT_CHECK_MS = 3000;
        const parentWatchdog = setInterval(() => {
            if (_shuttingDown) {
                clearInterval(parentWatchdog);
                return;
            }
            try {
                process.kill(initialPpid, 0);
            } catch (err) {
                const code = (err as NodeJS.ErrnoException).code;
                if (code === "EPERM" || code === "EACCES") {
                    return;
                }
                clearInterval(parentWatchdog);
                gracefulShutdown();
            }
        }, PARENT_CHECK_MS);
        parentWatchdog.unref();
    }

    // The client's roots bound the workspace from now on (see workspaceTarget).
    // A root that is the home folder, above it or hidden in it is not a project.
    const syncClientRoots = async (): Promise<void> => {
        if (pinnedByEnv) return;
        if (!server.server.getClientCapabilities()?.roots) return;
        try {
            const seq = ++rootsQuerySeq;
            const res = await server.server.listRoots({}, { timeout: 2500 });
            await queueWorkspace(async () => {
                if (!await applyClientRoots(res?.roots, seq)) return;
                const current = currentWorkspace;
                if (clientRootDirs.length === 0) return;
                if (current && grantedFolder(current.root)) return;
                await switchWorkspace(clientRootDirs[0], "roots");
            });
        } catch (err) {
            logger.warn(`MCP roots/list unavailable: ${(err as Error).message}`);
        }
    };

    // Tool calls wait for a roots sync in flight (resolveWorkspaceDeps), the first
    // one and each roots/list_changed, instead of running in the old workspace.
    const trackRootsSync = (): Promise<void> => {
        const p = syncClientRoots().finally(() => {
            if (rootsSync === p) rootsSync = null;
        });
        rootsSync = p;
        return p;
    };

    server.server.oninitialized = () => {
        connectedClient = server.server.getClientVersion();
        if (currentWorkspace) currentWorkspace.deps.clientInfo = connectedClient;
        if (!pinnedByEnv && server.server.getClientCapabilities()?.roots) void trackRootsSync();
    };

    server.server.setNotificationHandler(RootsListChangedNotificationSchema, async () => {
        await trackRootsSync();
    });

    liveTransportConnected = true;
    if (currentWorkspace) {
        await currentWorkspace.bootLive();
    }

    await server.connect(transport);

    // v11.2.1: the file watcher starts only after the handshake (not awaited).
    transportReady = true;
    currentWorkspace?.startBackground();
}

// v11.2.1: defensive process-level handlers. The MCP transport speaks
// JSON-RPC over stdio, so any unhandled rejection or uncaught exception
// that escapes a tool handler would otherwise terminate the process and
// surface to Claude Code as a "connection closed: EOF" crash. We log to
// stderr (never stdout — would corrupt JSON-RPC) and keep serving.
process.on("unhandledRejection", (reason) => {
    const detail = reason instanceof Error ? (reason.stack ?? reason.message) : String(reason);
    logger.error(`Unhandled promise rejection (suppressed to keep MCP alive): ${detail}`);
});
process.on("uncaughtException", (err) => {
    logger.error(`Uncaught exception (suppressed to keep MCP alive): ${err.stack ?? err.message}`);
});

void (async () => {
    try {
        await main();
    } catch (error) {
        logger.error(`Fatal error: ${error instanceof Error ? error.message : String(error)}`);
        process.exit(1);
    }
})();
