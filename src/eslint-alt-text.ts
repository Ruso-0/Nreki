/**
 * eslint-alt-text.ts — the `alt-text` rule of the React shield, without a plugin.
 *
 * It follows eslint-plugin-jsx-a11y's `alt-text` with default options: <img>,
 * <object>, <area> and <input type="image"> need a text alternative. That plugin
 * supports ESLint up to 9, and ESLint 9 is deprecated; its maintained fork
 * pulls a minimatch with an open advisory. The rule is small, so NREKI keeps it.
 */

import type { Rule } from "eslint";

interface JsxNode { type: string }
interface JsxName extends JsxNode { name?: string | JsxNode }
interface JsxExpression extends JsxNode {
    value?: unknown;
    name?: string;
    expressions?: JsxNode[];
    quasis?: Array<{ value: { cooked?: string | null } }>;
}
interface JsxAttribute extends JsxNode {
    name: JsxName;
    value: (JsxNode & { value?: unknown; expression?: JsxExpression }) | null;
}
interface JsxOpeningElement extends JsxNode {
    name: JsxName;
    attributes: JsxAttribute[];
    parent?: JsxNode & { children?: Array<JsxNode & { value?: string }> };
}

/** A dynamic expression: its value is unknown, but present. */
const DYNAMIC = Symbol("dynamic");

function getProp(node: JsxOpeningElement, name: string): JsxAttribute | undefined {
    return node.attributes.find(attr => attr.type === "JSXAttribute" &&
        attr.name.type === "JSXIdentifier" && String(attr.name.name).toLowerCase() === name);
}

/** What jsx-ast-utils' getPropValue reports for the cases the rule distinguishes. */
function propValue(attr: JsxAttribute): unknown {
    const value = attr.value;
    if (value === null) return true; // <img alt />
    if (value.type === "Literal") return value.value;
    if (value.type !== "JSXExpressionContainer" || !value.expression) return DYNAMIC;
    const expr = value.expression;
    switch (expr.type) {
        case "Literal": return expr.value;
        case "Identifier": return expr.name === "undefined" ? undefined : DYNAMIC;
        case "JSXEmptyExpression": return undefined;
        case "TemplateLiteral":
            return expr.expressions?.length ? DYNAMIC : (expr.quasis ?? []).map(q => q.value.cooked ?? "").join("");
        default: return DYNAMIC;
    }
}

function hasValue(attr: JsxAttribute | undefined): boolean {
    if (!attr) return false;
    const value = propValue(attr);
    return value !== undefined && value !== null && value !== false && value !== "";
}

/** alt="" (decorative) or a present, non-empty value; a bare `alt` or alt={undefined} is not. */
function validAlt(attr: JsxAttribute): boolean {
    const value = propValue(attr);
    if (value === "") return true;
    return attr.value !== null && Boolean(value);
}

function elementName(node: JsxOpeningElement): string | null {
    return node.name.type === "JSXIdentifier" && typeof node.name.name === "string" ? node.name.name : null;
}

const ALTERNATIVE = "a text alternative through the `alt`, `aria-label`, or `aria-labelledby` prop.";

const altText: Rule.RuleModule = {
    meta: {
        type: "problem",
        docs: { description: "Require a text alternative on img, object, area and input[type=image]" },
        schema: [],
    },
    create(context) {
        const report = (node: JsxOpeningElement, message: string) =>
            context.report({ node: node as unknown as Rule.Node, message });
        return {
            JSXOpeningElement(raw: unknown) {
                const node = raw as JsxOpeningElement;
                const name = elementName(node);
                if (name === "img") {
                    const alt = getProp(node, "alt");
                    if (alt) {
                        if (!validAlt(alt)) report(node, "Invalid alt value for img. Use alt=\"\" for presentational images.");
                        return;
                    }
                    const role = getProp(node, "role");
                    const roleValue = role ? propValue(role) : undefined;
                    if (roleValue === "presentation" || roleValue === "none") {
                        report(node, "Prefer alt=\"\" over a presentational role. First rule of aria is to not use aria if it can be achieved via native HTML.");
                        return;
                    }
                    const ariaLabel = getProp(node, "aria-label");
                    if (ariaLabel) {
                        if (!hasValue(ariaLabel)) report(node, "The aria-label attribute must have a value. The alt attribute is preferred over aria-label for images.");
                        return;
                    }
                    const labelledBy = getProp(node, "aria-labelledby");
                    if (labelledBy) {
                        if (!hasValue(labelledBy)) report(node, "The aria-labelledby attribute must have a value. The alt attribute is preferred over aria-labelledby for images.");
                        return;
                    }
                    report(node, "img elements must have an alt prop, either with meaningful text, or an empty string for decorative images.");
                    return;
                }
                if (name === "object") {
                    const children = node.parent?.children ?? [];
                    const hasChildren = children.some(child => child.type !== "JSXText" || (child.value ?? "").trim() !== "");
                    if (hasValue(getProp(node, "aria-label")) || hasValue(getProp(node, "aria-labelledby")) ||
                        hasValue(getProp(node, "title")) || hasChildren) return;
                    report(node, "Embedded <object> elements must have alternative text by providing inner text, aria-label or aria-labelledby props.");
                    return;
                }
                const imageInput = name === "input" && (() => {
                    const type = getProp(node, "type");
                    return type !== undefined && propValue(type) === "image";
                })();
                if (name !== "area" && !imageInput) return;
                if (hasValue(getProp(node, "aria-label")) || hasValue(getProp(node, "aria-labelledby"))) return;
                const alt = getProp(node, "alt");
                if (alt && validAlt(alt)) return;
                report(node, name === "area"
                    ? `Each area of an image map must have ${ALTERNATIVE}`
                    : `<input> elements with type="image" must have ${ALTERNATIVE}`);
            },
        };
    },
};

/** Registered under its own namespace so it never collides with a project's jsx-a11y rules. */
export const nrekiA11yPlugin = { meta: { name: "nreki-a11y" }, rules: { "alt-text": altText } };
