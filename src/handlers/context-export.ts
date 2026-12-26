import fs from "node:fs";
import path from "node:path";
import type { ContextDependencies } from "../router.js";
import { focusExcerpts } from "../focus-excerpts.js";
import { MAX_FILE_SIZE } from "../utils/file-filter.js";
import { parseNavigationSource } from "../utils/navigation-parse-cache.js";
import { safePath } from "../utils/path-jail.js";
import { readAdmittedBytes } from "../utils/safe-read.js";
import { estimateTokens } from "../utils/token-estimator.js";

// A missing index entry must not turn a general context query into a scan of large exports.
const maxAutoReadBytes = 2 * 1024 * 1024;
const cExtension = /\.(?:c|h|cc|cpp|cxx|hh|hpp|hxx)$/i;

/** Only after an index miss, inspect one explicitly named, ordinary project source. */
export async function namedExportContext(task: string, scopePath: string | undefined, names: ReadonlySet<string>,
    inScope: (file: string) => boolean, budget: number, deps: ContextDependencies): Promise<string | null> {
    const paths = scopePath && cExtension.test(scopePath) ? [scopePath] : [...new Set(
        Array.from(task.matchAll(/(?:^|[\s(`"'])([\w./\\-]+\.(?:cpp|cxx|cc|hpp|hxx|hh|c|h))(?=$|[\s)`"',;:!?]|\.(?:\s|$))/gi), m => m[1]),
    )];
    if (paths.length !== 1 || paths[0].length > 300) return null;
    const root = deps.engine.getProjectRoot();
    let file: string, stat: fs.Stats | undefined;
    try {
        file = safePath(root, paths[0]);
        if (!inScope(file) || !deps.engine.allowsNamedSource(file)) return null;
        stat = fs.lstatSync(file, { throwIfNoEntry: false });
    } catch { return null; }
    if (!stat?.isFile() || stat.size <= MAX_FILE_SIZE) return null;
    const rel = path.relative(root, file).split(path.sep).join("/");
    const arg = JSON.stringify(rel);
    const route = `nreki_navigate action:"outline" include_raw:false for names; nreki_code action:"compress" with focus and search_text for source excerpts.`;
    const named = `context: ${rel} exceeds the index size limit. Use path:${arg} with ${route}`;
    const hint = estimateTokens(named) <= budget ? named : `context: the named source exceeds the index size limit. Use its path with ${route}`;
    // Prefer quoted code over a numeric token. Multiple candidates require an explicit lookup.
    const quoted = Array.from(task.matchAll(/`([^`\r\n]{1,200})`/g), m => m[1])
        .filter(s => !cExtension.test(s));
    const numbers = Array.from(task.matchAll(/(?<![\w.+-])(?:0x[\da-f]+|\d+)(?![\w+-]|\.\d)/gi), m => m[0]);
    if (stat.size > maxAutoReadBytes || !names.size || !(quoted.length || numbers.length)) return hint;
    const read = await readAdmittedBytes(root, file, undefined, maxAutoReadBytes);
    if (!("bytes" in read)) return null;
    const source = read.bytes.toString("utf8").replace(/^\uFEFF/, "");
    const parsed = await parseNavigationSource(deps.engine.getParser(), file, source);
    const targets = parsed.chunks.filter(chunk => names.has(chunk.symbolName));
    if (targets.length !== 1) return hint;
    const interior = quoted.filter(s => s !== targets[0].symbolName);
    const needles = [...new Set(interior.length ? interior : numbers)];
    if (needles.length !== 1) return hint;
    const excerpt = focusExcerpts(new Set(targets), needles[0], path.extname(file).toLowerCase(),
        interior.length ? "text" : "c-number");
    if (!excerpt.delivered.length) return hint;
    const coverage = parsed.truncated ? " (parser limit reached)" : "";
    const text = `context: ${rel}, source excerpts for ${JSON.stringify(needles[0])}${coverage}\n${excerpt.text}`;
    if (estimateTokens(text) + 30 > budget) return hint;
    const receipt = deps.sessionOutput?.remember(excerpt.delivered.map(range => ({ ...range, file })));
    return receipt ? `${text}\nRead receipt: ${receipt}` : text;
}
