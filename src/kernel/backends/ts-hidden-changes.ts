/**
 * TypeScript checks again who uses a file when the `.d.ts` of the file reads otherwise. Some changes do not show there and
 * others see them, so an edit that broke a test was accepted: `tsc` does too with `incremental`, and not without it. Here
 * they go with the `.d.ts` into what TypeScript compares.
 */
import * as ts from "typescript";
import { shareable } from "./ts-installed-files.js";

/** The file whose `.d.ts` is being written, and who tells the types that nobody wrote in it. */
let written: { file: ts.SourceFile; program: ts.Program; checker: () => ts.TypeChecker } | undefined;

/** The host of the builds counts them. `noteFile` tells it which file each `.d.ts` is of. */
export function countHidden(host: ts.CompilerHost): void {
    const hash = host.createHash;
    if (hash) host.createHash = text => hash(written ? `${text}\0${hiddenIn(written.file, written.program, text, written.checker)}` : text);
}

export function noteFile(program: ts.Program, host: ts.CompilerHost): void {
    const emit = program.emit.bind(program);
    // Another one, with the same files. The one that looks for the errors would work out types of files that it has not
    // reached, and then give in them errors that `tsc` does not.
    let other: ts.TypeChecker | undefined;
    const checker = (): ts.TypeChecker => other ??= ts.createProgram({
        rootNames: program.getRootFileNames(), options: program.getCompilerOptions(), projectReferences: program.getProjectReferences(),
        host: { ...host, getSourceFile: (name, ...how) => shareable(program.getSourceFile(name)) ?? host.getSourceFile(name, ...how) }, oldProgram: program,
    }).getTypeChecker();
    program.emit = (target, write, ...rest) => emit(target, write && ((name, text, mark, onError, files, data) => {
        // What comes here is the tree of the `.d.ts`.
        const file = files?.[0] && program.getSourceFile(files[0].fileName);
        written = file && { file, program, checker };
        try { write(name, text, mark, onError, files, data); } finally { written = undefined; }
    }), ...rest);
}

/** A declaration that can hold a value, and can have its type written. */
const holdsValue = (node: ts.Node): node is ts.PropertyDeclaration | ts.VariableDeclaration | ts.ParameterDeclaration | ts.BindingElement =>
    ts.isPropertyDeclaration(node) || ts.isVariableDeclaration(node) || ts.isParameter(node) || ts.isBindingElement(node);

/** Its value, or the body of a function: what others see of it is its type. */
function insideOf(node: ts.Node): ts.Node | undefined {
    if (holdsValue(node)) return node.initializer;
    return ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node) || ts.isAccessor(node) || ts.isConstructorDeclaration(node) ? node.body : undefined;
}

/** Whether its text says its whole type, without anything for TypeScript to work out. */
function isWritten(node: ts.Node): boolean {
    if (holdsValue(node)) return !ts.isBindingElement(node) && node.type !== undefined;
    return !ts.isFunctionLike(node) || (node.parameters.every(isWritten) && (node.type !== undefined || ts.isSetAccessor(node) || ts.isConstructorDeclaration(node)));
}

/** `typeof` each value that a declaration takes a name, a number or a base from: `[key]: string`, `enum E { a = FIRST }`, `extends mix(Base)`. */
function valuesOf(node: ts.Node): string[] {
    const found: string[] = [], inside = insideOf(node);
    const look = (one: ts.Node, counts: boolean): void => {
        if (one === inside || ts.isBlock(one)) return;
        if (counts && ts.isIdentifier(one)) found.push(`typeof ${one.text}`);
        ts.forEachChild(one, part => look(part, counts || ts.isComputedPropertyName(one)
            || (ts.isEnumMember(one) && part === one.initializer) || (ts.isExpressionWithTypeArguments(one) && part === one.expression)));
    };
    look(node, false);
    return found;
}

/**
 * What others can use of a file and its `.d.ts` (`shown`) does not say. It is the private members, that a test reaches with
 * `service["total"]()`, and from there, each thing of the file that a text names: as it is written, without its value or its
 * body, and with the type that TypeScript works out when nobody wrote it. So it holds all that has a say in a type, and an
 * edit of anything else, as the body of a function that gives the same as before, checks only its file again.
 */
