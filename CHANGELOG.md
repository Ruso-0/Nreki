# Changelog

## [14.5.0] - 2026-12-26

**Upgrade.** For a project installation, run `npx nreki@14.5.0 init --project` in that project. For a user installation, run `npx nreki@14.5.0 init --global`. It puts the new hook, v12, in the place of the old one. Restart the editors and agent sessions that use NREKI.

- **`fast_grep` and `context` say how many matches there are.** When there were many, the number was that of the ones NREKI had looked at, and an agent could take it for all of them. In the code of the TypeScript 7 compiler, 5,203 Go files, `fast_grep` found 341 lines with `Transform`, and there are 1,419. With `limit: 1` it said 1. Of 48 searches compared with ripgrep, the total was right in 46, and in 17 with `limit: 1`; now it is right in all of them, both ways. The lines that `context` counts for each term were right in 39 of 44, and are in all. After the matches that it shows, `fast_grep` names up to 40 files with the others, says how many each one has and how many files are left. The 48 answers take 2 % more tokens in all.
- **Many edits sent at once all go in.** When more than ten came together, or two for the same file, NREKI refused some without looking at them. It then took those refusals for a loop: it told the agent to stop and ask the human, and refused the next good edit of any file. The edits of a project now wait their turn, in the order they came. An edit that waits for 45 seconds, or that the client cancels while it waits, is not written, and its answer says so.
- **Wrong edits sent together count as one failure.** Twelve edits with the same mistake in one turn also ended in "stop and ask the human", before the agent had read the first answer. What fails before the agent can have read the last failure now counts with it. An agent that repeats a mistake after it was told is still stopped.
- **The report counts the errors that the project has.** `nreki_guard report` could say that a project without errors had four and that the session was degrading it, or that one with fifty had none. It showed the length of the list that NREKI compares an edit with: the errors of the last files it had looked at, and those of tests that the tsconfig leaves out. The "Global Tech Debt" that it saved was added up from that. The report now asks TypeScript about every file that the tsconfig selects, and gives the errors that `tsc -p` finds, the ones there would be without the edits of the session, and the change since the first count. When `tsc` does not show some of them until others are fixed, it says how many. The "Type Safety" score of `nreki_guard audit` goes by the same number. In a project of more than 1,000 files, without a tsconfig or without its packages installed, both say that the errors were not counted, and why. In a trial of 22 steps against `tsc`, 14.4.1 gave a wrong report in 15 and this version in none. The report takes as long as `tsc` does.
- **The shell hook lets a command write source files outside the project.** The hook refuses a shell command that writes a source file, because NREKI cannot check that write. It also refused scratch scripts and files of other folders, which NREKI does not check in a native edit either, and the agent had to write the command again: on one computer, that was 83 of its 85 refusals. The hook now follows the folders, variables and quotes of the command, in Bash and in PowerShell, and lets it through when everything that it writes, copies or moves lands outside the project. If the command also runs a script that it has just written, the files that the script writes count too. What the command leaves open is refused as before: a folder it may not have reached, a variable with no known value, a name that another program gives. Of 15,701 commands from real sessions, 14.4.1 refuses 1,388. The hook now lets 835 of them through, and refuses none that 14.4.1 lets through. It also sees a write that it used to miss: a PowerShell text between `@"` and `"@` that goes to a source file.
- **`edit` and `batch_edit` put in a missing `override` or `Promise<void>`.** With `noImplicitOverride` in the tsconfig, they refused a method that overrides another without saying so. They also refused `new Promise(resolve => resolve())`, for which TypeScript asks `new Promise<void>`. NREKI now adds the word, as it adds a missing import, and its answer says so.
- **`type_shape` works in projects of more than 1,000 files.** It answered that the symbol did not exist. In any project it now goes by the tsconfig of the file's own package: for a type that came through an alias of `paths` that only the package has, it said `any`. A class no longer shows its constructor as `new new ()`. In projects of that size `prepare_refactor` looks for the name alone, and now says that TypeScript did not check the list.
- **The hook says what it has not checked.** When TypeScript could not start, the hook said that it had checked the types of an edit, and it had only read its syntax. It now names the files whose types are left, and checks them when TypeScript starts. It also names a JavaScript file that is left to a tsconfig other than the one at the root.
- **A native edit that weakens an exported type is remembered until the type is repaired.** The hook told the agent, but nothing was left of it for the next session. NREKI now notes it in its history of the file. When a file has gathered enough errors, an agent that reads it with NREKI is told which exports to repair. Any real type settles the note, whoever writes it.
- **`init` leaves a settings file of another shape alone.** With a `.claude/settings.json` that held a list, a text or a number, `nreki init` wrote over it, or said that it had added its hooks when it had not. With a `hooks` entry that Claude Code does not read, it stopped halfway. It now leaves both as they are and says so. Taking the hooks out removes only NREKI's own entries.
- **A `package.json` that starts with a byte order mark is read.** Some Windows programs write that mark. The project then seemed to declare no packages, and NREKI refused edits that use one that is not installed yet.
- **An error that a language server sends without its place is reported.** It raised an exception inside NREKI. It is now shown at the start of the file. A quick fix that cannot be read is left out whole.
- **Damaged notes of the hook no longer stop every read.** The hook stops the first whole read of a large file and lets the next one through. If its notes held a list in the place of an object, it stopped all of them. It now starts the notes again.
- **An entry without a date no longer spoils the monitor's rate.** One such line in the usage log turned the rate and the time left into NaN.
- **NREKI's own code has no `any` left**, nor casts that hide one, in the server, the hook, the tests and the scripts. What it reads from the disk, the network and other programs is checked field by field before it is used.

## [14.4.1] - 2026-12-26

**Upgrade.** For a project installation, run `npx nreki@14.4.1 init --project` in that project. For a user installation, run `npx nreki@14.4.1 init --global`. Restart the editors and agent sessions that use NREKI. 14.4.0 was tagged on GitHub but not published to npm; 14.4.1 contains all of 14.4.0. From 14.3.0 or earlier, upgrade soon: the notes of 14.4.0 say why.

- **Projects of TypeScript 6 and 7 are checked with their own rules.** NREKI checks with TypeScript 5.9, and read the tsconfig of every project as that version does. With `target: es2026` it did not know `Map` or `Promise` and refused correct code, and where the tsconfig leaves out `strict`, which those versions turn on, it accepted an implicit `any` or a `null`. NREKI now looks at which TypeScript the project has installed, or else asks for in its package.json. For versions 6 and 7 it applies their defaults and reads their own library files, as text: it never runs the project's TypeScript. That includes the libraries that a file or a package of types asks for, as the types of Node do. In 10,310 edits compared with the `tsc` of 6.0.3, 7.0.2 and 7.1.2, 5,802 got the same answer before and all but one do now: 7.1 has a new rule for regular expressions. Without the packages installed, methods newer than TypeScript 5.9 (`Map.getOrInsert`) are still unknown. The tsconfig of a project of TypeScript 5 or earlier is read as before.
- **In a monorepo, each edited file goes by its own tsconfig.** NREKI checked every file with the options of the tsconfig at the root and, when there was none, as Turborepo leaves it, also with no options at all. Good edits were refused for an alias of `paths` or for types that only the package has installed, such as those of Node with pnpm, and mistakes that only the package forbids could get in. Now an edited file goes by the nearest tsconfig that has it, as in an editor: a `tsconfig.json`, another of its folder such as `tsconfig.spec.json`, or one that the `tsconfig.json` sends to, as in Nuxt. A tsconfig has the files that it selects and the ones that those import, as in Angular. A file that none has, such as `vitest.config.ts`, can use any installed types and is not held to `rootDir`. This is so in monorepos of TypeScript 6 or 7, also when only the packages have it, and in any monorepo without a tsconfig at the root. In 1,387 edits of small monorepos compared with the `tsc` of 5.9.3, 6.0.3 and 7.1.2, 1,170 got the same answer before and all do now. With 60 files in the package, an edit takes about 0.4 seconds instead of 0.2.
- **What still goes by the tsconfig at the root.** When it names the edited file, its rules count, and the footer names any other left to compile. The files of other packages that use the edited one go by it, and so does every file that is not edited in projects of 201 to 1,000 files; when it finds an error in them, their own tsconfig decides. With TypeScript 5, the tsconfig of a package only decides about the errors that the one at the root gives in its files. When the one at the root only sends to others, in projects of 201 to 1,000 files NREKI checks the edited files alone, and the footer says so, as before.
- **Packages that are linked or referenced are read with the edit.** An edit that added an entry to the `exports` of a package of the monorepo and used it from another one was refused, and one that took out an entry still in use got in: NREKI read the old package.json through the link in `node_modules`. A file that an edit made in such a package had two names, and a good edit that used both was refused. With `preserveSymlinks`, or with the project open through a link, it read the old code too. And the sources of a project in `references` are no longer held to the `rootDir` or the list of files of the tsconfig that references it.
- **An edit that breaks other files is refused in projects of 201 to 1,000 files.** In projects of that size, `edit`, `batch_edit` and the check of native edits could accept an edit whose errors were in files that the edit did not touch. With `isolatedModules` or `verbatimModuleSyntax` in the tsconfig, NREKI looked only at the edited file. In any project it could also miss a file that sees the change through another one, and accept a bad edit when it was sent again after being refused. NREKI now asks TypeScript for every file, as `tsc` does, and TypeScript checks again only the ones the change can affect. With random edits on this repository's code, it accepted 9 bad ones of 106 before and none of 112 now, and it refused no good one. It also looks again at who gets a new file in the place of another, at who imports a `.json` that the edit creates, and at who uses what the declarations of a file do not show, such as a private member that a test reaches with brackets or the value of a constant that an enumeration takes. From the second native edit of a file on, a change of those that broke another file was accepted. The first check of a native edit in a file takes 1.1 to 1.5 seconds there instead of 0.2 to 0.4, and the next one inside a function 0.3 seconds instead of 1.1 to 1.4: eight edits in a row took the same as before. In a project of 856 files, checking an edit of a type that most files use takes 3.6 seconds instead of 0.4, and one inside a function 1.5, as before.
- **A good edit is not refused for the errors of another change.** After an `npm install`, a file that another program had just written, or another `type` or `exports` in a package.json, the errors that came with the change could count as errors of the next edit. NREKI now notes them before it refuses anything.
- **An edit with a mistake gets its errors, not "KERNEL ERROR".** TypeScript itself can fail while it looks for a fix, for instance of one argument too many in a call to a union of functions. It also failed for every edit in some monorepos that have the same version of a dependency installed twice. A missing import is now added though another fix for the same name fails, as with a comment inside an object in code without semicolons, and when an edit lacks two imports, both are added.
- **In projects of more than 1,000 files, a file can be named by its `.ts`.** With an alias of `paths` that leads to a `.ts`, as those of Nx do, every edit of a file with that import was refused with "KERNEL ERROR". With a package of the monorepo that names one in its `exports`, or with `imports`, that import had no types, and mistakes got in. NREKI now finds those files as TypeScript does.
- **In projects of more than 1,000 files, an edit that was refused stays refused.** Once an edit was refused for the errors of the files that import the edited one, NREKI no longer checked those files, and the same edit got in when it was sent again. They are now checked each time.
- **In projects of more than 1,000 files, the hook no longer takes errors for fixed.** After a native edit that broke a file that imports the edited one, the hook told the error. At the next edit it said that the errors were fixed, whether they were or not, and it let the turn end. It now checks those files again until they are right. In projects of this size NREKI looks no further than the files that import the edited one, so the hook no longer says there that `tsc` is not needed: it asks for one run at the end when what a file exports has changed.
- **On Windows, a mistake in a tsconfig no longer stops every edit.** While a tsconfig was half written, or had the marks of a Git conflict, `edit` and `batch_edit` answered "Fatal tool error: Debug Failure" to any edit of its project. NREKI now goes on with what can be read of it.
- **The hook and the footer advise against `tsc` only when nothing is left for it to find.** After an edit that changes what a file exports, NREKI checked the files that import it with the options of the tsconfig at the root. One that broke a rule that only its package has was not told: the hook said that `tsc` was not needed, and the footer of `batch_edit` that it was redundant. With TypeScript 6 or 7, or without a tsconfig at the root, the hook tells it now, and before the turn ends also when the file is used through another one. It tells whom a new file breaks that was waiting for it, and names as not checked the files of other packages that import the edited one by name. Neither the hook nor the footer gives that advice when another package uses what changed, when the tsconfig of a package of TypeScript 5 forbids more than the root, or when the change breaks a test that was written in the same session and only `tsconfig.test.json` has.
- **On Linux, NREKI goes on adding missing imports after a file is deleted.** An edit that uses a name without importing it gets its import added. Once a TypeScript file was deleted, that stopped until the server started again: those edits were refused, and `prepare_refactor` looked for the uses of a symbol without the compiler. It happened when the whole path of the file was in lower case, unless the project's modules are NodeNext.
- **A refused edit no longer spoils the next one of the same file.** NREKI took the refused text back, but TypeScript could go on with what it had read of it. After an edit of another file, a correct edit of the first one could then be refused with "Cannot find name" for a function whose import NREKI adds. `prepare_refactor` could also look for the uses of a symbol in the refused text.
- **JavaScript or TypeScript that stops halfway no longer stops NREKI.** With a file saved, or an edit sent, that ended inside a `catch` with its braces open, the parser could go round for ever. NREKI then answered nothing until it was restarted, and it stopped again at the next start if the file was still there. Now it leaves such a text after a few seconds. An edit is refused with its syntax errors. A file stays searchable as text, and `outline` and `prepare_refactor` say that it was not read to its end.

## [14.4.0] - 2026-12-25

**Upgrade soon.** Earlier versions can put the passwords, tokens and keys of settings files, Kubernetes Secrets included, in an agent's conversation. They can also write a Python patch in the wrong column and answer success. For a project installation, run `npx nreki@14.4.0 init --project` in that project. For a user installation, run `npx nreki@14.4.0 init --global`. Restart the editors and agent sessions that use NREKI. Indexes and memory of 14.3.0 stay valid.

- **`batch_edit` takes an edit at the edge of a declaration together with one inside it.** A patch on the lines before a method and another on its body were refused in one call ("A file-scope patch reaches into…", "crosses the boundary of…"), although their texts were unique and did not touch. Patches that do not touch one another now go in one call, in any order, with the result of sending them one by one. Of 20,200 random batches on open-source code in eight languages, 9.6 % were refused before; of 8,200 now, 0.8 % are. Half of those add an `any` or break a React rule. Most of the others copy a line with part of its indentation and leave in doubt which one it is. Patches that do overlap are still refused, and so is a named replacement or insertion together with a patch that changes the lines around it.
- **A patch written with another indentation takes the file's.** Agents often copy a snippet without the indentation of its first line, or take off what all its lines share, or write two spaces for four, or spaces for tabs. `edit` and `batch_edit` accept such a patch because its lines are the file's, but then left some of them in the wrong column and answered success. In Python that could move code to another block. NREKI now reads the replacement in each way its text allows and writes the one that fits the code around it. We took 6,600 statements out of public Python projects and put them back with another indentation: 1,832 ended up broken or with another meaning before, and 5 do now; 808 were refused, and 179 are.
  - When a Python patch does not tell at which level a line goes, it is refused, and the answer asks for the lines as the file has them.
  - A patch that leaves the code broken as it reads gets a syntax error. NREKI does not look for another reading that happens to compile.
  - The lines inside a text of several lines (a docstring, a template literal, a raw string, a `<pre>`) are part of the text, and do not decide where the code goes. In languages other than Python, what a patch writes inside one stays as given when `search_text` is in the file letter by letter.
  - A line copied with part of its indentation is refused as ambiguous when another line with less of it has the same code.
- **A patch that ends with a line break leaves the next line where it was.** When its text began on the first line of an indented declaration and ended with a line break, `edit` and `batch_edit` removed the indentation of the line after it and answered success. Text copied whole from the file is now replaced exactly as given. Deleting a line from its first character to its line break takes its indentation too, which used to stay in front of the next line. A Python function deleted on its own takes its decorators with it.
- **A patch of a named symbol no longer lands somewhere else.** With `symbol` and a text that ended with the line break after it, the text was not found as given, and a similar place further up could be changed instead, with success as the answer. The blank lines around the symbol now count as part of it. When the text runs further out, the edit is refused and says to leave `symbol` out.
- **A Python line out of its place is a syntax error.** The parser NREKI uses accepts a line that is deeper than its block, or at a level that nothing opened, although Python refuses the file (`IndentationError`). `edit`, `batch_edit` and the check of native edits now refuse it as well, and say which level its block has. Tabs count as Python counts them. Lines that were out of place before the edit do not block it. On 20,272 public files the check flags two, the same two that Python refuses. An answer lists ten errors at most: one line at a wrong level used to repeat its whole block.
- **Flow files can be edited.** In a `.js` file marked `// @flow`, `edit` and `batch_edit` refused correct code: "TS8010 Type annotations can only be used in TypeScript files", or "weakens type safety" for a `mixed`. What TypeScript says of those files no longer blocks an edit. Their syntax is read with Flow's own parser and with Babel's, and it is an error when neither can read it. Both were installed already, with `eslint-plugin-react-hooks`. On the Flow files of a public project, 324 of 372 correct edits were refused before and none of 421 now. All of 158 edits that broke the syntax were refused; 4 of 122 were not before. The mark counts where Flow reads it, in the comments at the top of the file. The types of a Flow file are not checked, and the footer says so.
- **JavaScript files with a function type in their JSDoc can be edited.** For a type such as `/** @returns {function(string): void} */`, `edit` and `batch_edit` failed with "Cannot read properties of undefined (reading 'getText')" on any change to the file.
- **An error that was already there no longer refuses a correct edit.** `edit`, `batch_edit` and the check of native edits refuse only the errors an edit adds, but an old error counted as a new one when TypeScript worded it differently afterwards. That happened when "Did you mean…?" came or went, since only the first ten unknown names get it; when a type was printed with its fields in another order, or with the field or the `undefined` that the edit gave it; when an object or a call lacked less than before; and when the edit renamed the function, the test or the type that the error names. In a copy of this repository without its packages, adding a function to `src/monitor.ts` was refused for a `Buffer` that had always been there. In four packages of public projects, 87 of 297 correct renames around an old error were refused, and none is now. A name that the edit gets wrong is still refused, also when it takes the place of another wrong one.
- **In a clone without its packages, right code is no longer refused for what TypeScript cannot see.** Before `npm install`, TypeScript knows none of the types of the packages and complains of the code around them. `edit`, `batch_edit` and the check of native edits already set aside a missing module or an unknown `process`. They still refused a method that a class takes from a package (`this.emit` in a class that extends `EventEmitter`), a global or a type of Node (`setImmediate`, `BufferEncoding`, `timer.unref()`), the parameters of a function assigned to an object of a package, and a variable that is `undefined` until a package gives it a value. NREKI now drops such an error only when the missing type is its cause: it looks at where the type comes from, and in doubt it asks TypeScript again with that type filled in. Of 120 commits of this repository, checked without its packages, 14 were refused and none is now. Misspelled names, members that the edit takes out, and wrong types between the project's own types are still refused. A member that a class or an interface takes from a package cannot be checked until the packages are there. Nothing changes in a project with its packages installed.
- **A long run of good edits is no longer taken for a loop.** After five edits of one file within 15 calls, NREKI refused the next `edit` or `batch_edit` without looking at it, even for another file, and an agent that went on was told to stop and ask the human. Edits that go in no longer count. The warning comes when five edits of a file have been refused in the last 15 calls. When the same change goes into a file for the third time in 15 calls, its answer says so, in case something keeps taking it out, and nothing is refused for it. A good edit whose answer quotes a saved note such as "Tests failed in CI" no longer counts as a failed one. Replaying 6,679 edits from 100 recorded sessions, the old rule refused 582 and the new one none.
- **An edit checked without the project's compiler takes about 30 % less time.** To compare the types a TypeScript file exports, NREKI builds the code before the edit and after it, and it parsed TypeScript's own libraries for each of the two. Now a file that the edit leaves as it was is parsed once. With this and the other changes since 14.3.0, editing a small file through the server takes 342 ms instead of 489, on a laptop running on battery.
- **Huge projects no longer run out of memory while NREKI indexes them.** From around 30,000 files, the first indexing could end in "JavaScript heap out of memory". The keyword index kept a JavaScript object for every word and pair of words of each function. It now keeps them in shared blocks, one to three bytes per entry. In the TypeScript compiler repository the index takes 105 MB instead of 1,018, and filling it takes 18 seconds instead of 30. Two public projects of 30,236 and 52,577 files, which failed every time, now finish and answer with Node's default memory limit. Answers do not change, and existing indexes stay valid. Projects this large are still too big for the saved keyword index, so the first question of a session rebuilds it: 77 seconds in the larger one.
- **A file that fails halfway leaves nothing in the search index.** If SQLite ran out of memory while saving a file, the words of that file stayed in the index and led to another one. They are now removed, and the log shows the real error.
- **Live Git changes update search results.** The watcher checks the Git index once a second. Staging or untracking an ignored file refreshes both code and text results, even if the working tree is unchanged. An ordinary `git add` or commit changes nothing that NREKI reads, so it checks nothing again. Generated files in `build` and `coverage` stay out unless Git tracks them individually.
- **Passwords, tokens and keys of settings files stay out of answers.** An agent that looked for a port got the lines beside it, password included, in its conversation. `context`, `fast_grep`, `search` and `definition` now show `<redacted>` in place of the value and say so at the end. This covers settings, data and documents: the usual ways to write a secret in YAML, JSON, TOML, INI, properties, XML, SQL, Terraform, Kubernetes, Dockerfiles, shell commands, addresses and Markdown, and the known shapes of tokens and private keys. References such as `${DB_PASSWORD}`, paths, types and translations stay. A block with a hidden value does not count as read. The code NREKI indexes (`.ts`, `.py` and others) is shown as it is, and so is a file read on purpose. A password made only of letters goes where it can be no translation: `POSTGRES_PASSWORD: sunflower`, `--password=sunflower` and `.ini` or `.toml` files. In a plain `password: sunflower` it looks like any other word and stays in view. This is a precaution, not access control.

- **`context` with `terms` also reads the text files NREKI does not index.** It looked only in the indexed code, so it never named a migration in `.sql`, a rule in `.yaml` or a page in `.vue`, and it listed their text as "not in the indexed code". In 2,208 public fixes, 7 % change a file of that kind. Those files are searched as `fast_grep` already did, and also by their name: under the same rules, never indexed, saved or sent to Voyage. The ranking of code does not change, and a document comes after the code that does what it says. The server reads them ahead in the background. An answer waits for them 300 ms at most, and says so when it goes on without them. Keys, passwords and credentials in URLs beside the lines that were asked for are shown as `<redacted>`.
- **`context` names every file that a term names.** With `src/useForm.ts` among the terms, the answer could leave that file out, or list it as missing, when others held the words better. On 10 public issues it left out 5 of the 22 files that were asked for by name and exist, and none now. A name shared by more than three files (`index.ts`) is not listed, nor reported as missing.
- **A file that Git tracks is the project's own.** Git ignores `.gitignore` for a file it already tracks; NREKI did not, and it also skipped every folder named `build` or `coverage`. JSONata's `src/jsonata.js` (the whole library) and prettier's `scripts/build/` could not be found. NREKI now reads the list of tracked files from `.git/index`, without running Git, and indexes the ones those rules hid. Still left out, tracked or not: secrets, dot-folders, `node_modules`, `dist`, `__pycache__`, lockfiles and minified files. When Git's index cannot be read (its version 4, SHA-256 repositories), the rules decide alone, as before.
- **"Do not touch" works for any extension.** `context` respected "do not touch `auth.ts`" for a list of extensions that lacked `.rs`, `.sql` and others.

- **`context` no longer drops code from files with Windows line endings.** With `terms`, code outside functions, such as route registrations or the body of a script, was found and then left out of the answer, sometimes together with the list of candidates. Existing indexes stay valid.

- **Faster restarts after offline changes.** NREKI tries to restore the signed keyword index before scanning the project. It then updates the entries for changed files. A lookup can start the scan while restoration is still in progress.

- **Shared projects keep their keyword index.** When two sessions save the same files with matching hashes and parser versions and neither has stored vectors, the second session leaves the first session's database and index in place. Its usage counters and refreshed file timestamps stay in memory until it saves a change of its own.

- **Lower memory use after saving.** NREKI releases the temporary SQLite image as soon as the write finishes on runtimes that support buffer transfer.

- **Faster literal mentions after editing.** `context` and `fast_grep` remember which files are production files even when edits reorder them. They drop deleted paths, classify paths again when the project root changes and check the current scope on every request.

- **Faster import lookups in `context`.** For JavaScript and TypeScript, NREKI reads each source once per request during import resolution. It reuses a compact table of names and re-exports after verifying the current file contents.

- **Faster context selection.** NREKI skips token counts for excerpts that cannot fit, defers whole-file statistics until after the reply, and keeps exact search in memory when a few chunks contain NUL bytes. If the 600 ms exact search limit is reached, the reply names the terms left unchecked.
- **Faster `context` queries.** NREKI reuses whole-file token counts for unchanged content and scans verified `fast_grep` chunks for exact terms. The caches share the search memory budget. Incomplete or oversized indexes fall back to SQL.
- **Faster first lookup.** After connecting, NREKI can reopen a signed binary keyword index on large projects too. It verifies all indexed rows, rebuilds from the database on a mismatch and saves in short background steps. BM25 filters by permission before selecting the highest-scoring passages.
- **Faster navigation after edits.** For edits to existing files, NREKI updates the affected imports and reuses the dependency graph when the edges stay the same. Changes that can affect resolution across the project still trigger a full rebuild.

## [14.3.0] - 2026-12-21

**Upgrade.** For a project installation, run `npx nreki@14.3.0 init --project` in that project. For a user installation, run `npx nreki@14.3.0 init --global`. Restart the editors and agent sessions that use NREKI.

- **Windows: files left unread for an hour no longer stall NREKI, and edits are no longer lost.** When NTFS last-access updates are on (`fsutil behavior query disablelastaccess` shows 0 or 2), the first read of a file in an hour makes Windows save its last-access time and send a change notice. NREKI's own reads at startup and in searches set off a flood of these notices, and the watcher walked folders again and reindexed files for each one. In the TypeScript compiler repository (42,334 files), the first regex search failed after about 31 seconds and the next request had no answer after 90 seconds. On Windows NREKI now keeps one watch handle per folder and skips a notice when only the file's last-access time changed. When no time changed at all, it compares the content before skipping a notice, because two writes of the same size in one clock tick leave the same times. Reindexing a file no longer scans every indexed path or the whole search cache, and a file whose content did not change keeps its indexed chunks. In the same repository no query failed with files left unread for an hour, and a normal start took 22.0 s instead of 36.8 s (−40 %). The previous watcher also lost edits: it took two writes of the same size in one clock tick for one, and the index kept the first version until the file changed again (31 of 3,840 edits in a stress test, 0 now). macOS, Linux and `CHOKIDAR_USEPOLLING` keep the previous watcher.
- **Faster `fast_grep` searches.** The JS path reuses a regex worker and exact token counts. A conservative filter skips scans only when required text is absent. Cached negatives require fresh identity and admission checks. Files modified within two seconds of the original read are reopened, even if their size and timestamps still match. Set `NREKI_FASTGREP_INDEX_MB` to control retained search data per engine (128 MiB by default, 0 to disable). This is a storage budget, not an RSS limit. Measured on Windows in the TypeScript compiler repository, the median warm regex search took 28 % less time, and 20 % less right after an edit; literal searches and `context` stayed within 3 %.
- **Optional symbol ranges.** Pass `symbol_ranges: true` to append inclusive `[Lstart-Lend]` locations to individual matches in named indexed symbols. Default responses stay unchanged. The option adds 25 tokens to the serialized navigation tool definition in our local `o200k_base` measurement. Actual session overhead depends on the client.

From a field report of 2026-12-19: a Claude Code session on a static site, with 14.2.1.

- **Page audit: the project folder and an address in `path`.** The description offers "repo, HTML path or url". The project folder as `path` failed with "Cannot operate on workspace root directly", and `path: "http://localhost:8093/"` became `http:\localhost:8093` and "Path not found"; only `url`, which the tool's schema does not list, worked. An http(s) address in `path` is now that address, a folder is its `index.html`, and the project folder without one runs the repo audit. A subfolder without `index.html` gets an error that says what to pass.
- **Page audit: "Blocked: 11" was the browser, not the page.** Every audit reported 11 or 12 connections "blocked by the audit's network policy (loopback, private or link-local destinations)" without naming any. An empty page got the same count: they were Chrome's own background connections (`www.google.com`, `accounts.google.com`, `update.googleapis.com` and others) refused by the audit's proxy, and none was loopback, private or link-local. The audit now counts only requests the page made and names where they were going. A cross-origin request the audit refuses is listed there, no longer as a failed resource (`net::ERR_BLOCKED_BY_CLIENT`).
- **Shell hook: a script that writes notes is not a source write.** A python heredoc that wrote two Markdown notes was refused because the notes' text named `musica.js`; two similar scripts had passed minutes earlier because their text named no code file. A script now passes when every file it writes is a document or data file it spells out: `open('NOTES.md', 'w')`, `p = 'notes.md'`, `path.join(dir, 'report.json')`, `M + 'MEMORY.md'`. Anything the hook cannot follow is judged exactly as in 14.2.1, where a source file named anywhere in the command counts. That covers a file from `sys.argv` or the environment behind a default, a loop, a function parameter, `+=`, a mode in a variable, `os.replace`, `shutil`, `subprocess`, `exec`, `Path.open`, code inside another shell's quotes, and a quote it cannot close. Across 731 inline scripts from real sessions, it lets through 41 that 14.2.1 refused, all of them writing Markdown, JSON, HTML, CSS or patches, and refuses none that 14.2.1 let through.
- **Shell hook: holes that 14.2.1 already had.** These source writes were let through and are now refused:
  - a mode quoted for another shell (`\"w\"`, `` `"w`" ``, `""w""`, `$'…'`);
  - `open()` whose file is a call (`os.environ.get(…)`);
  - code piped in from a PowerShell here-string (`@'…'@ | python -`).

  The code a command hands to an interpreter is no longer read as shell: `r=>r.ts` in a multi-line `node -e` was taken for a redirect to `r.ts`. That also uncovers a `cat > script.mjs` that a multi-line quote used to hide.
- **JavaScript without a tsconfig: a concrete element's property is not a typo.** `audio.error` on the `HTMLElement` that `getElementById` returns was reported as a new error, TS2551 "Did you mean 'onerror'?", while `audio.load()` and `audio.volume` on the same type (TS2339) were not, as intended for untyped JavaScript. TS2551 on a generic DOM type (`HTMLElement`, `Element`, `Event` and the like) is now skipped when a concrete element or event in lib.dom has that property. A real typo, such as `document.body.hiden`, is still an error.

## [14.2.1] - 2026-12-18

**Upgrade.** For a project installation, run `npx nreki@14.2.1 init --project` in that project. For a user installation, run `npx nreki@14.2.1 init --global`. Restart the editors and agent sessions that use NREKI. 14.2.0 was tagged on GitHub but not published to npm, because two tests failed on macOS; 14.2.1 contains all of 14.2.0.

- **macOS: a nested Git checkout under a path with two names.** macOS gives temporary folders two names, `/var/...` and `/private/var/...`. NREKI compared the client's root and the nested checkout under different names, so it could answer a call with the parent workspace's results, or refuse the nested checkout as a path outside the root. Both names are resolved before routing, and a direct link to a root the client did not share is still refused. The two tests that failed on macOS in the 14.2.0 CI pass on all nine jobs.

## [14.2.0] - 2026-12-17

**Upgrade.** For a project installation, run `npx nreki@14.2.0 init --project` in that project. For a user installation, run `npx nreki@14.2.0 init --global`. Restart the editors and agent sessions that use NREKI to pick up the updated hooks.

- **Index recovery.** SQLite's `quick_check(1)` detects structural damage even when the schema is still readable. NREKI checks the index on open and before merging a replacement found on disk. At startup it attempts to quarantine damaged images in `.nreki/quarantine/` and rebuild the index. If a replacement fails verification during a save, the session stops saving and leaves recovery for the next open. The separate `.nreki/memory.sqlite` holds project memory.
- **Stricter checks on type changes.** NREKI tracks parameters and exported members separately. Moving a legacy `any` to another parameter, weakening a field while fixing another, and returning an opaque type from a public method can now be caught. The TypeScript guard checks local aliases and unsafe assertions in tests as well as production. Narrowing an untrusted input and handling a caught exception remain valid uses of `unknown`. Python checks include aliases from `typing` and `typing_extensions` and single-line forward annotations.
- **Patches across declarations.** `batch_edit` accepts a unique `search_text` covering adjacent methods, a declaration with its comment or parts of neighboring declarations. NREKI checks the enclosing declaration or the file scope as a potential signature change. If a file-scope patch overlaps another edit to the same declaration, split the changes across calls.
- **Direct Claude Code hooks.** With Claude Code 2.1.118 or later and an active server, native edits receive checks without a separate agent tool call.
  - Before writing, NREKI checks `Edit`, `Write` and `MultiEdit` for unsafe types and suppression comments. It shows up to eight diagnostics at a time. The source size limit is 4 MiB. If the client omits the list of `MultiEdit` changes, the hook asks for individual edits or `batch_edit`.
  - Shell checks recognize common Bash and PowerShell source-writing patterns, including `sed -i`, `Set-Content` and `git apply`. They cannot intercept every script or external change.
  - After a batch, NREKI checks related edits and their importers together. It summarizes uncovered files and recommends skipping `tsc` only when the review reports full coverage. `NREKI_NATIVE_PREFLIGHT=1` also enables the optional IPC preview.
  - Stop rechecks pending edits even if the batch event was missed. It continues checking unresolved transitive errors. After three requests to fix unchanged errors, or ten requests in one turn, the hook reports remaining errors to the user and lets the turn end.
  - In a source checkout, `node scripts/verify-claude-preflight.mjs` tests the installed Claude Code client against scripted local responses. It verifies four rejected edits and a successful correction without a paid model call.
- **The plan, the notes and the pinned rules come back right after a compaction.** The tools said so, but only the heartbeat gave them back, 50,000 tokens of NREKI output later.
- **Syntax validation.** TypeScript's parser provides a second opinion when the grammar rejects valid TypeScript or JavaScript. This covers JSX attributes, dynamic import types and variance annotations. CSS checks focus on unclosed constructs. Existing syntax errors are compared with the original text.
- **Missing dependencies.** Declared but uninstalled packages can cause spurious type errors in a fresh clone. NREKI distinguishes those failures from unrelated local errors and inferred `any` from `JSON.parse`.
- **`context` answers are three to six times shorter.** Of what agents read after a `context` with `terms`, it had shown 16%. It now gives the best passage and where else to look, about 400 tokens instead of 1,300; without `terms`, about 400 per issue instead of up to 2,000. With the prices of 20 recorded sessions, on 59 issues of other projects, the cost of reaching all the code to change went from 39% over an agent's own grep and ranged read to 15% with `terms`, and from 90% to 29% without. It is still not cheaper than a well-aimed grep, so the instructions now keep it for tasks whose place is not known. `token_budget` asks for more.
- `read` of a file over 12,000 tokens answers with up to 1,500 tokens and how to read a range, instead of a skeleton of several thousand.
- Shorter instructions reduce the initial Claude Code context. The `context` response suggests `batch_edit` for three or more edits.
- **The project hook works after the agent changes folder.** `nreki init --project` wrote `node .claude/hooks/nreki-enforcer.mjs`; after an agent's `cd src` Claude Code ran it from there and it failed on every call. It now writes `node "${CLAUDE_PROJECT_DIR}/.claude/hooks/nreki-enforcer.mjs"`, and `init` rewrites the old command.
- **A native edit no longer waits for the whole project.** Once the compiler had started, every change on disk re-checked all its files to refresh the error baseline: 1 s after each `Edit` on a 390-file project, during which the next hook waited. The baseline is now taken by the next edit that needs it, and only for the files the change affects.
- The automatic check skips TypeScript diagnostics for Flow files marked `// @flow`. It skips expensive contract comparisons in declaration files while still reporting compiler errors there.
- Require explicit `replace_text` in patches, including deletions. Count the patch payload even if a client sends an extra `new_code`. Report batch outcomes and native preview activity per workspace in `status`.
- Resolve duplicate definitions with `prepare_refactor` and a defining path. Filter `fast_grep` by `glob` before limiting hits. Support optional `context_lines` and literal `read` windows with `offset` and `limit`. Keep type graph contents out of the error heuristic.
- Add an offline MCP verification script and a separate opt-in Claude Code batch probe with project hooks, an isolated session configuration and a compiler and runtime check.
- `context` takes `terms`: the strings the agent would grep for first. In 15 recorded sessions the agent called `context`, waited, and then sent the greps it already had in mind. One call with both returns exact excerpts ranked by the task's words and by exact text, then other candidates with their lines, and names the terms that appear nowhere. A list of separate issues gets twice the room and a place for each; a short file is shown whole. Without `terms`, or when nothing matches, the answer is chosen as before. Design settled on 337 queries from real commits and 112 issues of other projects, then checked once on 148 sealed issues of other repositories with BM25. The original estimate of 23% lower cost used a token model that failed calibration. In a separate comparison of ten short tasks with Claude Code, the assisted setup cost 17% more by geometric mean. Both arms received five complete and five partial verdicts from code review. The protocol did not run tests, and the agent never used `batch_edit` in that comparison.
- Index the whole body of long functions, in passages. Only the first 4,000 characters were indexed, so 38% to 53% of the code of four real projects could not be found by `search` or `context`. Large classes still give only their opening lines; their methods are indexed on their own.
- Keep distinct declarations that share a line in `context`. Limit field locations and partial matches from a warming index when the caller supplies a token budget.
- Reject ambiguous relative writes after multiple checkout changes. Separate a worktree from its own submodules and check its local TypeScript configuration even when the parent has one.
- Clear stale failure counts and let successful terminal runs recover after an error without a file path. Count each recovery once. Show Python traceback locations without charging unrelated exceptions to a shared runner.
- Keep nested Git checkouts in independent indexes. Show skipped repositories in status, switch to an admitted child by explicit root or absolute path, and reject edits across repository boundaries. When an absolute path moves the session into a child, the answer says so, and an edit whose relative path could mean either folder is rejected until a call names one. A checkout the filters leave out, such as a Claude Code worktree under `.claude/`, is read and edited by absolute path.
- Apply the requested path before limiting lexical and vector results, also when the query is an identifier defined elsewhere. `context` with a path still names the importers and the imported definitions outside it. Fast grep checks for an extra hit before reporting truncation. `definition` and `references` also take `path`: it picks the code shown, what lies outside is still listed by location, and a nested repository or a missing path is an error, not an answer from the parent.
- `context` gives whole functions the budget before a partial window of a large one, and a window never repeats a nested function already shown. The best hit of every issue keeps its turn. With a small `token_budget`, the window of the best hit shrinks to fit instead of leaving the answer without code.
- Rank a second function of the same file closer to its own score (×0.7 instead of ×0.55, then ×0.5 instead of ×0.30). Measured with BM25 in two ways. On questions taken from doc comments of five projects, `context` gives the whole function for 222 of 902 instead of 205, with 1% fewer tokens. Asked 337 times with the messages of 221 real commits of six projects, it shows more of the lines they changed in 12 and fewer in none, and leaves out a changed file in 4 and gains one in 1. Rankings with Voyage keep the old factors, which were not measured.
- Preserve late diagnostics in terminal logs, including those of C, C++, Rust, Go, Java and Kotlin compilers, the place of a Python error, which is printed above it, and the totals at the end of a run. Collapse passing tests and measure the complete filtered response. Short logs can pass through without a summary. A test name or a total that mentions failures is not counted as one. A tripped circuit breaker keeps the failure's details in its alert, and closes the code block it cuts.
- Stop waiting for a DevTools port on an explicit browser refusal, even across stderr chunks. Preserve the ordinary startup timeout and profile cleanup.
- Apply the large-read shield even to files with fewer than 100 lines. Limit oversized previews and withhold full-file read receipts for incomplete content.

## [14.1.0] - 2026-12-08

**Upgrading.** For a project installation, run `npx nreki@14.1.0 init --project` in the project. For a user installation, run `npx nreki@14.1.0 init --global`. Restart the editors that use it.

**Measured.** Two A/B runs on a real project (Force Peru), Claude Code with Sonnet 5.5, five paired rounds each. Cost is the CLI's `costUSD`; in our readings the 5-hour quota followed cost, not total tokens.

| Task | Rounds NREKI won | Cost with NREKI | 95 % CI |
|---|---|---|---|
| Three issues spread over several files, exploratory | 5/5 | −27.0 % | −37 % to −16 % |
| Three small issues, each naming its own screen | 2/5 | +12.0 % | −13 % to +44 % |

NREKI pays off when a task needs exploration. On a small, well-located task its fixed cost can outweigh what it saves. Both tasks were solved 10/10 in both arms.

### Context

- **A freshly opened project gets a real answer.** `context` answered from a generic disk match while the index was about to finish. On the first task's queries, its first answer held 0 of the 40 lines the sessions later edited. It now waits within its existing cold-start limit (1.65 s) when the index's measured progress says it will finish in time, and returns the same answer as with a ready index (32.6 of 40).
- **A brief task written as a list of topics is split into issues.** Agents often pass a list like "date formatting, Excel import date parsing, issue date default". Each topic is searched on its own, within one issue's budget.
- **Functions related to a named one come along.** In a small module, sibling functions whose names share the named function's words fill the room left in the answer, up to 360 tokens. Functions that look like they hold secrets are skipped.
- **Very large functions show up to three separate excerpts** instead of one window.
- **Large type declarations no longer crowd out the functions that implement a behavior,** unless the task asks about types or fields.
- **Large named functions show excerpts** around the one term of the task found inside them.
- **Repeated occurrences of a task's term show one source line per file,** within the token cost of the plain list.
- **The header says "partial coverage" when it showed fragments,** instead of "current and complete code".
- **The footer follows `[Validated]`** instead of always asking for the checker.
- **A large C/C++ file the task names gets an answer.** If the file is beyond the index size limit, `context` reads it once (up to 2 MiB, through the same read gate) for excerpts, or points to `outline` and `compress`.

### Outline and compress

- **Compact inventory:** `outline` with `include_raw:false` lists names and line ranges.
- **Paging:** `offset`, `limit` and `token_budget` page the list. The continuation carries a content revision, and the listing restarts at offset 0 if the file changed.
- **Excerpts:** `compress` with `search_text` returns windows around the matching lines. C/C++ matching tolerates different token spacing.
- **Parse cache:** parsed sources are cached by content hash for `outline`, `compress` and engrams.

### Editing

- **`batch_edit` accepts nested edits.** It applies disjoint patches to a function and to functions nested in it in one transaction. It also accepts one `insert_before` together with patches on the same declaration.
- Anchors that overlap or cross a nested boundary still reject the whole batch, and nothing is written.

### Installation

- **Claude Code project entries (`.mcp.json`) get `"alwaysLoad": true`.** NREKI's tools arrive with the first request instead of after a ToolSearch request. A user's own `alwaysLoad` value is kept, and user-scope entries are left as they were.
- **Cursor entries get `"type": "stdio"`.**
- **The Antigravity plugin rule is two lines,** so a project `AGENTS.md` is not injected twice.
- **The CLAUDE.md block is shorter:** 268 tokens (o200k), down from 532. It drops the ToolSearch line, which agents followed even with the tools already loaded, and notes that a native Edit needs a Read of only the lines it changes.
- **Hook v11** adds C/C++ anchors and shows the line range it scanned.
- **Spanish task words** for dates, formats, imports and defaults map to their English code terms.

## [14.0.0] - 2026-12-07

**Upgrading.** Clients are registered with an exact package version. For a project installation, run `npx nreki@14.0.0 init --project` in the project. For a user installation, run `npx nreki@14.0.0 init --global`. Add `--no-prompt` to keep your Voyage settings. Then restart every editor that uses the registration. The installer also updates hook v10. Supported Node.js versions are 22.x from 22.13 and 24 or later.

**Why a major version:** memory moves out of `.nreki.db` into its own file, once and in one direction; the memory tools answer only *saved* or *NOT Saved*; and `batch_edit` finds a patch's target from its text. A 13.5.0 server still running on the same project takes no lock and keeps its memory in `.nreki.db`: notes it writes after the upgrade are not seen by 14.0.

### Memory

- **Memory has its own file: `.nreki/memory.sqlite`.** Engrams, `memorize` notes and the plan pointer are written through `node:sqlite`, one transaction per change, instead of inside the `.nreki.db` image that every save rewrites whole. Two NREKI processes on one project no longer replace each other's notes: before, a process that published an older image erased a note another process had just saved, from the disk and from that process's memory (reproduced with a writer paused mid-save). Every process sees the notes the others save at once, the context heartbeat included, without a restart. Writing a note takes milliseconds, instead of a save of the whole index image.
- **Memory tools say what reached the disk.** `memorize`, `set_plan` and `engram` answer that a change is saved only once it is committed, where another process reads it back at once. Otherwise they answer *NOT Saved* as an error, with the reason (a full disk, another process keeping the file locked for over 2.5 s, the trust key missing), and nothing of the change was applied, in the session or on disk. **Behavior change:** they used to answer saved as soon as a save was scheduled.
- **Upgrade from 13.5 or earlier.** NREKI imports existing notes under project-relative keys and preserves the old image for older versions. SQLite commits the imported rows and a signed receipt in `.nreki/memory.sqlite.migration.sqlite` together, including when the first attempt had to wait for a writer. Keep the receipt when deleting `memory.sqlite` to reset memory. The reset also works when the index could not be saved. An import that a crash interrupts is rolled back and runs again at the next start.
- **Every memory row is signed.** A row this user did not sign (a `memory.sqlite` shipped with a repository) is never shown to the agent: it is copied to `.nreki/quarantine/` and removed, and `npx nreki trust-db` offers it for review. Only the rows found before the copy are removed. Memory is never written through a `.nreki` that is a link; it stays readable and each write says why it failed.
- **Without the persistent trust key** (`~/.nreki/trust.key` unreadable), memory writes answer *NOT Saved* instead of signing with a key no later session has, and nothing is moved to quarantine: the user's notes stay where they are and are read again once the key is back. The index image is neither trusted nor saved over meanwhile.
- **An invalidated engram no longer takes a newer one with it.** `outline` deletes only the revision it examined, code and text: an engram another session rewrote in the meantime, even an `ASSERT` on the same code, stays. It reports how many engrams it really deleted, and when the deletion fails it says they are hidden and retries on the next call.
- **`nreki trust-db`** also offers quarantined `memory.sqlite` copies and restores into the new file. A restoration that could not be written (a locked file, a full disk) is reported, keeps its source in the quarantine to be offered again, and exits with status 1.
- **Two indexes in one folder keep their memory apart.** An index named other than `.nreki.db` (a custom `dbPath`) gets its own memory file and index lock (`.nreki/<name>.memory.sqlite`).
- On case-insensitive filesystems, different capitalizations of `.nreki.db` share a lock and memory even when both sessions open before the first index save.

### Navigation

- **`fast_grep` also searches the project's text files.** It searched the indexed code only, so an agent turned to its own grep for the project's documentation, configuration and scripts. Both modes now also read the project's text files: `.md`, `.mdx`, `.txt`, `.rst`, `.yml`, `.yaml`, `.toml`, `.ini`, `.xml`, `.sql`, `.d.ts`, shell and PowerShell scripts, `.scss`, `.vue`, `.svelte`, `Dockerfile`, `Makefile` and the other names listed in `src/search/text-files.ts`, those in `.github/`, `.gitlab/`, `.circleci/`, `.devcontainer/`, `.vscode/`, `.husky/`, `.changeset/` and `.storybook/` included. Their lines come after the code, under `<text>`, and the header counts them apart from AST symbols ("within 2 AST symbol(s) and 1 text file(s)"). They are never parsed, indexed, stored in `.nreki.db` or sent to Voyage; `search`, `definition`, `references`, `prepare_refactor`, `context` and `map` still read the indexed code only. The project's rules decide what is read: `.gitignore`, build and dependency folders, nested repositories, lockfiles, the index's ignore list and every sensitive path (`.env*`, keys, `.mcp.json`, `.claude/settings*.json`, `.vscode/tasks.json` and the rest) stay out, and so do binary files (a NUL in the first 8 KB) and files over 500 KB. UTF-16 with a BOM, as Windows PowerShell 5.1 saves scripts, is decoded. While the watcher runs, the list and the texts read are kept (up to 32 M characters) and its events keep them current; with no watcher, each search walks the project and reads them again. A `path` that holds only text files (`README.md`, `docs`, `.github`) is searched.
- **Literal `fast_grep` reads whole physical lines.** It searched the code of the indexed declarations, so text beside one on its line was lost: a trailing comment after a one-line declaration (TypeScript, Rust, Go, CSS, Java, Kotlin, C, C++), text running across two declarations, and in C headers the macro before a function (`PyAPI_FUNC(int) Foo(`) or the name a `typedef` gives. On a Python, Go, Rust and C corpus, 16 of 400 random substring searches missed lines that ripgrep finds (155 lines in indexed files); now none does. Literal mode and `regex:true` read the same text and report the same lines; the indexed declarations only name each line's symbol. The index does not change and nothing is reindexed.
- Each indexed file's text is read once, through the gate below, and kept until the file's chunks change; a read that an edit or reindex overtakes is made again. Chunks keep their code as slices of that text, so the indexed code adds little memory.
- **Searches find more and answer sooner.** On 1,068 indexed and 264 text files with the watcher running, as an MCP server runs it, 100 random substrings of those files: 86 found their line with 13.5.0, all 100 now. The median went from 25 to 17 ms (95th percentile 97 → 22 ms), and a search with no hit from 74 to 20 ms. The first search of a session reads every file: 431 ms instead of 162 ms (median of 5 runs), and the texts it keeps take about 10 MB of heap.
- **Previews show the match's whole physical line**, in both modes: a chunk that starts or ends mid-line cut a second declaration or a comment out of it. A match past 160 characters gets a window around it.
- **`limit` counts hits exactly** (a chunk that holds matches whole, and one per file for the lines of the rest), so one file's many matches no longer crowd the others out.
- A multi-line literal query matches across declarations and across the gaps split at 2,500 characters, as regex did; the database no longer joins JavaScript gaps for it.
- **Every file read again at query time goes through one gate.** `regex:true` reopened each stored path with no check: a folder or file swapped for a link after indexing was followed out of the project (a junction to another folder returned that folder's text), a file grown past 500 KB was read whole, and a FIFO put in a file's place hung the search on Linux and macOS. `prepare_refactor` read its candidates with no check at all. Now both `fast_grep` modes, `references` and `prepare_refactor` read through one gate: no folder up to the project root and not the file itself may be a link, the path must not be sensitive, and the file must be a regular file within 500 KB, opened without blocking. The gate also checks the file it opened, not only the folders it checked before: a folder swapped for a link between those checks and the open was followed by the open itself, on every platform (reproduced with a junction on Windows). Linux names the open file (`/proc/self/fd`); on macOS and Windows the path, resolved again after the open, must lead under the project's real path to that same file (device and inode), which leaves a window only for a folder swapped twice more between those two calls. 13.5.0 read files the same unchecked way.
- **Counts say what was read.** A file that cannot be read again (gone, grown past 500 KB, now a link, unreadable) is skipped and counted, in both modes ("2 skipped (…)"). Literal mode used to answer it from its indexed chunks, text the path no longer holds, under a grouped total still called complete. A grouped total over skipped files says "Total over the files read" instead of "(complete)". `group_by` collects up to 100,000 hits; past that it says "Partial total … (stopped at 100,000 hits: narrow the query or path)" instead of calling a cut total exact and complete.
- **`fast_grep` with no hit says what it searched.** It answered "0 matches means absent from indexed files" after listing all 27 indexed extensions (about 120 tokens), which was false for text beside a declaration and for every file NREKI did not index. It now gives the number of indexed code files and of text files searched under the path, the files skipped, and what its rules leave out, in under 85 tokens. A `path` that holds nothing `fast_grep` reads says so. The `search` fallback no longer says "0 = absent" either.
- **`fast_grep`'s header** counts the symbols its lines belong to: one match in a method read "within 2 AST symbol(s)".
- **`references` and `prepare_refactor` find uses outside every indexed declaration.** They picked their candidate files from the identifiers of the indexed chunks and, once that found any, read no other file: in C, a macro before declarations in a header (`PyAPI_FUNC(int) Foo(`) left the header out, so a rename planned with `prepare_refactor` would have missed it. An indexed file whose text holds the name as a word is a candidate too; the word boundary is checked first, so the letters of a short name (`x`, `id`) inside other words do not make every file a candidate to read and parse. Text files are never candidates.

### Index

- **Saves of `.nreki.db` take an index lock.** Two NREKI processes on one project no longer write the index image at the same time: a save takes SQLite's write lock on the empty file `.nreki/index-lock.sqlite`, which the operating system holds for its process. A process that is only suspended keeps it however long; one that dies frees it at once. A save that waits for it does so in the background, and a failed save is reported, never thrown at the caller.
- **A read error never deletes `.nreki.db`.** A file that could not be read (a disk error, a file held by an antivirus) used to be taken for a damaged one: it was deleted and an empty image saved over it, with the memory of older versions inside. It is now left as it is, and the session neither saves over it nor imports from it. A damaged image used to stop NREKI from starting on the project ("file is not a database"); it is moved to `.nreki/quarantine/` with its bytes and the index is rebuilt. An image is moved aside only under the index lock and only while it is still the file examined.
- If quarantine cannot preserve the index, the session serves the rebuilt index from RAM and keeps the original bytes through shutdown. The next session retries recovery. If another process replaces the image during the check, the next session verifies the replacement before importing its memory. If another process moves it away first, the session keeps saving its own index. A damaged file that replaces the index while a session runs is treated like a foreign image: the session stops saving and keeps the file's bytes for the next session to recover. Every save used to fail on it with "file is not a database".
- **Answers from a reconciled index are complete.** Navigation answered within a 1.95 s budget as a whole: a cold dependency graph or a slow Voyage reply replaced the symbols, ranking or exact counts the index already had. Now only the auxiliary stages have a budget, each on its own (the dependency graph, Voyage recall, Voyage rerank), and the answer says what it left out. While the index warms, an answer comes within 2.35 s from what is verified on disk, marked partial.
- **The spectral topology is solved only where it is read** (Bridge Guard, up to 3,000 files), and the map cache is keyed by file content and project manifests, so an unchanged project reuses it.
- **Unreadable folders and files** no longer crash a walk or purge their rows from the index, and a folder recorded for an unreadable `.gitignore` or `.git` no longer marks the index stale every reconciliation.
- **After a refresh, navigation finds the symbol it was asked for** again, never a same-named one in another file.
- **Merging another process's index keeps the revision that matches the file on disk**, whoever indexed it.
- **Project filter.** `.gitignore` rules decide, nested repositories (a folder with its own `.git`) and build or data folders stay out, and folders named `out` or `third_party` are indexed like any other. `target` is left out only at the project root or beside `Cargo.toml`, `pom.xml` or `build.gradle(.kts)`; `vendor` only beside `Cargo.toml`, `go.mod`, `Gopkg.toml`, `glide.yaml` or `composer.json`. A `.gitignore` rule naming such a folder decides for it.
- **The keyword index builds in 12 ms slices** between other work, instead of 64-chunk pages.
- **Secret names are redacted in linear time** before text goes to Voyage: a 40,000-character chunk took 2.4 s.
- **`.htm` pages are indexed like `.html` ones.** The indexer kept whole-line coverage and the 2,000-character gap cutoff for `.html` only: an `.htm` page lost from its chunks the text beside an id element on its line, and its uncovered markup became one unbounded chunk. The index schema moves to 13; on upgrade only `.htm` files are reindexed.

### Rust

- **Rust support.** tree-sitter-rust 0.23.3 ships with the package. Rust 2024 syntax is normalized (`&raw` read as a variable where it is one), edits are syntax-checked against the original so errors on unchanged lines are not blamed on the edit, imports resolve through crates and modules, and `Owner::method` names a method. Hook v10 brings `.rs` files into native-edit preview and large-Read outlines.

### Editing

- **A patch keeps its indentation when it starts on a nested declaration line.** Every replacement line but the first moved left by the symbol's column, in `edit` and `batch_edit`: TypeScript was written misindented, and adding `@property` above a Python method was refused as a syntax error.
- **`batch_edit` finds a patch's target from its text.** In mode `patch` the `symbol` may be left out: a `search_text` unique in the file edits the innermost declaration holding it (under its qualified name, `Cache.save`, with its signature checks), or the file scope when it lies outside every declaration; text that runs across a declaration's edge is refused. Line breaks and spaces that `search_text` and `replace_text` share at their ends do not count: a whole method sent with its final line break edits that method. Text that holds a whole declaration and text around it is refused with remedies that work: name the enclosing symbol, or replace the declaration by name (`new_code: ""` deletes it with its leading comments). A `<top-level>` patch whose text lies inside a declaration edits that declaration instead of being refused. Same-named methods of several classes are told apart by the patch's text in every language. **Behavior change.**
- **A `<top-level>` patch and a named insert, replace or delete** go in one `batch_edit` call when neither reaches the other's lines.
- Mixed batches also work in files that start with a blank line. A patch anchored on an indented method header belongs to that method. An implicit patch spanning two sibling methods reports both names.
- Signature validation tracks each resolved method separately when a batch edits two methods with the same name. A change with unchecked callers is reported against the method whose signature changed.
- **Payload caps follow the mode:** 80 lines for a patch, 120 for a replace (a symbol may have up to 100), 160 for an insert. A replace of a 90-line function was refused by the patch cap. The line break that ends a payload's last line no longer counts as another line: an 80-line patch ending in one was refused as 81.
- **`.htm` files are edited, checked, compressed and mapped as HTML**, as the parser always read them: `edit` refused an `.htm` file ("Unsupported file type for syntax validation"), `batch_edit` and the native-edit hook wrote it with no syntax check, `compress` and `read` used the code paths instead of the HTML view, and `map` listed signatures for it.

### Web audit

- **A browser start that fails says where it stopped.** In CI the audit's browser failed with "did not answer on its local DevTools port within 30 s" alone: the same text for a port file never written, a `/json/list` that never answered and a WebSocket that never opened, and the browser's own output was thrown away. The error now names the stage reached and the time since the start, and holds the last 4 KB the browser printed; a browser that exits says with which code and at which stage. `/json/list` is asked again every 50 ms while it lists no page yet. `NREKI_AUDIT_STARTUP_MS` sets the startup time (1 to 600 s; 30 s by default). Closing waits at most 2 s for the browser, then ends its process tree, instead of waiting with no limit.

### Setup

- `nreki init` and `nreki key` open a bilingual Voyage setup screen with the NREKI logo, key visibility control and a local-search option. The browser loads both SVGs and the stylesheet from the package. The Windows fallback supports display scaling and the same key choices. When Voyage is unreachable, the browser reports that it could not verify the key. The terminal reports the result of saving it.
- The installed editing instructions give the limits for each edit mode. Both the instructions and the MCP startup message explain when a patch can omit `symbol`.
- Cursor and Cline rules no longer carry the two lines that apply only to Claude Code (its Read hook and `ToolSearch`). `init` and `deinit` recognize this version's instruction blocks even where an editor removed the `<!-- nreki:begin/end -->` lines. The Antigravity plugin shows the NREKI symbol, and the setup card's wordmark stays legible whatever the browser's color preference.

## [13.5.0] - 2026-12-05

Hook v9 checks Claude Code’s native writes to Python stubs (`.pyi`) when the server runs with `NREKI_NATIVE_PREFLIGHT=1`. Run `npx nreki@13.5.0 init --global --no-prompt` to update a user-scope installation.

- **A changed tsconfig is re-read.** When `tsconfig.json`, `jsconfig.json` or the server's own config file changes outside NREKI, the kernel reads its options and file list again. Before, it kept checking edits with the options from startup, and the `[Validated]` footer could say a compiler run was redundant when it was not. In hologram mode the hologram's own options stay.
- **`undo` no longer wipes later changes.** If a file changed after the last `nreki_code` edit (an IDE save, a native edit, a formatter), `undo` refuses and says so instead of restoring the backup over that change. `force:true` restores it anyway. **Behavior change** for agents that relied on `undo` after touching the file by other means.
- **Workspace other than Claude Code's folder.** When the server's workspace is not the folder Claude Code runs in (`NREKI_PROJECT_ROOT` on a sub-package, `project_root`, an absolute path in another project, MCP roots), the enforcer hook saw no server: it stopped sizing Reads and recording native reads, and missed a `/clear`. Under Claude Code the server now also leaves a marker in that folder, holding only the read token, and counts the receipts and session bindings the hook writes there. At boot it also removes the expired ones there, as it does in its own folder. After a switch, a relative path in any action is labeled with the workspace it resolved in.
- The session marker is created with mode 0600 from the start, not changed to it afterwards.
- **Regex `fast_grep`.** Files are read and scanned 64 at a time, and the scan stops once the result limit is reached. The regex time limit (1.5 s) applies to each batch, with 15 s in all, instead of 1.5 s for the whole project.
- **Outside changes in project mode** re-check only the changed files and the files they affect, not every file of the project.
- **Voyage redaction.** Before text goes to Voyage, NREKI now also blanks JWTs, Supabase secret keys, npm tokens, SendGrid keys, Slack webhook URLs, Azure `AccountKey=` / `SharedAccessKey=` values, and the values of names such as `SERVICE_ROLE_KEY`, `JWT_SIGNING_KEY`, `hmacKey` and `ENCRYPTION_KEY`.
- **More sensitive files.** `*service-account*.json` (such as `serviceAccountKey.json`), `*firebase-adminsdk*.json` and Azure Functions' `local.settings.json` are treated like `credentials.json`: NREKI does not index, read or edit them. **Behavior change**: edit those files with native tools.
- **Pins after /clear.** Pinned rules are shown again on the first read after a `/clear`, instead of after the next 50 000 tokens.
- **Web audit with `allow_external_fonts`.** The audit's egress proxy opens public HTTPS only to the known font CDNs and to the hosts of the font requests the page made, not to any public host.
- **No new `any` from `edit` and `batch_edit`.** Both now refuse an edit that adds an explicit `any` type in TypeScript (`: any`, `as any`, `any[]`, `Promise<any>`) or an `Any` in Python (`typing.Any`, `t.Any`), and name the file, line and column. Only what the edit adds counts: a file with old `any` stays editable. `Promise.any()`, `z.any()`, `{ any: 1 }`, Python's builtin `any()`, strings and comments are not types. Native edits already refused a new TypeScript `any` and now refuse a new Python `Any` too. **Behavior change.**
- **No type-check off switch under another name.** `edit`, `batch_edit` and native edits also refuse what an edit adds of:
  - a double cast through a top type in TypeScript: `as unknown as T`, `<T><unknown>x`, and the same through `any`, `object`, `{}`, `Object` or `Record<string, unknown>`. A single `as T`, `satisfies` and the casts already in the file pass, and so does a test file, where a mock may cast through `unknown` on purpose. The refusal says how to narrow instead (a type guard, a discriminant, `in`, `typeof`, `instanceof`).
  - JSDoc types that introduce `any` in JavaScript or TypeScript files, including `@type {any}`, `@param {any}`, and `@return {any}` or `@returns {any}`. The guard recognizes nested types such as `{Array<any>}` and the JSDoc wildcards `{*}` and `{?}`.
  - an `Any` in a Python stub (`.pyi`), as in a `.py` file, and a `.pyi` edit that drops any parameter or return annotation (including individual parameters, `@overload` branches, homonymous `Class.method` definitions, and PEP 695 `def f[T](...)` generics). `.pyi` stubs (including `TypeAlias` and `Final` declarations) are indexed across `fast_grep`/`search`/`definition`/`references`/`map`/`context`, isolated from TypeScript homonyms in import resolution, checked against existing `.py` importers in Pyright even when creating the first `.pyi` stub, and traversed for stub-only dependencies in `orphan_oracle`.
  - TypeScript files in projects without a root `tsconfig.json` stay in `"file"` mode even past 1,000 files, enforce any enclosing subproject `tsconfig.json` (e.g. `packages/api/tsconfig.json`) in RAM, never inherit a parent `../tsconfig.json` over a local `jsconfig.json`, check edited `.d.ts` files despite `skipLibCheck`, allow the first native `Write` when `@types/*` packages are installed, and report only importers the compiler or LSP sidecar actually evaluated.
  **Behavior change.**
- **A closed workspace frees its parser.** Each workspace has its own parser sandbox (a tree-sitter parser pool and its queries). Switching away (13.4.3), or a warm workspace closing, left it allocated until the process exited. Closing a workspace now shuts it down.
- **Weakened contracts are rejected before writing.** `edit` and `batch_edit` now reject an edit that loses a concrete exported result or public member type, including changes to `any`, `unknown` or `object`. The diagnostic identifies the affected contract. Python and Go signatures are also checked for lost annotations and newly introduced `Any` or `interface{}`.
  - A new exported function or const is refused when its result (awaited) or its value is one of those top types, including a named empty type (`interface Bag {}`, `Pick<T, never>`). The same check covers named export aliases, default exports, and standalone TypeScript files. A new function can take `unknown` and narrow it. Type predicates (`v is T`) and `catch (err: unknown)` are supported.
  - What counts is what the edit chose. A library alias counts its arguments (`Record<string, unknown>` holds the edit's `unknown`), not what it expands to. A library's own members, index signatures (Express's `ParsedQs`) and type-parameter defaults (`ResBody = any`) do not count, nor do a class's `private` and `#private` members. A class's instance members are checked through its `prototype`, which TypeScript types with `any` for each type parameter: that `any` is not counted either, so a new generic class is not refused.
- **Fewer false type-regression alarms.**
  - Inputs can widen from `Record<string, string>` to `object`, and a function such as `runTask(id: number)` can gain a trailing `opts?: object` parameter. Changing an existing `string` input or a concrete result to `object` is still rejected. Newly added optional metadata is assessed independently of the order of branches in a discriminated union.
  - Mixin constructor signatures can use the single rest parameter `...args: any[]` required by TypeScript (TS2545), including in `abstract new` signatures.
  - A value of a library type whose own members use `any`, such as an Express router, is no longer scored as if the edit wrote that `any`.
  - Go: a type parameter constrained by `any` (`func Map[T any]`) is not an untyped parameter. Generic functions are now checked like other functions, and `interface{}` in a signature is now detected before `)` or a space.
  - Comments in multiline Go signatures and the addition of Python `*args` or `**kwargs` are recognized when checking for lost types.
- **Editing by symbol.** TypeScript abstract classes and their qualified methods can be edited by name. In Python `.py` and `.pyi` files, `compress` shows overload decorators, `insert_before` can add a variant to an overload group, and deleting a variant removes its decorators.
- **React rules follow the JSX runtime.** The sidecar recognizes Solid, Hono JSX and Vue JSX using file pragmas, imports, compiler options and package dependencies. React files retain the conditional-hook check.
- **Incremental monorepo checks.** Edits reuse the enclosing subproject’s TypeScript compilation state. Later validations account for changes to compiler configuration, file membership and on-disk sources.
- **Immediate Python stub resolution.** An importer can use a newly written local `.pyi` before the file watcher reports its creation. The commit rechecks a stub first observed during validation and aborts if its contents have changed.
- **Warm workspaces.** Switching from one project to another (MCP roots, `project_root`, an absolute path) no longer closes the project left behind. It stays open, with its index, its kernel (TypeScript program, gopls/pyright), Chronos and this session's read receipts, and switching back takes it up where it was instead of rebuilding it.
  - Only the current project has a session marker and a native-edit endpoint, as before.
  - `NREKI_MAX_WORKSPACES` (default `3`, the current one included, `1` to `10`) caps how many stay open. Past it, the least recently used one closes. `1` keeps the old behavior.
  - A project closes after 10 minutes unused, at once when the client stops sharing its folder, and when the server exits.
  - A `/clear` that happened while a project was parked drops its read credits and receipts when it comes back.
- **Optional Rust accelerator.** The npm package uses JavaScript by default and includes the Rust sources. With Rust installed, run `npm run build:native` in a checkout or `npm --prefix node_modules/nreki run build:native` after a local npm install. The loader accepts the addon from NREKI’s own `crates/nreki-core/` directory.
  - Regex `fast_grep` scans each batch of files in Rust, in parallel and in linear time, about 3× faster on simple patterns and up to 9× on heavy ones (4 MB projects). The pattern is rewritten with JavaScript's meaning spelled out, so the hits are the same. A pattern the addon takes gets its answer even where JavaScript would hit the 1.5 s limit. Lookarounds, backreferences, `\u`/`\p` escapes, the `u`/`v` flags and a repeated group that can match the empty string stay with JavaScript, and so do, for a pattern that matches line breaks, files with `\r`, U+2028 or U+2029.
  - The Voyage index's top K is computed in Rust with the same scores, to the bit: 7 times faster at 5 000 chunks, 13 times at 50 000.
  - `nreki_guard action:"status"` shows `Accelerator: rust-napi` or `js-fallback`. `NREKI_NATIVE=0` turns the addon off.
  - The regex time limit (15 s in all) also counts the batches the addon scans.

## [13.4.3] - 2026-12-03

13.4.2 was tagged on GitHub but not published to npm. 13.4.3 contains 13.4.2, 13.4.1 and 13.4.0, listed below, plus the changes here. Coming from 13.3.0, run `npx nreki@13.4.3 init` (or `init --global`), as the 13.4.0 upgrade notes say.

- **Failed native reads do not count.** The hook, still `v8`, no longer credits a Read or a shell dump that Claude Code reports as failed in another shape: an error string (`<tool_use_error>`, `Error: …`), content blocks, or `is_interrupt`, `cancelled`, `aborted`, `exit_code` or `status`. A shell command with empty output no longer counts as having shown a one-line file. If you ran `init` from a 13.4.0–13.4.2 checkout, run it again: the server only replaces hooks of an older version, not an older `v8`.
- **Sessions after /clear.** When the server opens another workspace after /clear, that workspace starts from the session of the latest call, not from the session Claude Code was launched with, so reads made before /clear do not count there.
- **`NREKI_EXTRA_ROOTS` survives a roots change.** When the client's roots change, a workspace inside a folder listed in `NREKI_EXTRA_ROOTS` is kept, instead of being switched to the first client root.
- **Audit egress.**
  - IPv4-compatible (`::a.b.c.d`) and SIIT (`::ffff:0:a.b.c.d`) IPv6 addresses are never public, and count as link-local when they embed 169.254.0.0/16. Before, `::7f00:1` (127.0.0.1) passed as a public address.
  - A trailing dot (`example.com.`) names the same host as `example.com`.
  - **Behavior change** for private staging audits (`NREKI_AUDIT_ALLOW_PRIVATE=1`): the page reaches its own host name, or one of the IP addresses pinned for it, on the origin port only. Another internal host name that resolves to the same address, such as another virtual host behind the same ingress, is now refused like any other private destination, so a staging page loses resources it loads from a second internal name.
- **Other tsconfigs (`[Validated]` footer).**
  - The search for files under another tsconfig that reach the edited file now follows `export * as ns from "…"`, `export type * as ns from "…"` and `import defer`, which TypeScript's import scanner misses, and goes through helper files that no config lists, such as a test helper imported by `*.test.ts`. Each file is parsed as its extension says, as tsc does.
  - An edited file that the main tsconfig does not select but another config does is checked under that config, even when both set the same compiler options.
  - In file and hologram mode the footer also says when a file was checked in isolation because the main tsconfig does not select it, as project mode already did.

## [13.4.2] - 2026-12-03

13.4.1 was tagged on GitHub but not published to npm. 13.4.2 contains 13.4.1 and 13.4.0, listed below, plus:

- **Web audit start.** Starting the browser has its own 30 s, and the audit's 25 s now count from the moment its page is connected. Before, both shared 25 s: on one CI job (ubuntu-latest, Node 22) the browser wrote its DevTools port but did not answer before that time ran out, and the only error was "The operation was aborted due to timeout". A browser that does not answer in time now gets "The browser did not answer on its local DevTools port within 30 s", with what to do next. An audit can take up to 55 s in all.
- The audit's temporary browser profile no longer touches the OS keyring: `--password-store=basic` skips the Linux Secret Service, whose D-Bus calls can stall a start for D-Bus's 25 s default timeout, and `--use-mock-keychain` skips the macOS Keychain and its prompt.

## [13.4.1] - 2026-12-03

13.4.0 was tagged on GitHub but not published to npm. 13.4.1 contains all of 13.4.0, listed below, plus this fix:

- **Web audit on Windows.** An audit could fail with `EBUSY: resource busy or locked, open '…\DevToolsActivePort'`: on Windows, Chrome keeps that file open while it writes the DevTools port, and the audit gave up instead of reading it again. It now waits for the file through `EBUSY` and `EPERM`, as it already did while the file did not exist, within the same 25-second limit. The bug dates from 13.3.0 and showed up once in 18 CI jobs (windows-latest, Node 24).

## [13.4.0] - 2026-12-03

Upgrade:

- **Run `init` again.** Run `npx nreki@13.4.0 init` in each project, or `npx nreki@13.4.0 init --global` for a user-scope install. The enforcer hook moves from v7 to v8 and registers new events: PostToolUse for `Read`, `Bash` and `PowerShell`, and PreToolUse for NREKI's own MCP calls. A 13.4.0 server does not accept v7 read receipts, so until `init` runs again, Claude Code's native Reads do not count and NREKI asks for a read over MCP before an edit. A server that finds an older project hook logs a warning; it does not check the user-scope hook.
- The first start re-reads and hashes every indexed file once (new `files.stat_key` column). Later starts skip unchanged files again.
- When `CLAUDE.md`, `AGENTS.md` or another instruction file still holds an older NREKI block, NREKI says so once per session and names the command that updates it (`npx nreki init --project`), or says to edit it by hand when other text is mixed into the block.

Native Reads and sessions:

- **One receipt per Read, for one session.** The hook credits a native Read only after it succeeds (PostToolUse), and only to the session that made it. Each Read writes its own receipt file under `.nreki/receipts/`, authenticated with HMAC-SHA256 by the token of each live NREKI server, so Reads that finish together no longer overwrite each other. A cancelled, failed or non-text Read, or a Read of a file that is gone by then, credits nothing. A line-range Read credits only the symbols inside the range.
- **MCP calls know their session.** Claude Code names each MCP call with `_meta["claudecode/toolUseId"]`, and the PreToolUse hook records that call's session in a one-use binding. Until the first bound call, the server uses `CLAUDE_CODE_SESSION_ID`, and only when the client is Claude Code. Another session on the same project, with its own server, never receives this session's Reads.
- **`/clear` and resume.** When a running server sees a new session, what the previous session read no longer counts: native Read receipts, NREKI reads credited by Chronos and `since:<receipt>` receipts are forgotten, and hints shown once per session are shown again.
- Chronos, which asks for a read before an edit to a high-friction file, accepts the reads the agent already has: a whole native Read (for `edit` and `batch_edit`), the symbols inside a line-range Read, the body that `definition` or `search include_raw:true` showed, and the bodies an `outline` expanded, not those it only listed.
- `batch_edit` across several stylesheets no longer asks for a `compress` read first.
- `deinit` removes NREKI's PreToolUse and PostToolUse hooks in project and user scope, and the `.nreki/receipts`, `.nreki/bindings` and `.nreki/sessions` folders.

Edit safety:

- **Durable commit point.** The kernel records that a batch committed before it removes any backup. A backup it then fails to remove no longer splits the batch. A rollback that cannot restore a file says so and keeps the recovery log; an ordinary write failure still restores every file.
- **Signed recovery log.** The write-ahead log is signed with the local key and names the project and each backup's digest. An unsigned log, such as one committed into a clone, a log for another folder and one whose backup was swapped are set aside, not applied.
- **The `[Validated]` footer accounts for other tsconfigs.** It names the tsconfig the edit was checked under, in project, file and hologram mode. It no longer calls re-running tsc redundant when another tsconfig in the project, such as `tsconfig.test.json`, compiles the edited file under stricter options or holds files outside the main program that import it, also through re-exports and `export *`. When a limit cuts that search short, the footer names the configs it did not search.

Web projects:

- **Audit egress.** Every connection of the audit browser, including redirects, subresources and fonts, goes through a local proxy that checks the address it actually connects to. A local audit reaches only its own loopback origin and port, plus public HTTPS on port 443 with the new `allow_external_fonts:true`; external fonts are blocked by default. A remote origin must resolve to public addresses on every connection, so a name that later answers with a private address is refused. A private staging host also needs `NREKI_AUDIT_ALLOW_PRIVATE=1` in the server environment; its addresses and port are pinned when the audit starts. Link-local addresses, such as cloud metadata endpoints, are always refused.
- **Selector warnings per page.** `[WEB BLAST RADIUS]` judges each page by the stylesheets and scripts it loads. A stylesheet the page does not load no longer silences the warning, a script that only another page loads is not listed, and moving a rule to another stylesheet the page links, in the same batch, is not a loss. Changing a selector or removing an override of a shared class no longer flags every HTML page that loads the stylesheet.
- Text on a page that explains a selector, such as a paragraph about `.badge`, is not a reference to it. Attributes, inline `<style>` and inline `<script>` still count, also across lines.

Search and index:

- `fast_grep` regex anchors match file lines: `^` and `$` work inside CSS rules and multi-line chunks, in LF and CRLF files, and `^$` finds blank lines without a phantom line after the last newline. Each hit is still filed under its most specific symbol. A literal alternation such as `orange|apple` counts every occurrence.
- A warm start re-reads a file rewritten with the same size and modification time: the index also compares the change time and the file's identity, and a watcher event always re-reads the file.

Workspaces:

- When the client confirms it shares no folder (`roots: []`), a workspace opened from its roots is closed, and calls are refused until a folder is shared again. Answers to `roots/list` apply in the order the requests were sent, so a late answer cannot reopen a folder that a newer one removed. Clients without roots keep the workspace they were launched in or that `project_root` names.
- A path outside the shared folders gets a fix: `/add-dir "<folder>"` in Claude Code, the editor's workspace, or `NREKI_EXTRA_ROOTS`, a new server setting that lists extra folders. Before refusing such a path, NREKI asks the client for its folders again, also when the client sent no change notification.

Instructions and init:

- `init` recognizes the NREKI blocks of earlier versions by the exact text of each shipped template and replaces them in project and global `CLAUDE.md`, keeping the team's own sections around them. A block that was edited by hand is left as it is, with a note, also under `--force`.
- `deinit` removes only NREKI's text, keeps CRLF line endings, and reports where a skill was edited by hand instead of cutting it. Only NREKI's own block is judged out of date, not a team rule next to it.
- The templates say that the Read size limit applies to the requested lines and that a shorter `offset`/`limit` range goes through.
- `tools/list` costs 738 tokens instead of 807 (o200k_base): the SDK's `$schema` and default `execution` fields are dropped; names and descriptions are unchanged.
- The repository's root `SKILL.md` matches `templates/SKILL.md`, and a test keeps them equal.

Privacy:

- Credentials inside connection strings, `user:password@` in URIs and `password=` in DSNs, are blanked before text is sent to Voyage for embeddings or reranking.

Known limits:

- The audit proxy cannot chain to an upstream corporate proxy. WebRTC, QUIC and DNS prefetch are turned off only through Chromium flags.
- When NREKI cannot tell which stylesheets a page loads (templates, aliases, packages, styles created at runtime, files over 2 MB, CDN stylesheets), the selector warning stays suppressed, as before.
- On file systems without a change time (FAT), a rewrite with the same size and modification time is seen only through watcher events.

## [13.3.0] - 2026-12-01

Web projects:

- **Web audit.** `nreki_guard action:"audit"` loads a page in a local headless Chrome, Chromium or Edge (`CHROME_BIN` overrides) at a 390×844 viewport. It reports console errors, failed resources, elements wider than the viewport, text below the WCAG contrast minimum, and dialogs open at load with whether focus is inside them; it does not tab through the page. The output is capped at 8 console lines of 220 characters, 8 failed resources and 5 examples of 150 characters per layout finding, about 6 KB at most. `path` serves a project HTML file on a temporary 127.0.0.1 origin and blocks other origins; `.env` and other secrets are not served. `url` accepts loopback addresses. A remote URL needs `NREKI_AUDIT_ALLOW_REMOTE=1` in the server environment and `allow_remote:true` on the call; link-local addresses such as cloud metadata endpoints are always refused.
- **HTML, CSS and JS links.** `references` and `prepare_refactor` list a class, ID or `data-*` attribute across HTML, CSS and JS. In JS, a selector inside a string (`querySelector("li.active")`), `classList`, `className`, `class=`, `setAttribute("class", …)` and `clsx`/`classnames` count as uses; property reads such as `state.active` or `getState().active` do not. A name that only appears as a word inside another string (`status === "active"`) is listed under REVIEW MANUALLY, or as `[JS?]` in `references`. An edit that removes a selector still in use warns `[WEB BLAST RADIUS]`, and a broken local asset path warns `[WEB ASSET WARNING]`. `orphan_oracle` lists unreferenced media and reads references from manifests, YAML, templates and the `favicon.ico` convention. `context` names the files that share a selector.
- **Generated files.** An edit inside a `<!-- layout:x -->` region whose source partial exists, or to a file whose generated-file header names an existing source (`source: src/x.ts`), is blocked with a pointer to that source; `_nreki_bypass:"generated_ok"` allows an intentional output edit. Other generated headers ("This file is auto-generated", Go's "Code generated … DO NOT EDIT.", `<auto-generated />`) and build output (`dist/`, `build/`, `.next/`, `out/`, `_site/`, `.svelte-kit/`, `.nuxt/`, `*.min.*`, `*.bundle.*`) only warn. A prose comment such as "tokens are generated by the server" is not a header.
- **JavaScript without a tsconfig.** A project with JS files and no `tsconfig.json` or `jsconfig.json` is checked with TypeScript's `checkJs`, filtered to high-confidence errors, and only errors that an edit introduces block it. In a classic script (no `import`, `export` or `require`), an unknown name does not block: another script on the page, an inline script or a CDN library may define it. A likely typo of a visible name ("Did you mean …?") still blocks. In a module, an unknown name still blocks, because it is usually a missing import. `// @ts-check` in a file keeps every diagnostic, and a `jsconfig.json` with `checkJs: false` turns checking off.

Search and context:

- `fast_grep regex:true` runs in a worker thread with a 1.5 s deadline and at most 10,000 matches per chunk; `path` limits what it scans. A pattern that repeats a group containing a quantifier or an alternation is rejected before it runs; an optional group such as `\d+(\.\d+)?` is accepted. `group_by: "match" | "count" | "file"` scans the whole index for exact inventories, and an occurrence inside nested chunks is counted once.
- With Voyage reranking, `search` answers "no clear match" when the best candidate scores below 0.16, and says that this does not prove absence. The threshold is provisional: it was tuned on mocked scores, not on real queries. `context` reranks each of up to three issues separately; four or more issues share one rerank request. `context` also reports an estimate of the tokens it saved: whole-file reads minus its own response.
- `nreki_code` accepts `since:<receipt>`: a repeated read omits line ranges whose SHA-256 matches what it already delivered.
- A warm start skips files whose modification time and size are unchanged. Parser schema 11 re-indexes `.html`, `.htm` and `.css` files once.
- BM25 adds English code terms for recognized Spanish words on every search, also when Voyage is on. English queries are unchanged.
- `search` lists its fallback options (fast_grep, broader query) once per session.

Behavior changes:

- `package.json` counts as a project marker. Without `tsconfig.json` or `jsconfig.json`, a project with JS uses "file" mode (the edited files and their direct importers), including a folder that used to run in "syntax" mode. Above 1,000 files such a project uses "file" instead of "hologram": on a synthetic project of 1,500 ES modules, the first validated edit took 2.7 s and later ones 0.2–0.6 s. Without those files, a project no longer selects "project" mode above 200 files.
- Test files may add `@ts-expect-error`; production files may not, and `@ts-ignore` stays blocked everywhere. Suppressions are compared over AST comments, so text inside strings no longer counts.
- The React shield blocks only findings that an edit introduces.
- When a `patch` search text drops the first line's indentation, replacement lines that already carry the original indentation are no longer indented twice. Whitespace-only replacement lines are written empty.
- The karma penalty and the enforcer state last for one session.
- `map`, `orphan_oracle` and `type_graph` wait for indexing to finish, so the first call on a large repository can take longer. `prepare_refactor` boots the TypeScript kernel for a symbol that is not a selector.
- `edit` validates the path like `batch_edit`, and a `patch` needs a `search_text` of at least 2 characters.

Not measured yet:

- `scripts/benchmark-agent-ab.mjs` passes its self-test, but no live runs are published. Its token total adds input, output, cache-read and cache-write tokens without weights.

## [13.2.0] - 2026-11-30

Dependencies and support:

- **Node.js 22.13+ or 24+.** Node 20 reached end of life in April 2026, and ESLint 10 does not run on it. CI tests Node 22, 24 and 26 with `actions/checkout@v7` and `actions/setup-node@v7`.
- **ESLint 10.** Installing NREKI no longer prints `npm warn deprecated eslint@9`. The React shield runs the same four checks with the same `REACT-*` codes. `jsx-key` now comes from `eslint-plugin-react-x` (`no-missing-key`). `alt-text` is a built-in rule (`src/eslint-alt-text.ts`) that follows jsx-a11y's checks for `img`, `object`, `area` and `input type="image"`. `eslint-plugin-react` and `eslint-plugin-jsx-a11y` were removed because they do not support ESLint 10, and the maintained jsx-a11y fork depends on a `minimatch` version with an open advisory. A clean install of the tarball prints no warnings, and `npm audit` reports 0 vulnerabilities.
- Dependencies are updated within their existing ranges. TypeScript stays on 5.9: TypeScript 7 is the native compiler and has no JavaScript compiler API, which the kernel uses. `web-tree-sitter` stays pinned to the ABI of the shipped grammars.
- Repository cleanup:
  - Removed scripts that could not run: three that imported the ONNX embedder removed in v11, two ESLint diagnostics for the removed plugins, two one-time v10 patch scripts, a duplicate backup of the pyright diagnostic, and a tracked Python bytecode file.
  - `scripts/diag-pyright-lsp.ts` has readable UTF-8 again.
  - `chronos-miner.ts`, `profile-fastgrep-phases.ts` and `demo-outline.ts` type-check against the current API.
  - `__pycache__/` is ignored.

Field report of 2026-11-30 (a 13-page static site on 13.0.0 and 13.1.0):

- `fast_grep ignore_case:true` is honored. The parameter was missing from the tool schema, so clients sent it as text and it was dropped. Other optional flags and numbers outside the schema are now read from text too.
- `compress` on HTML returns an outline: one line per landmark, heading or element with an `id` or `class`, with line ranges. Template comments such as `<!-- layout:head -->` stay verbatim. The page head, and any header or footer outside a section, fold to one line. `light` returns the source unchanged. A parse error no longer costs the outline: the outline names the line where the error starts. HTML chunks are labelled `element` instead of `class`. Parser schema 10 refreshes HTML files.
- CSS `compress focus` matches members of selector lists and class or ID tokens inside compound selectors, so `.section` also returns `:where(.section:not(…))`. Commas inside `:where()` or `:not()` stay part of a single focus. Foci with no match are listed in the response.
- `report` counts tier and focused compressions and states what each number measures. `Edit calls` counts `edit` and `batch_edit` only. The report also counts plan reinjections and no longer gives model advice.
- The first `search` after a reload no longer answers "Index pending" while `status` shows full coverage. A reopened index reconciles with disk at startup, and `search` waits briefly for that check. `status` says whether the reconciliation has finished.
- `fast_grep` prints a line that repeats across files, such as a logo in every page header, once with every location. `context` shows a pointer when a body repeats code it already showed. A `fast_grep` with no matches names the file types it searched.
- `status` shows the server version. It warns when a version pinned in `.mcp.json`, `.codex/config.toml`, `.cursor/mcp.json` or `.agents/mcp_config.json`, or the version in `node_modules/nreki`, differs from the running server.
- `set_plan` explains that `text` takes a plan file path when it receives the plan itself.
- `init` names the `env_vars` entries it adds to Codex and keeps the user's own entries. A project `init` reports files that the user-scope Claude install already covers. `init --global` no longer removes the project's Claude files. Removing them requires `--migrate-project`; without it, `init` lists those files, warns when git tracks them, and names an `.mcp.json` pin that overrides the user-scope install. The machine-path warning for `.codex/config.toml` and `.cursor/mcp.json` appears only for files that git tracks or that `init` just wrote. The closing block is titled "Notes" and repeats a setup step only for a registration that changed.

## [13.1.0] - 2026-11-30

- The MCP server enables `voyage-code-4` and `rerank-3` when a NREKI-owned key is available. Explicit overrides take precedence, including `init --no-voyage` across restarts. A generic `VOYAGE_API_KEY` requires opt-in. Switching workspaces keeps each index and its search counters separate.
- Search and conceptual context report which retrieval methods supplied the results. Status shows embedding coverage, distinct vectors, skipped and pending chunks, and the last search outcome. Duplicate chunks can share a vector, and obsolete vectors are excluded from active coverage.
- Exact lookups include qualified symbols and CommonJS aliases. Context keeps searching for implementations when a task names only a type, interface, HTML anchor or constant. HTML and CSS context follows local stylesheet links, including responsive overrides and classes used on the same element. Spanish queries can resolve layout and verification terminology.
- Fast grep tries the literal query first, then accepts single-pipe alternatives. Each alternative keeps its own case fallback. File and directory scopes apply before the result limit and support validated links inside the workspace.
- Lexical search takes path terms from the path relative to the project root, so folders above the workspace, such as a temporary directory with a random name, no longer match query words. The keyword index is rebuilt from stored rows at startup, so existing indexes need no reindex.
- CSS rule identities retain their selector and enclosing conditional rules across navigation, compression, memory and edits. A unique patch anchor can select a responsive override. Parser schema 9 refreshes CSS files when upgrading from schema 8 and preserves other indexed languages.
- Full symbol bodies, imported helpers and whole files shown by context or focused compression count toward the next edit. The enforcer and Chronos use the symbol's owner when checking prior reads. Visible windows of long symbols can be patched directly.
- Engrams follow their owners through context, search, outline, compression and editing, including methods shown inside a class and CommonJS aliases. Successful edits report changed notes and ASSERT rules. The next read shows newly pinned rules, and the token-based heartbeat restores plans, notes and pins during navigation and compression.
- Type regression checks distinguish a standard collection's element types from its library implementation. The npm package excludes nested local databases, prior tarballs and CI output. The CI matrix runs the package dry run and fails on npm audit findings at any severity.

## [13.0.0] - 2026-11-29

- **JavaScript callable bindings and aliases.** In `.js`, `.cjs`, and `.mjs`, NREKI recognizes module-level CommonJS and prototype assignments, chained bindings such as `req.get = req.header = function (...) { ... }`, literal `defineGetter` registrations, and callable `var` initializers. `search`, `context`, `outline`, `definition`, `compress`, `edit`, and `batch_edit` can resolve the named bindings. Aliases point to a single source chunk through `chunk_aliases`, and a SQLite trigger deletes them with the chunk. Shared bindings use `sharedCallable` to limit `mode:"patch"` to the callable. The retrieval index keeps adjacent JSDoc with the implementation.
- **Bounded JavaScript gaps.** The index splits unnamed `top_level` gaps at line boundaries up to 2,500 characters, with an oversized line kept intact. `coalesceJavaScriptGaps` rejoins adjacent indexed gaps for multiline `fast_grep`, including CRLF input.
- **Selective index migration to parser schema 8.** A transaction invalidates only `.js`, `.cjs`, and `.mjs` file hashes when upgrading from schema 7. Upgrades from schema 6 also invalidate HTML for the schema 7 change. The next index walk rebuilds affected files and reuses embeddings with matching SHA-256 hashes. Signed memories are preserved.
- **Spanish HTTP search hints.** The bounded lexical bridge adds English terms for Spanish queries about headers, redirects, routing, requests, and related HTTP concepts. It preserves the original query passed to Voyage.
- **Relevant Voyage reranking excerpts.** `VoyageReranker` selects a window of up to 1,200 characters after redaction. It prioritizes exact references and phrases, then looks for a region with distinct relevant terms, including translated hints.

## [12.6.2] - 2026-11-29

- GitHub Actions now prepares the Tree-sitter WASM grammars after `npm ci` so tests can run from a clean checkout.

## [12.6.1] - 2026-11-29

Supply-chain & dependency hygiene:

- **Zero install-time lifecycle scripts (`allowScripts` clean).** All 12 Tree-sitter `.wasm` grammars are already shipped inside `wasm/` in the published tarball, so `"postinstall": "node scripts/download-wasm.js"` has been replaced with `"prepack": "node scripts/download-wasm.js"` and `tree-sitter-wasms` moved to `devDependencies`. Installing `nreki` now runs zero install scripts (`hasInstallScript: false`, no npm `allowScripts` warning) and skips downloading ~35 MB of duplicate upstream `.wasm` files.
- **Zero `npm audit` vulnerabilities.** Upgraded `@modelcontextprotocol/sdk` (`^1.32.2`), `zod` (`^4.6.7`, updating `native-edit-ipc` `z.record` to explicit 2-arg key/value form), `@typescript-eslint/parser` (`^8.74.0`), `eslint` (`^9.39.5`), `picomatch` (`^4.0.7`), `vitest` (`^4.1.12`), and `csv-parse` (`^7.0.3`), resolving all reported advisories across production and development dependency trees.

## [12.6.0] - 2026-11-29

Field-report audit round across two live projects (`HTML/CSS/IIFE vanilla JS` + `React/TypeScript/Vite`) and opt-in Voyage `rerank-3` integration:

- **Opt-in Voyage cross-encoder reranking (`NREKI_VOYAGE_RERANK=1`).** When `NREKI_SEMANTIC=voyage` is enabled, setting `NREKI_VOYAGE_RERANK=1` (model override via `NREKI_VOYAGE_RERANK_MODEL`, default `rerank-3`) adds a third retrieval stage (`src/search/reranker.ts`) over the top 20 non-sensitive, secret-redacted candidate excerpts (1,200 chars max, 1.8 s timeout, cached in RAM by `(chunkGeneration, query, candidateIds)`, RPM/TPM and `Retry-After` aware, fail-open to BM25 + `voyage-code-4`). Skipped automatically when BM25 and dense search already agree on a clear named symbol or during multi-issue `context` fan-out. Votes are fused with `pathBoost` rather than replacing structural priors.
- **Exact UI phrase & visible-label boost in BM25.** Multi-word literal phrases matching contiguous text in `raw_code` receive a calibrated boost (`1.65×` inside visible markup/JSX text or `aria-label`/`placeholder`/`title`, `1.30×` elsewhere), promoting exact UI buttons and headings over prose sections that repeat individual words separately.
- **File-scope `<top-level>` patching (`src/patch-target.ts`).** `nreki_code` (`edit` and `batch_edit`) now accepts `symbol: "<top-level>"` with `mode: "patch"` for edits outside named declarations (`<script>`, `<link>`, `<meta>`, repeated CSS selectors, imports, IIFE top-level statements). Each patch requires a unique exact or indent-tolerant anchor in the original file, rejects `replace`/`insert_*` modes, blocks overlapping named code declarations in TS/JS/Py/Go/C/Java/Kotlin (telling you which symbol to target), composes cleanly with disjoint symbol patches in the same batch, and still runs full AST + Layer 2 kernel validation before touching disk.
- **Compact HTML indexing + automatic SQLite freelist compaction (`PARSER_SCHEMA_VERSION = 7`).** Persistent indexing of `.html` files now stores compact `id` anchors (`html_anchor`) and bounded line-aligned `top_level` segments instead of duplicating entire nested DOM subtrees for every `class="..."` wrapper (while `outline` and `edit` continue resolving full elements by `id` or `class`). Existing v6 databases invalidate only `.html` hashes, preserving unrelated chunk IDs, signed engrams, and cached Voyage vectors, and `save()` runs `VACUUM` automatically whenever ≥ 1 MB (≥ 25%) of SQLite pages sit on the freelist.
- **Accurate, deduplicated `Signature changed` blast-radius reports.** Multiple `mode: "patch"` edits on the same symbol in `batch_edit` now report that symbol once, and `detectSignatureChange` parses JS/TS declarations via the TypeScript AST so comments or private helper statements prepended above a function no longer trigger false-positive signature warnings or hologram-mode blocks.
- **URL-safe comment/string stripping in `outline` and Defect Radar.** `stripForRadar` and `computeTriageRisk` now tokenize strings and comments left-to-right in a single pass (`src/utils/defect-radar.ts`), preventing `//` or `/*` inside URL literals (`"https://..."`) from corrupting quote matching, and `handleOutline` reuses one stripped pass per symbol.
- **Clean `git status` on read-only sessions.** Server startup (`bootLive`) now checks `.claude/hooks/nreki-enforcer.mjs` in read-only mode (`checkOnly = true`) and logs when a newer hook is available instead of rewriting a committed hook file during `context`/`search`/`read`.
- **Concurrent multi-root workspace routing & aligned agent instructions.** Global servers with multiple shared MCP roots now switch cleanly when an absolute `path` or `edits[0].path` points into another authorized workspace (draining active calls before closing the previous workspace DB) and prefix `context`/`search`/`fast_grep` responses with `[Workspace: "…"]`. `AGENTS.md`, `CLAUDE.md`, `SKILL.md`, and MCP server instructions now give one consistent rule for native `Edit` vs `batch_edit` and `project_root` switching.
- **Resilient atomic file replacement across state and source writes.** `writeExclusiveTemp` and `renameOverOrDiscard` (`src/utils/file-traits.ts`) now protect source edits, DB saves, and `.nreki/` state writes alike against partial writes and transient Windows `EPERM`/`EBUSY`/`EACCES` locks.

## [12.5.2] - 2026-11-27

Fixes from a field report: a Claude Code session on a real Vite + React project (NREKI 12.3.0 from `npx`, VS Code on Windows), checked finding by finding against the code and that project's files. Each fix has a regression test in `tests/field-report-20261127.test.ts` (20 of its first 28 tests fail on 12.5.1; the other 8 test new modules or are controls) and, for the audit round, `tests/audit-12-5-2-fixes.test.ts`.

- **Every file was indexed twice, and the second copy went stale.** VS Code starts MCP servers in `d:\…` (lower-case drive letter), a terminal in `D:\…`, and the index is keyed by path strings: the project's `.nreki.db` held 186 rows for 93 files. `fast_grep`, `context`, `references` and the status heavy-file list showed each hit twice, and the copy under the spelling no running server used was never refreshed, so a renamed `LimpiezaPage.tsx` and replaced text were still found (the watcher worked; it only ever saw one spelling).
  - NREKI now spells paths as the disk does (`src/utils/path-case.ts`: each part's real case, upper-case drive letter; a link, junction, subst drive or 8.3 short name is never followed): the workspace root, the engine's roots, the index walk and `safePath`.
  - The first lookup clears rows filed under another spelling, so an existing `.nreki.db` heals itself, and the blind-edit passports and internal-edit tickets match paths case-insensitively on Windows and macOS.
  - Side effect: `batch_edit` given `Foo.ts` and `foo.ts` now edits that one file once instead of refusing. No edit is lost either way.
- **`orphan_oracle` reported used files as dead.** Its entry patterns (`main.*`, `index.*`, `app.*`, `*.config.*`…) were tested against the whole project path, so `src/main.tsx` and `src/App.tsx` were never roots, and everything only App.tsx imports (header, footer, layouts, error boundary, auth guard) was listed as unreachable. Names are matched on the file name now, and what a project declares counts too: `<script src>` / `modulepreload` in its HTML pages (Vite's `/src/main.tsx`) and package.json `main`, `module`, `browser`, `types`, `bin` and `exports` (`src/utils/entry-points.ts`). Each candidate names the unreachable files that import it.
- **`status` and `report` printed zeros.** Their "Session Status Report" reads `~/.claude/usage.jsonl`, which Claude Code does not write: after ~20 calls it said "Total Used: 0 tokens", "API Calls: 0", and the latency list held only kernel intercepts ("No operations recorded yet."). Every NREKI tool call is now recorded with its latency and the tokens it returned; `status` opens with `This session: N NREKI call(s), ~X tokens returned` and says the agent's own counter is not visible to NREKI instead of printing zeros. It also names state files git tracks, and says native Edit/Write are not pre-validated unless `NREKI_NATIVE_PREFLIGHT=1`.
  - Found on the way, and corrected by the audit below: "this session" was the whole history of `.nreki.db`. The session start was written with `setMetadata` before the DB was open, so it never existed and every session total (pressure valve, `report`) had no start: past 150k tokens of NREKI output in a project's history the pressure stayed at 1.0, so the heartbeat was off for good and `map` forced to skeleton. The engine now keeps its session start in memory (`getSessionStart()`), and rows still in the write buffer count. (Had a start been passed, the ISO `…T…Z` vs SQLite `YYYY-MM-DD HH:MM:SS` comparison would also have dropped the session's own UTC day: `toSqliteUtc`.)
- **`fast_grep`: exact case first, then any case.** "LIMPIEZA" found nothing in a site that says "Limpieza". With no exact-case match it now answers ignoring case and says so; `ignore_case:true` asks for every casing.
- **`context` lists every line of the text a task asks to change.** For "cambiar Limpieza en toda la página" it returned one search symbol and the agent fell back to `fast_grep`. A quoted string, or the capitalized object of rename / replace / change / cambiar / reemplazar / renombrar / sustituir, is now listed file by file in any case: `"Limpieza" (any case): 23 line(s) in 9 file(s) — src/…:L3,L40; …` (at most 40 lines).
- **NREKI's own files stay out of git.** The project had committed `.nreki.db` (3 MB, +1 MB in one session) and `.nreki/`; they are signed for one user, so any other clone quarantines them. At start NREKI lists them in the clone's own `.git/info/exclude` (never committed; `.gitignore` untouched) and puts a `*` `.gitignore` inside `.nreki/`. To see what git already tracks it reads the git index itself: running git would let a repository's config (`core.fsmonitor`…) run a program.
- **No more abandoned temporaries.** A failed rename in `save()` left `.nreki.db.<hex>.tmp` behind (1.5 MB, two days in the project root). The rename is retried for ~100 ms while Windows holds the file, the temporary is deleted on failure, and at start NREKI temporaries older than 10 minutes are removed.
- **Hook v6.**
  - A whole-file dump of a big code file through Bash or PowerShell (`cat`, `nl`, `head -n`, `sed -n 'a,bp'`, `Get-Content` / `gc` / `type`, also with `| Select-Object -First N`) gets the same one-time block, symbol list included, as a large Read. Only a single plain command that prints one code file is measured: other pipes, chaining, redirection and substitution pass untouched, and so does everything while no NREKI server runs. `init` registers the hook for `Bash` and `PowerShell`.
  - When both the project's copy and the user's copy are registered, one decides each call (rule under F2 below). After a project `init` and then the user-scope one, both ran on every Read/Edit.
  - A server upgrades an older project hook and never downgrades a newer one.
- **`npx nreki init` (user scope) run in a project takes over that project's Claude Code install:** NREKI's hook commands in `.claude/settings.json` (the user's own hooks stay), the stock hook file, the `CLAUDE.md` block and the skill, each only once its user-scope copy is in place, as it already did for the `.mcp.json` entry. In Claude Code a project `.mcp.json` entry wins over the user-scope one: in the reported project `nreki@12.3.0` was still the server after the user-scope install of 12.5.1.
- **`init` refreshes NREKI's own block and files** when they differ from this version, without `--force`; the user's text is kept. Before, an upgrade kept the old instructions.
- **CLAUDE.md template:** the hook line covers `cat`, and one line says how to load the three deferred NREKI tools in one ToolSearch call (the reported agent fell back to Bash instead). 539 tokens (cap 550, was 486).
- The refusal of `.claude/hooks/`, `.claude/settings*.json`, `.mcp.json`, editor MCP/tasks/launch files and git hooks says why: they run code. Secrets keep the plain refusal.

External audit of these fixes (another model, with the repository on Windows; each finding checked against the code; tests in `tests/audit-12-5-2-fixes.test.ts`):
- **F1** (above): session totals were the whole history; `report` also missed buffered calls.
- **F2: two installs of the hook could keep a big Read blocked forever.** Run in parallel on one call, one copy blocked while the other took that same call for the agent's repeat and cleared the block; every repeat went the same way. Affected two v5 copies (the reported double registration) and a v5 user copy next to a v6 project copy after the server's auto-upgrade. Now exactly one copy decides (a v4/v5 copy cannot step aside, so a v6 copy yields to it for the tools it is registered for; between v6+ copies the newer one, the user's on a tie; paths compared resolved, as Node loads the hook by its real path), and copies that still both run share the cycle: the first verdict for a call is recorded under the call's `tool_use_id` and every copy that sees that call returns it (without an id the cycle is as before: block, one free repeat).
- **F3:** the user-scope migration now also removes NREKI's command from `.claude/settings.local.json` before deleting the hook file, and keeps the project install when `CLAUDE_CONFIG_DIR` points Claude Code at another folder. (The audit's "every tool call breaks" overstates it: a missing hook script is a non-blocking error in Claude Code.)
- **F4:** a case-only rename while the server runs (`limpieza.ts` → `Limpieza.ts`) reaches the watcher under both spellings; each became a row and the old one froze. `indexFile` now uses the on-disk spelling and drops rows of the same file under another spelling.
- **F5:** below a root reached through a junction, an 8.3 name (CI: `C:\Users\RUNNER~1\…`) or macOS `/private`, files kept the typed spelling, so `Foo.ts`/`foo.ts` stayed two keys (the updated `batch_edit` test would have failed on GitHub's Windows runners). The part below the root is now spelled from its real path relative to the root's, and a root's own parts from their folder listings; still never through a link. A spelling is only ever taken from the disk's own answer: a typed root part becomes the root's spelling only when it is the same folder (same device and file id), and a missing name never takes a sibling's spelling. macOS CI caught the first version re-spelling a nonexistent `/home/X/y` into the root `/home/x` (a case-sensitive APFS volume can hold both).
- **F6:** spellings are compared in NFC, so a macOS name stored decomposed (NFD) still matches (not run on macOS).
- **F7:** quoted words count as text to list only when the task asks for a text change or the text is distinctive (`"status" is "pending"` lists nothing), and over `token_budget` the list becomes one line pointing at `fast_grep`.
- **F8:** project `init` adds NREKI's command next to a hook of the user's own for the same tool (it skipped that tool), and project `deinit` removes only NREKI's command, from `settings.json` and `settings.local.json` (it deleted the whole entry, the user's hook with it).
- **F9:** a new workspace of a global server starts a new session for `status`/`report`.
- **B4 (risk the audit raised):** when the files the user-scope migration removes are tracked by git, `init` says so: committing that removal also removes NREKI for teammates without the user-scope install.
- **F10:** `Get-Content -Raw f | Select-Object -First N` prints the whole file and is measured as such; Git Bash `/d/…` paths are resolved on Windows; `init` never downgrades a hook written by a newer NREKI; a file in a merge conflict is named once.
- Not changed: on macOS the path jail stays case-sensitive (case-sensitive APFS volumes exist: lower-casing would let a sibling folder that differs only in case through); a customized hook that keeps NREKI's tag is NREKI's file and is replaced or removed like one.

Kept as they are (same report):
- Native Edit/Write pre-validation stays opt-in (`NREKI_NATIVE_PREFLIGHT=1`): on by default it produced false denials in the 2026-11-25 A/B (4 extra requests in 6 sessions).
- `.nreki/quarantine/` keeps what it holds: a person may still adopt it with `nreki trust-db`.
- `nreki` in that project's `dependencies` came from an `npm install nreki` run there, not from `init`. The MCP server runs through `npx`; the dependency can go (`npm uninstall nreki`).
- With `NREKI_SEMANTIC=voyage`, code chunks are sent to Voyage, but not "any secret in the code": sensitive files are never read, and private keys, known token shapes, `Bearer`/`Basic` literals and the values of secret-named variables are blanked first (`redactSecrets`). A secret with neither a known shape nor a telling name would still go.

## [12.5.1] - 2026-11-27

12.5.0 was tagged on GitHub but never published to npm: CI failed on all 9 jobs (the full suite had not been run). Found by reviewing it:

- **The file watcher starts after the MCP handshake again.** 12.5.0's per-workspace runtime started it before `server.connect`, which the v11.2.1 guard test caught on every OS. `bootLive` now writes the session marker and upgrades the hook; the new `startBackground` starts the watcher and the WASM preload once the transport is connected.
- **A global server recognizes host folders reached through a link.** On macOS the temp folder is `/var/…` for `HOME` and `/private/var/…` for `process.cwd()`, so 12.5.0 took the Antigravity plugin folder for a project and wrote `.nreki/` into it (macOS CI). Folders are now compared with their links resolved.
- **`project_root` can no longer point NREKI at any folder.** The workspace folder bounds every read and write NREKI makes (safePath), and in 12.5.0 any tool call could rebind it to any existing folder: the home folder (NREKI then watched all of it), `~/.claude` (its hooks run code), `~/.ssh`, or a drive root. Now a folder inside the current workspace keeps it; with MCP roots it must be inside one of them; a server pinned by `NREKI_PROJECT_ROOT` or started in a project (a folder with `.git`, `package.json`, `tsconfig.json`…) cannot leave it; only a host that gave no folder (Antigravity's global plugin) lets `project_root` choose, and never the home folder, a folder above it, a hidden folder in it, a drive root or a system folder. The same list keeps a server started in `/`, `C:\` or `Program Files` from binding there.
- **`deinit --global` keeps your own hooks.** `init` adds NREKI's command to a PreToolUse matcher you already had in `~/.claude/settings.json` (your own `Edit` hook, say); 12.5.0's `deinit --global` deleted that whole matcher, your hook included. It now removes NREKI's command only.
- **`--no-prompt` no longer changes the install scope.** In 12.5.0 it also turned the user-scope install into a project install; `--prompt`/`--no-prompt` now only decide whether the Voyage box opens.
- **`npx nreki key` leaves the folder it runs in alone** (it migrated that folder's `.mcp.json` entry).
- **Switching workspace stops the old one's gopls/pyright** (they kept running until the process exited), and a tool call waits for a `roots/list_changed` switch in flight instead of running in the workspace being closed.
- Note: Cursor does not load `~/.cursor/rules/*.mdc` as global rules (forum reports; its global rules live in Settings › Rules), so in Cursor the first NREKI call may answer with the `project_root` hint.

## [12.5.0] - 2026-11-27

- **Zero-approval global install (`npx nreki init`).** In an interactive terminal (including Git Bash on Windows), `npx nreki init` now registers NREKI at **user scope** across Claude Code (`~/.claude.json` + `~/.claude/`), Antigravity (`~/.gemini/config/plugins/nreki/`), Cursor (`~/.cursor/mcp.json` + `~/.cursor/rules/nreki.mdc`), Codex (`~/.codex/config.toml` + `~/.codex/AGENTS.md`), and VS Code (`Code/User/mcp.json` when installed), migrating away stale NREKI `.mcp.json` project entries while preserving other servers. `--project` keeps repo-scoped installs, and `npx nreki deinit --global` removes user-scoped registrations cleanly.
- **Local browser Voyage setup card (`127.0.0.1`) + `npx nreki key`.** `init` opens a token-protected local setup card in the user's browser on Windows, macOS, and Linux with inline Voyage API key verification (`~/.nreki/voyage.key`), falling back automatically to the Windows dialog or hidden terminal prompt when no browser opens.
- **Dynamic workspace binding for global MCP servers.** Global servers stay idle when started in a host config directory (`~/.gemini/config/plugins/nreki`, `~`, etc.) without polluting it, and bind to the open project via MCP `roots/list` (`notifications/roots/list_changed`), `project_root`, or absolute file paths.
- **Standalone `npm install nreki`.** `typescript` is now bundled in `dependencies` instead of a strict `peerDependencies` constraint so `npm i nreki` and `npm i -g nreki` succeed across Python, Go, C++, JS, and global installs.

## [12.4.1] - 2026-11-26

- **The Voyage box opens visibly on Windows.** In 12.4.0 (tagged, never published to npm) it opened invisible: `spawnSync`'s `windowsHide` sets `SW_HIDE` in the child's startup info, and Windows applies it to the first window the child shows, here the box itself. UI Automation found no window for the dialog process, so `init` waited for an answer nobody could give.
  - The box now starts without `windowsHide`. Run from a terminal, PowerShell shares the terminal's console.
  - The script spends the first `ShowWindow` call on an invisible throwaway form, so a launcher's `SW_HIDE` can never hide the box.
  - Checked end to end with UI Automation and `BM_CLICK` / `WM_SETTEXT`, with no keyboard input: a visible window in Spanish; "Sin Voyage" returns `local`; a typed key comes back whole.

## [12.4.0] - 2026-11-26

`npx nreki init` asks for the Voyage API key in a box, and CI is green again on every OS and Node version.

- **The Voyage box.** In an interactive terminal, `init` shows a box for the Voyage API key: on Windows a small window with a masked field, elsewhere a hidden prompt in the terminal.
  - Before saving a typed key, `init` checks it with one tiny Voyage request. A rejected key asks again, up to three times.
  - The key is saved outside every project in `~/.nreki/voyage.key`, next to the trust key: mode 0600, written to a fresh temp file and renamed, never through a link.
  - Accepting turns Voyage on in this project's registrations (`NREKI_SEMANTIC=voyage`). "No Voyage" turns it off. Closing the box changes nothing.
  - With a key already set, an empty field uses it.
  - On Windows, an existing user variable `NREKI_VOYAGE_API_KEY` is updated to the new key, so it cannot shadow it. Elsewhere `init` warns when an environment variable holds a different key.
  - The box speaks Spanish on a Spanish system.
  - It never appears when `init` runs without a terminal (as an agent runs it), under `CI`, with `--dry-run`, `--no-mcp`, `--no-voyage`, or the new `--no-prompt`.
- **NREKI reads the saved key** when no environment variable holds one: `NREKI_VOYAGE_API_KEY`, then `VOYAGE_API_KEY`, then `~/.nreki/voyage.key`. A host that forwards only some variables (Codex) still gets the key. A key alone never turns Voyage on: the project still opts in with `NREKI_SEMANTIC=voyage`.
- **Session marker removed before the native-edit endpoint closes.** A reader never finds a marker pointing at a closed endpoint. This also fixes a race in the built-server test, which failed on slow Linux CI runners.
- **CI:**
  - Each failed test becomes a GitHub annotation (`scripts/ci-test-report.mjs`); annotations are readable without signing in, unlike job logs. That is how the two failures of 12.3.0 were found:
    - On Windows, the `NREKI_PROJECT_ROOT` server test started the server through `tsx`. A child process outlived the client and kept the project folder locked (`EBUSY`). The test now starts the built server, waits for it to exit, and retries removing the folder while Windows still holds it: on Node 20/22 the synchronous `fs.rmSync` does not retry `EBUSY` at all, whatever `maxRetries` says; Node 24 does.
    - On Linux, the race above.
  - `actions/checkout@v5` and `actions/setup-node@v5`.
  - Node 24 no longer runs as `continue-on-error`, which reported its failures as green.
  - `npm run typecheck:tests` runs in CI.

Tests: `tests/voyage-key-prompt.test.ts`. One test checks that `init` run without a terminal never shows the box.

## [12.3.0] - 2026-11-26

`npx nreki init` now installs NREKI in one command: it writes each agent's instructions and registers NREKI as that agent's MCP server, with the project folder pinned.

Why the folder has to be pinned. NREKI indexes the folder it starts in, and on 2026-11-26 a probe MCP server measured where hosts start servers:
- Antigravity IDE 2.9.0 starts a global plugin's server in the plugin's own folder (`~/.gemini/config/plugins/<name>`), so NREKI would have indexed the wrong folder.
- It starts a workspace `.agents/mcp_config.json` server in the project.
- It expands none of `${workspaceFolder}`, `${WORKSPACE_ROOT}` or `${PWD}`, and it does not offer MCP roots.

Changes:
- **`NREKI_PROJECT_ROOT`.** When set to an existing absolute folder, the server switches to it before any module reads `process.cwd()` (`src/bootstrap-root.ts` is the first import of `index.ts`). An unexpanded `${…}`, a relative path or a missing folder is ignored with a stderr warning.
- **`init` registers the MCP server**:
  - Claude Code: `.mcp.json`.
  - Codex: `.codex/config.toml`, with `cwd`, `startup_timeout_sec = 120` (the first `npx` download took 25 s; Codex's default is 10 s) and `env_vars` forwarding the Voyage key.
  - Antigravity: `.agents/mcp_config.json`.
  - Cursor: `.cursor/mcp.json`, with an absolute `NREKI_PROJECT_ROOT`.
  - VS Code/Copilot: `.vscode/mcp.json`, with `NREKI_PROJECT_ROOT=${workspaceFolder}`.
  - Every entry pins `nreki@<version>`. On Windows it launches through `cmd /c npx`.
- **Updates and refusals.**
  - Re-running `init` updates NREKI's own entry to the new version and keeps fields the user added.
  - An entry named `nreki` that NREKI did not write is left alone unless `--force`.
  - A JSON file with comments, or a Codex inline-table definition, is never rewritten: `init` prints the entry to add by hand.
  - Nothing is written through a linked folder.
- **Agent selection.**
  - `init` installs for every agent configured in the project. `codex` (`.codex/`) and `antigravity` (`.agents/mcp_config.json`, `.agents/rules/`, `GEMINI.md`) are new agents. Before, only the first agent detected was installed.
  - Without project signals, it installs for the agents found in the home folder (`~/.claude`, `~/.codex`, `~/.gemini/antigravity`, `~/.cursor`), then falls back to `AGENTS.md`.
  - `--agent` takes a comma list.
  - Codex and Antigravity share the `AGENTS.md` block: Antigravity loads a root `AGENTS.md` as an always-on rule.
- **New flags:** `--voyage` / `--no-voyage` set or remove `NREKI_SEMANTIC=voyage` in the registrations. `--no-mcp` writes the instructions only. `init` ends with the steps left in each agent (approve the server in Claude Code, trust the folder in Codex, Refresh in Antigravity).
- **`deinit`** also removes the MCP entries NREKI wrote, and deletes a config file that held nothing else and the folders left empty.
- **`deinit` bugs fixed (found while testing this release):**
  - In `CLAUDE.md` it cut from `# NREKI ACTIVE` to the end of the file. That dropped the user's text after the block and left the `<!-- nreki:begin -->` sentinel behind.
  - It looked for an `AGENTS.md` header that the template stopped using in v12.1, so it never removed that block.
  - It left `.claude/skills/nreki-optimizer/SKILL.md`, `.cursor/rules/nreki.mdc`, `.clinerules/nreki.md` and the `.github/copilot-instructions.md` block behind.
  - Now it removes exactly the block `init` wrote, recognizing both the sentinels and the legacy headers.
  - It deletes `.claude/settings.json` when only NREKI's hooks were in it.
  - Measured on a project with all five agents installed: the old `deinit` left 13 files; the new one leaves only the user's.

Tests: `tests/init-mcp-register.test.ts`. One of them starts the real server from an empty folder with `NREKI_PROJECT_ROOT` pointing at a project and finds a symbol there. Without the bootstrap import, that test and the import-order test fail.

## [12.2.0] - 2026-11-26

- The npm package is renamed to `nreki` (unscoped). Releases up to 12.0.0 were published as `@ruso-0/nreki`. `npx nreki` replaces `npx @ruso-0/nreki` in the README, the CLI help and the `trust-db` hints; the `nreki` bin name is unchanged.
- Native edit preflight is opt-in (`NREKI_NATIVE_PREFLIGHT=1`). By default NREKI opens no local IPC socket or pipe, writes `.nreki/sessions/<pid>` without a token, preserves large-file `Read` steering, and lets native `Edit`/`MultiEdit`/`Write` pass silently. When `NREKI_NATIVE_PREFLIGHT=1` is set, Claude hook v5 validates native `Edit`/`MultiEdit`/`Write` through authenticated, project-scoped local IPC (including LF edits against CRLF files, newly created TypeScript files matched by `tsconfig.json`, opt-in-only differential TypeScript AST zero-`any` enforcement, and comment-only differential Anti-Sweep suppression checks). Previews never write or auto-heal, skip redundant baseline rebuilds when disk matches memory, restore state quietly under one kernel lock, and preserve pending MCP transactions.
- Claude Code instructions (`templates/CLAUDE.md`, `templates/SKILL.md`, and MCP initialization instructions) steer single-file edits to native `Edit` and reserve `nreki_code action:"batch_edit"` for cross-file signature changes and renames, while `templates/AGENTS.md` keeps the `batch_edit` + checker workflow for Codex; `context` headers no longer push single-file edits into `batch_edit`.
- `edit` and `batch_edit` support deleting a symbol via `mode:"replace"` with `new_code:""` (removing the symbol, any immediately attached JSDoc block, and redundant blank separator lines, validated through Layer 1 and Layer 2).
- TypeScript `.d.ts` declaration surface comparisons strip JSDoc/comments (preserving triple-slash directives), so comment-only edits report `exportedApiUnchanged: true` in both `batch_edit` footers and opt-in preflight; `isAdditiveDeclarationChange` rejects modules with prior `export *` or `export =` so newly added exports cannot silently shadow wildcard re-exports for importers outside the active `tsconfig`.
- The external-file watcher coalesces queued external changes into one batch semantic refresh, skips TypeScript baseline rebuilds on non-TS changes, invalidates topology on external `unlink`, and tracks ordered internal/Auto-Heal commits so NREKI's own writes never trigger false external reloads.
- Spanish and hybrid `context` retrieval: `VectorIndex.searchQuery` awaits in-flight initial Voyage syncs (up to 5 s) so cold first-turn `context`/`search` calls fuse dense + BM25 instead of returning 0 query calls, `syncSemanticIndex()` and `VectorIndex` flush `.nreki.db` immediately on completion, and `indexDirectory()` purges stale paths outside watched roots so relocated/copied prewarmed workspaces reuse stored vectors without re-embedding ghost paths. `context` also includes imported helpers/types up to 18 lines (plus 1-line signatures for larger called imports), extracts focused 28-line windows inside >80-line search/occurrence hits, appends `tested by <test>` when >4 importers truncate test files, honors negative imperatives (`Do not read <file>` / `No leas <file>`), and expands `spanish-query` with subscription/proration/refund/waitlist/attendance/timezone terms while `KeywordIndex` preserves code identifiers like `todo`/`todos`.
- `CognitiveEnforcer` registers resolved qualified foveas on substring `compress focus`, unlocks whole-file density-shield fallbacks, and recognizes methods whose enclosing class was shown verbatim in `context` without unlocking sibling homonyms; dead `.nreki/sessions/<pid>` markers are reaped at startup and `deinit`.
- `context` precision and single-turn completeness (from the 2026-11-25 Codex A/B/C v2 & v3 series on a 197-file fixture): files a task forbids (`Do not read X` / `No leas X`) are excluded from imported helpers and `imported by` lists as well as direct ranking; search results preserve relevance order instead of sorting alphabetically; a topological pass promotes modules imported by an issue's `#1` hit (or concrete service caller of a small `#1` leaf) to primary whole-file candidates while pruning single-parent downstream wrapper callers and redundant `meetingFile` adapters; primary epicenters up to 135 lines (`1,950` tokens) are shown whole verbatim so ~100–135-line services need no follow-up `compress` turn, while larger (`>135`-line) search/occurrence hits fold guard runs (`requireX(…)`, `assertX(…)`, `if (…) throw`) into `// Lx-Ly: N validation/guard lines omitted` lines; multi-line `import … from` blocks are stripped before `importedHelpers` usage ordering, ubiquitous boilerplate helpers (`≥ 10` importers) are skipped, truncated `imported by` headers stay concise without dangling `tested by` lures, and the Spanish lexical bridge adds warehouse/packaging/availability/dispatch terms. Tests: `tests/context-precision-v3.test.ts`.
- Vite split `tsconfig` references, `.tsx` AST grammar selection, and linked `node_modules` `Read` support (from the 2026-11-25 Claude Code A/B v2 on a Vite + React/TS project): when a root `tsconfig.json` delegates via `"files": []` + `"references"` to a root-level app config (`tsconfig.app.json`, `tsconfig.web.json`, `tsconfig.src.json`), both `TsCompilerWrapper` and `import-origin` load that config's compiler options (`jsx`, `moduleResolution: "bundler"`, `paths`) and source program while keeping monorepo subpackage references (`./packages/*`) flagged as `outsideProgram`; `semantic-edit` maps `.tsx` to the `tsx` Tree-sitter grammar (`tree-sitter-tsx.wasm`) so JSX elements pass Layer 1 syntax validation in `edit` and `batch_edit`; and `.claude/hooks/nreki-enforcer.mjs` allows `Read` (with normal token-budget steering) on installed dependency files under linked `node_modules/` (`pnpm` stores, workspace links, shared junctions) verified by `package.json` containment while still blocking all writes and symlink escapes (`upgradeEnforcerHook` updates older stock v5 hooks in place). Tests: `tests/vite-tsconfig-and-linked-nm.test.ts`.

All notable changes to NREKI will be documented in this file.

## [12.1.2] - 2026-11-14

Fixes from an external audit of 12.1.1: two security findings (secrets in typed or commented initializers reached the Voyage index; NREKI's own files were written through a `.nreki` link), and three about what NREKI shows or accepts (helpers from another module, a footer that hid importers under another tsconfig, sibling callbacks in the error baseline).

### External audit of 12.1.1 at 0d48ca4

Five findings, each reproduced first with the auditor's own scripts (run against this tree's build, never against the auditor's evidence). Tests are in `tests/audit-0d48ca4-fixes.test.ts`.
- It has 28 tests; 27 of them can run on 0d48ca4. The other one tests a function new in this release (the Python/Go import origin).
- On 0d48ca4, 26 of those 27 fail. The one that passes is a control that must pass on both: inserting a callback before an old error does not block the edit.

Security:
- **The whole value of a secret name is blanked before it leaves for Voyage (P1).**
  - Only the literal right after `=`/`:` was read. `apiKey: string =⏎ "…"` (a type annotation), `= // note⏎ "…"`, `=⏎ /* note */⏎ "…"` and `"a" + // note⏎ "b"` were sent as is; known token shapes already were not.
  - Now the value expression of a secret name is read whole: type annotation, comments, line breaks, concatenations, ternaries, `??` fallbacks, Python parenthesized and triple-quoted strings, Go `var apiKey string =`, PHP `'api_key' =>`, `headers["x-api-key"] =`.
  - It stops at the end of the value: the next statement, the next member, the next argument. `tokens = tokenize("…")` (lexer or model tokens) is not a secret any more; its argument was blanked.
- **NREKI's own files are never written through a link (P1).**
  - With `.nreki` a link (a directory junction on Windows) to a folder outside the project, `map refresh` rewrote `repo-map.json` there and Chronos rewrote `chronos-history.json`.
  - The same held for pins, `undo` backups, the enforcer state, the transaction log, the `tsbuildinfo` cache, the session marker and the quarantine.
  - Worse: at boot, WAL recovery deleted `.nreki/transactions` recursively, so the folder of that name the link pointed at was deleted.
  - Now every write of NREKI's own files goes through `writeStateFile`. It refuses a linked target or folder, and writes a temporary that cannot already exist (`wx`), then renames it. Caches and history log the refusal. Pins, backups and commits fail with the reason, before writing anything.
  - WAL recovery skips a linked folder and deletes nothing. The quarantine moves and copies nothing through a link (its copy fallback read the target of a linked file).
  - The installed hook is now v4: its state file is never written through a link. Stock v1–v3 hooks are upgraded at server start.

Retrieval:
- **`context` shows an imported helper only from the file that declares it (P2).**
  - Helpers were looked up by name in the whole index, and a single match was accepted whatever its file. `import { calculateFee } from "./public.js"`, a barrel re-exporting `realFee as calculateFee`, or from the package `@vendor/billing`, showed an unrelated `calculateFee` that multiplied by 999.
  - TS/JS specifiers are now resolved as the compiler resolves them (tsconfig `paths`, `.js` → `.ts`, index files), and re-exports are followed. The barrel shows `realFee` "(imported as calculateFee)"; a package shows nothing.
  - Python: the module's file, its package `__init__`, or a module of that package. Go: the package directory under the go.mod module path. Unresolved means no helper (`src/utils/import-origin.ts`).

Footers and edit validation:
- **"Exported API unchanged" no longer hides importers under another tsconfig (P2).**
  - In file mode, with `strict: false`, returning `string | undefined` instead of `string` emits the same `.d.ts`. A consumer compiled by a strict tsconfig broke (TS2322), and NREKI knew it was there, yet the footer said "no other file affected" and "Re-running tsc is redundant".
  - Now the footer names those importers as NOT checked. Project mode now reports them too (tests under another tsconfig, plain JS); it used to say "cross-file" without looking them up.
- **Sibling anonymous callbacks keep their own errors (P2).**
  - The baseline tied an error to its named declarations only. Two callbacks of a `handlers` array that each declared `count` both read `handlers.count`: fixing the first one's error and adding it to the second was accepted.
  - An anonymous scope now counts as its label and its place among same-label siblings: `it("adds")`, `then()`, `[1]`, `onClick`, `default`.
  - An old error is matched first by the source of its callback, so a callback that only moved, or got a sibling inserted before it, keeps its old error. Moving the body of `it("adds")` into `it("subtracts")`, or copying a broken callback, is a new error.

Known and unchanged: the Go/Python (LSP) baseline is still keyed by file + code + message, as its header documents.

## [12.1.1] - 2026-11-14

`context` finds the code of every issue. Importers are resolved as the compiler resolves them, so footers stay honest. This release also carries the fixes from an external audit: no writes through symbolic links, more sensitive files blocked, and secrets blanked before code is sent to the optional Voyage index.

### `context` picks the code of every issue

A third Codex holdout measured the published 12.1.0 on another new project (42 files, three pairs, NREKI + Voyage): 360,210 vs 353,730 tokens (+1.83 %), 19 vs 19 turns, all 6 correct, NREKI ahead in 2 of 3 pairs. In two sessions `context` returned none of the 3 files to fix and said "no further read is needed"; the agents then read 5 and 7 files. Causes, from the session logs:
- **A capitalized word counted as a code name.** "Station settings …" matched a `Station` type, and one code name cancelled the search of every issue.
- **A paragraph was cut at a `;`.** The three issues were one sentence each; a `;` inside the third split the task in two, so one search covered most of it.
- **`path:"src"` was ignored.** All three agents passed it, and a plain word ("settings") matched a method of the verifier at the project root.

Fixed:
- **Explicit names only.** A capitalized single word is still looked up, but it no longer names the code of an issue: it stays only when search lands in its file. Backticks, `camelCase`, calls `f()` and `Class.method` are still names.
- **Every issue that names no code is searched** (top 3 each), even when another issue names its code. A task whose every issue names its code still gets exactly that code, without search.
- **Sentences before `;`** when a task is split into issues. A negative imperative ("Do not read …", "No leas …") is an instruction, not an issue.
- **`path` scopes `context`** to a folder or file. An unknown path says the whole project was used.
- **An issue with no hit is listed:** "no code found for: …".
- Tests in `tests/context-selection.test.ts`, on a different project (a clinic). Five of the six tests fail on 12.1.0; the sixth checks the unchanged path for named code.
- **Replay without a model, BM25 only, of the five recorded `context` calls of that holdout:** the 3 target files now in 4 of 5 (before: 1 of 5), 1.7–2.4k tokens each. The Spanish probe still finds 2 of 3: Spanish words against English code remain weak. This was checked on the project that showed the bug; a saving needs a new project.

### External audit of 12.1.1

Every finding was checked against the code before it was fixed. One of them (F-06) was reproduced, and it showed a different symptom and a deeper defect. Tests are in `tests/audit-12-1-1-fixes.test.ts` and `tests/hook-upgrade.test.ts`. On 12.1.0 they fail, except the one on the new hook-upgrade function, which did not exist then.

Security:
- **No writes through symbolic links (F-01).**
  - At start, the server rewrote `.claude/hooks/nreki-enforcer.mjs` whenever it lacked "cwdPosix". That matched any file, including a hook the user wrote. Through a link shipped in a cloned repository (`-> ~/.bashrc`), it also rewrote a file outside the project.
  - Now only a stock NREKI hook (v1 or v2) is upgraded, and never through a link or a linked folder.
  - `nreki init` and `deinit` skip such targets and say so (`unsafeWriteTarget`).
- **More files are sensitive (F-02).**
  - Editor configs that start processes: `.vscode`, `.cursor` and `.windsurf` `mcp.json`, `tasks.json` and `launch.json`.
  - Token and key files: `.yarnrc(.yml)`, `id_ecdsa`/`id_dsa`, `.pfx`/`.p12`/`.jks`/`.kdbx`.
  - The patterns now match relative paths (`.npmrc`) too. The compiler host checks the resolved path.
- **Secrets in ordinary code are blanked before they leave for Voyage (F-12).** That covers private key blocks, well-known token shapes, and the string literals of a line that names a secret. Sensitive paths were already skipped.

Footers and edit validation:
- **Importers come from the compiler (F-03).** In file mode the importers of an edited TypeScript file now include the ones the compiler resolves: tsconfig `paths` aliases, `.mjs`→`.mts`, index files. The import graph only resolved relative paths and `@/`. An importer through an alias was neither type-checked with the edit nor counted, and the footer said "no importers … Re-running tsc is redundant".
- **Importers outside the program are reported (F-04).** These are importers the tsconfig program does not include, such as tests under another tsconfig or plain JS. The kernel skipped them, yet they were counted as checked. The footer now lists them as NOT checked.
- **Two more cases never read as fully checked.** An edit that adds or removes files of the program now asks for tsc. So does an edit where auto-heal also patched files outside the edit.
- **Auto-heal no longer reports a fix it did not make.** An error that neither TypeScript nor an LSP server can fix was dropped, and the edit was reported as "auto-healed" with no fix applied. Examples are a global diagnostic and the cascade limit. Options diagnostics already in the project are now part of the baseline.
- **The cascade limit counts only errors the edit added (F-06).** In project mode, more than 70 errors already in the project crossed it on any valid edit. The audit said every such edit was then rejected. Reproduced, the edit was accepted with a false "your code had structural errors, NREKI applied fixes" message, and the next edit rebuilt the program from scratch.
- **A baseline error is tied to its declaration (F-05).** Before, it was keyed by file, code and message only. Fixing an old error in one function and adding the same error in another function of the same file was accepted.
- **`A.m` and `B.m` of one file in the same batch (F-09).** They now keep separate signature checks; their keys collided. Reading one no longer unlocks a blind replace of the other.

`context`:
- **A named interface or type does not cover its issue (F-07).** The issue is still searched for the code that uses it. A symbol cut to its first line no longer counts as read.
- **Spanish (F-08).** Negative imperatives are a list of verbs: "No todas las facturas…" was dropped as an instruction. Accents and ñ are folded in task words and in the search index: "Configuración" was cut into "Configuraci" + "n".

Turns NREKI cost:
- **The circuit breaker keeps the compiler error that tripped it (F-11).** For `batch_edit` it now names the batch's first file and symbol instead of "the current file".
- **Chronos lets a patch through (F-13).** It no longer blocks a `mode:"patch"` edit, which is matched against the current source. The full read it demands no longer costs karma.
- **Smaller `outline` expansion (F-13).** It shows at most 2,000 tokens of high-risk bodies (was 6,000), and no longer says "MUST run".
- **Token estimates use `o200k_base` (F-13).** It is the tokenizer of current models and of the token tests.
- **`definition`, `references` and `prepare_refactor` use the index (F-14).** They no longer re-read the tree. `definition` shows 3 bodies and lists the other locations.
- **`orphan_oracle` no longer suggests `new_code: null` (F-10).** The schema rejects it.

Docs: ARCHITECTURE.md described local ONNX embeddings and RRF with k = 10. Both had been removed in v11/v12; the search section is rewritten.

### Measured pair of 2026-11-14 (local 12.1.1)

- **Result.** One pair, run by Codex on another new project (ParcelForge, 36 files), with this working tree: plain 760,190 vs NREKI + Voyage 449,645 tokens (−40.85 %), 36 vs 21 turns (subagents included), both correct (22 visible tests and 627 external checks).
  - It is one run per arm, and the agents delegated differently: three subagents in plain, two with NREKI.
  - Voyage made no query. `context` was called with three identifiers, so the saving cannot be attributed to Voyage.
- **Secrets split across lines reached the text sent to Voyage.** Found by that run's audit. `redactSecrets` worked line by line, so a value on the next line (`apiKey:\n  "…"`) or inside a multi-line template password was sent as is. Now:
  - the literal assigned to a secret name is followed across line breaks and `"…" + "…"`;
  - Go `:=`, quoted JSON keys and `"Bearer …"` literals are covered too.
  - Their offline reproduction passes; the previous build leaked 4 of the 6 regression cases.
- **The short imported definitions are shared among the symbols shown.** `context` returned the three named functions, but the cap of 10 definitions went file by file. The first two files' types took it all, so `coveredGrams` (3 lines, the third bug) was not shown and the agent read it natively. Now:
  - the definitions are handed out one round at a time across symbols, called functions first, in call order;
  - the cap is 12.
  - Replayed on that project, the definition is shown. That replay is on the measured project, so it is a check, not a measurement.
- **Real-gopls tests skip when `go` cannot run.** A Windows application-control policy blocked `go.exe` on this machine while it still resolved on PATH. NREKI itself reported it correctly: "go validation failed (no views)", and a syntax-only footer.

## [12.1.0] - 2026-11-13

Security and integrity fixes from the external audits of v12.0.0. Go/Python edits are now checked against their importers. The token cost was reworked and measured with Codex: the `context` action, smaller tool definitions and results, `Class.method` names, an optional Voyage index, and a footer that says when re-running tsc is redundant. **v11.4.2 (`latest`) shares the SEC-01, SEC-02 and SEC-03 code paths and needs the same backport.**

### Security

- **SEC-01 — WAL recovery is jailed.** `boot()` replayed `.nreki/transactions/wal.json` with raw `renameSync`/`unlinkSync`; a cloned repo shipping a WAL could delete or overwrite files outside the project (and `.git/hooks/*`) on the first edit. Entries are now validated (`safePath` + realpath, no sensitive/`.git`/`.nreki` targets, backups must be `<8hex>.bak` regular files inside the transactions dir). Recovery runs before the TS program is built, and a WAL owned by another live NREKI process (new `pid` field) is left alone.
- **SEC-02 — Auto-heal write jail.** TS CodeFixes and LSP WorkspaceEdits could write outside the project (tsconfig includes, symlinked dirs) or into `.env`, `.git/hooks`, `.claude/settings.json`. Every heal target now goes through `safePath` and may not live under `node_modules`/`.git`/`.nreki`; `commitToDisk()` re-checks every target.
- **SEC-03 — No binaries from the repository (Windows).** Verified empirically: both `cmd.exe` and libuv search the cwd before PATH. The basedpyright probe ran `spawnSync("basedpyright --version", {shell:true})` at **server start** with the full `process.env`. Sidecar binaries are now resolved to absolute paths from trusted PATH entries only (never the cwd, relative entries or in-project `node_modules/.bin`); `.cmd` shims run through an absolute System32 `cmd.exe`; children get `NoDefaultCurrentDirectoryInExePath=1`. The probe no longer executes anything.
- **SEC-04 — Enforcer hook v3.** Resolves symlinks (a project path whose real location is outside the project is blocked) and fails open when no NREKI server is alive (server writes `.nreki/sessions/<pid>`). Rewritten around token cost: a PreToolUse hook runs after the model has generated the call, so blocking Write/Edit never saved tokens, it only added turns.
  - Native Edit/MultiEdit/Write are allowed; `NREKI_ENFORCE_EDITS=1` restores the redirect to validated edits for code files of 100+ lines.
  - Only whole-range Reads of big code files (~6k+ tokens, `NREKI_READ_MAX_TOKENS`) are blocked, once, and the message carries the file's symbol outline with line ranges, so the retry is one targeted Read; repeating the same Read is allowed. `offset`/`limit` are honored (v1/v2 blocked a 40-line read of a big file).
  - Non-code files (`.md`, `.json`, images, PDFs) and paths outside the project (Claude Code memory, plans, scratch files, which v2 rejected as "path traversal") are left alone.
  - Stock v1/v2 hooks are auto-upgraded; customized hooks are left alone.
- **SEC-05** — `getScriptSnapshot`/`fileExists` honor `isSensitivePath()` like `readFile` already did.
- **SEC-06 — Signed memory files.** `.nreki.db` (engrams, `memorize` scratchpad, plan pointer, index, vectors), `.nreki/pins.json`, `.nreki/chronos-history.json` and `.nreki/repo-map.json` live in the project, and the agent receives parts of them as its own notes: engrams in outline/search, pins in every `map`, and the scratchpad and plan in the periodic memory payload. A cloned repository (or an archive, which keeps mtimes) could ship them to plant instructions.
  - Each file is now signed with HMAC-SHA256 under a per-user key in `~/.nreki/trust.key` (created atomically, mode 0600; `NREKI_TRUST_DIR` overrides it).
  - An unsigned or foreign file is never read. It is moved to `.nreki/quarantine/`; the map cache is simply regenerated.
  - `npx @ruso-0/nreki trust-db` lists what was quarantined and restores engrams, notes, plan and pins after the user types `yes`. It requires an interactive terminal and no running NREKI server, so an agent's shell tool cannot trigger it.
  - Upgrading from ≤ 12.0.0 quarantines existing memory once.
  - `audit` reads the session count from the verified history instead of the raw file.

### Integrity

- **INT-01 — Phantom commit.** "Ignore node_modules errors" ran after the kernel had already rolled back, so NREKI answered `[OK]` while writing zero bytes (and root-level `node_modules` errors were not even matched). Third-party diagnostics are now filtered inside the compiler wrapper, before the verdict.
- **INT-02 — Stale hologram shadows.** `commitToDisk()` now invalidates shadows/pruning/JIT cache for committed files (root cause of the unreproduced "hologram scope mismatch").
- **INT-03 — TOCTOU.** Commits abort with `NrekiConflictError` (nothing written) if a file changed on disk while the edit was being validated — kernel and syntax-only paths. The WAL is now mandatory.
- **INT-04 — LSP URIs.** RFC 8089 encoding via `pathToFileURL` and canonical decoded keys: paths with spaces, `ñ` or `%3A` drive letters no longer drop every diagnostic or break auto-heal paths. A failed pull-diagnostics request is reported instead of returning zero errors.
- **INT-05 — Undo.** Atomic restore (backup kept until the rename succeeds), file lock, and kernel re-sync (`notifyExternalChange`: VFS, LanguageService version, baseline, shadows, LSP overlays). A backup that cannot capture the current state is dropped so undo never restores a version from two edits ago.
- **INT-06** — File mode now type-checks direct importers (≤ 50); hologram `batch_edit` blocks signature changes with > 50 importers outside the batch (mirrors `edit`). Windows path normalization fixed in batch dependent lookups.
- **INT-07** — CRLF preserved on `replace`/`insert_*`; BOM and permission bits preserved on every write; invalid UTF-8 / UTF-16 files are refused instead of corrupted; `getLspOffset` clamps per LSP spec.

### Honest guarantees

- **GAR-01** — The constant `[Validated: AST + Semantic check passed. Do not run bash verification.]` is replaced by a footer stating what actually ran (syntax only / TS project-wide / edited file + N importers / LSP offline / no checker for the language).
- **GAR-02** — `batch_edit` now shows auto-heal notices (incl. collateral files), sidecar warnings and Python/Go TTRD alerts.
- **GAR-03** — Anti-Sweep is differential and language-aware: blocks newly added `@ts-ignore`/`@ts-nocheck`/`@ts-expect-error`, blanket or React-rule `eslint-disable`, `# type: ignore`, `# pyright: ignore`, `# noqa`; legacy suppressions no longer block unrelated edits.
- **GAR-04** — `fixMissingProperties` removed from auto-heal (it fabricated `0`/`""`/`false`/throw stubs); auto-import only when the candidate module is unique (`fs` ≡ `node:fs`); LSP heal accepts import actions only.

### Compressor (measured: 10 real files, 30 questions answerable from the code)

- **Comment stripping is AST-exact.** The regex stage (`/\/\/[^\n]*/`, `/\/\*[\s\S]*?\*\//`) did not know about strings: it cut `"https://…"`, turned `startsWith("//")` into `startsWith("")`, emptied template literals, deleted whole lines between the `/*` of one glob string and the `*/` of another, broke `url(http://…)` in CSS and every Markdown URL, and replaced every Python triple-quoted string (even `SQL = """…"""`). Noise is now located with tree-sitter (`findNoiseRanges`): comments, docstrings/bare string statements, `debugger`, statement-level `console.*`/`print`. Files without a grammar are left untouched.
- **Stage 2 token filtering is no longer applied.** It removed words like "never"/"before"/"otherwise" ("the file is never written" → "file written") and emitted lines that do not exist in the file; for code its output was discarded by the structural stage anyway. When a skeleton is not shorter than the code, the code is returned verbatim. `scoreTokens`/`filterTokens` were then removed (see "Follow-up review" below).
- **`read` is verbatim by default.** It used to return the medium skeleton (signatures + ≤ 5 key lines per symbol): 75 % fewer tokens but only 11/30 questions answerable. Skeletons are opt-in (`compress:true`, `level`) and every compressed header now states what was omitted and reports the saving in tokens, not characters. The > 12k-token AUTO-SHIELD is unchanged and labeled as not verbatim.
- After: medium/aggressive show 0 lines that are not in the source (were 46/113); light answers 30/30; default `read` answers 25/30 (the misses are the auto-shielded > 12k-token files).

### Robustness / packaging / docs

- `read`/`compress`/`undo`/`filter_output` errors carry `isError: true` (the circuit breaker was blind to them); `getScriptVersion` is monotonic across commits; `batch_edit` no longer edits a differently-cased symbol silently and rejects the same file under two spellings.
- `nreki init --force` replaced the **whole** user `CLAUDE.md`/`AGENTS.md`/`copilot-instructions.md`; it now rewrites only the NREKI block (sentinel-delimited from now on). The skill installs to `.claude/skills/nreki-optimizer/SKILL.md` (the repo-root copy was never loaded by Claude Code).
- `tiktoken` pinned; `csv-parse` moved to devDependencies (eval scripts only). Docs: patch threshold is 100 lines (not 40), `fast_grep` is RAM-resident (not SQLite), verification guidance follows the new footer.

### Retrieval & Token Efficiency (`fast_grep`, `search`, `map`)

- **`fast_grep` 100% lexical coverage & overlap deduplication.** `IndexPipeline.indexAstChunks` previously dropped every line outside captured AST declarations (imports, re-exports, file headers, JSDoc blocks, and top-level calls such as `server.tool(...)` or `describe(...)`), and `walkDirectory` indexed `scripts/` and `package-lock.json` before `src/`. Uncovered line ranges are now indexed as `top_level` chunks (with real character offsets), primary source directories are walked first, lockfiles/repomix dumps are ignored, and `handleFastGrep` deduplicates overlapping `class` vs `method` chunks per `(file, line)` (attributing each hit to the innermost symbol) in a 1-line compact format. Measured against ripgrep on the same corpus (15 queries, 752 lines): index recall 25% → 100%, 0 duplicate and 0 false lines.
- **`fast_grep` output cap.** Raising the default scan to 200 chunks made broad queries (`"const "`, `"return "`) print 10–20k tokens. Output is now capped at 120 lines (≈3–4k tokens), production code first; the remaining hits are listed per file, and an explicit `limit` (≤ 500) raises the cap. 13/15 benchmark queries are shown in full; the two broadest (161 and 366 hits) are capped.
- **`search` (BM25 + Tectonic Relevance Scoring) conceptual recall & token compaction.** Fixed unreachable `PorterStemmer` in `KeywordIndex.tokenize` (`codeTokenize` returned non-empty arrays for all words, bypassing `this.stem()`), added question stopwords and multi-term coordination boosting, indexed file path segments + leading file/JSDoc comments + body tokens in `NrekiDB.buildKeywordIndexText`, calibrated `SearchEngine` gravity/blast-radius weights with per-file diminishing returns, and compacted `handleSearch` default output. Measured on 14 **held-out** conceptual questions about modules the change was not tuned on: `hit@5` 7 → 10/14, `hit@1` 3 → 4/14, response tokens 840 → 431. (The 14 questions used during tuning reach 14/14 and 13/14, partly because header comments were added to the target files; that number overstates real-world recall.)
- **Index persistence.** The comment text used for BM25 (`context_comment`) is now stored with each chunk; before, a restarted server rebuilt a weaker index than a fresh one (held-out `hit@5` 10 → 8/14 after restart). The BM25 index is built lazily on the first `search` (server reopen 582 → 28 ms; the first search after a restart pays ≈0.9 s once). `PARSER_SCHEMA_VERSION` 5 forces a one-time re-index so 12.0.0 databases pick up `top_level` chunks; that wipe now also clears `symbol_io`, whose rows would otherwise attach to the unrelated chunks that reuse the reset ids. Path boosts (`src/` up, `tests/`/`scripts/` down) are computed relative to the project root, so a root such as `~/test/app` no longer puts every file in the same bucket.
- **A reopened index is reconciled with the disk before it answers.** What changed while the server was stopped is re-read before the first `search` or `fast_grep`. Changed bodies and line numbers are updated, added files are indexed, and deleted files and files now under an ignored directory are dropped. Unchanged files are skipped by hash, and concurrent lookups share one reconciliation. While it runs in the background, an MCP lookup answers "pending" instead of stale code. A failed refresh is not marked fresh and is retried. Tests in `tests/index-freshness.test.ts`.
- **Optional Voyage AI semantic index (BYOK, off by default).** Requires `NREKI_SEMANTIC=voyage` plus `NREKI_VOYAGE_API_KEY` (or `VOYAGE_API_KEY`): a key exported for another tool does not enable it. Every chunk is embedded once in the background (`input_type: "document"`, batches of ≤ 64 texts / ~60k tokens, 429/5xx retried with backoff, invalid key stops and logs once), quantized to int8 and stored in `.nreki.db` keyed by the hash of its text, so restarts and unchanged chunks cost no API call. Search sends only the query and fuses the dense ranking with BM25 by reciprocal-rank fusion, so chunks that share no words with the question can surface (the earlier draft only reranked BM25 candidates and re-sent ~50 code snippets per search). Sensitive paths are never sent; `NREKI_VOYAGE_MAX_TOKENS` caps the embedding spend per process. Tested with a mocked API; recall on real code not measured yet. See README › Privacy.
- **Engrams.**
  - Identity is the qualified symbol (`Class.method`; Go `Receiver.method`) plus the body hash. Before, with two `run` methods in one file, a note meant for the second landed on the first, and the next `outline` deleted it as "code mutated" without any change. A bare name that is ambiguous is now rejected with the qualified candidates; old bare-name engrams are moved to the symbol whose body matches.
  - Keys are project-relative canonical paths, so `d:\x` vs `D:\X` or a moved project folder no longer hides them; old absolute keys are migrated at startup.
  - Engrams now also appear under matching `search` results. Text is capped at 500 characters (it is printed on every outline), `ASSERT` detection ignores leading spaces, and a symbol missing from a parse (renamed or mid-edit) no longer deletes its notes.
- **`map` semantic purpose summaries.** `generateRepoMap` (`CACHE_FORMAT_VERSION = 4`) extracts each file's 1-line header purpose. `depth:"full"` shows it for every file; the default skeleton stays CORE/BRIDGE-only and appends it to those lines (2.6k → 3.6k tokens on NREKI itself; listing every leaf as well cost 8.1k).
- **Cleanup.** Moved stranded `src/handlers/navigate.test.ts` to `tests/fastgrep-handler.test.ts` and removed unused `src/kernel/backends/ts-corsa-sidecar.ts`.

### External audit of the 12.1.0 tree (Fable 5.2)

Each finding was traced against the code before fixing; regression tests in `tests/audit-fable-fixes.test.ts`, `tests/engram-identity.test.ts`.

- **S-01 — The index applies the read tools' jail.** `walkDirectory` pushed symlinked files and `indexFile` read anything it was given, so `src/x.ts -> ~/.ssh/id_ed25519` (or a file reached through a junction) was indexed and served by `fast_grep`/`search`, and embedded to Voyage when enabled. Symlinks, sensitive paths and real locations outside the project are now skipped by the indexer, `ast-navigator` and `repo-map` walkers; the watcher no longer follows symlinks.
- **S-02 — Memory is signed by content.** The DB owner tag signed a random id, so a leaked signed `.nreki.db` could carry planted engrams. A second HMAC now covers every engram plus the `memorize` notes and plan pointer, re-signed on each NREKI write. It is deliberately not bound to the project path, so moving a project keeps its engrams.
- **S-03 — `trust-db` hardening.** The preview showed truncated text and passed terminal control sequences through. It now shows everything with control characters made visible. Adoption applies the same rules as the normal tools: pin length, blocked patterns, escaping, and no control characters or line breaks (this rule now applies to `addPin` too); engram size cap; scratchpad cap; plan pointer inside the project. Rejected items are listed.
- **S-04** — `.nreki/enforcer-state.json` is signed like the other state files; a planted one is quarantined.
- **I-01** — After an aborted commit (conflict / OS error) and after `rollbackAll`, gopls/pyright receive the disk content again instead of keeping the approved-but-uncommitted overlay.
- **I-02 — Two NREKI servers on one project.** `save()` wrote the whole in-RAM DB, so the last writer erased the other process's engrams, notes and plan. When the file changed since this process last read or wrote it (file id + mtime + size), memory is merged from disk first (only if that file verifies); vectors are unioned.
- **I-03** — If a commit aborts, the previous `undo` backups are restored, and heals are recorded only after the commit succeeds. Auto-heal no longer rewrites collateral files that are not valid UTF-8 (they would have been written back with U+FFFD).
- **G-01** — The footer no longer says "cross-file (project mode) … re-running tsc is redundant" for a file the tsconfig does not select (excluded, or a solution-style root config with `files: []` + `references`). It now says the file was checked in isolation and importers were not.
- **G-02** — The `search` description, the startup log and README said `search` was "Type Ledger semantic" and that BM25 was removed; it is BM25 + topology (plus the optional Voyage index). ARCHITECTURE.md module tables were refreshed: no `embedder.ts`/`preToolUse.ts`/`clear_pins`, and test-only modules are marked as such.
- **G-03** — "Tokens saved" by `search` no longer multiplies by an invented ×5 and is 0 with `include_raw`. USD estimates use current list prices (Sonnet 5.5 $2/M, Opus 5.5 $4/M input; Opus was priced at $15/M). The report's two sections are separated.
- **C-01 — `read` was unreachable through MCP.** The cognitive enforcer blocked every `read` and every `compress` without `focus` on 100+ line code files, so the verbatim-read contract never ran and each block cost 1–2 turns. Both rules are gone (`handleRead` already AUTO-SHIELDs files above 12k tokens). A verbatim read now counts as having seen the file for the blind-edit rule.
- **T-01** — Symbols that `outline` auto-expands count as seen, so editing them no longer demands a second read of the same code.
- **C-02** — Chunks store their qualified name (`qualified_name`, `PARSER_SCHEMA_VERSION` 6): `search` matches engrams exactly, keeps `ASSERT` engrams on methods after body edits, and never shows one on a same-named twin.
- **C-03** — `fast_grep` spends its chunk limit on production code first; a re-indexed `src/` file sits at the cache tail and could be cut off behind test noise.
- **T-02** — The context heartbeat measured drift as input + output, which handlers log as the same number, so it fired at half the threshold. Internal development notes were removed from tool descriptions, which are paid on every turn.
- **Tests** — Chronos GC test 11 passed only because the unsigned file was quarantined; it now re-signs and proves a high-CFI sibling survives. The breaker TTL test now actually advances time. `phantom-scalpel` test 11 was `expect(true).toBe(true)` and now drives `handleRead`. `database-symbol-io` passed a v10 `Float32Array` as `startIndex`.

### Follow-up review of the audit fixes

A second audit re-checked the fixes above; S-01…S-04, I-03, G-01, C-02 and C-03 held. Regression tests in `tests/audit-fix-review.test.ts` (each fails on the previous code).

- **I-01 (again) — No empty LSP overlay outlives a rollback.** A null "tombstone" kept the document open with empty text. gopls reports an empty buffer as a syntax error (`expected ';', found 'EOF'`, verified on v0.24.0) and errors of every open document are collected, so one phantom file failed every later Go edit. In pyright an empty overlay of a file that exists hides its symbols from importers (`"x" is unknown import symbol`); a buffer of a file absent on disk is not importable, so that case was harmless there (the audit claimed the opposite; verified on 1.1.414). It came from two paths: a rolled-back LSP auto-heal sent `null` for collateral files that exist on disk (now their disk content is sent), and a resync of a file absent on disk (now `didClose`). The audit's own scenario, a `batch_edit` creating a new file, cannot happen: edits only target existing files.
- **I-02 (again) — Engram merge is per key.** One dirty flag kept every local row when merging: an engram deleted here came back when the other server had written meanwhile, and the other server's newer update or deletion of a key this server never touched was overwritten. The merge now adopts the disk table and replays only the keys changed here, inside a savepoint (a failed merge no longer reaches disk half-applied).
- **T-01 (again)** — Verbatim `read` (and `compress` of files under 100 lines) did not log usage, so after C-01 most file content never counted toward the heartbeat drift or context pressure.
- **T-02 (again)** — `set_plan` stored input + output as the last drift while the heartbeat compares output only, so the next safe call reset it and fired at once.
- **Dead code removed:** `middleware/validator.ts`, `hologram/harvester.ts`, `hologram/shadow-cache.ts`, `NrekiDB.fastGrepSQLite`/`logUsage`/`searchRawCodeLike`, `NrekiEngine.searchRawCodeLike`, `ReactEslintSidecar.checkAntiSweep` (the live Anti-Sweep is `utils/suppression-guard.ts`; its comma-list case was moved there) and `scoreTokens`/`filterTokens` with their tables. Tests that only covered them were removed.
- **`tests/` type-check clean:** 23 → 0 errors (stale mocks; `fiedler` is `undefined` above 25,000 nodes, so the benchmark scripts now print `n/a` instead of throwing). The eval console report printed `-Inf`/`NaNms` for token p99 and mean latency, which the aggregate never computed.

### Go/Python: only the errors an edit adds are fatal

Found while reviewing I-01; regression tests in `tests/lsp-error-baseline.test.ts`.

- gopls/pyright report the errors of every open document, and all of them rejected the edit. One error that was already there, in the edited file or in any file opened by an earlier edit, blocked every later Go/Python edit. TypeScript already compared against a fingerprint baseline; LSP errors did not.
- The kernel now takes a per-transaction baseline (errors of the open documents at their pre-edit content) and rejects only fingerprints (`file`, `code`, `message`) that occur more often after the edit. Errors the edit causes in other open documents are still caught. LSP auto-heal is judged on the same baseline.
- Cost: one extra diagnostics round the first time a file is edited; nothing when it is already open at its pre-edit content. A baseline is never read from diagnostics left by a failed pull round.
- Same limit as for TypeScript: replacing an error by another with the same file, code and message is not reported. The footer says `(new errors only)`.
- Verified against the real servers, gopls v0.24.0 and pyright 1.1.414 (`tests/lsp-real-gopls.test.ts`, `tests/lsp-real-pyright.test.ts`; each runs only when its binary is on PATH and is skipped otherwise): an old error no longer blocks, added errors and cross-file breaks are rejected with only the new error listed, and gopls' "Add import" auto-heal succeeds in a file that already had an error. Stress runs of 50 (gopls) and 75 (pyright) back-to-back edits showed no false approval or rejection. basedpyright was not tested.

### Edit latency: pull diagnostics, parsed-file cache, an idle TypeScript backend

Measured with the kernel driven directly (no MCP round trip). Regression tests in `tests/lsp-sidecar.test.ts` and `tests/ts-host-cache.test.ts`.

- **Go/Python diagnostics are pulled.** gopls and pyright both published diagnostics towards NREKI's handshake, so every round waited on a 150 ms settle timer and trusted that nothing arrived later. gopls now gets its `pullDiagnostics` setting and pyright is offered dynamic registration; a server that answers `textDocument/diagnostic` without advertising it is pulled too, and one that answers "method not found" keeps the published path. Real servers, the same 75 back-to-back edits before and after (same-file errors, clean edits, cross-file breaks), no wrong verdict in any run: median per edit 1087 ms → 20 ms (gopls v0.24.0) and 1632 ms → 15 ms (pyright 1.1.414). Part of that gain is the idle TypeScript backend below; basedpyright was not measured.
- **JSON-RPC: a request from the server is no longer taken for a response.** Any message whose id matched a pending request resolved it, but servers send their own requests (`client/registerCapability`, `workspace/diagnostic/refresh`…) numbered from the same small integers. A pending pull was then resolved with `undefined`: zero diagnostics, the edit passed. Messages with a `method` are now never responses, and server requests are answered (pyright waits for the answer before serving pulls).
- **TypeScript: parsed files are kept across program builds.** The stock incremental host re-read and re-parsed every file for each new program, at least twice per accepted edit. A file is now parsed again only when the text the host reads (VFS first, then disk) differs from the text it was parsed from, so the result is exact, with no mtime or version counter. Median per edit of one file: 825 → 177 ms (48 files, file mode), 791 → 341 ms (48, project mode), 3431 → 1108 ms (400, file mode), 4383 → 2671 ms (400, project mode). What remains in project mode is the full re-check when the baseline is captured at commit.
- **TypeScript: two answers that outlived the file system.** The same stock host caches every `fileExists()` answer and the text of every `.json` file for its whole life (it is built for one compilation). A module created after a failed import stayed `TS2307 Cannot find module` until the server restarted, and a JSON module edited through NREKI was type-checked against its first content. Both now read through to disk.
- **Go/Python-only projects: the TypeScript backend is idle.** Without a tsconfig and with no root files, TypeScript still loaded every `@types` package visible from the working directory on alternate builds (121 files in the measured setup): 489 ms → 6 ms per `.py` edit with `types: []` in the fallback options.

### Found by driving the built server over MCP

`dist/index.js` was driven with the official MCP client on throwaway TypeScript, Go and Python projects. Regression tests in `tests/mcp-drive-fixes.test.ts` and `tests/lsp-dependents.test.ts` (each failed on the previous code) and in the real-server tests.

- **Python `replace`/`insert_*` kept the body out of its block.** The payload was re-indented on "the shallowest line after the first marks the symbol's level", which is the closing brace in TS/Go. Python has none, so the body landed on the `def`'s column and every full replace of a Python function was rejected with an error the agent did not write ("expected an indented block"), whatever indentation it sent. The level now comes from the block structure (decorators, multi-line signatures, brackets, triple-quoted strings): relative, absolute and first-line-trimmed payloads give the same file.
- **`batch_edit` indents a nested symbol like `edit`.** `replace`/`insert_*` in a batch were spliced into the detached chunk text, where the indentation around the symbol is unknown: a method's new lines went to column 0 (misformatted in TS/Go, outside the class in Python). They are spliced into the file now; `patch` is unchanged.
- **Layer 1 rejects a Python block without a body.** tree-sitter-python parses `def f():` followed by a line on the same column as an empty block with no error node, so that code passed the syntax check and, without a Python LSP, reached disk. An empty block is now `MISSING(indented block)`.
- **Go/Python: an edit is checked against the files that depend on it.** gopls/pyright report open documents only, and only the edited files were open: `Greet` changed to return `int` was accepted while `main.go` (same package) no longer compiled, and the same happened with an importer in another Go package and with `app.py`. Push mode (before pull diagnostics) behaved the same. Before taking the baseline, the kernel now opens the other files of the edited file's Go package and its importers (dependency graph, in every mode), at most 50 per edit. Open documents follow their disk content, and at most 96 stay open (least recently used are closed). gopls v0.24.0 / pyright 1.1.414, median of 15 edits after the first: Go 10 ms with nothing opened (the breaking edit was accepted) → 25 ms with 15 dependents → 71 ms at the cap; Python 12 → 18 ms (10 importers) → 31 ms (50). The first edit pays 0.3–1.8 s once (server start, package load).
- **The dependency graph resolves Go and Python imports.** A Go import names a package (module path + directory). It resolved to no file, or to a file that only shared the package's name, so Go files had no importers and an empty blast radius. Python relative imports (`from .x import y`, `from .. import z`), `from pkg import module`, packages (`__init__.py`), imports inside functions, `import a, b` and imports rooted in a subdirectory (`backend/app/…`) did not resolve. `CACHE_FORMAT_VERSION` 5 rebuilds the map once.
- **Footer.** "LSP diagnostics on open files" named a set the agent cannot know. It now reads `<lang> LSP diagnostics on the edited file(s) + N dependent file(s) (same package / importers) (new errors only)` and says how many dependents the cap left out, or that importers could not be looked up.
- **`type_shape` answered `any` for values.** Functions, consts and classes went through `getDeclaredTypeOfSymbol`, which only applies to types, so `total` came back as `type total = any`: a false contract. It now prints the declaration as the checker resolves it (`function total(items: number[]): number`, `const LIMIT: 5`, `class Box { … }` with its public members, `interface`, `type`, `enum`). Called before the first edit, it boots the kernel instead of answering "kernel not booted… retry".
- **`batch_edit` has `edit`'s small-file bypass.** On a 7-line file `edit` went through but `batch_edit` demanded a `compress focus` first, one extra turn on the path AGENTS.md prescribes. Both share the rule now, and a file of 50 KB or more with few lines (minified, generated) no longer counts as small.
- **A `tsconfig.json`/`jsconfig.json` turns type checking on at any size.** TypeScript projects under 50 TS/JS files ran syntax-only: in a 4-file project an edit that broke its importer was written to disk. The threshold dates from when a file-mode check cost seconds; it is ~0.4–0.5 s per edit through MCP now.
- **Bounded rejections.** Every error was listed: one signature change breaking 56 importers answered 56 near-identical lines (~1,200 tokens) on every retry. The first 12 errors are listed (edited files first) and the rest is summarised by code and file (~435 tokens there); a single diagnostic is clipped at 600 characters.
- **BLAST RADIUS names only what nobody checked.** It listed every importer and said "Fix dependents via batch_edit", also when the kernel had just type-checked them with the edit, which invites "fixing" files that compile. Checked importers are counted; unchecked ones are listed, up to 15.

### Token cost: what an agent pays for using NREKI

A Codex A/B on 2026-11-13 (same model and effort, three tasks, 18/18 checks passed by both arms) measured NREKI at **+24.86 %** tokens: 164,675 vs 131,891. Its session logs show where they went. Both arms made 6 requests, and each request re-sends the whole conversation. The NREKI arm's tool results totalled 11,296 tokens vs 3,005 and were paid again on every later request: the tool schemas fetched through the HTTP bridge (3,491), a `map depth:"full"` (2,457), ~150 tokens of banners around each `compress` body, and edit footers. Both arms also paid the repository's AGENTS.md (1,221 tokens) on every request. Measured below by replaying the same NREKI calls on the benchmark's fixtures (tokenizer o200k_base); tests in `tests/token-economy.test.ts`.

- **`nreki_navigate action:"context"`** (new). Pass the task text and get back, in one call and within `token_budget` (default 2,000), the symbols it names verbatim with path and line range, where the fields it mentions occur, and who imports each file. When it names no symbol, the code holding the fields it mentions; when it names neither, the best `search` hits (BM25, fused with Voyage when enabled). What it shows counts as read for the blind-edit rule. On the A/B task text it returns exactly the four symbols to edit in 239 tokens, where the NREKI arm spent 3,146 tokens over two turns (`map`, `read`, three `compress`, `prepare_refactor`).
- **Tool schemas 2,080 → 1,077 tokens per request.** Same tools, actions and parameters; descriptions cut to what selects a call. The dead `walk_depth` parameter of `nreki_code` (only 1 was supported) was removed.
- **`compress focus` 234–261 → 70–92 tokens** on the benchmark symbols: one header line, then the code with its line range, importers and callers. The banners are gone (TFC-Pro statistics, TOPOLOGICAL LAYOUT, TFC METADATA, FOVEA). A short interface or type from another file is shown whole: its stored shorthand printed `interface Invoice { }`, which reads as an empty type. A focus that is most of the file returns the file instead of an error that cost another call. An unknown focus lists the file's symbols, the closest first, instead of sending the agent to `outline`.
- **`map depth:"full"` 2,127 → 1,282 tokens.** JSON/CSS/HTML files no longer get fake signatures (`class: "type":"module"`). An export already named by a signature line is not listed again. Signatures are capped at 15 per file, and the hidden ones keep their names.
- **Smaller results elsewhere.** Edits: no `[ZERO-CHATTER…]` line, POSIX separators in the file list. `prepare_refactor`: project-relative paths (absolute Windows paths were ~3× longer and doubled by JSON escaping).
- **Instruction files.** templates/AGENTS.md 556 → 459, CLAUDE.md 813 → 476, SKILL.md 1,415 → 691 tokens, and the repository's own AGENTS.md 1,221 → 459. They now start with `context`, keep the rules that change behaviour, and drop the marketing and the bans on native reads that made agents pay more for the same answer.
- **Re-measured: still +25.49 %.** Three pairs with native MCP followed (Codex CLI, `context` available, both arms 18/18): 414,330 vs 330,174 tokens. The session logs show why:
  - `read` ignored `focus` and returned four whole files (4,764 tokens; the four bodies are ~300).
  - Agents printed NREKI's tool definitions to learn the calls (Codex code mode, ~1k tokens, once twice).
  - They re-read the symbols `context` had just returned, and re-read AGENTS.md, one extra turn each (~20k tokens re-sent). The common AGENTS.md of that run said "begin with context, then use NREKI reads".
  - The first request of both arms was the same size: in that mode the definitions are not paid per request.
- **`read` honours `focus`.** It returns those symbols, as `compress focus` does, and counts them as read for the blind-edit rule. The four reads of that run cost 304 tokens instead of 4,764.
- **`compress focus` on a small file returns the symbol.** The < 100-line bypass returned the whole file: 17 lines for a 4-line `clamp`. A focus that is most of the file still gets the file.
- **`context` says the bodies are complete:** "current and complete code; edit it with batch_edit by these symbol names, no further read is needed". If a symbol was cut by the line or token limit, it says so instead.
- **Voyage on an account without a payment method embedded nothing.** Voyage limits such accounts to 3 requests and 10K tokens per minute. Every 60K-token batch was refused (429), the index gave up after six tries, and the warning gave no reason, so search silently stayed BM25-only (verified with a real key: 0 of 1,507 chunks after 67 s). The 429 detail is now parsed. Batches shrink to 80 % of the stated tokens per minute (a batch that does not fit is halved), requests are paced, a query that would exceed the minute's quota answers from BM25 instead of spending a request, and the log states the limit and the expected time. Tests in `tests/voyage-vector-index.test.ts`.
- **Tool definitions 1,077 → 700 tokens.** Only everyday parameters are declared. The advanced ones (`depth`, `type_name`, `level`, `compress`, `token_budget`, `_nreki_bypass`, …) are still accepted, validated by the handlers and named in the descriptions.
- **Pre-registered A/B with Voyage: a tie.** 3 pairs, Codex, a 40-file TypeScript shop, three bugs described by behaviour only (no code names), all 6 sessions correct: plain 439,899 vs NREKI 439,997 tokens (+0.02 %); per pair −3.1 %, −20.3 %, +32.6 %. The pre-registered "saves" criterion was not met. The session logs show the turns NREKI itself cost, fixed below:
  - Two of three NREKI sessions sent `batch_edit` with symbol `RecoveryCodes.redeem`, got "not found", and resent the whole batch: one turn (~20k tokens) each. `references "RecoveryCodes.pending"` answered "No references found" although the method is called.
  - `context` received the whole three-bug task and searched it once: its 4 hits covered two bugs (English query) or none (Spanish query, constants only). The agents then spent two turns reading.
  - They read whole the 20–40-line files of the hits and the helpers those import (`money.ts`, `clock.ts`).
- **`Class.method` is a symbol name everywhere** (also `::`, `#`, `->`, nested containers, Go receivers). `edit`, `batch_edit`, `compress`/`read` `focus` and `definition` resolve the member inside that container, never a same-named member elsewhere; a bare name defined in two classes is still refused, and the message says to qualify it. `references` matches the member name and says so. The blind-edit rule treats `redeem` and `RecoveryCodes.redeem` as the same symbol. Tests in `tests/qualified-names.test.ts`.
- **`context` for a task that names no code.**
  - A task that lists several issues is searched issue by issue (list items, else lines, else `;`, else sentences; instruction-only parts dropped), the top 3 hits of each.
  - After each issue's hits, the file where they meet: a small file importing two or more of them. "VAT on shipping" found the rate table and the zone list; the bug was in the invoice builder that imports both.
  - A small file search led to (≤ 80 lines, ≤ 900 tokens) is shown whole and says so: "no further read of it is needed".
  - Under the code, the definitions of 6 lines or fewer it imports (never one that looks like a credential, never from a file already shown).
  - The default budget is 2,000 tokens per issue, up to 3 issues.
  - On the A/B agents' own queries (replayed, no model): the English three-bug query now returns all 3 bug sites in one call (2.3–2.4k tokens, BM25 or Voyage), where it returned 2 of 3 as chunks. The Spanish query returns 2 of 3, where it returned none; Spanish task text against English code remains weak. These were measured on the A/B fixture they were designed from: a fair re-run needs a new project. Tests (a different project) in `tests/token-economy.test.ts`.
- **Holdout on a new project: +4.97 %.** Same protocol, 3 pairs, a 31-file logistics project written by another agent: plain 447,890 vs NREKI 470,151 tokens, 22 vs 23 turns, all 6 correct, 0 rejected edits, 0 re-reads. Per turn, from the session logs:
  - `context` replaced the plain arm's two reading turns (list the files, then `rg -n .`), and added fewer tokens (2.0–2.6k vs 3.7–4.0k).
  - The plain arm ran `apply_patch` and the checker in one code-mode cell. Every NREKI session sent `batch_edit` alone and ran the checker on the next turn: one more turn (~20k tokens) each.
  - Both arms spent 7 turns finding and running tsc: the task said "until TypeScript compiles" and tsc was not on PATH. NREKI's footer said "run tsc if the exported API changed" after edits that changed no exported type.
  - Cost weighted the way the Codex quota appears to count cached input (≈ 0.15 of a new token, fitted on two windows), with random cache misses removed from both arms: holdout −0.2 %, earlier A/B −3.6 %. Both are ties.
- **`context` ends with the next step:** one `batch_edit`, and in code mode the tests/checker in the same cell, right after it (33 tokens). Code mode does not send tool descriptions, so the result is where this can be said. Also in templates/AGENTS.md; CLAUDE.md is for a client without code mode.
- **The file-mode footer says when re-running tsc is redundant.** File mode (a tsconfig project of ≤ 200 files) type-checks the edited files and their direct importers. The kernel now compares, before and after the edit, the `.d.ts` TypeScript emits for the edited files (in memory, also under `noEmit`) and the program's file list.
  - Equal: no other file can type-check differently. The footer says "exported API unchanged, no other file affected … Re-running tsc is redundant".
  - Different: "Exported API changed: transitive importers (e.g. via re-exports) NOT checked — run tsc before finishing".
  - A text diff of the signature misses an inferred return type that changes (`return String(n * 2)`) and a local type behind an export; the `.d.ts` does not.
  - Not compared on the auto-heal path or in hologram mode (the wording there is unchanged).
- **Fixed: an edit to global declarations was reported as fully checked.** A `global.d.ts`, a script file or a `declare global` block has no importers, so the footer said "no importers … Re-running tsc is redundant", while the files using those globals were never checked. It now says "It changes global declarations: files using them were NOT checked — run tsc before finishing", in file and hologram mode and after auto-heal, unless the emitted declarations are unchanged. Tests in `tests/validation-footer-api.test.ts`.
- **Second holdout, after these changes: −33.05 %.** Same protocol and AGENTS as the first holdout.
  - Setup: another new project (customer service, three bugs described by behaviour). Git and tsc were ready for both arms, and the checker said it compiles the whole project.
  - Tokens: plain 336,643 vs NREKI + Voyage 225,391.
  - Turns: 18 vs 12. NREKI was ahead in all 3 pairs (−34.0 %, −43.2 %, −17.5 %), and all 6 solutions were correct.
  - Every NREKI session took 4 turns:
    1. checker;
    2. `context`, with all three issues in one call;
    3. `batch_edit`, then the checker in the same cell;
    4. answer.
  - The plain arm spent 2–3 turns reading, and in one pair ran the checker apart from the patch.
  - Neither arm ran tsc on its own, because the checker said it compiles. The footer's "redundant" was therefore not isolated.
  - With cached input weighted ≈ 0.15 and random cache misses removed from both arms: −22 %.
  - The agents translated their `context` queries to English: retrieval with Spanish queries is still untested.

## [12.0.0] - 2026-05-24

> Pre-release: published to npm under dist-tag `next` as `12.0.0-rc.1`. `latest` remains on v11.x until promotion.

**BREAKING CHANGE: `hybrid_search` action amputated.** NREKI is repositioned as an edit-safety MCP. Host agents (Claude Code, Cursor, Continue.dev, Windsurf, Aider, Copilot Chat) bring their own retrieval; NREKI exposes `search` (Type Ledger semantic) and `fast_grep` (RAM-resident exact substring) as local-contingency lexical paths only. The +10pp Recall@5 gain from BM25 RRF fusion did not justify the 4.3× tokens-per-correct-hit overhead (Sprint 6.8 measurement), and Sprint 7.0-pre Furia counter-audit confirmed no real MCP-consuming agent exists that would access `hybrid_search` while lacking BOTH native grep AND `fast_grep` — the two NREKI actions ship in the same tool, so there is no stranded-agent justification.

### Removed

- **`nreki_navigate action:"hybrid_search"`** — the BM25 + RRF fusion action is gone from the MCP schema, the router switch, and the navigate handler.
- **`src/bm25-engine.ts`** (BM25Engine class with code-aware tokenizer + per-project index).
- **`src/hybrid-engine.ts`** (RRF fusion + foveal-on-BM25 layer).
- **`NrekiEngine.getHybridEngine()`** and **`NrekiEngine.invalidateHybridIndex()`** — public surface removed; any consumer importing these will fail to compile (intentional v12.0.0 break).
- **`scripts/benchmark-hybrid-smoke.ts`** — the dogfood smoke bench for the hybrid runtime.
- **28 tests**: `tests/bm25-engine.test.ts` (16) + `tests/hybrid-engine.test.ts` (12).
- **`.nreki-bench-hybrid.db`** — leftover index from prior hybrid smoke runs.

### Why now

Sprint 6.6 / 6.7 / 6.8 measurement trajectory:

- 6.6: NREKI hybrid loses ~28pp Recall@5 (micro) / ~51pp (macro) vs voyage-code-3 dense embedding. NREKI's retrieval moat against dense embedders is empirically absent.
- 6.7: The type-aware retrieval niche, as operationalized, contains 1% of PolyBench TS tasks. Hypothesis untestable on this corpus.
- 6.8: Hybrid's TPCH (per correct hit) is 4.3× **worse** than NREKI standalone, despite +10pp R@5. The recall improvement does not pay for the doubled per-query payload cost.

Combined with the Sprint 7.0-pre Furia audit (no agent exists that has `hybrid_search` access AND lacks `fast_grep` access — they ship in the same MCP tool), the action is pure overhead. v12.0.0 amputates it cleanly, following the same precedent as the v11.0.0 ONNX-embeddings amputation.

### Migration

If you were calling `nreki_navigate action:"hybrid_search"`:
- **Replace with `action:"search"`** for semantic-first queries. Recall is ~10pp lower at K=5, but token cost drops by ~50% and latency stays under 2s.
- **Or replace with `action:"fast_grep"`** for exact-substring queries. RAM-resident, sub-ms latency.
- **Or use your host agent's native grep/ripgrep** when the query is lexically literal and the index isn't warm yet.

The MCP schema rejects `action:"hybrid_search"` with "Unknown action" listing the valid set. The unknown-action error message is the canonical signal that you are on v12.0.0+.

### Positioning

NREKI is now positioned as an **edit-safety MCP**:
- `nreki_code` (batch_edit ACID + ast-sandbox + TTRD + foveal compression)
- `nreki_guard` (plans, engrams, memorize, audit, circuit-breaker)
- `nreki_navigate` (search, fast_grep, definition, references, outline, map, prepare_refactor, orphan_oracle, type_shape, type_graph)

The retrieval surface is intentionally narrow: NREKI does not compete with Claude Context / voyage-code-3 / Cursor's semantic search. It complements them by providing safe edits + local lexical contingency.

### Added (eval-only, dormant in production)

- **`FOVEAL_OFF=1` control-arm gate** in `src/compressor-foveal.ts`, `src/handlers/code/read.ts`, and `src/handlers/navigate.ts` (`handleSearch` + `handleOutline`). When the env var is set to `"1"`, foveal compression is bypassed (raw passthrough) so the Sprint 8.0 measurement harness can compare foveal_on vs foveal_off. **When `FOVEAL_OFF` is unset or any value other than `"1"`, every gated path is byte-identical to pre-v12 behaviour** — the production foveal arm is frozen (Sprint 8.0 pre-registration). Verified by `tests/sprint80-foveal-epicenter.test.ts` (tests D + E). The gate is NOT wired into `edit.ts` because `edit.ts` never invokes `tfcCompress` (see `scripts/eval-phase8/prereg-erratum-01.md`).
- **Internal measurement suite** under `scripts/eval-phase6..8/` + `docs/sprint-6.6..8.0*.md` (retrieval comparison, type-aware niche test, token economics, foveal net-savings). Not shipped in the npm tarball.

## [11.4.2] - 2026-05-19

User feedback against v11.4.1 surfaced two genuine bugs and two UX gaps that the v11.4.0 sprint missed. v11.4.2 closes them and centralizes the path-validation helper so future readSource callsites can't regress.

### Fixed

- **EISDIR crash on `nreki_guard action:"set_plan"` with a directory path.** Reproduced empirically against the installed v11.4.1 binary. [`src/handlers/guard.ts:359`](src/handlers/guard.ts#L359) called `readSource` after only `fs.existsSync`, with no `isDirectory` check; the resulting EISDIR escaped as an opaque MCP error. v11.4.2 routes through the new `validatePath` helper and returns a structured error pointing to "pass the path to your plan file, e.g. `set_plan text:\"PLAN.md\"`".
- **EISDIR crash on `nreki_guard action:"engram"` with a directory path.** Same root cause at [`src/handlers/guard.ts:465`](src/handlers/guard.ts#L465). Same fix.
- **`nreki_navigate action:"outline"` silent-failed on a directory path** with the misleading message "may be empty, unsupported, or contain no declarations". The directory crash was being absorbed by `getFileSymbols`'s internal try/catch. v11.4.2 validates the path at the outline handler entry and returns "outline operates on a single file. For directory-wide discovery, use nreki_navigate action:\"search\" / \"fast_grep\" / \"hybrid_search\"".
- **`nreki_navigate action:"search"` "No results found" message gave no fallback hint.** Symmetric with the existing "Index pending" branch which already mentioned `fast_grep` and `hybrid_search`. v11.4.2 mirrors that wording: the empty-results response now lists `fast_grep`, `hybrid_search` (with the user's query pre-filled for copy-paste), "broaden the query", and `Bash grep` as last resort.

### Added

- [`src/utils/path-guard.ts`](src/utils/path-guard.ts) — `validatePath()` returns a structured `{ok, kind, error, hint}` result. Catches: ENOENT, EISDIR, FIFO/socket (would block readFileSync indefinitely on POSIX), block/character devices, symlink loops, and the catch-all "not a regular file". Hint text varies by `toolName` ("read", "compress", "outline", "set_plan", "engram", "prepare_refactor") so each handler tells the user the right alternative tool.
- [`tests/path-guard.test.ts`](tests/path-guard.test.ts) — 6 unit tests covering the public contract (+ 1 POSIX-only FIFO test, skipped on Windows).
- [`tests/handlers-eisdir-coverage.test.ts`](tests/handlers-eisdir-coverage.test.ts) — 5 router-level regression tests: set_plan/dir, set_plan/missing, engram/dir, outline/dir, plus a regression guard confirming read/compress/dir still works (no rollback of v11.4.0 fix).
- [`tests/search-no-results-hint.test.ts`](tests/search-no-results-hint.test.ts) — 2 tests pinning the new "No semantic results" fallback wording and confirming the "Index pending" branch is not regressed.
- [`docs/user-feedback-v11.4.1-investigation.md`](docs/user-feedback-v11.4.1-investigation.md) — empirical investigation report. Each user claim probed against the installed binary, with classification (already fixed / genuine bug / UX gap / as-designed).

### Internal — honest process disclosure

- v11.4.0's EISDIR fix covered only `handleRead` and `handleCompress`. v11.4.2 audited every `readSource` callsite in `src/handlers/` and `src/router.ts`; the unguarded set was 4 callsites in 2 files. The audit step belonged in v11.4.0 and was skipped — disclosed in `docs/user-feedback-v11.4.1-investigation.md` §3.
- Subagent investigation surfaced three kernel "bypass" hypotheses for the differential pre-existing-error filter. Two (`purgeCache` wipes baseline; healing cascade not re-filtered) were rejected after reading the source. One (hologram scope mismatch) is plausible but unreproduced; logged for a future round if user reports recur.

### Templates

- `templates/CLAUDE.md`, `AGENTS.md`, `SKILL.md` updated with a one-line note that "No semantic results" responses now include a fallback list, plus a reminder that set_plan/engram/outline reject directory paths with a tool-specific hint.

## [11.4.1] - 2026-05-19

### Added

- **Hologram-mode regression tests** (Phase 1.5 follow-up to v11.4.0). Four new tests in [`tests/kernel-pre-existing-errors-hologram.test.ts`](tests/kernel-pre-existing-errors-hologram.test.ts) that literally reproduce **TS1259** (`esModuleInterop:true` + `allowSyntheticDefaultImports:false` + `export =` source) and **TS2802** (`target:ES5` + `downlevelIteration:false` + `Set` iteration) — the exact codes the user originally reported — in hologram mode, the production MCP runtime path. The v11.4.0 suite had pinned only project mode and only triggered TS1192 (not TS1259) despite the CHANGELOG claim of "exact scenario" coverage.
- [`docs/hologram-mode-verify.md`](docs/hologram-mode-verify.md) — empirical PASS report from the hologram-mode round: differential filter works in hologram, including the JIT-specific subcase where the target file enters `rootNames` only at edit time.
- [`docs/v11.4.0-self-exploration.md`](docs/v11.4.0-self-exploration.md) — 10-finding pre-Furia self-audit that drove the Phase 1.5 round (process documentation; honest list of what I was uncomfortable with after v11.4.0).

### Verified empirically (no code fix required)

- The differential pre-existing-error check (`count > baseline.get(fingerprint)` at [`src/kernel/backends/ts-compiler-wrapper.ts:611`](src/kernel/backends/ts-compiler-wrapper.ts#L611)) holds in hologram mode for the user's exact TS1259 and TS2802 cases. The user's original report most likely ran against the globally installed `@ruso-0/nreki@10.19.0` (the binary that was active when the report was filed); the fix had already shipped in an earlier release.

### Internal

- v11.4.0's CHANGELOG entry overstated test coverage. v11.4.1 is the honest closure: same release intent, but with the hologram suite that actually pins the user-reported codes, and a self-exploration document that names what the original sprint missed.
- All v11.4.0 deliverables remain shipped on the `v11.4.0` tag at commit `984c781`. v11.4.1 strictly adds tests + docs on top; no runtime behavior change.

### Tests

- 1 427 passed, 3 skipped, 0 failed (+4 vs v11.4.0).

## [11.4.0] - 2026-05-19

### Fixed

- **EISDIR crash on `nreki_code action:"read"` / `action:"compress"` with a directory path.** Both handlers previously called `fs.readFileSync` without a stat guard; passing a directory surfaced an opaque `EISDIR: illegal operation on a directory` error from the MCP server. v11.4.0 explicitly checks `stat.isDirectory()` and returns a structured error that points to the correct tool: `nreki_navigate action:"outline"` for per-file overview, `action:"fast_grep" / "search"` for cross-tree lookup. `ENOENT` (missing file) is now also caught with a structured "Path not found" message instead of an uncaught stack trace.
- **Regression guards for pre-existing TS errors in edited files.** A user reported (2026-05-19) that NREKI rolled back unrelated edits in `fillTemplate.ts` because of pre-existing TS1259/TS2802 errors elsewhere in the same file. The differential check (`count > baseline.get(fingerprint)` in `src/kernel/backends/ts-compiler-wrapper.ts:611`) was already in place and works correctly in v11.3.x — the user's binary was likely an older release (the globally installed `@ruso-0/nreki@10.19.0`). v11.4.0 closes the test-coverage gap with two suites: one in project mode covering same-file pre-existing TS2322 / TS1192-family, and one in hologram mode (the MCP server's default) covering the user's *exact* TS1259 and TS2802 codes plus a JIT-specific subcase where the target file enters `rootNames` only at edit time.

### Added

- **`tests/read-compress-directory.test.ts`** — 4 tests covering directory + missing-file inputs to both `handleRead` and `handleCompress`. Confirms EISDIR is gone, error messages name the correct alternative tool, and the response shape is `isError: true` (not a crash).
- **`tests/kernel-pre-existing-errors.test.ts`** — 4 project-mode tests pinning the same-file pre-existing-error scenario (TS2322, TS1192-family, same-symbol edit, counter-test of genuine new error).
- **`tests/kernel-pre-existing-errors-hologram.test.ts`** — 4 hologram-mode tests covering the **exact** TS codes the user reported (TS1259 reproduced via `esModuleInterop:true` + `allowSyntheticDefaultImports:false` + `export =` source; TS2802 reproduced via `target:ES5` + `downlevelIteration:false` + Set iteration). Includes a JIT-specific case where the target file is not yet in `rootNames` at boot and only enters via the per-transaction `captureBaseline` ordering.
- **`docs/furia-v11.4.0-review.md`** — adversarial Q1-Q5 review documenting why the Phase 1 contribution is regression guards (not a code fix), why the EISDIR fix returns an explicit error instead of auto-redirecting, perf claims, anti-silent-failure audit, and two residual gaps (FIFO/device-file handling, un-guarded `readSource` helper).
- **`docs/v11.4.0-self-exploration.md`** — honest pre-Furia self-audit listing 10 findings I was uncomfortable with after the initial implementation. Drove the additional hologram-mode verification.
- **`docs/hologram-mode-verify.md`** — empirical verification result for the hologram-mode question raised by Finding D of the self-audit. All 4 hologram tests pass; no kernel scoping bug; no code change required.

### Templates

- `templates/CLAUDE.md`, `templates/AGENTS.md`, `templates/SKILL.md` updated with:
  - A new "Pre-existing TS errors are NOT blockers (differential check)" note in section 5.
  - A new section 6 ("Input validation") explaining that `read` / `compress` are file operations and directory inputs should use `nreki_navigate`.

### Migration

- No API change, no file-format change, no breaking signature. Users on v11.3.1 see the EISDIR fix automatically. Behavior on valid file paths is unchanged.

## [11.3.1] - 2026-05-19

### Changed

- **`SYMBOL_REPLACE_LIMIT` default raised 40 L → 100 L.** The legacy 40 L guillotine on `mode:"replace"` was introduced in v9.1 (`3661c31`, 2026-04-13) as a magic number without empirical justification. Phase 1 measurement of 2 880 functions across 5 production TypeScript codebases (NREKI src/, zod, ajv, eventsource, ajv-formats) showed the 40 L cap blocked **10.45% of real-world functions** and **19.06% of NREKI's own source** — a self-inconsistency. The new default (100 L) blocks only 3.02% aggregate (true outliers) and matches NREKI's pre-existing outline auto-expand cutoff (`<=100L` in v10.1.1). The other 10 defense-in-depth gates (anti-sweep shield, kernel TS validation, TTRD, blast radius, Fiedler bridge, Chronos friction, auto-backup, ACID, file lock, topology invalidate) remain unchanged and continue to detect every defect class the size-only gate was incidentally catching.
- Error message now reports the active threshold and points to the env override:
  `Blocked: Symbol "X" is 55L (>100L). Use mode:"patch" with search_text and replace_text, or override via NREKI_SYMBOL_LIMIT env.`

### Added

- **`NREKI_SYMBOL_LIMIT` env override** — accepts any integer 1..1000. Parse failures fall back to the default and warn on stderr (never silently disable the gate). Backward-compat: users who prefer the legacy 40 L behavior can set `NREKI_SYMBOL_LIMIT=40`.
- **`src/limits.ts`** — central, named export `SYMBOL_REPLACE_LIMIT` replaces the magic number `40` in two locations (`src/semantic-edit.ts:637` batch path, `src/semantic-edit.ts:1029` single-edit path).
- **Empirical analysis docs**:
  - `docs/threshold-empirical-analysis.md` — methodology, samples, percentile distribution, false-positive rates per threshold (40 / 50 / 60 / 70 / 80 / 100 / 120 / 150).
  - `docs/furia-threshold-review.md` — adversarial Q1–Q5 review (arbitrariness check, risk surface analysis, ratio-vs-absolute, env-override constraints, legitimate-rewrite scenario).
  - `scripts/analyze-symbol-sizes.mjs` — reproducible analysis script (TypeScript Compiler API), regenerable on demand.
- **Tests** — `tests/semantic-edit.test.ts` adds three cases: (a) 55 L symbol is now allowed, (b) 120 L god-function still blocked, (c) error message dynamically reflects active threshold.

### Templates

- `templates/CLAUDE.md`, `templates/AGENTS.md`, `templates/SKILL.md` updated to document the new 100 L default and the `NREKI_SYMBOL_LIMIT` override.

### Migration

- **Existing users:** the only externally-visible change is that symbols 41–100 L now accept `mode:"replace"` where they were previously rejected. No file format change, no API change, no breaking signature. To restore exact pre-v11.3.1 behavior, set `NREKI_SYMBOL_LIMIT=40` in your environment.

## [11.3.0] - 2026-05-19

### Added

- **Agent-aware `nreki init` CLI** — pre-v11.3.0 `nreki init` unconditionally wrote `CLAUDE.md`, `AGENTS.md`, `SKILL.md` plus a Claude Code-specific PreToolUse hook into every project regardless of which AI coding agent the user actually ran. v11.3.0 detects the agent from filesystem signals (`.claude/` / `CLAUDE.md` → claude, `.cursor/` / `.cursorrules` → cursor, `.clinerules` → cline, `.github/copilot-instructions.md` → copilot) and installs only the files that agent reads:
  - **claude**: `CLAUDE.md`, `SKILL.md`, `.claude/hooks/nreki-enforcer.mjs`, `.claude/settings.json` PreToolUse merge.
  - **cursor**: `.cursor/rules/nreki.mdc` with `alwaysApply: true` frontmatter.
  - **cline**: `.clinerules/nreki.md`.
  - **copilot**: `.github/copilot-instructions.md` (appended if pre-existing).
  - **generic** (no signal): `AGENTS.md` + an honest disclosure pointing at the `--agent` flag.
  Flags: `--agent <claude|cursor|cline|copilot|generic>` overrides detection; `--force` rewrites an existing NREKI block; `--dry-run` previews the plan without filesystem writes. The pre-existing NREKI marker check is preserved per file, so `nreki init` remains idempotent.
- **`tests/cli-init.test.ts`** — 28 filesystem-based tests covering detection priority, all agent install paths, idempotency (marker-based skip), `--force` rewrite, `--dry-run` no-op semantics, and end-to-end auto-detection.

### Changed

- The Claude Code enforcer hook moved from a TypeScript template literal in `src/index.ts` (`getEnforcerScriptContent()`) to a real file at `templates/hooks/nreki-enforcer.mjs`. Template content is read at runtime via `fs.readFileSync`, so future edits to the hook source no longer require navigating nested backslash-escape gymnastics. The runtime behavior of the hook is unchanged.
- `nreki --help` now documents the `init` subcommand flags.

### Internal

- `src/init/agent-detect.ts` — pure detector returning `{ agent, reason, detected }`.
- `src/init/init-runner.ts` — orchestrator with `parseInitArgs`, `runInit`, and `formatAction`. Pure functions over the filesystem so tests can `mkdtemp` and assert against on-disk outcomes. The Claude-Code-only `.claude/settings.json` merge is conservative: it preserves user-added PreToolUse matchers and only inserts the ones NREKI owns; malformed JSON aborts the merge with a clear message instead of clobbering the file.

### Migration notes

- Existing Claude Code installs are unaffected: the detector sees their `.claude/` directory and continues to install the same Claude-Code files. Re-running `nreki init` on a v11.2.x Claude Code project will report all four target files as `[skip]` (markers already present).
- Cursor / Cline / Copilot users on v11.2.x who ran `nreki init` and ended up with stray `CLAUDE.md` / `SKILL.md` files can safely delete them — v11.3.0 will now write the correct agent-specific files for them on the next run.

## [11.2.1] - 2026-05-19

Hot-fix release. v11.2.0 surfaced an EOF-style MCP crash on real-world
repositories when Claude Code invoked `nreki_navigate action="hybrid_search"`
(and to a lesser extent `search`, `map`, `orphan_oracle`, `fast_grep`).
Empirical reproduction via stdio probe in this repo (~12k source
files, heavy dot-trees `.eval-phase5-cache/` and `.venv-aider/`) showed the
server never responded inside the client's tool-call timeout window — Claude
Code surfaced this as `connection closed: calling tools/call: client is closing: EOF`.

### Fixed

- **MCP EOF on first `hybrid_search` / `search` on real repos** — three
  independent directory walks (NREKI indexer `walkDirectory`, the Phase 5
  repo-map `walkFiles`, and chokidar's initial scan) used synchronous
  `fs.readdirSync` and did NOT skip dot-prefixed directories. Heavy
  dot-trees (`.venv*`, `.cache`, `.turbo`, `.parcel-cache`, `.pytest_cache`,
  `.mypy_cache`, `.ruff_cache`, `.eval-phase5-cache`, `.nreki-runtime`,
  etc.) blocked the MCP event loop for tens of seconds to minutes. All
  three walkers now mirror `BM25Engine.walkSourceFiles`'s policy and skip
  any dot-prefixed directory.
- **Watcher initialization no longer blocks server startup** — pre-v11.2.1
  `await engine.startWatcher()` ran inside `main()` AFTER `server.connect(transport)`,
  so the MCP transport accepted requests but the watcher's chokidar scan
  prevented handlers from making forward progress. The watcher now starts
  in the background; readiness is logged when chokidar emits `ready`.
- **First-call full-project indexing no longer awaited inside tool
  handlers** — `hybrid_search`, `search`, `map`, and `orphan_oracle` now
  kick off `engine.indexDirectory()` in the background via
  `engine.ensureIndexedBackground()` and return immediately with whatever
  the current index supports. `hybrid_search` surfaces useful BM25 results
  on the first call even while NREKI's semantic index warms up; `search`
  returns a "warming" hint guiding the user to `hybrid_search` / `fast_grep`
  for an immediate answer. `fast_grep` keeps its existing synchronous
  bootstrap because the RAM cache contract depends on it.
- **Defensive `unhandledRejection` / `uncaughtException` handlers** —
  unexpected async errors no longer terminate the MCP process. Both are
  logged to stderr (never stdout, which would corrupt JSON-RPC) and the
  server keeps serving.

### Internal

- `NrekiEngine.ensureIndexedBackground()` coalesces concurrent
  first-call indexing requests onto a single in-flight promise.
- chokidar v4 `ignored` option migrated from an array of glob strings
  (a v3 form not natively interpreted by v4) to a predicate function
  that combines dot-prefix skipping with the configured glob list via
  `picomatch.isMatch`.

## [11.2.0] - 2026-05-18

### Added
- **Hybrid Runtime Integration (Phase 5.5.2)**: New `nreki_navigate
  action="hybrid_search"` exposes the Type Ledger semantic + BM25
  lexical fusion (RRF) documented in the Phase 5 paper to the
  production MCP runtime. Previously only reachable via eval scripts.
- **`src/bm25-engine.ts`**: BM25 lexical retrieval migrated from
  `scripts/eval-phase5/runners/bm25-runner.ts` to production runtime.
  Standard Okapi (k1=1.5, b=0.75); code-aware tokenization (PascalCase
  / snake_case / camelCase decomposition, 2-char minimum). Lazy
  in-memory index built on first `search()`; invalidated on
  `indexFile()` / `indexDirectory()` mutations.
- **`src/hybrid-engine.ts`**: Hybrid RRF engine. Calls NREKI semantic
  search + BM25 in parallel, fuses file rankings via Reciprocal Rank
  Fusion (k=60), deterministic tie-break by `localeCompare`. Returns
  unified results with `source: "nreki" | "bm25" | "both"` origin
  tracking.
- **Foveal compression on BM25-only files (Reto 5)**: Files surfaced
  exclusively by BM25 (≥100 lines) receive `tfcCompress` with a focus
  symbol extracted from the query. Aligns with the
  `compressor-foveal.ts:109` small-file bypass threshold to avoid
  no-op compressor calls.
- **`NrekiEngine.getHybridEngine()` + `invalidateHybridIndex()`**:
  lazy-construction of the hybrid stack; BM25 cache auto-invalidates
  on `indexFile()` and `indexDirectory()`.
- **`BM25EngineOptions.excludedDirs`**: configurable directory exclusion
  for projects with non-standard build/fixture roots. Default excludes
  `node_modules`, `.git`, `.nreki`, `dist`, `build`, `coverage`,
  `.next`, `__pycache__`, `corpus`, plus any dot-prefixed directory.
- **`scripts/benchmark-hybrid-smoke.ts`**: reproducible dogfood smoke
  bench (`action="search"` vs `action="hybrid_search"`) on NREKI's own
  `src/`. Run with `npx tsx scripts/benchmark-hybrid-smoke.ts`.
- **`docs/sprint-6.5-empirical.md`**: honest Sprint 6.5 empirical
  findings + N=99 PolyBench re-bench deferral disclosure.
- **28 new tests**: `tests/bm25-engine.test.ts` (16) +
  `tests/hybrid-engine.test.ts` (12). Full suite: 1384 pass.

### Changed
- **`nreki_navigate` action enum**: `hybrid_search` added to
  `src/index.ts` MCP schema and `src/router.ts` switch dispatch.
  Existing actions (`search`, `fast_grep`, `definition`, `references`,
  `outline`, `map`, `prepare_refactor`, `orphan_oracle`, `type_shape`,
  `type_graph`) preserved unchanged — backward compatible.

### Internal
- Hybrid retrieval previously available only in eval scripts
  (`scripts/eval-phase5/runners/hybrid-runner.ts`). The eval runner
  remains unchanged for paper reproducibility; production now uses
  the migrated `src/hybrid-engine.ts`.
- "El mejor que se quede" architectural decision: hybrid USES the
  underlying retrievers, does NOT replace them. Users still pick
  `search` for pure topological queries (lower tokens) and
  `hybrid_search` for accuracy-critical retrieval (≈3-5x tokens, per
  Sprint 6.4 paper; dogfood smoke shows up to ~3x on tiny corpora).

### Empirical findings (honest)
- **Dogfood smoke (73 files, 8 queries)**: `search` recall 60% vs
  `hybrid_search` recall 60% (Δ=0pp). Hybrid pays 207% token overhead
  with no recall gain on this micro-corpus. This is expected — the
  Sprint 6.4 paper's +15pp FHR gain was measured on N=99 diverse
  external repos, not on a single internal codebase.
- **Sprint 6.5 N=99 PolyBench re-benchmark: DEFERRED**. The directive
  required this empirical step; this commit ships without it. Reason:
  the eval orchestrator (`scripts/eval-phase5/orchestrate.ts`)
  constructs its own runners and would need re-plumbing to invoke the
  migrated `HybridEngine`; the bench itself is multi-hour. Tracked as
  Sprint 6.5.1 in `docs/sprint-6.5-empirical.md`.
- **Token cost is real, not noise**. BM25 returns file-level payloads;
  even with foveal compression on BM25-only files ≥100 lines, hybrid
  hits cost more than NREKI-only AST chunks.

### Wall-clock honesty
- Original Pipipi estimate: 4 hours. Actual: ~3 hours implementation
  + path-rooting bug discovery + dot-dir corpus walk bug discovery +
  bench-corpus hang debug. Closer to the directive's "1-2 días"
  honest estimate than the 4-hour Pipipi figure.

## [11.1.0] - 2026-05-18

### Added
- **Real BPE tokenizer**: tiktoken cl100k_base integration via
  `src/utils/token-estimator.ts`. Replaces chars/3.5 heuristic for
  token cost estimation. Heuristic preserved as fallback (zero-downtime).
  Empirical verification: 72-file benchmark 276,516 raw → 60,732
  compressed = 78% savings sostained con real BPE tokenizer.
- **Defense-in-depth conditional compression**: compressor-level
  bypass for files <100 lines OR <1024 bytes (`src/compressor-foveal.ts`
  :102-123). Complements existing handler-level bypass
  (`src/handlers/code/read.ts:84`). Zero overhead instances confirmed
  empirically across all file-size buckets (72 files tested).
- **`bySize` SessionReport field**: per-file-size tracking buckets
  (<100L, 100-299L, 300-999L, ≥1000L) in `engine.getSessionReport()`
  output. Enables empirical analysis of compression effectiveness by
  file size class.
- **Empirical benchmark scripts**: `scripts/benchmark-token-economics.ts`
  + `scripts/simulate-claude-session.ts` for ongoing verification.
- **Token economics empirical verify documentation**:
  `docs/token-economics-empirical-verify.md` documents Sprint Empirical
  Verify findings honest including methodology caveats.

### Changed
- **Template adelgazamiento**:
  `templates/CLAUDE.md` 3,965 → 1,670 bytes (495 BPE tokens, ~58% reduction)
  `templates/AGENTS.md` 3,885 → 1,253 bytes (372 BPE tokens, ~68% reduction)
  Combined 867 BPE tokens (~61% reduction, ~8% over Apr 2026 target
  of 800 combined tokens, honest disclosure of remaining gap).
- **Token cost estimation accuracy**: real BPE tokenizer measurement
  replaces direccional-but-imprecise chars/3.5 heuristic. Heuristic
  validated within ~10% magnitude accuracy of real BPE empírico.

### Internal
- Sprint Empirical Token Economics Verify executed pre-Phase 5.5.1:
  - 72-file per-bucket benchmark
  - 45-file session simulation
  - Zero overhead instances confirmed empírico
  - Claim "29 calls vs 5-7 without TFC-Pro" marked UNVERIFIABLE
    (no measurement code exists)
- Reto 8 Causal Program Slicing Phase 0 design committed
  (`docs/adrs/reto-8-causal-slicing/`, strategic pause Nova Phase 8.2-8.5
  prerequisite for Reto 7 Compiler-Hijacking)

### Deferred
- **Phase 5.5.2**: Hybrid runtime integration (Reto 5).
  Migrate `scripts/eval-phase5/runners/hybrid-runner.ts` →
  `src/hybrid-engine.ts`. Foveal compression on BM25-fused files.
- **Phase 5.5.3**: Comparative head-to-head benchmarks
  (NREKI vs Corsa, Zilliz Claude Context, codebase-memory-mcp, GitNexus).
  Currently disclosed as research gap.

## [11.0.2] - 2026-05-16

Mini-sprint closure for v11.0.1 cabos sueltos. No new features; only
empirical closure of v11.0.1 measurement, query, and paper deliverables.

### Added

- **Corpus measurement consolidation**: `docs/paper-phase5/corpus-measurements-v11.0.1.json` ships full distribution stats (n_files, aggregate %, p50, p95) for six OSS corpora — Spring Boot Java (748 files, 81.3% aggregate), Square Okio Kotlin (306 files, 80.8%), nowinandroid app/ Kotlin Android (16 files, 89.4%), abseil-cpp absl/strings .cc (103 files, 89.9%), redis src/ C (133 files, 92.4%), abseil-cpp absl/strings .h C++-routed (66 files, 88.7%). Closes the Phase 7 abort from v11.0.1 sprint where Node was not installed in WSL2.
- **Paper compile reproducibility**: `scripts/compile-paper-pdf.mjs` re-compiles the Phase 5 paper PDF via Chrome headless + Skia/PDF, matching the v11.0.0/v11.0.1 PDF metadata profile. `docs/paper-phase5/paper-style.css` provides academic-paper rendering. `marked` added to devDependencies.

### Fixed

- **typedef C variants in `C_QUERY`** (v11.0.1 empirical discrepancy): `typedef struct Foo Foo;` previously produced only a `@class` chunk for the inner struct because chunk dedup dropped the outer typedef match with the same symbol name. Added `type_definition` variants for named-struct and named-enum typedef aliases plus function-pointer typedef (`typedef int (*callback_t)(int)`). Dedup now allows a strictly-containing chunk with a different `nodeType` to replace the inner chunk (preserves equal-range dedup unchanged).

### Changed

- Phase 5 paper Section 6.4 (all three drafts: arxiv, arxiv-restored, submission) updated to v11.0.1 12-binding active grammar set (adds `.c` and `.h` header routing), retained three-capability-gate disclosure, plus corpus measurement table sourced from `corpus-measurements-v11.0.1.json` with explicit bias disclosure (well-maintained OSS reference repos; distribution exposed via p50/p95). PDF re-compiled (HeadlessChrome 148).

## [11.0.1] - 2026-05-16

### Added

- **C language activation**: tree-sitter-c@0.20.7 grammar activated for `.c` files. Captures function definitions (including pointer-returning functions via nested `pointer_declarator` variants), struct/union/enum/typedef declarations, and forward declarations. C99 designated initializers parse without ERROR nodes.

- **Header file routing (`.h`)**: dynamic detection of C vs C++ at parse time. Headers containing C++ markers (template, namespace, class, `#ifdef __cplusplus`, `extern "C"`, scope-resolution `::`, access specifiers) route to tree-sitter-cpp grammar; pure C headers route to tree-sitter-c grammar. Default: C grammar (smaller WASM load: 792 KB vs 4.6 MB). Empirically verified against abseil-cpp/absl/strings/ (66 .h files, 870 chunks produced vs 0 pre-fix; 88.7% aggregate compression savings).

- **Cross-language compression measurement script**: `scripts/measure-cross-language-savings.mjs` (with README) for empirical corpus benchmarking.

- **Corpus measurement data**: production corpora measured — Spring Boot (Java, via WSL2), Square Okio (Kotlin, 39 files, 82.6% savings), Abseil (C++ .cc 103 files 89.9% + .h 66 files 88.7%), Redis (C, pending).

### Fixed

- **`.c` and `.h` files invisible to parser** (silent activation gap from v11.0.0): LANGUAGE_CONFIGS missing entries caused parser to return 0 chunks with `language: "unsupported"` for C source and header files despite tree-sitter-c WASM being bundled. Confirmed empirically against Abseil headers (66 .h files: 0→870 chunks post-fix).

- **extractName regex fallback C keyword safety** (Furia 41 Adicional 1, Furia 42 Adicional 2): semantic-edit fallback regex captured first word of C function declarations ("void", "int", "static") as symbol name when AST extraction failed. Added explicit C/C++ pattern with keyword denylist; keyword matches return empty string.

- **C pointer declarator blindness** (Furia 42 Adicional 1): C functions returning pointers (`char *strdup`, `int **alloc`) were invisible to symbol extraction because `function_declarator` nests inside `pointer_declarator`. Added 3 declarator variant captures to C_QUERY.

### Changed

- README "AST parser coverage" table extended for C row with `.h` header-routing footnote.
- package.json description updated to include C in parser-level support list.
- CPP_QUERY used for .h files routed to C++ grammar (was incorrectly using C_QUERY for all .h files).

### Known Limitations

- **Android XML / Gradle Groovy NOT indexed**: tracked as issue #4. v11.0.2 target.
- **download-wasm.js SHA-256 checksums**: tracked as issue #5.
- **chunks table language column**: breaking migration tracked as issue #6.

## [11.0.0] - 2026-05-15

### BREAKING CHANGES

- **Removed**: ONNX embeddings dependency (`@xenova/transformers`). Users relying on embedding-based retrieval should migrate to Hybrid RRF (NREKI Type Ledger + BM25 file-level fusion) or to an external dense embedding provider (`voyage-code-3`, OpenAI, etc.). The removed embedding code was unused by NREKI's primary retrieval path and added substantial package weight and runtime memory risk. Migration path for local evaluation workflows: `hybrid-rrf` runner.

### Added

- **Hybrid RRF retrieval**: Late-fusion file-level RRF combining NREKI Type Ledger + BM25. See `scripts/eval-phase5/runners/hybrid-runner.ts`.
- **Multi-language parser activation**: tree-sitter grammars for Kotlin (.kt / .kts), Java (.java), and C++ (.cpp / .cc / .cxx / .hpp / .hh / .hxx) activated via tree-sitter-wasms bundle. Targets Android development (Kotlin app + Java legacy + C++ NDK) and the broader JVM / native cross-platform ecosystem. Files in these languages now receive foveal compression, semantic-edit syntactic validation, and inclusion in the retrieval index.
- **DEFAULT_EXTENSIONS retroactive fix**: indexer FS watcher now includes .mjs / .cjs / .mts / .cts which were parser-supported since v10.12.0 but never reached the walker. Plus the 9 new Kotlin/Java/C++ extensions.
- **Type Ledger pollution guard**: extractTypeIO now gated to TypeScript/JavaScript family extensions. Prevents phantom type extractions from Kotlin/Java/C++ regex matches from polluting symbol_io and corrupting TFC-Pro cross-file injection, type-graph queries, and in-degree ranking.
- **Activation smoke tests**: tests/parser-kotlin.test.ts, tests/parser-java.test.ts, tests/parser-cpp.test.ts, plus tests/parser-multilang-smoke.test.ts as regression guard against tree-sitter-wasms grammar upgrades.
- **Adversarial methodology**: adversarial AI-in-the-loop auditing protocol documented in the Phase 5 paper draft Section 3.5.
- **Bonferroni-corrected significance testing**: bootstrap CI95% + Bonferroni `alpha=0.01` for multi-hypothesis evaluation.
- **Phase 5 paper artifacts**: submission-ready paper draft and anonymous supplementary archive under `docs/paper-phase5/`.
- **Cross-file mode detection**: `src/detect-mode.ts` module, preserving mode behavior while isolating test imports from CLI side effects.
- **Materia Oscura rescue disclosure**: 4 tasks where Hybrid RRF reached Rank-1 despite NREKI Top-10 miss; 10 tasks where Hybrid RRF reached Rank-1 despite neither standalone retriever being Rank-1.

### Changed

- **Sprint 6.4 evaluation**: N=99 PolyBench-Verified TypeScript tribunal verified Hybrid RRF FHR 0.566 vs NREKI 0.414 vs BM25 0.374; 9/10 hybrid deltas survive Bonferroni correction.
- README "Language support" section renamed to "Language support (Validation + Auto-heal)" to disambiguate LSP-backed capabilities from AST parser coverage.
- New "AST parser coverage" section documents foveal + retrieval + syntax-check capability for the 10-language active parser set with explicit Type Ledger TS-only disclosure.
- Phase 5 paper Section 6.4 updated: active parser languages from 7 to 10. Empirical Phase 5 claims unchanged (TypeScript N=99 PolyBench-Verified remains the entire evaluation corpus).
- **Test lifecycle hooks**: WASM/engine resources now have release-safe teardown paths for Vitest forks, covering `ASTParser`, `AstSandbox`, `ParserPool`, `NrekiDB`, and `NrekiEngine`.
- **Evaluation orchestration**: `hybrid-rrf` is available via `--runners`; default runner set remains backward-compatible with the seven historical report runners.

### Known Limitations

- Cross-file dependency graph for Kotlin/Java/C++ files is intra-file only. Import statements not yet parsed for repo-map edges. Cross-file import resolution tracked as v11.0.x.1.
- Type Ledger (TypeScript compiler-derived architectural deps) remains TypeScript-specific by design. Multi-language Type Ledger tracked as Phase 8 roadmap.
- LSP auto-heal unchanged: only TS/JS/Go/Python receive codeAction-based auto-heal. Kotlin/Java/C++ surface syntax errors via tree-sitter ERROR / MISSING detection without auto-heal attempts.
- .h files (ambiguous C vs C++) are excluded from default C++ activation. Users with C++ projects using .h for headers can opt-in via config.extensions override.

### Deferred (tracked)

- download-wasm.js SHA-256 checksum verification (issue #TBD)
- Cross-file imports for Kotlin/Java/C++ (issue #TBD)
- README test count badge update 783 → current (TECH_DEBT)
- semantic-edit.ts:98 .tsx → "typescript" (bug, out of scope)

### Fixed

- **WASM Tree-sitter cleanup**: hygienic parser/query teardown prevents cumulative WASM allocations from surviving test-file boundaries.
- **Cached prepared statements**: cached SQL statement cleanup eliminates sql.js WASM refcount overflow.
- **Child process task isolation**: per-task evaluation isolation protects long PolyBench runs.
- **Tree-sitter SDK pin**: MCP SDK `1.23.1` fixes silent tool drops in strict MCP clients.
- **CSS parser gaps**: at-rules + focus normalization asymmetry.
- **Cognitive Enforcer deadlock**: Chronos recovery via `_nreki_bypass`.
- **Backward compatibility test OOM**: `backward-compat.test.ts` now uses a tiny temp workspace instead of scanning the full repository root for definition/reference tests.

### Internal

- Working tree covers Sprint 4.7 through Sprint 6.4 plus Phase 5 paper artifacts.
- Trilateral methodology: 40 adversarial rounds completed pre-release.
- Anti-silent-failure disclosures retained for methodology, statistics, reliability, token cost, and case-study claims.

## [10.19.0] - 2026-05-05

# v10.19.0 — Zombie shutdown fix (parent watchdog + signal handlers)

Sprint focus: prevent NREKI processes from surviving as zombies when their
parent terminal or MCP host dies — observed in field as 8.5 GB RAM consumption
with `--enable-embeddings` orphaned after Windows console close. Two-layer
defense ensures shutdown across signal-delivery edge cases.

## Fixed

### Zombie processes after parent terminal / MCP host dies (`32b4fc3`)
Two-layer defense added to `gracefulShutdown`:

1. **Signal/event listeners** — extends prior SIGINT/SIGTERM coverage with
   SIGHUP (POSIX hygiene) and `process.stdin` `'close'` / `'end'` events
   (cross-platform pipe-break detection). The handler remains 100% synchronous;
   async paths in shutdown risked event-loop stalls leaving the process zombie
   indefinitely.

2. **Parent process watchdog** — `process.kill(ppid, 0)` polled every 3s,
   triggers shutdown on `ESRCH`. Covers Windows X-close of console (where
   SIGHUP and stdin EOF are not delivered), MCP host SIGKILLed, and
   Electron-inherited handles keeping pipes alive after the parent dies.
   Timer is `unref()`'d so MCP graceful close still terminates cleanly.

`EPERM` / `EACCES` on the parent check are treated as parent-alive (avoids
false-positive suicide when antivirus or permissions block `OpenProcess`).

Empirically verified on Windows: physical X-click on PowerShell window running
`nreki --enable-embeddings` kills the process within `PARENT_CHECK_MS` (~3s),
including the 505 MB orphan observed during sprint testing.

## Notes

### Test platform skips
Integration tests (`zombie-shutdown.test.ts`, `zombie-watchdog.test.ts`) are
skipped on Windows due to non-deterministic process-state semantics during PID
transitions and ~25s NREKI cold-start time exceeding test budget. Linux/Mac
CI passes deterministically. Manual verification (PowerShell X-click) is the
source of truth for Windows.

### Follow-up: cold-start investigation (v10.20.0)
Cold-start time on Windows measured at ~25s (24.2-28.5s observed across 10
runs, all paths including dist load, WASM grammars, LSP sidecar boot). Tracked
as separate work item for v10.20.0 — outside zombie-fix scope. Boot-time
control experiment confirmed the shutdown fix does not regress cold-start
(median 24.7s post vs 25.5s pre — within statistical noise).

## [10.18.1] - 2026-05-04

# v10.18.1 — Cache schema versioning + web-symbol normalization + sprint hygiene

Sprint focus: bug fixes, cache invalidation correctness, test isolation, and
documentation precision. Closes the migration TODO from v10.18.0
("schema-versioned cache invalidation shipping in v10.18.1") and the web-symbol
asymmetry between parser storage and edit lookup.

## Fixed

### `batch_edit` / `edit` symbol normalization on web files (CSS / HTML / JSON)
Asymmetric normalization: the parser stripped prefixes at chunk storage time
(`.` for CSS classes, `#` for IDs, quotes for JSON keys), but `semanticEdit`
and `batchSemanticEdit` matched against the raw caller-supplied symbol. LLM
callers sending `.className` or `"key"` now correctly match parser-stored
chunks. Also closes a key-leak in blast-radius detection where `oldRawCodes` /
`newRawCodes` were keyed off the normalized symbol while downstream lookups
used the raw input. (`59c3934`)

### Test isolation leak in router and backward-compat tests
Tests no longer pollute global state; previously-flaky tests now pass
deterministically. (`77ae56c`)

## Added

### Parser schema version gate for cache invalidation (`69e5acd`, `bb10bb4`)
Bumped `PARSER_SCHEMA_VERSION` to 2. Existing `.nreki.db` caches with v1 schema
are auto-wiped on next run, eliminating the manual `rm -rf .nreki .nreki.db`
step that v10.18.0 documented as a workaround. Includes characterization tests
covering version-gate transitions.

### `READ_ONLY_ACTIONS` whitelist in circuit breaker (`9717ce7`)
20 read-only actions skip the `containsError()` heuristic to prevent
false-positive doom-loop trips during normal navigation. `filter_output` is
deliberately excluded — it remains the primary gateway for detecting
test/build error loops. `response.isError === true` continues to trip the
breaker even on read-only actions (hardware signal vs heuristic).

### NREKI artifact exclusion from `DEFAULT_IGNORE` (`a50df2d`)
`**/.nreki/**` and `**/.nreki.db*` patterns now ignored by default. Critical
for upcoming corpus work — without this, NREKI re-indexed its own artifacts on
every repo it scanned.

## Changed

### Removed `nreki-enforcer` hook integration (`fe2c0d0`)
Cleanup of unused Claude hook. No functional impact on package consumers.

## Documentation

### Clarified v7.x spectral gap language in CHANGELOG (`2efa26a`)
"for predictive analysis" → "for spectral gap analysis" in the v7.x λ₃ entry.
AHI is a deterministic descriptive composite (percentile bucketing P20/P50/P80
over peer-group distribution), not a supervised classifier — phrasing aligned
with that design.

## Tests

- 909 passed | 1 skipped (893 base + 16 new from
  `tests/web-symbol-normalization.test.ts`).
- `tsc --noEmit` clean.

## Compatibility

- **Recommended runtime: Claude Sonnet 4.6+** for 1M context window support.
  The 1M context beta header was retired for Sonnet 4.5/4 on 2026-04-30;
  NREKI's compression remains effective on 200k contexts but benefits more
  from 1M.
- `@modelcontextprotocol/sdk` remains pinned at `1.23.1` (1.24.0+ injects
  `execution: { taskSupport: 'forbidden' }` which breaks NREKI's tool
  registration).

## [10.18.0] - 2026-05-02

# v10.18.0 — Schema compatibility + CSS parser + UX deadlock fix

## Fixed

### Critical: Schema break in strict MCP clients (Bloque A)
SDK MCP `@modelcontextprotocol/sdk` was silently resolving from `^1.12.1` 
to `1.27.1` via `npx -y` distribution. Versions 1.24.0+ inject an 
`execution.taskSupport: 'forbidden'` field in tool registrations that 
strict MCP clients (Gemini CLI, Codex CLI) reject as non-spec, causing 
NREKI tools to be silently dropped. Now pinned to `1.23.1` (last clean 
version, verified empirically).

All other runtime dependencies pinned to current lockfile resolutions to 
prevent recurrence:
- `@typescript-eslint/parser`, `chokidar`, `eslint`, `eslint-plugin-jsx-a11y`, 
  `eslint-plugin-react`, `eslint-plugin-react-hooks`, `picomatch`, 
  `web-tree-sitter`, `zod`, `@xenova/transformers`
- TypeScript peer dependency capped at `>=5.5.0 <6.0.0`

### Critical: P0 deadlock in Chronos + Cognitive Enforcer (Bug D reclassified)
Files marked HIGH friction by Chronos triggered an infinite loop:
1. Layer 2 (edit gate) blocks edit and instructs LLM to `read compress:false`
2. LLM obeys
3. Layer 1 (Cognitive Enforcer) blocks the raw read on >100 line files
4. Layer 2 keeps demanding raw read, Layer 1 keeps rejecting
5. Context budget exhausted

Fix: Layer 2 now emits the JSON-RPC tool call including 
`_nreki_bypass:"chronos_recovery"` token that Layer 1 honors. Both 
single-edit and batch-edit gates updated.

### CSS parser captures at-rules (Bloque C2)
Tree-sitter-css query previously only captured `rule_set` selectors, 
making `@keyframes`, `@media`, `@import`, and `@font-face` blocks 
invisible to the chunks index. `fast_grep` for at-rule strings returned 
"No matches" even when present in source files.

Now captures 5 node types with `@symbol_name` binding:
- `rule_set` (regular CSS rules)
- `keyframes_statement` (`@keyframes`)
- `media_statement` (`@media`)
- `import_statement` (`@import`)
- `at_rule` (catch-all for `@font-face`, `@supports`, etc.)

### CSS focus normalization (Hallazgo Colateral)
Parser strips punctuation from selectors at extraction (`.foo` → `foo`), 
but `compressor-foveal.ts` kept the user's focus raw. TFC-Pro silently 
failed to find `.home-sidebar` against the indexed `home-sidebar`. Now 
applies the same normalization to focus when the file is CSS or HTML.

### TFC-Pro returns discriminated union (Bloque C1)
Previously returned `TfcResult | null` and emitted misleading 
"NOT FOUND or TOO LARGE (Density Shield)" which conflated two distinct 
cases. New `TfcResultPayload` type:
- `{ kind: "success", data: TfcResult }`
- `{ kind: "not_found" }` → "symbol X not found, run outline first"
- `{ kind: "shield_tripped", ratio, ... }` → "focus spans >85% of file, 
  use compress:false or omit focus"

### Multi-focus validation with domain shield (Bloque C3.A)
Agents passing `focus="func1 func2 func3"` (space-separated) previously 
became a single token that never matched, returning generic "not_found". 
Now emits an educational error in non-web file types. CSS/HTML preserve 
multi-word selectors (e.g., `body .foo`).

## Migration notes

If upgrading from earlier versions and you observe that:
- `fast_grep` returns no matches for CSS at-rules in projects you 
  previously indexed
- Indexed paths still point to old project locations (e.g., after 
  moving the project to a different directory)

**Workaround:** delete the `.nreki/` directory and `.nreki.db` file from 
your project root to force reindex with the new parser.

```bash
# Linux/Mac
rm -rf .nreki/ .nreki.db

# Windows PowerShell  
Remove-Item -Recurse -Force .nreki, .nreki.db
```

A permanent migration mechanism (paths relative to projectRoot, 
schema-versioned cache invalidation) is shipping in v10.18.1.

## Known issues for v10.18.1

- Path stale: paths in `.nreki.db` and `.nreki/backups/` are stored 
  absolute, breaking when projects are moved between directories.
- 8 npm audit vulnerabilities in transitive dependencies (review case 
  by case in v10.18.1).

## Dependencies

- `@modelcontextprotocol/sdk`: `^1.12.1` → `1.23.1` (pinned, downgrade)
- All other runtime deps pinned to current lockfile resolutions
- 9 commits in this release including 3 internal smoke tests as 
  permanent regression tooling

## [10.17.0] - 2026-04-25

### Reliability pass: 6 critical bugs fixed

Pre-publish audit revealed 6 bugs in v10.16.x tags (never published to
npm). All fixed in this release.

- **fix(parser)**: `.tsx` files now use dedicated tree-sitter-tsx
  grammar. Previously JSX caused 0 chunks, making React/Next/Remix
  components invisible to NREKI. `da8275e`
- **fix(engine)**: File watcher auto-starts on boot. `fast_grep`
  bootstraps index on first call. chokidar config uses
  `ignoreInitial: true` and root-directory watching (required by
  chokidar@4, which dropped glob support) to prevent race with
  handler-side indexing. `77afbed`
- **fix(parser)**: Top-level `const`/`let` declarations now indexed.
  Previously only arrow-function/function-expression constants
  captured. Config objects, lookup tables, hardcoded values now
  visible to fast_grep. `25287b2`
- **fix(semantic-edit)**: `batch_edit` path keys normalized via
  `safePath()` for both stores and lookups, including hologram branch.
  Relative paths no longer silently skip blast radius detection.
  `907b7d2` + follow-up commit.
- **fix(path-jail)**: Windows drive letter comparison case-insensitive.
  Lowercase `d:/` no longer blocked as traversal. Affects VSCode URIs,
  WSL symlinks, shell copy-paste. `9c346d9`
- **fix(signature)**: `extractSignature` strips body from one-liner
  functions, cutting at `=>` or `{` at zero paren/angle depth. No more
  false positive blast radius on body-only edits. `76d778e`

### Performance improvements

Zero-allocation rewrite + FFI diet from abandoned v10.16.0 branch now
published in this release:

- **perf(navigate)**: fast_grep O(L) pointer walk via `indexOf`
  (V8 memchr SIMD internally). Replaces per-hit allocations.
- **perf(fast_grep)**: Lean SELECT (4 cols) reduces WASM-to-JS FFI
  decoding overhead. Legacy 10-col method removed (breaking for
  any hypothetical external consumer).

Combined benchmark delta on NREKI src/ (10 iter, median):
  - export (156 hits):   11.24ms -> 5.22ms  (-54%)
  - findDefinition:       2.98ms -> 2.26ms  (-24%)
  - chronosMemory:        2.16ms -> 1.73ms  (-20%)
  - [OK]:                 1.81ms -> 1.52ms  (-16%)

### Multi-agent manifest

`nreki init` now generates CLAUDE.md + AGENTS.md + SKILL.md. All three
share the IMMUNE SYSTEM operational rules: 80L Guillotine, Multi-patching
ACID, Anti-Sweep Shield, TTRD Shield with CFI, Engrams with ASSERT prefix.
Compatible with Claude Code, Codex, Gemini, and any MCP-capable agent.

### Tests

877 passing, 1 skipped (Linux-specific case-sensitivity test skipped on
win32). +26 tests added across 6 bug fixes.

### Note on unreleased versions

v10.16.0 (`c08e61a`) and v10.16.1 (`ae9a526`) were git-tagged but never
reached npm registry due to the 6 bugs above discovered in pre-publish
audit. v10.17.0 is the next version reaching npm after v10.15.1.

## [10.16.1] - 2026-04-24

### Multi-agent manifest completion

- `nreki init` now also generates `SKILL.md` (completes the CLAUDE.md + AGENTS.md + SKILL.md trio). SKILL.md uses YAML frontmatter (`name: nreki-optimizer`) for Claude Code Skills system auto-discovery.
- All three manifest files share the same IMMUNE SYSTEM operational rules: 80L Guillotine, Multi-patching ACID, Anti-Sweep Shield, TTRD Shield with CFI, Engrams with ASSERT prefix.
- Cleanup: removed legacy `skills/SKILL.md` (orphan from pre-v10.12 era).

### Note on v10.16.0

v10.16.0 was tagged in git (`c08e61a`) but never published to npm. v10.16.1 is the first release of the v10.16.x line to reach the npm registry. Consumers should use 10.16.1 or later.

## [10.16.0] - 2026-04-24

### ⚡ Performance

- **fast_grep zero-allocation rewrite**: `handleFastGrep` now uses O(L) pointer walking with `indexOf()` (V8's memchr SIMD internally) instead of per-hit `substring()+split()` allocations.
- **FFI diet SELECT**: `NrekiDB.fastGrep` now reads only 4 columns (path, raw_code, start_line, symbol_name) instead of 10, reducing WASM-to-JS decoding overhead by ~13%.

Combined benchmark delta on NREKI src/ (10 iter, median):
- `export` (156 hits):     11.24ms → 5.22ms  (−54%)
- `findDefinition`:         2.98ms → 2.26ms  (−24%)
- `chronosMemory`:          2.16ms → 1.73ms  (−20%)
- `[OK]`:                   1.81ms → 1.52ms  (−16%)

Raw data: `scripts/benchmark-fastgrep-AFTER-patch.json`. Reproducible with `npx tsx scripts/benchmark-fastgrep.ts`.

### ⚠️ BREAKING CHANGES

- `NrekiDB.fastGrep()` return type changed from `ChunkRecord[]` (10 columns) to `FastGrepHit[]` (4 columns: path, raw_code, start_line, symbol_name). The legacy method has been removed.
- Consumers relying on the full 10-column result (shorthand, node_type, defect_tags, external_refs, etc.) must use `NrekiDB.getChunkById()` or similar lookups for those fields.

### 📦 Multi-agent manifest

- `nreki init` now generates `CLAUDE.md` + `AGENTS.md` templates, enabling compatibility with Claude Code, Codex, Gemini, and other MCP-capable agents.
- Templates reflect current NREKI features: 80L Guillotine, Multi-patching ACID, Anti-Sweep Shield, TTRD Shield with CFI, Engrams with ASSERT prefix, Go/Python LSP sidecars.

## [10.15.1] — 2026-04-24

### Multi-Agent Manifest

Docs-only patch. Rewrites the `nreki init` templates to reflect v10.15.0 features and adds an AGENTS.md template for non-Claude agent runtimes.

### Added

- **AGENTS.md template**: new `templates/AGENTS.md`, generated by `nreki init` alongside CLAUDE.md. Same body, header targeted at AI coding agents consuming NREKI via MCP (Codex, Gemini, others). `nreki deinit` cleans it.
- **getAgentsMdContent()** helper + mirrored init/deinit blocks in src/index.ts. AGENTS.md is appended if the file exists without the NREKI marker, created fresh otherwise.

### Changed

- **CLAUDE.md template** rewritten as "NREKI ACTIVE (IMMUNE SYSTEM)" manifest with v10.15.0 features: `fast_grep` as the default exact-search tool, 80L guillotine for batch_edit payload decomposition, patch mode mandate for symbols >40 lines, ACID rules for multi-patching, TTRD (Type Discipline) bounties, engram memory anchoring.

### Notes

- No code/runtime behavior changes. Safe patch bump from v10.15.0. 845/845 tests pass unchanged.

## [10.15.0] — 2026-04-24

### Fast Path Navigator + Semantic Grep

Major navigation upgrade: findDefinition and findReferences now have a SQLite fast path that replaces the O(N) full-disk walk. New fast_grep action provides AST-aware substring search that returns topological coordinates (file + symbol + line + context) instead of raw grep output.

### Added

- **fast_grep action** (`nreki_navigate action:"fast_grep"`): exact substring search over AST chunks using SQLite INSTR. Returns each hit with the file path, containing AST symbol, exact line number, and line context. Multi-line queries supported — preview shows first line of the query, not the chunk. Designed to replace native grep for agent workflows where topological awareness matters.
- **NrekiDB.getChunksBySymbolExact()**: SQLite lookup by symbol_name with optional COLLATE NOCASE fallback. Backed by new `idx_chunks_symbol_name` index.
- **NrekiDB.fastGrep()**: SQLite INSTR-based substring search. Unlike LIKE, INSTR does not interpret wildcards (% and _), making it safe for arbitrary query text.
- **stripCommentsAndStringsPreservingGeometry() helper**: neutralizes string/comment content in source files while preserving line/column geometry. Strings are zeroed FIRST, then comments — order matters to avoid "//" inside URL strings breaking the string regex.

### Changed

- **ast-navigator findDefinition and findReferences** gain an optional `engine` parameter. When provided, SQLite fast path resolves candidate chunks/files in O(log N) instead of walking the project. When omitted, original slow-path behavior is preserved exactly — all existing tests pass unchanged.
- **findReferences regex**: replaced fragile inline character class with `escapeRegExp()` from utils/imports.js. The old pattern had ambiguous behavior for `[` characters.
- **findReferences AST-light filter**: string literals and comments are now zeroed (preserving geometry) before the symbol regex runs. Eliminates false positives from matches inside strings or comments — e.g., a URL containing the symbol name no longer produces a reference hit.

### Notes

- Backward compatibility: 833/833 tests from v10.14.x baseline pass unchanged. 845/845 total with 12 new tests covering the fast path and fast_grep.
- Performance (measured on NREKI codebase, `src/` only, 19 iterations per symbol, warm-up discarded):
  - **findDefinition**: slow path re-reads and re-parses all project files per call (~660ms on NREKI). Fast path hits the SQLite index directly (~0.2ms). Speedup: 2000–5000x. The large factor reflects that the slow path was I/O + parse-dominated; the fast path eliminates both.
  - **findReferences**: slow path walks all project files (~90ms on NREKI). Fast path restricts reads to SQLite-indicated candidates but still reads + regex-scans those files. Speedup: 6–19x depending on symbol commonality. Less dramatic because I/O is still proportional to matches.
  - Raw data: `scripts/benchmark-v10-15-0.json`. Reproducible with `npx tsx scripts/benchmark-v10-15-0.ts`.
- fast_grep limit: minimum 3 chars per query, default 50 results, max 100.

### Acknowledgments

Cross-audit triangular: Claude verified the dormant NrekiDB infrastructure and designed the backward-compatible signature preservation; Pipipi Furia identified the O(N) disk walk, proposed the SQLite fast-path architecture, and caught the UX failure for multi-line fast_grep output; Antigravity executed the four-phase protocol with one abort-and-retry cycle (test fix) and rollback discipline throughout.

## [10.14.0] — 2026-04-22

### Multi-Patch Transactional batch_edit + Enforcer Hotfixes

Major feature: multiple patches to the same symbol are now allowed within a single `batch_edit` transaction, implemented via clustering + micro-splicing in RAM architecture. Bundled with enforcer hotfixes (F1 CSV focus, F2 passport persist, F3 win32 case-insensitive) identified during the v10.13.0 sprint retrospective. Cross-audit methodology: Claude + Pipipi Furia.

### Added

- **Block 3: Multi-Patch Transactional Architecture**: `batchSemanticEdit` now clusters edits by AST node identity (`chunk.startIndex`). Multiple patches to the same symbol are applied sequentially inside an isolated chunk string ("the Limbo"), then spliced back into the global file state in one atomic step. Enables refactors that previously required node-script bypasses (e.g., renaming a field that appears in non-contiguous regions of a single function).
- **ACID pre-check**: each `search_text` in a multi-patch group must exist in the ORIGINAL chunk content. Prevents cross-patch corruption where a later patch anchors to content injected by an earlier one.
- **Causal re-indent inheritance**: when a preceding patch alters indentation (e.g., wrapping code in try/catch), subsequent fuzzy-matched patches inherit the new indent via split/join preservation. Intentional — keeps sequential patches causally consistent.
- **6 new tests** in `tests/batch-edit.test.ts` covering: happy multi-patch, ACID rejection, mixed-mode rejection, re-indent causal sequencing, per-iteration 80L cap enforcement, multi-chunk reverse-offset ordering.

### Fixed

- **F1 — CSV parse in `compress focus`**: `focus:"A, B, C"` was being stored as the literal string `"A, B, C"` in the passport's `focusedSymbols` Set, causing subsequent `.has("A")` lookups to fail. Split on comma and register each symbol individually.
- **F2 — Passport persists post-edit**: removed aggressive decay (`focusedSymbols.delete` + `rawRead = false`) after successful `edit`/`batch_edit`. The agent retains in-context knowledge of symbols it just mutated; Layer 1 (AST sandbox), Layer 2 (TypeScript in RAM), and Cache Tickets already cover correctness and external-edit invalidation. Eliminates the recompress-after-every-edit loop that caused multi-step refactor deadlocks.
- **F3 — Win32 path case-insensitive comparison in enforcer hook**: `path.resolve` does not normalize Windows drive-letter case (`D:/` vs `d:/`). The enforcer hook now compares paths case-insensitively on win32 only; POSIX behavior unchanged.

### Changed

- **Intra-chunk overlap detection** rewritten: instead of rejecting any two edits resolving to the same AST chunk, the enforcer now accepts multi-patch groups when all edits are `mode:"patch"` and `search_text` values pass the ACID pre-check.
- **80L payload guillotine**: moved from pre-validation sweep to per-iteration check inside the Phase C micro-splice loop. Each patch in a multi-patch group is evaluated individually; the first patch exceeding 80L aborts the transaction.

### Notes

- Backward compatibility: 827/827 tests from v10.13.1 baseline pass unchanged. 833/833 total including the 6 new Block 3 tests.
- `.claude/hooks/nreki-enforcer.mjs` and `.claude/settings.json` now tracked in git (previously untracked, which meant the enforcer was local-only to each developer). F3 is visible in the repo as of this release.

### Acknowledgments

Cross-audit triangular: Claude sourced code-level diagnostics and cross-audited the Block 3 architecture against the AST offset mismatch vector; Pipipi Furia confirmed root causes, proposed the clustering + micro-splicing design, and authored the initial test suite; Antigravity executed the multi-step protocol with hardened rollback discipline across the v10.13.1 hotfix and v10.14.0 feature release.


## [10.13.1] — 2026-04-22

### Enforcer Hotfix: CSV Parse + Passport Persistence

Hotfix addressing two deadlock sources in the Cognitive Enforcer identified during the v10.13.0 sprint retrospective. Cross-audit methodology: Claude + Pipipi Furia.

### Fixed

- **F1 — CSV parse in `compress focus`**: `focus:"A, B, C"` was being stored as the literal string `"A, B, C"` in the passport's `focusedSymbols` Set, causing subsequent `.has("A")` lookups to fail. Split on comma and register each symbol individually. Affects only multi-symbol compress calls.
- **F2 — Passport persists post-edit**: removed aggressive decay (`focusedSymbols.delete` + `rawRead = false`) after successful `edit`/`batch_edit`. The agent retains in-context knowledge of symbols it just mutated; Layer 1 (AST sandbox), Layer 2 (TypeScript in RAM), and Cache Tickets already cover correctness and external-edit invalidation. Eliminates the recompress-after-every-edit loop that forced node-script bypasses during the v10.13.0 refactor sprint.

### Notes

- Both fixes are strictly more permissive than prior behavior. No regression surface for existing users.
- Release test suite: 827/827 passing.
- An additional hotfix (F3 — `win32` path case-insensitive comparison) was applied to `.claude/hooks/nreki-enforcer.mjs` in the working tree. That file is currently outside git tracking; a follow-up in v10.14.x will address tracking of `.claude/` enforcer assets.

### Acknowledgments

Cross-audit triangular: Claude sourced code-level diagnostics from the v10.13.0 sprint trace; Pipipi Furia confirmed root causes against the enforcer source and vetoed `mtime`-based invalidation in favor of passport persistence resting on the existing Cache Tickets infrastructure; Antigravity executed the protocol with hardened rollback discipline.


## [10.13.0] — 2026-04-22

### AHI Engine: Lanczos-PRO Transplant + Empirical Calibration

Major upgrade of the spectral analysis kernel, with empirical threshold
calibration against Django STGT dataset (18,225 commits). Cross-audit
methodology: Claude + Pipipi Furia + Antigravity.

### Added

- **Lanczos-PRO eigensolver** replacing power iteration in `SpectralMath.analyzeTopology`. Converges in ~20 SpMVs vs ~150 iterations. Performance: 2-8x faster on N>1000 graphs.
- **Top-K eigenvalues exposure** in kernel return type (variable length, no zero-padding).
- **Degenerate discriminated union variant** for highly symmetric graphs (K_n cliques where L|⊥ = n·I collapses Krylov to k=1).
- **`vonNeumannEntropy` + `normalizedEigengap` pure functions** in `src/spectral/`.
- **Eigengap Integrity** component in AHI (weight 0.05 deep mode). Thresholds `[3.69, 3.31, 2.69]` calibrated from Django STGT dataset.
- **Markov Blanket localization** for eigengap_collapse issues (1-hop Ego-Graph around top-3 PageRank nodes).
- **`engine_version` flag** in AuditReport for transparency across scoring engine updates.
- **`scripts/calibrate-thresholds.py`** for reproducible empirical calibration.

### Fixed

- **B.1 Continuous reward gradient** in bucketScore: step-function cliff-drops replaced with linear interpolation. Prevents LLM agents from perceiving zero gradient on legitimate improvements (Pipipi Furia cross-audit).
- **B.2 Mega-repo graceful degradation**: N>25000 returns `fiedler: undefined` and audit marks Spectral Integrity as unavailable instead of false "Toxic Monolith" verdict.
- **B.3 Symmetric Ecosystem Percentile** for PageRank tier classification: `Math.log10(N/300)` scaling replaces static p85/p60. Stable across repo sizes (micro to mega).
- **B.4 Chronos maturity gate**: Stability component requires ≥5 sessions before reporting (avoids false 10/10 on fresh NREKI installs in legacy codebases).

### Changed

- **Weight rebalance** in AHI: Spectral Integrity 0.25 → 0.20, new Eigengap Integrity 0.05. Total topological weight preserved at 0.25 (v10.12.0 baseline).
- **Dual Laplacian analysis** in computeAudit: separate L_comb call for Spectral Integrity (historical semantics), L_sym call for Eigengap Integrity. ~2x Lanczos cost in explicit audit command (not hot-path).

### Deferred to v10.14.x

- **Spectral Entropy component**: empirical calibration revealed ±0.05 discrimination band (97.6% of values cluster in [0.80, 0.90]). Von Neumann over top-K=10 eigenvalues converges to near-uniform distribution in real codebases. Pure function preserved, component removed from AHI. Redesign candidates: full-spectrum entropy (O(N³) impractical), baseline-relative entropy vs Erdős-Rényi null, Inverse Participation Ratio (IPR) on Fiedler vector.
- **Cross-ecosystem recalibration**: current thresholds biased toward Python/Django monolithic MVC architecture. Multi-ecosystem dataset generation (JS/TS/Rust/Python) planned.
- **Chronos temporal KL-divergence** for architectural velocity (requires SQLite history infrastructure).

### Performance Notes

- Lanczos-PRO: net positive for N>1000 graphs. Negligible for N<500.
- Dual Laplacian: audit command ~2x longer on mega-repos (N>10000). Hot-path `interceptAtomicBatch` unaffected.
- AHI scores may shift for existing users due to weight rebalance and calibrated Eigengap. The `engine_version: "v10.13-spectral-enriched"` flag in AuditReport distinguishes engine update from architectural deterioration.

### Acknowledgments

1,114 backers whose crowdfunding supported this sprint. Cross-audit methodology by Pipipi Furia (local AI auditor on RX 580) validated kernel math, caught 5+ crimes in scoring logic, and derived empirical calibration against 18,225-commit STGT dataset.


## v10.12.0 — React/JSX Semantic Shield (Layer 1.5)

Community-funded release (1,114 backers via PayPal). Thank you for making this possible.

### Added
- **React ESLint Sidecar**: automated detection of 4 critical React/JSX bug patterns during semantic-edit operations. The sidecar blocks the edit in RAM before disk commit when it detects:
  - `react-hooks/rules-of-hooks` — hooks called conditionally
  - `react-hooks/exhaustive-deps` — useEffect with incomplete dependency array
  - `react/jsx-key` — missing `key` prop in iterated elements
  - `jsx-a11y/alt-text` — `<img>` without `alt` attribute

  The agent receives a pedagogical message with line/column/rule code and retries. No auto-healing — empirically confirmed that ESLint 9.39.4 does not provide auto-fix for these rules.

- **Anti-Sweep Shield for React rules**: rejects `eslint-disable` comments (both line `//` and JSX block `{/* */}`) targeting the 4 critical rules. Operates on the injected payload (not legacy file content), so existing files with pre-NREKI suppressions are not blocked from further edits. Tolerates comma-separated rule lists to prevent bypasses.

- **TypeScript parser integration**: `@typescript-eslint/parser` bundled for TSX files with `interface`, generics, and modern type annotations. Without it, the default parser would fatal-error on modern TypeScript React code.

- **`.mjs/.cjs/.mts/.cts` support in AST sandbox** (preexisting bug fix): these extensions were recognized by the tree-sitter parser since v10.10.0 but not by the AST sandbox, causing semantic-edit operations on those files to bypass syntax validation silently. Now fully aligned.

### Technical Details
- Sidecar is lazy-initialized on first JSX/TSX mutation; zero cost for Python/Go/plain-TS users.
- Hard cap of 150 KB per file as event loop starvation guard (ESLint is CPU-bound synchronous).
- Timer cleanup via `finally { clearTimeout() }` prevents zombie timers in batch edits of 50+ files.
- `lintTask.catch(() => {})` prevents `UnhandledPromiseRejection` if ESLint fails after timeout, which would kill the MCP server process.
- Windows path normalization (backslash → forward slash) for picomatch glob matching in ESLint 9 Flat Config.
- `settings: { react: { version: "18.3.1" } }` hardcoded to prevent `eslint-plugin-react` from writing warnings to stdout, which would corrupt the JSON-RPC stream.
- In-process singleton with warm cache; subsequent edits on same file complete in ~12ms (5.9x speedup vs cold 75ms).

### Extension Support (per TC39 / TypeScript spec)
- JSX (UI domain): `.js`, `.jsx`, `.ts`, `.tsx`, `.mjs`, `.cjs`. Empirically validated that `@typescript-eslint/parser` accepts JSX in these extensions.
- Logic domain (Custom Hooks, rules-of-hooks, exhaustive-deps): applies to all 8 supported extensions including `.mts` and `.cts`.
- Note: JSX is not spec-valid in `.mts`/`.cts` (TypeScript + CommonJS contexts). Parser will fatal-error on JSX in these files; the sidecar gracefully filters fatal errors via `msg.fatal` check and returns empty array. Validation of hooks in these files works correctly.

### Validated Empirically (pre-integration)
- ESLint 9.39.4 `useEslintrc` API deprecation — confirmed breaks, removed from config.
- Espree parser blindspot on TSX with types — fatal parse error on `interface`; `@typescript-eslint/parser` required.
- `@typescript-eslint/parser` module shape — exposes named exports (no `.default`), loaded via namespace.
- Latency baseline: 75ms cold / 12ms warm / 5.37ms clean. Sub-linear scaling (2.35x per 20x file size).
- Plugin initialization: ~3.5s one-time cost when first JSX/TSX edit triggers the singleton; cached for subsequent edits in the same process lifetime.
- Package tarball size confirms dependencies referenced (not bundled): ~870 kB vs 865 kB baseline.

### Triangle Audit Log (internal)
This release was developed via three-way technical cross-audit:
- Claude (Anthropic Opus 4.7): initial design + empirical diagnostic scripts + final architecture.
- Pipipi (trained by maintainer): identified 5 critical architectural blind spots (Event Loop starvation, timer leaks, Anti-Sweep bypass on JSX block comments, stdout JSON-RPC contamination, fragment regex gap + modern extension coverage).
- Maintainer (Jherson Tintaya): empirical verification of every hypothesis before code injection.

10 cross-audited fixes applied. Zero crimes shipped.

### Community
Sprint funded by 1,114 backers via PayPal (April 20-22, 2026). Gracias enormes.

## v10.11.1 — Web Rescue Hotfix (CSS/HTML/JSON)

### Fixed
- **Deadlock de edición cerrado para archivos web >100L.** Un usuario
  con `style.css` >100L quedaba atrapado: `nreki_code read` bloqueado
  por LEY 1, `nreki_code compress focus:"..."` respondía con el error
  mentiroso `TFC-Pro failed: NOT FOUND or TOO LARGE (Density Shield)`
  porque el parser ni soportaba `.css`, `WriteFile` nativo bloqueado
  por Capa 1, y `nreki_code edit` rechazado porque
  `semantic-edit.detectLanguage(".css") === null`. Ahora los 4 flancos
  se abren: parser nativo CSS/HTML/JSON, sandbox valida los 3,
  watcher indexa, semantic-edit los acepta, enforcer exime prosa sin
  AST (LEY 0.5), y el mensaje TFC-Pro distingue "lenguaje no soportado"
  de "símbolo no encontrado".

### Added
- **Parsers tree-sitter WASM nativos para CSS/HTML/JSON.** Grammars
  bundleados desde `tree-sitter-wasms@0.1.13` vía
  `scripts/download-wasm.js`. Queries calibradas empíricamente contra
  fixtures reales (ver `scripts/diag-web-parsers.ts`):
  - CSS: captura `rule_set` con `selectors` normalizados (puntos,
    comas, hashes colapsados a espacios).
  - JSON: solo pairs top-level (doble anclaje `document > object >
    pair` en query + filtro AST en el loop) para evitar el blowup
    30→3 visto en lockfiles anidados.
  - HTML: elementos con atributo `id` o `class`, alternación
    `quoted_attribute_value | attribute_value` para soportar atributos
    sin comillas.
- **LEY 0.5 — Exención quirúrgica de prosa.** `cognitive-enforcer.ts`
  ahora deja pasar `read` en archivos sin AST (`.md`, `.yaml`,
  `.toml`, `.sql`, `Dockerfile`, etc.) en lugar de crear un deadlock
  ineludible. TokenMonitor sigue como guillotina secundaria.
- **OOM Parachute en `parser.ts`.** Si un archivo patológico genera
  >2000 chunks, el loop corta y loguea `warn`. Previene OOM en
  lockfiles o HTMLs masivos con patrones degenerados.
- **Dedup por byte absoluto + symbolName** para JSON minificado y
  HTML multi-atributo. El `nodeKey` antiguo
  (`startPosition.row:endPosition.row`) colapsaba 4 pairs top-level a
  1 en JSON de una línea. El nuevo (`startIndex:endIndex:symbolName`
  en extensiones web) preserva cada captura distinguible.

### Changed
- `scripts/download-wasm.js` ahora incluye `tree-sitter-css.wasm`,
  `tree-sitter-html.wasm`, `tree-sitter-json.wasm` en `NEEDED`.
- `src/engine.ts` `DEFAULT_EXTENSIONS`, `src/ast-navigator.ts` y
  `src/repo-map.ts` `SUPPORTED_EXTENSIONS`, `src/ast-sandbox.ts`
  `LANGUAGE_MAP` + `EXT_TO_LANGUAGE`, `src/semantic-edit.ts`
  `detectLanguage` — todos extendidos con `.css`/`.json`/`.html`.
- `src/handlers/code/read.ts` — cuando `tfcCompress` devuelve null,
  ahora consulta `engine.getParser().isSupported(ext)` antes de
  retornar el mensaje de Density Shield. Si el lenguaje no está
  soportado, retorna mensaje honesto que habilita `action:"read"`.

### Tests
- Nuevo archivo `tests/parser-web.test.ts` con 5 tests de regresión
  (selectores CSS, atributos HTML unquoted + multi-attr, JSON
  minificado multi-pair, JSON top-only, sandbox valida los 3). Todos
  verdes.
- `tests/ast-sandbox.test.ts` línea 261: assertion
  `sandbox.detectLanguage("styles.css")` migra de `toBeNull()` a
  `toBe("css")`.
- Total suite: 802/802 pass (797 previos + 5 nuevos).

## v10.11.0 — Python Auto-Healing via basedpyright

### Added
- **Python auto-healing now works** by switching the LSP engine to 
  basedpyright (fork of pyright that exposes auto-import quickfix 
  codeActions via standard LSP). When a user writes 
  `result = datetime.now()` without importing datetime, NREKI now 
  applies `from datetime import datetime` atomically in RAM before 
  the edit commits. Matches TypeScript auto-healing experience 
  ("feels like TS" — resolving reported user feedback).
- **Graceful fallback to pyright**: If basedpyright is not installed, 
  the sidecar falls back to pyright-langserver (validation only, no 
  healing) and emits a warning with install instructions. Zero 
  regression for users who have only pyright.
- **Anti-Sweep Shield in LSP healer**: The codeAction filter now 
  explicitly rejects suppression-style actions (`# pyright: ignore`, 
  `# noqa`, disable/suppress patterns) that would silence errors 
  rather than fix them. Previously "Add `# pyright: ignore[...]`" 
  would pass the filter because its title contains "add " — critical 
  architectural risk closed.

### Changed
- `python-sidecar.ts` now detects basedpyright availability at boot 
  (synchronous check with 3s timeout) and chooses the appropriate 
  LSP server.
- Log output now shows which LSP engine was activated: 
  `"Python project detected. basedpyright-langserver sidecar registered."`
- Detection of basedpyright now passes a single-string command 
  (`"basedpyright --version"`) with `shell: true` to `spawnSync`. 
  This resolves the Windows `.cmd` shim (npm installs basedpyright 
  as `basedpyright.cmd`, and Node 18+ blocks direct `.cmd` spawn 
  under CVE-2024-27980) while avoiding the `DEP0190` deprecation 
  warning that fires when combining `shell: true` with an args 
  array. Without this, Windows users (majority of NREKI user base) 
  would silently fall back to pyright without auto-healing.
- `LspSidecarBase.boot()` now conditionally enables `shell: true` 
  on Windows when `command[0]` is a bare binary name (no path 
  separator). Required because the langserver spawn — not just 
  detection — hits the same CVE-2024-27980 block when launching 
  `.cmd` shims. Scoped to bare names so absolute paths with spaces 
  (e.g. `C:\Program Files\nodejs\node.exe` in mock sidecars) still 
  spawn directly without shell-concat breakage. Empirical verification 
  via `scripts/verify-basedpyright-spawn.ts` confirms 
  basedpyright-langserver now boots successfully on Windows (was 
  failing with ENOENT pre-fix).

### Tests
- New test: `Anti-Sweep shield rejects suppression CodeActions 
  (ignore/noqa)` in tests/healer-atomic.test.ts. Total: 797 pass.

### Installation
For Python auto-healing, install basedpyright globally:

    npm install -g basedpyright

If already installed with pyright and conflicts occur:

    npm install -g basedpyright --force

### Version numbering note
Version 10.9.0 was reserved earlier for this release but skipped 
during the v10.10.0 (multi-language parser) sprint. Jumping directly 
to 10.11.0 to keep monotonic versioning.

## v10.10.0 — Multi-language parser extensions + Python namespace inference

### Added
- **Modern JS/TS extensions (.mjs, .cjs, .mts, .cts)** now fully 
  supported across parser, repo-map (PageRank graph), ast-navigator, 
  and imports extractor. Previously invisible to dependency graph.
- **Python flat imports** (`import X`, `import X.Y as Z`, 
  comma-separated `import A, B, C`) now extracted with alias 
  resolution.
- **Python namespace inference engine**: `import django.db.models as 
  db_models` followed by `db_models.Model` in body now correctly 
  extracts `Model` as symbol with `models` as pathHint, mirroring 
  the existing Go namespace-to-symbol pattern.
- **Token-budget shield for Python stdlib**: imports from os, sys, 
  re, json, time, math, datetime, typing, collections, itertools, 
  pathlib, functools, abc, asyncio, logging, copy, enum, hashlib, 
  random, string, threading, warnings, io are skipped from 
  auto-context injection. LLMs already know stdlib — injecting 
  signatures wastes tokens.

### Notes
- v10.9.0 reserved for Python auto-healing (pyright codeAction 
  diagnostic + implementation). This release is a prerequisite: 
  auto-context now correctly feeds Python symbols to the model.
- Zero regression in existing TS/JS/Go tests.

## v10.8.0 — Polyglot Kernel Fix

### Fixed
- **Kernel and LSP sidecars now activate for Python-only and 
  Go-only projects.** Previously, `detectMode()` counted only 
  TS/JS files and returned "syntax" for Python/Go-only projects, 
  preventing kernel boot and sidecar (pyright/gopls) registration. 
  Users reported that Python and Go "didn't feel like TS" because 
  the kernel never ran.
- `TsCompilerWrapper.initConfig()` now degrades gracefully when no 
  `tsconfig.json`/`jsconfig.json` is found, initializing minimal 
  `compilerOptions` so the VFS and LSP sidecars can boot without 
  the TypeScript compiler crashing. The TS backend stays idle 
  while language-specific validation flows through sidecars.
- Kernel activation no longer requires `tsconfig.json`. Project 
  markers `pyproject.toml`, `requirements.txt`, `setup.py`, 
  `Pipfile`, `go.mod`, and `jsconfig.json` also trigger kernel 
  boot.

### Changed
- Test `"should throw if tsconfig.json is missing"` 
  (tests/nreki-kernel.test.ts) updated to assert the new 
  polyglot fallback contract. Obsolete contract (throw on missing 
  tsconfig) replaced with graceful boot assertion.

### Notes
- Pure TS/JS projects retain exact previous behavior. Zero 
  regression in existing test suite (794/794 pass).
- This fix is a prerequisite for v10.9.0 (Python auto-healing): 
  with the kernel now active for Python/Go projects, the next 
  step is diagnosing pyright's LSP codeAction behavior to enable 
  cross-language auto-heal.

## v10.7.5 — Safe Uninstall Hotfix (P0 security fix)

### Fixed
- **CRITICAL**: Added `npx @ruso-0/nreki deinit` command. Users who 
  previously ran `init` and then tried to `npm uninstall` would have 
  their Claude Code environment broken because the PreToolUse hooks in 
  `.claude/settings.json` would reference a deleted 
  `nreki-enforcer.mjs` script, blocking all native Read/Write/Edit 
  operations. Running `npx @ruso-0/nreki deinit` BEFORE `npm uninstall` 
  cleanly removes all NREKI hooks, restoring native tools.

### Changed
- `--help` output updated to document the new `deinit` subcommand.

### Notes
- This is a hotfix. Multi-client `init` support (Cursor, Windsurf, 
  Copilot, Cline, Codex) is planned for v10.8.0.

## [10.7.4] - 2026-04-18

### Changed
- Landing GIF rebuilt with cinematic pacing: line-by-line reveal, dramatic pauses before timing reveals (the `48ms` outline, the `67ms` Fiedler on 116 files). Total runtime 14.6s, 98 keyframes. Previous 10.7.3 GIF dumped all output in a single frame and looked static; this version reads like a live session an agent would actually experience.

### Notes
Docs-only release. Library behavior identical to 10.7.1.

## [10.7.3] - 2026-04-18

### Fixed
- Landing-page asset swapped from SVG to GIF: npmjs.com blocks inline SVG rendering in READMEs (XSS policy), so the animated SVG shipped in 10.7.2 appeared as a broken image on the package page. `docs/demo.gif` (290 KB, 39 frames, generated by `agg` from the asciinema cast) now renders on both GitHub and npmjs.com.

### Notes
Docs-only release. Library behavior identical to 10.7.1.

## [10.7.2] - 2026-04-18

### Fixed
- README landing image now resolves. Previous `docs/demo.gif` was never generated; replaced with `docs/demo.svg` (animated SVG, 42 KB, renders on both GitHub and npmjs.com).
- Normalized em-dashes (`—`) to plain hyphens (`-`) in the README for consistent rendering across terminals and fonts that lack the Unicode glyph.

### Notes
Docs-only release. No code changes. Library behavior identical to 10.7.1.

## [10.7.1] - 2026-04-18

### Fixed
- **Critical cache miss bug in edit validation warm path**: `engine.cachedGraph` was never populated during warmup (`getRepoMap` did not set it, only `getDependencyGraph` did). Additionally, the FSWatcher invalidated the cache indiscriminately after any internal edit, forcing a full repo reparse (~70s on VSCode-scale codebases, 5,584 files).

### Added
- Cryptographic edit tickets (SHA-256) in `NrekiEngine` to distinguish internal edits (NREKI writes) from external changes (human, git, linter, auto-healer). Only external changes invalidate the topology cache.
- `topologyChanged` detection in `semanticEdit` and `batchSemanticEdit` using AST signature change + import/export diff. Selective cache invalidation only when the edit actually changes topology.
- Dynamic imports (`import("...")`) and side-effect imports (`import "module";`) now detected by `extractImports`.
- OOM guard on ticket map (max 100 entries, FIFO eviction).
- `engine.invalidateCachedGraph()` public method for explicit invalidation.
- 6 new tests in `tests/cache-tickets.test.ts` covering cache persistence, invalidation on import changes, ticket rollback cleanup, external modification detection, OOM guard, and SQLite index freshness.

### Changed
- `engine.getRepoMap()` now populates `cachedGraph` as side effect on warmup (fix for cold-boot cache miss).
- `processQueue` always calls `indexFile` to keep SQLite/BM25 search index synchronized, even for internal edits.

### Performance
Warm edits on VSCode-scale codebase (5,584 files):
- Before: ~39-74s per edit (full repo reparse on every edit)
- After: ~17ms median for edits without import changes (2,254x improvement)
- Edits that change imports/exports trigger legitimate regeneration (~56-70s, one-time)

The instrumented benchmark ran five edits on microsoft/vscode from a cold start. The results were recorded in `nreki-v10.7.1-fix-benchmark-2026-04-18.json`.

### Tests
- 789 tests passing (783 pre-existing + 6 new cache-tickets tests)
- Zero-any discipline preserved
- No regressions

## 10.7.0 (2026-04-17) — The NREKI Way

NREKI stops acting like a passive guard and starts acting like an immune system. The LLM is now surrounded by parasitic signals that cost nothing per call but continuously shape its behavior toward discipline. Four features ship in one minor bump.

### Added
- **Parasitic Defect Radar.** Four regex-based inline detectors run during `outline` on `sym.body`, tagging symbols with `⚠️ [label,...]` when LLM rush signals are detected: `swallowed-error` (empty catch), `type-escape-any` (any escape — anchored to avoid JSX false positives), `ts-suppress` (`@ts-ignore` / `@ts-expect-error` / `@ts-nocheck`), `non-null-assert` (`value!.method()` — anchored to skip `!==`). Zero additional tokens consumed — tags ride the outline header that's already emitted. Microsecond latency per symbol. Escape hatch: a `// nreki-hunt: disable` comment anywhere in the body zeros out all detections for that symbol.
- **Symbol-level Ghost Oracle.** Exported symbols with 0 external references are tagged `👻 [0 ext refs]` in outline. Entry files (`index.*`, `main.*`, `app.*`, `setup.*`, `server.*`, `cli.*`, `vite-env.*`, `*.config.*`, `*.test.*`, `*.spec.*`) are excluded — they're referenced by runtimes and test-runners, not by the import graph. Pre-fetched via `Promise.all` over unique names so the LSP-backed lookup can parallelize when it becomes truly async (currently `engine.searchFilesBySymbol` is an async wrapper over sync `NrekiDB.searchRawCode` — future-proof shape).
- **Executable Engrams (immortal ASSERT).** Engrams whose `insight` starts with `ASSERT` (case-insensitive) survive AST-hash mutation — they remain pinned to the symbol across edits. Regular engrams still invalidate on mutation as before. No DSL, just English — the LLM reads and respects. Use it to pin invariants about a symbol's role or contract that transcend the body's implementation.
- **TTRD Bounties (quantified).** Successful restoration of strict types now reports the exact CFI discount to the LLM via `[TTRD BOUNTY] TYPE DEBT PAID 🏆` feedback: `File friction score (CFI) reduced by N.N points. Excellent engineering.` Pavlovian reinforcement loop closed — the LLM learns that narrowing types produces a measurable reward, not a token of praise.

### Changed
- [handleOutline](src/handlers/navigate.ts) now renders defect tags, ghost tags, and immortal ASSERT engrams inline alongside the existing risk tags. The LOW-risk skip is extended so any symbol flagged with defects or a ghost tag stays visible.
- [kernel-bridge.ts](src/handlers/code/kernel-bridge.ts) TTRD feedback now quantifies CFI reduction (via `getFileCFI` before/after) instead of emitting a generic "debt paid" message.

### Tests
- +7 unit tests for [defect-radar.ts](tests/defect-radar.test.ts) (detector coverage + false-positive guards + escape-hatch).
- +5 integration tests for [handleOutline](tests/navigate.test.ts) (ghost oracle + entry-file exemption + immortal ASSERT survival + regular engram invalidation + case-insensitivity). Real `NrekiEngine`, temp projects, no mocks.
- Total: 783/783 across 54 files. Zero regressions.

### Internal
- Zero new `any` introduced. Residue grep shows only the 6 known cosmetic hits from v10.6.1 (JSDoc in shadow-generator, one codegen string literal, and three descriptive comments).

### Philosophy
> NREKI now acts less like a passive guard and more like an immune system. The LLM is surrounded by parasitic signals that cost nothing per call but continuously shape its behavior toward discipline.

## 10.6.1 (2026-04-17) — Zero-any Discipline Milestone

Five bisectable commits eliminating every semantic `any` usage from first-party TypeScript code. Pure refactor — no behavior change, no new tests, no regressions.

### Refactor
- **`sql.js.d.ts`** — 7 `any` usages replaced with the canonical SQLite type union `SqlValue = string | number | boolean | Uint8Array | null`. All call sites in `src/database.ts` already pass only `string` / `number` / `number[]` / `string[]`, all within the union — zero adjustments needed downstream.
- **`lsp-sidecar-base.ts`** — two `as any` casts on JSON-RPC responses replaced with minimal protocol interfaces: `LspProtocolInitializeResult` (reads only `capabilities.diagnosticProvider` + `serverInfo`) and `LspProtocolDiagnosticResult` (reuses existing `LspDiagnostic` via `items?: LspDiagnostic[]`).
- **`cognitive-enforcer.ts`** — `evaluate` and `registerSuccess` both take `EnforcerInput` instead of `any`. Per-edit shape declared inline on `EnforcerInput.edits[]` and reused via `NonNullable<EnforcerInput["edits"]>[number]` in `validateSingleBatchEdit` (replaces the earlier `Partial<BatchEditOp>` typing, which was strict-narrow and clashed with the wider `CodeParams.edits[].mode: string` that the router passes down). Unused `BatchEditOp` import removed.
- **`ts-compiler-wrapper.ts`** — `(this.host as any).getModifiedTime = ...` replaced with a local `CompilerHostWithMtime = ts.CompilerHost & { getModifiedTime?: (fileName: string) => Date }` type alias. `getModifiedTime` is defined on `ts.ModuleResolutionHost` (which `ts.CompilerHost` structurally extends) but isn't a required member — the alias makes the monkey-patch type-visible.
- **`index.ts`** — CLI init settings block now typed via `ClaudeSettings` interface. `JSON.parse` cast to `unknown` first, narrowed via `typeof parsed === "object"` guard, then asserted to `ClaudeSettings`. `(h: any) => h.matcher` callback's parameter now inferred from array element type.

### Residual
Six `any` mentions remain in `src/`, all non-semantic:
- Three in `shadow-generator.ts` — JSDoc prose + one codegen string literal (emits `": any"` into generated `.d.ts` when no type can be inferred).
- Two in `nreki-kernel.ts` comments describing test-access patterns and an earlier v10.5.9 removal.
- One in `ts-compiler-wrapper.ts` comment describing the v10.6.1 replacement above.

### Tests
- 771/771 pass (52 files). Zero new tests required (pure refactor). Zero regressions.

## 10.6.0 (2026-04-17) — Wave 3 Polish (Patch 6)

Two bundled fixes in the hologram subsystem. Low-severity but long-overdue.

### Correctness
- **shadow-generator escape-loop fixed in 3 functions** (`stripParameterDefaults`, `splitAndCleanParams`, `cleanSingleParam`). The heuristic `sig[i-1] !== "\\"` misread strings ending in an escaped backslash pair (e.g. `"C:\\"`): the final `\` was read as escaping the closing quote, so the parser kept running INSIDE the string past its actual terminator. Windows paths, escape sequences, and any string literal ending in `\\` silently corrupted the generated `.d.ts` — parameter lists bled into return types. Replaced with the canonical skip-next-char pattern that the peer `splitParams` already used.

### Performance
- **harvester drain loop uses native iterator** instead of `Array.from(this.queue).slice(0, BATCH_SIZE)`. Pre-fix allocated a full copy of the queue Set on every drain cycle: O(N) per batch, O(N²/BATCH_SIZE) total across a drain. At 5k queued files that adds up to millions of wasted allocations. Post-fix: native iterator that stops after `BATCH_SIZE`, no Set copy. Two-phase collect-then-delete preserves original semantics.

### Tests
- 771/771 pass (52 files): 765 from v10.5.9 + 6 new in `tests/hologram-shadow-escape.test.ts` covering Windows-path defaults, backslash-terminated strings followed by more params, cleanSingleParam `=` seek, backtick templates, return-type preservation, and a no-default regression guard.
- Existing 6/6 harvester tests still green (drain behavior unchanged externally; only the inner loop pattern differs).

### End of Round-5 audit execution
With v10.6.0 shipped, all 6 patches from the round-5 audit of v10.5.1 are now in master: Patch 1 (enforcer bypass, v10.5.7), Patch 2 (`$` substitution, v10.5.7), Patch 3 (saveBackup OOM, v10.5.7), Patch 2 auto-infer + Patch 3 tolerant-patch (v10.5.8), Patch 5 (LSP healer atomic, v10.5.9), Patch 6 (shadow-gen + harvester, v10.6.0). Each shipped in its own bisectable commit.

## 10.5.9 (2026-04-17) — LSP Auto-Healer Atomic Multi-TextEdit (Wave 2, Patch 5)

Single-patch release. Fixes the doom-loop that occurred whenever an LSP quickfix required coupled edits (e.g., gopls "organize imports" that inserts the import block AND updates a usage, or pyright `from X import Y` plus a reference fix). The healer previously applied only one TextEdit per CodeAction; the other error stayed live, validation rolled back, and the agent retried forever.

### Correctness
- **`requestCodeActions` returns `LspCodeAction[]`** instead of a flat TextEdit array. Each action carries its full `edits[]` so the kernel can treat one CodeAction as one logical fix.
- **`attemptLspAutoHealing` applies every TextEdit of the chosen CodeAction atomically.** New helper `applyCodeActionEdits` groups edits by resolved file path, creates savepoints for ALL affected files before any apply, and applies each file's edits bottom-up (descending `startLine`/`character`) so earlier offsets remain valid. Atomic rollback on any failure.
- **Ice Wall whitelist scope corrected** — applied per-CodeAction (on `title`) rather than per-TextEdit.

### Typing
- Canonical LSP shapes (`LspPosition`, `LspRange`, `LspDiagnostic`, `LspTextEdit`, `LspCodeAction`) moved to `src/kernel/types.ts`.
- Local `LspProtocol*` interfaces added in `lsp-sidecar-base.ts` for the JSON-RPC wire contract. The one `as LspProtocolCodeAction[] | null` cast is the single documented assertion on the LSP protocol — no scattered `as any` anywhere in the new code.
- `as any` cast on `requestCodeActions` in `nreki-kernel.ts` removed; types flow end-to-end.

### Tests
- 765/765 pass (51 files): prior 760 + 5 new in `tests/healer-atomic.test.ts` covering multi-edit CodeAction atomic apply, full rollback on validation failure, descending-offset same-file ordering, multi-file CodeAction, and destructive-action whitelist rejection.
- `tests/lsp-sidecar.test.ts` assertion migrated from `fixes[0].newText` to `fixes[0].edits[0].newText` for the new shape.

### Not in scope
- Wave 3 (Patch 6, shadow-generator escape-loop + harvester drain) still targeted for v10.6.

## 10.5.8 (2026-04-16) — Round-5 Audit Retrofits + Tolerant Patch

Follow-up to v10.5.7 that closes two gaps found during type review and adds the Tolerant Patch ergonomics improvement. Shipped as three bisectable commits.

### Correctness
- **`validateSingleBatchEdit` typed via `Partial<BatchEditOp>` (retrofit).** The helper introduced in v10.5.7 Patch 1 took `edit: any`. Replaced with the canonical `BatchEditOp` shape from `semantic-edit.ts` (under `Partial<>` to model pre-validation input that may be missing fields). Zero behavior change; removes an `any` footgun.
- **`normalizeEditModes` in `router.ts` (Patch 2).** Agents that send a well-formed `{search_text, replace_text}` payload to `edit`/`batch_edit` without the `mode` field were blocked by the Cognitive Enforcer's blind-edit rule, because the enforcer only short-circuits when it sees `mode:"patch"` explicitly. `handleCode` now infers the mode from payload shape (`{search_text, replace_text}` → `"patch"`, `{new_code}` alone → `"replace"`, explicit `mode` preserved) before the enforcer evaluates. In-place mutation; downstream handlers are idempotent to the re-check.

### Ergonomics
- **Tolerant Patch: fuzzy indentation matching in Phantom Scalpel (Patch 3 extension).** When exact-match patch mode yields 0 occurrences, `applySemanticSplice` now retries with an indent-flexible regex (each line trim-start, `[ \t]*` prefix). On exactly one fuzzy match, the replacement is rebased onto the original's indentation and the patch proceeds. On 2+ fuzzy matches, throws "ambiguous" with the count. The literal-`$` guarantee from v10.5.7 Patch 2 is preserved end-to-end (the escape routine uses the callback form `m => "\\" + m` instead of the `$&` backreference).

### Tests
- 760/760 pass (50 files): 730 baseline + 19 from v10.5.7 + 11 new (5 router normalize, 6 phantom-scalpel tolerant).

### Not in scope
- Wave 2 (Patch 5, LSP auto-healer atomic multi-TextEdit) targeted for v10.5.9.
- Wave 3 (Patch 6, shadow-generator escape-loop + harvester drain) targeted for v10.6.

## 10.5.7 (2026-04-16) — Round-5 Audit Hot-Patches (Wave 1)

Three localized security/correctness fixes shipped as separate bisectable commits before the 2026-05-21 Show HN launch.

### Security (Critical)
- **Cognitive Enforcer batch_edit bypass closed (Patch 1).** Pre-fix, `evaluate()` only validated `batch_edit` payloads when `params.edits.length === 1`. Any batch of 2+ edits fell through to an unconditional `{ blocked: false }`, allowing a "disguise batch" attack (1 real blind edit + 1 dummy comment edit) to smuggle blind edits past the cognitive firewall. The enforcer now iterates every edit in the batch and validates each independently via a new `validateSingleBatchEdit` helper. Any single blind edit blocks the whole batch. This was a real enforcement gap — acknowledged plainly rather than spun.

### Correctness
- **Phantom Scalpel patch mode literal replacement (Patch 2).** `applySemanticSplice` patch mode used `String.prototype.replace(string, string)`, which still interprets V8 substitution tokens (`$&`, `$'`, `` $` ``, `$$`) in the replacement string. An LLM patching a shell template with `$'quoted'` or a regex literal with `$&` saw silent substitution. Switched to `split(search).join(replace)` — always literal, and semantically identical under the existing `occurrences === 1` guard.

### Reliability
- **`saveBackup` OOM guard (Patch 3).** Pre-fix, `saveBackup` called `fs.readFileSync(path, "utf-8")` before checking for binary content. A 2GB misdirected file (log, dump, db accidentally passed by the agent) was loaded into the V8 heap as a UTF-8 string before the null-byte check fired, crashing the MCP server with `Allocation failed - JavaScript heap out of memory`. The function now opens an FD, rejects files > 100MB (no code file is ever this big), probes the first 8KB for null bytes via `Uint8Array`, and only then calls `readFileSync`.

### Tests
- 749/749 pass (48 files): 730 baseline + 7 new (cognitive-enforcer) + 6 new (phantom-scalpel patch-2) + 6 new (undo OOM).

### Internal
- Baseline test infrastructure note: vitest 4.1.1 parallel mode (`pool: "forks"` + `fileParallelism: true`) emits "Vitest failed to find the runner" on all 45 test files. Workaround: `npx vitest run --no-file-parallelism` (serial, ~5 min). Root cause out of scope for this release; tracked separately.

## 10.5.1 (2026-04-15) — Dynamic Risk Expansion

### Changed
- **`handleOutline` auto-expand es ahora dinámico (knapsack):** en lugar de los 3 símbolos HIGH-risk más grandes fijos, expande todos los que quepan en un presupuesto de 6,000 tokens. Nuevo umbral de tamaño por símbolo sube de 100 a 150 líneas.
- **Warning `[BUDGET LIMIT REACHED]`** con lista de los primeros 8 símbolos omitidos y comando `nreki_code action:"compress" focus:"..."` listo para copiar.
- **Orden de expansión** dentro del outline: una vez seleccionados por presupuesto, se re-ordenan por `startLine` ascendente para que el lector recorra el archivo linealmente.

### Fixed
- **`computeTriageRisk` filtro anti-trivialidad:** símbolos de ≤3 líneas ahora restan 2 al score. Evita marcar getters/constantes/exports triviales como HIGH-risk.

### Docs
- `templates/CLAUDE.md` y `skills/SKILL.md` actualizados con la nueva política de presupuesto y la instrucción crítica de usar `compress` cuando aparece `[BUDGET LIMIT REACHED]`.

### Tests
- 729/729 pasan (45 archivos, ~142s).

## 10.5.0 (2026-04-15) — Pre-Launch Security Hardening

### Security (Critical)
- **RCE blocklist expansion (path-jail):** `.claude/hooks/`, `.claude/settings*.json` (covers `settings.json` + `settings.local.json`), and `.mcp.json` are now blocked. Closes PreToolUse hook injection and rogue MCP server injection vectors.
- **SQL injection fix:** `NrekiDB.getEngramsForFile` migrated from string interpolation to parameterized prepared statement.
- **Prototype pollution guards:** `chronos-memory.ts`, `cognitive-enforcer.ts`, and `repo-map.ts` JSON cache loaders now reject `__proto__`/`constructor`/`prototype` keys via `JSON.parse` reviver. `ChronosMemory.normalize` rejects paths normalizing to those reserved names.
- **Path traversal guard in CLI enforcer hook** generated by `getEnforcerScriptContent()`; resolved paths must stay inside `cwd`.
- **Auto-patch of legacy enforcer hook on boot:** existing installations missing the traversal guard are rewritten with the hardened script before `server.connect()`.
- **`set_plan` stores relative POSIX path** in `nreki_master_plan` metadata instead of absolute path.

### Correctness
- **Guillotine de payload es ahora incondicional** en `semantic-edit.ts` (eliminados `&& !dryRun`).
- **Recuperación de SQLite corrupto:** `NrekiDB._init()` envuelve la carga en try/catch y recrea la BD si el buffer está dañado.
- **`isError: true`** añadido a las 4 salidas tempranas de `handlePin` / `handleUnpin`, evitando que el circuit breaker cuente fallos como éxitos.
- **CRLF/LF handling en Phantom Scalpel:** `applySemanticSplice` adapta `search_text`/`replace_text` al fin de línea del archivo destino (patch mode) y normaliza `new_code` a LF antes del rebase de indentación (replace mode).
- **Router facades (`handleNavigate`, `handleCode`, `handleGuard`)** llaman `await deps.engine.initialize()` al inicio; `handleGuard` ahora incluye karma penalty en el cálculo de presión, alineándose con los otros dos facades.

### Performance
- **Lazy-load del raw identifier index:** `NrekiDB.searchRawCode` construye el índice en la primera llamada (`buildRawIdentsIfNeeded`) en vez de al boot.

### Cosmetic
- **`computeTriageRisk`**: regex de ternario con lookaround `(?<!\?)\?(?!\.|:|\?)` evita inflar el conteo de ramas con `?.` (optional chaining) u `??`.

### Tests
- 729/729 pasan (45 archivos, ~140s).

## 8.0.2 (2026-04-09) — Firewall Verification Test

### Fixed (Test Coverage Gap)
- **Numerical Sanity Firewall regression test:** v8.0.1 introduced an 8-layer
  defense in depth against IEEE 754 NaN/Infinity propagation in the spectral
  solver, but the firewall itself had no dedicated regression test — none of
  the 712 existing tests constructed a graph that triggered real overflow in
  the power iteration. This release adds a single test that builds a star
  graph with extreme weights (1e150 × 1000 nodes), demonstrably overflows the
  `norm` accumulator (`val² ≈ 1e306` × 1000 = `1e309 > Number.MAX_VALUE`),
  and verifies that the Hot-Loop Thermal Guard catches `Infinity` in `norm`,
  the λ₂ short-circuit catches the resulting `NaN`, and the function falls
  back to the degenerate variant of the discriminated union (no `v2`,
  `lambda3`, or `v3`). Defense without verification was half a defense; this
  closes that gap.

### Notes
- **Tests:** 712 → 713 (the new firewall regression test).
- **Behavioral change:** none. This is purely a coverage addition.
- **No breaking changes.** No API surface modified.
- The 3 deferred items from v8.0.1 remain deferred:
  - **Kahan summation:** rejected (precision obliterated by `toFixed(4)`)
  - **PageRank FP audit:** rejected (mathematically immune via L1 simplex)
  - **God Object kernel refactor:** deferred to v8.1 (SRE rule: never mix
    architectural refactors with critical patches)

---

## 8.0.1 (2026-04-08) — IEEE 754 Hardening: NaN Sink Eradication

### Fixed (Critical — Mathematical Soundness)
- **Spectral Bridge Threshold:** Latent NaN sink in `repo-map.ts` `gamma` calculation. Power iteration on hub-heavy graphs could overflow (`c·v − L·v → Inf − Inf → NaN`), and IEEE 754 makes both `NaN > 1e-9` and `NaN <= 1e-9` evaluate to `false`. The previous fallback silently substituted `γ = 1.0` (a fictitious `λ₃ = λ₂`), producing **phantom architectural bridges** with zero spectral guarantee. Fixed via 8-layer defense in depth.
- **`SpectralMath.analyzeTopology` return type:** Replaced "bag of optionals" (`v2?`, `lambda3?`, `v3?`) with a strict **discriminated union** that encodes the runtime invariant `v2 ⟺ lambda3 ⟺ v3`. Consumers narrowing on `if (result.v2)` now get `lambda3: number` and `v3: Float64Array` for free — no more paranoid `lambda3 !== undefined` checks downstream, and the type system actively prevents the original ternary from being written again.
- **Numerical Sanity Firewall (Producer):** Added an `O(N)` perimeter check before the final return of `analyzeTopology`. If `res2.val`, `res3.val`, or any element of `res2.vec` / `res3.vec` is non-finite, the function falls back to the degenerate variant `{ fiedler: 0, volume }`. Restores the invariant "spectral vectors are finite, or they don't exist at all".
- **HPC Hot-Loop Thermal Guard:** Added explicit `return { val: NaN, vec }` inside the SpMV power iteration. If `mu` or `norm` corrupt to NaN/Infinity mid-iteration, the loop aborts immediately, **skipping the gauge fixing pass over a poisoned `vec` array**. Saves up to 150 wasted iterations of NaN propagation and hands off cleanly to the perimeter firewall.
- **λ₃ Short-Circuit:** If `λ₂` extraction yields NaN, skip the second power iteration entirely (would otherwise receive a poisoned `res2.vec` as deflation basis and contaminate from `iter=0`). Saves one full SpMV cycle on degenerate inputs.
- **Denormal Float Guard:** Replaced `if (degree[i] > 0)` with `if (degree[i] > 1e-12)` in the normalized Laplacian path. Subnormal floats (~2.2e-308 and below) force the CPU FPU into microcode emulation causing **~100x pipeline stalls**, and `1.0 / Math.sqrt(1e-320) ≈ 1e+160` overflows in subsequent SpMV products. Threshold safely above the denormal range.
- **Consumer NaN Trap:** Simplified the `gamma` ternary in `repo-map.ts` now that `lambda3` narrows to `number`. Explicit `Number.isNaN(spectral.fiedler)` check, fail-closed: NaN or near-zero `fiedler → γ=∞ → bridgeThreshold=0`. Second line of defense after the producer firewall.
- **Timsort Determinism Guard:** V8's `Array.prototype.sort()` (TimSort) silently breaks transitivity if the comparator returns NaN, producing implementation-defined order that **would silently poison prompt cache byte-identity across runs**. The Bridge stress ranking comparator in `repoMapToText` now returns `0` (tie) on NaN to keep sort stable and reproducible.

### Notes
- **Bridge threshold bounds:** v8.0.0 CHANGELOG documented the bounds as `[0.01, 0.15]`. The implementation enforces these exact bounds — no change in v8.0.1. The fix only affects the `γ` denominator under pathological inputs.
- **Kahan summation evaluated and rejected:** A rigorous HPC review considered Kahan-compensated summation for the SpMV accumulators (`norm`, `mu`) to mitigate catastrophic cancellation at large `N`. Explicitly discarded because it perturbs the last bits of the eigenvalue mantissa, which **would break byte-for-byte prompt cache consistency** (the project's "byte-identical sort" commitment, see commits `fc9c79d` and `824011f`). Trade-off: precision is bounded by naïve FP accumulation, but reproducibility is absolute. Documented decision, not technical debt.
- **712 tests pass unchanged.** No behavioral regression on the happy path. The fixes only activate under conditions the existing test suite does not synthesize (overflow on `maxDegree*2+1` shift, denormal weights). Future work: a hub-overflow regression test for v8.1.

### Internal
- `tests/spectral-topology.test.ts:101-113` formally validates the `v2 ⟺ lambda3 ⟺ v3` invariant via `expect(result.lambda3).toBeDefined()` for non-trivial graphs. The discriminated union now enforces this at compile time.

---

## 8.0.0 (2026-04-02) — Antigravity: Spectral Architecture Engine

### Breaking Changes
- **Cache format:** `CACHE_FORMAT_VERSION` bumped from 1 to 2. Old `.nreki/repo-map.json` caches are auto-regenerated on first run. No manual action needed.
- **`buildDependencyGraph`** is now `async` (returns `Promise<DependencyGraph>`). Only affects code that imports this function directly.
- **`interceptAtomicBatch`** signature extended with optional `computeDiff: boolean = false` parameter. Backward compatible (defaults to `false`).

### Features — Spectral Clustering & Architecture Intelligence
- **Cyclomatic Complexity (β₁):** True topological circuit rank via Union-Find with path compression on the type constraint graph. Excludes `EXTERNAL::` nodes. Formula: `β₁ = E_int - V_int + C_int` (first Betti number). Added to `SpectralResult.cyclomaticComplexity`.
- **Architecture Diff:** Real-time λ₂ and β₁ shift detection on `batch_edit`. Shows algebraic connectivity change, circuit rank delta, and verdict (`APPROVED` / `APPROVED_DECOUPLING` / `REJECTED_ENTROPY`). Opt-in via `computeDiff: true` on `interceptAtomicBatch`, auto-enabled for `batch_edit`.
- **Spectral Clustering:** File-level macro-topology using the Fiedler vector (v₂) from the combinatorial Laplacian. Partitions the repository into `cluster_a` (positive polarity), `cluster_b` (negative polarity), `bridge` (v₂ ≈ 0, structural bottleneck), and `orphan` (zero degree). Bridge threshold: `ε = σ/γ` where `γ = λ₃/λ₂` (spectral gap ratio), bounded `[0.01, 0.15]`.
- **Repo Map v2:** `repoMapToText` now renders files grouped by spectral cluster with topology metadata. Bridges sorted by stress ranking (`inDegree / |v₂|`). Header includes λ₂ value. Fallback rendering for pre-v8 caches.
- **Orphan Oracle:** `nreki_navigate action:"orphan_oracle"` — Mark-and-Sweep reachability analysis from framework roots (index, main, config, tests, routes, stories, migrations, service workers). Reports files with exports that are completely unreachable via static imports. Includes dynamic import warning.
- **Bridge Guard:** `handleEdit` now detects when the target file is a structural bridge (v₂ ≈ 0) and injects a real-time warning to the LLM with v₂ score, dependent count, and instructions to use `batch_edit` for signature changes.
- **DependencyGraph extended:** New optional fields `clusters`, `v2Score`, `fiedler` on `DependencyGraph` and `DependencyGraphData`. Fully serializable for cache persistence.
- **NrekiInterceptResult extended:** New optional field `architectureDiff` carries the formatted topology diff string.

### Internal
- `SpectralResult` interface extended with optional `cyclomaticComplexity` field.
- `serializeGraph` / `deserializeGraph` updated for cluster data round-tripping.
- `processKernelResult` concatenates `architectureDiff` to TTRD feedback.
- Router dispatch extended with `orphan_oracle` case.
- Zod schema for `nreki_navigate` extended with `orphan_oracle` action.
- Test assertions updated for new repo map header format (`λ₂=` suffix).
- All 712 tests pass.

---

## 7.4.1 (2026-03-31) — Normalized Laplacian + Isolated Node Exile

### Features
- **Spectral Topology:** `normalized: boolean = false` flag on `analyzeTopology()`. When true, uses symmetric normalized Laplacian (L_sym = I - D^{-1/2}AD^{-1/2}) confining λ₂ to [0, 2] instead of [0, ∞). Covers 4 critical traps: deflation against √D, div/0 guard for isolated nodes, shift constant c=2.0, and diagonal=1.0 for connected nodes.

### Fixed
- **Spectral Topology:** Isolated node exile in normalized path. Degree-0 nodes had eigenvalue c in the shifted matrix (cI - L_sym), dominating over the Fiedler. Power iteration converged to orphan files instead of real architectural bottlenecks. Fix: force `v_next[i] = 0` for isolated nodes.
- **npx Windows:** CJS bin wrapper (`bin/nreki.cjs`) bridges CJS→ESM so `.cmd` shim resolves correctly on all platforms. `npx @ruso-0/nreki` now works on Windows.

---

## 7.3.5 (2026-03-31) — Full Security Audit

### Security
- **Path Jail:** Symlink bypass on sensitive file check — now validates realpath target
- **Path Jail:** TTRD pre-scan reads files before path jail validation (arbitrary file read)
- **Path Jail:** LSP codeAction `bestFix.filePath` not validated against workspace
- **Path Jail:** `compressFile`/`compressFileAdvanced` now enforce path jail
- **Path Jail:** Context Heartbeat master plan path validated via safePath (LFI fix)
- **LSP Sidecar:** `Date.now()` overflows int32 in gopls — replaced with monotonic counter
- **LSP Sidecar:** Windows URI case mismatch breaks auto-healing on Windows
- **Auto-Healer:** `SAFE_FIXES` removed `fixClassDoesntImplementInheritedAbstractMember` and `fixAddMissingMember` — both inject `throw new Error("Method not implemented.")` stubs

### Critical Fixes
- **Kernel:** `mutatedFiles` not cleared in `commitToDisk()` catch + `rollbackAll()` — next commit deletes real user files
- **Kernel:** Auto-healed files never registered in `mutatedFiles` — healed code vanishes from disk
- **Database:** `save()` atomic via temp+rename (prevents truncation on crash)
- **Database:** `updateAvgDocLen()` O(N²) → O(1) via running total (prevents DoS on bulk indexing)

### Fixed
- **Kernel:** WAL recovery per-entry try-catch — one locked file no longer destroys all backups
- **Kernel:** VFS ghosting in hologram — pruned files with VFS edits now visible to compiler
- **Kernel:** `fs.readFileSync` unprotected in healer hot path — ENOENT no longer aborts transaction
- **Kernel:** Corruption guard moved inside mutex (prevents concurrent `purgeCache()`)
- **Kernel:** `createdTmps.push` before write (prevents orphaned .tmp on ENOSPC)
- **Kernel:** `rollbackSidecars` docstring updated to reflect async behavior
- **LSP Sidecar:** `didClose` tombstone replaced with empty `didChange` (prevents split-brain)
- **LSP Sidecar:** Buffer overflow triggers `forceKill()` instead of silent truncation
- **TS Compiler:** `getAutoFixes` matches by line+column (prevents infinite micro-rollback loop)
- **TS Compiler:** Pre-compiled regex in `getFingerprint` (3 RegExp per diagnostic → 0)
- **TS Compiler:** Cascade threshold includes sample of first 5 errors for LLM diagnosis
- **Spectral:** Removed ObjectLiteral/ArrayLiteral/CallExpression pruning (Vue/Express/tRPC visibility)
- **Spectral:** `isMethodDeclaration` + `isFunctionDeclaration` added to signature interceptor
- **Database:** `insertChunksBatch` rollback purges phantom entries from RAM indexes
- **Engine:** Thundering herd on `unlink` — `db.save()` replaced with 1s debounced `scheduleSave()`
- **Engine:** Ghost chunks cleaned on early return (filtered/empty files)
- **Engine:** T-RAG `cachedGraph` invalidated after watcher changes
- **Semantic Edit:** Batch edit ambiguity check — rejects duplicate symbol names
- **Semantic Edit:** Single edit atomic write via temp+rename
- **Router:** Heartbeat `<=` → `<` prevents infinite injection loop on tool failure

## 7.3.1 (2026-03-30)

### Security
- **Path Jail:** Block `.git/hooks/` (RCE vector), `.envrc` (direnv RCE), `.age/` directories
- **Path Jail:** Fail-closed on parent resolution errors (was fail-open on EACCES/ELOOP)
- **LSP Sidecars:** ENV whitelist — secrets no longer leak to gopls/pyright child processes

### Fixed
- **TTRD Python:** `^\s*def` captures indented class methods (was `^def` — missed all methods inside classes)
- **TTRD Python:** Triple-quoted docstrings no longer corrupt bracket balancer
- **TTRD Go:** Private functions now tracked (was exported-only)
- **Auto-Healer:** Global error comparison replaces per-file (prevents collateral damage approval)
- **Auto-Healer:** Micro/macro rollbacks are synchronous (cures LSP split-brain)
- **Pull Diagnostics:** Cross-file error collection from all open files
- **Pull Diagnostics:** Push notifications suppressed in pull mode (race condition fix)
- **WAL:** Atomic write via temp+rename (prevents truncation on crash)
- **Hologram:** `currentEditTargets` cleared on rollback (prevents ghost unpruning)
- **Process Kill:** `kill(-pid)` on POSIX kills entire process group (prevents zombie workers)
- **VectorIndex:** Always deep-copy on deserialize (prevents buffer sharing with WASM)

## v7.3.0 - Multi-Language Auto-Healing (2026-03-29)

### Added — Multi-Language (9 Surgeries)
- **LSP Auto-Healing Dual Cascade** (`nreki-kernel.ts`): Go (gopls) and Python (pyright) errors auto-fixed via `textDocument/codeAction`. Conservative whitelist: only import-related fixes. Ice Wall filter blocks "remove"/"delete" actions. TypeScript heals first (~20ms), then LSP (~300ms, max 2 iterations). Split-brain rollback re-syncs sidecar VFS on micro-rollback
- **TTRD Syntactic v2** (`nreki-kernel.ts`): Hybrid micro-scanner (regex anchor + bracket balancer) extracts signatures from Python/Go. Detects toxic `Any`/`interface{}` injection, lost return types (`->`), and stripped parameter annotations. Zero false positives on clean refactors (e.g. `Dict[str, Union[...]]` → `ConfigPayload`)
- **Pull Diagnostics LSP 3.17+** (`lsp-sidecar-base.ts`): `textDocument/diagnostic` replaces 150ms settle timer. Deterministic — NREKI waits for server response, not a timer. Falls back to push model for older LSP servers
- **Python import resolution** (`repo-map.ts`): Dot-notation (`app.core.auth`) converted to slashes (`app/core/auth`) with progressive strip fallback. Real edges in dependency graph
- **Go import resolution** (`repo-map.ts`): Suffix matching for `github.com/org/project/utils` → local `utils/`. Real edges in dependency graph
- **`requestCodeActions()` + title** (`lsp-sidecar-base.ts`): LSP `textDocument/codeAction` exposed with action title for whitelist filtering. Supports both `WorkspaceEdit.changes` and `documentChanges` formats
- **LSP coordinate translator** (`nreki-kernel.ts`): `getLspOffset()` converts LSP line/character (0-indexed) to byte offsets. Survives `\r\n` (Windows)
- **Mock LSP Server** (`tests/mock-lsp-server.ts`): Full JSON-RPC 2.0 test server. 8 scenarios: `missing_import`, `clean`, `unfixable`, `destructive`, `multi_error`, `slow_response`. Responds to `initialize`, `textDocument/didOpen`, `textDocument/diagnostic`, `textDocument/codeAction`
- **TypeScript Corsa Backend placeholder** (`ts-corsa-sidecar.ts`): Ready for Microsoft Project Corsa (TypeScript 7.0 in Go). Inherits `LspSidecarBase`. Strangler Fig hot-swap when Corsa ships

### Added — Lifecycle Hardening
- **SSOT `cleanupState()`** (`lsp-sidecar-base.ts`): Single idempotent embudo for all process death paths. `if (this.isDead) return` guard prevents double-cleanup when `forceKill()` and `exit` event collide
- **Explicit timer tracking** (`lsp-sidecar-base.ts`): `PendingRequest` now stores `timer: NodeJS.Timeout`. `cleanupState()` kills all timers directly — no closure indirection
- **`forceKill()` with stdin destroy** (`lsp-sidecar-base.ts`): Destroys stdin pipe before SIGKILL, forcing OS to propagate closure to entire process tree (kills tsx wrappers and grandchildren)
- **`spawnEnv` injection** (`lsp-sidecar-base.ts`): Optional 4th constructor parameter for isolated env vars. Tests no longer mutate `process.env` globally

### Added — Miner
- **Chronos Miner v10 Turbine Oracle** (`chronos-miner.ts`): `git cat-file --batch` streaming (single process per chunk). Dynamic `import()` extraction. Pure TS/JS scope (`.mjs`, `.cjs` included). `node_modules/` and `dist/` filtered by regex segment. 512MB maxBuffer

### Changed
- Tests: 704 → 712 (44 suites). +8 LSP sidecar tests, +1 kernel CRLF test
- `LspSidecarBase`: `request()`, `toPosix()`, `workspaceUri`, `realProjectRoot` changed from `private` to `protected`
- `LspPosition` and `LspRange` interfaces exported for kernel consumption
- `shutdown()` now delegates entirely to `forceKill()` → `cleanupState()`
- Boot error handler, exit handler, and initialize catch all route through `cleanupState()` — zero asymmetric cleanup
- Healing message now groups TypeScript fixes and LSP fixes separately in output
- `interceptAtomicBatch()` uses Dual Cascade: TS healing first, then LSP healing only if TS succeeded

## v7.1.2 - 9 Critical Patches

### Fixed
- **Ghost Deletion** (`nreki-kernel.ts`): `mutatedFiles` now cleaned on rollback — prevents `commitToDisk()` from deleting real files that belonged to failed transactions
- **searchRawCode exact match** (`database.ts`): Replaced `String.includes()` with `Set.has()` — eliminates false positives (e.g. "id" no longer matches "width") and changes complexity from O(N) to O(1)
- **Arrow function angleDepth** (`parser.ts`): `=>` operator no longer decrements `angleDepth` below 0 — prevents extracting entire arrow function bodies as "signatures" in the repo map
- **Circuit Breaker exception visibility** (`circuit-breaker.ts`): `wrapWithCircuitBreaker` now catches handler exceptions via try/catch and converts them to `McpToolResponse` with `isError: true` — breaker is no longer blind to ENOENT loops and timeout cascades
- **Prompt cache preservation** (`router.ts`): Context Heartbeat now injected AFTER original text for all actions (not just `map`) — preserves Anthropic prefix cache hit rate
- **clearChunks files table** (`database.ts`): `clearChunks()` now also deletes from `files` table — prevents permanent invisibility when a file is deleted and recreated with the same content
- **splitParams string-aware** (`shadow-generator.ts`): `splitParams()` now tracks string state (single, double, backtick quotes) — prevents splitting on commas inside string literals that produce broken `.d.ts` output
- **LSP sidecar listener cleanup** (`lsp-sidecar-base.ts`): `proc.on("error")` handler now removes exit/SIGINT/SIGTERM listeners — prevents `MaxListenersExceededWarning` and memory leak on repeated spawn failures
- **macOS case-insensitive file lock** (`file-lock.ts`): `normalizeLockKey` now treats `darwin` same as `win32` (lowercase) — prevents file corruption from parallel locks on `App.ts` vs `app.ts` on macOS APFS

### Changed
- Tests: 696 → 704 (8 new tests for patch coverage)
- CI: replaced hardcoded `grep "696 passed"` with JSON reporter validation (no more brittle test count checks)

## v7.0.0 - Software Physics Engine

### Added
- **Fiedler Vector extraction**: `analyzeTopology` now returns the full eigenvector `v2` (bridge fragility map)
- **Third eigenvalue (λ₃)**: Enables spectral gap computation ∇(λ₃ - λ₂) for spectral gap analysis
- **Third eigenvector (v3)**: Topological stress coordinates per node
- **Gauge Fixing**: Deterministic phase canonicalization prevents sign ambiguity across commits (critical for ML pipelines)
- **Gram-Schmidt deflation**: Reusable `powerIteration()` function extracts arbitrary eigenvectors
- **nodeIndex passthrough**: `SpectralTopologist.analyze()` now returns the symbol→index mapping
- **Monorepo workspace resolution**: `buildFastLookup` resolves `@org/package` imports via O(1) string math (supports packages/, workspaces/, libs/, apps/)
- **Adaptive Shotgun Surgery threshold**: Scales with repo size via `Math.max(8, floor(N × 0.015))` — no more false positives on large codebases
- **Modern module extensions**: Full `.mts`, `.cts`, `.mjs`, `.cjs` support across parser, kernel, repo-map, and JIT holography

### Fixed
- **VFS zombie state**: `commitToDisk()` now purges VFS on disk write failure, preventing ghost content desync
- **WASM race conditions**: Serialized language loading via `loadGate` in parser.ts, ast-sandbox.ts, parser-pool.ts
- **Power iteration seed**: Uses data-dependent post-mutation seed for deterministic convergence
- **extractName regex purge**: Replaced 20 fragile regex patterns across 2 files with AST-first keyword-stripping word splitter
- **32 audit fixes (v6.1.x)**: Shadow codegen, TTRD amnesty bypass, orphan .tmp leak, Python indentation, splice duplicate detection, WeakMap middleware, syncTechDebt phantom accumulation, undo key normalization, APFS locks, allocUnsafe, SharedArrayBuffer isolation, OOM streaming iterator, and more

### Changed
- License changed from MIT to Apache 2.0
- Tests: 696 tests (→ 704 in v7.1.2)
- Vitest upgraded from 3.0.7 to 4.1.1
- `detectMode` now returns "file" mode for 50-200 file projects (correct performance scaling)
- `isTypeScriptFile` respects `allowJs` config (prevents false errors in strict projects)
- Circuit breaker tool detection updated for v3.0+ action names
- File lock timeout extended to 5 minutes for large batch edits

### Internal
- `SpectralResult` interface extended with optional `v2`, `lambda3`, `v3`, `nodeIndex` fields (backward compatible)
- Power iteration limit raised from 100 to 150 (convergence guard unchanged at 1e-7)
- Chronos Miner v2: Tree-sitter based temporal dataset extractor (zero node_modules, resumable, architectural dispersion ground truth)
- Worktree isolation: each miner uses `/tmp/nreki-wt-{repo}` for parallel mining

## v6.1.0 - Spectral Gate + Surgical Architecture (2026-03-22)

### Performance
- CSR sparse matrix with fused Rayleigh quotient in SpMV power iteration (L1 cache friendly)
- Pre-computed sourceFile/targetFile on TopologicalEdge eliminates millions of split("::") allocations
- fd-based incremental log reading in TokenMonitor (no more full-file readFileSync)
- In-place ring buffer (shift) and TTL eviction (splice) in CircuitBreaker — zero array allocations per tool call
- Radical AST pruning in findDependencies: 8 node types short-circuited, arrow/fn bodies skipped
- Eliminated redundant extractConstraintGraph calls in benchmark — O(E) RAM filtering

### Spectral Gate
- Density-weighted Phi = lambda2 * (2V / (N*(N-1))) for star topology detection
- Conditional formula: density when N unchanged (ghost/expansion), original lambda2/N when N decreases (decoupling)
- 11/11 real-world projects ALL PASS: 55/55 detection, 0/55 false positives, max 95.8ms

### Security
- NFC Unicode normalization in safePath prevents macOS NFD bypass of .env blocklist
- Removed settings.py and wp-config.php from sensitive file blocklist (false positives for Django/WordPress)
- healingStats encapsulated behind private field + readonly getter
- CircuitBreaker accepts projectRoot in constructor instead of dynamic process.cwd()
- Middleware singletons encapsulated in CircuitBreakerMiddleware class

### Bug Fixes
- Hologram Shield 2 now evaluates semantic diagnostics on dependents, not just edited files
- TTRD: removed truncated typeStr bypass — TypeFlags toxicity is sole authority
- applySemanticSplice: closest-match indexOf picks nearest occurrence to AST offset
- stripCallStatements: regex lastIndex advanced to prevent overlapping matches on nested calls
- Surgical JIT cache invalidation in rollbackAll — only edit targets cleared, not entire cache
- DocumentRegistry + LanguageService recreated on corruption to prevent OOM
- Safe slice in applySemanticSplice caps indent stripping at actual whitespace
- jitClassifyFile size guard (150KB) prevents event loop blocking on auto-generated files
- perFileFailures GC synced with history TTL eviction
- Centralized backup files in .nreki/transactions/ directory
- Windows fingerprint POSIX normalization in getFingerprint
- BOM-safe readSource in jitClassifyFile

### Code Quality
- PorterStemmer extracted to src/utils/porter-stemmer.ts
- Deduplicated escapeRegex in database.ts (uses escapeRegExp from utils/imports)
- detectMode filters .d.mts/.d.cts files
- detectLanguage supports .mts/.cts/.mjs/.cjs extensions
- Deprecation warnings on TokenGuardEngine and TokenGuardDB aliases
- CLAUDE.md externalized to templates/CLAUDE.md
- noUnusedLocals and noUnusedParameters enabled — 14 dead code items removed
- Test parallelism enabled (fileParallelism: true)
- CI: npm audit, npm run lint, continue-on-error for Node 24
- inferSimpleType returns "unknown" instead of "any" in shadow generation
- Cache format versioning (CACHE_FORMAT_VERSION) in repo-map
- mtimeMs included in computeFileDigest for stale cache detection
- isEnvironmentFile uses exact basename matching instead of substring

### Benchmarks (11 projects, 55 test cases)

| Project | Files | Nodes | Edges | Max Latency | FN | FP | Result |
|---------|-------|-------|-------|-------------|----|----|--------|
| NREKI | 38 | 195 | 373 | 44.0ms | 0/5 | 0/5 | ALL PASS |
| Zod | 195 | 2,251 | 6,242 | 32.2ms | 0/5 | 0/5 | ALL PASS |
| tRPC | 89 | 828 | 1,790 | 41.3ms | 0/5 | 0/5 | ALL PASS |
| Prisma | 1,970 | 3,546 | 5,319 | 7.7ms | 0/5 | 0/5 | ALL PASS |
| ts-pattern | 18 | 360 | 1,425 | 10.0ms | 0/5 | 0/5 | ALL PASS |
| Next.js | 1,445 | 5,024 | 7,589 | 27.0ms | 0/5 | 0/5 | ALL PASS |
| Hono | 186 | 1,414 | 10,188 | 35.7ms | 0/5 | 0/5 | ALL PASS |
| Drizzle ORM | 447 | 3,521 | 17,021 | 70.3ms | 0/5 | 0/5 | ALL PASS |
| date-fns | 1,238 | 1,905 | 3,129 | 15.2ms | 0/5 | 0/5 | ALL PASS |
| VS Code | 4,697 | 24,204 | 111,994 | 29.1ms | 0/5 | 0/5 | ALL PASS |
| Effect | 362 | 10,935 | 72,723 | 95.8ms | 0/5 | 0/5 | ALL PASS |

## [6.0.1] - 2026-03-21

### Fixed
- `NrekiDB.save()` and `NrekiDB.close()` guard against double-close during graceful shutdown
- `file-lock.test.ts` platform guard for case-insensitive path test (macOS/Linux CI)
- CI matrix expanded to Node 20, 22, 24

## [6.0.0] - 2026-03-19

### Added
- **Holographic Pruning**: New performance mode for large projects (>1000 files).
  Replaces full `.ts` source files with lightweight `.d.ts` shadow stubs in the
  TypeScript compiler's VFS, dramatically reducing boot time and memory usage.
  - Shadow Generator (`src/hologram/shadow-generator.ts`): Tree-sitter based file
    classifier and `.d.ts` generator. Classifies exports as prunable (explicit types)
    or unprunable (inferred types). Uses AST walking, not regex.
  - Shadow Cache (`src/hologram/shadow-cache.ts`): Disk persistence for shadows
    with mtime/hash staleness detection and version guard invalidation.
  - Symbiotic Harvester (`src/hologram/harvester.ts`): Extracts real `.d.ts` from
    the TypeScript compiler during idle time, replacing heuristic shadows with
    compiler-grade ones. Cooperative scheduler with epoch-aware abort.
  - Lazy Subgraph Loading: Kernel boots with only ambient files in rootNames.
    Target files are added dynamically during `interceptAtomicBatch()`.
  - Pre-warming: Background shadow scan starts after MCP handshake, before first edit.
  - Domain Separation: `predictBlastRadius` disabled in hologram mode (use Layer 1
    AST navigator for reference queries).
- **JIT Holography**: Eliminates upfront `scanProject()`. Shadows generated
  on-demand when TypeScript's module resolver requests files. Cold boot
  drops from 22.96s to 1.94s on VSCode (5,584 files). Only 642 of 5,584
  files are ever classified — the rest are never touched.
- `NrekiKernel.setShadows()` - receive shadow scan results before boot
- `NrekiKernel.hasShadows()` - check if shadows are loaded
- `NrekiKernel.setJitParser()` - inject Tree-sitter parser for on-demand use
- `NrekiKernel.setJitClassifier()` - inject classification function
- `NrekiKernel.hasJitHologram()` - check if JIT mode is available
- `NrekiKernel.getJitCacheSize()` - report on-demand classification count
- `NrekiKernel.getLogicalTime()` - monotonic clock for harvester epoch detection
- `NrekiKernel.getProgram()` - access TypeScript Program for harvester .d.ts emission
- `NrekiMode` type extended with `"hologram"`
- `detectMode()` returns `"hologram"` for projects with >1000 source files

### Changed
- VFS hooks in `NrekiKernel.boot()` now include hologram intercepts (BEFORE existing
  VFS checks) for `fileExists`, `readFile`, and `getScriptSnapshot`
- `getFatalErrors()` semantic cascade evaluation now runs for both `project` and
  `hologram` modes
- `RouterDependencies.nrekiMode` type includes `"hologram"`
- Deferred boot in router handles hologram mode (scan before boot if pre-warm incomplete)

### Tests
- 60 new tests across 7 test files:
  - `tests/hologram-shadow-generator.test.ts` (19 tests)
  - `tests/hologram-vfs.test.ts` (8 tests)
  - `tests/hologram-lazy-subgraph.test.ts` (5 tests)
  - `tests/hologram-domain-separation.test.ts` (3 tests)
  - `tests/hologram-harvester.test.ts` (6 tests)
  - `tests/hologram-integration.test.ts` (4 tests)
  - `tests/jit-holography.test.ts` (15 tests)

## [5.3.0] - 2026-03-18

### Added
- **Temporal Type Regression Detection (TTRD)**: Detects when an AI agent weakens
  type contracts to bypass the TypeScript compiler.
  - Uses TypeChecker API to read compiler-resolved types, not AST text. Catches
    inferred type escape (`as any` in expressions) and alias weakening
    (`type X = any` where function signatures stay identical).
  - Pre/Post comparison within the same ACID transaction. No global baseline needed.
  - Barrel file guard: skips re-exported symbols, processes local declarations only.
  - Type string safety: default truncation (no NoTruncation flag), 500-char hard limit.
  - Submodular penalty: log2 scaling prevents cascading errors from blocking files.
  - Debt ledger: stores original strict types for future restoration guidance.
  - Debt payment: restoring strict types clears debt records and reduces friction.
  - Ghost debt cleanup: deleted symbols cancel their debt automatically.
  - Per-file regression tracking in batch edits (no friendly fire).
- `NrekiKernel.extractCanonicalTypes()` - TypeChecker-based export type extraction
- `NrekiKernel.computeTypeRegressions()` - Pre/Post contract comparison
- `NrekiKernel.resolvePosixPath()` - public path normalization
- `ChronosMemory.recordRegressions()` - submodular penalty with debt ledger
- `ChronosMemory.assessDebtPayments()` - debt forgiveness on type restoration or deletion
- `NrekiInterceptResult.regressions` - regression evidence per intercept
- `NrekiInterceptResult.postContracts` - post-edit type contracts for debt assessment
- `TypeRegression.filePath` - per-file attribution for batch edit accuracy

### Tests
- 19 new tests in `tests/ttrd.test.ts`
- extractCanonicalTypes, regression detection, false positive guards, barrel file guard,
  type string limits, submodular penalty, debt ledger persistence, debt payment,
  ghost debt, JIT warnings, happy path detection, pre/post baseline, healed path,
  batch edit attribution, batch debt payment, no-success-on-regression
- **Performance Modes**: Auto-detection of validation depth based on project size.
  - `syntax` mode (< 50 files): Kernel disabled. Tree-sitter only.
  - `project` mode (50-1000 files): Full cross-file semantic validation with early exit.
  - `file` mode (> 1000 files): Semantic checks on edited files only. No cascade.
  - Mode auto-detected via bounded DFS file counter in ~85ms.
  - Deferred boot: kernel boots on first edit, not at startup. MCP server starts in 0ms.
  - Early exit in project mode: stops evaluating after threshold errors (50 + 20 per edited file).
  - Corrupted builder recovery via warm rebuild (~2-5s) after early exit.
  - Global noise filter: ignores diagnostic noise from missing @types when editing source files.
  - Toxicity scoring for TTRD: detects parameter-level regressions (RetryConfig to any).
  - Structural collapse detection: catches Promise<any> to any.
- **VSCode Benchmark (file mode)**: 5,584 files, 91.6s boot, 4.5GB RAM, 0 OOM crashes.
  - Test A (safe edit): PASS, 23s
  - Test B (local type break): CAUGHT, 25 errors in event.ts, 55s
  - Test C (TTRD): CAUGHT via compilation, 1 error, 41s
  - Test D (IDisposable): CAUGHT, 29 local errors in lifecycle.ts, 98s
  - Previous project mode: 644s latency, 35,704 errors, OOM crashes

### Tests
- 20 new tests in `tests/mode-modes.test.ts` (mode detection, syntax/file/project behavior, early exit, recovery, elastic threshold, global noise, TTRD toxicity)
- 1 new test in `tests/ttrd-silent-crime.test.ts` (silent type degradation)
- Total: 590 tests across 29 suites, 0 failures

---

## [5.2.0] - 2026-03-18

### Added
- **Chronos Memory**: Cross-session file error tracking with Cognitive Friction Index (CFI)
  - Exponential decay (λ=0.85) - file friction reduces 15% per clean session
  - Success discount - successful edits on high-friction files halve their CFI score
  - JIT warnings - error history appears only when reading/editing affected files
  - Edit gating - high-friction files require uncompressed read before editing
  - Blast radius tracking - error penalties go to files where errors occur, not the edited file
  - Dead file cleanup - deleted files are removed from tracking on session start
  - Baseline cache reuse - O(1) error counting without compiler invocation
  - Crash-safe persistence with debounced atomic writes
- `NrekiKernel.getInitialErrorCount()` - immutable boot-time error snapshot
- `NrekiKernel.getCurrentErrorCount()` - O(1) via baseline cache
- Global Health Delta tracking (ΔH = current errors - boot errors)
- **Chronos Health Score** in `nreki_guard action:"report"` output
- Circuit breaker trips now feed Chronos CFI automatically

### Tests

- 16 new tests in `tests/chronos-memory.test.ts`
- Constructor, recordTrip/Error/Heal/Success, isHighFriction, passive decay, GC, dead file cleanup, persistence, health report, blast radius tracking

---

## v5.1.0 - Zero-Token Error Correction (2026-03-17)

### New: NREKI L3.3 Auto-Healing Engine

When the LLM's edit introduces structural errors (missing imports, forgotten `async` keyword, incomplete interface implementations), NREKI now **auto-corrects them in RAM** using TypeScript's CodeFix API - the same engine that powers VS Code's "Quick Fix" lightbulb. The LLM never sees the error. Zero tokens wasted.

- **`attemptAutoHealing()`**: Iterative fix-recompile loop inside `interceptAtomicBatch()`. Applies one CodeFix at a time, recompiles the universe (~20ms), checks if errors decreased, and either accepts or micro-rollbacks.
- **Error reduction rule**: Every fix must reduce total error count. If a fix leaves the same errors or more, it is reverted and blacklisted.
- **SAFE_FIXES whitelist**: Only deterministic structural fixes are applied - never type mutations or business logic changes:
  - `import` / `fixMissingImport` - adds forgotten imports
  - `fixAwaitInSyncFunction` - adds `async` when LLM wrote `await` without it
  - `fixPromiseResolve` - wraps returns in `Promise.resolve()`
  - `fixMissingProperties` - auto-implements required interface properties
  - `fixClassDoesntImplementInheritedAbstractMember` - implements abstract methods
  - `fixAddMissingMember` - declares missing class properties
  - `fixAddOverrideModifier` - adds `override` keyword
- **Micro-rollback per fix**: Each fix has its own undo-log. Failed fixes revert without affecting successful ones.
- **Macro-rollback on partial failure**: If not ALL errors are resolved, the entire healing attempt is undone and the original errors are returned to the LLM intact.
- **Patch protection**: On successful healing, the response tells the agent not to overwrite the auto-applied fixes in the next edit.
- **`healedFiles` in response**: Router creates `nreki_undo` backups for collateral files the healer touched.
- **`healingStats`**: Public counter tracking `applied` and `failed` healing attempts.

### New: `getFatalErrors()` - Centralized Triple Shield

Extracted the 3-shield evaluation logic (Global → Syntactic → Semantic) into a reusable private method. Both `interceptAtomicBatch()` and `attemptAutoHealing()` use it, eliminating code duplication.

### Bug Fixes

- **`ts.emptyOptions` doesn't exist in TS 5.9**: Replaced with `{} as ts.UserPreferences`.

### Tests

- **526 tests**, 25 suites, zero failures, zero regressions
- New: `tests/auto-healing.test.ts` -6 tests covering:
  - Missing import → auto-healed → `safe: true` → disk has import
  - `await` without `async`, callers healthy → auto-healed → `safe: true`
  - `await` without `async`, callers break → cascade detected → micro-rollback → `safe: false`
  - Business logic error (no CodeFix) → healing skipped → `safe: false`
  - `healingStats` counter verification
  - Clean code → healing not triggered → `safe: true` without heal text

---

## v5.0.0 - The NREKI Kernel (2026-03-16)

### New: NREKI Kernel (Layer 2 - Cross-File Semantic Verification)

- **VFS-LSP Kernel**: Hijacks TypeScript Compiler API with a Virtual File System in RAM. Edits are validated against the entire project's type system before reaching disk.
- **True ACID Transactions**: `interceptAtomicBatch()` validates in RAM; `commitToDisk()` writes via two-phase atomic commit (backup → temp+rename → cleanup) with physical rollback on OS failure.
- **Zero Disk Touch**: When the kernel is active, `semanticEdit()` operates in `dryRun` mode. The disk is immutable until semantic validation passes.
- **Triple Shield**: Global diagnostics → Syntactic diagnostics → Semantic diagnostics. Catches broken syntax AND cross-file type errors.
- **Predictive Blast Radius**: `predictBlastRadius()` uses `ts.LanguageService.findReferences()` to show what will break and WHY before the agent edits. ~20ms per query.
- **PageRank Architecture Scoring**: Files classified by recursive importance via Markov Chain Power Iteration (damping factor 0.85, 20 iterations, <8ms convergence for 1,000 files). Replaces naive inDegree classification.
- **Warm-Path Optimization**: Failed intercepts advance the monotonic clock instead of destroying the builder program. Rollback drops from ~10s to ~50ms.
- **Path Jail at Kernel Level**: `interceptAtomicBatch()` rejects paths that resolve outside the project root.
- **O(1) Virtual Directory Resolution**: `vfsDirectories` Set replaces O(n) VFS scan in `directoryExists`.
- **LanguageService Integration**: VS Code's reference engine connected to the VFS for JIT lazy evaluation.

### Renamed: TokenGuard → NREKI

- npm package: `@ruso-0/tokenguard` → `@ruso-0/nreki`
- Tool names: `tg_navigate` → `nreki_navigate`, `tg_code` → `nreki_code`, `tg_guard` → `nreki_guard`
- Database: `.tokenguard.db` → `.nreki.db`
- Pins: `.tokenguard-pins.json` → `.nreki-pins.json`
- Backups: `.tokenguard-backup/` → `.nreki-backup/`
- Server name: `TokenGuard` → `NREKI`

### Security Hardening (30/30 Audit Findings Resolved)

- **A1**: Kernel path jail blocks traversal attempts (`../../etc/passwd`)
- **A2**: Write-Then-Validate eliminated - now Validate-Then-Write via dryRun
- **A3**: Zombie mutex (`withTimeout`/`Promise.race`) deleted entirely
- **A4**: Sensitive file blocklist expanded (+8 patterns: docker, kube, netrc, htpasswd, etc.)
- **A5**: `node_modules` filter uses path segment regex, not substring match
- **A6**: Kernel returns relative paths in error messages, not absolute
- **A8**: Pin sanitization adds Unicode normalization (NFKC) + null byte rejection
- **A9**: Prototype pollution guard on pin JSON.parse
- **A10**: Kernel readFile blocks sensitive files (.env, .pem, .key) in disk fallback
- **B1**: `commitToDisk()` resurrected as the only write path when kernel is active
- **B2**: `isTypeScriptFile` regex expanded to `.mts`, `.cts`, `.mjs`, `.cjs`, `.d.mts`, `.d.cts`
- **B4**: Double-boot guard added to `boot()`
- **B5**: Pre-boot guard added to `interceptAtomicBatch()`
- **B6**: `logicalTime` saved and restored on rollback
- **B7**: Fingerprint hash upgraded from MD5 to SHA-256
- **B8**: GC threshold made configurable (`gcThreshold` property)
- **C4**: Heartbeat skipped during circuit breaker escalation ≥ 2
- **C5**: Version read from `package.json` at runtime (no hardcoded string)
- **D1**: Pin file writes use atomic temp+rename pattern
- **D2**: Orphaned `.nreki-bak-*` files cleaned on kernel boot
- **D4**: Token estimation margin documented (20-40% variance)
- **E1**: `directoryExists` uses O(1) Set lookup instead of O(n) VFS scan

### Tests

- **520 tests**, 24 suites, zero failures
- New: `tests/nreki-kernel.test.ts` -22 kernel unit tests (boot, semantic validation, syntactic shield, baseline tolerance, file operations, ACID, concurrency, edge cases)
- New: `tests/nreki-integration.test.ts` -8 integration tests (dryRun, full commit path, type-break blocked, batch VFS, path traversal rejection)
- New: PageRank tests (recursive importance, convergence <50ms for 1,000 files)
- New: Precision tests (VFS staging leak, node_modules filtering, restore failure handling)

### Benchmark: OpenDota (148 files, 1,600+ stars)

- 6/6 correct verdicts (valid edit, type break, syntax break, file delete, non-TS file)
- Zero false positives, zero false negatives
- Boot: 10.68s | Type break detection: 12.6s | Syntax detection: 11.4s

### 32 Sealed Failure Modes (P1-P32)

P2 (atomic commit), P4 (dynamic rootNames), P5 (tombstone), P8 (monotonic clock), P9 (topological cardinality), P10 (FIFO mutex), P11 (periodic GC), P15 (path sanitization), P17 (zombie AST), P18 (destruction & resurrection), P19 (counter reset), P21 (multi-file deadlock), P25 (idempotent undo-log), P26 (POSIX normalization), P27 (recursive mkdir), P28 (syntactic blindness), P29 (TS6053 ghost), P30 (non-TS filter), P31 (virtual directories), P32 (physical rollback).

## [4.0.2] - 2026-03-13

### Fixed (Logic)
- **Blind Sniper**: `prepare_refactor` only searched function signatures (BM25 shorthand index), missing symbols used inside function bodies. Now uses exhaustive `raw_code` SQL scan for 100% coverage. Also added `property_identifier` and `shorthand_property_identifier` to the AST node type filter.
- **Batch Edit Race Condition**: `batch_edit` had no file locks. Concurrent `edit` + `batch_edit` on the same file could corrupt it. Added two-phase locking (acquire all or rollback all, release in finally).
- **indexOf Wrong Function**: `applySemanticSplice` fallback searched from byte 0, could edit the wrong function when duplicates exist. Now searches in a ±500 byte local window around the AST-reported position first.
- **extractSignature String Confusion**: `{` inside string literals (e.g., `msg = "{"`) was mistaken for function body start, truncating signatures. Added string-state tracking to skip characters inside quotes.
- **Silent Plan Amnesia**: Plans exceeding 15,000 characters were silently dropped. Now injects a visible WARNING telling Claude to summarize the plan.

### Fixed (Documentation)
- Updated `index.ts` docstring from v3.3.0 to v4.0.2.
- Rewrote `skills/SKILL.md` with v4 tool names and features (batch_edit, prepare_refactor, blast radius, architecture tiers).
- Updated `getClaudeMdContent()` (CLAUDE.md init) with v4 features.
- Changed "vs full file rewrite" to "vs native read+edit" in response messages.
- Changed "Saves 98%" claim to "60-80%" in semantic-edit docstring.
- Eliminated double file read in handleEdit by returning oldRawCode from semanticEdit.
- Updated preToolUse.ts docstring to use v4 tool names.

## [4.0.1] - 2026-03-13

### Fixed
- **Inflated `tokensAvoided` metric**: `semanticEdit()` was computing savings as `fullFile × 2 - newCode`, which double-counted the file read. Corrected to `fullFile + oldSymbol - newCode` (read file + old symbol code that Claude would have sent).
- **Router docstring version**: Updated from v3.3.0 to v4.0.0 and added `batch_edit` and `prepare_refactor` to the tool action listings.
- **Batch edit blast radius missing dependents**: `handleBatchEdit()` now queries the dependency graph to list files that import edited modules, matching the behavior of single-file `handleEdit()`.

## [4.0.0] - 2026-03-12

### BREAKING CHANGES
- **`symbolName` extracted from AST**: Parser now uses tree-sitter `@_name` captures instead of ~10 fragile regexes. `ParsedChunk` interface adds `symbolName: string`. Database schema adds `symbol_name`, `start_index`, `end_index` columns (auto-migrated for existing DBs).

### Added
- **`nreki_code action:"batch_edit"`**: Atomically edit multiple symbols across multiple files. Uses Virtual File System in RAM with reverse splice ordering (descending startIndex) to avoid byte offset corruption. All-or-nothing: if ANY file fails AST validation, NOTHING is written to disk.
- **Architecture Map**: `nreki_navigate action:"map"` now includes dependency graph with import centrality classification. Files are tiered by in-degree percentile: P75+ = "core", P50-P75 = "logic", <P50 = "leaf". Uses O(1) FastLookup index for import resolution (relative paths, `@/` aliases, extensionless, index.ts implicit).
- **Blast Radius Detection**: When `nreki_code action:"edit"` changes a function's signature (parameters, return type), NREKI warns which files import that symbol. Suggests `batch_edit` to update dependents. Also applies to `batch_edit`.
- **`nreki_navigate action:"prepare_refactor"`**: AST-based confidence classification for safe renaming. Walks tree-sitter syntax nodes and classifies each occurrence as "high" confidence (safe to rename) or "review" (inside strings, comments, object keys, JSX text). Returns a formatted report with two sections.
- **`parseRaw<T>()`**: Public method on `ASTParser` for raw tree-sitter tree access via callback pattern with guaranteed WASM memory cleanup.
- **`DependencyGraph` interface**: `importedBy`, `inDegree`, and `tiers` maps exported from `repo-map.ts`.
- **`buildFastLookup()`**: O(1) import resolution mapping extensionless, src/-stripped, and index-collapsed variants to actual file paths.
- **`detectSignatureChange()`**: Pure function comparing old/new signatures to detect parameter and return type changes.
- **`findChunkBySymbol()`**: Extracted pure function preferring `chunk.symbolName` (AST) with `extractName()` regex fallback.
- **`applySemanticSplice()`**: Extracted pure splice function for reuse in both single and batch edits.

### Fixed
- **Bug A - Stale docstring**: `engine.ts` header incorrectly referenced "sqlite-vec + FTS5". Updated to reflect actual implementation (pure-JS VectorIndex + BM25 KeywordIndex).
- **Bug B - Multi-line console.log stripping**: Regex-based `console.log()` removal failed on multi-line calls. Replaced with `stripCallStatements()` using balanced parenthesis tracking. Same fix applied to Python `print()`.
- **Bug C - Python `#` in strings**: Comment stripping destroyed `#` inside string literals (e.g., `color = "#FF0000"`). Fixed by reordering (triple-quotes first) and protecting single/double-quoted strings with placeholders before stripping comments.
- **Bug D - Simplistic glob matching**: `walkDirectory` converted `**/node_modules/**` to `node_modules` via string replace, failing for patterns like `**/*.min.js`. Replaced with `picomatch` for proper glob matching.

### Changed
- `semantic-edit.ts` refactored: extracted `applySemanticSplice()`, `findChunkBySymbol()`, `detectSignatureChange()` as pure functions.
- `repo-map.ts` extended: `generateRepoMap()` now builds and caches dependency graph alongside repo map. `repoMapToText()` appends architecture tier summary.
- Database schema: `chunks` table now stores `start_index`, `end_index`, `symbol_name` with migration for existing DBs.
- Test count: 464 → 473 tests across 21 test suites.

### Dependencies
- Added `picomatch` (runtime) and `@types/picomatch` (dev) for proper glob matching.

## [3.3.0] - 2026-03-13

### Added
- **Context Heartbeat**: Silently re-injects critical session state
  every ~15 tool calls to survive Claude Code's context compaction. Uses 4-layer
  state re-injection:
  - Layer 1 (Plan File): Anchored plan document via `set_plan`
  - Layer 2 (Scratchpad): Claude's progress notes via `memorize` + pinned rules
  - Layer 3 (Recent Edits): Files modified in this session
  - Layer 4 (Circuit Breaker): Active escalation alerts if in Break & Build
- **`nreki_guard action:"set_plan"`**: Anchor a master plan file (PLAN.md, schemas).
  Includes Bankruptcy Shield rejecting plans >4000 tokens to prevent context bloat.
- **`nreki_guard action:"memorize"`**: Claude writes progress notes to persistent scratchpad.
  Notes survive context compaction and are re-injected during heartbeat.
- **Top-injection pattern**: Heartbeat injects state ABOVE the tool response, keeping the
  immediate result at the bottom to respect the LLM's U-shaped attention curve.
- **Read-only filter**: Heartbeat only fires during context-gathering actions
  (read, search, map, status, definition, references, outline). Never during
  edit, undo, or filter_output to avoid distracting Claude during critical operations.
- **Restart Detection**: Heartbeat detects MCP server restarts (currentCalls < lastInjectCalls)
  and resets the injection counter to prevent permanent heartbeat death.

## [3.2.0] - 2026-03-13

### Added
- **Auto-Context Inlining**: When Claude requests a definition or reads a file, NREKI
  automatically resolves signatures of imported dependencies and injects them in the response.
  Reduces follow-up tool calls by providing "X-ray vision" in a single turn.
  - Import extraction supports ESM (named + default), CommonJS require, Python from-import,
    and Go namespace inference.
  - "Gold Filter": only injects dependencies actually used in the function body, using the
    local alias name (not the original export name) for accurate matching.
  - Security filter: signatures containing passwords, API keys, auth tokens, or encryption
    keys are automatically excluded from injection.
  - Anti-prompt-injection: JSDoc comments and NREKI stubs are stripped from signatures
    before injection, preventing malicious content from entering Claude's context.
  - Homonym disambiguation: BM25 searches combine symbol name + import path hint to find
    the correct signature even when multiple files export the same name.
  - 150ms hard timeout prevents event loop blocking on large codebases.
  - `auto_context: false` parameter available on both `nreki_navigate` and `nreki_code` to disable.
  - Session report tracks `autoContextInjections` count.
- **Go import support**: Auto-Context infers exported symbols from Go namespace usage patterns
  (e.g., `utils.HashPassword()` resolves to `HashPassword` in the `utils` package).
- **Preloaded content in compressFileAdvanced**: Eliminates double file I/O when both
  auto-context and compression are active on the same read.

### Changed
- `CompressionLevel` type is now used explicitly instead of `as any` for level casting.
- `handleRead` reads the file exactly once and reuses the content for both auto-context
  extraction and compression.

## [3.1.3] - 2026-03-12

### Fixed
- **Path normalization in Circuit Breaker**: All file paths are now resolved to absolute + forward slashes before recording. Prevents split counters where `"src/app.ts"` and `"/abs/path/src/app.ts"` were tracked as different files, causing Pattern 4 to never trigger.
- **Ghost data after file deletion**: `db.save()` is now called after the watcher's `unlink` event, ensuring deleted files don't reappear from disk on next session.
- **Plaintext fallback for unsupported languages**: Files with unsupported extensions (.rs, .java, .cpp, etc.) are now indexed as single plaintext chunks. BM25 keyword search works on all file types as documented in the README. AST features (validation, structural compression, semantic edit) still require TS/JS/Python/Go.

## [3.1.2] - 2026-03-12

### Fixed
- **Duplicate JSDoc on softReset**: Removed stale v3.0 comment that contradicted actual behavior.
- **Inflated grepEstimate**: Replaced arbitrary `× 3` multiplier with per-unique-file estimation. Added "(estimated)" to savings output.
- **@xenova/transformers moved to optionalDependencies**: `npm install` no longer downloads ~200MB of ONNX runtime for Lite mode users. Pro mode users can install it separately with `npm install @xenova/transformers`.

## [3.1.1] - 2026-03-12

### Fixed
- **Circuit breaker `redirectsIssued`**: No longer counts Level 3 hard stops as redirects.
- **Circuit breaker `softReset` amnesia total**: Purges all history entries for the tripped file, giving Claude 3 clean attempts with the new strategy instead of 1.
- **Breaker payloads instruct `compress:false`**: Level 1 and Level 2 redirects now tell Claude to read uncompressed code so it can understand the logic before rewriting.
- **Smart rebase for Python/Go**: Auto-indentation now strips Claude's indent and rebases to the target context, fixing IndentationError in Python and tab corruption in Go.
- **CRLF support**: Line start detection skips `\r` on Windows files.
- **Cross-platform byte indices**: Verifies tree-sitter byte offsets against actual content, falls back to indexOf if they differ across platforms.

### Added
- **Behavioral Advisor (PreToolUseHook)**: Connected to `handleRead` - when Claude reads a file raw (compress:false), it gets a suggestion showing how many tokens it wasted and the exact command to compress next time.
- **Danger Zones in status**: `nreki_guard action:"status"` now shows the 5 heaviest unread files with estimated token counts. Files already read (raw or compressed) are filtered out dynamically.
- **CLI `--help` and `--version`**: Standard CLI hygiene. Version sourced from single `VERSION` constant.
- **Telemetry via social sharing**: Session report footer invites users to share their receipt on GitHub Discussions.
- **E2E breaker test**: Full integration test simulating 3 failures → Level 1 redirect → grace period → recovery with insert_after.
- **5 topological edit tests**: insert_after, insert_before, auto-indent nested, syntax rejection, last-symbol edge case.

### Removed
- `evaluateGrepOperation` and `countFiles` from PreToolUseHook (unreachable via MCP).
- `src/schemas.ts` (dead v2 code, zero imports).
- All "BOMBA" comments replaced with professional descriptions.

### Changed
- CLAUDE.md point 3 now includes quantitative advice (5,000 tokens vs 1,200 tokens).
- `RouterDependencies.hook` is optional for backward compatibility.
- `engine.markFileRead()` called in both compress and raw read branches.

## [3.1.0] - 2026-03-11

### Added
- **Creative Circuit Breaker ("Break & Build")**: 3-level escalation system that redirects Claude with increasingly specific strategies instead of just blocking. Level 1: rewrite from scratch. Level 2: decompose into helpers. Level 3: hard stop, ask the human.
- **`nreki_guard action:"reset"`**: Escape hatch for humans to clear the circuit breaker and let Claude retry with a new approach.
- **`npx nreki init`**: CLI subcommand that generates a `CLAUDE.md` file with collaborative-tone instructions for Claude Code to prefer NREKI tools.
- **Redirect statistics**: Session report now tracks `redirectsIssued` and `redirectsSuccessful` to measure creative breaker effectiveness.

### Performance
- **Batch SQL queries**: `searchHybrid`, `searchKeywordOnly`, and `searchVector` now use `WHERE id IN (...)` batch queries instead of N+1 individual queries per chunk ID.
- **BM25 TF precompute**: Term frequencies are precomputed at index time for O(1) lookup during search, replacing O(n) `filter()` scans.

### Changed
- Circuit breaker `ToolCallRecord` now includes `symbolName` for contextual redirect payloads.
- Circuit breaker `trip()` now escalates `escalationLevel` (0→3) instead of just setting a boolean.
- `softReset()` preserves escalation level across retries, enabling progressive escalation.
- All version strings aligned to 3.1.0.

### Tests
- 438 tests (was 423). Added 15 new tests for escalation levels, redirect payloads, symbolName tracking, and soft/hard reset behavior.

---

## [3.0.3] - 2026-03-11

### Fixed
- **CI macOS/Windows**: `safePath` now calls `realpathSync` on the workspace root as well as the resolved path, fixing false-positive "Symlink escape blocked" errors on macOS where `/tmp` is a symlink to `/private/tmp`. All 423 tests pass on all platforms.

---

## [3.0.2] - 2026-03-10

### Headline
docs: fix README Quick Start syntax, update test count to 423, update keywords, add security documentation.

### Fixed
- **README Quick Start**: Replaced v2 `options:{}` syntax with v3 flat params (`text:`, `symbol:`, `new_code:`, `output:`).
- **README Quick Start**: Replaced `target:` with correct param names (`query:`, `symbol:`).
- **README**: Renamed `terminal` → `filter_output` in nreki_code actions table, comparison table, architecture diagram, and Quick Start.
- **README**: Updated test count from 361 → 423 in title, badges, stress test section, and real-world validation.
- **README**: Updated test suites from 14 → 16.

### Added
- **README Security section**: Documented symlink resolution, sensitive file blocklist, pin sanitization, and file-level mutex.

### Changed
- **package.json**: Updated keywords to reflect v3 security focus (`code-safety`, `ast-validation`, `circuit-breaker`, `defensive-coding`, `ai-safety`, `surgical-edit`).
- **package.json**: Set author to `Ruso-0 (https://github.com/Ruso-0)`.
- **package.json**: Version bumped to 3.0.2.

---

## [3.0.0] - 2026-03-10

### Headline
NREKI v3.0 - Architecture overhaul. 16 tools collapsed to 3 routers. Invisible middleware. Lite/Pro mode. 81% reduction in tool definition overhead.

### BREAKING CHANGES
- **16 tools → 3 router tools**: All MCP tool names have changed. LLMs must use the new `nreki_navigate`, `nreki_code`, `nreki_guard` tool names with `action` parameters.
- **`nreki_validate` removed from MCP**: Now runs automatically as invisible middleware inside `nreki_code action:"edit"`. No manual calls needed.
- **`nreki_circuit_breaker` removed from MCP**: Now runs as passive middleware monitoring all tool calls. Auto-resets after 60s inactivity or when a different action is called.
- **`nreki_audit` removed from MCP**: Moved to CLI only. Use `npx @ruso-0/nreki --audit`.

### Added - Router Pattern
- **`nreki_navigate`** - Unified navigation tool replacing `nreki_search`, `nreki_def`, `nreki_refs`, `nreki_outline`, `nreki_map`. Actions: `search`, `definition`, `references`, `outline`, `map`.
- **`nreki_code`** - Unified code tool replacing `nreki_read`, `nreki_compress`, `nreki_semantic_edit`, `nreki_undo`, `nreki_terminal`. Actions: `read`, `compress`, `edit`, `undo`, `terminal` (renamed to `filter_output` in v3.0.2).
- **`nreki_guard`** - Unified safety tool replacing `nreki_pin`, `nreki_status`, `nreki_session_report`. Actions: `pin`, `unpin`, `status`, `report`.
- `src/router.ts` - Central dispatcher mapping `{tool, action}` to handler functions (~700 lines).

### Added - Invisible Middleware
- `src/middleware/validator.ts` - AST validation wrapper. Validates code via tree-sitter before disk writes inside `nreki_code action:"edit"`.
- `src/middleware/circuit-breaker.ts` - Passive circuit breaker. Wraps all handlers, records tool call results, trips on destructive patterns, auto-resets on action diversity or 60s inactivity.

### Added - Lite / Pro Mode
- **Lite mode (default)**: Instant startup (~100ms). BM25 keyword-only search. No ONNX model dependency.
- **Pro mode (`--enable-embeddings`)**: Hybrid semantic + BM25 search with RRF fusion. Requires ONNX Runtime for jina-v2-small embeddings.
- `searchKeywordOnly()` method added to `NREKIDB` for Lite mode BM25 search.
- Engine methods (`indexFile`, `indexDirectory`, `search`, `getRepoMap`) now branch based on `enableEmbeddings` config.

### Changed
- **`src/index.ts`**: Rewritten from ~1,479 lines (16 tool registrations) to ~180 lines (3 router registrations).
- **Tool definition overhead**: ~3,520 tokens → ~660 tokens (81% reduction).
- **Test count**: 305 → 361 tests across 14 test suites.
- **`package.json`**: Version bumped to 3.0.0. Description updated.
- **`README.md`**: Complete rewrite for v3.0 architecture.

### Added - Tests
- `tests/router.test.ts` - 30 tests for router dispatch correctness across all 14 `{tool, action}` pairs.
- `tests/middleware.test.ts` - 13 tests for validator and circuit breaker middleware behavior.
- `tests/backward-compat.test.ts` - 13 tests verifying all 16 original tool behaviors work through the new 3-tool API.

---

## [2.1.2] - 2026-03-10

### Headline
NREKI v2.1.2 - Lazy ONNX loading fixes MCP handshake timeout for real-world users.

### Fixed
- **CRITICAL - MCP handshake timeout**: `engine.initialize()` was eagerly loading the ONNX embedding model (~5-10s) during startup, blocking ALL tool calls until the model was ready. Real users connecting via Claude Code would experience timeouts or slow first responses. Split initialization into two phases:
  - **Fast path** (`initialize()`): SQLite + Tree-sitter only (~100ms). Used by 12/16 tools.
  - **Embedder path** (`initializeEmbedder()`): Adds ONNX model load. Used only by `nreki_search`, `nreki_map`, and indexing operations.
- **`nreki_def` first-call latency**: Was 465ms because it waited for the embedder to load (which it doesn't use). Now completes in ~50ms on first call.
- Removed background `engine.initialize()` from `main()` - tools now self-initialize at the correct level when first called.

### Changed
- **package.json**: Version bumped to 2.1.2.

---

## [2.1.1] - 2026-03-10

### Headline
NREKI v2.1.1 - Final audit fixes, nreki_undo, 16 tools, 305 tests.

### Added - New Tool
- **`nreki_undo`** - Undo the last `nreki_semantic_edit` on a file. Auto-restores from backup with one-shot semantics (backup is consumed after restore).

### Added - New Module
- `src/undo.ts` - Backup/restore engine using base64url-encoded file paths. Stores pre-edit snapshots in `.nreki/backups/`.
- `src/utils/read-source.ts` - Shared BOM-safe file reader. Strips U+FEFF byte order marks from Windows-created source files.

### Security
- **FIX 2 - XML injection prevention**: Pin content is now escaped (`&`, `<`, `>`, `"`, `'`) before storage to prevent prompt injection via pinned rules.

### Fixed
- **FIX 1 - BOM stripping**: All source file readers now use `readSource()` to strip U+FEFF BOM, fixing parse failures on Windows-created files.
- **FIX 3 - Code tokenizer**: Rewritten to correctly handle `$scope`, `__proto__`, `_privateVar`, and other edge-case identifiers with `$`/`_` prefixes.
- **FIX 4 - Fast dot product**: Replaced cosine similarity with direct dot product for L2-normalized vectors. Removes sqrt/division overhead; mathematically equivalent for unit vectors.
- **FIX 6 - Pin order**: Pinned rules now appear AFTER repo map text (was before). Preserves Anthropic prompt cache hits since the static map stays at the start of context.
- **FIX 7 - Circuit breaker normalization**: `hashError()` now normalizes ISO timestamps and improved memory address normalization. Added 5-minute TTL eviction to prevent stale errors from tripping the breaker.
- **FIX 8 - ASCII receipt**: Replaced all Unicode box-drawing characters and emojis in session receipt and reports with ASCII equivalents for terminal compatibility.

### Changed
- **Tool count**: 15 -> 16 MCP tools.
- **Test count**: 282 -> 305 tests across 11 test suites.
- **nreki_map**: Pinned rules now appended after repo map (was prepended before).
- **package.json**: Version bumped to 2.1.1.

---

## [2.1.0] - 2026-03-10

### Headline
NREKI v2.1 - 15 MCP tools, 282 tests, circuit breaker, surgical edit, pin memory, session receipt.

### Added - New Tools
- **`nreki_semantic_edit`** - Surgically edit a function/class/interface by name without reading or rewriting the entire file. Finds the exact AST node, replaces only those bytes, validates syntax before saving. Saves 98% of output tokens vs full file rewrites.
- **`nreki_circuit_breaker`** - Detects infinite failure loops (same error 3+ times, same file 5+ times, write-test-fail cycles). When tripped, forces Claude to stop and ask the human for guidance. Prevents doom loops that burn through remaining context.
- **`nreki_pin`** - Pin important rules Claude should never forget. Pinned items are injected into every `nreki_map` response, keeping project conventions permanently in Claude's attention window. Max 10 pins, 200 chars each, persisted to disk.

### Added - New Modules
- `src/semantic-edit.ts` - Zero-read surgical AST patching. Symbol name lookup, byte-level splice, syntax validation before write.
- `src/circuit-breaker.ts` - Loop detection engine with sliding window analysis, consecutive failure tracking, and automatic trip/reset.
- `src/pin-memory.ts` - Persistent pinned rules with deterministic output (sorted by id) for prompt cache compatibility.

### Added - Session Receipt
- `nreki_session_report` now generates an ASCII receipt showing input tokens saved, output tokens avoided, search queries, surgical edits, syntax errors blocked, doom loops prevented, pinned rules active, estimated USD savings, and model info.

### Changed
- **Tool count**: 12 -> 15 MCP tools.
- **Test count**: 194 -> 282 tests across 11 test suites.
- **nreki_map**: Now prepends pinned rules at the top of the repo map output.
- **README**: Complete rewrite for v2.1 with comparison table, 3 unique features highlight, receipt preview, and updated architecture diagram.
- **package.json**: Version bumped to 2.1.0.

### Architecture
- **Pin memory layer**: Pinned rules are stored in `.nreki/pins.json` and prepended to every `nreki_map` response. Deterministic output (sorted by id) preserves prompt cache compatibility.
- **Circuit breaker integration**: `nreki_terminal` automatically feeds errors to the circuit breaker for proactive loop detection.

## [2.0.0] - 2026-03-10

### Headline
NREKI v2.0 - 12 MCP tools, 194 tests, cache-aware two-layer architecture.

### Added - New Tools
- **`nreki_def`** - Go-to-definition by symbol name. AST-based, 100% precise, returns full source body with signature.
- **`nreki_refs`** - Find all references to a symbol across the project. Cross-file word-boundary matching with context.
- **`nreki_outline`** - List all symbols in a file with kind, signature, export status, and line ranges. Like VS Code Outline.
- **`nreki_validate`** - AST sandbox validator. Parses code with tree-sitter before disk write. Catches missing commas, unclosed braces, invalid syntax with exact line/column and fix suggestions. Prevents the "write broken code → see error → retry" token burn loop.

### Added - New Modules
- `src/ast-navigator.ts` - AST navigation engine for nreki_def, nreki_refs, nreki_outline. Walks project files, extracts symbols, signatures, export status.
- `src/ast-sandbox.ts` - AST sandbox validator with `validateCode()` and `validateDiff()`. Recursive tree walk with `hasError` subtree pruning for large-file performance.
- `src/terminal-filter.ts` - Terminal entropy filter. Strips ANSI codes, deduplicates stack traces, extracts unique errors and affected files. 89% token reduction on error output.
- `src/repo-map.ts` - Static deterministic repo map for Anthropic prompt cache optimization. Identical output for same repo state enables $0.30/M caching vs $3.00/M input.

### Changed
- **Embeddings**: Migrated from all-MiniLM-L6-v2 (384-dim) to jina-embeddings-v2-small-en (512-dim) for 3x better code search precision.
- **BM25 tuning**: Optimized k1=1.8, b=0.35 for code (vs default k1=1.2, b=0.75 for prose).
- **RRF tuning**: k=10 for sharper rank fusion (vs k=60 default).
- **Code tokenizer**: camelCase, snake_case, PascalCase identifiers split into sub-tokens for better BM25 matching.
- **Tool count**: 6 → 12 MCP tools.
- **Test count**: 90 → 194 tests across 8 test suites.
- **README**: Complete rewrite with self-benchmark results, two-layer architecture docs, and updated comparison table.

### Architecture
- **Two-layer design**: Layer 1 (static repo map, prompt-cacheable) + Layer 2 (dynamic context, per-query).
- **Cache-friendly**: nreki_map output is deterministic - same repo state produces identical text, enabling Anthropic prompt caching.

### Performance (Self-Benchmark)
- nreki_search: 10 results in 16ms (hybrid RRF fusion)
- nreki_def: Definition lookup in 128ms across 22 files
- nreki_refs: 20 references found in 11ms
- nreki_outline: 25 symbols extracted in 7ms
- nreki_compress: 5,502 → 1,753 tokens (68% reduction, medium level)
- nreki_terminal: 11,967 → 1,276 tokens (89% reduction)
- nreki_validate: Syntax error detection with line/column in <1ms
- nreki_map: 22 files mapped, 4,677 tokens, 169ms

## [1.2.0] - 2026-03-10

### Security
- **Path traversal protection**: All file operations now validate paths stay within workspace root (`safePath`)
- **Input validation**: All tool inputs validated with Zod schemas before processing
- **File size limits**: Files > 500KB and binary/minified files are automatically skipped

### Fixed
- **WASM memory leaks**: Tree-sitter parse trees now guaranteed cleanup via `safeParse` try/finally wrapper
- **Event loop blocking**: Large indexing operations now yield every 100 files via `setImmediate`
- **Aggressive compression stubs**: Functions now show line count, key references, and expand commands instead of empty bodies
- **Search tokenization**: Code identifiers (camelCase, snake_case, PascalCase) are now split into sub-tokens for better matching
- **Vector search accuracy**: Cosine similarity now uses proper norm computation instead of raw dot product
- **RRF scoring**: Verified correct rank-based fusion (was already using positions, not scores)

### Added
- `src/utils/path-jail.ts` - Path traversal protection
- `src/utils/safe-parse.ts` - WASM memory-safe parsing
- `src/utils/file-filter.ts` - File size and extension filtering
- `src/utils/code-tokenizer.ts` - Code-aware identifier tokenization
- `src/schemas.ts` - Zod validation schemas for all tools
- `.github/workflows/ci.yml` - CI/CD with matrix testing (3 OSes × 3 Node versions)
- `CONTRIBUTING.md` - Contributor guide
- `CHANGELOG.md` - This file
- `.github/ISSUE_TEMPLATE/bug_report.md`
- `.github/ISSUE_TEMPLATE/feature_request.md`
- Comprehensive test suite for all new utilities

### Performance
- Pre-computed vector norms at index time (avoids recalculation during search)
- Proper cosine similarity with normalized vectors

## [1.1.1] - 2026-03-09

### Initial Release
- MCP server with 6 tools: nreki_search, nreki_audit, nreki_compress, nreki_status, nreki_session_report, nreki_read
- Hybrid RRF search (BM25 + vector similarity)
- Three-tier classic compression + LLMLingua-2-inspired advanced compression
- Real-time file watching with chokidar
- Token consumption monitoring and burn rate prediction
- Pre-tool-use interception hook
