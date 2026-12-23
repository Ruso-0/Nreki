import { estimateTokens } from "../utils/token-estimator.js";

const TEST = /(?:^|\/)(?:tests?|__tests__|testdata|fixtures|e2e|spec|__snapshots__)\/|[._-](?:test|spec|tests)\.|(?:^|\/)test_|_test\./i;
const PROSE = /\.(?:mdx?|markdown|txt|rst|adoc)$/i;
const ROW_TOKENS = 130, NAME_TOKENS = 600, WORD_FILES = 400;
type Row = { path: string; spans: [number, number][] };
type Place = { file: string; rel: string; first: number; last: number };
type Candidates = {
    ranked: Row[];
    extra: string[];
    docs: string[];
    /** Files asked for by name: first in the list. */
    requested: string[];
    /** The files of a term that very few hold: always named, each at its own place in the order. */
    few: string[];
    shown: string[];
    /** Distinct eligible files outside the code, before the word and document limits. */
    total: number;
};

/** What a path says by itself: how much its words count, and whether it is code to propose, not a test or a document. */
export type PathTraits = { prior: number; code: boolean };
type Score = { path: string; score: number };
const byScore = (a: Score, b: Score) => b.score - a.score || (a.path === b.path ? 0 : a.path < b.path ? -1 : 1);

/** Keep the worst retained file at the root, including the lexical tie-break. */
function retain(heap: Score[], item: Score): void {
    if (heap.length < WORD_FILES) {
        let i = heap.length;
        while (i) {
            const parent = (i - 1) >>> 1;
            if (byScore(item, heap[parent]) <= 0) break;
            heap[i] = heap[parent];
            i = parent;
        }
        heap[i] = item;
    } else if (byScore(item, heap[0]) < 0) {
        let i = 0;
        while (2 * i + 1 < heap.length) {
            let child = 2 * i + 1;
            if (child + 1 < heap.length && byScore(heap[child + 1], heap[child]) > 0) child++;
            if (byScore(item, heap[child]) >= 0) break;
            heap[i] = heap[child];
            i = child;
        }
        heap[i] = item;
    }
}

function words(issues: Map<string, number>[], prior: (file: string) => number): Map<string, number> {
    if (issues.length === 1) return issues[0];
    const combined = new Map<string, number>();
    for (const issue of issues) {
        let best = 0;
        for (const [file, score] of issue) best = Math.max(best, score * prior(file));
        if (best) for (const [file, score] of issue) {
            // The same path has the same prior across issues. Apply it once at selection.
            combined.set(file, Math.max(combined.get(file) ?? 0, score / best));
        }
    }
    return combined;
}

/** Every path comes in absolute and goes out relative to the project. */
export function orderContextList({ ranked, chosen, requested, few, textScores, issues, relative, allowed, prior, traits }: {
    ranked: Place[]; chosen: Place[]; requested: string[]; few: string[];
    textScores: Map<string, number>; issues: Map<string, number>[];
    relative: (file: string) => string; allowed: (file: string) => boolean; prior: (file: string) => number;
    /** Kept between requests: a project has thousands of paths and they do not change. */
    traits: Map<string, PathTraits>;
}): Candidates {
    const taken = new Set<string>();
    const name = (file: string) => {
        taken.add(file);
        return relative(file);
    };
    const shown = new Set(chosen.map(e => name(e.file)));
    const asked = new Set(requested.map(name)), must = new Set([...asked, ...few.map(name)]);
    const places = new Map<string, Row | null>();
    const ordered: Row[] = [], docs: string[] = [];
    let tests = 0;
    // A rare literal takes a test slot unless already requested or shown. Never drop the literal itself.
    const admit = (file: string) => asked.has(file) || shown.has(file) || !TEST.test(file) || ++tests <= 3 || must.has(file);
    const add = (file: string): Row => {
        const known = places.get(file);
        if (known) return known;
        const row: Row = { path: file, spans: [] };
        places.set(file, row);
        if (admit(file)) ordered.push(row);
        return row;
    };
    for (const file of asked) add(file);
    for (const e of ranked) {
        // A common term ranks thousands of excerpts of the same files.
        let row = places.get(e.rel);
        if (row === undefined) {
            taken.add(e.file);
            if (PROSE.test(e.rel) && !must.has(e.rel)) places.set(e.rel, row = null);
            else row = add(e.rel);
        }
        if (row === null || row.spans.length === 3) continue;
        if (shown.has(e.rel) && chosen.some(o => o.rel === e.rel && o.first <= e.first && o.last >= e.last)) continue;
        const { spans } = row;
        if (!spans.some(([a, b]) => (a <= e.first && b >= e.last) || (e.first <= a && e.last >= b))) {
            spans.push([e.first, e.last]);
        }
    }
    const text = Array.from(textScores, ([file, score]) => ({ path: name(file), score }));
    for (const { path } of text.sort(byScore)) if (!PROSE.test(path)) add(path);
    // Too common in its own file to be ranked: still one of the few files that hold the term.
    for (const file of must) add(file);
    for (const { path } of text.sort((a, b) => b.score - a.score || a.path.length - b.path.length || byScore(a, b))) {
        if (PROSE.test(path) && !must.has(path) && !shown.has(path) && admit(path)) docs.push(path);
    }
    let total = docs.length + ordered.filter(row => !shown.has(row.path)).length;
    const heap: Score[] = [];
    const about = (file: string) => {
        let known = traits.get(file);
        if (!known) {
            const rel = relative(file);
            traits.set(file, known = { prior: prior(file), code: !TEST.test(rel) && !PROSE.test(rel) });
        }
        return known;
    };
    for (const [file, best] of words(issues, file => about(file).prior)) {
        const known = about(file), score = best * known.prior;
        if (!known.code || taken.has(file)) continue;
        total++;
        // A tie can still win by path.
        if (heap.length === WORD_FILES && score < heap[0].score) continue;
        if (allowed(file)) retain(heap, { path: relative(file), score });
        else total--;
    }
    return {
        ranked: ordered, extra: heap.sort(byScore).map(e => e.path), docs, requested: [...asked],
        few: [...must].filter(f => !asked.has(f) && !shown.has(f)), shown: [...shown], total,
    };
}

