/**
 * ts-code-before.ts — where a piece of the edited code was before the edit.
 *
 * An old error that reads otherwise after an edit (see ts-error-baseline.ts) is the same one if its code is the same: the
 * same statement, in what is the same function or class. The edit may have renamed things, so a name can be another one,
 * but only if it stands for something that got that name and nothing else. A wrong name put in place of another wrong one
 * stands for nothing. Whatever is not known for sure is other code.
 */
import * as crypto from "crypto";
import * as ts from "typescript";
import { nameOf } from "../../utils/ts-nodes.js";

export const sha256 = (text: string): string => crypto.createHash("sha256").update(text).digest("hex");

export function groupBy<T, K>(items: Iterable<T, void, void>, keyOf: (item: T) => K): Map<K, T[]> {
    const groups = new Map<K, T[]>();
    for (const item of items) {
        const key = keyOf(item), group = groups.get(key);
        if (group) group.push(item); else groups.set(key, [item]);
    }
    return groups;
}

/** The name written in a declaration, or null. */
function writtenName(node: ts.Node): string | null {
    const name = nameOf(node);
    return name && (ts.isIdentifier(name) || ts.isPrivateIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) ? name.text : null;
}

/** The name a declaration gives its scope ("Class", "method", "CONFIG"), or null. */
export function declarationName(node: ts.Node): string | null {
    const name = writtenName(node); // first: most nodes have none
    return name !== null && (ts.isFunctionLike(node) || ts.isClassLike(node) || ts.isVariableDeclaration(node)
        || ts.isPropertyDeclaration(node) || ts.isPropertyAssignment(node) || ts.isInterfaceDeclaration(node)
        || ts.isTypeAliasDeclaration(node) || ts.isEnumDeclaration(node) || ts.isModuleDeclaration(node))
        ? name : null;
}

/** A function or class value with no name of its own: arrow functions, function and class expressions, constructors, static blocks, computed-name methods. */
export function isAnonymousScope(node: ts.Node): boolean {
    if (ts.isArrowFunction(node) || ts.isConstructorDeclaration(node) || ts.isClassStaticBlockDeclaration(node)) return true;
    if (ts.isFunctionExpression(node) || ts.isClassExpression(node) || ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) {
        return node.name === undefined;
    }
    return (ts.isMethodDeclaration(node) || ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node))
        && declarationName(node) === null;
}

/**
 * How an anonymous scope is told from its siblings: `it("lists")`, `then()`,
 * `[1]` (array element), `onClick`, `default`, `constructor`. null when the
 * declaration holding it names it (`const f = () => …`, `{ key: () => … }`).
 * `ancestors` ends with its parent (syntactic diagnostics come from files the
 * binder may not have given parent pointers yet).
 */
export function anonymousLabel(node: ts.Node, ancestors: readonly ts.Node[], sf: ts.SourceFile): string | null {
    if (ts.isConstructorDeclaration(node)) return "constructor";
    if (ts.isClassStaticBlockDeclaration(node)) return "static";
    if (ts.isMethodDeclaration(node) || ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node)) {
        return `[${node.name.getText(sf).slice(0, 60)}]`;
    }
    if (ts.canHaveModifiers(node) && (ts.getModifiers(node) ?? []).some(m => m.kind === ts.SyntaxKind.DefaultKeyword)) return "default";
    let child: ts.Node = node;
    let i = ancestors.length - 1;
    // Look through (…), `as T`, `satisfies T`, `<T>x`, `x!`.
    while (i >= 0 && (ts.isParenthesizedExpression(ancestors[i]) || ts.isAsExpression(ancestors[i]) || ts.isSatisfiesExpression(ancestors[i])
        || ts.isTypeAssertionExpression(ancestors[i]) || ts.isNonNullExpression(ancestors[i]))) {
        child = ancestors[i--];
    }
    const parent = ancestors[i];
    if (!parent) return "fn";
    if (declarationName(parent) !== null) return null;
    if (ts.isExportAssignment(parent)) return "default";
    if (ts.isCallExpression(parent) || ts.isNewExpression(parent)) {
        const args = parent.arguments ?? [];
        if (!args.some(a => a === child)) return "fn"; // the callee: an IIFE
        const callee = ts.isPropertyAccessExpression(parent.expression) ? parent.expression.name.text
            : ts.isIdentifier(parent.expression) ? parent.expression.text : "call";
        const first = args[0];
        const tag = first && first !== child && (ts.isStringLiteral(first) || ts.isNoSubstitutionTemplateLiteral(first))
            ? JSON.stringify(first.text.slice(0, 60)) : "";
        return `${callee}(${tag})`;
    }
    if (ts.isArrayLiteralExpression(parent)) return `[${parent.elements.findIndex(e => e === child)}]`;
    if (ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken && parent.right === child) {
        return ts.isPropertyAccessExpression(parent.left) ? parent.left.name.text
            : ts.isIdentifier(parent.left) ? parent.left.text : "fn";
    }
    const attribute = ancestors[i - 1];
    if (ts.isJsxExpression(parent) && attribute && ts.isJsxAttribute(attribute)) return attribute.name.getText(sf);
    return "fn";
}

