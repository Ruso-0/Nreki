import path from "node:path";
import picomatch from "picomatch";
import type { ShownText } from "./settings-secrets.js";

/** A glob narrows the files already admitted by the index and the path filter. */
export function grepGlob(root: string, glob?: string): ((file: string) => boolean) | undefined {
    if (glob === undefined) return undefined;
    const pattern = glob.trim().replace(/\\/g, "/").replace(/^\.\//, "");
    if (!pattern || pattern.length > 256 || (pattern.match(/\*+/g)?.length ?? 0) > 12) {
        throw new Error("fast_grep glob must be non-empty, at most 256 characters and contain at most 12 wildcard groups.");
    }
    const matches = picomatch(pattern, { dot: true, noext: true, strictBrackets: true });
    const basename = !pattern.includes("/");
    return file => matches(basename ? path.basename(file) : path.relative(root, file).replace(/\\/g, "/"));
}

/** Use the very bytes searched. Never reread a path, duplicate a hit or count a neighbour as a match. */
export function addGrepContext(
    source: ShownText, hits: { line: number; text: () => string }[], radius: number, remaining: number,
): { remaining: number; omitted: boolean } {
    if (!radius || !hits.length) return { remaining, omitted: false };
    if (!remaining) return { remaining, omitted: true };
    const { text: whole } = source, starts = [0];
    for (let at = whole.indexOf("\n"); at !== -1; at = whole.indexOf("\n", at + 1)) starts.push(at + 1);
    if (starts.at(-1) === whole.length) starts.pop();
    const seen = new Set(hits.map(hit => hit.line));
    let omitted = false;
    for (const [i, hit] of hits.entries()) {
        const before: string[] = [], after: string[] = [];
        const end = Math.min(starts.length, hit.line + radius, (hits[i + 1]?.line ?? Infinity) - 1);
        for (let n = Math.max(1, hit.line - radius); n <= end; n++) {
            if (seen.has(n)) continue;
            if (remaining === 0) { omitted = true; break; }
            seen.add(n);
            const from = starts[n - 1], nl = whole.indexOf("\n", from);
            const to = nl === -1 ? whole.length : whole[nl - 1] === "\r" && nl > from ? nl - 1 : nl;
            const text = to - from > 240 ? source.slice(from, from + 239) + "…" : source.slice(from, to);
            (n < hit.line ? before : after).push(`  L${n} | ${text}`);
            remaining--;
        }
        const own = hit.text;
        hit.text = () => [...before, own(), ...after].join("\n");
    }
    return { remaining, omitted };
}
