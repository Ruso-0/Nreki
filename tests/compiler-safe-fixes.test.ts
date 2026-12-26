import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import ts from "typescript";
import { TsCompilerWrapper } from "../src/kernel/backends/ts-compiler-wrapper.js";
import { NrekiKernel } from "../src/kernel/nreki-kernel.js";

describe("TypeScript code actions applied during edits", () => {
    const base = "class Base { run() {} }\n";
    const check = async (code: string, insertion?: string) => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-fixes-"));
        const targetFile = path.join(root, "test.ts");
        try {
            fs.writeFileSync(path.join(root, "tsconfig.json"), JSON.stringify({
                compilerOptions: { strict: true, types: [], target: "ES2022", noImplicitOverride: true },
            }));
            fs.writeFileSync(targetFile, base);
            const kernel = new NrekiKernel();
            kernel.boot(root, "project");
            const result = await kernel.interceptAtomicBatch([{ targetFile, proposedContent: base + code }]);
            expect(result.safe, result.errorText).toBe(insertion !== undefined);
            if (insertion !== undefined) {
                await kernel.commitToDisk();
                expect(fs.readFileSync(targetFile, "utf8")).toBe(base + insertion);
            } else {
                expect(fs.readFileSync(targetFile, "utf8")).toBe(base);
            }
        } finally {
            fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
        }
    };

    it("allows one annotation insertion in the diagnosed file and no other change", async () => {
        const compiler = new TsCompilerWrapper();
        const file = ts.createSourceFile("app.ts", "class Cart {}", ts.ScriptTarget.Latest);
        compiler["lastRawDiagnostics"] = [{
            category: ts.DiagnosticCategory.Error, code: 4114, file, start: 0, length: 1, messageText: "Missing override",
        }];
        const service = ts.createLanguageService({
            getCompilationSettings: () => ({}), getScriptFileNames: () => [], getScriptVersion: () => "0",
            getScriptSnapshot: () => undefined, getCurrentDirectory: () => ".", getDefaultLibFileName: () => "lib.d.ts",
            readFile: () => undefined, fileExists: () => false,
        });
        compiler["language"] = service;
        const fixes = vi.spyOn(service, "getCodeFixesAtPosition");
        try {
            for (const [fixName, newText] of [["fixOverrideModifier", "override "], ["addVoidToPromise", "<void>"]]) {
                const insert = { span: { start: 0, length: 0 }, newText };
                const target = { fileName: file.fileName, textChanges: [insert] };
                const other = { ...target, fileName: "other.ts" };
                fixes.mockReturnValue([
                    { fixName, description: "replacement", changes: [{ ...target, textChanges: [{ newText, span: { start: 0, length: 1 } }] }] },
                    { fixName, description: "wrong file", changes: [other] },
                    { fixName, description: "two files", changes: [target, other] },
                    { fixName, description: "two changes", changes: [{ ...target, textChanges: [insert, insert] }] },
                    { fixName, description: "wrong text", changes: [{ ...target, textChanges: [{ ...insert, newText: "other" }] }] },
                    { fixName, description: "one insertion", changes: [target] },
                ]);
                const allowed = await compiler.getAutoFixes(file.fileName, {
                    file: file.fileName, line: 1, column: 1, code: "TS4114", message: "Missing override",
                });
                expect(allowed.map(fix => fix.description)).toEqual(["one insertion"]);
            }
        } finally {
            fixes.mockRestore();
            service.dispose();
        }
    });

    it("adds a missing override", () =>
        check("class Sub extends Base { run() {} }", "class Sub extends Base { override run() {} }"));
    it("never removes an invalid override", () => check("class Sub extends Base { override typo() {} }"));
    it("supplies the omitted void type parameter", () =>
        check("new Promise(resolve => resolve());", "new Promise<void>(resolve => resolve());"));
    it("never widens an explicit promise", () => check("new Promise<number>(resolve => resolve());"));
});
