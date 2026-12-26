/**
 * A project of more than 1,000 files is checked with only what most of its files declare, in a `.d.ts` that is not on the
 * disk. Where the project names a `.ts` itself, in `paths` (every Nx monorepo does) or in the `exports` of a package,
 * TypeScript did not look for that `.d.ts`. It failed, and no edit of a file with that import could be written, or the
 * import was left without types, and any mistake went in.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import * as ts from "typescript";
import Parser from "web-tree-sitter";
import { classifyAndGenerateShadow } from "../src/hologram/shadow-generator.js";
import { lookBehind } from "../src/kernel/backends/ts-hidden-files.js";
import { NrekiKernel } from "../src/kernel/nreki-kernel.js";

const grammar = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "wasm", "tree-sitter-typescript.wasm");
const OPTIONS = { target: "es2022", module: "esnext", moduleResolution: "bundler", strict: true, noEmit: true, skipLibCheck: true, types: [] };
const LIB = "export function make(n: number): string {\n    return String(n);\n}\n\nexport function join(all: string[]): string {\n    return all.join();\n}\n";
const roots: string[] = [];
let parser: Parser, language: Parser.Language;

beforeAll(async () => {
    await Parser.init();
    parser = new Parser();
    language = await Parser.Language.load(grammar);
});
afterEach(() => roots.splice(0).forEach(root => fs.rmSync(root, { recursive: true, force: true })));

type Fields = Record<string, string | boolean | Record<string, string | string[]>>;
interface Layout {
    /** What `src/app.ts` imports. */
    name: string;
    files: Record<string, string>;
    options?: Fields;
    /** The folder that `node_modules/@org/lib` leads to. */
    linked?: string;
}

function open({ name, files, options, linked }: Layout): { kernel: NrekiKernel; app: string; text: string } {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-named-files-")), text = `import { make } from "${name}";\n\nexport const made: string = make(1);\n`;
    roots.push(root);
    const all = { "tsconfig.json": JSON.stringify({ compilerOptions: { ...OPTIONS, ...options }, include: ["src", "lib"] }), "src/app.ts": text, ...files };
    for (const [file, content] of Object.entries(all)) {
        fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
        fs.writeFileSync(path.join(root, file), content);
    }
    if (linked) {
        fs.mkdirSync(path.join(root, "node_modules/@org"), { recursive: true });
        fs.symlinkSync(path.join(root, linked), path.join(root, "node_modules/@org/lib"), "junction");
    }
    const kernel = new NrekiKernel();
    kernel.setJitParser(parser, language);
    kernel.setJitClassifier(classifyAndGenerateShadow);
    kernel.boot(root, "hologram");
    return { kernel, app: path.join(root, "src/app.ts"), text };
}

const packageJson = (fields: Fields): string => JSON.stringify({ name: "@org/lib", version: "1.0.0", type: "module", ...fields });

const LAYOUTS: Record<string, Layout> = {
    "an alias": { name: "@org/lib", files: { "lib/index.ts": LIB }, options: { paths: { "@org/lib": ["./lib/index.ts"] } } },
    "an alias with a wildcard": { name: "@org/lib", files: { "lib/index.ts": LIB }, options: { paths: { "@org/*": ["./*/index.ts"] } } },
    "an alias of a .tsx": { name: "@org/lib", files: { "lib/index.tsx": LIB }, options: { jsx: "preserve", paths: { "@org/lib": ["./lib/index.tsx"] } } },
    "the exports of a linked package": { name: "@org/lib", files: { "lib/index.ts": LIB, "lib/package.json": packageJson({ exports: "./index.ts" }) }, linked: "lib" },
    "the imports of a package": { name: "#lib", files: { "lib/index.ts": LIB, "package.json": packageJson({ imports: { "#lib": "./lib/index.ts" } }) } },
    "an import with the extension": {
        name: "@org/lib/index.ts", files: { "lib/index.ts": LIB, "lib/package.json": packageJson({ exports: { "./*": "./*" } }) }, linked: "lib",
        options: { allowImportingTsExtensions: true },
    },
    // The way that already worked.
    "an alias without the extension": { name: "@org/lib", files: { "lib/index.ts": LIB }, options: { paths: { "@org/lib": ["./lib/index"] } } },
};

