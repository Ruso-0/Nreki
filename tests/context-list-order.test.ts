import { expect, it } from "vitest";
import { buildContextList, orderContextList } from "../src/handlers/context-list.js";
import { estimateTokens } from "../src/utils/token-estimator.js";
import { defined } from "./defined.js";

type Input = Parameters<typeof orderContextList>[0];
const order = (input: Partial<Input>) => orderContextList({
    ranked: [], chosen: [], requested: [], few: [], textScores: new Map(), issues: [],
    relative: file => file, allowed: () => true, prior: () => 1, traits: new Map(), ...input,
});
const place = (rel: string, first = 1, last = 3) => ({ file: rel, rel, first, last });
const named = (out: ReturnType<typeof buildContextList>) => [...out.rows.map(r => r.path), ...out.names];

it("counts before the 400-file cut, weighting and breaking ties by path", () => {
    const scores = new Map<string, number>();
    for (let i = 900; i > 0; i--) scores.set("src/f" + i, i % 5 + 1);
    scores.set("tests/a.ts", 999);
    scores.set("readme.md", 999);
    const prior = (file: string) => file.endsWith("8") ? 1.35 : 1;
    const traits: Input["traits"] = new Map();
    const expected = [...scores.keys()].filter(f => f.startsWith("src/")).sort((a, b) =>
        defined(scores.get(b)) * prior(b) - defined(scores.get(a)) * prior(a) || (a < b ? -1 : 1));
    // The second request reuses what the first learnt about each path.
    for (let request = 0; request < 2; request++) {
        const input = order({ issues: [scores], prior, traits });
        expect(input.extra).toEqual(expected.slice(0, 400));
        expect(input.total).toBe(900);
        const out = buildContextList({ ...input, budget: Infinity });
        expect(out.omitted + out.names.length + out.rows.length).toBe(900);
    }
    expect(["src/f1", "src/f8", "tests/a.ts", "readme.md"].map(f => traits.get(f))).toEqual([
        { prior: 1, code: true }, { prior: 1.35, code: true }, { prior: 1, code: false }, { prior: 1, code: false },
    ]);
});

it("leaves out of the list and of the count what the request can no longer read or already has", () => {
    const issues = [new Map([["src/a.ts", 5], ["src/gone.ts", 4], ["src/b.ts", 3], ["src/c.ts", 2]])];
    const input = order({ issues, ranked: [place("src/b.ts")], chosen: [place("src/a.ts")], allowed: file => file !== "src/gone.ts" });
    expect(input.ranked.map(r => r.path)).toEqual(["src/b.ts"]);
    expect(input.extra).toEqual(["src/c.ts"]);
    expect(input.total).toBe(2);
});

it("normalizes each issue by its own weighted best and keeps one maximum", () => {
    const issues = [new Map([["a", 50], ["b", 90], ["c", 10]]), new Map([["c", 1], ["b", 0.4]])];
    expect(order({ issues, prior: f => f === "a" ? 1.35 : 0.5 }).extra).toEqual(["a", "c", "b"]);
});

it("charges a test holding a rare literal to the shared quota unless explicitly requested, and never drops it", () => {
    const paths = ["tests/by-name.ts", "tests/only.ts", "tests/a.ts", "tests/b.ts", "tests/c.ts"];
    const [byName, only] = paths;
    const input = order({ ranked: paths.map(p => place(p)), requested: [byName], few: [only] });
    expect(input.ranked.map(r => r.path)).toEqual(paths.slice(0, 4));
    expect(input.total).toBe(4);
    const last = order({ ranked: [...paths.slice(2), only].map(p => place(p)), few: [only] });
    expect(last.ranked.map(r => r.path)).toEqual([...paths.slice(2), only]);
});

