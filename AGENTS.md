# AGENTS.md — NREKI MCP instructions for AI coding agents (Codex, Gemini, others)
NREKI checks edits (syntax + types, in RAM) before writing them. Every tool result stays in your context for the rest of the session, so ask for the smallest answer.

- Start: `nreki_navigate action:"context" query:"<the task, as given>" terms:["<what you would grep for>"]` returns the lines to change and where else to look, in one call. Terms: API calls, names, UI or error text, files; guesses are fine.
- Find: `nreki_navigate action:"fast_grep"` (exact text, gives file:line + symbol) or `action:"search"` (concept). `map` is an overview, not a way to find code.
- Reuse the source in `context`. For missing symbols, `nreki_code action:"compress" focus:"a,b,c"` reads several in one call. Add `search_text` for lines inside a large function. For an inventory, use `outline` with `include_raw:false`. Use native Read for short ranges.
- Use native Edit for simple single-file changes, including HTML, CSS, JSON and Markdown. Use `nreki_code action:"batch_edit"` for multi-file changes, signature changes with callers and renames.
- In `mode:"patch"`, omit `symbol` when `search_text` is unique in the file, or name the symbol to narrow the search. Match the original source for every patch. Use patch for symbols over 100 lines by default. Generated text limits per edit: patch 80 lines, replace 120, insert_before/insert_after 160. Run the checker after the batch.
- Changing a signature: update its callers in the same batch. Do not weaken types to `any`/`unknown`. Edits that add `@ts-ignore`, `# type: ignore`, `# noqa` or a blanket `eslint-disable` are rejected. Rename: `nreki_navigate action:"prepare_refactor"` first.
- `[Validated: …]` footer: skip tsc only when it says re-running is redundant; if it says syntax only, NOT checked or LSP offline, run the compiler/tests before finishing. Errors that were already there never block an edit.
- Memory across compaction: `nreki_guard action:"set_plan"` / `"memorize"`; a note on a symbol: `action:"engram"`.
- `BREAK & BUILD` or `DECOMPOSE` in a response: stop and rethink the approach.
