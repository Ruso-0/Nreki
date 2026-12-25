import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as estimator from "../src/utils/token-estimator.js";
import { NrekiEngine } from "../src/engine.js";
import { handleContext } from "../src/handlers/context-pack.js";
import { searchTerms } from "../src/handlers/context-terms.js";
import { readContextList } from "./context-list-reader.js";
import type { NavigateParams } from "../src/router.js";
import { KeywordIndex, splitPassages } from "../src/search/keyword-index.js";
import { SessionOutput } from "../src/session-output.js";
import { estimateTokens } from "../src/utils/token-estimator.js";
import { defined } from "./defined.js";
import { partsOf } from "./router-parts.js";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

async function project(files: Record<string, string>) {
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "nreki-context-terms-")));
    const write = (rel: string, text: string) => {
        fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
        fs.writeFileSync(path.join(root, rel), text);
    };
    for (const [rel, text] of Object.entries(files)) write(rel, text);
    const engine = new NrekiEngine({ watchPaths: [root], dbPath: path.join(root, ".nreki.db") });
    cleanups.push(() => { engine.shutdown(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }); });
    await engine.initialize();
    await engine.indexDirectory(root);
    const sessionOutput = new SessionOutput();
    const ask = async (params: Partial<NavigateParams>) =>
        (await handleContext({ action: "context", ...params }, partsOf(engine, { sessionOutput }))).content[0].text;
    return { root, engine, sessionOutput, write, ask };
}

/** A page as React projects write them: one component of several hundred lines. */
const filler = (n: number, tag: string) => Array.from({ length: n }, (_, i) => `      <p className="row-${tag}-${i}">Line ${i} of the ${tag} block</p>`).join("\n");
const page = `export function ComplaintsPage() {
  const [form, setForm] = useState(emptyForm)
  const validateForm = () => {
    if (!form.name.trim()) return 'Name is required'
    if (form.ruc && !/^\\d{11}$/.test(form.ruc)) return 'El RUC debe tener 11 digitos'
    return null
  }
  return (
    <main>
${filler(150, "first")}
      <h1>Libro de Reclamaciones</h1>
${filler(150, "second")}
      <button onClick={() => setForm(resetComplaintDraft(form))}>Discard</button>
    </main>
  )
}
`;
const others = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`src/pages/Other${i}.tsx`,
    `export function Other${i}() {\n  const list = loadRows(${i})\n  return <Table rows={list} title="Form ${i}" />\n}\n`]));

describe("the whole body of a long function can be found", () => {
    it("finds text far beyond the first 4,000 characters", async () => {
        const { engine, root } = await project({ "src/pages/ComplaintsPage.tsx": page, ...others });
        expect(page.indexOf("Libro de Reclamaciones")).toBeGreaterThan(4000);
        for (const query of ["libro de reclamaciones", "reset complaint draft discard"]) {
            const [first] = await engine.search(query, 5);
            expect(path.relative(root, first.path).replace(/\\/g, "/"), query).toBe("src/pages/ComplaintsPage.tsx");
        }
    });

    it("counts a word once per function, and forgets every passage on delete", () => {
        const index = new KeywordIndex();
        index.insert(1, "alpha", "a.ts", ["ledger total", "ledger balance", "ledger refund"]);
        index.insert(2, "beta", "b.ts", ["invoice total"]);
        expect(index.search("ledger", 10)).toHaveLength(1);
        expect(index.searchPassages("refund", 10)).toMatchObject([{ rowid: 1, passage: 2 }]);
        const alone = new KeywordIndex();
        alone.insert(2, "beta", "b.ts", ["invoice total"]);
        index.delete(1);
        expect(index.searchPassages("ledger refund", 10)).toEqual([]);
        expect(index.search("total", 10)).toEqual(alone.search("total", 10));
    });

    it("passages cover every line once, also with CRLF", () => {
        for (const code of [page, page.replace(/\n/g, "\r\n")]) {
            const parts = splitPassages(code);
            expect(parts.length).toBeGreaterThan(5);
            expect(parts.map(p => p.text).join("\n")).toBe(page);
            for (const p of parts) expect(page.split("\n")[p.first]).toBe(p.text.split("\n")[0]);
        }
    });

    it("drops the half line ending that a chunk cut from a CRLF file keeps, without moving a cut", () => {
        expect(splitPassages("app.get('/a', a);\r\napp.get('/b', b);\r")).toEqual([{ first: 0, text: "app.get('/a', a);\napp.get('/b', b);" }]);
        // The second passage is exactly at the size limit, so counting the \r cuts it once more. Saved indexes number
        // their passages with that cut: it has to stay where it was.
        const code = `${"a".repeat(1000)}\n  g(\n    ${"b".repeat(1665)}\n    c`;
        expect(splitPassages(code).map(p => p.first)).toEqual([0, 1]);
        const parts = splitPassages(`${code}\r`);
        expect(parts.map(p => p.first)).toEqual([0, 1, 3]);
        expect(parts.map(p => p.text).join("\n")).toBe(code);
    });
});

