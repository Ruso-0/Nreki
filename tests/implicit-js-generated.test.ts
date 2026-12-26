import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AstSandbox } from "../src/ast-sandbox.js";
import { CircuitBreaker } from "../src/circuit-breaker.js";
import { detectModeAsync } from "../src/detect-mode.js";
import { NrekiEngine } from "../src/engine.js";
import { ReactEslintSidecar } from "../src/eslint-sidecar.js";
import { handleBatchEdit, handleEdit } from "../src/handlers/code/edit.js";
import { NrekiKernel } from "../src/kernel/nreki-kernel.js";
import { TokenMonitor } from "../src/monitor.js";
import { matchPatch } from "../src/patch-target.js";
import { checkGeneratedEdit, inspectGeneratedFileOnRead } from "../src/utils/generated-guard.js";
import { findNewSuppressions } from "../src/utils/suppression-guard.js";

let root: string;
let engine: NrekiEngine | undefined;
beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "nreki-site-validation-"));
    vi.stubEnv("NREKI_SEMANTIC", "");
    vi.stubEnv("NREKI_VOYAGE_API_KEY", "");
    vi.stubEnv("VOYAGE_API_KEY", "");
});
afterEach(() => {
    engine?.shutdown();
    engine = undefined;
    vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true });
});

function write(file: string, content: string): string {
    const full = path.join(root, file);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
    return full;
}

function open() {
    engine = new NrekiEngine({ dbPath: path.join(root, ".nreki.db"), watchPaths: [root] });
    return { engine, monitor: new TokenMonitor(), sandbox: new AstSandbox(), circuitBreaker: new CircuitBreaker(root) };
}

