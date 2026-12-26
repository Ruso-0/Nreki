# NREKI — Code navigation and edit checks for AI agents

<p align="center">
  <img src="https://img.shields.io/npm/v/nreki?style=for-the-badge&color=blue" alt="npm version">
  <img src="https://img.shields.io/badge/Tests-2360%2B-brightgreen?style=for-the-badge" alt="2360+ Tests">
  <img src="https://img.shields.io/badge/AHI-9.7%2F10-brightgreen?style=for-the-badge" alt="AHI 9.7/10">
  <img src="https://img.shields.io/badge/Languages-TS%20%7C%20JS%20%7C%20Go%20%7C%20Python%20%7C%20Kotlin%20%7C%20Java%20%7C%20C%2B%2B-blue?style=for-the-badge" alt="Multi-language">
  <img src="https://img.shields.io/badge/Cloud-Zero-orange?style=for-the-badge" alt="Zero Cloud by default">
  <img src="https://img.shields.io/badge/License-Apache_2.0-yellow?style=for-the-badge" alt="Apache 2.0">
</p>

**NREKI checks `edit` and `batch_edit` in memory before writing files.** Use `nreki_code` with `batch_edit` to change a signature and its callers together. A validation error rejects the batch. Read the `[Validated]` footer for the checks performed and the work left to run.

## What's new in 14.4.1

- Projects of TypeScript 6 and 7 are checked with their own rules. NREKI read every tsconfig as TypeScript 5.9 does: with `target: es2026` it refused correct code that uses `Map` or `Promise`, and where `strict` is left out, which those versions turn on, it accepted an implicit `any`. In 10,310 edits compared with the `tsc` of 6.0.3, 7.0.2 and 7.1.2, 5,802 got the same answer before and all but one do now.
- In a monorepo of TypeScript 6 or 7, each edited file goes by its own tsconfig. NREKI used the one at the root for all: it did not look at a rule that only the package turns on, and refused a method of a library that only the package asks for.
- In a monorepo without a tsconfig at the root, as Turborepo leaves it, correct code is no longer refused for an alias of `paths` or for types that only its package has installed.
- In projects of 201 to 1,000 files, an edit that breaks files it does not touch is refused. Some were accepted, above all with `isolatedModules` or `verbatimModuleSyntax` in the tsconfig, or when a refused edit was sent again.
- On Windows, a mistake in a tsconfig no longer stops every edit of its project. And a JavaScript or TypeScript file that stops halfway no longer leaves NREKI without answering.

14.4.0 was tagged on GitHub but never published to npm. 14.4.1 contains all of it:

- `context`, `fast_grep`, `search` and `definition` keep the passwords, tokens and keys of settings files, data and documents out of the conversation, and show `<redacted>` in their place. Earlier versions could show them beside the lines an agent asked for, Kubernetes Secrets included. The code NREKI indexes (`.ts`, `.py` and others) is shown as it is, and so is a file read on purpose. This is a precaution, not access control.
- A patch copied with another indentation goes where it belongs. Before, `edit` and `batch_edit` could leave some of its lines in the wrong column and answer success: of 6,600 statements put back into public Python projects, 1,832 ended up broken or with another meaning, and 5 do now. Patches that do not touch one another go in one `batch_edit`, a Python line out of its place is refused, and files marked `// @flow` can be edited.
- Correct edits are no longer refused for an error that was already there and that TypeScript now words in another way, nor, in a clone without its packages, for types it cannot see. Of 297 correct renames beside an old error, 87 were refused; of 120 commits of this repository checked without its packages, 14 were. None is now. What an edit takes from a missing package cannot be checked until the packages are installed.
- A long run of good edits is no longer taken for a loop. After five edits of one file NREKI refused the next one without looking at it: 582 of 6,679 edits replayed from 100 recorded sessions, and none now. An agent whose edits keep being refused is still warned, and one that keeps making the same change is told so.
- Huge projects no longer run out of memory while NREKI indexes them, which could happen from around 30,000 files. In the TypeScript compiler repository the keyword index takes 105 MB instead of 1,018. NREKI now keeps that index between sessions, except in the very largest projects. In a copy of this repository, the first question after a restart takes half a second instead of three.
- `context` with `terms` also reads the text files NREKI does not index, such as `.sql`, `.yaml` and `.vue`, and names every file that a term names. Files that Git tracks are found even when an ignore rule names them, and code outside functions is no longer left out in files with Windows line endings.

**Upgrade in the same scope you already use.** Run `npx nreki@14.4.1 init --project` in each project installation or `npx nreki@14.4.1 init --global` for a user installation. Restart the editors and agent sessions that use NREKI so they pick up the new server and hook registrations. Use Node.js 22.x from 22.13, or 24 or later.

<details>
<summary>Earlier releases</summary>

**v14.3 — A Windows watcher fix, faster `fast_grep` regex searches and a page audit that takes folders and addresses.**

- On Windows, files left unread for an hour no longer stall startup and the first searches. In the TypeScript compiler repository (42,334 files), a normal start takes 40 % less time. Two writes of the same size in one clock tick are no longer taken for one; before, the index kept the first version until the file changed again.
- `fast_grep` reuses its regex worker and skips files that lack text the pattern requires. In the same repository a warm regex search takes 28 % less time, and 20 % less right after an edit. Pass `symbol_ranges: true` to add the enclosing symbol's lines (`[Lstart-Lend]`) to matches inside named symbols. `NREKI_FASTGREP_INDEX_MB` sets how much search data each project keeps (128 MiB by default, 0 turns it off).
- The page audit accepts the project folder, a folder with an `index.html` or an http(s) address in `path`, and reports only the requests the page made, naming where they were going. The shell hook lets a script through when every file it writes is a document or data file it names. In JavaScript without a tsconfig, a property of a concrete DOM element is no longer reported as a typo (TS2551).

