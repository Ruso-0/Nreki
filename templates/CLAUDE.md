# NREKI ACTIVE
Hook: native Edit and Write are type-checked afterwards; it speaks only when one breaks something, so do not run tsc for them. Over ~6k tokens of requested lines, Read shows the file's symbols: use a shorter range (offset/limit) or repeat it.

- You know the name: Grep, then read only those lines. Only a symptom, or several issues: `nreki_navigate action:"context" query:"<task>" terms:["names, UI text, API calls"]`.
- One or two edits: native Edit. A multi-file change, 3 or more edits, or a signature with its callers: one `nreki_code action:"batch_edit" edits:[{path, search_text, replace_text}]`, checked before writing. Renames: `prepare_refactor` first.
- Several symbols at once: `nreki_code action:"compress" path focus:"a,b"`. Names only: outline with include_raw:false.
- No new `any`, `@ts-ignore` or lint suppressions. Notes that must survive compaction: `nreki_guard action:"memorize"`.