describe("implicit JS diagnostics for static sites", () => {
    it("finds nested JS without a manifest and reports only introduced, high-confidence diagnostics", async () => {
        const original = "export const legacy = alreadyBroken;\n";
        const file = write("scripts/entry.js", original);
        write("scripts/site.css", "body { color: red }\n");
        expect(await detectModeAsync(root)).toBe("file");
        const kernel = new NrekiKernel();
        kernel.boot(root, "file");
        expect(kernel.getSemanticCoverage(file)).toMatchObject({ backend: "typescript", implicitJs: true, outsideProgram: false });
        const preview = async (addition: string) => kernel.previewAtomicBatch([{
            targetFile: file, proposedContent: original + addition, baseContent: original,
        }]);
        for (const [source, code] of [
            ["export const x = noSuchName;", "TS2304"],
            ["function f(x) {} f(1, 2);", "TS2554"],
            ["const x = 0; x = 4;", "TS2588"],
            ["const x = 0; const x = 4;", "TS2451"],
            ["import { thing } from './missing.mjs'; thing();", "TS2307"],
            ["import './missing.mjs';", "TS"],
            ["'value'.undeniablyMissing();", "TS2339"],
        ]) {
            const check = await preview(source);
            expect(check.safe, source).toBe(false);
            expect(check.errorText, source).toContain(code);
        }
        const accepted = await preview("import './site.css'; import 'untyped-library';\nconst ref = document.querySelector('.box'); ref.value = process.env.VALUE;\n");
        expect(accepted.safe, accepted.errorText).toBe(true);
        expect(fs.readFileSync(file, "utf8")).toBe(original);
    });

    it("lets a classic script use page globals but still blocks typos and a module's missing names", async () => {
        write("index.html", '<script src="forms.js"></script><script src="contact.js"></script>');
        write("forms.js", "(() => {\n  window.FPForms = { validate: () => true };\n})();\nfunction helper(x) {\n  return x * 2;\n}\n");
        const classic = "(() => {\n  const status = document.body;\n  status.hidden = false;\n})();\n";
        const contact = write("contact.js", classic);
        const moduleSource = "export function total(x) {\n  return x;\n}\n";
        const mod = write("total.mjs", moduleSource);
        const kernel = new NrekiKernel();
        kernel.boot(root, "file");
        const preview = (targetFile: string, base: string, proposed: string) =>
            kernel.previewAtomicBatch([{ targetFile, proposedContent: proposed, baseContent: base }]);

        // Globals that another script puts on the page are invisible to TypeScript here.
        for (const added of ["  FPForms.validate();\n", "  helper(1);\n"]) {
            const check = await preview(contact, classic, classic.replace("  status.hidden = false;\n", "  status.hidden = false;\n" + added));
            expect(check.safe, added + (check.errorText ?? "")).toBe(true);
        }
        // A typo of a visible name is still a bug.
        const typo = await preview(contact, classic, classic.replace("status.hidden", "statuss.hidden"));
        expect(typo.safe).toBe(false);
        expect(typo.errorText).toContain("TS2552");
        // In a module an unknown name is usually a missing import.
        const missing = await preview(mod, moduleSource, moduleSource.replace("return x;", "return formatTotal(x);"));
        expect(missing.safe).toBe(false);
        expect(missing.errorText).toContain("TS2304");
    });

    // Field report 2026-12-19 (Sweegene): `pista.error` on getElementById's HTMLElement was told as a new error (TS2551,
    // "Did you mean 'onerror'?"), while `pista.load()` on the same line and `pista.volume` (TS2339) were not. `error` is
    // a property of the <audio> it really is: TypeScript only sees the generic type.
    it("does not call a concrete element's property on a generic DOM type a typo, and still catches real typos", async () => {
        const original = "const pista = document.getElementById('musica-fondo');\nconst boton = document.querySelector('.musica');\n";
        const file = write("musica.js", original);
        const kernel = new NrekiKernel();
        kernel.boot(root, "file");
        const preview = (addition: string) => kernel.previewAtomicBatch([{ targetFile: file, proposedContent: original + addition, baseContent: original }]);
        for (const source of [
            "if (pista.error) pista.load();\n",
            "pista.volume = .3;\n",
            "if (!boton.hidden) boton.focus();\n",
        ]) {
            const check = await preview(source);
            expect(check.safe, source + (check.errorText ?? "")).toBe(true);
        }
        for (const source of [
            "document.body.hiden = true;\n",
            "'musica'.toUppercase();\n",
            "pista.addEventListner('error', () => {});\n",
            "addEventListener('pointerdown', e => { if (e.pointerTyp) return; });\n",
        ]) {
            const check = await preview(source);
            expect(check.safe, source).toBe(false);
            expect(check.errorText, source).toContain("TS2551");
        }
    });

    it("checks a direct JS importer in the same preview and respects explicit checkJs:false", async () => {
        const before = "export function item(id, kind) { return id + kind; }\n";
        const targetFile = write("item.js", before);
        write("view.js", "import { item } from './item.js'; item(1, 2);\n");
        const kernel = new NrekiKernel();
        kernel.boot(root, "file");
        const result = await kernel.previewAtomicBatch([{ targetFile, proposedContent: before.replace("id, kind", "id").replace(" + kind", ""), baseContent: before }], ["view.js"]);
        expect(result.safe).toBe(false);
        expect(result.structured?.some(d => d.file === "view.js" && d.code === "TS2554")).toBe(true);
        write("jsconfig.json", JSON.stringify({ compilerOptions: { allowJs: true, checkJs: false } }));
        const configured = new NrekiKernel();
        configured.boot(root, "file");
        expect(configured.getSemanticCoverage(targetFile).backend).toBeNull();
    });
});

