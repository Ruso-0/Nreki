import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { NrekiDB } from "../src/database.js";
import { KeywordIndex } from "../src/search/keyword-index.js";
import { signState } from "../src/utils/trust.js";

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
    writer.close();
    expect(fs.existsSync(file)).toBe(true);
    const build = vi.spyOn(KeywordIndex.prototype, "insert");
    return { dir, file, open, matches, build };
}

it("restores a signed snapshot with the same order, path filter and scores", async () => {
    const { open, matches, build } = await fixture();
    const db = await open();
    await db.prepareKeywordIndex();
    expect(db.searchPassages("pay overdue", 5, () => true)).toEqual(matches);
    const scope = db.chunkScope(file => file.endsWith("order.ts"));
    expect(db.searchPassages("pay overdue", 5, scope)).toHaveLength(1);
    expect(build).not.toHaveBeenCalled();
});

it.each(["corrupt", "unsigned", "other root", "version", "tokenizer", "generation", "changed rows"])(
    "rebuilds from SQL on %s", async kind => {
        const { dir, file, open, matches, build } = await fixture();
        const bytes = fs.readFileSync(file);
        if (kind === "corrupt") {
            bytes[bytes.length - 2] ^= 1;
            fs.writeFileSync(file, bytes);
        }
        if (kind === "unsigned") fs.writeFileSync(file, bytes.subarray(64));
        if (kind === "version" || kind === "tokenizer") {
            // Correct signature but wrong format: verification alone is insufficient.
            const payload = JSON.parse(bytes.toString("utf8", 64));
            if (kind === "version") payload.format++;
            else payload.tokenizer += "-previous";
            const text = JSON.stringify(payload);
            const tag = signState("keyword-snapshot", crypto.createHash("sha256").update(text).digest("hex"));
            fs.writeFileSync(file, tag + text);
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
    let restored = KeywordIndex.restore(live.freeze()!);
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
    restored = KeywordIndex.restore(restored.freeze()!);
    check();
});
