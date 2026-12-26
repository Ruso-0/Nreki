import type { ASTParser } from "../parser.js";
import { estimateTokens } from "./token-estimator.js";

const LANDMARKS = new Set(["html", "head", "body", "main", "header", "footer", "nav", "section", "article", "aside", "form", "dialog"]);
const SECTIONING = new Set(["main", "section", "article", "aside", "nav"]);

/** One entry per element, with page furniture folded and template comments kept verbatim. */
async function htmlOutline(file: string, source: string, parser: ASTParser) {
    return parser.parseRaw(file, source, tree => {
        const lines: string[] = [];
        // One unquoted attribute must not cost the whole outline: say where the tree may drift.
        if (tree.rootNode.hasError) {
            const broken = tree.rootNode.descendantsOfType("ERROR")[0] ?? tree.rootNode;
            lines.push(`[parse error near L${broken.startPosition.row + 1}: ranges after it may be approximate]`);
        }
        let elements = 0;
        const stack = [{ node: tree.rootNode, inSection: false }];
        for (let next = stack.pop(); next; next = stack.pop()) {
            const { node, inSection } = next;
            if (node.type === "comment") {
                lines.push(node.text);
                continue;
            }
            const tag = node.firstNamedChild;
            const isElement = tag?.type === "start_tag" || tag?.type === "self_closing_tag";
            const name = isElement ? tag.firstNamedChild?.text.toLowerCase() ?? "" : "";
            if (isElement) {
                const folded = name === "head" || (!inSection && (name === "header" || name === "footer"));
                const heading = /^h[1-6]$/.test(name);
                const named = tag.namedChildren.some(attr => attr.type === "attribute" &&
                    ["id", "class"].includes(attr.firstNamedChild?.text.toLowerCase() ?? ""));
                if (LANDMARKS.has(name) || heading || named) {
                    const range = `L${node.startPosition.row + 1}-L${node.endPosition.row + 1}`;
                    const shortHeading = heading && node.namedChildCount === 3 && node.namedChild(1)?.type === "text" &&
                        node.endIndex - node.startIndex <= 120;
                    // A heading with inline markup still shows its words.
                    const words = heading && !shortHeading
                        ? " " + node.descendantsOfType("text").map(t => t.text.trim()).filter(Boolean).join(" ").slice(0, 100)
                        : "";
                    lines.push(`[element] ${shortHeading ? node.text : tag.text + words} (${range}${folded ? ", folded" : ""})`);
                    elements++;
                }
                if (folded) {
                    for (const comment of node.descendantsOfType("comment")) lines.push(comment.text);
                    continue;
                }
            }
            const children = node.namedChildren;
            for (let i = children.length - 1; i >= 0; i--) {
                const child = children[i];
                if (child.type === "comment" || child.type.endsWith("element")) {
                    stack.push({ node: child, inSection: inSection || SECTIONING.has(name) });
                }
            }
        }
        const text = lines.join("\n");
        return elements && text.length < source.length ? { text, elements } : null;
    });
}

export async function compressHtml(file: string, source: string, parser: ASTParser, outline: boolean) {
    const view = outline ? await htmlOutline(file, source, parser) : null;
    const tokensSaved = view ? estimateTokens(source) - estimateTokens(view.text) : 0;
    const useOutline = view && tokensSaved > 0;
    const compressed = useOutline ? view.text : source;
    return {
        compressed, originalSize: source.length, compressedSize: compressed.length,
        ratio: source.length ? 1 - compressed.length / source.length : 0,
        tokensSaved: Math.max(0, tokensSaved), chunksFound: useOutline ? view.elements : 0,
        htmlView: useOutline ? "outline" as const : "source" as const,
    };
}