describe("generated sources and edit guards", () => {
    const page = '<section id="hero">\n<!-- layout:head -->\n<p>synced</p>\n<!-- /layout:head -->\n<p>local</p>\n</section>';
    it("points to the real partial on read and protects single/batch edits before writing", async () => {
        write("partials/head.html", "<p>synced</p>");
        const file = write("index.html", page);
        const deps = open();
        const patch = { path: "index.html", symbol: "hero", mode: "patch", search_text: "<p>synced</p>", replace_text: "<p>new</p>" };
        expect(inspectGeneratedFileOnRead(root, file, page)).toContain("partials/head.html");
        for (const result of [
            await handleEdit({ action: "edit", ...patch }, deps),
            await handleBatchEdit({ action: "batch_edit", edits: [patch] }, deps),
        ]) {
            expect(result.isError).toBe(true);
            expect(result.content[0].text).toContain("partials/head.html");
        }
        expect(fs.readFileSync(file, "utf8")).toBe(page);
        expect(checkGeneratedEdit(root, file, page, page.replace("hero", "intro").replace("local", "other"))).toBeNull();
        const forced = await handleEdit({ action: "edit", _nreki_bypass: "generated_ok", ...patch }, deps);
        expect(forced.isError, forced.content[0].text).not.toBe(true);
        expect(fs.readFileSync(file, "utf8")).toContain("<p>new</p>");
    });

    it("distinguishes generated headers and build output from ordinary source", () => {
        write("src/colors.ts", "export const color = 'red';");
        const file = path.join(root, "bundle.js");
        const head = "// @generated source: src/colors.ts\n";
        expect(checkGeneratedEdit(root, file, head, head + "1;")).toMatchObject({ sourceRel: "src/colors.ts", shouldRedirect: true });
        expect(checkGeneratedEdit(root, file, "// @generated", "// @generated\n1;")?.kind).toBe("generated-header");
        expect(checkGeneratedEdit(root, file, "// Session tokens are generated by the server.\nconst token = read();", "// Session tokens are generated by the server.\nconst token = write();")).toBeNull();
        // Build output only warns: nothing redirects or blocks the edit.
        const built = checkGeneratedEdit(root, path.join(root, "dist", "bundle.js"), "1;", "2;");
        expect(built).toMatchObject({ kind: "build-output", shouldRedirect: false });
        expect(built?.message).toContain("[GENERATED WARNING]");
        expect(checkGeneratedEdit(root, file, 'const message = "Generated by a test";', "1;")).toBeNull();
    });

    it("allows a new @ts-expect-error in a test file and still blocks it in production source", async () => {
        const marker = "// " + "@ts-expect-error";
        const prodFile = write("src/price.ts", "export function price(): number {\n    return 1;\n}\n");
        const testFile = write("tests/price.test.ts", "export function probe(): number {\n    return 1;\n}\n");
        const deps = open();
        const addMarker = (file: string, symbol: string) => handleBatchEdit({
            action: "batch_edit",
            edits: [{ path: file, symbol, mode: "patch", search_text: "    return 1;", replace_text: `    ${marker}\n    return 1;` }],
        }, deps);

        const prod = await addMarker("src/price.ts", "price");
        expect(prod.isError).toBe(true);
        expect(prod.content[0].text).toContain("@ts-expect-error");
        expect(fs.readFileSync(prodFile, "utf8")).not.toContain(marker);

        const test = await addMarker("tests/price.test.ts", "probe");
        expect(test.isError, test.content[0].text).not.toBe(true);
        expect(fs.readFileSync(testFile, "utf8")).toContain(marker);
    });

    it("recognizes common generated-file headers that state the fact in a sentence", () => {
        const file = path.join(root, "client.js");
        for (const head of [
            "// This file is auto-generated. DO NOT EDIT.",
            "// Code generated from schema.graphql. DO NOT EDIT.",
            "/* eslint-disable */\n/**\n * This file was automatically generated by json-schema-to-typescript.\n * DO NOT MODIFY IT BY HAND.\n */",
            "# This file is autogenerated by pip-compile with Python 3.12",
            "// <auto-generated />",
        ]) {
            expect(checkGeneratedEdit(root, file, head + "\nconst a = 1;", head + "\nconst a = 2;")?.kind, head).toBe("generated-header");
        }
        for (const prose of ["// This file handles generated tokens.", "// Tokens are auto-generated by the server."]) {
            expect(checkGeneratedEdit(root, file, prose + "\nconst a = 1;", prose + "\nconst a = 2;"), prose).toBeNull();
        }
    });

    it("returns actionable file errors for single and batched edits on a directory", async () => {
        fs.mkdirSync(path.join(root, "src"));
        const deps = open();
        const edit = { path: "src", symbol: "greet", new_code: "function greet() {}" };
        for (const result of [
            await handleEdit({ action: "edit", ...edit }, deps),
            await handleBatchEdit({ action: "batch_edit", edits: [edit] }, deps),
        ]) {
            expect(result.isError).toBe(true);
            expect(result.content[0].text).toContain("Path is a directory");
        }
    });

    it("matches protected rule aliases and detects React findings outside ESLint's cwd", async () => {
        for (const rule of ["react-x/no-missing-key", "nreki-a11y/alt-text"]) {
            const directive = "// eslint-disable-next-line " + rule;
            expect(findNewSuppressions("a.tsx", "", directive)).not.toHaveLength(0);
            expect(findNewSuppressions("a.tsx", directive, directive + "\nlet a = 1;")).toHaveLength(0);
        }
        const errors = await new ReactEslintSidecar().validate('export const Page = () => <img src="x" />;', path.join(root, "Page.tsx"));
        expect(errors.map(e => e.code)).toContain("REACT-alt-text");
    });

    it("preserves existing interior indentation in a CRLF fuzzy multiline patch", () => {
        const match = matchPatch("    first();\r\n    second();", "f", "first();\nsecond();", "newFirst();\n    newSecond();", "\r\n");
        expect(match.replacement).toBe("    newFirst();\r\n    newSecond();");
    });
});

