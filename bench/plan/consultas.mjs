// Congela únicamente argumentos de context. Ni código de las sesiones ni árboles se ejecutan.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import ts from "typescript";
import { z } from "zod";
import { setting } from "../built.mjs";

/** @typedef {import("../../src/utils/json.js").Json} Json */
/** @typedef {Json | (string | undefined)[] | Campos | undefined} Dato */
/** @typedef {{ [clave: string]: Dato }} Campos */
/** @param {Dato} value @returns {value is Campos} */
const esObjeto = value => typeof value === "object" && value !== null && !Array.isArray(value);
const Preguntas = z.array(z.object({ id: z.string(), q: z.string() }));
const Sellada = z.object({ id: z.string(), form: z.string() });

const [base, modo] = process.argv.slice(2);
assert(base && modo === "--59", "Uso: node bench/plan/consultas.mjs <raíz de los bancos> --59");
const dir = path.resolve(setting("F0_DIR"));
assert(dir.endsWith(path.join(".nreki", "plan")), "Las consultas privadas deben quedar en .nreki/plan");
const destino = path.join(dir, "consultas.json");
assert(!fs.existsSync(destino), "Ya hay consultas congeladas. Reutiliza consultas.json.");

// c300 registra id y formato, no el texto. Mismo recorte que evaluar-tamano.mjs.
const banco = path.resolve(base, "f0-linea-base");
const leer = (/** @type {string} */ file) => fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "");
const preguntas = new Map(Preguntas.parse(JSON.parse(leer(path.join(banco, "preguntas.json")))).map(q => [q.id, q.q]));
const c300 = path.join(base, "sonnet-voyage-20261217", "tam-out", "c300.jsonl");
const selladas = leer(c300).trim().split(/\r?\n/).map(linea => {
    const { id, form } = Sellada.parse(JSON.parse(linea));
    assert(form === "titulo" || form === "completo");
    const q = preguntas.get(id);
    assert(q, "Falta una pregunta sellada");
    const titulo = q.split("\n").map(l => l.replace(/^#+\s*/, "").trim()).find(l => l.length >= 12) ?? q.slice(0, 200);
    const query = form === "titulo" ? titulo.slice(0, 300) : q.slice(0, 12000);
    const nombre = id.replace(/[^\w.-]/g, "_").slice(0, 90);
    assert(nombre && nombre !== ".." && nombre !== ".");
    return { id, form, fuente: "c300", arbol: path.join(banco, "arboles", nombre), args: { action: "context", query } };
});
assert.equal(selladas.length, 118);
assert.equal(new Set(selladas.map(r => r.id)).size, 59);
assert.equal(new Set(selladas.map(r => r.arbol)).size, 59);
assert.equal(new Set(selladas.map(r => r.id + ":" + r.form)).size, 118);

const navegar = (/** @type {Dato} */ name) => /^(?:mcp__nreki__)?nreki_navigate$/.test(String(name));
const literal = (/** @type {ts.Node | undefined} */ node) => node && ts.isStringLiteralLike(node) ? node.text : undefined;
// El texto de un nombre o de un literal, sea el que sea.
const textoDe = (/** @type {ts.Node} */ node) =>
    ts.isIdentifier(node) || ts.isPrivateIdentifier(node) || ts.isLiteralExpression(node) ? node.text : undefined;
const llamada = (/** @type {ts.Node} */ node) => ts.isCallExpression(node) || ts.isNewExpression(node) ? node : undefined;

// En Codex las llamadas también aparecen dentro de functions.exec. Solo se inspecciona
// el AST. Se excluyen expresiones calculadas, ejemplos citados y respuestas de herramientas.
/** @param {string} texto @param {Set<string | undefined>} envoltorios @param {(input: Campos) => void} capturar */
function codexJS(texto, envoltorios, capturar) {
    const archivo = ts.createSourceFile("exec.js", texto, ts.ScriptTarget.Latest);
    /** @param {ts.Node} node */
    function visitar(node) {
        if (ts.isCallExpression(node)) {
            const fn = node.expression;
            const [a, b] = node.arguments;
            if (textoDe(fn) === "store" && literal(a)) {
                if (b?.getText(archivo).includes("nreki_navigate")) envoltorios.add(literal(a));
                else envoltorios.delete(literal(a));
            }
            const directa = ts.isPropertyAccessExpression(fn) && textoDe(fn.expression) === "tools" && navegar(fn.name.text);
            const evaluada = llamada(fn);
            const carga = evaluada && textoDe(evaluada.expression) === "eval" ? evaluada.arguments?.[0] : undefined;
            const cargada = carga && llamada(carga);
            const conocida = cargada && textoDe(cargada.expression) === "load"
                && envoltorios.has(literal(cargada.arguments?.[0]));
            const obj = navegar(literal(a)) ? b : directa || conocida ? a : null;
            if (obj && ts.isObjectLiteralExpression(obj)) {
                /** @type {Record<string, string | number | (string | undefined)[] | undefined>} */
                const args = {};
                let dynamic = false;
                for (const prop of obj.properties) {
                    if (ts.isSpreadAssignment(prop) || (prop.name && ts.isComputedPropertyName(prop.name))) dynamic = true;
                    const v = ts.isPropertyAssignment(prop) ? prop.initializer : undefined;
                    const clave = prop.name && textoDe(prop.name);
                    if (!clave || !["action", "query", "terms", "token_budget", "limit"].includes(clave)) continue;
                    if (!v) { dynamic = true; continue; }
                    args[clave] = ts.isArrayLiteralExpression(v) ? v.elements.map(literal)
                        : ts.isNumericLiteral(v) ? Number(v.text) : literal(v);
                    if (args[clave] === undefined) dynamic = true;
                }
                if (!dynamic) capturar(args);
            }
        }
        ts.forEachChild(node, visitar);
    }
    visitar(archivo);
}

/** @type {{ fuente: string, args: Campos }[]} */
const reales = [];
/** @type {Record<string, { capturadas: number, omitidas: number, duplicadas: number, unicas: number }>} */
const totales = {};
const privada = /[a-z]:[\\/]|\\\\|(?:^|[\s"'(])(?:~?\/|~\\)|\b(?:sk-|pa-|gh[pousr]_|github_pat_|AKIA)[\w.-]{12,}|(?:password|secret|token|key)\s*[:=]\s*["']?[\w.-]{12,}|bearer\s+\S+/i;
for (const [fuente, subdir] of [["claude", ".claude/projects"], ["codex", ".codex/sessions"]]) {
    const raiz = path.join(os.homedir(), subdir);
    /** @type {Set<string>} */
    const vistas = new Set();
    const cuenta = totales[fuente] = { capturadas: 0, omitidas: 0, duplicadas: 0, unicas: 0 };
    /** @param {Dato} input */
    function capturar(input) {
        if (!esObjeto(input) || input.action !== "context") return;
        cuenta.capturadas++;
        const { query, terms, token_budget, limit } = input;
        if (typeof query !== "string" || !query.trim() || privada.test(query)
            || (terms !== undefined && (!Array.isArray(terms) || terms.some(t => typeof t !== "string" || privada.test(t))))
            || [token_budget, limit].some(n => n !== undefined && (!Number.isSafeInteger(n) || Number(n) < 1))) {
            cuenta.omitidas++;
            return;
        }
        const args = { action: "context", query, terms, token_budget, limit };
        const clave = JSON.stringify(args);
        if (vistas.has(clave)) { cuenta.duplicadas++; return; }
        vistas.add(clave);
        reales.push({ fuente, args });
        cuenta.unicas++;
    }
    for (const file of fs.readdirSync(raiz, { recursive: true, encoding: "utf8" }).filter(f => f.endsWith(".jsonl")).sort()) {
        /** @type {Set<string | undefined>} */
        const envoltorios = new Set();
        const input = fs.createReadStream(path.join(raiz, file));
        for await (const linea of createInterface({ input, crlfDelay: Infinity })) {
            if (!linea.includes("nreki_navigate") && !(linea.includes("action") && linea.includes("context"))) continue;
            /** @type {Json} */
            let r;
            try { r = JSON.parse(linea); } catch { continue; } // Los registros activos pueden acabar a media línea.
            if (r === null) throw Error("Línea nula en " + file);
            if (!esObjeto(r)) continue;
            const { message } = r;
            if (fuente === "claude" && r.type === "assistant" && esObjeto(message) && Array.isArray(message.content)) {
                for (const t of message.content) if (esObjeto(t) && t.type === "tool_use" && navegar(t.name)) capturar(t.input);
            }
            if (fuente !== "codex" || r.type !== "response_item") continue;
            const p = r.payload;
            if (!esObjeto(p)) continue;
            if (p.type === "function_call" && navegar(p.name)) {
                try { capturar(JSON.parse(String(p.arguments))); } catch { continue; }
            }
            if (p.type === "custom_tool_call" && p.name === "exec" && typeof p.input === "string") {
                codexJS(p.input, envoltorios, capturar);
            }
        }
    }
    assert(cuenta.unicas > 0, "No se encontraron llamadas válidas de " + fuente);
}
fs.writeFileSync(destino, JSON.stringify({ reales, selladas, totales }) + "\n", { flag: "wx", mode: 0o600 });
console.log({ selladas: selladas.length, reales: reales.length, totales });
