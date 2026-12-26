/**
 * ts-missing-types.ts — the errors that are there only because packages are not installed.
 *
 * In a fresh clone TypeScript knows nothing of what comes from a package, and says nothing of it. It does complain of the
 * code around it:
 *  - a name that a package declares for every file is unknown (`setImmediate`, `expect`);
 *  - a class or an interface lacks the members that it takes from a package (`this.emit`, `this.props`);
 *  - the parameters of a callback given to a package have no type;
 *  - a variable is still what it was declared to be, `undefined` too, after something of a package is assigned to it or
 *    compared with it.
 * Such an error says nothing of the edit, and it is left out. One that TypeScript has any other reason for stays: a name
 * like one that is there, a member that the edit took out, an `any` that somebody wrote, a path that assigns nothing.
 */
import * as ts from "typescript";
import { asksForPackage, dependenciesMissing, hasNodeTypes, isGlobalOfPackage, isMemberOfNode } from "../missing-dependencies.js";
import { groupBy, type CodeBefore } from "./ts-code-before.js";
import { withoutSuggestion, type TsErrorBaseline } from "./ts-error-baseline.js";
import { shareable } from "./ts-installed-files.js";

/** What TypeScript gives to a thing it could not find. It has the Any flag too, but isn't the type of JSON.parse or an explicit any. */
export function isErrorType(type: ts.Type): boolean {
    return "intrinsicName" in type && type.intrinsicName === "error";
}

/** The methods that give `undefined` or `null` when there is nothing to give. */
const CAN_GIVE_NOTHING = /^(?:at|exec|find(?!All|Many|\w*(?:Index|OrCreate|OrFail|OrThrow)$)\w*|first|get|getItem|last|match|pop|shift)$/;

/** The errors that can come from what a variable holds, from whether a path ends, or from a property that a package may declare. */
const WORTH_A_SECOND_LOOK = new Set([
    1360, 2322, 2339, 2345, 2353, 2355, 2362, 2363, 2365, 2366, 2454, 2488, 2534, 2538, 2571, 2739, 2740, 2741, 2745, 2769, 7030, 7053, 18046,
]);

const { SyntaxKind } = ts;
const ASSIGNS = new Set<ts.SyntaxKind>([SyntaxKind.EqualsToken, SyntaxKind.QuestionQuestionEqualsToken, SyntaxKind.BarBarEqualsToken]);
const COMPARES = new Set<ts.SyntaxKind>([
    SyntaxKind.EqualsEqualsToken, SyntaxKind.EqualsEqualsEqualsToken, SyntaxKind.ExclamationEqualsToken, SyntaxKind.ExclamationEqualsEqualsToken,
]);
/** What is expected of these is expected of what they hold. */
const HANDS_DOWN = new Set<ts.SyntaxKind>([
    SyntaxKind.ParenthesizedExpression, SyntaxKind.ConditionalExpression, SyntaxKind.ObjectLiteralExpression, SyntaxKind.PropertyAssignment,
    SyntaxKind.SpreadAssignment, SyntaxKind.ArrayLiteralExpression, SyntaxKind.TemplateSpan, SyntaxKind.TemplateExpression,
    SyntaxKind.JsxExpression, SyntaxKind.JsxAttribute, SyntaxKind.JsxSpreadAttribute, SyntaxKind.JsxAttributes, SyntaxKind.BinaryExpression,
]);

const isAccess = (node: ts.Node): node is ts.PropertyAccessExpression | ts.ElementAccessExpression =>
    ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node);

/** The innermost node that an error marks. */
function markedNode({ file, start, length }: ts.DiagnosticWithLocation): ts.Node {
    let node: ts.Node = file;
    for (;;) {
        const inner = ts.forEachChild(node, child => child.getStart(file) <= start && start + length <= child.end ? child : undefined);
        if (!inner) return node;
        node = inner;
    }
}

/** Whether TypeScript knows of a member like the one that is not there. */
const hasOneLikeIt = (diag: ts.Diagnostic): boolean => / Did you mean\b/.test(ts.flattenDiagnosticMessageText(diag.messageText, "\n"));

/** Whether it marks a method of the timers of Node. */
const isOfTimer = ({ file, start, length }: ts.DiagnosticWithLocation): boolean =>
    /^(?:close|hasRef|ref|refresh|unref)$/.test(file.text.slice(start, start + length));

/** Whether it is of a value that can be `undefined` or `null`, in a program that has `__nrekiOther` for the types that were lost. */
const isOfNothing = ({ messageText }: ts.Diagnostic): boolean =>
    / is possibly '|Type '(?:null|undefined)' is not assignable|^(?:Property .* on type|Type) '__nrekiOther \| (?:null|undefined)'(?:\.| must)/
        .test(ts.flattenDiagnosticMessageText(messageText, "\n"));

/** Whether it is of a place in a file. */
const isPlaced = (diag: ts.Diagnostic): diag is ts.DiagnosticWithLocation =>
    diag.file !== undefined && typeof diag.start === "number" && typeof diag.length === "number";

/** One of the values that an expression can give. `isLeft`: the first one of `a ?? b` or `a || b`, given only if it is something. */
interface Value {
    value: ts.Expression;
    isLeft: boolean;
}

/** A value that is given where a type is asked for. */
interface Given {
    asked: ts.Type;
    value: ts.Expression;
}

/** A type that is named in the text of another one, and where. */
interface Named {
    name: string;
    at: number;
}

/** What is asked for, as text, with what it names. */
interface Asked {
    value: ts.Expression;
    type: string;
    named: readonly Named[];
}

/**
 * The types that the text of a type names, `unknown` too. A key, a text or the path of a file can have the same letters: of
 * `{ T: "T"; of: import("/T/own").Result<T> }`, only the last `T` is one.
 */
function typesNamedIn(type: string): Named[] {
    const named: Named[] = [], start = "let type: ";
    const visit = (node: ts.Node): void => {
        const isNamed = node.kind === SyntaxKind.UnknownKeyword || (ts.isIdentifier(node) && ts.isTypeReferenceNode(node.parent));
        if (isNamed) named.push({ name: node.getText(), at: node.getStart() - start.length });
        ts.forEachChild(node, visit);
    };
    visit(ts.createSourceFile("type.ts", start + type, ts.ScriptTarget.Latest, true));
    return named;
}

const hasName = (named: readonly Named[], name: string): boolean => named.some(one => one.name === name);

function valuesOf(node: ts.Expression, isLeft = false): Value[] {
    if (ts.isParenthesizedExpression(node)) return valuesOf(node.expression, isLeft);
    if (ts.isConditionalExpression(node)) return [...valuesOf(node.whenTrue, isLeft), ...valuesOf(node.whenFalse, isLeft)];
    if (ts.isBinaryExpression(node)) {
        const { left, right, operatorToken: { kind } } = node;
        if (kind === SyntaxKind.BarBarToken || kind === SyntaxKind.QuestionQuestionToken) return [...valuesOf(left, true), ...valuesOf(right, isLeft)];
        if (kind === SyntaxKind.AmpersandAmpersandToken) return valuesOf(right, isLeft); // TypeScript knows what the left one adds
    }
    return [{ value: node, isLeft }];
}