describe("a .ts that a big project names itself", () => {
    it.each(Object.entries(LAYOUTS))("%s: checks who imports it", async (_, layout) => {
        const { kernel, app, text } = open(layout), send = (proposedContent: string) => kernel.interceptAtomicBatch([{ targetFile: app, proposedContent }]);
        const wrong = await send(text.replace("make(1)", 'make("1")'));
        expect(wrong.structured?.map(e => e.code)).toEqual(["TS2345"]);
        const right = await send(text.replace("make(1)", "make(2)"));
        expect(right.structured ?? []).toEqual([]);
        expect(right.safe).toBe(true);
    });

    it("adds the import that an edit forgot", async () => {
        const { kernel, app, text } = open(LAYOUTS["an alias"]);
        const done = await kernel.interceptAtomicBatch([{ targetFile: app, proposedContent: `${text}export const all: string = join([made]);\n` }]);
        expect(done.structured ?? []).toEqual([]);
        expect(done.safe).toBe(true);
        expect(done.errorText).toContain("AUTO-HEAL");
    });

    it("looks for the import of an edit in a package that uses its own name, one edit after another", async () => {
        const self = 'import { make } from "@org/lib";\n\nexport const own: string = make(1);\n', layout = LAYOUTS["the exports of a linked package"];
        const { kernel, app, text } = open({ ...layout, files: { ...layout.files, "lib/self.ts": self } }), other = path.join(app, "../../lib/self.ts");
        const send = async (...edits: [file: string, text: string][]) => {
            const done = await kernel.interceptAtomicBatch(edits.map(([targetFile, was]) => ({ targetFile, proposedContent: was.replace("make(1)", "lost(1)") })));
            return done.structured?.map(e => e.code);
        };
        expect(await send([other, self], [app, text])).toEqual(["TS2304", "TS2304"]);
        expect(await send([app, text])).toEqual(["TS2304"]);
    });

    it("keeps to the names of the config that the edited file goes by", async () => {
        const { kernel, app, text } = open({
            name: "@org/lib", files: {
                "package.json": JSON.stringify({ devDependencies: { typescript: "^7.1.0" } }), "lib/index.ts": LIB,
                "tsconfig.json": JSON.stringify({ files: [], references: [{ path: "./src" }] }),
                "src/tsconfig.json": JSON.stringify({ compilerOptions: { ...OPTIONS, composite: true, paths: { "@org/lib": ["../lib/index.ts"] } } }),
            },
        });
        const send = (proposedContent: string) => kernel.interceptAtomicBatch([{ targetFile: app, proposedContent }]);
        expect((await send(text.replace("make(1)", "make(2)"))).structured ?? []).toEqual([]);
        expect((await send(text.replace("make(1)", 'make("1")'))).structured?.map(e => e.code)).toEqual(["TS2345"]);
    });

    it("looks in the files of a copy of the host, which can have others", () => {
        const texts = new Map([["/app.ts", 'import { make } from "./lib";\nexport const made = make;\n'], ["/lib.ts", LIB]]), options = { noLib: true, types: [] };
        const host = ts.createCompilerHost(options);
        lookBehind(host, () => false);
        const program = ts.createProgram(["/app.ts"], options, {
            ...host, fileExists: name => texts.has(name),
            getSourceFile: (name, how) => texts.has(name) ? ts.createSourceFile(name, texts.get(name) ?? "", how) : undefined,
        });
        expect(program.getSourceFiles().map(file => file.fileName)).toEqual(["/lib.ts", "/app.ts"]);
    });
});
