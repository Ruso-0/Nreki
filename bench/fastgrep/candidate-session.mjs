import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { checkPower } from "./candidate-windows.mjs";

// Exclusive creation is the arbiter, not an exists-then-create race. An
// interrupted measurement leaves a visible lock if the process is killed.
export function reserveMachine(local) {
    const lock = path.join(local, "MIDIENDO.lock");
    const owner = JSON.stringify({ agent: process.env.FG_AGENT || "Astra", pid: process.pid,
        start: new Date().toISOString(), id: randomBytes(12).toString("hex") }) + "\n";
    try { fs.writeFileSync(lock, owner, { flag: "wx", mode: 0o600 }); }
    catch (err) {
        if (err.code === "EEXIST") throw Error("MIDIENDO.lock exists. Another measurement may be running.");
        throw err;
    }
    function release() {
        process.off("exit", release);
        if (fs.existsSync(lock) && fs.readFileSync(lock, "utf8") === owner) fs.unlinkSync(lock);
    }
    process.once("exit", release);
    try { checkPower(); }
    catch (error) { release(); throw error; }
    return release;
}

export function singleFile(file) {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.nlink !== 1 || fs.realpathSync.native(file) !== file) {
        throw Error("Expected a regular, unlinked benchmark file");
    }
    return stat;
}

// Never copy a user's trust directory. This key is generated locally for
// disposable benchmark projects and is the only file in each new profile.
export function isolatedEnv(local, root) {
    const key = path.join(local, "g5-trust.key");
    if (!fs.existsSync(key)) fs.writeFileSync(key, randomBytes(32).toString("hex"), { flag: "wx", mode: 0o600 });
    singleFile(key);
    if (!/^[a-f0-9]{64}$/.test(fs.readFileSync(key, "utf8"))) throw Error("Bad benchmark trust key");
    const profile = fs.mkdtempSync(path.join(local, "g5-profile-"));
    fs.copyFileSync(key, path.join(profile, "trust.key"), fs.constants.COPYFILE_EXCL);
    const system = Object.fromEntries(["PATH", "SystemRoot", "WINDIR", "TEMP", "TMP", "ComSpec"]
        .filter(k => process.env[k]).map(k => [k, process.env[k]]));
    return { ...system, USERPROFILE: profile, HOME: profile, NREKI_TRUST_DIR: profile,
        NREKI_PROJECT_ROOT: root, NREKI_SEMANTIC: "off" };
}