/** `process.exit(1);`: nothing after it runs. */
const isExit = (node: ts.Node | undefined): node is ts.ExpressionStatement =>
    !!node && ts.isExpressionStatement(node) && ts.isCallExpression(node.expression) && /^process\.(?:abort|exit)$/.test(node.expression.expression.getText());

/** What a function gives: the value of `x => x.id`, or the one of each `return`. `undefined`: it can end without giving any. */
function valuesGivenBy(node: ts.Node): (ts.Expression | undefined)[] {
    const body = ts.isFunctionLike(node) && "body" in node ? node.body : undefined, values: (ts.Expression | undefined)[] = [];
    const visit = (inner: ts.Node): void => {
        if (ts.isReturnStatement(inner)) values.push(inner.expression);
        if (!ts.isFunctionLike(inner)) ts.forEachChild(inner, visit);
    };
    if (body && ts.isBlock(body)) {
        visit(body);
        if (node.flags & ts.NodeFlags.HasImplicitReturn && !isExit(body.statements.at(-1))) values.push(undefined);
    } else if (body && ts.isExpression(body)) values.push(body);
    return values;
}

/** Whether the code asks if there is anything in a value: `if (user)`, `!user`, `user?.name`, `user ?? other`, `user === null`. */
function isAsked(node: ts.Node): boolean {
    const { parent } = node;
    if (ts.isParenthesizedExpression(parent)) return isAsked(parent);
    if (ts.isPrefixUnaryExpression(parent)) return parent.operator === SyntaxKind.ExclamationToken;
    if (ts.isIfStatement(parent) || ts.isWhileStatement(parent) || ts.isDoStatement(parent)) return parent.expression === node;
    if (ts.isConditionalExpression(parent)) return parent.condition === node;
    if (isAccess(parent) || ts.isCallExpression(parent)) return parent.expression === node && !!parent.questionDotToken;
    if (!ts.isBinaryExpression(parent)) return false;
    const { left, right, operatorToken: { kind } } = parent;
    if (COMPARES.has(kind)) return /^(?:undefined|null)$/.test((left === node ? right : left).getText());
    return left === node && (kind === SyntaxKind.AmpersandAmpersandToken || kind === SyntaxKind.BarBarToken || kind === SyntaxKind.QuestionQuestionToken);
}

/** A name as the type has it: `{ "color": 1 }`, `Props["color"]`. */
const nameOf = (node: ts.Node, sf: ts.SourceFile): string => ts.isStringLiteralLike(node) ? node.text : node.getText(sf);

/** The names in a type like `"title" | "color"`. */
const namesIn = (type: ts.Type): string[] => (type.isUnion() ? type.types : [type]).flatMap(part => part.isStringLiteral() ? [part.value] : []);

const isTemplate = (type: ts.Type): type is ts.TemplateLiteralType => !!(type.flags & ts.TypeFlags.TemplateLiteral);

/** The parts of a type that a template can give, for how it begins and how it ends: for `local:${id}`, the first of `"local:a" | "sync:a"`. */
function partsGivenBy({ head, templateSpans }: ts.TemplateExpression, type: ts.Type): ts.Type[] {
    const begins = head.text, ends = templateSpans[templateSpans.length - 1].literal.text;
    return (type.isUnion() ? type.types : [type]).filter(part => {
        if (part.isStringLiteral()) return part.value.startsWith(begins) && part.value.slice(begins.length).endsWith(ends);
        if (!isTemplate(part)) return false;
        // Where it says something, it says all of it: `/users${id}` is not one of `/users/${string}`.
        return (begins === "" || begins.startsWith(part.texts[0])) && (ends === "" || ends.endsWith(part.texts[part.texts.length - 1]));
    });
}

/** Text put in a file. Of two in the same place, the one with the lower order goes first. */
interface Added {
    at: number;
    order: number;
    text: string;
}

/**
 * What `MissingTypes.filled` puts around the values of packages. Nobody declares `__nrekiNotInstalled`, and TypeScript gives
 * it the type that it gives to all that a missing package has: the one of a thing that cannot be checked until it is there.
 */
const HELPERS = `
type __nrekiUnseen = __nrekiNotInstalled;
interface __nrekiOther { __nreki: 1; [member: string]: __nrekiUnseen }
declare function __nrekiFits<V, T = __nrekiUnseen>(value: V): NonNullable<T>;
declare function __nrekiFitsOrNot<V, T = __nrekiUnseen>(value: V): NonNullable<T> | undefined;
declare function __nrekiSome<V>(value: V): {};
declare function __nrekiSomeOrNot<V>(value: V): {} | undefined;
declare function __nrekiByPackage<V>(value: V): __nrekiUnseen;
declare function __nrekiNever<V>(value: V): never;
declare function __nrekiClass<V>(value: V): { new (...args: never[]): object; [Symbol.hasInstance]<T>(value: T): value is T & __nrekiUnseen };
declare function __nrekiSubclass<V>(value: V): { new (...args: never[]): object; [Symbol.hasInstance]<T>(value: T): value is T & __nrekiOther };
`;
/** What Node's types say of a timer. For TypeScript it is a number, as in a browser. */
const NODE_TIMERS = `
interface __nrekiTimer { close(): this; hasRef(): boolean; ref(): this; refresh(): this; unref(): this; [Symbol.toPrimitive](): number }
declare function clearInterval(timer: __nrekiTimer | undefined): void;
declare function clearTimeout(timer: __nrekiTimer | undefined): void;
declare function setInterval<A, T extends A[]>(run: (...args: T) => void, every?: number, ...args: T): __nrekiTimer;
declare function setInterval(run: (nothing: void) => void, every?: number): __nrekiTimer;
declare function setTimeout<A, T extends A[]>(run: (...args: T) => void, after?: number, ...args: T): __nrekiTimer;
declare function setTimeout(run: (nothing: void) => void, after?: number): __nrekiTimer;
`;
/** What the types of React, and others, say of JSX: what is between the tags is `children`, and anything can have a `key`. */
const JSX_TYPES = `
declare namespace JSX { interface ElementChildrenAttribute { children: {} } interface IntrinsicAttributes { key?: string | number | bigint | null; children?: __nrekiUnseen } }
`;

/** One check of an edited program. */
export class MissingTypes {
    private readonly checker: ts.TypeChecker;
    /** By folder, whether the packages of its files are missing. */
    private readonly folders = new Map<string, boolean>();
    /** By expression that is an `any`, whether a package gave it. */
    private readonly unseen = new Map<ts.Node, boolean>();
    /** By block, the last place where its code asks if there is anything in each thing. */
    private readonly asked = new Map<ts.Node, ReadonlyMap<ts.Symbol, number>>();
    private knownCode?: CodeBefore;
    private knownBefore?: ts.TypeChecker;

