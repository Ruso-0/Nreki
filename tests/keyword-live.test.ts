import { execFileSync } from "node:child_process";
import { expect, it, vi } from "vitest";
import { NrekiDB } from "../src/database.js";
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
    const vocabulary = ["ledger", "invoice", "total", "settle", "paid", "row", "x1", "42", "...", "..._", "__", "___", "____"];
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
        for (const query of [phrase(1), phrase(4), phrase(9), "___ __", "__ ___", "... ___", "..._ __", "missing ledger"]) {
            expect(index.searchPassages(query, 1000), `${round}: ${query}`).toEqual(plain.searchPassages(query, 1000));
            expect(index.searchPassages(query, 5), `${round}: ${query}`).toEqual(plain.searchPassages(query, 5));
            expect(index.search(query, 1000), `${round}: ${query}`).toEqual(plain.search(query, 1000));
        }
        for (const id of [...gone, ...alive]) {
            const file = plain.passages.find(p => p.rowid === id)?.file;
            expect(index.pathOf(id)).toBe(file);
            expect(index.filesOf([id]).files).toEqual(file === undefined ? [] : [file]);
        }
    }
});

it("gives back every entry of thousands of lists that grow in turns", () => {
    seed = 0x115;
    const lists = new LiveKeywords(() => 0).postings, expected: number[][] = [];
    for (let passage = 0; passage < 1_600_000; passage += 1 + pick(3)) {
        // A list gets its first entry as soon as it exists. Later the first ones get most of them, like the common words.
        const list = lists.count < 20_000 ? lists.create() : pick(pick(20_000) + 1);
        const times = pick(3) ? 1 : 1 + pick(pick(20_000) + 1);
        lists.add(list, passage, times);
        (expected[list] ??= []).push(passage, times);
    }
    for (let list = 0; list < lists.count; list++) {
        const found: number[] = [];
        lists.each(list, (passage, times) => found.push(passage, times));
        expect(found.join()).toBe(expected[list].join());
    }
});

it("puts the same pairs in other places of the table in each run", async () => {
    // Otherwise a file could be written to send all its pairs to one place, and indexing it would take hours.
    const places = async () => {
        vi.resetModules();
        const live = new (await import("../src/search/keyword-live.js")).LiveKeywords(() => 0);
        live.add(1, Array.from({ length: 60 }, (_, i) => live.number(`word${i}`)), "a.ts");
        return live["table"].join();
    };
    expect(await places()).not.toBe(await places());
});

it("packs again tens of thousands of words that were already packed", () => {
    const numbers = Array.from({ length: 70_000 }, (_, i) => 100_000 + i), first = new KeywordIndex();
    first.insert(1, numbers.join(" "), "a.ts");
    const again = KeywordIndex.restore(first.freeze());
    again.insert(2, numbers.join(" "), "b.ts");
    const packed = KeywordIndex.restore(again.freeze());
    for (const index of [again, packed]) {
        // Both rows have every word and pair once: another score means that one was lost.
        const hits = numbers.slice(1).flatMap(n => index.search(`${n - 1} ${n}`, 5));
        expect(hits.length).toBe(2 * 69_999);
        expect(new Set(hits.map(hit => hit.score)).size).toBe(1);
    }
});

it("packs in short steps, however long the lists are", () => {
    const index = new KeywordIndex(), body = Array.from({ length: 200 }, (_, i) => 1000 + i).join(" ");
    for (let id = 1; id <= 3000; id++) index.insert(id, body, `${id}.ts`);
    // The server answers between two steps. With a pause only every so many lists, these 1.2 million entries take 76.
    expect(Array.from(index.pack()).length).toBeGreaterThan(110);
});

