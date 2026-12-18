/**
 * any-guard.ts — No new explicit `any`, nor its stand-ins (audit 2026-12-04 M1;
 * 2026-12-05).
 *
 * An agent that cannot satisfy the type checker writes `as any` or `: any`: a
 * silent @ts-ignore that also switches checking off wherever the value flows.
 * Refused that, it reaches for the same switch under other names: a double
 * cast through a top type (`x as unknown as User`, `<User><unknown>x`), a JSDoc
 * `{any}` in JavaScript, an `Any` in a Python stub. edit, batch_edit and native
 * edits run this check before anything is written.
 *
 * Differential: only what an edit adds counts, never what is already in the
 * file. TypeScript: `any` type keywords in the AST, so `Promise.any()`,
 * `z.any()`, `{ any: 1 }`, strings and comments never count; a double cast
 * counts outside test files only, where mocks need one. JavaScript and TypeScript:
 * `any`, `*` and `?` types in JSDoc. Python (.py and
 * .pyi): names `Any` (typing.Any, t.Any) outside import statements, found by
 * tree-sitter, so the builtin `any()`, strings and comments never count.
 */
import * as ts from "typescript";
import { isTestFile } from "./file-filter.js";

/** 1-based position of an `any` the edit adds. */
export interface AnyLocation {
    line: number;
    column: number;
}

/** A reference and its containing declarations, independent of source line numbers. */
export interface AnyReference extends AnyLocation {
    lineText: string;
    scope: string;
}

/** What finds Python's `Any` references: AstSandbox.findPythonAnyReferences. */
export interface PythonAnyFinder {
    findPythonAnyReferences?(code: string): Promise<AnyReference[] | null>;
}

function tsScriptKindFor(filePath: string): ts.ScriptKind | null {
    const lower = filePath.toLowerCase();
    if (lower.endsWith(".tsx")) return ts.ScriptKind.TSX;
    if (lower.endsWith(".ts") || lower.endsWith(".mts") || lower.endsWith(".cts")) return ts.ScriptKind.TS;
    return null;
}

const isPython = (filePath: string): boolean => /\.pyi?$/i.test(filePath);

/** TS2545 requires this exact parameter shape on a mixin base constructor. */
function isMixinRestElement(node: ts.Node): boolean {
    const array = node.parent;
    if (!ts.isArrayTypeNode(array) || array.elementType !== node) return false;
    const param = array.parent;
    if (!ts.isParameter(param) || !param.dotDotDotToken || param.type !== array) return false;
    const signature = param.parent;
    return (ts.isConstructorTypeNode(signature) || ts.isConstructSignatureDeclaration(signature))
        && signature.parameters.length === 1;
}

/** The `any` type keywords of a TypeScript text, in source order. */
function tsAnyReferences(filePath: string, text: string, kind: ts.ScriptKind): AnyReference[] {
    const sf = ts.createSourceFile(filePath, text, ts.ScriptTarget.Latest, true, kind);
    const lines = text.split(/\r?\n/);
    const found: AnyReference[] = [];
    const visit = (node: ts.Node): void => {
        if (node.kind === ts.SyntaxKind.AnyKeyword && !isMixinRestElement(node)) {
            found.push(referenceTo(sf, lines, node));
            return;
        }
        ts.forEachChild(node, visit);
    };
    ts.forEachChild(sf, visit);
    return found;
}

function jsScriptKindFor(filePath: string): ts.ScriptKind | null {
    const lower = filePath.toLowerCase();
    if (lower.endsWith(".jsx")) return ts.ScriptKind.JSX;
    if (lower.endsWith(".js") || lower.endsWith(".mjs") || lower.endsWith(".cjs")) return ts.ScriptKind.JS;
    return null;
}

/** `node`'s 1-based position and its line, trimmed. */
function referenceTo(sf: ts.SourceFile, lines: readonly string[], node: ts.Node): AnyReference {
    const pos = sf.getLineAndCharacterOfPosition(node.getStart(sf));
    const owners: string[] = [];
    for (let current: ts.Node | undefined = node; current; current = current.parent) {
        if (ts.isJSDoc(current) && ts.isVariableStatement(current.parent)) {
            // A variable's JSDoc belongs to its statement, outside the declaration node.
            const first = current.parent.declarationList.declarations[0];
            if (first) owners.push(first.name.getText(sf));
        } else if (ts.isDeclarationStatement(current) || ts.isVariableDeclaration(current)
            || ts.isClassElement(current) || ts.isTypeElement(current) || ts.isPropertyAssignment(current)) {
            const name = ts.getNameOfDeclaration(current);
            if (name) owners.push(name.getText(sf));
        }
    }
    return { line: pos.line + 1, column: pos.character + 1, lineText: (lines[pos.line] ?? "").trim(), scope: JSON.stringify(owners) };
}

