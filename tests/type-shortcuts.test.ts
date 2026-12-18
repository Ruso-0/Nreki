import { describe, expect, it } from "vitest";
import { explicitAnyMessage, findNewAnys } from "../src/utils/any-guard.js";

const check = (code: string, before = "") => findNewAnys("src/model.ts", before, code);

describe("type shortcuts in the shared edit guard", () => {
    it("tracks which parameter and which cast already had any", async () => {
        const before = "function id(a: any, b: string) { return b; }";
        for (const after of [
            "function id(a: string, b: any) { return b; }",
            "function id(a: string, b: string) { return b as any; }",
        ]) expect(await check(after, before)).toHaveLength(1);
        expect(await check("function id(\n a: any, b: string) { return b; }", before)).toEqual([]);
        expect(await check("function f(x: string) { return x as any as number; }")).toHaveLength(1);
    });

    it.each([
        "const id = 42 as unknown;",
        "const id = <unknown>42;",
        "type Top = unknown; const id = 42 as Top as string;",
        "const id = (42 as unknown satisfies unknown) as string;",
        "const id = 42 as never as string;",
        "const id: unknown = 42;",
        "function f(input: unknown) { return input as string; }",
        "function f(input: unknown) { return (input!) as string; }",
        "function f(input: unknown) { return <number>(input!); }",
        "function f(input: unknown) { return <number>input; }",
        "const input: unknown = JSON.parse(text); const id = input as string;",
    ])("refuses %s", async code => {
        const found = await check(code);
        expect(found).toHaveLength(1);
        expect(explicitAnyMessage("src/model.ts", found[0])).toMatch(/type guard/);
        expect(await check("// moved\n" + code, code)).toEqual([]);
    });

    it("cannot reuse a local alias to an existing any for new casts", async () => {
        const before = "type Legacy = any; type Wide = Legacy; const old: Legacy = read();";
        expect(await check(before + "\nconst next = id as Wide;", before)).toMatchObject([{ line: 2 }]);
        expect(await check(before + "\nconst next: Other = read();", before)).toEqual([]);
    });

    it("reports a second assertion even if the intermediate cast is old", async () => {
        const before = "const input = data as unknown;";
        expect(await check(before + "\nconst id = input as string;", before))
            .toMatchObject([{ line: 2, kind: "unsafe-unknown" }]);
    });

    it("checks renamed parameters but recognizes runtime narrowing of the same input", async () => {
        const before = "function parse(x: number) { return x; }";
        for (const name of ["x", "raw"]) {
            const prefix = "function parse(" + name + ": unknown) { ";
            expect(await check(prefix + "return " + name + "; }", before)).toHaveLength(1);
            expect(await check(prefix + "if (typeof " + name + " === 'number') return " + name + "; throw Error(); }", before)).toEqual([]);
        }
        expect(await check("function parse(x: unknown) { { const x = 2; log(x); } return x; }", before)).toHaveLength(1);
        expect(await check("function parse(x: unknown) { if (typeof x === 'number') log(x); return x; }", before)).toHaveLength(1);
        expect(await check("function parse(x: unknown) { return typeof x === 'number' ? x! as number : 0; }", before)).toEqual([]);
    });

    it("catches erased annotations before type checking a project", async () => {
        for (const before of [
            "function f(unit: number) { return unit; }",
            "interface Options { unit: number }",
            "class Options { unit: number = 0; }",
            "let unit: number;",
        ]) {
            expect(await check(before.replace("number", "unknown"), before)).toMatchObject([{ kind: "unsafe-unknown" }]);
        }
    });

    it.each([
        "const x = 'as unknown as T'; const any = Promise.any([]);",
        "function parse(v: unknown) { return typeof v === 'string' ? v.trim() : ''; }",
        "function parse(v: unknown) { if (typeof v === 'string') return v as string; }",
        "function parse(v: unknown) { return isUser(v) ? v : null; }",
        "const raw: unknown = JSON.parse(text); if (typeof raw === 'number') console.log(raw);",
        "try { run(); } catch (err: unknown) { if (err instanceof Error) log(err.message); }",
        "function isText(x: unknown): x is string { return typeof x === 'string'; }",
        "type Dict = Record<string, unknown>;",
    ])("retains a safe boundary or an unrelated name in %s", async code => {
        expect(await check(code)).toEqual([]);
    });
});
