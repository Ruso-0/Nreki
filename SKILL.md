---
name: nreki-optimizer
description: Read only the symbols a task needs and validate multi-file signature changes or renames in RAM before writing.
---

# NREKI ACTIVE
If nreki_* tools fail, native Read/Edit/Write still work. While a NREKI server runs, the Claude Code hook blocks a Read of a code file once when its requested lines exceed ~6k tokens (a whole big file or a long offset/limit range), answering with the symbol list: Read a shorter range (offset/limit) or repeat the Read.

Every tool result stays in your context for the rest of the session, so ask for the smallest answer.

## Find and read
- Start: `nreki_navigate action:"context" query:"<the task, as given>"` returns the code the task names (symbols verbatim with line ranges, other mentions, importers) in one call. Often that is all you need to read before editing.
- `nreki_navigate action:"fast_grep"`: exact text, gives file:line + symbol. `action:"search"`: concept search. `map` is an overview, not a way to find code.
- Reuse code already returned. For missing symbols, `nreki_code action:"compress" focus:"a,b,c"` reads several per call. Add `search_text` for matching lines inside a large symbol. Use native Read for short ranges.
- For names and line ranges, call `outline` with `include_raw:false`. Use `compress focus` when you need an omitted body.

## Edit
- Use native Edit for simple single-file changes, including HTML, CSS, JSON and Markdown.
- Use `nreki_code action:"batch_edit"` for multi-file changes, signatures with callers and renames (`prepare_refactor` first). Include every affected caller.
- In `mode:"patch"`, omit `symbol` when `search_text` is unique in the file, or name the symbol to narrow the search. Match the original source for every patch. Use patch for symbols over 100 lines by default. Generated text limits per edit: patch 80 lines, replace 120, insert_before/insert_after 160. Set `NREKI_SYMBOL_LIMIT` to change the 100-line threshold. `mode:"replace"` with `new_code:""` deletes a symbol.
- Do not weaken types to `any`/`unknown`. `batch_edit` rejects `@ts-ignore`/`@ts-expect-error`/`@ts-nocheck`, `# type: ignore`, `# pyright: ignore`, `# noqa` or a blanket `eslint-disable`. NREKI may add a missing import itself; keep it.

## Verify
- The `[Validated: …]` footer says what was checked. Skip tsc only when it says re-running is redundant; if it says syntax only, NOT checked or LSP offline, run the compiler/tests before finishing.
- Errors that were already in the file never block an edit: only new ones do.
- Long terminal output: `nreki_code action:"filter_output"`. `BREAK & BUILD` or `DECOMPOSE`: stop and rethink.

## Memory
- `nreki_guard action:"set_plan" text:"PLAN.md"`, `action:"memorize" text:"<notes>"` (survive context compaction).
- `action:"engram" path:"…" symbol:"…" text:"ASSERT: <rule>"`: a note on a symbol; `ASSERT` notes survive code changes.
