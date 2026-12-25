import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { builds } from "./candidate-builds.mjs";
import { singleFile } from "./candidate-session.mjs";

/** @typedef {import("../../src/utils/json.js").Json} Json */
/** @typedef {{ root: string, files: string[], hash: string }} Fixture */
const Seed = z.object({ indexed: z.number(), seedHash: z.string(), base: z.string(), startupMs: z.number() });
/** @typedef {z.infer<typeof Seed>} SeedInfo */

/** @param {string} root @param {string} rel */
function child(root, rel) {
    const file = path.resolve(root, rel);
    assert(rel && !path.isAbsolute(rel) && !rel.startsWith("../") && rel !== ".." &&
        path.relative(root, file).split(path.sep).join("/") === rel, "Invalid fixture path");
    return file;
}

/** @param {Fixture} fixture */
export function verifyFixture({ root, files, hash }) {
    const digest = createHash("sha256");
    for (const rel of files) {
        const file = child(root, rel);
        singleFile(file);
        digest.update(rel).update("\0").update(fs.readFileSync(file)).update("\0");
    }
    assert.equal(digest.digest("hex"), hash, "Fixture changed since preparation");
}

// Set both arms' ctimes with utimes. Keep mtime and change only the age of
// last access. Nothing should read the corpus between this pass and launch.
/** @param {Pick<Fixture, "root" | "files">} fixture @param {string} access */
export function setAccess({ root, files }, access) {
    assert(["fresh", "stale"].includes(access));
    const t = performance.now();
    const targetMs = Date.now() - (access === "stale" ? 3 * 3600_000 : 0);
    for (const rel of files) {
        const file = child(root, rel);
        const stat = singleFile(file);
        fs.utimesSync(file, targetMs / 1000, stat.mtimeMs / 1000);
    }
    const probe = fs.statSync(child(root, files[0]));
    assert(Math.abs(probe.atimeMs - targetMs) < 2, "Could not set access time");
    return { access, targetMs, probeAtimeMs: probe.atimeMs, ms: performance.now() - t };
}

/** @param {string} root */
export function quarantined(root) {
    const dir = path.join(root, ".nreki", "quarantine");
    return fs.existsSync(dir) && fs.readdirSync(dir).some(name => name.startsWith(".nreki.db."));
}

// Work only on the disposable tree checked by fixture(). Keep pre-existing
// histories (including quarantine evidence) away from the next run.
/** @param {string} local @param {string} root @param {boolean} initial */
function archiveState(local, root, initial) {
    const names = initial ? [".nreki", ".nreki.db"] : [".nreki"];
    /** @type {string | undefined} */
    let saved;
    for (const name of names) {
        const file = path.join(root, name);
        const stat = fs.lstatSync(file, { throwIfNoEntry: false });
        if (!stat) continue;
        assert((name === ".nreki" ? stat.isDirectory() : stat.isFile()) && fs.realpathSync.native(file) === file);
        saved ??= fs.mkdtempSync(path.join(local, "g5-previous-"));
        fs.renameSync(file, path.join(saved, name));
    }
}

const digest = (/** @type {string} */ file) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");

/**
 * @param {string} local
 * @param {Pick<Fixture, "root" | "hash">} f
 * @param {() => Promise<{ indexed?: Json, startupMs: number }>} seedWithBase
 */
export async function installSeed(local, f, seedWithBase) {
    // SQLite paths are absolute. A signed snapshot belongs to one fixture
    // directory and one baseline revision, even for identical source bytes.
    const id = [path.basename(f.root), f.hash, builds.base.revision].join("-");
    const seed = path.join(local, "g5-" + id + ".db");
    const manifest = path.join(f.root, ".nreki.db");
    const metadata = seed + ".json";
    if (!fs.existsSync(seed)) {
        archiveState(local, f.root, true);
        const initial = await seedWithBase();
        assert(!quarantined(f.root) && singleFile(manifest).size > 0);
        const { DatabaseSync } = await import("node:sqlite");
        const db = new DatabaseSync(manifest, { readOnly: true });
        /** @type {import("node:sqlite").SQLOutputValue | undefined} */
        let indexed;
        try { indexed = db.prepare("SELECT count(*) AS n FROM files").get()?.n; }
        finally { db.close(); }
        assert(typeof indexed === "number" && indexed > 0 && indexed === initial.indexed, "Incomplete seed");
        fs.copyFileSync(manifest, seed, fs.constants.COPYFILE_EXCL);
        fs.writeFileSync(metadata, JSON.stringify({ indexed, seedHash: digest(seed),
            base: builds.base.revision, startupMs: initial.startupMs }) + "\n", { flag: "wx" });
    }
    singleFile(seed);
    singleFile(metadata);
    const info = Seed.parse(JSON.parse(fs.readFileSync(metadata, "utf8")));
    assert(info.base === builds.base.revision && info.seedHash === digest(seed), "Seed changed");
    archiveState(local, f.root, false);
    if (fs.lstatSync(manifest, { throwIfNoEntry: false })) singleFile(manifest);
    fs.copyFileSync(seed, manifest);
    return info;
}