    /** `before`: the errors that the project had. `unfilled`: the check that this program was made for, with text put in it. */
    constructor(
        private readonly program: ts.Program, private readonly host: ts.CompilerHost,
        private readonly root: string, private readonly before: TsErrorBaseline, private readonly unfilled?: MissingTypes,
    ) {
        this.checker = program.getTypeChecker();
    }

    /** The errors that would be there with the packages too. */
    public without(diags: readonly ts.Diagnostic[]): ts.Diagnostic[] {
        const inClone = (diag: ts.Diagnostic): diag is ts.DiagnosticWithLocation => isPlaced(diag) && this.arePackagesMissing(diag.file);
        const left = diags.filter(diag => !inClone(diag) || !this.isOfPackage(diag));
        // The second look skips what TypeScript skips with `skipLibCheck`: a declaration file.
        const gone = this.goneWithPackages(left.filter(inClone).filter(diag =>
            (WORTH_A_SECOND_LOOK.has(diag.code) || isOfNothing(diag)) && !diag.file.isDeclarationFile && !hasOneLikeIt(diag) && !this.takesNoChildren(diag)));
        return left.filter(diag => !gone.has(diag));
    }

    /** What each thing of the edited code was. */
    private get codeBefore(): CodeBefore {
        return this.knownCode ??= this.before.codeBefore(this.program);
    }

    /** Who knows what the project had before the edit. */
    private get checkerBefore(): ts.TypeChecker {
        return this.knownBefore ??= this.unfilled?.checkerBefore ?? this.before.programBefore(this.program, this.host).getTypeChecker();
    }

    private arePackagesMissing({ fileName }: ts.SourceFile): boolean {
        const folder = fileName.slice(0, fileName.lastIndexOf("/") + 1);
        let missing = this.folders.get(folder);
        if (missing === undefined) this.folders.set(folder, missing = dependenciesMissing(fileName, this.root));
        return missing;
    }

    private isOfPackage(diag: ts.DiagnosticWithLocation): boolean {
        const { file } = diag, { code } = withoutSuggestion(diag);
        // An unknown name that asks for a package reads as a typo once the file has a similar one (`Buffer`, next to a `buffer`).
        if (code !== diag.code && asksForPackage(code)) return true;
        const node = markedNode(diag), { parent } = node;
        if (!parent) return false;
        const name = nameOf(node, file), { types } = this.program.getCompilerOptions();
        switch (code) {
            case 2304: case 2581: case 2592: case 2867: case 2868: { // Cannot find name, and is it of jQuery, or of Bun?
                // The global `crypto` is not the module that has its name: it has other members.
                const read = ts.isPropertyAccessExpression(parent) ? `${name}.${parent.name.text}` : name;
                return (this.before.has(diag) || [name, read].some(global => isGlobalOfPackage(global, file.fileName, types))) && !this.isOfProject(node, name);
            }
            case 2305: { // Module has no exported member
                const from = ts.findAncestor(node, ts.isImportDeclaration) ?? ts.findAncestor(node, ts.isExportDeclaration);
                const module = from?.moduleSpecifier && this.checker.getSymbolAtLocation(from.moduleSpecifier);
                return !!module && this.mayInherit(this.checker.getTypeOfSymbol(module), name);
            }
            case 2694: { // Namespace has no exported member: a project can add to `JSX` or `Express`, and the rest of it is in a package
                const space = ts.isQualifiedName(parent) ? parent.left.getText(file) : "";
                return space === "JSX" || (space === "NodeJS" ? isMemberOfNode(space, name, file.fileName, types) : isGlobalOfPackage(space, file.fileName, types));
            }
            case 2708: // Cannot use namespace as a value: the project adds a type to the `jest` of a package
                return isGlobalOfPackage(name, file.fileName, types);
            case 2339: case 2550: { // Property does not exist, and is it of a newer library?
                const owner = ts.isPropertyAccessExpression(parent) ? parent.expression : ts.isBindingElement(parent) ? parent.parent
                    : parent.parent && ts.isIndexedAccessTypeNode(parent.parent) ? parent.parent.objectType : undefined;
                if (!owner) return false;
                const type = this.checker.getNonNullableType(this.checker.getTypeAtLocation(owner)), known = type.getSymbol()?.name ?? "";
                // `import.meta.env`: the tool that builds the project says what there is, and the project already reads it.
                return this.mayInherit(type, name) || isMemberOfNode(known, name, file.fileName, types) || (known === "ImportMeta" && this.before.has(diag));
            }
            case 2347: // Untyped function calls may not accept type arguments
                return ts.isCallOrNewExpression(node) && this.isUnseen(node.expression);
            case 2538: // Type cannot be used as an index type
                return this.isUnseen(node);
            case 2554: { // Expected 0 arguments: a class with no constructor of its own has the one of a package
                const made = diag.start === node.getStart(file) ? parent : node; // it marks the arguments that are too many
                return ts.isNewExpression(made) && !this.checker.getResolvedSignature(made)?.declaration
                    && this.isFromPackage([this.checker.getTypeAtLocation(made.expression)], "constructor");
            }
            case 2556: { // A spread argument must have a tuple type: what `(...args) => run(...args)` gets from a package is one
                const given = ts.isSpreadElement(node) ? this.declarationOf(node.expression) : undefined;
                return !!given && ts.isParameter(given) && !!given.dotDotDotToken && this.isTypedByPackage(given);
            }
            case 2559: { // No properties in common with a type: all of its own are optional, and it takes the others from a package
                const given = ts.isJsxOpeningLikeElement(parent) ? parent.attributes : ts.isVariableDeclaration(parent) && parent.initializer ? parent.initializer : node;
                const asked = ts.isExpression(given) || ts.isJsxAttributes(given) ? this.checker.getContextualType(given) : undefined;
                return !!asked && this.membersGivenBy(given).some(member => this.mayInherit(asked, member, true));
            }
            case 2683: { // 'this' implicitly has type 'any'. TypeScript says if it hides another one: that of a class is the one that was meant.
                const owner = ts.findAncestor(node, part => ts.isFunctionLike(part) && !ts.isArrowFunction(part));
                return !!owner && !(diag.relatedInformation?.length && ts.findAncestor(owner.parent, ts.isClassElement)) && this.isExpectedByPackage(owner);
            }
            case 4111: // Property comes from an index signature
                return ts.isPropertyAccessExpression(parent) && this.hasKeysOfPackage(parent);
            case 4112: case 4113: { // `override`, and nothing to override
                const extended = ts.findAncestor(node, ts.isClassLike)?.heritageClauses?.find(({ token }) => token === SyntaxKind.ExtendsKeyword)?.types[0];
                return !!extended && this.isFromPackage([this.checker.getTypeAtLocation(extended)], name);
            }
            case 7006: case 7019: case 7031: { // Parameter implicitly has an 'any' type
                const parameter = ts.findAncestor(node, ts.isParameter);
                return !!parameter && (this.isExpectedByPackage(parameter.parent) || this.isInsideOfUnseen(parameter));
            }
            default: return false;
        }
    }