function hiddenIn(file: ts.SourceFile, program: ts.Program, shown: string, checker: () => ts.TypeChecker): string {
    // JavaScript says types in its comments and in the bodies of its functions.
    if (file.flags & ts.NodeFlags.JavaScriptFile || (program.getCompilerOptions().stripInternal && file.text.includes("@internal"))) return file.text;
    // What counts always, and what each name means here, that is worked out and counts once some text says the name.
    const hidden: string[] = [], behind = new Map<string, (() => string)[]>();
    const note = (name: string, meaning: () => string): void => {
        const others = behind.get(name);
        if (others) others.push(meaning); else behind.set(name, [meaning]);
    };
    const take = (name: string): string[] => {
        const meanings = behind.get(name) ?? [];
        behind.delete(name);
        return meanings.map(meaning => meaning());
    };
    const has = (node: ts.Declaration, flag: ts.ModifierFlags): boolean => (ts.getCombinedModifierFlags(node) & flag) !== 0;
    const isClosed = (node: ts.Node): boolean => ts.isModuleDeclaration(node) && !has(node, ts.ModifierFlags.Export);
    /** Whether others reach it by its name. The `.d.ts` says all of it then, but the types of what is private. */
    const goesOut = (node: ts.Declaration): boolean => has(node, ts.ModifierFlags.Export) && !ts.findAncestor(node.parent, isClosed);
    const isInFunction = (node: ts.Node): boolean => ts.findAncestor(node.parent, ts.isFunctionLike) !== undefined;
    /** The type of a value, with the file that each name is of: two can have a `Client`. */
    const typeOf = (node: ts.Node): string => {
        const types = checker();
        return types.typeToString(types.getTypeAtLocation(node), undefined, ts.TypeFormatFlags.NoTruncation | ts.TypeFormatFlags.UseFullyQualifiedType);
    };
    const meaningOf = (node: ts.Node): string => {
        const untold = (ts.isConstructorDeclaration(node) ? node.parameters : [node]).filter(one => !isWritten(one));
        return [file.text.slice(node.getStart(file), insideOf(node)?.pos ?? node.end), ...valuesOf(node), ...untold.map(typeOf)].join("\n");
    };

    const visit = (node: ts.Node): void => {
        if (ts.isClassLike(node)) {
            // As TypeScript calls it: a class without a name takes the one of its variable.
            const name = ts.getNameOfDeclaration(node)?.getText(file).match(/[\p{ID_Continue}$]+/gu)?.at(-1) ?? "Anonymous", isOut = goesOut(node);
            if (!isOut) note(name, () => [file.text.slice(node.getStart(file), node.members.pos), ...(node.heritageClauses ?? []).flatMap(valuesOf)].join("\n"));
            for (const member of node.members) {
                // Of a `#` member others only see whether a type parameter of the class is in it.
                const isPrivate = has(member, ts.ModifierFlags.Private) || (member.name !== undefined && ts.isPrivateIdentifier(member.name) && node.typeParameters !== undefined);
                if (!isOut) note(name, () => meaningOf(member)); else if (isPrivate) hidden.push(meaningOf(member));
            }
        } else if (ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node) || ts.isEnumDeclaration(node) || ts.isModuleDeclaration(node)) {
            if (!goesOut(node)) note(node.name.text, () => [node.getText(file), ...valuesOf(node)].join("\n"));
        } else if (ts.isImportEqualsDeclaration(node)) {
            note(node.name.text, () => node.getText(file));
        } else if ((ts.isImportClause(node) || ts.isNamespaceImport(node) || ts.isImportSpecifier(node)) && node.name) {
            const all = ts.findAncestor(node, ts.isImportDeclaration), from = all ? file.text.slice(all.moduleSpecifier.pos, all.end) : "";
            note(node.name.text, () => `${ts.isImportClause(node) ? "default" : node.getText(file)} ${from}`);
        } else if ((holdsValue(node) || ts.isFunctionDeclaration(node)) && node.name && ts.isIdentifier(node.name) && !ts.isPropertyDeclaration(node) && !goesOut(node)) {
            const { name } = node;
            for (let one: ts.Node | undefined = node; one; one = ts.findAncestor(one.parent, ts.isModuleDeclaration)) {
                note(`typeof ${ts.isModuleDeclaration(one) ? one.name.text : name.text}`, () => meaningOf(node));
            }
        } else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isPropertyAccessExpression(node.left)) {
            // `open.last = 1`: a member that is added to a function.
            const { left } = node, of = left.expression;
            if (ts.isIdentifier(of)) note(`typeof ${of.text}`, () => `${left.getText(file)}: ${typeOf(left)}`);
        }
        // TypeScript only takes a call for one that never comes back, or that asserts something, when a type is written for each name in it.
        if (holdsValue(node) && !isWritten(node) && (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name))
            && (ts.isPropertyDeclaration(node) || (ts.isParameter(node) ? ts.isParameterPropertyDeclaration(node, node.parent) : !isInFunction(node)))) {
            note(node.name.text, () => "has no written type");
        }
        ts.forEachChild(node, visit);
    };
    visit(file);
    const said = [shown, ...hidden];
    for (const text of behind.size ? said : []) {
        for (const [, isValue, name] of text.matchAll(/(\btypeof\s+)?([\p{ID_Continue}$]+)/gu)) said.push(...take(name), ...isValue ? take(`typeof ${name}`) : []);
    }
    return said.slice(1).join("\n");
}
