import { expect, it } from "vitest";
import { prioritize } from "../src/handlers/context-precision.js";
import type { Excerpt } from "../src/handlers/context-terms.js";

it("uses only direct calls in the eligible C files, ignoring prose and strings", () => {
    function result(source: string, targetCall: string) {
        const parse = hit(1, "decode.c", "int decode(void) { return " + targetCall + "; }", ["packet"], 0.5);
        const driver = hit(2, "driver.c", "int driver(void) { " + source + " }", ["packet"], 1);
        const sink = hit(3, "output.c", "int output(void) { return 0; }", ["packet"], 0.95);
        const ranked = [parse, driver, sink];
        const slots = new Map(ranked.map((e, i) => [e.file, [i]]));
        const cache = {
            symbols: ["decode", "driver", "output"], rawCodes: ranked.map(e => e.code), slotsByFile: () => slots,
        };
        prioritize(ranked, "packet", new Set(), ["packet"], cache);
        return ranked[0].file;
    }
    expect(result("return decode();", "output()")).toBe("decode.c");
    expect(result('print("decode()"); /* decode(); */', "output()")).toBe("driver.c");
    expect(result("return decode();", "0")).toBe("driver.c");
});

// Keep the lexical score and database prior fixed when comparing two local signals.
function hit(id: number, rel: string, code: string, terms: string[], words = 0.6): Excerpt {
    const hits = new Map<string, number>(terms.map(term => [term, 0.4]));
    const exact = [...hits.values()].reduce((sum, weight) => sum + weight, 0);
    const last = code.split("\n").length;
    return {
        file: rel, rel, name: "", code, first: 1, last, whole: true, passage: 0,
        pathWeight: 1, hits, words, exact, score: words + exact,
        row: { id, path: rel, shorthand: "", raw_code: code, node_type: "function", symbol_name: "",
            start_index: 0, end_index: code.length, start_line: 1, end_line: last },
    };
}

it("matches a normalized file stem and a directory name even without a literal in the body", () => {
    const base = hit(1, "src/old.rs", "fn run() {}", []);
    const dir = hit(2, "src/workers/jobs.rs", "fn run() {}", []);
    const stem = hit(3, "src/job_queue.rs", "fn run() {}", []);
    const ranked = [base, dir, stem];
    prioritize(ranked, "JobQueue workers", new Set(), ["JobQueue", "workers"]);
    expect(stem.score).toBeGreaterThan(dir.score);
    expect(dir.score).toBeGreaterThan(base.score);
    expect(ranked[0]).toBe(stem);
});

it("retains the database prior for TypeScript types and scripts while lowering third-party and locale matches", () => {
    const impl = hit(1, "src/compute.ts", "export const discount = 1;", ["discount"]);
    const alias = hit(2, "src/types/rate.ts", "export type Rate = { discount: number };", ["discount"]);
    alias.row.node_type = "type";
    const contract = hit(3, "src/types/total.ts", "export interface Total { discount: number }", ["discount"]);
    contract.row.node_type = "interface";
    const script = hit(4, "scripts/apply.mjs", "export const discount = 1;", ["discount"]);
    const vendor = hit(5, "vendor/apply.mjs", "export const discount = 1;", ["discount"]);
    const locale = hit(6, "i18n/locales/fr/lang.json", '{"discount":"remise"}', ["discount"]);
    prioritize([vendor, locale, impl, alias, contract, script], "Fix discount", new Set(), ["discount"]);
    for (const e of [alias, contract, script]) expect(e.score).toBeCloseTo(impl.score);
    for (const e of [vendor, locale]) expect(e.score).toBeLessThan(impl.score);
});

it("ranks an implementation ahead of a block comment and import-only code with equal evidence", () => {
    const prose = hit(1, "src/a.c", "/*\n * retries are bounded\n * by the server\n */", ["retries"]);
    const imports = hit(2, "src/b.go", 'package transfer\nimport "internal/retries"', ["retries"]);
    const impl = hit(3, "src/c.c", "if (retries < max) send();", ["retries"]);
    prioritize([prose, imports, impl], "retries", new Set(), ["retries"]);
    expect(prose.score).toBeLessThan(impl.score);
    expect(imports.score).toBeLessThan(impl.score);
});

