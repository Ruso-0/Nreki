import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { installSeed, quarantined, setAccess, verifyFixture } from "./candidate-fixture.mjs";
import { isolatedEnv, reserveMachine } from "./candidate-session.mjs";

/** @param {import("node:test").TestContext} t */
function fixture(t) {
    const local = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "fg-session-")));
    t.after(() => fs.rmSync(local, { recursive: true, force: true }));
    const root = fs.mkdtempSync(path.join(local, "fixture-public-"));
    fs.writeFileSync(path.join(root, "a.ts"), "abc");
    const hash = createHash("sha256").update("a.ts\0abc\0").digest("hex");
    return { local, f: { root, files: ["a.ts"], hash } };
}

test("a foreign lock is preserved and each new offline home gets only the benchmark key", t => {
    const { local, f } = fixture(t);
    const lock = path.join(local, "MIDIENDO.lock");
    fs.writeFileSync(lock, "someone else");
    assert.throws(() => reserveMachine(local), /MIDIENDO/);
    assert.equal(fs.readFileSync(lock, "utf8"), "someone else");
    const a = isolatedEnv(local, f.root), b = isolatedEnv(local, f.root);
    assert.notEqual(a.HOME, b.HOME);
    for (const env of [a, b]) {
        assert.equal(env.NREKI_SEMANTIC, "off");
        assert.equal(env.NREKI_TRUST_DIR, env.HOME);
        assert.equal(env.USERPROFILE, env.HOME);
        assert.equal(env.NREKI_VOYAGE_API_KEY, undefined);
        assert.deepEqual(fs.readdirSync(env.HOME), ["trust.key"]);
    }
    assert.deepEqual(fs.readFileSync(path.join(a.HOME, "trust.key")), fs.readFileSync(path.join(b.HOME, "trust.key")));
});

test("access treatments preserve mtime and bytes and reject paths outside the disposable tree", t => {
    const { f } = fixture(t);
    const file = path.join(f.root, "a.ts");
    const original = fs.statSync(file);
    const stale = setAccess(f, "stale"), fresh = setAccess(f, "fresh");
    assert(Math.abs(fresh.probeAtimeMs - stale.probeAtimeMs - 10800000) < 2000);
    assert(Math.abs(fs.statSync(file).mtimeMs - original.mtimeMs) < 1);
    verifyFixture(f);
    assert.throws(() => setAccess({ ...f, files: ["../outside"] }, "fresh"), /Invalid fixture path/);
    fs.writeFileSync(file, "changed");
    assert.throws(() => verifyFixture(f), /Fixture changed/);
});

test("two launches reuse only the baseline snapshot and preserve existing quarantine evidence", async t => {
    const { local, f } = fixture(t);
    const manifest = path.join(f.root, ".nreki.db");
    fs.writeFileSync(manifest, "foreign");
    const old = path.join(f.root, ".nreki", "quarantine");
    fs.mkdirSync(old, { recursive: true });
    fs.writeFileSync(path.join(old, ".nreki.db.old"), "old");
    assert(quarantined(f.root));
    const first = await installSeed(local, f, async () => {
        assert(!fs.existsSync(manifest));
        assert(!quarantined(f.root));
        const db = new DatabaseSync(manifest);
        db.exec("CREATE TABLE files(path TEXT); INSERT INTO files VALUES('a.ts')");
        db.close();
        return { indexed: 1, startupMs: 42 };
    });
    const before = fs.readFileSync(manifest);
    fs.writeFileSync(manifest, "changed after editing");
    assert.deepEqual(await installSeed(local, f, () => assert.fail("unexpected rebuild")), first);
    assert.deepEqual(fs.readFileSync(manifest), before);
    const archive = fs.readdirSync(local).find(s => s.startsWith("g5-previous-"));
    assert(archive);
    assert.equal(fs.readFileSync(path.join(local, archive, ".nreki", "quarantine", ".nreki.db.old"), "utf8"), "old");
});
