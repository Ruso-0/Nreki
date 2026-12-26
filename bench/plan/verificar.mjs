// Verificación independiente del contenido en disco, tras las dos vueltas.
// Se omiten solamente la BD y la carpeta de estado en la raíz de cada copia.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { z } from "zod";
import { dir, groups, root, verify } from "./semillas.mjs";

const Fixture = z.object({ hash: z.string(), files: z.array(z.string()) });
const ts = Fixture.parse(JSON.parse(fs.readFileSync(path.resolve(dir, "../fgv2/public.fixture.json"), "utf8")));
let total = 0;
for (const { name, hash, files } of groups) {
    const base = root(name);
    /** @type {string[]} */
    const list = [];
    /** @param {string} folder */
    function scan(folder) {
        for (const item of fs.readdirSync(folder, { withFileTypes: true })) {
            if (folder === base && [".nreki", ".nreki.db"].includes(item.name)) continue;
            const file = path.join(folder, item.name);
            if (item.isDirectory()) scan(file);
            else {
                assert(item.isFile(), "Fichero inesperado en " + name);
                list.push(path.relative(base, file).replaceAll("\\", "/"));
            }
        }
    }
    scan(base);
    assert.equal(list.length, files, name);
    list.sort();
    if (name === "typescript") {
        assert.equal(hash, ts.hash);
        assert.deepEqual(list, [...ts.files].sort());
    }
    const digest = createHash("sha256");
    for (const rel of name === "typescript" ? ts.files : list) {
        digest.update(rel).update("\0").update(fs.readFileSync(path.join(base, rel))).update("\0");
    }
    assert.equal(digest.digest("hex"), hash, name);
    verify(name);
    total += files;
}
console.log("Copias y semillas verificadas:", groups.length, "archivos:", total);