/** A label without the place in its array, which an insertion shifts. */
export const withoutIndex = (label: string): string => /^\[\d+\]$/.test(label) ? "[]" : label;

export function childrenOf(node: ts.Node): ts.Node[] {
    const children: ts.Node[] = [];
    ts.forEachChild(node, child => { children.push(child); });
    return children;
}

/** Code that is right or wrong by itself: a statement, a member of a class, an interface or an enum, the value of `x => x.id`. */
function isUnit(node: ts.Node, parent: ts.Node): boolean {
    if (ts.isBlock(node)) return false; // each statement it holds is
    return ts.isStatement(node) || ts.isEnumMember(node)
        || (ts.isClassLike(parent) && ts.isClassElement(node)) || (ts.isInterfaceDeclaration(parent) && ts.isTypeElement(node))
        || (ts.isArrowFunction(parent) && parent.body === node);
}

type Name = ts.Identifier | ts.PrivateIdentifier | ts.StringLiteralLike;
const asWritten = (name: Name): string => ts.isStringLiteralLike(name) ? JSON.stringify(name.text) : name.text;

/** A name, a value, or the punctuation and keywords between two. */
interface Piece {
    text: string;
    pos: number;
    /** Between the names of `{ name: title }`, which `{ name }` has in one place. */
    joins?: boolean;
}
/** Layout, comments and trailing commas say nothing. */
const bare = (text: string): string => text.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*|\s+/g, "").replace(/,(?=[)\]}>])/g, "");

/**
 * The code of `root`: the `whole` of it, or without the statements inside it but for what its functions return, which is
 * what gives them their type. `{ name }` and `import { name }` read like `{ name: name }` and `import { name as name }`:
 * `read` gets the first one with `outside`, for what it is called where it comes from.
 */
function readCode(root: ts.Node, sf: ts.SourceFile, read: (name: Name, outside: boolean) => string, whole = false): Piece[] {
    const pieces: Piece[] = [];
    // Not recursive: a sum of thousands of terms nests as deep.
    const rest: Array<Piece | { node: ts.Node; outside?: true; body?: true }> = [{ node: root }];
    for (let next = rest.pop(); next; next = rest.pop()) {
        if (!("node" in next)) {
            pieces.push(next);
            continue;
        }
        const { node, outside = false, body } = next, pos = node.getStart(sf), children = childrenOf(node);
        if (body && !ts.isReturnStatement(node) && !ts.isYieldExpression(node)) {
            if (!ts.isFunctionLike(node) && !ts.isClassLike(node)) for (const child of children.reverse()) rest.push({ node: child, body });
        } else if (ts.isIdentifier(node) || ts.isPrivateIdentifier(node) || ts.isStringLiteralLike(node)) {
            pieces.push({ text: read(node, outside), pos });
        } else if (children.length === 0) {
            const text = sf.text.slice(pos, node.end);
            const isValue = ts.isLiteralExpression(node) || ts.isTemplateHead(node) || ts.isTemplateMiddleOrTemplateTail(node);
            pieces.push({ text: isValue ? text : ts.isJsxText(node) ? text.trim().replace(/\s+/g, " ") : bare(text), pos });
        } else {
            const isSpecifier = ts.isImportSpecifier(node) || ts.isExportSpecifier(node), hasTwo = isSpecifier || ts.isBindingElement(node);
            const twice = ts.isShorthandPropertyAssignment(node) || (isSpecifier && !node.propertyName)
                || (ts.isBindingElement(node) && !node.propertyName && !node.dotDotDotToken && ts.isIdentifier(node.name)) ? node.name : undefined;
            const title = ts.isPropertyAssignment(node) ? node.initializer : hasTwo && node.propertyName ? node.name : undefined;
            const parts: typeof rest = [];
            let at = pos;
            for (const child of children) {
                const start = child.getStart(sf);
                parts.push({ text: bare(sf.text.slice(at, start)), pos: at, joins: child === title && ts.isIdentifier(child) });
                if (child === twice) parts.push({ node: child, outside: true }, { text: isSpecifier ? "as" : ":", pos: start });
                if (!whole && ts.isBlock(child) && ts.isFunctionLike(node)) parts.push({ node: child, body: true });
                else if (whole || !ts.isStatement(child)) parts.push({ node: child });
                at = child.end;
            }
            parts.push({ text: bare(sf.text.slice(at, node.end)), pos: at });
            for (const part of parts.reverse()) rest.push(part);
        }
    }
    return pieces.filter(({ text }) => text !== "");
}

