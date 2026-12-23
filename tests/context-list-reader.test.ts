import { describe, expect, it } from "vitest";
import { buildContextList } from "../src/handlers/context-list.js";
import { estimateTokens } from "../src/utils/token-estimator.js";
import { readContextList } from "./context-list-reader.js";

describe("context list wire format", () => {
    it("reads only the suffix, including escaped rows, nested groups, siblings and documents", () => {
        const path = 'x "y:z", {w}\n\t.ts', doc = 'notas/otra "página" {a,b}.md';
        const text = [
            "```", "// shown.ts:L1-L30", "other candidates:", "inside-code.ts", "```",
            "<redacted>: a secret value, hidden here. Read the file if you need it.",
            "more candidates, best first:", JSON.stringify(path) + ":1-1,3-5,8-13",
            "other candidates:", ".env", "src/lib/", " a/{{x,y}.d.ts,z.py}", "  sub/a.ts",
            " b/x.d.ts", JSON.stringify("root/{a,b}.md"), "pkg/main.ts", " lib/a.ts",
            'docs: docs/{README,GUIDE}.md ' + JSON.stringify(doc) + " index.md",
            "+19 candidates omitted", "not in the indexed code: abc", "other candidates:", "notice.ts",
        ].join("\r\n");
        expect(readContextList(text)).toEqual({
            names: [
                path, ".env", "src/lib/a/x.d.ts", "src/lib/a/y.d.ts", "src/lib/a/z.py",
                "src/lib/a/sub/a.ts", "src/lib/b/x.d.ts", "root/{a,b}.md", "pkg/main.ts", "pkg/lib/a.ts",
                "docs/README.md", "docs/GUIDE.md", doc, "index.md",
            ],
            rows: [{ path, spans: [[1, 1], [3, 5], [8, 13]] }],
            omitted: 19,
        });
    });

    it("leaves out code, hints and incomplete-search notices, even without any names", () => {
        const empty = { names: [], rows: [], omitted: 0 };
        expect(readContextList("```\n// shown.ts:L1-L5\nother candidates:\nx.ts\n```")).toEqual(empty);
        expect(readContextList("+7 candidates omitted\nExact search reached its limit.")).toEqual({ ...empty, omitted: 7 });
        expect(readContextList("docs: README.md\nAfter batch_edit, follow [Validated].").names).toEqual(["README.md"]);
        for (const line of [
            "not in the files NREKI reads: false.ts", "Exact search reached its limit.", "3 or more edits: use batch_edit",
            "\n[Left out to stay within the time budget: paths.]", "candidate list partial",
        ]) expect(readContextList("other candidates:\nok.ts\n" + line)).toEqual({ ...empty, names: ["ok.ts"] });
    });

    it("rejects partial groups, invalid prefixes, unsafe paths and invalid spans", () => {
        for (const branch of [
            "", "x/", "a/b/\ny.ts", " x.ts", "a/b.ts\n  c.ts", 'a/b.ts\n"new root.ts"\n c.ts',
            'dir/\n "foo bar.ts"', "{a,b", "a/{x}", "{,a}", "a/{x,,z}", "{a,b}/{x,y}", "a/{x,y}.ts,z",
            "../a.ts", "/a.ts", "a//x", "./x", "a/{x,..}", '"../a b"', '"C:/a x"', '"x/../a"', '"broken',
        ]) expect(() => readContextList("other candidates:\n" + branch)).toThrow();
        for (const range of ["0-1", "3-2", "3-3,1-1", "1-2,3-4,5-6,7-8", "1-", "1-2,", "1-2x"]) {
            expect(() => readContextList("more candidates, best first:\nfile.ts:" + range)).toThrow();
        }
        expect(() => readContextList('docs: "a b.md"broken.md')).toThrow();
        expect(() => readContextList("other candidates:\na.ts\n+X candidates omitted")).toThrow();
    });
});

type Input = Parameters<typeof buildContextList>[0];