it("removes the test discount when the request explicitly asks for tests", () => {
    const relative = (task: string) => {
        const source = hit(1, "pkg/calc.go", "func Round() {}", ["Round"]);
        const test = hit(2, "pkg/calc_test.go", "func Round() {}", ["Round"]);
        prioritize([test, source], task, new Set(), ["Round"]);
        return test.score - source.score;
    };
    expect(relative("Round")).toBeLessThan(0);
    expect(relative("pruebas de Round")).toBeCloseTo(0);
});

it("uses Spanish expansion before discounting a speculative English hint", () => {
    const translated = hit(1, "a.ts", "return invoice;", ["invoice"]);
    const identifier = hit(2, "b.ts", "return orderTotal;", ["orderTotal"]);
    const guess = hit(3, "c.ts", "return parcel;", ["parcel"]);
    prioritize([guess, translated, identifier], "Ajustar factura en batch", new Set(),
        ["batch", "invoice", "orderTotal", "parcel"]);
    expect(translated.score).toBeGreaterThan(guess.score);
    expect(identifier.score).toBeCloseTo(translated.score);
});

it("limits cross-passage credit to adjacent passages only for symbols longer than 220 lines", () => {
    function firstScore(length: number, index: number) {
        const first = hit(1, "a.ts", "readBuffer();", ["readBuffer"]);
        const second = hit(1, "a.ts", "writeBuffer();", ["writeBuffer"]);
        first.whole = second.whole = false;
        second.passage = index;
        second.first = second.last = index * 60 + 1;
        const lines = Array<string>(length).fill("doWork();");
        lines[0] = first.code;
        lines[second.first - 1] = second.code;
        first.row.raw_code = lines.join("\n");
        first.row.end_index = first.row.raw_code.length;
        first.row.end_line = length;
        second.row = first.row;
        prioritize([first, second], "readBuffer writeBuffer", new Set(), ["readBuffer", "writeBuffer"]);
        return first.score;
    }
    expect(firstScore(220, 3)).toBeCloseTo(firstScore(220, 1));
    expect(firstScore(221, 3)).toBeLessThan(firstScore(221, 1));
});

it("gives no file-wide term credit to a weak passage without a literal", () => {
    const weak = hit(1, "a.ts", "return cost;", [], 0.2);
    const neighbor = hit(2, "a.ts", "return coupon;", ["coupon"]);
    const isolated = hit(3, "b.ts", "return cost;", [], 0.2);
    prioritize([neighbor, weak, isolated], "cost coupon", new Set(), ["coupon"]);
    expect(weak.score).toBeCloseTo(isolated.score);
});

it("can promote a Go use after 160 other hits only when the module has few importers", () => {
    function updateScore(importers: number) {
        const module = hit(1, "internal/palette/palette.go", "package palette\nfunc New() {}", ["palette"]);
        const noise = Array.from({ length: 161 }, (_, i) =>
            hit(2 + i, `pkg/view${i}_test.go`, "func Example() { render(palette) }", ["palette"], 0.5));
        const imports = Array.from({ length: importers }, (_, i) =>
            hit(200 + i, `pkg/screen${i}.go`, 'import "example/internal/palette"', ["palette"], 0.1));
        const use = hit(300, "pkg/screen0.go", "m.palette.View()\nreturn m.palette.Update(event)", ["palette"], 0);
        use.row.node_type = "method";
        use.row.symbol_name = "Update";
        use.row.qualified_name = use.name = "Screen.Update";
        const ranked = [module, ...noise, ...imports, use];
        prioritize(ranked, "palette", new Set(), ["palette"]);
        if (importers === 1) expect(use.score).toBeGreaterThan(module.score);
        return use.score;
    }
    expect(updateScore(1)).toBeGreaterThan(updateScore(4));
});