describe("context with terms", () => {
    it("skips a 200 KiB file in 12 lines and counts a repeated candidate only once per question", async () => {
        const make = (n: number) => Array.from({ length: 12 }, (_, i) =>
            `export const findParcel${i} = "${"ab ".repeat(n)}";`).join("\n");
        const large = make(5700), medium = make(120);
        expect(large.length).toBeGreaterThanOrEqual(200 * 1024);
        const { ask } = await project({
            "src/big.ts": large, "src/medium.ts": medium,
            "src/small.ts": "export function findParcelKey() { return 42; }",
        });
        const counts = vi.spyOn(estimator, "estimateTokens");
        try {
            for (let i = 0; i < 2; i++) {
                counts.mockClear();
                const text = await ask({ query: "locate findParcel", terms: ["findParcel"] });
                expect(text).toContain("findParcelKey");
                expect(text).toContain("src/big.ts");
                expect(counts.mock.calls.filter(([s]) => s === large)).toHaveLength(0);
                expect(counts.mock.calls.filter(([s]) => s === medium)).toHaveLength(1);
            }
        } finally { counts.mockRestore(); }
    });

    it("allows one first excerpt larger than the ordinary budget, but no extra file", async () => {
        // Even the lower bound exceeds 200. It must see the first excerpt's allowance.
        const body = "export const parcelLabel = '" + " ".repeat(26_400) + "';";
        expect(body.length / 128).toBeGreaterThan(200);
        expect(estimateTokens(body) + 22).toBeGreaterThan(200);
        expect(estimateTokens(body) + 22).toBeLessThan(300);
        const { ask } = await project({ "main.ts": body, "other.ts": "export const parcel = 1;" });
        const text = await ask({ query: "parcelLabel", terms: ["parcelLabel"] });
        expect(text).toContain(body);
        expect(text).not.toContain("export const parcel =");
    });

    it("names only unchecked terms at the deadline, even if no excerpt survives", async () => {
        const { engine, ask } = await project({ "src/day.ts": "export const dayLabel = 42;" });
        const getIndex = engine.passageIndex.bind(engine);
        const clock = vi.spyOn(performance, "now");
        const index = vi.spyOn(engine, "passageIndex").mockImplementation(async scope => {
            const actual = await getIndex(scope);
            return { ...actual, holding: (...args) => {
                const result = actual.holding(...args);
                clock.mockReturnValueOnce(performance.now() + 601);
                return result;
            } };
        });
        try {
            for (const query of ["dayLabel", "ZzzUnmatchedTask"]) {
                const text = await ask({ query, terms: ["MissingFirst", "UncheckedTwo", "UncheckedThree"] });
                expect(text).toContain("Terms left unchecked: UncheckedTwo, UncheckedThree");
                expect(text).not.toMatch(/not in the (?:indexed code|files NREKI reads):.*Unchecked/);
                expect(text).not.toMatch(/Terms left unchecked:.*MissingFirst/);
            }
        } finally { index.mockRestore(); clock.mockRestore(); }
    });

    it("shows the lines that hold what the caller would grep for, and says where else to look", async () => {
        const { ask } = await project({ "src/pages/ComplaintsPage.tsx": page, ...others, "src/lib/dates.ts": "export const today = () => new Date().toISOString().split('T')[0]\n" });
        const task = "What the last person wrote is still there";
        const line = "      <button onClick={() => setForm(resetComplaintDraft(form))}>Discard</button>";
        const without = await ask({ query: task });
        const text = await ask({ query: task, terms: ["resetComplaintDraft", "setForm("] });
        expect(without).not.toContain(line);
        expect(text).toContain(line);
        expect(text).toMatch(/\/\/ src\/pages\/ComplaintsPage\.tsx:L\d+-L\d+ in ComplaintsPage \(L1-L\d+\)/);
        expect(text).not.toContain("Line 60 of the first block");
        expect(text).toContain("more candidates, best first");
        expect(estimateTokens(text)).toBeLessThan(600); // it was 1,600, and agents read again 84% of what they needed
    });

    it("shows code outside functions the same with Unix and Windows line endings", async () => {
        const routes = `import { app } from './app';\n\napp.get('/health', health);\napp.post('/refund', refundHandler);\napp.listen(3000);\n\n${
            Array.from({ length: 30 }, (_, i) => `export function filler${i}() {\n    return ${i};\n}\n`).join("")}`;
        const answers: string[] = [];
        for (const eol of ["\n", "\r\n"]) {
            const { ask } = await project({ "src/routes.ts": routes.replace(/\n/g, eol) });
            answers.push(await ask({ query: "refund endpoint is not registered", terms: ["app.post('/refund'", "refundHandler"] }));
        }
        expect(answers[0]).toContain("app.post('/refund', refundHandler);");
        expect(answers[1]).toBe(answers[0]);
    });

    it("exact punctuation counts: `new Date(` is not the words new and date", async () => {
        const { ask } = await project({
            "src/a.ts": "/** The new date of the report. */\nexport function newDateLabel(date: string) { return `new date: ${date}` }\n",
            "src/b.ts": "export function dueDay(raw: string) { return new Date(raw).getDay() }\n",
        });
        const text = await ask({ query: "days are shown one day before", terms: ["new Date("] });
        expect(text.indexOf("new Date(raw)")).toBeGreaterThan(0);
        expect(text.indexOf("new Date(raw)")).toBeLessThan(text.indexOf("newDateLabel") < 0 ? Infinity : text.indexOf("newDateLabel"));
    });

    it("a short word has to stand on its own: ruc is not constructor", async () => {
        const { ask } = await project({
            "src/a.ts": "export class Ledger {\n  constructor(private rows: number[]) {}\n  instruct() { return this.rows }\n}\n",
            "src/b.ts": "export function taxId(form: { ruc: string }) { return form.ruc.trim() }\n",
        });
        const text = await ask({ query: "the number is not validated", terms: ["ruc"] });
        expect(text).toContain("form.ruc.trim()");
        expect(`${text}constructor(`.indexOf("constructor(")).toBeGreaterThan(text.indexOf("form.ruc.trim()"));
    });

    it("every issue of a list keeps a place, also when the terms are about another one", async () => {
        const list = (n: number) => Array.from({ length: 6 }, (_, i) => `export function searchRows${n}${i}(q: string) {\n  return rows.filter(r => r.name.toLowerCase().includes(q.toLowerCase()))\n}`).join("\n");
        const { ask } = await project({ "src/pages/ComplaintsPage.tsx": page, "src/search/a.ts": list(1), "src/search/b.ts": list(2), "src/search/c.ts": list(3) });
        const text = await ask({ query: "1. The row search must ignore case. 2. The complaints form accepts any RUC tax number.", terms: ["toLowerCase().includes", "searchRows"] });
        expect(text).toContain("src/search/");
        expect(text).toContain("El RUC debe tener 11 digitos");
    });

    it("a short file is shown whole, once", async () => {
        const utils = "export const DAY = 86400000\n\nexport function formatDay(raw: string) {\n  return new Date(raw).toLocaleDateString()\n}\n\nexport function slug(text: string) {\n  return text.trim().toLowerCase()\n}\n";
        const { ask } = await project({ "src/lib/utils.ts": utils, ...others });
        const text = await ask({ query: "days are shown one day before", terms: ["toLocaleDateString", "formatDay"] });
        expect(text).toContain(utils.trimEnd());
        expect(text.split("toLocaleDateString()")).toHaveLength(2);
    });

    it("names the terms that are nowhere, so nobody greps for them again", async () => {
        const { ask } = await project(others);
        const text = await ask({ query: "the table shows wrong rows", terms: ["loadRows", "fetchTableRows", "Other3"] });
        expect(text).toContain("not in the files NREKI reads: fetchTableRows");
        expect(text).not.toMatch(/not in the .*(?:loadRows|Other3)/);
    });

    it("without terms, or when nothing matches them, the task alone decides as before", async () => {
        const { ask } = await project(others);
        const plain = await ask({ query: "Other3 shows the wrong title" });
        const head = plain.split("\n")[0];
        expect(head).toContain("the task names");
        expect((await ask({ query: "Other3 shows the wrong title", terms: [] })).split("\n")[0]).toBe(head);
        expect((await ask({ query: "Other3 shows the wrong title", terms: "  |x" })).split("\n")[0]).toBe(head);
    });

    it("shows the current file, and only text that can be patched as it is", async () => {
        const { ask, write } = await project({ "src/pages/ComplaintsPage.tsx": page, ...others });
        const edited = page.replace("'El RUC debe tener 11 digitos'", "'El RUC no es valido'").replace("  const [form", "  // moved\n  const [form");
        write("src/pages/ComplaintsPage.tsx", edited); // the watcher has not seen it yet
        const text = await ask({ query: "validate the tax number", terms: ["form.ruc"] });
        expect(text).toContain("'El RUC no es valido'");
        const [, first, last] = defined(/\/\/ src\/pages\/ComplaintsPage\.tsx:L(\d+)-L(\d+)/.exec(text)).map(Number);
        expect(text).toContain(edited.split("\n").slice(first - 1, last).join("\n"));
        expect(text).not.toContain("receipt");
    });

    it("three or more edits: says once that one batch does them", async () => {
        const { ask } = await project({ "src/pages/ComplaintsPage.tsx": page, ...others });
        expect(await ask({ query: "validate the tax number", terms: ["form.ruc"] })).toContain("batch_edit, edits:[{path, search_text, replace_text}]");
        expect(await ask({ query: "the rows are wrong", terms: ["loadRows"] })).not.toContain("batch_edit");
    });

    it("respects path, forbidden files and an explicit token budget", async () => {
        const { ask } = await project({ "src/pages/ComplaintsPage.tsx": page, ...others, "legacy/old.ts": "export const rucOld = (form: { ruc: string }) => form.ruc\n" });
        const query = "validate the tax number";
        expect(await ask({ query, terms: ["form.ruc"], path: "legacy" })).not.toContain("ComplaintsPage");
        expect(await ask({ query: `${query}. Do not read ComplaintsPage.tsx.`, terms: ["form.ruc"] })).not.toContain("ComplaintsPage.tsx:");
        for (const token_budget of [300, 600]) expect(estimateTokens(await ask({ query, terms: ["form.ruc", "loadRows"], token_budget }))).toBeLessThanOrEqual(token_budget);
    });

    it("keeps sensitive files out", async () => {
        const { ask } = await project({ ...others, ".env.ts": "export const apiSecret = 'loadRowsSecret'\n" });
        expect(await ask({ query: "rows are missing", terms: ["loadRowsSecret", "loadRows"] })).not.toContain("apiSecret");
    });

    it("accepts an array, or one string from clients without the schema", () => {
        expect(searchTerms(["new Date(", "  ruc ", "ab", 7, "ruc"])).toEqual(["new Date(", "ruc"]);
        expect(searchTerms("toISOString|new Date(\nformatDate")).toEqual(["toISOString", "new Date(", "formatDate"]);
        expect(searchTerms(undefined)).toEqual([]);
        expect(searchTerms(Array.from({ length: 40 }, (_, i) => `term${i}`))).toHaveLength(12);
    });
});