const isTopKeyword = (type: ts.TypeNode): boolean =>
    type.kind === ts.SyntaxKind.UnknownKeyword || type.kind === ts.SyntaxKind.AnyKeyword;

function isOpenIndexKey(type: ts.TypeNode, isLocalName: (name: ts.Identifier) => boolean): boolean {
    if (ts.isParenthesizedTypeNode(type)) return isOpenIndexKey(type.type, isLocalName);
    if (ts.isUnionTypeNode(type)) return type.types.every(member => isOpenIndexKey(member, isLocalName));
    return type.kind === ts.SyntaxKind.StringKeyword || type.kind === ts.SyntaxKind.NumberKeyword
        || type.kind === ts.SyntaxKind.SymbolKeyword || (ts.isTypeReferenceNode(type)
            && ts.isIdentifier(type.typeName) && type.typeName.text === "PropertyKey" && !isLocalName(type.typeName));
}

/**
 * A type anything can be cast to, and that can then be cast to anything:
 * unknown, any, object, {}, Object, Record<string, unknown> or an index signature
 * of unknown.
 */
function erasesType(type: ts.TypeNode, isLocalName: (name: ts.Identifier) => boolean): boolean {
    if (isTopKeyword(type) || type.kind === ts.SyntaxKind.ObjectKeyword) return true;
    if (ts.isParenthesizedTypeNode(type)) return erasesType(type.type, isLocalName);
    if (ts.isTypeLiteralNode(type)) {
        const members = type.members;
        const only = members[0];
        return members.length === 0
            || (members.length === 1 && ts.isIndexSignatureDeclaration(only) && isTopKeyword(only.type));
    }
    if (!ts.isTypeReferenceNode(type) || !ts.isIdentifier(type.typeName)) return false;
    const args = type.typeArguments ?? [];
    const namedTop = (type.typeName.text === "Object" && args.length === 0)
        || (type.typeName.text === "Record" && args.length === 2 && isTopKeyword(args[1]) && isOpenIndexKey(args[0], isLocalName));
    return namedTop && !isLocalName(type.typeName);
}

/** The cast (`x as T`, `<T>x`) under parentheses and `!`, else null. */
function castUnder(node: ts.Node): ts.AsExpression | ts.TypeAssertion | null {
    let inner = node;
    while (ts.isParenthesizedExpression(inner) || ts.isNonNullExpression(inner)) inner = inner.expression;
    return ts.isAsExpression(inner) || ts.isTypeAssertionExpression(inner) ? inner : null;
}

/** The casts of a TypeScript text whose operand was first cast to a type that erases it. */
function doubleCastReferences(filePath: string, text: string, kind: ts.ScriptKind): AnyReference[] {
    const sf = ts.createSourceFile(filePath, text, ts.ScriptTarget.Latest, true, kind);
    let checker: ts.TypeChecker | undefined;
    const isLocalName = (name: ts.Identifier): boolean => {
        if (!checker) {
            // Bind this file alone to distinguish the built-ins from a local type or import.
            const options: ts.CompilerOptions = { noLib: true, noResolve: true, types: [] };
            const host = ts.createCompilerHost(options);
            host.getSourceFile = () => sf;
            checker = ts.createProgram([filePath], options, host).getTypeChecker();
        }
        return checker.getSymbolAtLocation(name)?.declarations?.some(decl => decl.getSourceFile() === sf) === true;
    };
    const lines = text.split(/\r?\n/);
    const found: AnyReference[] = [];
    const visit = (node: ts.Node): void => {
        const outer = ts.isAsExpression(node) || ts.isTypeAssertionExpression(node) ? node : null;
        const inner = outer && castUnder(outer.expression);
        if (inner && erasesType(inner.type, isLocalName)) found.push(referenceTo(sf, lines, node));
        ts.forEachChild(node, visit);
    };
    ts.forEachChild(sf, visit);
    return found;
}