/** The words of some code or of a type: names, numbers, and strings whole. */
export const WORD = /"[^"\n]*"|[\p{L}\p{N}_$]+/gu;
export const wordsIn = (text: string): string[] => text.match(WORD) ?? [];

/** Something with a name: a declaration, a parameter, a key, an import, a callback by what it is given to, a test's title. */
interface Named {
    name: string;
    node: ts.Node;
    file: ts.SourceFile;
    /** The module an import, or an `export … from`, takes it from. */
    module: string;
    holds: Named[];
}

/** The title of a test, the event of a listener: a string with a callback next to it. */
const isTitle = (node: ts.Node, parent: ts.Node | undefined): node is ts.StringLiteralLike =>
    ts.isStringLiteralLike(node) && parent !== undefined && ts.isCallExpression(parent) && parent.arguments[0] === node
    && parent.arguments.some(argument => ts.isArrowFunction(argument) || ts.isFunctionExpression(argument));

function givenName(node: ts.Node, ancestors: readonly ts.Node[], sf: ts.SourceFile): string | null {
    if (isAnonymousScope(node)) {
        const label = anonymousLabel(node, ancestors, sf);
        return label === null ? null : withoutIndex(label);
    }
    if (isTitle(node, ancestors.at(-1))) return asWritten(node);
    return ts.isPropertyAccessExpression(node) || ts.isMetaProperty(node) ? null : writtenName(node);
}

/** Everything with a name in a file, each inside what holds it. */
function namesIn(sf: ts.SourceFile): Named {
    const all: Named = { name: "", node: sf, file: sf, module: "", holds: [] };
    const ancestors: ts.Node[] = [];
    const rest: Array<{ node: ts.Node; holder: Named; module: string; depth: number }> = [{ node: sf, holder: all, module: "", depth: 0 }];
    for (let next = rest.pop(); next; next = rest.pop()) {
        const { node, depth } = next;
        let { holder, module } = next;
        ancestors.length = depth;
        if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) module = node.moduleSpecifier.getText(sf);
        const name = givenName(node, ancestors, sf);
        if (name !== null) {
            const named: Named = { name, node, file: sf, module, holds: [] };
            holder.holds.push(named);
            holder = named;
        }
        ancestors.push(node);
        for (const child of childrenOf(node).reverse()) rest.push({ node: child, holder, module, depth: depth + 1 });
    }
    return all;
}

/** The unit that holds a position, and the thing with a name that holds the unit. */
function unitAt(sf: ts.SourceFile, pos: number): { unit: ts.Node; holder: ts.Node } {
    let unit: ts.Node = sf, holder: ts.Node = sf, named: ts.Node = sf;
    const ancestors: ts.Node[] = [];
    for (let node: ts.Node | undefined = sf; node;) {
        const parent: ts.Node = node;
        ancestors.push(parent);
        node = ts.forEachChild(parent, child => pos >= child.pos && pos < child.end ? child : undefined);
        if (!node) break;
        if (isUnit(node, parent)) { unit = node; holder = named; }
        if (givenName(node, ancestors, sf) !== null) named = node;
    }
    return { unit, holder };
}

function wordsBesidesName({ node, file }: Named): string[] {
    const own = ts.isStringLiteralLike(node) ? node : nameOf(node);
    return readCode(node, file, (name, outside) => name === own && !outside ? "" : asWritten(name), true).flatMap(({ text }) => wordsIn(text));
}

