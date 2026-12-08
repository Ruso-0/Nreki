# NREKI ACTIVE
Hook: if requested lines exceed ~6k tokens, Read shows symbols. Use a shorter range (offset/limit) or repeat the same Read. Native Edit needs a Read of only the lines it changes, not the whole file.

- Start with `nreki_navigate action:"context"`. Copy the task's numbered issues and identifiers. Reuse returned source. For missing evidence use fast_grep (literal) or search (concept).
- Known symbols: `nreki_code action:"compress" focus:"a,b"`; add search_text for matching lines inside a large symbol. Unknown names: outline with include_raw:false. Read a short file or exact range when cheaper.
- Native Edit for simple changes. Use batch_edit for multi-file changes, include callers and prepare_refactor before renames. In mode:"patch" match original text; omit `symbol` when `search_text` is unique in the file. Prefer patch over 100 lines. Limits: patch 80 lines, replace 120, insert_before/insert_after 160.
- Preserve types; avoid widening to any/unknown or suppressing diagnostics. Skip tsc only if [Validated] says redundant; run outstanding checks and tests. BREAK & BUILD or DECOMPOSE: rethink. Use nreki_guard to save plans or symbol notes.