/** fast_grep read the project's SQL, YAML and the like; context never named them: 7 % of 2,208 public fixes change one. */
describe("context with terms also reads the text files NREKI does not index", () => {
    const migration = `create table public.certificados (
  id uuid primary key,
  codigo text not null
);

create policy "lectura publica" on public.certificados
  for select using (codigo is not null);
`;
    const agents = "agentes:\n  - nombre: ventas\n    temperatura_maxima: 0.4\n    herramientas: [catalogo, stock]\n";
    const files = { "supabase/migrations/001_certificados.sql": migration, "config/agentes.yaml": agents, ...others };

    it("shows the SQL or YAML that holds the terms, as text that can be patched", async () => {
        const { ask } = await project(files);
        const sql = await ask({ query: "anyone can read every certificate", terms: ["create policy", "public.certificados"] });
        expect(sql).toContain(`// supabase/migrations/001_certificados.sql:L1-L7\n${migration.trimEnd()}`);
        const yaml = await ask({ query: "the sales agent invents answers", terms: ["temperatura_maxima"] });
        expect(yaml).toContain(`// config/agentes.yaml:L1-L4\n${agents.trimEnd()}`);
        expect(yaml).not.toContain("not in the");
    });

    it("never indexes them: other tools and the saved index still hold the code alone", async () => {
        const { ask, engine, root } = await project(files);
        const before = engine.getStats().totalChunks;
        await ask({ query: "anyone can read every certificate", terms: ["create policy", "temperatura_maxima"] });
        expect(engine.getStats().totalChunks).toBe(before);
        expect(await engine.fastGrep("create policy")).toEqual([]);
        expect(engine.getChunkIdByPathAndSymbol(path.join(root, "config/agentes.yaml"), "")).toBeNull();
    });

    it("the code to change comes first; a document that names everything only shows where nothing else does", async () => {
        const readme = "# Rows\n\n" + Array.from({ length: 30 }, (_, i) => `Call loadRows and Table for form ${i}; loadRows returns the rows of Table.`).join("\n");
        const { ask } = await project({ ...files, "README.md": readme, "docs/tables.md": readme, "NOTES.md": "The ONLY_IN_NOTES switch is documented here.\n" });
        const text = await ask({ query: "the table shows wrong rows", terms: ["loadRows", "<Table"] });
        expect(text).toMatch(/^```\n\/\/ src\/pages\/Other\d+\.tsx/);
        expect(text).not.toMatch(/\/\/ (?:README|docs\/tables)\.md/);
        expect(await ask({ query: "what does this switch do", terms: ["ONLY_IN_NOTES"] })).toContain("// NOTES.md:L1");
    });

    it("answers as before when no text file holds a term", async () => {
        const task = { query: "the table shows wrong rows", terms: ["loadRows", "Form 3"] };
        const alone = await (await project(others)).ask(task);
        const { ask } = await project(files);
        expect(await ask(task)).toBe(alone);
    });

    it("respects path, forbidden files, .gitignore and secrets", async () => {
        const { ask } = await project({
            ...files, ".gitignore": "privado/\n", "privado/notas.sql": "-- create policy PRIVADO\n", ".env": "create policy SECRETO\n",
            "docs/politicas.md": "create policy EN_DOCS\n",
        });
        const query = "anyone can read every certificate", terms = ["create policy"];
        const all = await ask({ query, terms });
        expect(all).toContain("001_certificados.sql");
        expect(all).not.toMatch(/PRIVADO|SECRETO|privado|\.env/);
        const scoped = await ask({ query, terms, path: "docs" });
        expect(scoped).toContain("EN_DOCS");
        expect(scoped).not.toContain("001_certificados.sql");
        expect(await ask({ query: `${query}. Do not touch 001_certificados.sql.`, terms })).not.toMatch(/001_certificados\.sql:/);
    });

    it("names a term that neither code nor text holds, and no other", async () => {
        const { ask } = await project(files);
        const text = await ask({ query: "anyone can read every certificate", terms: ["create policy", "fetchTableRows"] });
        expect(text).toMatch(/not in the files NREKI reads: fetchTableRows$/m);
    });

    it("finds one by its name, and never says that a file of the project is not there", async () => {
        const { ask } = await project({ ...files, "docs/config/README.md": "Nothing about it here.\n" });
        for (const term of ["config/agentes.yaml", "agentes.yaml", "config\\agentes.yaml"]) {
            const text = await ask({ query: "the sales agent invents answers", terms: [term] });
            expect(text, term).toContain(`// config/agentes.yaml:L1-L4\n${agents.trimEnd()}`);
            expect(text, term).not.toContain("not in the");
        }
        // A name is a whole one: `gentes.yaml` is no file of the project.
        expect(await ask({ query: "the table shows wrong rows", terms: ["loadRows", "gentes.yaml"] })).toMatch(/not in the files NREKI reads: gentes\.yaml$/m);
    });

    it("names every file that a term names, however many others hold the terms better", async () => {
        const pages = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`src/pages/Form${i}Rows.tsx`, others["src/pages/Other3.tsx"].replaceAll("3", String(i))]));
        const long = `export function unrelated() {\n${Array.from({ length: 70 }, (_, i) => `  step(${i}, "alpha", "beta", "gamma")`).join("\n")}\n}\n`;
        const same = Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`src/form${i}/list.ts`, long]));
        const { ask } = await project({ ...pages, ...same, "docs/list.md": "Nothing about it.\n", "src/pages/form/list.tsx": long });
        const ordinary = { query: "the table shows wrong rows", terms: ["loadRows", "<Table"] };
        expect(await ask(ordinary)).not.toMatch(/list\.(?:md|tsx)/);
        const text = await ask({ ...ordinary, terms: [...ordinary.terms, "docs/list.md", "form/list.tsx"] });
        for (const file of ["src/pages/form/list.tsx", "docs/list.md"]) expect(text).toContain(file);
        expect(text).not.toContain("not in the");
        // A name that many files have says little: it is neither listed nor reported as missing. With its folder, it is one file.
        expect(await ask({ ...ordinary, terms: [...ordinary.terms, "list.ts"] })).not.toMatch(/not in the|\/list\.ts\b/);
        expect(await ask({ ...ordinary, terms: [...ordinary.terms, "form3/list.ts"] })).toContain("src/form3/list.ts");
        // The caller's own limits come first.
        expect(await ask({ ...ordinary, terms: [...ordinary.terms, "form3/list.ts"], path: "src/pages" })).not.toContain("src/form3");
    });

    it.each(["LF", "CRLF", "mixed"])("redacts a partial Secret using the whole document with %s line endings", async mode => {
        // A top-level pair without the 'kind' line is not enough to recognize a Secret.
        // The long trailing field prevents extending the pair to the whole final line.
        const marker = "UXdFclR5";
        const data = ["{", '  "kind": "Secret",', '  "data": {', `    "host": "${marker}"`,
            `  }, "filler": "${"a1-".repeat(400)}",`,
            ...Array.from({ length: 61 }, (_, i) => `  "label${i}": ${i},`), '  "name": "example"', "}"];
        const source = data.map((line, i) => {
            const eol = mode === "LF" || (mode === "mixed" && i % 2 === 0) ? "\n" : "\r\n";
            return i ? eol + line : line;
        }).join("");
        const { ask } = await project({ "config/pod.json": source });
        const text = await ask({ query: "Inspect host", terms: ["host"], token_budget: 300 });
        expect(text).toContain("config/pod.json:L3-L5");
        expect(text).not.toContain(marker);
        expect(text).toContain('"data": {\n    "host": "<redacted>"\n  }');
        expect(text).not.toContain('"filler"');
        expect(estimateTokens(text)).toBeLessThanOrEqual(300);
    });

    it("blanks what looks like a secret beside the lines that were asked for, and nothing else", async () => {
        const keyLine = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7";
        const { ask } = await project({
            ...files,
            "config/bot.yaml": [
                "saludo: buenos_dias", "max_tokens: 4096", "api_key: 9f8a7b6c5d4e3f2a1b0c", "textos:", "  password: Contraseña", "  token: ${BOT_TOKEN_2026}",
                "db:", "  password: \"Tr0ub4dor&3xyz\"", "  url: postgres://bot:clave99@db.local/ventas", "  from_secret: AWS_S3_BUCKET", "  admin_password: LUNA_NUEVA_2026", "",
            ].join("\n"),
            "deploy/server.xml": "<server>\n  <saludo>hola</saludo>\n  <password>x7Kq92mZ11</password>\n</server>\n",
            "deploy/key.txt": `saludo\n${keyLine}\n`,
        });
        const text = await ask({ query: "the bot greets twice", terms: ["saludo"], token_budget: 900 });
        for (const kept of [
            "max_tokens: 4096", "password: Contraseña", "token: ${BOT_TOKEN_2026}", "api_key: <redacted>", "password: \"<redacted>\"",
            "postgres://bot:<redacted>@db.local/ventas", "<password><redacted></password>", "saludo\n<redacted>", "from_secret: AWS_S3_BUCKET",
        ]) expect(text).toContain(kept);
        for (const secret of ["9f8a7b6c", "Tr0ub4dor", "clave99", "x7Kq92mZ11", keyLine, "LUNA_NUEVA_2026"]) expect(text).not.toContain(secret);
    });

    it("follows edits while the watcher runs", async () => {
        const { ask, engine, write } = await project(files);
        await engine.startWatcher();
        const task = { query: "anyone can read every certificate", terms: ["create policy"] };
        expect(await ask(task)).toContain("codigo is not null");
        write("supabase/migrations/001_certificados.sql", migration.replace("codigo is not null", "emitido is true"));
        write("supabase/migrations/002_nueva.sql", "create policy \"solo duenos\" on public.certificados for select using (true);\n");
        // Also before the watcher's event: what is shown is read again.
        expect(await ask(task)).not.toContain("codigo is not null");
        await expect.poll(() => ask(task), { timeout: 8000 }).toMatch(/emitido is true[\s\S]*002_nueva\.sql|002_nueva\.sql[\s\S]*emitido is true/);
        expect(await ask(task)).not.toContain("codigo is not null");
    });

    it("waits for them a moment at most: it answers without them, says so and stops reading", async () => {
        const { ask, engine } = await project(files);
        let stopped = false;
        engine.eachTextFile = async (_accepts, visit) => {
            while (!visit("slow.sql", "")) await new Promise(resolve => setTimeout(resolve, 5));
            stopped = true;
        };
        const started = performance.now();
        const text = await ask({ query: "the table shows wrong rows", terms: ["loadRows", "fetchTableRows"] });
        // The whole answer has 1,950 ms: these files get a part of it.
        expect(performance.now() - started).toBeLessThan(1500);
        expect(text).toContain("// src/pages/Other");
        expect(text).toContain("[Left out to stay within the time budget: text files that are not code (still being read).]");
        expect(text).toMatch(/not in the indexed code: fetchTableRows$/m);
        await expect.poll(() => stopped).toBe(true);
    });
});