/** From 0, nothing in common, to 1. */
function likeness(a: readonly string[], b: readonly string[]): number {
    const left = groupBy(a, word => word);
    const common = b.filter(word => left.get(word)?.pop() !== undefined).length;
    return a.length + b.length === 0 ? 1 : 2 * common / (a.length + b.length);
}

/** One thing before the edit and after it. */
interface Couple {
    was: Named;
    is: Named;
}

/**
 * What is gone with what took its place, by kind: in their order when there are as many, or else the most alike. Two with
 * little in common are not one thing by another name, unless they have little else than the name.
 */
function couples(gone: readonly Named[], added: readonly Named[]): Couple[] {
    const addedByKind = groupBy(added, ({ node }) => node.kind);
    return [...groupBy(gone, ({ node }) => node.kind)].flatMap(([kind, goneOnes]) => {
        const [olds, news] = [goneOnes, addedByKind.get(kind) ?? []].map(list => list.map(one => ({ one, words: wordsBesidesName(one) })));
        const inOrder = olds.length === news.length || olds.length * news.length > 2_500;
        const pairs = olds.flatMap((was, i) => (inOrder ? news.slice(i, i + 1) : news)
            .map(is => ({ was: was.one, is: is.one, likeness: likeness(was.words, is.words), isShort: was.words.length + is.words.length <= 2 })));
        const paired = new Set<Named>();
        return pairs.sort((a, b) => b.likeness - a.likeness).filter(({ was, is, likeness, isShort }) => {
            if ((likeness < 0.5 && !isShort) || paired.has(was) || paired.has(is)) return false;
            paired.add(was).add(is);
            return true;
        });
    });
}

/** Whether nothing says which keys an object, or which attributes a component, can have: they are declared right there. */
function hasItsOwnKeys(object: ts.ObjectLiteralExpression | ts.JsxAttributes, checker: ts.TypeChecker): boolean {
    for (let at: ts.Expression = object; ;) {
        const expected = checker.getContextualType(at);
        if (expected) return (expected.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) !== 0;
        const holder: ts.Node = ts.isPropertyAssignment(at.parent) ? at.parent.parent : at.parent;
        if (!ts.isObjectLiteralExpression(holder) && !ts.isArrayLiteralExpression(holder) && !ts.isParenthesizedExpression(holder) && !ts.isAsExpression(holder)) {
            return ts.isVariableDeclaration(holder) || ts.isReturnStatement(holder) || ts.isArrowFunction(holder) || ts.isExportAssignment(holder);
        }
        at = holder;
    }
}

interface Code {
    pieces: readonly Piece[];
    /** Tells it from any other. */
    digest: string;
    /** What the edit renamed and was read by its former name. */
    renamed: ReadonlySet<ts.Node>;
}

const codeOf = (pieces: readonly Piece[], renamed: ReadonlySet<ts.Node> = new Set()): Code =>
    ({ pieces, digest: sha256(pieces.map(({ text }) => text).join("\0")), renamed });

export class CodeBefore {
    private readonly checker: ts.TypeChecker;
    private readonly files: ReadonlyMap<string, ts.SourceFile>;
    /** By node of the edited code, what it was. */
    private readonly was = new Map<ts.Node, ts.Node>();
    /** What the edit gave a name that its scope did not have, by node and by that name. */
    private readonly renamed = new Map<ts.Node, Couple>();
    private readonly renamedTo = new Map<string, Couple[]>();
    /** The ones that it changed nothing else in. */
    private readonly onlyRenamed = new Set<ts.Node>();
    private readonly formerNamesOf = new Map<string, readonly string[]>();
    private readonly written = new Map<ts.Node, Code>();
    private readonly former = new Map<ts.Node, Code>();

    /** `files`: the ones before the edit. `program`: the edited one. */
    constructor(files: readonly ts.SourceFile[], program: ts.Program) {
        this.checker = program.getTypeChecker();
        this.files = new Map(files.map(sf => [sf.fileName, sf]));
        for (const old of files) {
            const now = program.getSourceFile(old.fileName);
            if (now && now.text !== old.text) this.pair(namesIn(old), namesIn(now));
        }
    }

