// Preload privado de la prueba MCP. Fijar el texto del recibo DESPUÉS de
// componer la respuesta no sirve: su longitud o200k ya consumió presupuesto.
// No tocar el generador aleatorio global ni el registro de rangos/autorizaciones.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { load } from "../built.mjs";
import { dir, groups, root, corpus, sha, Saved } from "./semillas.mjs";

const Meta = z.object({ corpus: z.string() });
const Receipts = z.object({ corpus: z.string(), prefixes: z.record(z.string(), z.string()) });

const file = path.join(dir, "recibos.json");
if (path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    const source = process.argv[2];
    assert(source && /^[a-z0-9-]+$/.test(source));
    const folder = path.join(dir, "referencias", source);
    const meta = Meta.parse(JSON.parse(fs.readFileSync(path.join(folder, "totales.json"), "utf8")));
    assert.equal(meta.corpus, sha(corpus));
    /** @type {Record<string, string>} */
    const prefixes = {};
    for (const list of ["respuestas.jsonl", "plazos.jsonl"]) {
        const lines = fs.readFileSync(path.join(folder, list), "utf8").split("\n").filter(Boolean);
        for (const line of lines) {
            const { name, args, response } = Saved.parse(JSON.parse(line));
            if (args.action !== "context") continue;
            for (const part of response.result.content) {
                const match = part.text?.match(/^Read receipt: ([0-9a-f]{10})-\d+\r?$/m);
                if (!match) continue;
                prefixes[name] ??= match[1];
                assert.equal(prefixes[name], match[1]);
            }
        }
    }
    const observed = Object.keys(prefixes).length;
    for (const { name } of groups) prefixes[name] ??= randomBytes(5).toString("hex");
    fs.writeFileSync(file, JSON.stringify({ corpus: meta.corpus, source, prefixes }), { flag: "wx", mode: 0o600 });
    console.log("Prefijos observados:", observed, "de", groups.length);
} else {
    const name = path.basename(process.cwd());
    assert.equal(process.cwd(), root(name));
    assert.equal(process.env.NREKI_PROJECT_ROOT, process.cwd());
    assert.equal(process.env.NREKI_SEMANTIC, "off");
    const saved = Receipts.parse(JSON.parse(fs.readFileSync(file, "utf8")));
    assert.equal(saved.corpus, sha(corpus));
    const fixed = saved.prefixes[name];
    assert(/^[0-9a-f]{10}$/.test(fixed));
    const { SessionOutput } = await load(new URL("../../dist/", import.meta.url), "session-output.js");
    const remember = SessionOutput.prototype.remember;
    /** @this {InstanceType<typeof SessionOutput>} @param {Parameters<typeof remember>} args */
    SessionOutput.prototype.remember = function (...args) {
        assert(Object.hasOwn(this, "prefix"));
        this["prefix"] = fixed;
        const receipt = remember.apply(this, args);
        assert(receipt.startsWith(fixed + "-"));
        return receipt;
    };
}