it("does not pack an index that counts a row twice", () => {
    const index = new KeywordIndex();
    index.insert(1, "ledger", "a.ts");
    index.insert(1, "settle", "b.ts");
    expect(() => index.freeze()).toThrow("Inconsistent");
    index.delete(1);
    expect(() => index.freeze()).toThrow("Inconsistent");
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

it("clears out the past versions of a file edited all day once they are most of a large index", () => {
    const index = new KeywordIndex(), clear = vi.spyOn(LiveKeywords.prototype, "compact");
    const body = Array.from({ length: 5000 }, (_, i) => 1000 + i % 700).join(" ");
    let version = 1000;
    const edit = (times: number) => {
        for (let i = 0; i < times; i++) {
            index.delete(version++);
            index.insert(version, "", "edited.ts", [`${body} version`]);
        }
    };
    index.insert(1, "", "fixed.ts", ["ledger settle"]);
    edit(150); // Most of it is past versions, but clearing 0.7 million terms would not pay.
    for (let id = 2; id <= 350; id++) index.insert(id, "", `${id}.ts`, [body]);
    edit(100); // 1.2 million now, and less than half.
    expect(clear).not.toHaveBeenCalled();
    edit(150);
    expect(clear).toHaveBeenCalledTimes(1);
    expect(index["live"].docs.length).toBeLessThan(450);
    expect(index.search("version", 10).map(hit => hit.rowid)).toEqual([version]);
    expect(index.search("ledger settle", 10).map(hit => hit.rowid)).toEqual([1]);
    clear.mockRestore();
});

it("keeps nothing that only deleted rows had", () => {
    const index = new KeywordIndex();
    index.insert(1, "", "a.ts", ["ledger total"]);
    index.insert(2, "", "b.ts", ["giraffe zebra"]);
    index.delete(2);
    expect(index["live"].compact().pairs.count).toBe(1);
    const { files, words, pairs } = index.freeze();
    expect([files, words, pairs]).toEqual([["a.ts"], ["ledger", "total"], ["ledger_total"]]);
});

it("still counts the packed rows of a word that comes back after a clean-up", () => {
    // How rare a word is depends on every row that has it. A clean-up starts a new list of the words added since packing.
    const ask = (clear: boolean) => {
        let index = new KeywordIndex();
        for (let id = 1; id <= 5; id++) index.insert(id, "", `${id}.ts`, ["ledger total"]);
        for (let id = 6; id <= 9; id++) index.insert(id, "", `${id}.ts`, ["invoice"]);
        index = KeywordIndex.restore(index.freeze());
        if (clear) index["live"] = index["live"].compact();
        index.insert(10, "", "10.ts", ["ledger paid"]);
        return index.search("ledger invoice", 20);
    };
    expect(ask(true)).toEqual(ask(false));
});

it("indexes what did not fit in memory with an object for every word and pair", () => {
    // 1.6 million pairs of words, nearly all different. The index of 14.3.0 used up these 128 MB before row 5,000.
    // It prints one string: with FORCE_COLOR, console.log colours a number even into a pipe.
    const script = `
        import { KeywordIndex } from "./src/search/keyword-index.ts";
        const index = new KeywordIndex();
        let seed = 7;
        const word = () => 1000 + ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) >>> 8) % 3000;
        for (let i = 1; i <= 16000; i++) {
            index.insert(i, "head", "src/" + i % 500 + ".ts", [Array.from({ length: 100 }, word).join(" ")]);
        }
        index.insert(20000, "needle", "found.ts", ["1000 2000"]);
        console.log(index.searchPassages("needle 1000 2000", 1)[0].rowid + " " + Math.round(process.memoryUsage().arrayBuffers / 2 ** 20));
    `;
    const out = execFileSync(process.execPath, ["--max-old-space-size=128", "--import", "tsx", "--input-type=module", "-e", script], {
        cwd: new URL("../", import.meta.url), encoding: "utf8", stdio: "pipe",
    });
    const [found, blocks] = out.trim().split(" ").map(Number);
    expect(found).toBe(20000);
    expect(blocks).toBeLessThan(150);
});

const chunk = (path: string, symbolName: string, rawCode: string) =>
    ({ path, shorthand: `function ${symbolName}()`, rawCode, nodeType: "function", startLine: 1, endLine: 1, symbolName });

it("keeps nothing of a batch that SQLite undoes by itself", async () => {
    const db = new NrekiDB(":memory:");
    await db.initialize();
    db.insertChunksBatch([chunk("a.ts", "first", "return ledger;")]);
    // With no room for the second chunk SQLite undoes both, as when it runs out of memory, and ROLLBACK is an error.
    const pages = Number(db["db"].exec("PRAGMA page_count")[0].values[0][0]);
    db["db"].run(`PRAGMA max_page_count = ${pages + 2}`);
    const batch = [chunk("b.ts", "undone", "return giraffe;"), chunk("b.ts", "large", "x".repeat(200_000))];
    expect(() => db.insertChunksBatch(batch)).toThrow("full");
    db["db"].run("PRAGMA max_page_count = 1000000");
    // This row gets the number of the one that was undone.
    db.insertChunksBatch([chunk("c.ts", "later", "return settle;")]);
    expect(db.searchKeywordOnly("giraffe undone", 5)).toEqual([]);
    const saved = KeywordIndex.restore(db["kwIndex"].freeze()).search("undone giraffe ledger settle", 9);
    expect(saved.map(hit => hit.rowid).sort()).toEqual([1, 2]);
    db.close();
});

it("builds the index again when memory runs out half way through a change", async () => {
    const db = new NrekiDB(":memory:");
    await db.initialize();
    const full = () => { throw new RangeError("Array buffer allocation failed"); };
    const files = (query: string) => db.searchKeywordOnly(query, 5).map(hit => hit.path);
    db.insertChunksBatch([chunk("a.ts", "first", "return ledger;")]);
    db["kwIndex"]["live"].pairs.add = full;
    expect(() => db.insertChunksBatch([chunk("b.ts", "half", "return giraffe settle;")])).toThrow("allocation");
    db.insertChunksBatch([chunk("c.ts", "later", "return settle;")]);
    expect(files("giraffe")).toEqual([]);
    expect(files("settle")).toEqual(["c.ts"]);
    db["kwIndex"]["live"].remove = full;
    db.clearChunks("c.ts");
    expect(files("ledger settle")).toEqual(["a.ts"]);
    expect(KeywordIndex.restore(db["kwIndex"].freeze()).search("settle", 5)).toEqual([]);
    db.close();
});