describe("experimental context list", () => {
    afterEach(() => vi.unstubAllEnvs());

    const near = Object.fromEntries(Array.from({ length: 14 }, (_, j) => {
        const i = j + 1;
        return [`errores/modulo${i}.json`, JSON.stringify({
            codigo: "ERR-40" + String(i).padStart(2, "0"), mensaje: "Aviso del modulo " + i, nivel: "alto",
        }, null, 2) + "\n"];
    }));
    const query = "Corregir el aviso de codigo de errores del modulo";
    const alert = "despliegue/alertas.yml";
    const yaml = "alertas:\n  - codigo: ERR-4099\n    canal: soporte\n    espera: 30s\n";
    /** Every file the answer names, in the code or in the list. */
    const named = (text: string) => [...new Set([...text.matchAll(/^\/\/ (.+?):L\d+-L\d+/gm)].map(m => m[1]).concat(readContextList(text).names))];

    it.each([
        [alert, yaml],
        ["db/alertas.sql", "SELECT 'ERR-4099';\n"],
        ["docs/alertas.md", "# Alertas\nERR-4099\n"],
        ["src/alertas.ts", "export function errorCode() { return 'ERR-4099' }\n"],
    ])("always names the only file holding a literal: %s", async (file, body) => {
        const { ask } = await project({ ...near, [file]: body,
            "src/avisos.ts": "export function avisar(codigo: string): string {\n    return `aviso ${codigo}`;\n}\n" });
        const params = { query, terms: ["ERR-4099"] };
        vi.stubEnv("NREKI_EXP_CONTEXT_LIST", undefined);
        await ask(params); // one-time edit hint
        const baseline = await ask(params);
        if (file === alert) expect(baseline).not.toContain(alert);
        vi.stubEnv("NREKI_EXP_CONTEXT_LIST", "1");
        const active = await ask(params);
        expect(named(active)).toContain(file);
        expect(active.split("\n```\n")[0]).toEqual(baseline.split("\n```\n")[0]);
        vi.stubEnv("NREKI_EXP_CONTEXT_LIST", "true");
        expect(await ask(params)).toBe(baseline);
    });

    it("reserves two unique literals, redacts settings and honors scope and explicit budgets", async () => {
        const other = "db/estado.sql";
        const { ask } = await project({ ...near, [alert]: yaml + "password: 'longFakePassword-874639'\n",
            [other]: "SELECT 'ERR-5987';\n", "src/avisos.ts": "export function avisar() { return 'aviso'; }" });
        vi.stubEnv("NREKI_EXP_CONTEXT_LIST", "1");
        const terms = ["ERR-4099", "ERR-5987"];
        for (const token_budget of [300, 600, 8000]) {
            const text = await ask({ query, terms, token_budget });
            for (const file of [alert, other]) expect(named(text)).toContain(file);
            expect(estimateTokens(text)).toBeLessThanOrEqual(token_budget);
            expect(text).not.toContain("longFakePassword");
        }
        expect(await ask({ query, terms, path: "errores" })).not.toMatch(/alertas\.yml|estado\.sql/);
        expect(await ask({ query: query + ". Do not read alertas.yml.", terms })).not.toContain(alert);
    });

    it("counts files rather than rows even above the exact search cutoff", async () => {
        const file = "src/lots.ts";
        const { ask } = await project({ ...near, [file]: Array.from({ length: 85 }, (_, i) =>
            `export function lookup${i}() { return 'ERR-4099'; }`).join("\n") });
        vi.stubEnv("NREKI_EXP_CONTEXT_LIST", "1");
        expect(named(await ask({ query, terms: ["ERR-4099"] }))).toContain(file);
    });

    it("names every file of a term that two or three files hold, however many similar ones there are", async () => {
        const similar = Object.fromEntries(Array.from({ length: 260 }, (_, i) => [`errores/modulo${i}.json`, JSON.stringify({
            codigo: "ERR-" + (1000 + i), mensaje: "Aviso de error del modulo " + i, nivel: "alto",
        }, null, 2) + "\n"]));
        const inText = ["despliegue/b.yml", "db/b.sql", "otros/b.toml"], inCode = ["src/uno.ts", "src/dos.ts"];
        const { ask } = await project({ ...similar, ...Object.fromEntries(inText.map(f => [f, "codigo = 'ERR-4300'\n"])),
            // Too many rows for the exact search to give any of them: only the words rank these two.
            ...Object.fromEntries(inCode.map((f, n) => [f, Array.from({ length: 300 }, (_, i) =>
                `export function f${n}x${i}() { return 'ERR-4200'; }`).join("\n")])) });
        vi.stubEnv("NREKI_EXP_CONTEXT_LIST", "1");
        for (const [term, files] of [["ERR-4300", inText], ["ERR-4200", inCode]] as const) {
            const text = await ask({ query: "Corregir el aviso de error del modulo", terms: [term] });
            const { names, omitted } = readContextList(text);
            expect(omitted).toBeGreaterThan(0);
            for (const file of files) expect(named(text)).toContain(file);
            expect(names).toHaveLength(new Set(names).size);
        }
    });

    it("distinguishes a requested filename from its sole literal occurrence elsewhere", async () => {
        const { ask } = await project({ ...near, "docs/MODE.md": "# Reference\n", [alert]: "manual: MODE.md\n" });
        vi.stubEnv("NREKI_EXP_CONTEXT_LIST", "1");
        const text = await ask({ query, terms: ["MODE.md"], token_budget: 300 });
        expect(readContextList(text).names[0]).toBe("docs/MODE.md");
        expect(named(text)).toContain(alert);
    });

    it("leaves room for the outer timeout notice without counting unchecked text files", async () => {
        const { ask, engine } = await project(others);
        vi.stubEnv("NREKI_EXP_CONTEXT_LIST", "1");
        engine.eachTextFile = async (_accepts, visit) => {
            while (!visit("slow.sql", "")) await new Promise(resolve => setTimeout(resolve, 5));
        };
        const text = await ask({ query: "wrong table rows", terms: ["loadRows", "missingRows"], token_budget: 300 });
        expect(text).toContain("[Left out to stay within the time budget:");
        expect(text).toContain("not in the indexed code: missingRows");
        expect(estimateTokens(text)).toBeLessThanOrEqual(300);
        expect(readContextList(text).names.length).toBeGreaterThan(0);
    });
});
