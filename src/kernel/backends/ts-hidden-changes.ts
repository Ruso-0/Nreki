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

/**
 * What others can use of a file and its `.d.ts` (`shown`) does not say: the types of private members, that a test reaches
 * with `service["total"]()`, and what the names in them mean here; what is behind a name of the file that goes out in
 * another type, as the one that a function declares and returns; what `stripInternal` leaves out; and which functions that
 * never come back, or that assert something, have no written type, because then TypeScript does not take a call to them for
 * more than a call. An edit of anything else checks only its file again.
 */
function hiddenIn(file: ts.SourceFile, program: ts.Program, shown: string, checker: () => ts.TypeChecker): string {
    if (program.getCompilerOptions().stripInternal && file.text.includes("@internal")) return file.text;
    // What counts always, and what each name means here, that is worked out and counts once some text says the name.
    const hidden: string[] = [], behind = new Map<string, (() => string)[]>(), hasEnding = /\b(?:never|asserts)\b/.test(shown);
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
    /** A declaration with its type: as it is written there, or as TypeScript works it out. */
    const withType = (node: ts.NamedDeclaration, name: ts.DeclarationName): string => {
        const type = ts.isPropertyDeclaration(node) || ts.isParameter(node) || ts.isVariableDeclaration(node) ? node.type
            : ts.isFunctionLike(node) && node.parameters.every(one => one.type) ? node.type : undefined;
        if (type) return file.text.slice(name.getStart(file), type.end);
        const types = checker();
        return `${name.getText(file)}: ${types.typeToString(types.getTypeAtLocation(node), undefined, ts.TypeFormatFlags.NoTruncation)}`;
    };
    const visit = (node: ts.Node): void => {
        if (ts.isClassLike(node)) {
            const name = has(node, ts.ModifierFlags.Export) ? undefined : node.name?.text;
            for (const member of node.members.flatMap<ts.NamedDeclaration>(one => ts.isConstructorDeclaration(one) ? [...one.parameters] : [one])) {
                const of = member.name;
                if (of && name) note(name, () => withType(member, of));
                else if (of && has(member, ts.ModifierFlags.Private)) hidden.push(withType(member, of));
            }
            if (name) for (const clause of node.heritageClauses ?? []) note(name, () => clause.getText(file));
        } else if (ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node) || ts.isEnumDeclaration(node) || ts.isModuleDeclaration(node)) {
            if (!has(node, ts.ModifierFlags.Export)) note(node.name.text, () => node.getText(file));
        } else if ((ts.isImportClause(node) || ts.isNamespaceImport(node) || ts.isImportSpecifier(node)) && node.name) {
            const from = ts.findAncestor(node, ts.isImportDeclaration)?.moduleSpecifier.getText(file) ?? "";
            note(node.name.text, () => `${ts.isImportClause(node) ? "default" : node.getText(file)} ${from}`);
        } else if ((ts.isVariableDeclaration(node) || ts.isBindingElement(node) || ts.isFunctionDeclaration(node)) && node.name && ts.isIdentifier(node.name)) {
            const { name } = node;
            if (!ts.findAncestor(node.parent, ts.isFunctionLike)) note(`typeof ${name.text}`, () => withType(node, name));
        }
        if (hasEnding && !("type" in node && node.type) && (ts.isPropertyDeclaration(node) || (ts.isVariableDeclaration(node) && !ts.findAncestor(node, ts.isFunctionLike)))
            && ts.isIdentifier(node.name)) note(node.name.text, () => "has no written type");
        ts.forEachChild(node, visit);
    };
    visit(file);
    const said = [shown, ...hidden];
    for (const text of behind.size ? said : []) {
        for (const [, isValue, name] of text.matchAll(/(\btypeof\s+)?([\p{L}\p{N}_$]+)/gu)) said.push(...take(name), ...isValue ? take(`typeof ${name}`) : []);
    }
    return said.slice(1).join("\n");
}
