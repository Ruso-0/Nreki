import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { writeKeywords } from "../src/search/keyword-snapshot.js";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { NrekiDB } from "../src/database.js";
import { FlatKeywords } from "../src/search/keyword-flat.js";
import { KeywordIndex } from "../src/search/keyword-index.js";
import { signState } from "../src/utils/trust.js";
import { numberIn, objectIn, textIn } from "./json-file.js";
import { defined } from "./defined.js";

const cleanup: Array<() => void> = [];
afterEach(() => {
    vi.restoreAllMocks();
    for (const close of cleanup.reverse()) close();
    cleanup.length = 0;
});

async function fixture() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-snapshot-"));
    cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const dbPath = path.join(dir, ".nreki.db");
    const file = path.join(dir, ".nreki", "keyword.snapshot");
    const open = async (root = dir) => {
        const db = new NrekiDB(dbPath, root);
        await db.initialize();
        cleanup.push(() => db.close());
        return db;
    };
    const writer = await open();
    for (const name of ["invoice", "order"]) {
        const code = "export function settleInvoice() { return 'pay overdue'; }";
        writer.insertChunk(path.join(dir, name + ".ts"), name, code, "function", 1, 1);
    }
    await writer.prepareKeywordIndex();
    const matches = writer.searchPassages("pay overdue", 5, () => true);
    expect(matches).toHaveLength(2);
    writer.save();
    // Publication must happen in idle slices, even for a client that never sends shutdown.
    await vi.waitFor(() => expect(fs.existsSync(file)).toBe(true), { timeout: 5_000 });
    writer.close();
    const build = vi.spyOn(KeywordIndex.prototype, "insert");
    return { dir, file, open, matches, build };
}

it("postpones an idle publication on the next lookup", async () => {
    const { open } = await fixture();
    const db = await open();
    await db.prepareKeywordIndex();
    db["restoredGeneration"] = null;
    db["scheduleKeywords"]();
    const timer = db["keywordTimer"];
    if (!timer) throw Error("expected an idle writer");
    const refresh = vi.spyOn(timer, "refresh");
    await db.prepareKeywordIndex();
    expect(refresh).toHaveBeenCalledOnce();
    expect(db["keywordTimer"]).toBe(timer);
    expect(db["keywordWriter"]).toBeUndefined();
});

it("restores a signed snapshot with the same order, path filter and scores", async () => {
    const { open, matches, build } = await fixture();
    const db = await open();
    await db.prepareKeywordIndex();
    expect(db.searchPassages("pay overdue", 5, () => true)).toEqual(matches);
    const scope = db.chunkScope(file => file.endsWith("order.ts"));
    expect(db.searchPassages("pay overdue", 5, scope)).toHaveLength(1);
    expect(build).not.toHaveBeenCalled();
});

it("keeps a chunk inserted while restoring a verified snapshot", async () => {
    const { dir, open } = await fixture();
    const db = await open();
    const file = path.join(dir, "refund.ts");
    // Interleave the edit after verification, before the flat index becomes live.
    // Without a save the persisted keyword_generation is still the same.
    const prepare = FlatKeywords.prototype.prepare;
    vi.spyOn(FlatKeywords.prototype, "prepare").mockImplementationOnce(function (this: FlatKeywords) {
        db.insertChunk(file, "refund", "function reimburse() {}", "function", 1, 1);
        return prepare.call(this);
    });
    await db.prepareKeywordIndex();
    expect(db.searchPassages("reimburse", 5, () => true).map(hit => hit.row.path)).toEqual([file]);
    expect(db.searchPassages("pay overdue", 5, () => true)).toHaveLength(2);
});

it.each(["corrupt", "truncated", "unsigned", "other root", "version", "tokenizer", "generation", "changed rows"])(
    "rebuilds from SQL on %s", async kind => {
        const { dir, file, open, matches, build } = await fixture();
        const bytes = fs.readFileSync(file);
        if (kind === "corrupt") {
            bytes[bytes.length - 2] ^= 1;
            fs.writeFileSync(file, bytes);
        }
        if (kind === "truncated") fs.writeFileSync(file, bytes.subarray(0, bytes.length - 8));
        if (kind === "unsigned") fs.writeFileSync(file, bytes.subarray(64));
        if (kind === "version" || kind === "tokenizer") {
            // Correct signature but wrong format: verification alone is insufficient.
            const end = 68 + bytes.readUInt32LE(64);
            const payload = objectIn(JSON.parse(bytes.toString("utf8", 68, end)));
            if (kind === "version") payload.format = numberIn(payload, "format") + 1;
            else payload.tokenizer = "x" + textIn(payload, "tokenizer").slice(1);
            expect(bytes.write(JSON.stringify(payload), 68)).toBe(end - 68);
            const hash = crypto.createHash("sha256").update(bytes.subarray(64)).digest("hex");
            bytes.write(signState("keyword-snapshot", hash), 0);
            fs.writeFileSync(file, bytes);
        }
        const db = await open(kind === "other root" ? path.join(dir, "other") : dir);
        if (kind === "generation") db.setMetadata("keyword_generation", crypto.randomUUID());
        if (kind === "changed rows") {
            // Same ids and generation, different lexical input.
            db["db"].run("UPDATE chunks SET raw_code = 'cancel immediately'");
        }
        await db.prepareKeywordIndex();
        expect(build).toHaveBeenCalledTimes(2);
        if (kind === "changed rows") {
            expect(db.searchPassages("cancel", 5, () => true)).toHaveLength(2);
        } else {
            expect(db.searchPassages("pay overdue", 5, () => true)).toEqual(matches);
        }
    },
);

