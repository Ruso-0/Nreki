import { createHash } from "node:crypto";
import type { ASTParser, ParseResult } from "../parser.js";

// Shared by readers of symbol parses. Store only extracted JS data, never WASM trees.
// The text budget counts UTF-16 units, including the backing source of possible slices.
const maxEntries = 10;
const maxTextUnits = 32 * 1024 * 1024;
type NavigationParse = ParseResult & { revision: string };
const entries = new Map<string, {
    parser: WeakRef<ASTParser>; hash: string; result: NavigationParse; textUnits: number;
}>();
let retainedText = 0;

export async function parseNavigationSource(parser: ASTParser, file: string, content: string): Promise<NavigationParse> {
    const hash = createHash("sha256").update(content).digest("hex");
    const cached = entries.get(file);
    if (cached?.parser.deref() === parser && cached.hash === hash) {
        entries.delete(file);
        entries.set(file, cached);
        return cached.result;
    }

    const result = { ...await parser.parse(file, content), revision: hash.slice(0, 16) };
    let textUnits = content.length;
    for (const chunk of result.chunks) {
        textUnits += chunk.rawCode.length + chunk.shorthand.length + chunk.symbolName.length + (chunk.cssName?.length ?? 0);
        for (const list of [chunk.aliases, chunk.cssFocusNames, chunk.consumes, chunk.produces]) {
            for (const name of list ?? []) textUnits += name.length;
        }
    }
    // Look up the entry again because another call may have completed during parse.
    const previous = entries.get(file);
    if (previous) {
        retainedText -= previous.textUnits;
        entries.delete(file);
    }
    if (result.chunks.length && textUnits <= maxTextUnits) {
        while (entries.size >= maxEntries || retainedText + textUnits > maxTextUnits) {
            const oldest = entries.entries().next().value;
            if (!oldest) break;
            retainedText -= oldest[1].textUnits;
            entries.delete(oldest[0]);
        }
        entries.set(file, { parser: new WeakRef(parser), hash, result, textUnits });
        retainedText += textUnits;
    }
    return result;
}