// Only the unquoted alphabet can participate in grouping. A quoted path always starts at the root.
const plain = (file: string) => /^[-\w.@+/]+$/.test(file);
const escapePath = (file: string) => plain(file) ? file : JSON.stringify(file);
const group = (names: string[]) => names.length > 1 ? "{" + names.join(",") + "}" : names[0];

function leaves(files: string[]): string {
    const extensions = new Map<string, string[]>();
    for (const file of files) {
        const i = file.lastIndexOf(".");
        const ext = i > 0 ? file.slice(i) : "";
        let names = extensions.get(ext);
        if (!names) extensions.set(ext, names = []);
        names.push(i > 0 ? file.slice(0, i) : file);
    }
    return group(Array.from(extensions, ([ext, names]) => group(names) + ext));
}

type Branch = { dirs: Map<string, Branch>; files: string[] };
const branch = (): Branch => ({ dirs: new Map(), files: [] });

function tree(files: string[], flat: number): string {
    const lines = files.slice(0, flat).map(escapePath);
    const root = branch(), quoted: string[] = [];
    for (let i = flat; i < files.length; i++) {
        const file = files[i];
        if (!plain(file)) {
            quoted.push(escapePath(file));
            continue;
        }
        let node = root;
        const parts = file.split("/");
        for (let j = 0; j < parts.length - 1; j++) {
            let child = node.dirs.get(parts[j]);
            if (!child) node.dirs.set(parts[j], child = branch());
            node = child;
        }
        node.files.push(parts[parts.length - 1]);
    }
    function visit(node: Branch, prefix: string, indent: string): void {
        while (node.dirs.size === 1 && !node.files.length) {
            const [dir, child] = node.dirs.entries().next().value!;
            prefix += dir + "/";
            node = child;
        }
        if (prefix || node.files.length) lines.push(indent + prefix + (node.files.length ? leaves(node.files) : ""));
        for (const [dir, child] of node.dirs) visit(child, dir + "/", prefix ? indent + " " : indent);
    }
    visit(root, "", "");
    return lines.concat(quoted).join("\n");
}

function documents(files: string[], flat: number): string {
    const out = files.slice(0, flat).map(escapePath);
    const groups = new Map<string, string[]>();
    for (const file of files.slice(flat)) {
        if (!plain(file)) {
            out.push(escapePath(file));
            continue;
        }
        const dir = file.slice(0, file.lastIndexOf("/") + 1);
        let names = groups.get(dir);
        if (!names) groups.set(dir, names = []);
        names.push(file.slice(dir.length));
    }
    for (const [dir, names] of groups) out.push(dir + leaves(names));
    return out.join(" ");
}

/** The longest prefix that fits, when nothing says how fast its cost grows. */
function prefix(length: number, fits: (n: number) => boolean): number {
    let lo = 0, hi = length;
    while (lo < hi) {
        const mid = (lo + hi + 1) >>> 1;
        if (fits(mid)) lo = mid;
        else hi = mid - 1;
    }
    return lo;
}

/** The same prefix with fewer measures: the cost grows almost in a line, so each one says where to look next. */
function longest(length: number, limit: number, cost: (n: number) => number): number {
    let lo = 0, low = 0, hi = length + 1, high = Infinity;
    for (let n = Math.min(length, 100), step = 0; hi - lo > 1; step++) {
        const c = cost(n);
        if (c <= limit) [lo, low] = [n, c];
        else [hi, high] = [n, c];
        const guess = high === Infinity ? Math.floor(low ? lo * limit / low : hi) : lo + Math.floor((hi - lo) * (limit - low) / (high - low));
        // Halving puts a limit on the measures of a list with very uneven names.
        n = step > 6 ? (lo + hi) >>> 1 : Math.min(hi - 1, Math.max(lo + 1, guess));
    }
    return lo;
}

