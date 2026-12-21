// Congela únicamente argumentos de context. Ni código de las sesiones ni árboles se ejecutan.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import ts from "typescript";

const [base, modo] = process.argv.slice(2);
assert(base && modo === "--59", "Uso: node bench/plan/consultas.mjs <raíz de los bancos> --59");
const dir = path.resolve(process.env.F0_DIR);
assert(dir.endsWith(path.join(".nreki", "plan")), "Las consultas privadas deben quedar en .nreki/plan");
const destino = path.join(dir, "consultas.json");
assert(!fs.existsSync(destino), "Ya hay consultas congeladas. Reutiliza consultas.json.");

// c300 registra id y formato, no el texto. Mismo recorte que evaluar-tamano.mjs.
const banco = path.resolve(base, "f0-linea-base");
const leer = file => fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "");
const preguntas = new Map(JSON.parse(leer(path.join(banco, "preguntas.json"))).map(q => [q.id, q.q]));
const c300 = path.join(base, "sonnet-voyage-20261217", "tam-out", "c300.jsonl");
const selladas = leer(c300).trim().split(/\r?\n/).map(linea => {
    const { id, form } = JSON.parse(linea);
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

const navegar = name => /^(?:mcp__nreki__)?nreki_navigate$/.test(name);
const literal = node => node && ts.isStringLiteralLike(node) ? node.text : undefined;

// En Codex las llamadas también aparecen dentro de functions.exec. Solo se inspecciona
// el AST. Se excluyen expresiones calculadas, ejemplos citados y respuestas de herramientas.
function codexJS(texto, envoltorios, capturar) {
    const archivo = ts.createSourceFile("exec.js", texto, ts.ScriptTarget.Latest);
    function visitar(node) {
        if (ts.isCallExpression(node)) {
            const fn = node.expression;
            const [a, b] = node.arguments;
            if (fn.text === "store" && literal(a)) {
                if (b?.getText(archivo).includes("nreki_navigate")) envoltorios.add(literal(a));
                else envoltorios.delete(literal(a));
            }
            const directa = ts.isPropertyAccessExpression(fn) && fn.expression.text === "tools" && navegar(fn.name.text);
            const carga = fn.expression?.text === "eval" && fn.arguments?.[0];
            const conocida = carga?.expression?.text === "load" && envoltorios.has(literal(carga.arguments[0]));
            const obj = navegar(literal(a)) ? b : directa || conocida ? a : null;
            if (obj && ts.isObjectLiteralExpression(obj)) {
                const args = Object.create(null);
                let dynamic = false;
                for (const prop of obj.properties) {
                    if (ts.isSpreadAssignment(prop) || (prop.name && ts.isComputedPropertyName(prop.name))) dynamic = true;
                    const v = prop.initializer;
                    if (!["action", "query", "terms", "token_budget", "limit"].includes(prop.name?.text)) continue;
                    if (!v) { dynamic = true; continue; }
                    args[prop.name.text] = ts.isArrayLiteralExpression(v) ? v.elements.map(literal)
                        : ts.isNumericLiteral(v) ? Number(v.text) : literal(v);
                    if (args[prop.name.text] === undefined) dynamic = true;
                }
                if (!dynamic) capturar(args);
            }
        }
        ts.forEachChild(node, visitar);
    }
    visitar(archivo);
}

const reales = [];
const totales = {};
const privada = /[a-z]:[\\/]|\\\\|(?:^|[\s"'(])(?:~?\/|~\\)|\b(?:sk-|pa-|gh[pousr]_|github_pat_|AKIA)[\w.-]{12,}|(?:password|secret|token|key)\s*[:=]\s*["']?[\w.-]{12,}|bearer\s+\S+/i;
for (const [fuente, subdir] of [["claude", ".claude/projects"], ["codex", ".codex/sessions"]]) {
    const raiz = path.join(os.homedir(), subdir);
    const vistas = new Set();
    const cuenta = totales[fuente] = { capturadas: 0, omitidas: 0, duplicadas: 0, unicas: 0 };
    function capturar(input) {
        if (input?.action !== "context") return;
        cuenta.capturadas++;
        const { query, terms, token_budget, limit } = input;
        if (typeof query !== "string" || !query.trim() || privada.test(query)
            || (terms !== undefined && (!Array.isArray(terms) || terms.some(t => typeof t !== "string" || privada.test(t))))
            || [token_budget, limit].some(n => n !== undefined && (!Number.isSafeInteger(n) || n < 1))) {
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
    for (const file of fs.readdirSync(raiz, { recursive: true }).filter(f => f.endsWith(".jsonl")).sort()) {
        const envoltorios = new Set();
        const input = fs.createReadStream(path.join(raiz, file));
        for await (const linea of createInterface({ input, crlfDelay: Infinity })) {
            if (!linea.includes("nreki_navigate") && !(linea.includes("action") && linea.includes("context"))) continue;
            let r;
            try { r = JSON.parse(linea); } catch { continue; } // Los registros activos pueden acabar a media línea.
            if (fuente === "claude" && r.type === "assistant" && Array.isArray(r.message?.content)) {
                for (const t of r.message.content) if (t?.type === "tool_use" && navegar(t.name)) capturar(t.input);
            }
            if (fuente !== "codex" || r.type !== "response_item") continue;
            const p = r.payload;
            if (p?.type === "function_call" && navegar(p.name)) {
                try { capturar(JSON.parse(p.arguments)); } catch { continue; }
            }
            if (p?.type === "custom_tool_call" && p.name === "exec" && typeof p.input === "string") {
                codexJS(p.input, envoltorios, capturar);
            }
        }
    }
    assert(cuenta.unicas > 0, "No se encontraron llamadas válidas de " + fuente);
}
fs.writeFileSync(destino, JSON.stringify({ reales, selladas, totales }) + "\n", { flag: "wx", mode: 0o600 });
console.log({ selladas: selladas.length, reales: reales.length, totales });