    /** `import("pkg")`, of a package that is not there: for TypeScript it is a promise of `any`. */
    private isMissingModule(node: ts.Node): boolean {
        return ts.isCallExpression(node) && node.expression.kind === SyntaxKind.ImportKeyword && !this.checker.getSymbolAtLocation(node.arguments[0]);
    }

    /** Whether a package gives this value. */
    private isUnseen(node: ts.Node): boolean {
        if (this.isMissingModule(ts.isPropertyAccessExpression(node) ? node.expression : node)) return true; // also its `then`
        const type = this.checker.getTypeAtLocation(node);
        if (isErrorType(type) || !(type.flags & ts.TypeFlags.Any)) return isErrorType(type);
        let known = this.unseen.get(node);
        if (known === undefined) {
            this.unseen.set(node, false); // for one that is made from itself
            this.unseen.set(node, known = this.isMadeOfUnseen(node));
        }
        return known;
    }

    /** What is made of a value of a package, or is a parameter that it would give a type to, is a plain `any`, like one that somebody wrote. */
    private isMadeOfUnseen(node: ts.Node): boolean {
        const values = ts.isExpression(node) ? valuesOf(node) : [];
        if (values.length > 0 && values[0].value !== node) return values.some(({ value }) => this.isUnseen(value));
        if (isAccess(node) || ts.isCallOrNewExpression(node) || ts.isNonNullExpression(node) || ts.isAwaitExpression(node)) return this.isUnseen(node.expression);
        if (ts.isObjectLiteralExpression(node)) return node.properties.some(copy => ts.isSpreadAssignment(copy) && this.isUnseen(copy.expression));
        const declaration = ts.isIdentifier(node) ? this.declarationOf(node) : undefined;
        return !!declaration && this.isTypedByPackage(declaration);
    }

    /** What a name stands for, or the member that an expression reads, also from another file. */
    private symbolOf(node: ts.Node): ts.Symbol | undefined {
        const { checker } = this, { parent } = node; // of `{ rows }`, the variable
        const symbol = ts.isShorthandPropertyAssignment(parent) ? checker.getShorthandAssignmentValueSymbol(parent) : checker.getSymbolAtLocation(node);
        return symbol && symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
    }

    private declarationOf(node: ts.Node): ts.Declaration | undefined {
        return this.symbolOf(node)?.valueDeclaration;
    }

    /**
     * What is given where somebody wrote `never`, for when there is nothing else left: `const left: never = role`. An `any` can
     * be anywhere but there. The `never[]` that TypeScript gives to a `[]` is not one of those: that one lacks a type.
     */
    private givenToNever(node: ts.Node): ts.Expression[] {
        const isNever = (type: ts.TypeNode | undefined): boolean => type?.kind === SyntaxKind.NeverKeyword;
        if (ts.isSatisfiesExpression(node)) return isNever(node.type) ? [node.expression] : [];
        if (ts.isVariableDeclaration(node)) return node.initializer && isNever(node.type) ? [node.initializer] : [];
        if (!ts.isCallOrNewExpression(node) || !node.arguments) return [];
        const parameters = this.checker.getResolvedSignature(node)?.getDeclaration()?.parameters;
        return node.arguments.filter((_, at) => isNever(parameters?.[at]?.type));
    }

    /**
     * Whether a package says what keys a table has: `Record<Size, string>`. For TypeScript they are any, and each can be missing.
     * They can be any for the package too, unless the code has them written, in the table or where it is read.
     */
    private hasKeysOfPackage(read: ts.PropertyAccessExpression | ts.ElementAccessExpression): boolean {
        const declaration = this.declarationOf(read.expression);
        const table = declaration && (ts.isVariableDeclaration(declaration) || ts.isPropertyDeclaration(declaration)) ? declaration.initializer : undefined;
        const isWritten = ts.isPropertyAccessExpression(read) || ts.isStringLiteralLike(read.argumentExpression)
            || (!!table && ts.isObjectLiteralExpression(table) && table.properties.length > 0);
        if (!isWritten) return false;
        const type = this.checker.getTypeAtLocation(read.expression);
        if (type.aliasSymbol?.name === "Record") return !!type.aliasTypeArguments && isErrorType(type.aliasTypeArguments[0]);
        return type.getSymbol()?.declarations?.some(mapped => ts.isMappedTypeNode(mapped)
            && !!mapped.typeParameter.constraint && this.isUnseen(mapped.typeParameter.constraint)) ?? false;
    }

    /** Whether it is for a package to say what a variable or a parameter holds. */
    private isTypedByPackage(declaration: ts.Declaration): boolean {
        const from = ts.isBindingElement(declaration) ? ts.walkUpBindingElementsAndPatterns(declaration) : declaration;
        if (ts.isParameter(from)) return !from.type && this.isExpectedByPackage(from.parent);
        if (!ts.isVariableDeclaration(from) || from.type) return false;
        const { parent: { parent: loop } } = from, value = from.initializer ?? (ts.isForOfStatement(loop) ? loop.expression : undefined);
        return !!value && this.isUnseen(value);
    }

    /** `({ size = "md" }) => …`, given to a package: for want of another, TypeScript takes the type of the default value. */
    private isTypedByDefault(declaration: ts.Node | undefined): declaration is ts.BindingElement | ts.ParameterDeclaration {
        return !!declaration && (ts.isBindingElement(declaration) || ts.isParameter(declaration)) && !!declaration.initializer && this.isTypedByPackage(declaration);
    }

    /** Whether it is a package that says what goes in the place of a callback, or of what holds it. */
    private isExpectedByPackage(node: ts.Node): boolean {
        const expected = ts.isExpression(node) ? this.checker.getContextualType(node) : undefined;
        if (expected && isErrorType(expected)) return true;
        const { parent } = node;
        if (ts.isCallOrNewExpression(parent)) return this.isUnseen(parent.expression);
        if (ts.isTaggedTemplateExpression(parent)) return this.isUnseen(parent.tag);
        if (ts.isJsxElement(parent)) return this.lacksJsxTypes(parent) || this.isUnseen(parent.openingElement.tagName);
        if (ts.isJsxOpeningLikeElement(parent)) return this.isUnseen(parent.tagName);
        if (ts.isReturnStatement(parent) || ts.isArrowFunction(parent)) {
            const maker = ts.findAncestor(parent, ts.isFunctionLike);
            return !!maker && !maker.type && this.isExpectedByPackage(maker);
        }
        if (ts.isBinaryExpression(parent) && ASSIGNS.has(parent.operatorToken.kind)) return this.isUnseen(parent.left);
        if (ts.isBindingElement(parent)) return this.isUnseen(parent.name); // `({ onPress = id => … }: Options)`
        if (ts.isObjectLiteralExpression(parent) || ts.isJsxAttributes(parent)) {
            const name = ts.isObjectLiteralElementLike(node) || ts.isJsxAttribute(node) ? node.name : undefined;
            if (name && this.isExtra(parent, name)) return true;
        }
        return HANDS_DOWN.has(parent.kind) && this.isExpectedByPackage(parent);
    }

