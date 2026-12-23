import { execFileSync } from "node:child_process";
import { expect, it } from "vitest";
import { KeywordIndex } from "../src/search/keyword-index.js";
import { LiveKeywords } from "../src/search/keyword-live.js";

let seed = 0;
const pick = (n: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor(seed * n / 2 ** 32);
};
const words = (text: string) => new KeywordIndex().tokenize(text);

interface Passage { rowid: number; passage: number; file: string; terms: string[] }

/** The same ranking written plainly, as a reference: every question reads the terms of every passage. */
class Plain {
    passages: Passage[] = [];

    insert(rowid: number, head: string, file: string, bodies: string[]): void {
        bodies.forEach((body, passage) => this.passages.push({ rowid, passage, file, terms: words(head).concat(words(body)) }));
    }

    delete(rowid: number): void {
        this.passages = this.passages.filter(p => p.rowid !== rowid);
    }

    /** In the order they are found: term by term, and within a term as they were added. */
    private scores(query: string): Array<{ rowid: number; passage: number; score: number }> {
        const k1 = 1.8, b = 0.35, asked = words(query), hits = new Map<Passage, { score: number; matched: number }>();
        const rows = (list: Passage[]) => new Set(list.map(p => p.rowid)).size;
        const average = this.passages.reduce((sum, p) => sum + p.terms.length, 0) / this.passages.length;
        for (const term of new Set(asked)) {
            const found = this.passages.filter(p => p.terms.includes(term)), df = rows(found);
            const idf = Math.log((rows(this.passages) - df + 0.5) / (df + 0.5) + 1);
            for (const p of found) {
                const tf = p.terms.filter(t => t === term).length, hit = hits.get(p) ?? { score: 0, matched: 0 };
                hit.score += idf * ((tf * (k1 + 1)) / (tf + k1 * (1 - b + b * (p.terms.length / average))));
                hit.matched++;
                hits.set(p, hit);
            }
        }
        for (let i = 1; i < asked.length; i++) {
            const pair = `${asked[i - 1]}_${asked[i]}`;
            for (const [p, hit] of hits) if (p.terms.some((t, j) => j > 0 && `${p.terms[j - 1]}_${t}` === pair)) hit.score += 0.3;
        }
        return Array.from(hits, ([{ rowid, passage }, { score, matched }]) =>
            ({ rowid, passage, score: matched > 1 ? score * (1 + 0.25 * (matched - 1)) : score }));
    }

    searchPassages(query: string, limit: number) {
        return this.scores(query).sort((a, b) => b.score - a.score).slice(0, limit);
    }

    search(query: string, limit: number) {
        const best = new Map<number, number>();
        for (const { rowid, score } of this.scores(query)) best.set(rowid, Math.max(score, best.get(rowid) ?? -Infinity));
        return Array.from(best, ([rowid, score]) => ({ rowid, score })).sort((a, b) => b.score - a.score).slice(0, limit);
    }
}

it("ranks like the plain reference through inserts, deletes, compactions and restores", () => {
    seed = 0x1ed6e4;
    // The pairs of terms without letters read the same with the space in another place: `__ ___` and `___ __`.
    const vocabulary = ["ledger", "invoice", "total", "settle", "paid", "row", "x1", "42", "...", "__", "___", "____"];
    const phrase = (n: number) => Array.from({ length: 1 + pick(n) }, () => vocabulary[pick(vocabulary.length)]).join(" ");
    const plain = new Plain();
    let index = new KeywordIndex(), next = 1, alive: number[] = [];
    const insert = () => {
        const bodies = Array.from({ length: 1 + pick(3) }, () => pick(9) ? phrase(12) : `${phrase(3)} ${"paid ".repeat(90 + pick(300))}`);
        const head = phrase(3), file = `src/${pick(25)}.ts`;
        for (const target of [index, plain]) target.insert(next, head, file, bodies);
        alive.push(next++);
    };
    for (let round = 0; round < 80; round++) {
        for (let i = pick(12); i >= 0; i--) insert();
        const gone = alive.filter(() => !pick(4));
        alive = alive.filter(id => !gone.includes(id));
        index.deleteBulk([...gone, next + 5]);
        for (const id of gone) plain.delete(id);
        if (round % 7 === 3) index["live"] = index["live"].compact();
        if (round % 11 === 5) index = KeywordIndex.restore(index.freeze());
        for (const query of [phrase(1), phrase(4), phrase(9), "___ __", "__ ___", "missing ledger"]) {
            expect(index.searchPassages(query, 1000), `${round}: ${query}`).toEqual(plain.searchPassages(query, 1000));
            expect(index.searchPassages(query, 5), `${round}: ${query}`).toEqual(plain.searchPassages(query, 5));
            expect(index.search(query, 1000), `${round}: ${query}`).toEqual(plain.search(query, 1000));
        }
        for (const id of [...gone, ...alive]) expect(index.pathOf(id)).toBe(plain.passages.find(p => p.rowid === id)?.file);
    }
});