    /** What tells a place of the old code from any other: what holds it, its statement, and where in it. */
    public placeBefore(sf: ts.SourceFile, pos: number): string {
        const { unit, holder } = unitAt(sf, pos);
        return this.placeIn(this.writtenCode(unit, sf), unit, holder, sf, pos);
    }

    /** The places of the old code that one of the edited code can be: as it is written, and by the former names. */
    public placesNow(sf: ts.SourceFile, pos: number): string[] {
        const { unit, holder } = unitAt(sf, pos), was = this.nodeBefore(holder, sf);
        if (!was) return [];
        const codes = [this.writtenCode(unit, sf)], former = this.formerCode(unit, sf);
        if (former.renamed.size > 0 && this.areOnlyRenamed(former.renamed)) codes.push(former);
        return codes.map(code => this.placeIn(code, unit, was, sf, pos));
    }

    /** What the things now called `word` were called. A string is a value: nothing is called that. */
    public formerNames(word: string): readonly string[] {
        let names = this.formerNamesOf.get(word);
        if (!names) {
            const things = word.startsWith("\"") ? [] : this.renamedTo.get(word) ?? [];
            names = [...new Set(things.filter(({ is }) => this.areOnlyRenamed([is.node])).map(({ was }) => was.name))];
            this.formerNamesOf.set(word, names);
        }
        return names;
    }

    private placeIn({ digest, pieces }: Code, unit: ts.Node, holder: ts.Node, sf: ts.SourceFile, pos: number): string {
        let low = 0, high = pieces.length;
        while (low < high) {
            const middle = (low + high) >> 1;
            if (pieces[middle].pos < pos) low = middle + 1; else high = middle;
        }
        // The first piece that starts there, or else how far into the one before. In a comment on the statement, there is none.
        const at = pieces[low]?.pos === pos ? low : low - 1, further = bare(sf.text.slice(pieces[at]?.pos ?? unit.pos, pos)).length;
        return `${sf.fileName}\0${holder.kind} ${holder.pos} ${holder.end}\0${digest}\0${pieces[at - 1]?.joins ? at - 2 : at}+${further}`;
    }

    private writtenCode(node: ts.Node, sf: ts.SourceFile): Code {
        let code = this.written.get(node);
        if (!code) this.written.set(node, code = codeOf(readCode(node, sf, asWritten)));
        return code;
    }

    /** The edited code by the names that things had. */
    private formerCode(node: ts.Node, sf: ts.SourceFile): Code {
        let code = this.former.get(node);
        if (!code) {
            const renamed = new Set<ts.Node>();
            this.former.set(node, code = codeOf(readCode(node, sf, (name, outside) => {
                const now = asWritten(name);
                if (!this.renamedTo.has(now)) return now;
                const declarations = this.declarationsOf(name, outside);
                const [former, ...others] = new Set(declarations.map(declaration => this.renamed.get(declaration)?.was.name));
                if (former === undefined || others.length > 0) return now;
                for (const declaration of declarations) renamed.add(declaration);
                return former;
            }), renamed));
        }
        return code;
    }

    /** Whether a new name is all that the edit gave to `things`, and to the renamed ones that they cite in turn. */
    private areOnlyRenamed(things: Iterable<ts.Node, void, void>): boolean {
        const all = new Set(things);
        for (const thing of all) { // and what is added on the way
            if (this.onlyRenamed.has(thing)) continue;
            const couple = this.renamed.get(thing);
            if (!couple) return false;
            const { was, is } = couple, code = this.formerCode(is.node, is.file);
            if (is.module !== was.module || code.digest !== this.writtenCode(was.node, was.file).digest) return false;
            for (const cited of code.renamed) all.add(cited);
        }
        for (const thing of all) this.onlyRenamed.add(thing);
        return true;
    }

