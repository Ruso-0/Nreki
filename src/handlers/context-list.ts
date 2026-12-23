import { estimateTokens } from "../utils/token-estimator.js";

const TEST = /(?:^|\/)(?:tests?|__tests__|testdata|fixtures|e2e|spec|__snapshots__)\/|[._-](?:test|spec|tests)\.|(?:^|\/)test_|_test\./i;
const PROSE = /\.(?:mdx?|markdown|txt|rst|adoc)$/i;
const ROW_TOKENS = 130, NAME_TOKENS = 600, WORD_FILES = 400;
type Row = { path: string; spans: [number, number][] };
type Place = { rel: string; first: number; last: number };
type Candidates = {
    ranked: Row[];
    extra: string[];
    docs: string[];
    required: string[];
    shown: string[];
    /** Distinct eligible files outside the code, before the word and document limits. */
    total: number;
};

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

export function orderContextList(
    ranked: Place[], chosen: Place[], required: string[], textScores: Map<string, number>,
    issues: Map<string, number>[], relative: (file: string) => string, prior: (file: string) => number,
    asked: string[] = required,
): Candidates {
    const shown = new Set(chosen.map(e => e.rel));
    const requested = new Set(asked);
    const must = new Set(required);
    const places = new Map<string, Row>();
    const ordered: Row[] = [], docs: string[] = [];
    let tests = 0;
    // A unique literal takes a test slot unless already requested or shown. Never drop the literal itself.
    const admit = (file: string) => requested.has(file) || shown.has(file) || !TEST.test(file) || ++tests <= 3 || must.has(file);
    const add = (file: string) => {
        let row = places.get(file);
        if (!row) {
            row = { path: file, spans: [] };
            places.set(file, row);
            if (admit(file)) ordered.push(row);
        }
        return row;
    };
    for (const file of must) add(file);
    for (const e of ranked) {
        if (PROSE.test(e.rel) && !must.has(e.rel)) continue;
        const { spans } = add(e.rel);
        if (spans.length === 3 || chosen.some(o => o.rel === e.rel && o.first <= e.first && o.last >= e.last)) continue;
        if (!spans.some(([a, b]) => (a <= e.first && b >= e.last) || (e.first <= a && e.last >= b))) {
            spans.push([e.first, e.last]);
        }
    }
    const text = Array.from(textScores, ([path, score]) => ({ path, score }));
    for (const { path } of text.sort(byScore)) if (!PROSE.test(path)) add(path);
    for (const { path } of text.sort((a, b) => b.score - a.score || a.path.length - b.path.length || byScore(a, b))) {
        if (PROSE.test(path) && !must.has(path) && !shown.has(path) && admit(path)) docs.push(path);
    }
    let total = docs.length + ordered.filter(row => !shown.has(row.path)).length;
    const heap: Score[] = [];
    for (const [file, score] of words(issues, prior)) {
        const rel = relative(file);
        if (places.has(rel) || shown.has(rel) || TEST.test(rel) || PROSE.test(rel)) continue;
        total++;
        // getPathBoost(file, "function") peaks at 1.35 (src/). A tie can still win by path.
        if (heap.length === WORD_FILES && score * 1.35 < heap[0].score) continue;
        retain(heap, { path: rel, score: score * prior(file) });
    }
    return { ranked: ordered, extra: heap.sort(byScore).map(e => e.path), docs, required: [...must], shown: [...shown], total };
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

function prefix(length: number, fits: (n: number) => boolean): number {
    let lo = 0, hi = length;
    while (lo < hi) {
        const mid = (lo + hi + 1) >>> 1;
        if (fits(mid)) lo = mid;
        else hi = mid - 1;
    }
    return lo;
}

function line(row: Row): string {
    const spans = row.spans.map(([a, b]) => a + "-" + b);
    return escapePath(row.path) + (spans.length ? ":" + spans.join(",") : "");
}

export function buildContextList(input: Candidates & { budget: number }) {
    const { budget, total } = input;
    const shown = new Set(input.shown), required = new Set(input.required);
    const found = new Map(input.ranked.map(row => [row.path, row]));
    const order = new Set([...required, ...found.keys(), ...input.extra]);
    const queue: Row[] = [];
    for (const path of order) {
        const spans = found.get(path)?.spans ?? [];
        if (!required.has(path) && shown.has(path) && !spans.length) continue;
        queue.push({ path, spans: spans.slice(0, 3).sort((a, b) => a[0] - b[0]) });
    }
    const docPaths = [...new Set(input.docs)].filter(f => !shown.has(f) && !order.has(f)).slice(0, 8);
    const rowLines = queue.slice(0, 16).map(line);
    const rowsBody = (n: number) => rowLines.slice(0, n).join("\n");
    const limited = Number.isFinite(budget);
    const must = [...required];
    const ungrouped = (n: number, seen: Set<string>) => {
        const pending = must.slice(n);
        // A required file may repeat a code heading. Protect ten distinct paths.
        return Math.max(pending.length, 10 - seen.size + pending.filter(f => seen.has(f)).length);
    };

    // Measure whole rendered prefixes: token counts cannot be added across path boundaries.
    function render(n: number, names: string[], docs: string[]) {
        const rows = queue.slice(0, n);
        const seen = new Set([...shown, ...rows.map(row => row.path)]);
        const flat = ungrouped(n, seen);
        const body = tree(names, flat);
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
    const fits = (text: string) => !limited || !text || estimateTokens(text + "\n") <= budget;
    let count = prefix(rowLines.length, n => estimateTokens(rowsBody(n)) <= ROW_TOKENS);
    if (limited && !fits(render(count, must.slice(count), []).text)) {
        count = prefix(count, n => fits(render(n, must.slice(n), []).text));
    }
    const first = new Set([...shown, ...queue.slice(0, count).map(row => row.path)]);
    const flat = ungrouped(count, first);
    const rest = queue.slice(count).map(row => row.path).filter(f => required.has(f) || !shown.has(f));
    const k = prefix(rest.length, n => {
        const names = rest.slice(0, n);
        return estimateTokens(tree(names, flat)) <= NAME_TOKENS && (!limited || fits(render(count, names, []).text));
    });
    const names = rest.slice(0, k);
    if (count + k < must.length) docPaths.length = 0;
    let result = render(count, names, docPaths);
    if (!fits(result.text)) {
        const end = prefix(docPaths.length, n => fits(render(count, names, docPaths.slice(0, n)).text));
        result = render(count, names, docPaths.slice(0, end));
        if (!fits(result.text)) return { rows: [], names: [], text: "", omitted: total };
    }
    return result;
}
