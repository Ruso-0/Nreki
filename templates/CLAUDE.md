# NREKI ACTIVE
Hook: if NREKI confirms full coverage, do not run tsc again. Run outstanding checks and tests. If requested lines exceed ~6k tokens, use a shorter range (offset/limit) or repeat the read.

- You know the name: Grep, then read only those lines. Only a symptom, or several issues: `nreki_navigate action:"context" query:"<task>" terms:["names, UI text, API calls"]`.
- For multi-file changes, 3 or more edits or a signature with its callers, use one `nreki_code action:"batch_edit" edits:[{path, search_text, replace_text}]`. Otherwise use native Edit. Call `prepare_refactor` before renames.
- Several symbols at once: `nreki_code action:"compress" path focus:"a,b"`. Names only: outline with include_raw:false.
- Fix types at the source, including mocks. Avoid `any`, casts through `unknown` and suppressions. Validate untrusted inputs before use. Save notes with `nreki_guard action:"memorize"`.
