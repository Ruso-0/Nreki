/** What the programs of several configs share of the packages that they find installed. */
import { describe, expect, it } from "vitest";
import * as ts from "typescript";
import { InstalledFiles } from "../src/kernel/backends/ts-installed-files.js";

const PACKAGE = "/x/node_modules/one/index.d.ts", OWN = "/x/src/a.d.ts", CODE = "/x/node_modules/one/index.ts";

/** Programs over some files, that keep which ones they read from outside. */
function programs(): { texts: Map<string, string>; asked: string[]; installed: InstalledFiles; next: (options?: ts.CompilerOptions) => ts.CompilerHost } {
    const texts = new Map([PACKAGE, OWN, CODE].map(name => [name, "export declare const one: 1;\n"])), asked: string[] = [], installed = new InstalledFiles();
    const next = (options: ts.CompilerOptions = {}): ts.CompilerHost => {
        const host = ts.createCompilerHost(options);
        host.readFile = name => installed.read(name, file => {
            asked.push(file);
            return texts.get(file);
        });
        installed.shareWith(host, options);
        return host;
    };
    return { texts, asked, installed, next };
}

const { ES2022, ES2020 } = ts.ScriptTarget;

describe("the installed files that several configs read", () => {
    it("are read once for each edit, and parsed again only when they change", () => {
        const { texts, asked, installed, next } = programs(), first = next().getSourceFile(PACKAGE, ES2022);
        expect(first?.text).toBe("export declare const one: 1;\n");
        expect(next({ strict: true, types: [] }).getSourceFile(PACKAGE, ES2022)).toBe(first);
        expect(asked).toEqual([PACKAGE]);
        installed.readAgain();
        expect(next().getSourceFile(PACKAGE, ES2022)).toBe(first);
        expect(asked).toEqual([PACKAGE, PACKAGE]);
        texts.set(PACKAGE, "export declare const one: 2;\n");
        installed.readAgain();
        expect(next().getSourceFile(PACKAGE, ES2022)?.text).toBe("export declare const one: 2;\n");
        texts.delete(PACKAGE);
        installed.readAgain();
        expect(next().getSourceFile(PACKAGE, ES2022)).toBeUndefined();
    });

    it("are others when they would not be parsed the same", () => {
        const { next } = programs(), first = next().getSourceFile(PACKAGE, ES2022);
        const how = { languageVersion: ES2022, impliedNodeFormat: ts.ModuleKind.ESNext } as const;
        expect(next().getSourceFile(PACKAGE, ES2020)).not.toBe(first);
        expect(next().getSourceFile(PACKAGE, how)).not.toBe(first);
        expect(next().getSourceFile(PACKAGE, how)).toBe(next().getSourceFile(PACKAGE, how));
        expect(next({ lib: ["lib.es2022.d.ts"] }).getSourceFile(PACKAGE, ES2022)).not.toBe(first);
        expect(next({ target: ES2020 }).getSourceFile(PACKAGE, ES2022)).not.toBe(first);
        expect(next().getSourceFile(PACKAGE, ES2022, undefined, true)).not.toBe(first);
    });

    it.each([["the project", OWN], ["a package that has its code", CODE]])("are not the ones of %s", (_whose, name) => {
        const { next } = programs();
        expect(next().getSourceFile(name, ES2022)).not.toBe(next().getSourceFile(name, ES2022));
    });

    it("of the project are read each time", () => {
        const { asked, next } = programs();
        next().getSourceFile(OWN, ES2022);
        next().getSourceFile(OWN, ES2022);
        expect(asked).toEqual([OWN, OWN]);
    });

    it("are forgotten when many programs go by without them", () => {
        const { next } = programs(), first = next().getSourceFile(PACKAGE, ES2022);
        const after = (count: number): ts.SourceFile | undefined => {
            for (let i = 0; i < count; i++) next();
            return next().getSourceFile(PACKAGE, ES2022);
        };
        expect(after(15)).toBe(first);
        expect(after(15)).toBe(first);
        expect(after(17)).not.toBe(first);
    });
});