**v14.2 — Checks for native Claude Code edits, patches across declarations and index recovery.**

- [Claude Code hooks](#native-edits-in-claude-code) check for unsafe types and suppressions before native writes, then check the resulting changes together for type errors. They need an active NREKI server.
- `batch_edit` accepts unique patches that span declarations. Changes to a concrete type, an exported member or a parameter are checked individually. An existing `any` elsewhere cannot excuse a new one.
- SQLite's `quick_check(1)` checks the index for structural damage when it opens and before merging a replacement found on disk. If a replacement fails verification, this session stops saving it. The next open attempts recovery. Project memory lives separately in `.nreki/memory.sqlite`.
- 14.2.1: on macOS, a nested Git checkout under a path with two names (`/var` and `/private/var`) is routed to its own workspace, not the parent one.

**v14.0 — Memory in its own file, an operating-system index lock, Rust, and a `batch_edit` that reads the patch.**

- Engrams, `memorize` notes and the plan pointer live in `.nreki/memory.sqlite`, one transaction per change: agent sessions sharing a project see each other's notes at once and never overwrite them. The memory tools answer *saved* only once a change is on disk. Memory from 13.5 and earlier is imported once.
- Saves of the index take a lock the operating system holds for its process. An unreadable `.nreki.db` is never deleted, and a damaged one no longer stops NREKI from starting.
- Rust: tree-sitter-rust 0.23.3, Rust 2024 syntax, crate and module imports, hook v10.
- `batch_edit`: a patch whose `search_text` is unique in the file needs no `symbol`, and a patch keeps its indentation when it starts on a declaration's line.

**v13.5 — Strict contracts and zero-`any` checks, warm workspaces and an optional Rust accelerator.**

- `edit` and `batch_edit` block weakened exported contracts and newly introduced TypeScript `any` or Python `Any` before writing. Existing annotations can stay, and TypeScript mixin constructor signatures are supported.
- Switching projects keeps up to three workspaces warm by default, including the current one. Returning to a project reuses its index and compiler state.
- The npm package runs in JavaScript by default. With Rust installed, run `npm run build:native` in a checkout or `npm --prefix node_modules/nreki run build:native` after a local install to accelerate supported regex searches and vector ranking.
- Run `nreki_guard action:"status"` to see which backend is active.

**v12.5 — one install per user + a Voyage setup card.** Run `npx nreki init` in a terminal: a local setup card opens in your browser (`127.0.0.1`, falling back to the Windows dialog or a hidden terminal prompt) so you can paste and verify your Voyage API key (`~/.nreki/voyage.key`), and NREKI registers once at **user scope** for Claude Code (`~/.claude.json`), Antigravity (`~/.gemini/config/plugins/nreki/`), Cursor (`~/.cursor/mcp.json`), Codex (`~/.codex/config.toml`), and VS Code (`Code/User/mcp.json`), with no per-project `.mcp.json` approval. NREKI works in the project the agent opens: the folder it was started in, the editor's MCP roots, or, for hosts that give neither (Antigravity's global plugin; Cursor may too), the `project_root` the agent passes on its first call. A tool call can never move it outside that workspace, nor onto your home folder, a hidden folder in it, or a system folder.

**v12.4.1 — a box for the Voyage key.** `npx nreki init` asks for your Voyage API key (a small window on Windows, a hidden prompt elsewhere), checks it with Voyage, saves it outside every project (`~/.nreki/voyage.key`) and turns semantic search on for the project. It never asks when an agent runs `init`.

