/**
 * eslint-alt-text.ts — the `alt-text` rule of the React shield, without a plugin.
 *
 * It follows eslint-plugin-jsx-a11y's `alt-text` with default options: <img>,
 * <object>, <area> and <input type="image"> need a text alternative. That plugin
 * supports ESLint up to 9, and ESLint 9 is deprecated; its maintained fork
 * pulls a minimatch with an open advisory. The rule is small, so NREKI keeps it.
 */

import type { Rule } from "eslint";
import type { JSXAttribute, JSXOpeningElement, Literal } from "estree";

/** A dynamic expression: its value is unknown, but present. */
const DYNAMIC = Symbol("dynamic");

function getProp(node: JSXOpeningElement, name: string): JSXAttribute | undefined {
    for (const attr of node.attributes) {
        if (attr.type === "JSXAttribute" && attr.name.type === "JSXIdentifier" && attr.name.name.toLowerCase() === name) return attr;
    }
    return undefined;
}

/** What jsx-ast-utils' getPropValue reports for the cases the rule distinguishes. */
function propValue(attr: JSXAttribute): Literal["value"] | typeof DYNAMIC {
    const value = attr.value;
    if (value === null) return true; // <img alt />
    if (value.type === "Literal") return value.value;
    if (value.type !== "JSXExpressionContainer") return DYNAMIC;
    const expr = value.expression;
    switch (expr.type) {
        case "Literal": return expr.value;
        case "Identifier": return expr.name === "undefined" ? undefined : DYNAMIC;
        case "JSXEmptyExpression": return undefined;
        case "TemplateLiteral":
            return expr.expressions.length ? DYNAMIC : expr.quasis.map(q => q.value.cooked ?? "").join("");
        default: return DYNAMIC;
    }
}

function hasValue(attr: JSXAttribute | undefined): boolean {
    if (!attr) return false;
    const value = propValue(attr);
    return value !== undefined && value !== null && value !== false && value !== "";
}

/** alt="" (decorative) or a present, non-empty value; a bare `alt` or alt={undefined} is not. */
function validAlt(attr: JSXAttribute): boolean {
    const value = propValue(attr);
    if (value === "") return true;
    return attr.value !== null && Boolean(value);
}

function elementName(node: JSXOpeningElement): string | null {
    return node.name.type === "JSXIdentifier" ? node.name.name : null;
}

const ALTERNATIVE = "a text alternative through the `alt`, `aria-label`, or `aria-labelledby` prop.";

const altText: Rule.RuleModule = {
    meta: {
        type: "problem",
        docs: { description: "Require a text alternative on img, object, area and input[type=image]" },
        schema: [],
    },
    create(context) {
        const report = (node: JSXOpeningElement, message: string) => context.report({ node, message });
        return {
            JSXOpeningElement(node) {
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
                    const children = node.parent.type === "JSXElement" ? node.parent.children : [];
                    const hasChildren = children.some(child => child.type !== "JSXText" || child.value.trim() !== "");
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
