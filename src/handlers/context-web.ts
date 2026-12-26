import path from "node:path";
import type { ChunkRecord } from "../database.js";
import type { NrekiEngine } from "../engine.js";
import { escapeRegExp } from "../utils/imports.js";

const FILE_SUFFIX = /^\.(?:[cm]?[jt]sx?|css|scss|less|html?|json|md|py|go|kts?|java|cpp|cc|cxx|hpp|hh|hxx|c|h|wasm|sql|db|ya?ml|toml|lock|vue|svelte|svg|png|jpe?g|webp|mp4)$/i;
const SIGILED = /(?<![\w$./\\#-])([.#][A-Za-z_-][\w-]*(?:[.#][A-Za-z_-][\w-]*)*)(?![\w/\\-])/g;
const QUOTED_SELECTOR = /^[.#][\w-]+(?:[.#][\w-]+|\s+(?:[>+~]\s*)?[.#][\w-]+)*$/;

/** Keep selector spelling and mask its span before extracting identifiers and path hints. */
export function webMentions(task: string): { selectors: string[]; rest: string } {
    const selectors = new Set<string>();
    const take = (selector: string): string => {
        if (FILE_SUFFIX.test(selector)) return selector;
        selectors.add(selector);
        return " ";
    };
    const rest = task.replace(/`[^`\n]+`/g, quoted => {
        const text = quoted.slice(1, -1);
        return QUOTED_SELECTOR.test(text) || /^[A-Za-z_][\w]*-[\w-]+$/.test(text) ? take(text) : quoted;
    }).replace(SIGILED, take);
    return { selectors: [...selectors], rest };
}

interface CssRule {
    id: number;
    file: string;
    header: string;
    tokens: string[];
    raw: string;
}

/** The index already contains a separate chunk for every rule within a media statement. */
export function indexedCssRules(engine: NrekiEngine, inScope: (file: string) => boolean): CssRule[] {
    const rules: CssRule[] = [];
    const cache = engine.fgCache;
    if (!cache) return rules;
    for (let i = 0; i < cache.size; i++) {
        const file = cache.paths[i];
        if (!/\.css$/i.test(file) || !cache.symbols[i] || !inScope(file)) continue;
        const raw = cache.rawCodes[i];
        const open = raw.indexOf("{");
        if (open < 0) continue;
        const header = raw.slice(0, open).replace(/\/\*[\s\S]*?\*\/|\[[^\]]*\]|"[^"]*"|'[^']*'/g, " ").trim();
        const tokens = header.match(/[.#][A-Za-z_-][\w-]*/g) ?? [];
        if (!header.startsWith("@") && tokens.length > 0) {
            rules.push({ id: cache.chunkIds[i], file, header, tokens, raw });
        }
    }
    return rules;
}

export async function resolveWebSelectorDefs(
    engine: NrekiEngine, selector: string, inScope: (file: string) => boolean,
    order: (a: ChunkRecord, b: ChunkRecord) => number, rules: () => CssRule[],
): Promise<ChunkRecord[]> {
    const sigil = /^[.#]/.test(selector);
    const bare = sigil ? selector.slice(1) : selector;
    // This lookup also ensures the index and its in-memory rule cache are ready.
    const exact = await engine.getChunksBySymbolExact(bare, true);
    const anchors = exact.filter(c => /\.html?$/i.test(c.path) && !selector.startsWith(".") && inScope(c.path));
    const needles = sigil ? [selector] : ["." + bare, "#" + bare];
    const matches = needles.map(n => new RegExp(escapeRegExp(n).replace(/\s+/g, "\\s+") + "(?![\\w-])"));
    const ranked = rules().filter(r => matches.some(m => m.test(r.header)))
        .sort((a, b) => Number(needles.includes(b.header)) - Number(needles.includes(a.header)) ||
            a.file.localeCompare(b.file) || a.id - b.id);
    const css = ranked.length ? engine.getChunksByIds(ranked.slice(0, 4).map(r => r.id)) : [];
    return [...css, ...anchors.sort(order)].slice(0, 4);
}

const pathKey = (p: string): string => process.platform === "win32" ? path.normalize(p).toLowerCase() : path.normalize(p);

/** HTML syntax nodes distinguish real attributes from comments, scripts, and data-* attributes. */
async function pageStyles(
    engine: NrekiEngine,
    root: string,
    file: string,
    source: string,
    pickedLines?: ReadonlyArray<{ startLine: number; endLine: number }>,
) {
    const page = new URL(path.relative(root, file).split(path.sep).map(encodeURIComponent).join("/"), "https://nreki.invalid/");
    return engine.getParser?.().parseRaw(file, source, tree => {
        const groups: string[][] = [];
        const hrefs: string[] = [];
        let sawStylesheetLink = false;
        let sawModuleScript = false;
        let base: URL | undefined;
        const tags = tree.rootNode.descendantsOfType(["start_tag", "self_closing_tag"]);
        const mains = tags.filter(t => t.firstNamedChild?.text.toLowerCase() === "main").flatMap(t => t.parent ?? []);
        const hitOutsideMain = mains.length > 0 && pickedLines !== undefined && pickedLines.some(r =>
            !mains.some(m => r.startLine >= m.startPosition.row + 1 && r.endLine <= m.endPosition.row + 1));
        for (const tag of tags) {
            const name = tag.firstNamedChild?.text.toLowerCase();
            const attrs = new Map<string, string>();
            for (const attr of tag.namedChildren) {
                if (attr.type !== "attribute") continue;
                const key = attr.firstNamedChild?.text.toLowerCase();
                if (!key || attrs.has(key)) continue;
                attrs.set(key, (attr.namedChild(1)?.text ?? "").replace(/^["']|["']$/g, ""));
            }
            const href = attrs.get("href");
            if (href && name === "base" && !base) {
                try { base = new URL(href, page); } catch { /* malformed base */ }
            }
            if (href && name === "link" && attrs.get("rel")?.toLowerCase().split(/\s+/).includes("stylesheet")) {
                sawStylesheetLink = true;
                hrefs.push(href);
            }
            if (name === "script" && attrs.get("type")?.toLowerCase() === "module" && attrs.get("src")) {
                sawModuleScript = true;
            }
            if (mains.length && !hitOutsideMain && !mains.some(m => tag.startIndex >= m.startIndex && tag.endIndex <= m.endIndex)) continue;
            const tokens = (attrs.get("class") ?? "").split(/\s+/).filter(Boolean).map(c => "." + c);
            const id = attrs.get("id");
            if (id) tokens.push("#" + id);
            if (tokens.length) groups.push(tokens);
        }
        const linked = new Set<string>();
        for (const href of hrefs) {
            try {
                const url = new URL(href, base ?? page);
                if (url.origin !== page.origin || /^(?:[\w+.-]+:|\/\/)/.test(href.trim())) continue;
                const local = path.resolve(root, "." + decodeURIComponent(url.pathname));
                linked.add(pathKey(local));
            } catch { /* malformed URL or percent encoding */ }
        }
        return { linked, groups, authoritativeLinks: sawStylesheetLink || !sawModuleScript };
    });
}

function expandTransitiveCssImports(
    root: string,
    initialSheets: Iterable<string, void, void>,
    readFile: (file: string) => string | null,
): Map<string, string> {
    const resolvedByKey = new Map<string, string>();
    const queue: string[] = [];
    for (const key of initialSheets) {
        resolvedByKey.set(key, key);
        queue.push(key);
    }
    for (let current = queue.shift(); current !== undefined; current = queue.shift()) {
        const cssText = readFile(current);
        if (!cssText) continue;
        const masked = cssText.replace(/\/\*[\s\S]*?\*\//g, " ");
        const importRe = /@import\s+(?:url\(\s*(?:"([^"]+)"|'([^']+)'|([^)\s"']+))\s*\)|"([^"]+)"|'([^']+)')/gi;
        let m: RegExpExecArray | null;
        while ((m = importRe.exec(masked)) !== null) {
            const raw = (m[1] ?? m[2] ?? m[3] ?? m[4] ?? m[5] ?? "").trim().replace(/[?#].*$/, "");
            if (!raw || /^(?:[\w+.-]+:|\/\/)/.test(raw)) continue;
            const nextAbs = raw.startsWith("/")
                ? path.resolve(root, "." + raw)
                : path.resolve(path.dirname(current), raw);
            const nextKey = pathKey(nextAbs);
            if (!resolvedByKey.has(nextKey)) {
                resolvedByKey.set(nextKey, nextAbs);
                queue.push(nextAbs);
            }
        }
    }
    return resolvedByKey;
}

/** Restrict HTML evidence to its own sheets, and follow overrides inside actual media rules. */
export async function linkedStylesheetRules(
    engine: NrekiEngine, root: string, picked: ReadonlyArray<{ chunk: ChunkRecord }>,
    rules: () => CssRule[], readFile: (file: string) => string | null, taskWords: ReadonlySet<string>,
): Promise<{ rules: ChunkRecord[]; isLinked: ((file: string) => boolean) | undefined }> {
    if (!picked.some(p => /\.(?:html?|css)$/i.test(p.chunk.path))) return { rules: [], isLinked: undefined };
    const pages = new Map<string, Set<string>>();
    const siblings = new Map<string, Set<string>>();
    let readPage = false;
    const htmlFiles = new Set(picked.map(p => p.chunk.path).filter(f => /\.html?$/i.test(f)));
    const cssHits = [...new Set(picked.map(p => p.chunk.path).filter(f => /\.css$/i.test(f)))];
    // A page-specific sheet may be the only page evidence returned by search.
    // Follow its link back to HTML, skipping styles shared by many pages.
    const cache = engine.fgCache;
    const pageChunks = new Map<string, number>();
    for (const sheet of cssHits) {
        const basename = path.basename(sheet);
        const owners = new Map<string, number>();
        for (let i = 0; cache && i < cache.size; i++) {
            if (!/\.html?$/i.test(cache.paths[i]) || !cache.rawCodes[i].includes(basename) || !/<link\b/i.test(cache.rawCodes[i])) continue;
            owners.set(cache.paths[i], cache.chunkIds[i]);
            if (owners.size > 2) break;
        }
        if (owners.size <= 2) for (const [file, id] of owners) pageChunks.set(file, id);
    }
    const addHtml: number[] = [];
    for (const file of new Set([...htmlFiles, ...pageChunks.keys()])) {
        const source = readFile(file);
        const pickedInFile = picked
            .filter(p => p.chunk.path === file)
            .map(p => ({ startLine: p.chunk.start_line, endLine: p.chunk.end_line }));
        const page = source && await pageStyles(engine, root, file, source, pickedInFile);
        if (!page) continue;
        // Expand transitive `@import` stylesheets from the page's direct `<link rel="stylesheet">` targets.
        const expandedLinked = expandTransitiveCssImports(root, page.linked, readFile);
        if (!htmlFiles.has(file)) {
            if (!cssHits.some(f => expandedLinked.has(pathKey(f)))) continue;
            const chunk = pageChunks.get(file);
            if (chunk !== undefined) addHtml.push(chunk);
        }
        if (page.authoritativeLinks) readPage = true;
        for (const css of expandedLinked.keys()) {
            const tokens = pages.get(css) ?? new Set<string>();
            for (const group of page.groups) {
                for (const t of group) {
                    tokens.add(t);
                    const key = css + "\0" + t;
                    const related = siblings.get(key) ?? new Set<string>();
                    for (const other of group) related.add(other);
                    siblings.set(key, related);
                }
            }
            pages.set(css, tokens);
        }
    }
    const isLinked = readPage ? (file: string) => pages.has(pathKey(file)) : undefined;
    const allRules = rules();
    const overrides = new Map<string, Set<string>>();
    for (const { chunk } of picked) {
        if (!/\.css$/i.test(chunk.path) || (isLinked && !isLinked(chunk.path))) continue;
        for (const r of allRules) {
            if (r.file !== chunk.path || !chunk.raw_code.includes(r.raw)) continue;
            for (const t of r.tokens) {
                const sources = overrides.get(t) ?? new Set<string>();
                sources.add(r.file);
                overrides.set(t, sources);
            }
        }
    }
    const scored: Array<{ rule: CssRule; score: number }> = [];
    for (const rule of allRules) {
        const sheet = pathKey(rule.file);
        const pageTokens = pages.get(sheet);
        if (readPage && !pageTokens) continue;
        let score = 0;
        for (const t of rule.tokens) {
            const sources = overrides.get(t);
            if (sources && [...sources].some(f => f !== rule.file)) score = Math.max(score, 10);
            if (!pageTokens?.has(t)) continue;
            let relevance = 2;
            if (/(?:display\s*:\s*(?:grid|flex)|grid-template-columns)/i.test(rule.raw)) relevance += 4;
            if (/(?:layout|grid|columns|split|card|hero|panel|form|verify)/i.test(t)) relevance += 3;
            const selectorParts = t.slice(1).toLowerCase().split(/[-_]+/).filter(Boolean);
            const matchedParts = selectorParts.filter(p => taskWords.has(p)).length;
            if (matchedParts > 0) relevance += 3 + Math.min(3, (matchedParts - 1) * 2);
            if ((taskWords.has("columns") || taskWords.has("column")) && /grid-template-columns\s*:/.test(rule.raw)) relevance += 6;
            if ([...(siblings.get(sheet + "\0" + t) ?? [])].some(s => overrides.get(s)?.has(rule.file) === false)) relevance += 5;
            score = Math.max(score, relevance);
        }
        if (score >= 5 && rule.raw.split("\n").length <= 80) scored.push({ rule, score });
    }
    scored.sort((a, b) => b.score - a.score || a.rule.file.localeCompare(b.rule.file) || a.rule.id - b.rule.id);
    const ids = scored.slice(0, 5).map(item => item.rule.id);
    return { rules: engine.getChunksByIds?.([...ids, ...addHtml.slice(0, 1)]) ?? [], isLinked };
}
