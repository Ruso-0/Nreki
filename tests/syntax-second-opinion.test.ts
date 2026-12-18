import { describe, expect, it } from "vitest";
import { AstSandbox } from "../src/ast-sandbox.js";
import { balancedCss } from "../src/utils/syntax-second-opinion.js";

const sandbox = new AstSandbox();
const valid = async (code: string, language: string, original?: string) => (await sandbox.validateCode(code, language, original)).valid;

describe("code the grammar does not know is not a syntax error", () => {
    it.each([
        ["tsx", 'export const Icon = () => <button className="[&_svg]:size-4 [&>span]:p-1">x</button>;\n'],
        ["tsx", 'export const Photo = () => <img src="https://cdn.example/p?w=128&h=128" alt="Values & Errors" />;\n'],
        ["typescript", 'let encoder: import("tiktoken").Tiktoken | null = null;\nexport const ready = () => encoder !== null;\n'],
        ["typescript", "export interface State<in out T> { value: T }\n"],
        ["typescript", "export type * from './types';\n"],
        ["javascript", 'export const link = <a href="/a?x=1&y=2">go</a>;\n'],
        ["css", ".card {\n  color: red;\n  .dark & { color: white; }\n  &:has(+ code) { margin: 0; }\n}\n"],
        ["css", "@layer base { :root { --a: #fff; } }\n@custom-media --xs (min-width: 32rem);\n.a { background: url(data:image/svg+xml;utf8,<svg x='1'>{}) }\n"],
    ])("%s: %s", async (language, code) => {
        expect(await valid(code, language)).toBe(true);
    });

    it.each([
        ["tsx", "export const Icon = () => <button className={a>x</button>;\n"],
        ["typescript", "export function f(a: number {\n  return a;\n}\n"],
        ["javascript", "const a = (1 + ;\n"],
        ["css", ".a { color: red; \n.b { color: blue; }\n"],
        ["css", ".a { content: \"open; }\n"],
        ["python", "def f(a):\n    return (a\n"],
    ])("a real error is still one (%s)", async (language, code) => {
        expect(await valid(code, language)).toBe(false);
    });

    it("says where TypeScript sees it", async () => {
        const { errors } = await sandbox.validateCode('let e: import("x").Y | null = null;\nexport const a = (1;\n', "typescript");
        expect(errors.map(e => e.line)).toEqual([2]);
    });
});

describe("what was broken before the edit does not refuse it", () => {
    const header = "#define API extern\nAPI PyObject_HEAD void* ptr;\nint size(int a) {\n  return a;\n}\n";

    it("in any language, unless the edit breaks something else", async () => {
        expect(await valid(header, "c")).toBe(false); // the macro hides the grammar's view
        expect(await valid(header.replace("return a;", "return a + 1;"), "c", header)).toBe(true);
        expect(await valid(header.replace("return a;", "return (a + 1;"), "c", header)).toBe(false);
        const broken = "def a():\n    return (1\n\ndef b():\n    return 2\n";
        expect(await valid(broken.replace("return 2", "return 3"), "python", broken)).toBe(true);
    });

    it("fixing it is accepted, breaking it in another way is not", async () => {
        const broken = "export const a = (1;\nexport const b = 2;\n";
        expect(await valid("export const a = (1);\nexport const b = 2;\n", "typescript", broken)).toBe(true);
        expect(await valid("export const a = [1;\nexport const b = 2;\n", "typescript", broken)).toBe(false);
    });
});

describe("balancedCss", () => {
    it.each([["a{b:c}", true], ["a{b:c", false], ["a{b:c}}", false], ["a{/* } */b:c}", true], ["a{b:c} /* open", false],
        ["a{b:')'}", true], [".color\\:black{b:c}", true], ["a{b:url(x{y)}", true], ["a[b='c']{d:e}", true], ["a{b:c]", false]])("%s -> %s", (css, expected) => {
        expect(balancedCss(css)).toBe(expected);
    });
});