/**
 * Tokens of texts that differ in a few lines. In o200k_base a line break only joins what follows it when that is
 * another break or a slash, and no line here starts with one: the sum of the lines is exact.
 */
function lineTokens(): (text: string) => number {
    const known = new Map<string, number>();
    return text => {
        let sum = 0;
        for (let from = 0; from < text.length;) {
            const at = text.indexOf("\n", from), end = at < 0 ? text.length : at + 1, line = text.slice(from, end);
            let count = known.get(line);
            if (count === undefined) known.set(line, count = estimateTokens(line));
            sum += count;
            from = end;
        }
        return sum;
    };
}

function line(row: Row): string {
    const spans = row.spans.map(([a, b]) => a + "-" + b);
    return escapePath(row.path) + (spans.length ? ":" + spans.join(",") : "");
}

export function buildContextList(input: Candidates & { budget: number }) {
    const { budget, total } = input;
    const shown = new Set(input.shown), requested = new Set(input.requested);
    const found = new Map(input.ranked.map(row => [row.path, row]));
    const order = new Set([...requested, ...found.keys(), ...input.extra]);
    const queue: Row[] = [];
    for (const path of order) {
        const spans = found.get(path)?.spans ?? [];
        if (shown.has(path) && !spans.length) continue;
        queue.push({ path, spans: spans.slice(0, 3).sort((a, b) => a[0] - b[0]) });
    }
    const docPaths = [...new Set(input.docs)].filter(f => !shown.has(f) && !order.has(f)).slice(0, 8);
    const rowLines = queue.slice(0, 16).map(line);
    const rowsBody = (n: number) => rowLines.slice(0, n).join("\n");
    const limited = Number.isFinite(budget), tokens = lineTokens();
    const must = [...requested, ...input.few];
    /** The files that always go in the list and that these do not name yet. */
    const pending = (named: string[]) => must.length ? must.filter(f => !named.includes(f)) : must;

    // Measure whole rendered prefixes: token counts cannot be added across path boundaries.
    function render(n: number, names: string[], docs: string[]) {
        const rows = queue.slice(0, n);
        const seen = new Set([...shown, ...rows.map(row => row.path)]);
        const body = tree(names, Math.max(0, 10 - seen.size));
        for (const file of names) seen.add(file);
        const omitted = Math.max(0, total - (seen.size - shown.size) - docs.length);
        const text = [
            n && "more candidates, best first:\n" + rowsBody(n),
            body && "other candidates:\n" + body,
            docs.length && "docs: " + documents(docs, Math.max(0, 10 - seen.size)),
            omitted && "+" + omitted + " candidates omitted",
        ].filter(Boolean).join("\n");
        return { rows, names: names.concat(docs), text, omitted };
    }
    const fits = (text: string) => !limited || !text || tokens(text + "\n") <= budget;
    const inRows = (n: number) => queue.slice(0, n).map(row => row.path);
    let count = prefix(rowLines.length, n => tokens(rowsBody(n)) <= ROW_TOKENS);
    if (limited && !fits(render(count, pending(inRows(count)), []).text)) {
        count = prefix(count, n => fits(render(n, pending(inRows(n)), []).text));
    }
    const first = inRows(count), flat = Math.max(0, 10 - new Set([...shown, ...first]).size);
    const rest = queue.slice(count).map(row => row.path).filter(f => !shown.has(f));
    // What always goes in the list takes its room from the last names, never from the best ones.
    const upTo = (n: number) => { const names = rest.slice(0, n); return names.concat(pending(first.concat(names))); };
    let k = longest(rest.length, NAME_TOKENS, n => tokens(tree(upTo(n), flat)));
    if (limited && !fits(render(count, upTo(k), []).text)) k = prefix(k, n => fits(render(count, upTo(n), []).text));
    let names = upTo(k);
    // A small explicit budget may not hold even those.
    if (limited && !fits(render(count, names, []).text)) {
        const all = names;
        names = all.slice(0, prefix(all.length, n => fits(render(count, all.slice(0, n), []).text)));
    }
    if (pending(first.concat(names)).length) docPaths.length = 0;
    let result = render(count, names, docPaths);
    if (!fits(result.text)) {
        const end = prefix(docPaths.length, n => fits(render(count, names, docPaths.slice(0, n)).text));
        result = render(count, names, docPaths.slice(0, end));
        if (!fits(result.text)) return { rows: [], names: [], text: "", omitted: total };
    }
    return result;
}
