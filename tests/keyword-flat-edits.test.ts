import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { expect, it } from "vitest";
import { NrekiDB } from "../src/database.js";
import { NrekiEngine } from "../src/engine.js";
import { FEW_FILES, KeywordIndex } from "../src/search/keyword-index.js";
import { defined } from "./defined.js";

// Fresh postings in SQL discovery order. Never restore a snapshot on the reference side.
function rebuild(db: NrekiDB): KeywordIndex {
    const fresh = new KeywordIndex();
    const rows = db["db"].exec(
        "SELECT id,path,shorthand,raw_code,node_type,symbol_name,context_comment FROM chunks ORDER BY id",
    )[0]?.values ?? [];
    for (const [id, file, shorthand, body, kind, symbol, comment] of rows) {
        const header = db["keywordHeader"](String(file), String(shorthand), String(symbol), String(comment ?? ""));
        fresh.insert(Number(id), header, String(file), db["keywordPassages"](String(body), String(kind)));
    }
    return fresh;
}

function roundTrip(db: NrekiDB): void {
    const frozen = db["kwIndex"].freeze();
    if (!frozen) throw Error("small test corpus was not frozen");
    db["kwIndex"] = KeywordIndex.restore(frozen);
}

const admitted = (file: string) => path.basename(file) !== "denied.ts";

it("collects permitted file maxima before cutting passages, without changing the rows", () => {
    const fresh = new KeywordIndex();
    for (let i = 1; i <= 330; i++) fresh.insert(i, "apple", `a/${i}.ts`, ["apple"]);
    fresh.insert(331, "apple", "a/1.ts", ["pear", "apple pear"]);
    for (const index of [fresh, KeywordIndex.restore(fresh.freeze())]) {
        const query = "apple pear", accepts = (id: number) => id !== 3;
        const all = index.searchPassages(query, 1000, accepts);
        const best = new Map<string, number>();
        const rows = index.searchPassages(query, 320, accepts, best);
        expect(rows).toStrictEqual(index.searchPassages(query, 320, accepts));
        expect(rows).toStrictEqual(all.slice(0, 320));
        expect(best.size).toBe(329);
        expect(best.has("a/3.ts")).toBe(false);
        expect(best.get("a/330.ts")).toBe(defined(all.at(-1)).score);
        expect(best.get("a/1.ts")).toBe(all[0].score);
        index.searchPassages("pear", 1);
        expect(index.searchPassages(query, 0, accepts, new Map())).toEqual([]);
    }
});

it("counts the files of many rows, with some of them edited after packing", () => {
    const fresh = new KeywordIndex();
    for (let i = 1; i <= 70; i++) fresh.insert(i, "apple", `a/${i % 7}.ts`, ["apple", "pear"]);
    for (const index of [fresh, KeywordIndex.restore(fresh.freeze())]) {
        const ids = Array.from({ length: 70 }, (_, i) => i + 1);
        for (const edited of ["none", "a/3.ts", "a/6.ts"]) {
            // An edit gives new ids to every row of the file.
            for (const id of ids.filter(id => index.pathOf(id) === edited)) {
                index.delete(id);
                index.insert(ids[ids.indexOf(id)] = id + 100, "apple", edited, ["apple", "pear"]);
            }
            for (const rows of [ids, ids.slice(5, 7), ids.slice(4, 7), ids.slice(3, 7), ids.filter(id => id % 7 === 3), [...ids].reverse(), [999], []]) {
                const files = [...new Set(rows.flatMap(id => index.pathOf(id) ?? []))];
                expect(index.filesOf(rows)).toEqual({ count: files.length, files: files.length <= FEW_FILES ? files : [] });
            }
        }
    }
});

function compare(db: NrekiDB, queries: string[], step: string, limit = 320): void {
    const fresh = rebuild(db);
    const live = db["kwIndex"];
    const scope = db.chunkScope(admitted);
    for (const query of queries) {
        // Filter the *complete* ranking of the reconstruction, then take the first K.
        // This catches applying the cap before checking ownership, and ties at K.
        const passages = fresh.searchPassages(query, 10_000);
        const rows = fresh.search(query, 10_000);
        for (const filter of [undefined, scope]) {
            const keep = ({ rowid }: { rowid: number }) => !filter || admitted(defined(fresh.pathOf(rowid)));
            const label = `${step}: ${query} (${filter ? "filtered" : "all"})`;
            expect(live.searchPassages(query, limit, filter), label).toStrictEqual(passages.filter(keep).slice(0, limit));
            expect(live.search(query, limit, filter), label).toStrictEqual(rows.filter(keep).slice(0, limit));
        }
    }
}

it("keeps discovery order through the 320th tie, filtering before limiting", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "keyword-flat-"));
    const db = new NrekiDB(":memory:", root);
    try {
        await db.initialize();
        const ids: number[] = [];
        for (let i = 0; i < 416; i++) {
            const file = path.join(root, i < 64 ? "denied.ts" : "public.ts");
            const pair = i % 4 < 2 ? "settle invoice" : "invoice settle";
            ids.push(db.insertChunk(file, "fn", pair + (i % 2 ? " alpha" : " beta"), "function", 1, 1));
        }
        await db.prepareKeywordIndex();
        const full = rebuild(db).searchPassages("alpha beta", 1000, id => id > ids[63]);
        expect(full).toHaveLength(352);
        expect(new Set(full.map(hit => hit.score)).size).toBe(1);
        expect(full[0].rowid).toBe(ids[65]); // alpha is discovered before beta, despite the lower beta id.
        compare(db, ["alpha beta", "settle invoice"], "built");
        roundTrip(db);
        compare(db, ["alpha beta", "settle invoice"], "restored");
    } finally {
        db.close();
        fs.rmSync(root, { recursive: true, force: true });
    }
});