it("keeps multiple passages, ties, deletes, reinsertions and bigram scores across saves", () => {
    const live = new KeywordIndex();
    live.insert(1, "pagar", "one.ts", ["saldo máximo", "pay invoice", "repeat repeat"]);
    live.insert(2, "pagar", "two.ts", ["pay invoice"]);
    live.insert(3, "pagar", "three.ts", ["invoice pay"]);
    let restored = KeywordIndex.restore(live.freeze());
    const check = () => {
        for (const query of ["pagar", "pay invoice", "repeat", "saldo máximo"]) {
            expect(restored.searchPassages(query, 50)).toEqual(live.searchPassages(query, 50));
            expect(restored.search(query, 50)).toEqual(live.search(query, 50));
        }
    };
    check();
    for (const index of [live, restored]) {
        index.delete(1);
        index.insert(4, "pagar", "four.ts", ["pay invoice", "saldo máximo"]);
    }
    check();
    restored = KeywordIndex.restore(restored.freeze());
    check();
});

it("ignores a temporary left by a process interrupted before publication", async () => {
    const { file, open, matches, build } = await fixture();
    fs.unlinkSync(file); // No previous generation to reuse.
    const child = `
        import { writeKeywords } from "./src/search/keyword-snapshot.ts";
        import { KeywordIndex } from "./src/search/keyword-index.ts";
        const index = new KeywordIndex();
        index.insert(1, "interrupted", "pending.ts");
        const writer = writeKeywords(process.argv[1], {
            root: "test", owner: "test", schema: "test", generation: "test", rows: "test",
        }, index.freeze(), () => true, () => false);
        if (writer.next().done) process.exit(1);
        process.exit(0); // Do not unwind the generator or publish the signature.
    `;
    execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", child, file], {
        cwd: new URL("../", import.meta.url), stdio: "pipe",
        env: { ...process.env, NREKI_SEMANTIC: "off", NREKI_VOYAGE_API_KEY: "", VOYAGE_API_KEY: "" },
    });
    expect(fs.readdirSync(path.dirname(file)).some(f => f.endsWith(".tmp"))).toBe(true);
    expect(fs.existsSync(file)).toBe(false);
    const db = await open();
    await db.prepareKeywordIndex();
    expect(build).toHaveBeenCalledTimes(2);
    expect(db.searchPassages("pay overdue", 5, () => true)).toEqual(matches);
});

it("does not publish a stale index over a peer's newer database", async () => {
    const { dir, file, open } = await fixture();
    const old = await open();
    await old.prepareKeywordIndex();
    old["restoredGeneration"] = null;
    const pending = old["saveKeywords"]();
    expect(pending.next().done).toBe(false);
    const before = fs.readFileSync(file);
    const peer = await open();
    await peer.prepareKeywordIndex();
    peer.insertChunk(path.join(dir, "peer.ts"), "peer", "function marker() {}", "function", 1, 1);
    peer.save();
    await vi.waitFor(() => expect(fs.readFileSync(file).equals(before)).toBe(false), { timeout: 5000 });
    const newer = fs.readFileSync(file);
    for (const _ of pending) { /* complete the old writer after the peer commits */ }
    expect(fs.readFileSync(file)).toEqual(newer);
    const fresh = await open();
    await fresh.prepareKeywordIndex();
    expect(fresh.searchPassages("marker", 10, () => true)).toHaveLength(1);
    expect(fresh["restoredGeneration"]).toBeTruthy();
});

it("hashes the bytes after NUL and preserves the SQL projection on a fresh build", async () => {
    const { dir, file, open } = await fixture();
    const db = await open();
    await db.prepareKeywordIndex();
    const before = fs.readFileSync(file);
    db.insertChunk(path.join(dir, "nul.ts"), "fn", "alpha\0bravo", "function", 1, 1);
    db.save();
    await vi.waitFor(() => expect(fs.readFileSync(file).equals(before)).toBe(false), { timeout: 5000 });
    const restored = await open();
    await restored.prepareKeywordIndex();
    expect(restored["restoredGeneration"]).toBeTruthy();
    const withNul = fs.readFileSync(file);
    const fresh = await open();
    fs.unlinkSync(file);
    await fresh.prepareKeywordIndex();
    expect(restored.searchPassages("bravo", 10, () => true)).toEqual(fresh.searchPassages("bravo", 10, () => true));
    const other = await open();
    fs.writeFileSync(file, withNul);
    other["db"].run("UPDATE chunks SET raw_code = ? WHERE path = ?", ["alpha\0delta", path.join(dir, "nul.ts")]);
    await other.prepareKeywordIndex();
    expect(other["restoredGeneration"]).toBeNull();
});

it("cancels an in-flight save when the committed revision changes", async () => {
    const { open, file } = await fixture();
    const db = await open();
    await db.prepareKeywordIndex();
    const previous = fs.readFileSync(file);
    const identity = defined(db["keywordOwner"]());
    let current = true;
    const steps = writeKeywords(file, { ...identity, rows: "test" }, db["kwIndex"].freeze(), () => current, () => false);
    expect(steps.next().done).toBe(false);
    current = false;
    expect(steps.next().done).toBe(true);
    expect(fs.readFileSync(file)).toEqual(previous);
    expect(fs.readdirSync(path.dirname(file)).some(f => f.endsWith(".tmp"))).toBe(false);
});
