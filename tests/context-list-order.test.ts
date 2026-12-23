import { expect, it } from "vitest";
import { buildContextList, orderContextList } from "../src/handlers/context-list.js";
import { estimateTokens } from "../src/utils/token-estimator.js";

const identity = (s: string) => s;
const constant = () => 1;

it("counts before the 400-file cut, weighting and breaking ties by path", () => {
    const scores = new Map<string, number>();
    for (let i = 900; i > 0; i--) scores.set("src/f" + i, i % 5 + 1);
    scores.set("tests/a.ts", 999);
    scores.set("readme.md", 999);
    const prior = (file: string) => file.endsWith("8") ? 1.35 : 1;
    const input = orderContextList([], [], [], new Map(), [scores], identity, prior);
    const expected = [...scores.keys()].filter(f => f.startsWith("src/")).sort((a, b) =>
        scores.get(b)! * prior(b) - scores.get(a)! * prior(a) || (a < b ? -1 : 1));
    expect(input.extra).toEqual(expected.slice(0, 400));
    expect(input.total).toBe(900);
    const out = buildContextList({ ...input, budget: Infinity });
    expect(out.omitted + out.names.length + out.rows.length).toBe(900);
});

it("normalizes each issue by its own weighted best and keeps one maximum", () => {
    const issues = [new Map([["a", 50], ["b", 90], ["c", 10]]), new Map([["c", 1], ["b", 0.4]])];
    const input = orderContextList([], [], [], new Map(), issues, identity, f => f === "a" ? 1.35 : 0.5);
    expect(input.extra).toEqual(["a", "c", "b"]);
});

it("charges a test holding a unique literal to the shared quota unless explicitly requested", () => {
    const paths = ["tests/by-name.ts", "tests/only.ts", "tests/a.ts", "tests/b.ts", "tests/c.ts"];
    const ranked = paths.map(rel => ({ rel, first: 1, last: 3 }));
    const input = orderContextList(ranked, [], paths.slice(0, 2), new Map(), [], identity, constant, [paths[0]]);
    expect(input.ranked.map(r => r.path)).toEqual(paths.slice(0, 4));
    expect(input.total).toBe(4);
});

it("shares one test quota, removes contained spans and reserves requests including prose", () => {
    const shown = { rel: "tests/old.ts", first: 1, last: 10 };
    const ranked = [shown, { ...shown, last: 5 }, { ...shown, first: 15, last: 20 },
        ...[1, 2, 3, 4].map(i => ({ ...shown, rel: "tests/t" + i + ".ts" }))];
    const text = new Map([["tests/readme.md", 2], ["tests/t4.ts", 1], ["guide.md", 3]]);
    const required = ["tests/asked.md", "rare.yml"];
    const input = orderContextList(ranked, [shown], required, text, [], identity, constant);
    expect(input.docs).toEqual(["guide.md"]);
    expect(input.total).toBe(6);
    expect(input.ranked.find(r => r.path === shown.rel)?.spans).toEqual([[15, 20]]);
    const out = buildContextList({ ...input, budget: 32 });
    expect([...out.rows.map(r => r.path), ...out.names].slice(0, 2)).toEqual(required);
    expect(estimateTokens(out.text + "\n")).toBeLessThanOrEqual(32);
    expect(out.omitted).toBeGreaterThan(0);
});