    /** Goes down what `is` was, name by name. */
    private pair(was: Named, is: Named): void {
        this.was.set(is.node, was.node);
        const keyOf = ({ node, name }: Named): string => `${node.kind} ${name}`;
        const source = ({ node, file }: Named): string => file.text.slice(node.getStart(file), node.end);
        const gone = groupBy(was.holds, keyOf), added: Named[] = [];
        for (const [key, news] of groupBy(is.holds, keyOf)) {
            let olds = gone.get(key) ?? [], rest = news;
            if (olds.length > 1 || (olds.length === 1 && news.length > 1)) {
                // The ones that the edit left alone, first: it can have put another one before them.
                const same = groupBy(olds, source), found = new Set<Named>();
                rest = news.filter(one => {
                    const old = same.get(source(one))?.shift();
                    if (!old) return true;
                    found.add(old);
                    this.pair(old, one);
                    return false;
                });
                olds = olds.filter(one => !found.has(one));
            }
            rest.forEach((one, i) => { if (i < olds.length) this.pair(olds[i], one); else added.push(one); });
            gone.set(key, olds.slice(rest.length));
        }
        const names = new Set(was.holds.map(({ name }) => name));
        for (const couple of couples([...gone.values()].flat(), added)) {
            this.pair(couple.was, couple.is);
            const { name, node } = couple.is;
            if (names.has(name)) continue; // it is not told from what already had that name there
            this.renamed.set(node, couple);
            const others = this.renamedTo.get(name);
            if (others) others.push(couple); else this.renamedTo.set(name, [couple]);
        }
    }

    /** What a declaration of the edited code was, if it is not a new one. */
    public nodeBefore(node: ts.Node, sf: ts.SourceFile): ts.Node | undefined {
        const old = this.files.get(sf.fileName);
        if (old === sf) return node;
        if (old && !this.was.has(sf)) this.pair(namesIn(old), namesIn(sf)); // parsed again, with the same text
        return this.was.get(node);
    }

    /** What gives a name of the edited code: the declaration it is written in, or the ones it refers to. None if that is not known. */
    private declarationsOf(name: Name, outside: boolean): readonly ts.Node[] {
        const { checker } = this, { parent } = name;
        const inTypes = (...types: readonly ts.Type[]): ts.Node[] => types
            .flatMap(type => type.isUnion() ? type.types : [type]).flatMap(type => type.getProperty(name.text)?.declarations ?? []);
        if (isTitle(name, parent)) return [name];
        if (ts.isImportSpecifier(parent) && (outside || parent.propertyName === name)) {
            const imported = checker.getSymbolAtLocation(parent.name);
            return imported && imported.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(imported).declarations ?? [] : [];
        }
        if (ts.isExportSpecifier(parent) && (outside || parent.propertyName === name)) {
            return checker.getExportSpecifierLocalTargetSymbol(parent)?.declarations ?? [];
        }
        if (ts.isBindingElement(parent) && (outside || parent.propertyName === name)) {
            const type = checker.getTypeAtLocation(parent.parent), property = type.getProperty(name.text);
            // A parameter `{ name }` with no type gets the one that its names make: nothing else declares its properties, but
            // for the ones of a mapped type.
            const isMapped = ((type.getSymbol()?.flags ?? 0) & ts.SymbolFlags.TypeLiteral) !== 0;
            const isItsOwn = property ? !property.declarations && !isMapped : (type.flags & ts.TypeFlags.Any) !== 0;
            return ts.isArrayBindingPattern(parent.parent) || isItsOwn ? [parent] : inTypes(type);
        }
        if (nameOf(parent) !== name || ts.isPropertyAccessExpression(parent) || ts.isMetaProperty(parent)) {
            return checker.getSymbolAtLocation(name)?.declarations ?? [];
        }
        if (ts.isShorthandPropertyAssignment(parent) && !outside) return checker.getShorthandAssignmentValueSymbol(parent)?.declarations ?? [];
        const holder = parent.parent;
        if (ts.isObjectLiteralExpression(holder) || ts.isJsxAttributes(holder)) {
            if (hasItsOwnKeys(holder, checker)) return [parent];
            const expected = checker.getContextualType(holder);
            return expected ? inTypes(expected) : [];
        }
        const members = ts.isParameterPropertyDeclaration(parent, holder) ? holder.parent : holder;
        if ((ts.isClassLike(members) || ts.isInterfaceDeclaration(members)) && members.heritageClauses) {
            // A member called like one of the base's, or that says it is.
            const bases = members.heritageClauses.flatMap(clause => clause.types).flatMap(type => [type, type.expression]);
            const inherited = inTypes(...bases.map(base => checker.getTypeAtLocation(base)));
            const overrides = ts.canHaveModifiers(parent) && ts.getModifiers(parent)?.some(m => m.kind === ts.SyntaxKind.OverrideKeyword);
            if (overrides || inherited.length > 0) return inherited;
        }
        return [parent];
    }
}