    /**
     * Whether it is inside of a call to a package, or of what has a type of one. A function in there can take something that
     * comes from it by a long way: `on("a", once(message => …))`. A local declaration starts its own context.
     */
    private isInsideOfUnseen(node: ts.Node): boolean {
        for (let at = node; at; at = at.parent) {
            const source = ts.isCallOrNewExpression(at) ? at.expression
                : ts.isVariableDeclaration(at) || ts.isPropertyDeclaration(at) ? at.type : undefined;
            if (source && isErrorType(this.checker.getTypeAtLocation(source))) return true;
            if (ts.isFunctionDeclaration(at) || ts.isVariableDeclaration(at)) return false;
        }
        return false;
    }

    /** The names of what an object has, or of what a component is given between its tags, or else by the objects spread in it. */
    private membersGivenBy(node: ts.Node): string[] {
        if (!ts.isJsxAttributes(node)) return this.checker.getPropertiesOfType(this.checker.getTypeAtLocation(node)).map(({ name }) => name);
        return ts.isJsxOpeningElement(node.parent) ? ["children"]
            : node.properties.flatMap(part => ts.isJsxSpreadAttribute(part) ? this.membersGivenBy(part.expression) : []);
    }

    /** Whether a property that is written in an object, and that its type has not, can be one of a package. */
    private isExtra(object: ts.ObjectLiteralExpression | ts.JsxAttributes, written: ts.PropertyName | ts.JsxAttributeName): boolean {
        const expected = ts.isComputedPropertyName(written) ? undefined : this.checker.getContextualType(object);
        return !!expected && this.mayInherit(expected, nameOf(written, object.getSourceFile()), true);
    }

    /**
     * Whether a type can have a member that is not seen because it takes some from a package. To read it, all the parts of a
     * union have to. To write it in an object, one is enough.
     */
    private mayInherit(type: ts.Type, name: string, isEnoughOne = false): boolean {
        const { checker } = this, whole = checker.getNonNullableType(type); // of a type parameter, too
        const lacking = (whole.isUnion() ? whole.types : [whole]).filter(part => !checker.getPropertyOfType(checker.getApparentType(part), name));
        return !name.startsWith("#") && this.isFromPackage(lacking, name, isEnoughOne);
    }

    /** Whether some types take members from a package, and never had one with this name from anywhere else. */
    private isFromPackage(types: readonly ts.Type[], name: string, isEnoughOne = false): boolean {
        const origins = types.map(type => [...this.originsOf(type, name)]), unseen = origins.filter(all => all.includes(null)).length;
        return unseen > 0 && (isEnoughOne || unseen === types.length) && !origins.flat().some(one => one && this.had(one, name));
    }

    /** What gives its members to a type: its declarations, the ones of what it extends or gives again, and `null` for a package. */
    private *originsOf(type: ts.Type, name: string, known = new Set<ts.Node>()): Generator<ts.Declaration | null, void, void> {
        const { checker } = this, own = checker.getApparentType(type);
        if (isErrorType(own)) yield null;
        if (own.isIntersection()) for (const part of own.types) yield* this.originsOf(part, name, known);
        for (const declaration of own.getSymbol()?.declarations ?? []) {
            if (known.has(declaration) && !ts.isMappedTypeNode(declaration)) continue; // an `Omit` of an `Omit` has the same one
            known.add(declaration);
            yield declaration;
            if (ts.isMappedTypeNode(declaration)) {
                const mapped = this.mappedBy(declaration, own, name);
                if (mapped) yield* this.originsOf(mapped, name, known);
            } else if (ts.isSourceFile(declaration)) {
                for (const part of declaration.statements) { // `export * from "pkg"`
                    if (!ts.isExportDeclaration(part) || part.exportClause || !part.moduleSpecifier) continue;
                    const module = checker.getSymbolAtLocation(part.moduleSpecifier);
                    if (module) yield* this.originsOf(checker.getTypeOfSymbol(module), name, known); else yield null;
                }
            } else if (ts.isClassLike(declaration) || ts.isInterfaceDeclaration(declaration)) {
                for (const { token, types } of declaration.heritageClauses ?? []) {
                    if (token === SyntaxKind.ExtendsKeyword) for (const base of types) yield* this.originsOf(checker.getTypeAtLocation(base), name, known);
                }
            }
        }
    }

    /** What a mapped type takes a member from. `Partial<Props>` has all the ones of `Props`, `Omit<Props, "title">` all but one, and `Pick<Props, "title">` only that one. */
    private mappedBy({ typeParameter: { constraint } }: ts.MappedTypeNode, { aliasSymbol, aliasTypeArguments: given = [] }: ts.Type, name: string): ts.Type | undefined {
        const alias = aliasSymbol?.declarations?.find(ts.isTypeAliasDeclaration);
        if (alias?.name.text === "Omit" && this.program.isSourceFileDefaultLibrary(alias.getSourceFile())) return namesIn(given[1]).includes(name) ? undefined : given[0];
        if (!constraint || !ts.isTypeOperatorNode(constraint)) return undefined;
        const of = constraint.type.getText();
        return given[alias?.typeParameters?.findIndex(parameter => parameter.name.text === of) ?? -1];
    }

    /** Whether the project had, before the edit, a member with this name in what gives a type its members. */
    private had(declaration: ts.Declaration, name: string): boolean {
        const isMade = name === "constructor"; // every object has a member with that name, and it is another thing
        // `Users.total`: each of the `Users` has it, and the class does not.
        if (!isMade && ts.isClassLike(declaration) && this.checker.getPropertyOfType(this.checker.getTypeAtLocation(declaration), name)) return true;
        const was = this.codeBefore.nodeBefore(declaration, declaration.getSourceFile()), checker = this.checkerBefore;
        if (!was) return false;
        if (ts.isSourceFile(was)) {
            const module = checker.getSymbolAtLocation(was);
            return !!module && !!checker.tryGetMemberInModuleExports(name, module);
        }
        const type = checker.getTypeAtLocation(was), symbol = ts.isClassLike(was) ? type.getSymbol() : undefined, itself = symbol && checker.getTypeOfSymbol(symbol);
        if (isMade) return itself?.getConstructSignatures().some(made => !!made.declaration) ?? false;
        return [type, itself].some(one => !!one && !!checker.getPropertyOfType(one, name));
    }