/**
 * Compare counts within each declaration, so moving or formatting an existing
 * annotation is allowed and removing one cannot hide a new one elsewhere.
 */
export function firstAddedAny(before: readonly AnyReference[], after: readonly AnyReference[]): AnyLocation | null {
    const first = addedAnys(before, after)[0];
    return first ? { line: first.line, column: first.column } : null;
}

/** Every reference of `after` that `before` does not account for, by the same count as firstAddedAny. */
export function addedAnys(before: readonly AnyReference[], after: readonly AnyReference[]): AnyReference[] {
    const baseline = new Map<string, { count: number; lines: Map<string, number> }>();
    for (const ref of before) {
        const scope = baseline.get(ref.scope) ?? { count: 0, lines: new Map<string, number>() };
        scope.count++;
        scope.lines.set(ref.lineText, (scope.lines.get(ref.lineText) ?? 0) + 1);
        baseline.set(ref.scope, scope);
    }
    // Match unchanged lines first so the diagnostic points at the new annotation.
    const changed: AnyReference[] = [];
    for (const ref of after) {
        const scope = baseline.get(ref.scope);
        const remaining = scope?.lines.get(ref.lineText) ?? 0;
        if (scope && remaining > 0) {
            scope.lines.set(ref.lineText, remaining - 1);
            scope.count--;
        } else {
            changed.push(ref);
        }
    }
    const added: AnyReference[] = [];
    for (const ref of changed) {
        const scope = baseline.get(ref.scope);
        if (!scope || scope.count === 0) added.push(ref);
        else scope.count--;
    }
    return added;
}

/** The JSDoc comment a part of one (a tag, a type) belongs to. */
function ownerDoc(node: ts.Node): ts.JSDoc | null {
    for (let n: ts.Node | undefined = node; n; n = n.parent) {
        if (ts.isJSDoc(n)) return n;
    }
    return null;
}

/**
 * The `any`, `*` and `?` types in parsed JSDoc tags, in source order.
 */
function jsDocAnyReferences(filePath: string, text: string, kind: ts.ScriptKind): AnyReference[] {
    if (!text.includes("/**")) return [];
    const sf = ts.createSourceFile(filePath, text, ts.ScriptTarget.Latest, true, kind);
    const lines = text.split(/\r?\n/);
    const docs = new Set<ts.JSDoc>();
    const collect = (node: ts.Node): void => {
        for (const part of ts.getJSDocCommentsAndTags(node)) {
            const doc = ownerDoc(part);
            if (doc && !docs.has(doc)) {
                for (const child of doc.parent.getChildren(sf)) {
                    if (ts.isJSDoc(child)) docs.add(child);
                }
            }
        }
        ts.forEachChild(node, collect);
    };
    collect(sf);
    const found: AnyReference[] = [];
    const visit = (node: ts.Node): void => {
        if (node.kind === ts.SyntaxKind.AnyKeyword || node.kind === ts.SyntaxKind.JSDocAllType || node.kind === ts.SyntaxKind.JSDocUnknownType) {
            found.push(referenceTo(sf, lines, node));
            return;
        }
        ts.forEachChild(node, visit);
    };
    for (const doc of docs) visit(doc);
    return found.sort((a, b) => a.line - b.line || a.column - b.column);
}

/** The first reference `find` reports in `proposed` that `original` does not account for, or null. */
function addedReference(
    find: (filePath: string, text: string, kind: ts.ScriptKind) => AnyReference[],
    filePath: string, original: string | null, proposed: string, kind: ts.ScriptKind,
): AnyLocation | null {
    const after = find(filePath, proposed, kind);
    if (after.length === 0) return null;
    return firstAddedAny(original ? find(filePath, original, kind) : [], after);
}

/** TypeScript only (synchronous): a new `any` type keyword, or null. */
export function findNewExplicitAny(filePath: string, original: string | null, proposed: string): AnyLocation | null {
    const kind = tsScriptKindFor(filePath);
    return kind === null ? null : addedReference(tsAnyReferences, filePath, original, proposed, kind);
}

export interface NewAny extends AnyLocation {
    language: "typescript" | "javascript" | "python";
    /** What the edit adds, when it is not an explicit `any`/`Any`. */
    kind?: "double-cast" | "jsdoc";
}

/** What the check needs to know about the file besides its text. */
export interface AnyGuardOptions {
    /** Project-relative path: a test file keeps its double casts (mocks). Without it, the file is no test file. */
    relPath?: string;
}