it("matches a SQL rebuild after every seeded insert, replacement, deletion and restore", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "keyword-flat-"));
    const db = new NrekiDB(":memory:", root);
    let seed = 0x51dfe;
    const pick = (n: number) => {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return Math.floor(seed * n / 2 ** 32);
    };
    const phrases = ["settle invoice", "invoice settle", "saldo máximo", "pay pay", "splitAccount"];
    const write = (file: string, long: boolean) => {
        const phrase = phrases[pick(phrases.length)];
        const text = long ? (phrase + " ".repeat(800) + "\r\n").repeat(3) + "last passage" : phrase;
        db.insertChunk(file, "fn", text, "function", 1, long ? 4 : 1, 0, text.length, "ledger", phrase);
    };
    const active = ["denied.ts", "first.ts", "second.ts"].map(name => path.join(root, name));
    const queries = [...phrases, "last passage", "ledger"];
    try {
        await db.initialize();
        active.forEach((file, i) => write(file, i === 1));
        db.insertChunk(active[0], "fn", "hidden", "function", 1, 1);
        db.insertChunk(path.join(root, "fixed.ts"), "fn", "unqueried pair", "function", 1, 1);
        await db.prepareKeywordIndex();
        compare(db, queries, "initial");
        for (let turn = 0; turn < 6; turn++) {
            roundTrip(db);
            compare(db, queries, `restore ${turn}`);
            const added = path.join(root, `new${turn}.ts`);
            active.push(added);
            write(added, pick(2) === 0);
            compare(db, queries, `insert ${turn}`);
            const edited = active[pick(active.length)];
            db.clearChunks(edited);
            write(edited, pick(2) === 0);
            compare(db, queries, `replace ${turn}`);
            const [removed] = active.splice(pick(active.length), 1);
            db.clearChunks(removed);
            compare(db, queries, `delete ${turn}`);
            if (turn === 2) {
                db["kwIndexLoaded"] = false;
                await db.prepareKeywordIndex();
                compare(db, queries, "rebuilt");
            }
        }
        // A list never looked up in the restored index must survive re-freezing too.
        roundTrip(db);
        compare(db, [...queries, "unqueried pair"], "final restore");
    } finally {
        db.close();
        fs.rmSync(root, { recursive: true, force: true });
    }
});

it("keeps the merged process's new ids, scores, permissions and order across restores", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "keyword-flat-peer-"));
    const engine = new NrekiEngine({ watchPaths: [root], dbPath: path.join(root, "shared.db") });
    const db = engine["db"];
    const queries = ["purple", "amber", "settle invoice", "restricted"];
    try {
        fs.writeFileSync(path.join(root, "peer.ts"), "export const purple = 'settle invoice';\n");
        fs.writeFileSync(path.join(root, "local.ts"), "export const local = 'invoice settle';\n");
        await engine.ensureIndexed();
        db.save();
        await db.prepareKeywordIndex();
        roundTrip(db);
        compare(db, queries, "before merge");
        const peer = `
            import fs from "node:fs";
            import path from "node:path";
            import { NrekiEngine } from "./src/engine.ts";
            const root = process.argv[1];
            const other = new NrekiEngine({ watchPaths: [root], dbPath: path.join(root, "shared.db") });
            try {
                await other.ensureIndexed();
                for (const [name, body] of [["peer.ts", "amber"], ["denied.ts", "restricted"]]) {
                    const file = path.join(root, name);
                    fs.writeFileSync(file, "export const " + body + " = 'settle invoice';\\n");
                    await other.indexFile(file);
                }
            } finally { other.shutdown(); }
        `;
        execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", peer, root], {
            cwd: new URL("../", import.meta.url), stdio: "pipe",
            env: { ...process.env, NREKI_SEMANTIC: "off", NREKI_VOYAGE_API_KEY: "", VOYAGE_API_KEY: "" },
        });
        const adopt = db["importPeerFile"];
        db["importPeerFile"] = function (other, file, current) {
            if (file.endsWith("peer.ts")) throw new Error("interrupted after local deletion");
            return adopt.call(this, other, file, current);
        };
        try {
            expect(() => db.save()).toThrow("interrupted after local deletion");
        } finally {
            db["importPeerFile"] = adopt;
        }
        await db.prepareKeywordIndex();
        compare(db, queries, "rolled back");
        db.save();
        await db.prepareKeywordIndex();
        const all = await engine.passageIndex(() => true);
        expect(all.byWords("purple", 160)).toHaveLength(0);
        expect(all.byWords("amber", 160).length).toBeGreaterThan(0);
        expect(all.byWords("restricted", 160).length).toBeGreaterThan(0);
        expect((await engine.passageIndex(admitted)).byWords("restricted", 160)).toHaveLength(0);
        compare(db, queries, "merged");
        roundTrip(db);
        compare(db, queries, "merged and restored");
    } finally {
        engine.shutdown();
        fs.rmSync(root, { recursive: true, force: true });
    }
}, 20_000);