    /** Whether an unknown name is of the project all the same: one of its files gives it to the others, or the edit took it out of here. */
    private isOfProject(node: ts.Node, name: string): boolean {
        const { checker, program } = this, key = ts.escapeLeadingUnderscores(name), file = node.getSourceFile();
        const isOwn = (given: ts.Symbol): boolean => // and not the one of a package: `export { expect } from "@playwright/test"`
            !(given.flags & ts.SymbolFlags.Alias && !checker.getAliasedSymbol(given).declarations) && !(given.valueDeclaration && this.isTypedByPackage(given.valueDeclaration));
        if (program.getSourceFiles().some(other => {
            const given = checker.getSymbolAtLocation(other)?.exports?.get(key);
            return given && isOwn(given);
        })) return true;
        let was: ts.Node | undefined;
        ts.findAncestor(node, at => (was = this.codeBefore.nodeBefore(at, file)) !== undefined);
        if (!was?.getSourceFile().text.includes(name)) return false;
        const isGiven = (at: ts.Node): boolean | undefined =>
            ((ts.isParameter(at) || ts.isVariableDeclaration(at) || ts.isBindingElement(at)) && at.name.getText() === name) || ts.forEachChild(at, isGiven);
        if (!ts.isSourceFile(was) && isGiven(was)) return true; // `const trim = (text: string) => …`
        return this.checkerBefore.getSymbolsInScope(was, ts.SymbolFlags.Value | ts.SymbolFlags.Type | ts.SymbolFlags.Alias).some(symbol => {
            if (symbol.name !== name) return false;
            const { declarations = [] } = symbol.flags & ts.SymbolFlags.Alias ? this.checkerBefore.getAliasedSymbol(symbol) : symbol;
            return declarations.some(declaration => !program.isSourceFileDefaultLibrary(declaration.getSourceFile()));
        });
    }

    /** Whether an error is of what is between the tags of a component that takes nothing there, with all of its props in sight. */
    private takesNoChildren(diag: ts.DiagnosticWithLocation): boolean {
        const { parent } = markedNode(diag);
        if (!parent || !ts.isJsxOpeningElement(parent) || !/'children' does not exist/.test(ts.flattenDiagnosticMessageText(diag.messageText, "\n"))) return false;
        const props = this.checker.getContextualType(parent.attributes);
        return !props || !this.mayInherit(props, "children", true);
    }

    private lacksJsxTypes(node: ts.Node): boolean {
        return this.checker.getJsxIntrinsicTagNamesAt(node).length === 0;
    }

    /**
     * The errors that are not there once each value of a package is one that the code around it can use. Only TypeScript can
     * tell, and it is asked: it follows all the paths of the code, and what no package has a part in stays as it was.
     */
    private goneWithPackages(diags: readonly ts.DiagnosticWithLocation[]): Set<ts.Diagnostic> {
        const gone = new Set<ts.Diagnostic>(), files = groupBy(diags, ({ file }) => file), declared = new Set<string>();
        const added = new Map([...files].map(([file, all]) => [file.fileName, this.filled(file, declared, all.some(isOfTimer))]));
        if (declared.size === 0 && [...added.values()].every(adds => adds.length === 0)) return gone;
        const errorsWith = (lost: string) => this.errorsWith(added, [HELPERS, ...declared, `type __nrekiLost = ${lost};`]), now = errorsWith("__nrekiUnseen");
        // That type hides an `undefined` next to it. Where one was lost, it is asked again with another type, which does not.
        const isLost = [...added.values()].some(adds => adds.some(({ text }) => text.includes("__nrekiLost")));
        const lost = isLost ? errorsWith("__nrekiOther") : undefined;
        for (const [file, all] of files) {
            const left = [...now.get(file.fileName) ?? [], ...(lost?.get(file.fileName) ?? []).filter(isOfNothing)].map(({ start = 0 }) => start);
            const old = new Set(this.program.getSemanticDiagnostics(file).map(({ start }) => start)), news = left.filter(start => !old.has(start));
            const places = all.map(diag => ts.findAncestor(markedNode(diag), ts.isStatement) ?? file);
            const isIn = (start: number, { pos, end }: ts.Node): boolean => start >= pos && start < end;
            // A new error says that a value of a package cannot be all that the code asks of it: there, or else anywhere.
            if (news.some(start => !places.some(place => isIn(start, place)))) continue;
            all.forEach((diag, i) => { if (!left.includes(diag.start) && !news.some(start => isIn(start, places[i]))) gone.add(diag); });
        }
        return gone;
    }

    /**
     * The errors of some files with that text put in them. What is `declared` goes in the last file of TypeScript's library: in
     * a file of the project, TypeScript would have to look for each missing package again.
     */
    private errorsWith(added: ReadonlyMap<string, readonly Added[]>, declared: readonly string[]): Map<string, ts.Diagnostic[]> {
        const { program, host } = this, library = program.getSourceFiles().filter(file => program.isSourceFileDefaultLibrary(file)).at(-1);
        const filled = ts.createProgram({
            rootNames: program.getRootFileNames(), options: program.getCompilerOptions(), oldProgram: program,
            host: {
                ...host,
                getSourceFile: (name, options, ...rest) => {
                    const file = shareable(program.getSourceFile(name)), adds = file && added.get(file.fileName);
                    if (file && file === library) return ts.createSourceFile(name, [file.text, ...declared].join("\n"), options, true);
                    if (!file || !adds) return file ?? host.getSourceFile(name, options, ...rest);
                    let text = "", from = 0;
                    for (const add of adds) {
                        text += file.text.slice(from, add.at) + add.text;
                        from = add.at;
                    }
                    return ts.createSourceFile(name, text + file.text.slice(from), options, true);
                },
            },
        });
        const inFilled = new MissingTypes(filled, host, this.root, this.before, this);
        return new Map([...added].map(([name, adds]) => {
            const file = filled.getSourceFile(name);
            return [name, [...filled.getSyntacticDiagnostics(file), ...filled.getSemanticDiagnostics(file)]
                .filter(diag => diag.code !== 8013 && !(isPlaced(diag) && inFilled.isOfPackage(diag))) // 8013: a `!` in a file of JavaScript
                .map(diag => ({ ...diag, start: placeBefore(adds, diag.start ?? 0) }))];
        }));
    }

