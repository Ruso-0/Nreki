/**
 * A named replace and a file-scope patch in one call, in a process of its own: the fault that this looks for never came back,
 * and only another process can be stopped then. Usage: tsx replace-beside-a-footer.ts <file>
 */
import path from "node:path";
import { AstSandbox } from "../../src/ast-sandbox.js";
import { ASTParser } from "../../src/parser.js";
import { batchSemanticEdit } from "../../src/semantic-edit.js";

const file = process.argv[2];
const parser = new ASTParser();
const sandbox = new AstSandbox();
await parser.initialize();
await sandbox.initialize();
const result = await batchSemanticEdit([
    { path: file, symbol: "first", mode: "replace", new_code: "export function first() { return 2; }" },
    { path: file, symbol: "", mode: "patch", search_text: "// footer", replace_text: "// end" },
], parser, sandbox, path.dirname(file));
if (!result.success) throw new Error(result.error);