/**
 * What `proposed` adds of: an explicit `any` (TypeScript), a double cast
 * through a top type (TypeScript, outside test files), a JSDoc `any`
 * (JavaScript or TypeScript), an `Any` (Python, stubs included); else null. Python needs the
 * sandbox's parser; without one the check is skipped, as it is for every other
 * language. The first of findNewAnys, so both report the same kinds.
 */
export async function findNewAny(
    filePath: string, original: string | null, proposed: string, finder?: PythonAnyFinder, options: AnyGuardOptions = {},
): Promise<NewAny | null> {
    const first = (await findNewAnys(filePath, original, proposed, finder, options))[0];
    return first ? { line: first.line, column: first.column, language: first.language, ...(first.kind ? { kind: first.kind } : {}) } : null;
}

/** One `any` an edit adds, with the text of its line: the same one after lines above it move. */
export interface NewAnyLine extends NewAny {
    lineText: string;
}

/** Every one findNewAny looks for, in that order: explicit, double casts, JSDoc; or Python's `Any`. */
export async function findNewAnys(
    filePath: string, original: string | null, proposed: string, finder?: PythonAnyFinder, options: AnyGuardOptions = {},
): Promise<NewAnyLine[]> {
    const found: NewAnyLine[] = [];
    const add = (refs: readonly AnyReference[], language: NewAny["language"], kind?: NewAny["kind"]) => {
        for (const r of refs) found.push({ line: r.line, column: r.column, lineText: r.lineText, language, ...(kind ? { kind } : {}) });
    };
    const tsKind = tsScriptKindFor(filePath);
    if (tsKind !== null) {
        add(addedReferences(tsAnyReferences, filePath, original, proposed, tsKind), "typescript");
        if (options.relPath === undefined || !isTestFile(options.relPath)) {
            add(addedReferences(doubleCastReferences, filePath, original, proposed, tsKind), "typescript", "double-cast");
        }
    }
    const docKind = tsKind ?? jsScriptKindFor(filePath);
    if (docKind !== null) {
        add(addedReferences(jsDocAnyReferences, filePath, original, proposed, docKind), tsKind === null ? "javascript" : "typescript", "jsdoc");
        return found;
    }
    if (!isPython(filePath) || typeof finder?.findPythonAnyReferences !== "function") return found;
    const after = await finder.findPythonAnyReferences(proposed);
    if (!after || after.length === 0) return found;
    const before = original ? await finder.findPythonAnyReferences(original) : [];
    if (before === null) return found; // the old text does not parse: no baseline to compare with
    add(addedAnys(before, after), "python");
    return found;
}

/** Every reference `find` reports in `proposed` that `original` does not account for. */
function addedReferences(
    find: (filePath: string, text: string, kind: ts.ScriptKind) => AnyReference[],
    filePath: string, original: string | null, proposed: string, kind: ts.ScriptKind,
): AnyReference[] {
    const after = find(filePath, proposed, kind);
    return after.length === 0 ? [] : addedAnys(original ? find(filePath, original, kind) : [], after);
}

/** The refusal, naming the place and what to write instead. */
export function explicitAnyMessage(relPath: string, found: NewAny): string {
    const at = `${relPath}:${found.line}:${found.column}`;
    if (found.kind === "double-cast") {
        return `NREKI: a double cast through a top type is forbidden (${at}): \`as unknown as T\` switches the type check off like \`as any\`. ` +
            `Narrow the value with a type guard (\`v is T\`), a discriminant, \`in\`, \`typeof\` or \`instanceof\`, or fix the type where it comes from.`;
    }
    if (found.kind === "jsdoc") {
        return `NREKI: a JSDoc 'any' type is forbidden (${at}): {any}, {*} and {?} switch the type check off. ` +
            `Write the concrete type or a @template, or narrow an 'unknown'.`;
    }
    return found.language === "python"
        ? `NREKI: explicit 'Any' is forbidden (${relPath}:${found.line}:${found.column}). ` +
            `Model the concrete type, a TypeVar or Protocol, or 'object' narrowed with isinstance instead.`
        : `NREKI: explicit 'any' type is forbidden (${relPath}:${found.line}:${found.column}). ` +
            `Model the concrete type, generic constraint, or narrowed 'unknown' instead.`;
}