    /** What has to be put in a file for its values of packages to be the ones that the code expects, and `declared` for that. */
    private filled(sf: ts.SourceFile, declared: Set<string>, hasTimers: boolean): Added[] {
        const { checker } = this, { noUncheckedIndexedAccess, types } = this.program.getCompilerOptions(), adds: Added[] = [];
        if (hasTimers && hasNodeTypes(sf.fileName, types)) declared.add(NODE_TIMERS);
        const put = (node: ts.Node, before: string, after?: string): void => {
            adds.push({ at: node.getStart(sf), order: adds.length, text: before });
            // What closes goes before what opens, and first what opened last.
            if (after) adds.push({ at: node.end, order: -adds.length, text: after });
        };
        const give = (node: ts.Node, type: string): void => {
            const key = ts.isShorthandPropertyAssignment(node.parent) ? `${node.getText()}: ` : "";
            if (sf.flags & ts.NodeFlags.JavaScriptFile) put(node, `${key}/** @type {${type}} */(`, ")"); else put(node, `${key}((`, `) as ${type})`);
        };
        const fill = (node: ts.Expression, helper: string): void => {
            for (const { value, isLeft } of valuesOf(node)) {
                if (this.isUnseen(value) && (isLeft || !this.canBeNothing(value))) put(value, isLeft ? `${helper}OrNot(` : `${helper}(`, ")");
            }
        };
        const visit = (node: ts.Node): void => {
            for (const value of this.givenToNever(node)) if (this.isUnseen(value)) put(value, "__nrekiNever(", ")");
            if (ts.isBinaryExpression(node)) {
                const { left, right, operatorToken: { kind } } = node;
                if (COMPARES.has(kind)) for (const side of [left, right]) fill(side, "__nrekiSome");
                if (ASSIGNS.has(kind) && this.isUnseen(right) && !this.isAskedAfter(node)) fill(right, "__nrekiFits");
                if (kind === SyntaxKind.InstanceOfKeyword && this.isUnseen(right)) {
                    put(right, checker.getTypeAtLocation(left).flags & ts.TypeFlags.Unknown ? "__nrekiClass(" : "__nrekiSubclass(", ")");
                }
            } else if (ts.isTemplateExpression(node)) {
                const expected = checker.getContextualType(node), parts = expected ? partsGivenBy(node, expected) : [];
                if (parts.length > 0 && node.templateSpans.some(({ expression }) => this.isUnseen(expression))) give(node, parts.map(part => this.textOf(part, node)).join(" | "));
            } else if (ts.isObjectLiteralExpression(node)) {
                for (const property of node.properties) if (property.name && this.isExtra(node, property.name)) put(property, "...__nrekiSome({", "})");
            } else if (ts.isJsxAttributes(node)) {
                // An attribute with a hyphen in its name can be on anything.
                for (const attribute of node.properties) if (ts.isJsxAttribute(attribute) && this.isExtra(node, attribute.name)) put(attribute, "x-");
                if (this.lacksJsxTypes(node)) declared.add(JSX_TYPES);
            } else if (ts.isCallOrNewExpression(node) || ts.isJsxOpeningLikeElement(node)) {
                for (const { value, type } of this.lostTypes(node)) give(value, type);
            } else if (ts.isElementAccessExpression(node)) {
                const keys = this.keysOf(node);
                if (keys.length > 0) give(node.argumentExpression, keys.map(key => JSON.stringify(key)).join(" | "));
            } else if (this.isTypedByDefault(node)) put(node.initializer ?? node, "__nrekiByPackage(", ")");
            else if (isExit(node) && this.isUnseen(node.expression)) put(node, "{", ";throw 0}");
            if (noUncheckedIndexedAccess && isAccess(node) && this.hasKeysOfPackage(node)
                && !checker.getIndexInfosOfType(checker.getTypeAtLocation(node.expression)).some(({ type }) => this.hasNothing(type))) put(node, "", "!");
            ts.forEachChild(node, visit);
        };
        visit(sf);
        return adds.sort((a, b) => a.at - b.at || a.order - b.order);
    }