it("shares one test quota, removes contained spans and reserves requests including prose", () => {
    const shown = place("tests/old.ts", 1, 10);
    const ranked = [shown, place("tests/old.ts", 1, 5), place("tests/old.ts", 15, 20), ...[1, 2, 3, 4].map(i => place("tests/t" + i + ".ts", 1, 10))];
    const textScores = new Map([["tests/readme.md", 2], ["tests/t4.ts", 1], ["guide.md", 3]]);
    const requested = ["tests/asked.md", "rare.yml"];
    const input = order({ ranked, chosen: [shown], requested, textScores });
    expect(input.docs).toEqual(["guide.md"]);
    expect(input.total).toBe(6);
    expect(input.ranked.find(r => r.path === shown.rel)?.spans).toEqual([[15, 20]]);
    const out = buildContextList({ ...input, budget: 32 });
    expect(named(out).slice(0, 2)).toEqual(requested);
    expect(estimateTokens(out.text + "\n")).toBeLessThanOrEqual(32);
    expect(out.omitted).toBeGreaterThan(0);
});

it("always names the files of a rare term without moving the best ones down", () => {
    const ranked = Array.from({ length: 300 }, (_, i) => place(`errors/module-number-${i}.json`));
    const rare = ["deploy/alerts.yml", "docs/alerts.md"];
    const plain = buildContextList({ ...order({ ranked }), budget: Infinity });
    expect(named(plain).length).toBeLessThan(300);
    // Ranked after everything else, or by nothing at all.
    for (const placed of [ranked, [...ranked, ...rare.map(p => place(p))]]) {
        const list = buildContextList({ ...order({ ranked: placed, few: rare }), budget: Infinity });
        expect(named(list).filter(f => rare.includes(f))).toEqual(rare);
        expect(named(list).slice(0, 10)).toEqual(named(plain).slice(0, 10));
        expect(new Set(named(list)).size).toBe(named(list).length);
        expect(named(list).length + list.omitted).toBe(302);
    }
    // One of them opens the ranking: it is not named twice, nor when the code already shows it.
    const first = buildContextList({ ...order({ ranked: [place(rare[0]), ...ranked], few: rare }), budget: Infinity });
    expect(named(first).filter(f => f === rare[0])).toHaveLength(1);
    expect(named(first)[0]).toBe(rare[0]);
    const inCode = buildContextList({ ...order({ ranked, chosen: [place(rare[0])], few: rare }), budget: Infinity });
    expect(named(inCode).filter(f => rare.includes(f))).toEqual([rare[1]]);
    // With little room they go before the rest.
    const small = buildContextList({ ...order({ ranked, few: rare }), budget: 60 });
    for (const file of rare) expect(named(small)).toContain(file);
    expect(estimateTokens(small.text + "\n")).toBeLessThanOrEqual(60);
});

it("fills the room for names exactly, whatever their length", () => {
    const words = ["a", "index", "configuration", "ñandú", "x y", "with,comma", "[id]", "very-long-name-of-a-component"];
    let seed = 7;
    const next = (n: number) => (seed = seed * 48271 % 2147483647) % n;
    for (let round = 0; round < 40; round++) {
        const files = [...new Set(Array.from({ length: 5 + next(395) }, (_, i) =>
            Array.from({ length: 1 + next(4) }, () => words[next(words.length)]).join("/") + (next(3) ? next(40) : i) + [".ts", ".d.ts", "", ".py"][next(4)]))];
        const list = (extra: string[]) => {
            const out = buildContextList({ ranked: [], extra, docs: [], requested: [], few: [], shown: [], total: extra.length, budget: Infinity });
            const names = out.text.split("other candidates:\n")[1]?.replace(/\n\+\d+ candidates omitted$/, "") ?? "";
            expect(estimateTokens(names)).toBeLessThanOrEqual(600);
            expect(named(out)).toEqual(extra.slice(0, named(out).length));
            return named(out).length;
        };
        const n = list(files);
        // Nothing is left out while there is room for it: these fit, and one more does not.
        expect(list(files.slice(0, n))).toBe(n);
        if (n < files.length) expect(list(files.slice(0, n + 1))).toBe(n);
    }
});