**v12.3.0 — one command installs NREKI.** Run `npx nreki init` in a project: it writes each agent's instructions and registers NREKI as that agent's MCP server (Claude Code, Codex, Antigravity, Cursor, VS Code/Copilot), with the project folder pinned so NREKI indexes the right code. Without agent files in the project it installs for the agents found on your computer. `--voyage` turns on semantic search. `NREKI_PROJECT_ROOT` names the project for hosts that start servers in another folder (measured: Antigravity starts a global plugin's server in the plugin folder). `npx nreki deinit` removes the registrations too.

**v12.2.0 — Spanish/hybrid recall, symbol deletion and opt-in native edit preflight.** This release introduced a local IPC preview for native Claude Code edits. It also added symbol deletion via `mode:"replace"` with `new_code:""` and Spanish-to-English lexical search for common software terms. See [native edits in Claude Code](#native-edits-in-claude-code) for the current defaults.

**v12.1.2 — fixes from an external audit of 12.1.1.**
- Secrets are blanked across a typed or commented initializer before code is sent to the optional Voyage index.
- NREKI never writes its own files (`.nreki/…`) through a link; the installed hook is v4.
- `context` shows an imported helper only from the file that declares it.
- The footer reports importers compiled by another tsconfig, in project mode too.
- Sibling anonymous callbacks keep their own errors in the error baseline.
- See [CHANGELOG.md](CHANGELOG.md#1212---2026-11-14).

**v12.1.1 — context finds every issue, safer by default.**
- `context` searches every issue that names no code: a named type or a capitalized word no longer cancels that search. `path` scopes it.
- Importers are resolved the way the compiler resolves them, tsconfig aliases included, so the footer no longer calls an unchecked importer "no importers".
- Fixes from an external audit:
  - no writes through symbolic links;
  - more sensitive files blocked;
  - secrets blanked before code is sent to the optional Voyage index;
  - auto-heal no longer reports fixes it did not make.
- See [CHANGELOG.md](CHANGELOG.md#1211---2026-11-14).

**v12.1.0 — fewer turns, honest footers.** `nreki_navigate action:"context"` returns, in one call, the code a task names; for a task that names no code it returns the best hits of each issue. The `[Validated]` footer says when re-running tsc is redundant. `Class.method` names work everywhere, and an optional Voyage index adds semantic search. Measured with Codex on two new projects, three pairs each: 33 % fewer tokens, then 1.8 % more (see [Token cost](#token-cost)). Also included are the fixes from two external security and integrity audits. See [CHANGELOG.md](CHANGELOG.md#1210---2026-11-13).

**v12.0.0 — Edit-Safety MCP (BREAKING).** NREKI is an edit-safety layer: it validates and atomically commits agent edits, and provides local code navigation. Host agents bring their own semantic retrieval. **`hybrid_search` (NREKI + BM25 RRF fusion) was removed** — its +10pp recall did not justify the ~4.3× token cost for a use case that does not exist when the agent already has grep. `search` (BM25 keywords + dependency topology, with an optional Voyage semantic index) and `fast_grep` (RAM-resident exact substring) cover local navigation; `nreki_code` batch-edits with in-RAM compiler/LSP validation. See [CHANGELOG.md](CHANGELOG.md#1200) for the migration path. (v11.0.0 removed ONNX embeddings; v12.0.0 removed the hybrid_search fusion — same precedent.)

</details>

<p align="center"><img src="docs/demo.gif" alt="NREKI outline with defect + ghost tags"></p>

## Install

```bash
npm i -g nreki            # installs NREKI, TypeScript compiler API, and Tree-sitter WASM grammars
npx nreki init            # opens the Voyage API key setup box + installs globally for Claude, Antigravity, Cursor, Codex & VS Code
npx nreki key             # re-open the Voyage API key setup box anytime
npx nreki init --project  # install inside the current project folder only (.mcp.json, .codex/config.toml, etc.)
npx nreki init --voyage   # turn Voyage semantic search on explicitly
npx nreki init --no-prompt   # never show the Voyage key box
npx nreki init --agent codex,antigravity   # choose specific agents (claude, codex, antigravity, cursor, cline, copilot, generic)
npx nreki init --dry-run  # preview the plan, write nothing
npx nreki init --no-mcp   # instructions only
npx nreki init --global --migrate-project --dry-run   # inside a project: preview removing its Claude copies now covered by the user-scope install
npx nreki deinit --global # remove NREKI's global + local hooks, instructions and MCP registrations
```

In an interactive terminal, `init` opens the optional Voyage setup screen on `127.0.0.1`. The screen supports English and Spanish and loads its artwork locally. If the browser is unavailable, NREKI opens a window on Windows or prompts privately in the terminal. When you submit a key, NREKI checks it with Voyage. The terminal reports whether it could verify the key and where it saved it. Choose the local-search option or pass `--no-voyage` to keep local search after a restart. With a key already set, leave the field empty to use it. NREKI uses `NREKI_VOYAGE_API_KEY` first, then `~/.nreki/voyage.key`. An explicit opt-in can use `VOYAGE_API_KEY` when both are absent. `--no-prompt` skips the screen.

In a terminal `init` installs at user scope, as above. With `--project` (and when an agent runs `init`), it installs for every agent configured in the project. If there is none, it installs for the agents found on this computer (`~/.claude`, `~/.codex`, `~/.gemini/antigravity`, `~/.cursor`); if there is none either, it writes `AGENTS.md`. Then it prints what is left to do in each agent, such as approving the server in Claude Code or trusting the folder in Codex. Re-running it after an upgrade updates NREKI's own entries to the new version and keeps fields you added; an entry named `nreki` that NREKI did not write is left alone unless `--force`. `npm i nreki` alone does not change the version your agents start: they run the version pinned in these files, and `nreki_guard action:"status"` warns when a pin differs from the running server or from `node_modules/nreki`. A user-scope `init` run inside a project lists that project's Claude files instead of removing them; `--migrate-project` removes them.

| Agent         | Detected in the project via                         | Instructions                                   | MCP registration (project folder pinned by)                 |
|---------------|-----------------------------------------------------|------------------------------------------------|-------------------------------------------------------------|
| `claude`      | `.claude/` or `CLAUDE.md`                           | `CLAUDE.md` block, skill, enforcer hook, `.claude/settings.json` | `.mcp.json` (Claude Code starts it in the project) |
| `codex`       | `.codex/`                                           | `AGENTS.md` block                              | `.codex/config.toml` (`cwd`; Codex reads it only for trusted projects) |
| `antigravity` | `.agents/mcp_config.json`, `.agents/rules/`, `GEMINI.md` | `AGENTS.md` block (always-on rule)        | `.agents/mcp_config.json` (Antigravity starts it in the project) |
| `cursor`      | `.cursor/` or `.cursorrules`                        | `.cursor/rules/nreki.mdc`                      | `.cursor/mcp.json` (`NREKI_PROJECT_ROOT`)                   |
| `copilot`     | `.github/copilot-instructions.md`                   | `.github/copilot-instructions.md` block        | `.vscode/mcp.json` (`NREKI_PROJECT_ROOT=${workspaceFolder}`) |
| `cline`       | `.clinerules`                                       | `.clinerules/nreki.md`                         | by hand: Cline keeps MCP servers in its global settings    |
| `generic`     | none of the above                                   | `AGENTS.md` block                              | by hand                                                     |

The Codex and Cursor entries hold this computer's path to the project: keep `.codex/` and `.cursor/mcp.json` out of git. On Windows every entry launches `cmd /c npx -y nreki@<version>`, because `npx` is a `.cmd` shim there.

Registering by hand works too, from the project folder: `claude mcp add nreki -- npx -y nreki` (Windows: `claude mcp add nreki -- cmd /c npx -y nreki`), or `{ "mcpServers": { "nreki": { "command": "npx", "args": ["-y", "nreki"] } } }` in an MCP client's config. If the client starts servers in another folder, add `"env": { "NREKI_PROJECT_ROOT": "<absolute project path>" }`.

Since 12.2.0 the npm package is **`nreki`**. Releases up to 12.0.0 were published as `@ruso-0/nreki`; if you configured that name, run `npx nreki init` or replace it with `nreki` in your MCP config.

First MCP run indexes the project automatically in the background — `fast_grep` returns RAM-resident substring matches immediately while NREKI's semantic index warms (v11.2.1+). Zero config for TS/JS; point a `tsconfig.json` at your code and NREKI detects the right validation mode.

## How it works

```
AI proposes edit -> NREKI intercepts in RAM -> Compiler/LSP validates
  |                                              |
  |   No errors ----------------------> Two-Phase Atomic Commit to disk
  |   Errors found --> Auto-Heal (TS CodeFix + LSP codeAction, atomic)
  |                        |
  |        Fixed all? ---> Commit to disk
  |        Some remain? -> Full rollback. Disk untouched. Errors returned to agent.
```

Three tools (`nreki_navigate`, `nreki_code`, `nreki_guard`), 26 actions (11 navigate + 6 code + 9 guard), 4 languages (TS/JS, Go via gopls, Python via pyright). Works with any MCP-compatible agent. Apache 2.0.

### Verify the local build

From a source checkout with dependencies installed, run `node scripts/download-wasm.js`, `npm run build` and `node scripts/verify-mcp-workflow.mjs`. The offline check connects to `dist/index.js` over MCP stdio in a temporary TypeScript project. It exercises each advertised action, the native edit hook, an incomplete signature change and its corrected batch. It verifies disk contents, compiles the project and runs the result. It uses local search, without Voyage or a model session.

With Claude Code installed, run `node scripts/verify-claude-preflight.mjs` or pass the path to its executable as the last argument. This starts the actual client in an isolated project with scripted responses from a loopback server. It checks that four rejected edits leave the files untouched and a valid edit lands. It does not measure a model's choices or use a paid model.

Use `nreki_guard action:"status"` to see the workspace's validation mode, accepted and rejected batches, and native preview counts when IPC is active. An idle endpoint does not prove a client has installed the hook. The counters cover this workspace in the running process. A rejected batch can be an input error. Read the returned diagnostic and the validation scope before interpreting a result.

- `fast_grep` accepts `glob:"*.ts"` for filenames or `glob:"src/**/*.{ts,tsx}"` for project-relative paths. `path` further restricts the search. `context_lines:2` adds neighbouring lines around ungrouped hits. The default is zero, with a maximum radius of 10 and up to 80 added lines per answer.
- For literal source, use `nreki_code action:"read" path:"src/cart.ts" offset:12 limit:20`. Line numbers start at 1. Large windows indicate truncation. A range never counts as a full read for edit checks.
- For duplicate names, use `prepare_refactor` with `path` pointing to the definition. Include the callers in the same `batch_edit`. Each patch must supply `replace_text`, even when deleting text with `""`.

The [local test prompt and launch commands](docs/prueba-local-nreki.md) include an optional Claude Code integration check. `node scripts/benchmark-agent-ab.mjs --batch-probe --self-test` verifies the setup offline. Adding a model in place of `--self-test` runs paid sessions. This particular comparison explicitly asks the assisted agent to use a batch.

### Working with nested Git repositories

If a folder holds a checkout and copies of its files, the parent index can find the copies while the checkout has its own index. This also applies when the parent has no Git metadata. Run `nreki_guard action:"status"` to check `Watched` and the list of skipped repositories.

- To work in the checkout, pass its absolute directory as `project_root` or give an absolute `path` inside it. The checkout must be within a permitted workspace and admitted by the project filters. An absolute path moves the session, and the answer says so: from then on, relative paths and searches use the checkout. An edit whose relative path could mean either folder is rejected. To switch back, pass the parent as `project_root`.
- A checkout the filters leave out, such as a Claude Code worktree under `.claude/`, has no index. Read and edit its files by absolute path. TypeScript validation also checks its local configuration when present. To search it, start NREKI in that folder.
- After visiting multiple checkouts by absolute path, use `project_root` to disambiguate relative edits. For example, to edit `web/src/app.ts` in a nested checkout, name the absolute path of `web` as `project_root` and use `src/app.ts` for both reading and editing.
- When `NREKI_PROJECT_ROOT` pins the server to the parent, start a separate server with the variable set to the checkout. The pin takes precedence over a tool request.
- In `search`, `context` and `fast_grep`, use a relative `path` to restrict results to a file or directory in the active index. An absent path or a nested repository outside the index yields a diagnostic. Use `path:"."` to search the entire active project. `context` still names who imports the code it shows, and the short definitions that code imports, when they are outside `path`. `definition` and `references` show what is inside `path` and list the rest by location.
- Keep all edits of a `batch_edit` within one repository. NREKI rejects a mixed batch before switching projects or writing either file. With an explicit `project_root`, all relative paths use that root.

### Native edits in Claude Code

`nreki init` registers direct MCP hooks for Claude Code 2.1.118 or later. The hooks require a connected NREKI server and a project the server can access. If the server is offline, Claude Code can continue without these checks.

- Before `Edit`, `Write` and `MultiEdit`, NREKI checks for new TypeScript `any` (including `as any`), unsafe uses of `unknown`, JSDoc `{any}`, Python `typing.Any` and suppressions. The hook reports up to eight diagnostics at a time and has a 4 MiB source limit. If the host cannot provide inspectable `MultiEdit` entries, use individual edits or `batch_edit`.
- Keep concrete types, including in tests. Use typed fixtures. For untrusted data, start with `unknown` and narrow it with a predicate or schema before use. Existing annotations and the TypeScript mixin constructor rest signature are allowed. Only newly introduced problems block edits.
- After native edits, NREKI compares the resulting files to their original versions and checks importers when an exported signature changes. Run the appropriate compiler and tests for uncovered files. Bash and PowerShell hooks recognize common source-writing commands such as `sed -i` and `git apply`. Pattern checks cannot cover every script or external write.
- At Stop, NREKI rechecks pending edits and unresolved errors. It can check the whole TypeScript program after an API change. It asks the agent to fix outstanding issues up to three times for the same errors, or ten times total in one turn. After that, it reports what remains to the user and lets the turn end.
- After a compaction, the plan, the notes and the pinned rules come back at once.
- In ten paired Sonnet 5.5 tasks on December 17, 2026, a development build flagged one previously unnoticed duplicate property. Two other warnings involved incomplete changes. In a fourth session the agent used Python `Any` to silence a type error, prompting the stricter checks in this release. No assisted session used `batch_edit`. The measured cost difference was +3% (95% interval −3% to +10%). These results predate the final fixes.
- Set `NREKI_NATIVE_PREFLIGHT=1` on the server for the additional IPC preview of native edits before writing. Use `batch_edit` when changes across files need to pass validation together.

### Token cost

Depending on the client, an agent pays NREKI's three tool definitions (~700 tokens) on every request of a session or once when it looks them up, and every tool result again on each later request. NREKI saves tokens only when it saves more than that: fewer turns and smaller results than the agent's own tools.

- `nreki_navigate action:"context" query:"<the task>" terms:["new Date(", "formatDate"]` searches for the task and for the strings the agent would have grepped for, in one call. It returns about 400 tokens: the best passage, more places to look with their lines, and the terms that appear nowhere. A grep aimed at a known name is still cheaper; `context` pays off when only the symptom is known. Guesses are fine. On 148 issues of 97 repositories never used to design it, with terms written by a model that had not seen the code, every line to change was in the answer or in one named range of 60 lines or less in 22% of the tasks, against 5% from the issue title alone.
- `nreki_navigate action:"context" query:"<the task>"` without terms returns named symbols, their line ranges, field occurrences and importers in one call, in about 400 tokens per issue (900 when the task names the code to change). Pass `token_budget` for more. A short list of issues can share one response budget while NREKI searches each issue. Preserve exact identifiers and example values from the task. For a large function, use the returned source ranges to decide whether a further read is necessary.
- In Claude Code, a new project registration sets `alwaysLoad: true` in `.mcp.json`. A new global registration leaves loading to the client. The installer preserves an explicit user preference on update.
- Use `compress focus:"a,b"` for full symbol bodies and their nearby dependencies. A focus that occupies most of the file can return the whole file. To inspect one branch, use `nreki_code action:"compress" path:"pricing.c" focus:"invoice_price" search_text:"if (region == 217)"`. This returns matching source with up to two adjacent lines on each side and a line range. Exact text takes priority. In C/C++, a single-line lookup can also match tokens with different spacing. Copy a distinctive identifier or the constant as written in the export, including hexadecimal notation. Omit `search_text` when the task needs the complete function.
- For an inventory, use `nreki_navigate action:"outline" path:"pricing.c" include_raw:false` to get qualified names and line ranges. Add `query:"invoice"` to filter by part of a name. The default detailed view budgets 4,000 tokens for rows and up to 2,000 for selected bodies on the first unfiltered page. Filtered listings default to 2,000 tokens. A supplied `token_budget` (128–8,000) covers the listing and its bodies. Continue with the returned `offset` and `revision`, keeping the same filter. The outline labels incomplete parser coverage. Consecutive pages and focused reads can reuse the parse of unchanged source in memory.
- On 13 files at `a58bdfa`, detailed outlines in 14.0.0 returned 35,119 tokens in 13 calls. The first paginated implementation took 45,223 tokens in 31 calls. The corrected detailed view took 33,674 tokens in 13 calls. Requesting only names and ranges returned all 683 parsed declarations in 7,404 tokens in 13 calls. The benchmark checks duplicate names and both ends of every inventory range. Reproduce with `node scripts/benchmark-outline-pages.mjs --compact` after building. [Inventory benchmark](scripts/benchmark-outline-pages.mjs)
- An offline MCP benchmark retrieves one named function from each of 12 TypeScript utilities and checks each body against the source. Full files used 25,732 tokens, focused responses used about 3,350, and the exact source ranges alone used 1,760. In a generated C file dominated by one function, retrieving its full body used about 4,670 tokens for a 4,634-token file. Looking up a single branch took about 53 tokens, versus 37 with `rg -n -F -C2`. These figures use `o200k_base` on tool output, including headers and receipts. Run `npm run build` and then `node scripts/benchmark-retrieval-tokens.mjs` with ripgrep on PATH to reproduce the comparisons and see the cost of follow-up calls. [Benchmark](scripts/benchmark-retrieval-tokens.mjs)
- Measured with Codex (2026-11-13) on synthetic TypeScript projects of 30–40 files, three pairs per run. The first run cost 25 % more tokens with NREKI: `read` ignored `focus`, agents re-read what `context` returned, and took extra turns. After those fixes, a pre-registered run was a tie (+0.02 %) and a run on a new project cost +4.97 %: `context` saved the reading turns, but agents sent `batch_edit` alone and ran the checker on the next turn. With `context` now asking for the checker in the same cell, a run on another new project used **33 % fewer tokens**: 225,391 vs 336,643, 12 vs 18 turns, NREKI ahead in all 3 pairs, all 6 solutions correct. Every NREKI session took the minimum 4 turns: checker, `context`, `batch_edit` plus checker, answer. That is one project and three pairs: a measurement, not a guarantee. On a third new project (42 files) the published 12.1.0 cost 1.8 % more. In two of its three sessions `context` let one capitalized word ("Station", a type) stand for the whole task and returned none of the files to fix. 12.1.1 searches every issue that names no code. One pair on yet another new project, run on the 12.1.1 code before release, used 40.85 % fewer tokens: 449,645 vs 760,190, 21 vs 36 turns, both solutions correct. That is one session per arm, and the agents delegated differently. All runs after the fixes had the optional Voyage index on (see Privacy). In that last pair it made no query, so the default, `context` with BM25 alone, has not been measured on its own.

For a full-session test on a generated C export, run `node scripts/benchmark-agent-ab.mjs --self-test --reference-build PATH` after building. Give the path to a separate built NREKI package. This offline check exercises each build's own installation and read hook. The live command `node scripts/benchmark-agent-ab.mjs --model MODEL --task c-export --runs 5 --reference-build PATH` starts 15 sessions across the native client, reference build and current build. It uses isolated project settings, local indexing, and requires authentication available in the clean client environment. It checks the answer, exact line and unchanged source, and reports requests, tool actions, excerpt responses from `context`, cache usage, tokens and reported USD per verified solution. Omitting `--reference-build` retains the two-arm bare-mode trial. [Session benchmark](scripts/benchmark-agent-ab.mjs)

If `context` finds no indexed evidence, it checks for one explicitly named C/C++ source above the 500,000-byte indexing limit. Up to 2 MiB, a named function and a single backticked expression or numeric term can yield source excerpts in that same response. Larger files and ambiguous requests get the commands for direct `outline` or `compress`. This on-demand lookup honors project exclusions and leaves the export outside the search index.

For static source exports, set `NREKI_SEMANTIC=off` in the MCP server environment to keep indexing local. The client still receives the requested snippets. A literal match can occur in a comment or string. Inspect the containing function before drawing conclusions that depend on control flow. If the export changes between pages, a continuation carrying its `revision` returns the new first page and tells you to discard the previous pages. A bare `offset` always refers to the current source. When a symbol falls beyond the 2,000-symbol parser cap, search the export directly. Keep durable renames in the project that generates the export.

## Highlights

- **Atomic multi-TextEdit healing.** When gopls or pyright proposes a quickfix with coupled edits (import + usage), NREKI applies every TextEdit of the chosen action together with per-file savepoints and bottom-up offset ordering. No more doom-loop retries where only the import lands and the usage stays broken.
- **Tolerant Patch mode.** `nreki_code action:"edit" mode:"patch"` now retries with indent-flexible matching when the exact-indent search fails and the content is unique. The literal-`$` guarantee is preserved end-to-end (no V8 `$&` / `$$` substitution surprises).
- **Cognitive Enforcer.** Agents can't `batch_edit` blindly - every edit in a batch is validated against a per-file passport (outline seen? symbol focused?). The v10.5.7 fix closed a bypass where 2+ edits could smuggle blind mutations through.
- **TTRD Bounties.** Successful strict-type restoration reports the exact CFI (Cognitive Friction Index) discount to the agent. Pavlovian reinforcement that actually quantifies what improved.
- **Defect radar + ghost oracle.** Four inline detectors and a 0-ext-refs tagger run during `outline` - free signals, no extra tool call.
- **Executable engrams.** Pin insights to symbols. Engrams prefixed `ASSERT` survive AST mutation; everything else invalidates on body change so memory can't go stale.

## Language support (Validation + Auto-heal)

| Language | Validation | Auto-heal |
|----------|------------|-----------|
| TypeScript / JavaScript | Full (TS Compiler API) | TS CodeFix API |
| Go | gopls LSP sidecar | codeAction (atomic) |
| Python | pyright / basedpyright LSP sidecar | codeAction (atomic; basedpyright only — plain pyright validates without healing) |

### What an accepted edit was checked against

Semantic checking is on whenever the project root has a `package.json`, a `tsconfig.json`/`jsconfig.json`, a Python marker (`pyproject.toml`, `requirements.txt`, `setup.py`, `Pipfile`) or a `go.mod`; without one, edits get the syntax check only. The `[Validated: …]` footer of every edit states what ran for that edit.

| Project | Checked together with the edit |
|---------|--------------------------------|
| TypeScript, up to 200 files | the edited files and their direct importers (up to 50) |
| TypeScript, 201–1000 files | the whole program |
| TypeScript, over 1000 files | the edited files and their direct importers (up to 50) |
| Go | the edited files, the other files of their package and the files that import them (up to 50) |
| Python | the edited files and the files that import them (up to 50) |

NREKI checks TypeScript with its own compiler, version 5.9. In a project of TypeScript 6 or 7 it applies the defaults of that version and reads its library files, but never runs it. Until the packages are installed, methods newer than 5.9 are unknown. In a monorepo of TypeScript 6 or 7, or without a tsconfig at the root, an edited file goes by the nearest tsconfig that has it. When the one at the root names the file, its rules count, and the footer names any other left to compile.

For Go and Python only the errors an edit adds are fatal: an error that was already there does not block it. Transitive importers are not checked in any row but the second; run the compiler or the tests when the footer says so.

## AST parser coverage

NREKI's tree-sitter parser layer indexes additional languages for
foveal compression + symbol retrieval + semantic-edit syntactic
validation. These languages do **not** have LSP sidecars and
therefore receive no auto-heal; otherwise their files participate
in the retrieval index identically to TypeScript files.

| Language    | Extensions                              | Parser | Foveal | Syntax check | LSP auto-heal | Type Ledger |
|-------------|-----------------------------------------|--------|--------|--------------|---------------|-------------|
| TypeScript  | .ts .tsx .mts .cts                      | ✓      | ✓      | ✓            | ✓ (tsc)       | ✓           |
| JavaScript  | .js .jsx .mjs .cjs                      | ✓      | ✓      | ✓            | ✓ (tsc)       | ✓           |
| Python      | .py                                     | ✓      | ✓      | ✓            | ✓ (pyright)   | —           |
| Go          | .go                                     | ✓      | ✓      | ✓            | ✓ (gopls)     | —           |
| CSS         | .css                                    | ✓      | ✓      | ✓            | —             | —           |
| JSON        | .json                                   | ✓      | ✓      | ✓            | —             | —           |
| HTML        | .html                                   | ✓      | ✓      | ✓            | —             | —           |
| **Kotlin**  | .kt .kts                                | ✓      | ✓      | ✓            | —             | —           |
| **Java**    | .java                                   | ✓      | ✓      | ✓            | —             | —           |
| **C++**     | .cpp .cc .cxx .hpp .hh .hxx .h*         | ✓      | ✓      | ✓            | —             | —           |
| **C**       | .c .h*                                  | ✓      | ✓      | ✓            | —             | —           |

Kotlin / Java / C++ / C activation in v11.0.x covers Android development
(Kotlin app layer + Java legacy + C++ NDK native layer + C NDK code) and the
broader JVM / native cross-platform ecosystem.

> *`.h` headers are routed at parse time: headers containing
> C++ markers (template, namespace, class, `#ifdef __cplusplus`)
> use the C++ grammar; pure C headers use the C grammar. Default
> to C grammar for ambiguous cases.

**Known limitation (v11.0.x):** cross-file import detection for
Kotlin / Java / C++ / C is not yet implemented. Repo-map dependency edges
for files in these languages are intra-file only until v11.0.x.1.

### Known limitations (v11.0.1)

**Android XML manifests and Gradle build files are NOT yet indexed.**
AndroidManifest.xml, resource XMLs (`res/layout/`, `res/values/`, etc.),
and Gradle build scripts (`build.gradle` Groovy DSL) coverage is tracked
for v11.0.2 (see issue #4).

**WASM checksum verification deferred.** Upstream grammar upgrades may not
propagate to vendor `wasm/` directory due to skip-if-exists logic in
`scripts/download-wasm.js`. SHA-256 checksum verification tracked as issue #5.

**chunks table lacks language column.** Retrieval language-aware scoring
requires runtime path extension filtering. Breaking migration tracked as
issue #6 (coordinated with v11.0.2 XML activation due to noise risk
amplification).

**Type Ledger (cross-file architectural dependency mapping) remains
TypeScript-specific by design** - it relies on TypeScript compiler-
derived type information. Multi-language Type Ledger expansion is
tracked under the Phase 8 roadmap.

## Privacy: everything is local unless you opt in

By default no code leaves the machine. `search` can optionally add semantic recall (find code by meaning, even when it shares no words with the question) with your own [Voyage AI](https://www.voyageai.com/) key:

```bash
NREKI_SEMANTIC=voyage              # required for a generic VOYAGE_API_KEY
NREKI_VOYAGE_API_KEY=pa-...        # a dedicated key enables Voyage at MCP startup
NREKI_VOYAGE_MODEL=voyage-code-4   # optional, default shown
NREKI_VOYAGE_MAX_TOKENS=20000000   # optional per-process embedding budget
NREKI_VOYAGE_RERANK=1              # defaults to on with a NREKI-specific key
NREKI_VOYAGE_RERANK_MODEL=rerank-3 # optional model override
```

- A NREKI-specific key enables dense search and reranking at MCP startup. Use `NREKI_SEMANTIC=off` to keep searches local or `NREKI_VOYAGE_RERANK=0` to disable reranking. A generic `VOYAGE_API_KEY` alone requires `NREKI_SEMANTIC=voyage` for embeddings and `NREKI_VOYAGE_RERANK=1` for reranking.
- **What is sent:** eligible chunks are embedded once in the background (relative path, comments and up to 6,000 characters of code). Vectors persist locally in `.nreki.db` across restarts. Searches send the query. Sensitive paths are excluded and recognized secret patterns are redacted.
- With `NREKI_VOYAGE_RERANK=1`, ambiguous searches can also send up to 20 candidate excerpts of 1,200 characters each to Voyage. The order is cached in RAM. `context` reranks each of up to three issues separately; four or more issues share one rerank request. When even the best candidate scores below 0.16, a provisional threshold not yet calibrated on real queries, `search` answers "no clear match" instead of listing weak hits; check with `fast_grep`, which says what it searched. Timeouts (1.8 s), service errors and rate limits retain the local hybrid ranking, and after a 429 reranking stays within the limits that response states. Set the flag to `0` or `off` to disable it. Run `node --import tsx scripts/benchmark-voyage-rerank.mjs --live` to measure cold queries and warm repeats on a labeled synthetic corpus using your Voyage key.
- **Cost:** about one token per 3.5 characters of code, once. A 1M-token repository is roughly $0.12 at voyage-code-4's list price, inside the free tier Voyage gives each account.
- **How results change:** the dense ranking is fused with BM25 (reciprocal-rank fusion), so a chunk BM25 never retrieved can surface. Until indexing finishes, and whenever Voyage is unreachable (2.5 s timeout) or the key is rejected, search answers from BM25 alone and logs the reason once.
- Check Voyage's terms for data retention/training; on self-serve accounts, opting out of training requires a payment method on file.

The web audit (`nreki_guard action:"audit"`) opens a page in your local Chrome, Chromium or Edge, headless and with a temporary profile. With `path`, it serves the project's HTML on a temporary 127.0.0.1 origin and blocks requests to any other origin; secrets such as `.env` are not served. A folder in `path` means its `index.html` (the project folder without one runs the repo audit), and an http(s) address in `path` is taken as `url`. The report names where the page's blocked requests were going; the browser's own background connections are refused too but not counted. With `url`, only loopback addresses are allowed unless the MCP server runs with `NREKI_AUDIT_ALLOW_REMOTE=1` (set it in the `env` block of the server entry) and the call passes `allow_remote:true`. An agent cannot grant itself the first switch. Every connection the audit browser makes goes through a local proxy that checks the address it actually connects to. A local audit reaches only its own loopback origin and port, plus public HTTPS on port 443 with `allow_external_fonts:true`. A remote origin must resolve to public addresses on every connection, so a name that later answers with a private address is refused. A private staging host also needs `NREKI_AUDIT_ALLOW_PRIVATE=1` in the server environment; its addresses and port are then pinned when the audit starts. Link-local addresses, such as cloud metadata endpoints, are always refused. The browser has 30 s to start (`NREKI_AUDIT_STARTUP_MS` sets 1 to 600 s); a start that fails names the stage it reached and shows the last 4 KB the browser printed.

### Memory files are signed

NREKI's memory lives in the project folder: engrams, `memorize` notes and the plan pointer (`.nreki/memory.sqlite`, one transaction per change, so agent sessions sharing a project never overwrite each other's notes), pinned rules (`.nreki/pins.json`), file history and the map cache (`.nreki/`). The agent reads parts of it as its own notes, and a repository could ship such files, so each one is signed with a key kept in your user folder (`~/.nreki/trust.key`, never in a project). A file without a valid signature is never loaded: it is moved to `.nreki/quarantine/` and the index is rebuilt. In `memory.sqlite` every row is signed: rows signed elsewhere are copied to the quarantine and left out.

Upgrading from 13.5 or earlier imports engrams, notes and the plan pointer from `.nreki.db` once. The old image keeps its copy for older versions. To reset the imported memory, close the project's NREKI processes and delete `.nreki/memory.sqlite`. Keep its sibling `memory.sqlite.migration.sqlite`. That signed receipt records the import even if the old index could not be saved.

Upgrading from 12.0.0 or earlier quarantines your old memory once. To restore it, run `npx nreki trust-db` in a terminal with the agent session closed: it lists the engrams, notes and pins it found and restores them only after you type `yes`. Without an interactive terminal it refuses, so an agent cannot run it on its own.

## Docs & links

- **[CHANGELOG.md](CHANGELOG.md)** - full version history (every patch, every release, every test count).
- **[templates/CLAUDE.md](templates/CLAUDE.md)** - optimized instructions auto-installed by `npx nreki init`.
- **Issues / ideas** - GitHub Issues on this repo.

## License

Apache 2.0. NREKI runs locally, with optional Voyage embeddings and reranking.