    /** The names in an own table that a value of a package can be: for `COLORS[size]`, TypeScript asks for one of them. */
    private keysOf({ expression, argumentExpression: key }: ts.ElementAccessExpression): string[] {
        const type = this.checker.getTypeAtLocation(expression);
        if (this.checker.getIndexInfosOfType(type).length > 0 || !(this.isUnseen(key) || this.isTypedByDefault(this.declarationOf(key)))) return [];
        return this.checker.getPropertiesOfType(type).map(({ name }) => name).filter(name => !/^(?:__@|#)/.test(name));
    }

    /**
     * Whether the code goes on to ask if there is anything in what it assigns: `user = await load(id); if (!user) …`. Out of
     * its block it can be asking for the paths that do not come from here.
     */
    private isAskedAfter(assignment: ts.BinaryExpression): boolean {
        const symbol = this.symbolOf(assignment.left), block = ts.findAncestor(assignment, ts.isStatement)?.parent;
        return isAsked(assignment) || (!!symbol && !!block && (this.askedIn(block).get(symbol) ?? 0) >= assignment.end);
    }

    /** The last place where a block, and not a function in it, asks for each thing. */
    private askedIn(block: ts.Node): ReadonlyMap<ts.Symbol, number> {
        const known = this.asked.get(block), places = new Map<ts.Symbol, number>();
        if (known) return known;
        const visit = (node: ts.Node): void => {
            if (ts.isFunctionLike(node)) return;
            const symbol = ts.isExpression(node) && isAsked(node) ? this.symbolOf(node) : undefined;
            if (symbol) places.set(symbol, node.pos);
            ts.forEachChild(node, visit);
        };
        ts.forEachChild(block, visit);
        this.asked.set(block, places);
        return places;
    }

    /** A type as the code of a place would write it. */
    private textOf(type: ts.Type, place: ts.Node): string {
        // One that the file does not import is `import("D:/app/own").Result<T>`, and some projects have to say the extension.
        return this.checker.typeToString(type, place, ts.TypeFormatFlags.NoTruncation).replace(/(?<=\bimport\(")(?:\w:)?\/[^"]+/g, "$&.js");
    }

    private hasNothing(type: ts.Type | undefined): boolean {
        return !!type && type !== this.checker.getNonNullableType(type);
    }

    /** Whether a value can be `undefined` or `null` for all that the code says. Of one of a package, TypeScript says nothing. */
    private canBeNothing(from: ts.Expression, known = new Set<ts.Node>(), isAwaited = false): boolean {
        const { checker } = this;
        return valuesOf(from).some(({ value, isLeft }) => {
            if (isLeft || known.has(value)) return false;
            known.add(value);
            if (!this.isUnseen(value)) return this.hasNothing(checker.getTypeAtLocation(value));
            const node = ts.isAwaitExpression(value) ? value.expression : value, isPromise = isAwaited || node !== value;
            const isMaybe = (given?: ts.Expression): boolean => !given || this.canBeNothing(given, known, isPromise);
            if (ts.isOptionalChain(node)) return true;
            if (ts.isAsExpression(node)) return this.saysNothing(node.type);
            if (ts.isCallExpression(node)) {
                const called = ts.isPropertyAccessExpression(node.expression) ? node.expression : undefined, name = called?.name.text ?? "";
                if (CAN_GIVE_NOTHING.test(name)) return true;
                // With only one function, an awaited `then` also gives what is expected of it: the `undefined` of `let id: Id | undefined`.
                if (name === "then" && node !== value && node.arguments.length === 1 && this.hasNothing(checker.getContextualType(value))) return true;
                if (name === "then" || name === "catch") { // `await load(id).catch(() => null)`
                    return isPromise && (node.arguments.flatMap(given => valuesGivenBy(given)).some(isMaybe) || (name === "catch" && isMaybe(called?.expression)));
                }
                const declaration = checker.getResolvedSignature(node)?.getDeclaration();
                return !!declaration && (declaration.type ? this.saysNothing(declaration.type) : valuesGivenBy(declaration).some(isMaybe));
            }
            if (ts.isElementAccessExpression(node) && this.program.getCompilerOptions().noUncheckedIndexedAccess) return true;
            if (isAccess(node) && this.isEnvironment(node.expression)) return true;
            let symbol = this.symbolOf(ts.isElementAccessExpression(node) ? node.expression : node);
            const read = symbol?.valueDeclaration;
            if (read && ts.isBindingElement(read)) { // `({ color }: Props) => …`
                const { initializer } = ts.walkUpBindingElementsAndPatterns(read);
                if (initializer && this.isEnvironment(initializer)) return true;
                symbol = checker.getPropertyOfType(checker.getTypeAtLocation(read.parent), (read.propertyName ?? read.name).getText());
            }
            return !!symbol && (!!(symbol.flags & ts.SymbolFlags.Optional) || (symbol.declarations ?? []).some(declaration => {
                if (ts.isPropertyAssignment(declaration)) return isMaybe(declaration.initializer);
                if (ts.isGetAccessorDeclaration(declaration)) return declaration.type ? this.saysNothing(declaration.type) : valuesGivenBy(declaration).some(isMaybe);
                if (!(ts.isParameter(declaration) || ts.isVariableDeclaration(declaration) || ts.isPropertySignature(declaration) || ts.isPropertyDeclaration(declaration))) return false;
                if ("questionToken" in declaration && declaration.questionToken) return true;
                if (declaration.type) return this.saysNothing(declaration.type);
                return "initializer" in declaration && !!declaration.initializer && isMaybe(declaration.initializer);
            }));
        });
    }

    /** Whether a type has `undefined` or `null` in it, also by another name: `Maybe<Id>`. When TypeScript does not find `Id`, it forgets the rest too. */
    private saysNothing(type: ts.TypeNode, known = new Set<ts.Node>()): boolean {
        if (/\b(?:undefined|null)\b/.test(type.getText())) return true;
        const alias = ts.isTypeReferenceNode(type) ? this.symbolOf(type.typeName)?.declarations?.find(ts.isTypeAliasDeclaration) : undefined;
        if (!alias || known.has(alias)) return false;
        known.add(alias);
        return this.saysNothing(alias.type, known);
    }

    /** `process.env`, also by another name: `const env = process.env`. Any variable of it can be missing. */
    private isEnvironment(node: ts.Expression): boolean {
        const declaration = ts.isIdentifier(node) ? this.declarationOf(node) : undefined;
        return (declaration && ts.isVariableDeclaration(declaration) ? declaration.initializer ?? node : node).getText() === "process.env";
    }

    /**
     * `Object.values(options)`, `unwrap(response)`: a package says nothing of what a type parameter is, and it is `unknown`, or
     * what it extends. What each value that comes from one has to be, then: what is asked for, with another type in its place.
     */
    private lostTypes(node: ts.CallExpression | ts.NewExpression | ts.JsxOpeningLikeElement): { value: ts.Expression; type: string }[] {
        const { checker } = this, signature = checker.getResolvedSignature(node), declaration = signature?.getDeclaration();
        const found = signature && checker.getTypeArgumentsForResolvedSignature(signature);
        const generic = declaration && (ts.isConstructorDeclaration(declaration) ? declaration.parent : declaration).typeParameters;
        if (!declaration || !found || !generic) return [];
        const textOf = (type: ts.Type): string => this.textOf(type, node);
        const known = new Map(generic.flatMap(({ name, constraint }, at): [string, string][] => {
            const text = found[at] && textOf(found[at]);
            return !text || hasName(typesNamedIn(text), "unknown") || (constraint && text === textOf(checker.getTypeAtLocation(constraint))) ? [] : [[name.text, text]];
        }));
        if (known.size === generic.length) return [];
        const parameters = declaration.parameters.filter(({ name }) => name.getText() !== "this"), given: Asked[] = [];
        const take = (value: ts.Node, at: number): void => {
            const { type, dotDotDotToken } = parameters.at(at) ?? parameters.at(-1) ?? {};
            const asked = type && checker.getTypeAtLocation(type), one = dotDotDotToken && !ts.isSpreadElement(value) ? asked?.getNumberIndexType() : asked;
            for (const { asked: what, value: from } of one ? this.givenTo(one, value) : []) {
                const text = textOf(what);
                given.push({ value: from, type: text, named: typesNamedIn(text) });
            }
        };
        if (ts.isCallOrNewExpression(node)) node.arguments?.forEach(take); else take(node.attributes, 0);
        // What the project gives says what a type parameter is, `unknown` too.
        const lost = generic.map(({ name }) => name.text).filter(name => !known.has(name)
            && !given.some(({ named, value }) => hasName(named, name) && !this.isUnseen(value)));
        return given.filter(({ named }) => lost.some(name => hasName(named, name))).map(({ value, type, named }) => {
            const other = (name: string): string => known.get(name) ?? (!lost.includes(name) ? name : this.isEnvironment(value) ? "(string | undefined)" : "__nrekiLost");
            // From the last one to the first, for the others to stay where they are.
            return { value, type: named.reduceRight((text, { name, at }) => text.slice(0, at) + other(name) + text.slice(at + name.length), type) };
        });
    }

    /** What is given where a type is asked for, piece by piece: for `{ rows: T[] }`, the `rows` of `{ rows }`. */
    private *givenTo(asked: ts.Type, value: ts.Node): Generator<Given, void, void> {
        const { checker } = this, whole = checker.getNonNullableType(asked);
        // What is asked of each value of a list or a table: the `T` of `T[]` and of `{ [name: string]: T }`.
        const each = checker.getIndexInfosOfType(whole).at(0)?.type;
        if (ts.isObjectLiteralExpression(value) || ts.isJsxAttributes(value)) {
            for (const part of value.properties) {
                const property = part.name && whole.getProperty(nameOf(part.name, value.getSourceFile())), type = property ? checker.getTypeOfSymbol(property) : each;
                if (ts.isSpreadAssignment(part) || ts.isJsxSpreadAttribute(part)) yield* this.givenTo(asked, part.expression);
                else if (type) yield* this.givenTo(type, "initializer" in part && part.initializer ? part.initializer : part);
            }
        } else if (ts.isArrayLiteralExpression(value)) {
            for (const part of value.elements) {
                if (each) yield* this.givenTo(ts.isSpreadElement(part) ? asked : each, part);
                else if (!this.isUnseen(part)) yield { asked, value }; // an `Iterable<T>` has no such type
            }
        } else if (ts.isFunctionLike(value)) {
            const back = whole.getCallSignatures().at(-1)?.getReturnType();
            for (const one of valuesGivenBy(value)) if (one && back) yield* this.givenTo(back, one);
        } else if (ts.isSpreadElement(value) || ts.isJsxExpression(value)) {
            if (value.expression) yield* this.givenTo(asked, value.expression);
        } else if (ts.isShorthandPropertyAssignment(value)) yield { asked, value: value.name };
        else if (ts.isExpression(value)) {
            const values = valuesOf(value); // of `rows ?? []`, the `rows`: a list with nothing in it says nothing
            if (values[0].value !== value) for (const one of values) yield* this.givenTo(asked, one.value);
            else if (!(checker.getTypeAtLocation(value).flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Null))) yield { asked, value };
        }
    }
}

/** Where in the file was what is now at `pos`. */
function placeBefore(adds: readonly Added[], pos: number): number {
    let more = 0;
    for (const { at, text } of adds) {
        if (pos < at + more) break;
        if (pos < at + more + text.length) return at;
        more += text.length;
    }
    return pos - more;
}