function roundTrip(input: Input) {
    const sent = buildContextList(input);
    const received = readContextList(sent.text);
    const selected = [...sent.rows.map(r => r.path), ...sent.names];
    expect(received.rows).toEqual(sent.rows);
    expect(received.names.slice(0, 10)).toEqual(selected.slice(0, 10));
    expect([...received.names].sort()).toEqual(selected.sort());
    expect(new Set(received.names).size).toBe(received.names.length);
    expect(received.omitted).toBe(sent.text ? sent.omitted : 0);
    return { ...received, text: sent.text };
}

describe("context list round trips", () => {
    const ranked: Input["ranked"] = [
        { path: 'src/row:1-9 "q".ts', spans: [[1, 3], [7, 8], [11, 11]] },
        { path: "src/next.ts", spans: [[3, 5]] },
    ];
    const extra = [
        ...Array.from({ length: 18 }, (_, i) => "lib/first" + i + ".ts"),
        ".env", "@pkg/a-b+1/.config", "a/x.d.ts", "a/z.py", "a/y.d.ts", "a/nested/item.ts",
        "b/nested/item.ts", "tree/deep/left/a", "tree/deep/right/a", "dir,comma/two words.ts",
        "a/escaped,comma.ts", "a/{keep,braces}.ts", 'name"quote.ts', "a:4-8", "a/\r\nfile\t.ts",
        "a/ñ.js", "a/e\u0301.js", "a/é.js", "a/other candidates:", "a/more.ts", "a/last.ts",
    ];
    const docs = ["manual/a.md", "manual/b.md", "guía/index con espacio.md", "docs/{real,name}.md"];
    const input: Input = {
        ranked, extra, docs, shown: [], requested: [], few: [], budget: 2000,
        total: ranked.length + extra.length + docs.length,
    };

    it("preserves all selected names, the first ten in rank order and every span", () => {
        const seen = roundTrip(input);
        const original = [...ranked.map(r => r.path), ...extra, ...docs];
        expect(seen.rows.slice(0, ranked.length)).toEqual(ranked);
        expect(seen.rows.slice(ranked.length).every(r => !r.spans.length)).toBe(true);
        expect(seen.names.slice(0, 10)).toEqual(original.slice(0, 10));
        expect([...seen.names].sort()).toEqual(original.sort());
        expect(seen.omitted).toBe(0);
        expect(seen.text).toContain("a/{{x.d,y.d");
        expect(seen.text).toContain(JSON.stringify("a/\r\nfile\t.ts"));
    });

    it("includes clipped documents in the same count as unprinted candidates", () => {
        const many = Array.from({ length: 12 }, (_, i) => "notes/" + i + ".md");
        const seen = roundTrip({ ...input, ranked: [], extra: [], docs: many, total: many.length + 17 });
        expect(seen.names).toEqual(many.slice(0, 8));
        expect(seen.omitted).toBe(21);
    });

    it("counts the code headings toward the first ten distinct names", () => {
        const shown = ["long/".repeat(140) + "only.ts", "a.ts", "b.ts"];
        const extra = Array.from({ length: 16 }, (_, i) => (i % 2 ? "src/" : "lib/") + i + ".ts");
        const sent = buildContextList({ ranked: [], extra: [...shown, ...extra], docs: [], requested: [], few: [], shown, budget: Infinity, total: extra.length });
        const seen = readContextList(sent.text);
        expect(seen.names.slice(0, 7)).toEqual(extra.slice(0, 7));
        expect(seen.names.filter(f => shown.includes(f))).toEqual([]);
        expect(seen.omitted).toBe(0);
    });

    it("decodes whole groups and quoted names at every token boundary", () => {
        const limit = estimateTokens(buildContextList(input).text);
        const available = new Set([...ranked.map(r => r.path), ...extra, ...docs]);
        for (let budget = 0; budget <= limit; budget++) {
            const seen = roundTrip({ ...input, budget });
            expect(seen.names.every(name => available.has(name))).toBe(true);
            if (seen.text.includes(" candidates omitted")) {
                expect(seen.names.length + seen.omitted).toBe(input.total);
            }
        }
    });
});
