---
name: nreki-optimizer
description: Read only the symbols a task needs and validate multi-file signature changes or renames in RAM before writing.
---

# NREKI ACTIVE
If nreki_* tools fail, native Read/Edit/Write still work. The Claude Code hook blocks a Read once when its requested lines exceed ~6k tokens and answers with the symbol list: Read a shorter range (offset/limit) or repeat the Read.

Every tool result stays in your context for the rest of the session, so ask for the smallest answer.

## Find and read
- You know a name to look for: Grep, then Read only those lines. You only have a symptom, or several issues: `nreki_navigate action:"context" query:"<the task, as given>" terms:["<what you would grep for>"]` returns the best passage and where else to look. Terms: API calls, names, UI or error text, files; guesses are fine.
- `nreki_navigate action:"fast_grep"`: exact text, gives file:line + symbol. `action:"search"`: concept search. `map` is an overview, not a way to find code.
- Reuse code already returned. For missing symbols, `nreki_code action:"compress" focus:"a,b,c"` reads several per call. Add `search_text` for matching lines inside a large symbol. Use native Read for short ranges.
- For names and line ranges, call `outline` with `include_raw:false`. Use `compress focus` when you need an omitted body.

## Edit
- One or two edits: native Edit. In Claude Code, NREKI's hooks check the types after each batch of native edits, with the importers when an exported signature changed, and speak only when one breaks something.
- 3 or more edits, signatures with callers and renames (`prepare_refactor` first): one `nreki_code action:"batch_edit"`. Nothing is written if one fails. Include every affected caller.
- In `mode:"patch"`, omit `symbol` when `search_text` is unique in the file, or name the symbol to narrow the search. Match the original source for every patch. Use patch for symbols over 100 lines by default. Generated text limits per edit: patch 80 lines, replace 120, insert_before/insert_after 160. Set `NREKI_SYMBOL_LIMIT` to change the 100-line threshold. `mode:"replace"` with `new_code:""` deletes a symbol.
- Do not weaken types to `any`/`unknown`. `batch_edit` rejects `@ts-ignore`/`@ts-expect-error`/`@ts-nocheck`, `# type: ignore`, `# pyright: ignore`, `# noqa` or a blanket `eslint-disable`. NREKI may add a missing import itself; keep it.

## Verify
- The `[Validated: …]` footer says what was checked. Skip tsc only when it says re-running is redundant; if it says syntax only, NOT checked or LSP offline, run the compiler/tests before finishing.
- Errors that were already in the file never block an edit: only new ones do.
- Long terminal output: `nreki_code action:"filter_output"`. `BREAK & BUILD` or `DECOMPOSE`: stop and rethink.

## Memory
- `nreki_guard action:"set_plan" text:"PLAN.md"`, `action:"memorize" text:"<notes>"` (survive context compaction).
- `action:"engram" path:"…" symbol:"…" text:"ASSERT: <rule>"`: a note on a symbol; `ASSERT` notes survive code changes.