it("gives back every entry of thousands of lists that grow in turns", () => {
    seed = 0x115;
    const lists = new LiveKeywords(() => 0).postings, expected: number[][] = [];
    while (lists.count < 20_000) expected[lists.create()] = [];
    for (let passage = 0; passage < 1_600_000; passage += 1 + pick(3)) {
        // The first lists get most of the entries, like the common words.
        const list = pick(pick(20_000) + 1), times = pick(3) ? 1 : 1 + pick(pick(20_000) + 1);
        lists.add(list, passage, times);
        expected[list].push(passage, times);
    }
    for (let list = 0; list < lists.count; list++) {
        const found: number[] = [];
        lists.each(list, (passage, times) => found.push(passage, times));
        expect(found.join()).toBe(expected[list].join());
    }
});

it("packs again hundreds of words that were already packed", () => {
    const text = Array.from({ length: 1000 }, (_, i) => 1000 + i).join(" "), first = new KeywordIndex();
    first.insert(1, text, "a.ts");
    const again = KeywordIndex.restore(first.freeze());
    again.insert(2, text, "b.ts");
    const packed = KeywordIndex.restore(again.freeze());
    for (const query of ["1255 1256", "1000 1999 1511"]) {
        expect(packed.search(query, 5).map(hit => hit.rowid)).toEqual([1, 2]);
        expect(packed.search(query, 5)).toEqual(again.search(query, 5));
    }
});

it("keeps every passage of a word that is in tens of thousands", () => {
    let index = new KeywordIndex(), ids = Array.from({ length: 60_000 }, (_, i) => i + 1);
    const check = () => {
        const hits = index.searchPassages("common pair", 100_000);
        expect(hits.map(hit => hit.rowid)).toEqual(ids);
        // The same score for all: none has lost the word, how often it says it or the pair.
        expect(new Set(hits.map(hit => hit.score)).size).toBe(1);
    };
    for (const id of ids) index.insert(id, "common pair common", `${id}.ts`);
    check();
    for (const id of ids) if (id % 2) index.delete(id);
    ids = ids.filter(id => id % 2 === 0);
    check();
    index["live"] = index["live"].compact();
    check();
    index = KeywordIndex.restore(index.freeze());
    check();
});

it("does not keep every past version of a file that is edited all day", () => {
    const index = new KeywordIndex();
    index.insert(1, "", "fixed.ts", ["ledger settle"]);
    const body = Array.from({ length: 5000 }, (_, i) => 1000 + i % 700).join(" ");
    for (let id = 2; id < 700; id++) {
        index.insert(id, "", "edited.ts", [`${body} version`]);
        if (id > 2) index.delete(id - 1);
    }
    expect(index["live"].docs.length).toBeLessThan(400);
    expect(index.search("version", 10).map(hit => hit.rowid)).toEqual([699]);
    expect(index.search("ledger settle", 10).map(hit => hit.rowid)).toEqual([1]);
});

it("indexes what did not fit in memory with an object for every word and pair", () => {
    // 1.6 million pairs of words, nearly all different. The index of 14.3.0 used up these 128 MB before row 5,000.
    const script = `
        import { KeywordIndex } from "./src/search/keyword-index.ts";
        const index = new KeywordIndex();
        let seed = 7;
        const word = () => 1000 + ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) >>> 8) % 3000;
        for (let i = 1; i <= 16000; i++) {
            index.insert(i, "head", "src/" + i % 500 + ".ts", [Array.from({ length: 100 }, word).join(" ")]);
        }
        index.insert(20000, "needle", "found.ts", ["1000 2000"]);
        console.log(index.searchPassages("needle 1000 2000", 1)[0].rowid);
    `;
    const out = execFileSync(process.execPath, ["--max-old-space-size=128", "--import", "tsx", "--input-type=module", "-e", script], {
        cwd: new URL("../", import.meta.url), encoding: "utf8", stdio: "pipe",
    });
    expect(out.trim()).toBe("20000");
});
