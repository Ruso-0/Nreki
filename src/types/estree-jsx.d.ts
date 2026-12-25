/** The nodes of JSX, as ESLint's parsers make them: the types of ESTree only have those of JavaScript. */
import type { BaseNode, Expression, Literal } from "estree";

declare module "estree" {
    interface JSXIdentifier extends BaseNode {
        type: "JSXIdentifier";
        name: string;
    }
    interface JSXNamespacedName extends BaseNode {
        type: "JSXNamespacedName";
        namespace: JSXIdentifier;
        name: JSXIdentifier;
    }
    interface JSXMemberExpression extends BaseNode {
        type: "JSXMemberExpression";
        object: JSXIdentifier | JSXMemberExpression | JSXNamespacedName;
        property: JSXIdentifier;
    }
    interface JSXEmptyExpression extends BaseNode {
        type: "JSXEmptyExpression";
    }
    interface JSXExpressionContainer extends BaseNode {
        type: "JSXExpressionContainer";
        expression: Expression | JSXEmptyExpression;
    }
    interface JSXSpreadChild extends BaseNode {
        type: "JSXSpreadChild";
        expression: Expression;
    }
    interface JSXText extends BaseNode {
        type: "JSXText";
        value: string;
        raw: string;
    }
    interface JSXAttribute extends BaseNode {
        type: "JSXAttribute";
        name: JSXIdentifier | JSXNamespacedName;
        value: Literal | JSXExpressionContainer | JSXElement | JSXFragment | null;
    }
    interface JSXSpreadAttribute extends BaseNode {
        type: "JSXSpreadAttribute";
        argument: Expression;
    }
    interface JSXOpeningElement extends BaseNode {
        type: "JSXOpeningElement";
        name: JSXIdentifier | JSXNamespacedName | JSXMemberExpression;
        attributes: Array<JSXAttribute | JSXSpreadAttribute>;
        selfClosing: boolean;
    }
    interface JSXClosingElement extends BaseNode {
        type: "JSXClosingElement";
        name: JSXIdentifier | JSXNamespacedName | JSXMemberExpression;
    }
    type JSXChild = JSXText | JSXExpressionContainer | JSXSpreadChild | JSXElement | JSXFragment;
    interface JSXElement extends BaseNode {
        type: "JSXElement";
        openingElement: JSXOpeningElement;
        children: JSXChild[];
        closingElement: JSXClosingElement | null;
    }
    interface JSXFragment extends BaseNode {
        type: "JSXFragment";
        children: JSXChild[];
    }
    interface NodeMap {
        JSXAttribute: JSXAttribute;
        JSXElement: JSXElement;
        JSXFragment: JSXFragment;
        JSXOpeningElement: JSXOpeningElement;
    }
}
