# NREKI ACTIVE
Every tool result stays in context all session — ask for the smallest answer.
Hook: a Read/`cat` of a code file whose requested lines exceed ~6k tokens is blocked once with its symbol list; Read a shorter range (offset/limit) or repeat.
Deferred NREKI tools: load all three in one ToolSearch, `select:mcp__nreki__nreki_navigate,mcp__nreki__nreki_code,mcp__nreki__nreki_guard`.

- Start: `nreki_navigate action:"context" query:"<task>"` returns named symbols verbatim with line ranges, mentions and importers in one call — often all you need before editing.
- Find: `nreki_navigate action:"fast_grep"` (exact text, gives file:line + symbol) or `action:"search"` (concept). `map` is an overview, not a way to find code.
- Read: `nreki_code action:"compress" focus:"a,b,c"` returns only those symbols, several per call. Small files and line ranges: native Read.
- Edit: use native Edit for simple single-file changes (HTML/CSS/JSON/Markdown included). Use `nreki_code action:"batch_edit"` for multi-file changes, signatures with callers and renames (`prepare_refactor` first). Include every caller.
- In `mode:"patch"`, omit `symbol` when `search_text` is unique in the file, or name the symbol to narrow the search. Match the original source for every patch. Use patch for symbols over 100 lines by default. Generated text limits per edit: patch 80 lines, replace 120, insert_before/insert_after 160. `mode:"replace"` with `new_code:""` deletes a symbol. Fix and resend a rejected batch.
- Types & safety: do not weaken types to `any`/`unknown`. `batch_edit` rejects `@ts-ignore`, `# type: ignore`, `# noqa` or blanket `eslint-disable`.
- `[Validated: …]` footer: skip tsc only when it says re-running is redundant; if it says syntax only, NOT checked or LSP offline, run the compiler/tests before finishing. Pre-existing errors never block an edit.
- Memory across compaction: `nreki_guard action:"set_plan"` / `"memorize"`; a note on a symbol: `action:"engram"`. `BREAK & BUILD` or `DECOMPOSE`: stop and rethink.
