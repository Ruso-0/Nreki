/**
 * TypeScript checks again who uses a file when the `.d.ts` of the file reads otherwise. Some changes do not show there and
 * others see them, so an edit that broke a test was accepted: `tsc` does too with `incremental`, and not without it. Here
 * they go with the `.d.ts` into what TypeScript compares.
 */
import * as ts from "typescript";

/** The file whose `.d.ts` is being written. */
let written: { file: ts.SourceFile; program: ts.Program } | undefined;

/** The host of the builds counts them. `noteFile` tells it which file each `.d.ts` is of. */
export function countHidden(host: ts.CompilerHost): void {
    const hash = host.createHash;
    if (hash) host.createHash = text => hash(written ? `${text}\0${hiddenIn(written.file, written.program, text)}` : text);
}

export function noteFile(program: ts.Program): void {
    const emit = program.emit.bind(program);
    program.emit = (target, write, ...rest) => emit(target, write && ((name, text, mark, onError, files, data) => {
        // What comes here is the tree of the `.d.ts`.
        const file = files?.[0] && program.getSourceFile(files[0].fileName);
        written = file && { file, program };
        try { write(name, text, mark, onError, files, data); } finally { written = undefined; }
    }), ...rest);
}

/**
 * What others can use of a file and its `.d.ts` (`shown`) does not say: the types of private members, that a test reaches
 * with `service["total"]()`; what is behind a name of the file that goes out in another type, as the one that a function
 * declares and returns; what `stripInternal` leaves out; and which functions that never come back, or that assert
 * something, have no written type, because then TypeScript does not take a call to them for more than a call.
 */
function hiddenIn(file: ts.SourceFile, program: ts.Program, shown: string): string {
    if (program.getCompilerOptions().stripInternal && file.text.includes("@internal")) return file.text;
    const checker = program.getTypeChecker(), found: string[] = [], behind = new Map<string, string[]>();
    const has = (node: ts.Declaration, flag: ts.ModifierFlags): boolean => (ts.getCombinedModifierFlags(node) & flag) !== 0;
    const hide = (name: ts.Identifier | undefined, text: string): void => {
        if (!name) { found.push(text); return; }
        const others = behind.get(name.text);
        if (others) others.push(text); else behind.set(name.text, [text]);
    };
    const saysMore = (one: ts.Signature): boolean => {
        const asserts = checker.getTypePredicateOfSignature(one)?.kind ?? ts.TypePredicateKind.This;
        return (one.getReturnType().flags & ts.TypeFlags.Never) !== 0 || asserts >= ts.TypePredicateKind.AssertsThis;
    };
    const visit = (node: ts.Node): void => {
        if (ts.isClassLike(node)) {
            const name = has(node, ts.ModifierFlags.Export) ? undefined : node.name;
            for (const member of node.members.flatMap<ts.NamedDeclaration>(one => ts.isConstructorDeclaration(one) ? [...one.parameters] : [one])) {
                if (!member.name || !has(member, ts.ModifierFlags.Private)) continue;
                hide(name, `${member.name.getText(file)}: ${checker.typeToString(checker.getTypeAtLocation(member), undefined, ts.TypeFormatFlags.NoTruncation)}`);
            }
        } else if (ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node) || ts.isEnumDeclaration(node)) {
            if (!has(node, ts.ModifierFlags.Export)) hide(node.name, node.getText(file));
        } else if (ts.isVariableDeclaration(node) && !node.type && ts.isIdentifier(node.name)
            && checker.getTypeAtLocation(node).getCallSignatures().some(saysMore)) hide(node.name, "has no written type");
        ts.forEachChild(node, visit);
    };
    visit(file);
    // Only what is said out there: the rest of the file can change without checking the others again.
    const said = [shown, ...found];
    for (const text of behind.size ? said : []) {
        for (const [word] of text.matchAll(/[\p{L}\p{N}_$]+/gu)) {
            const texts = behind.get(word);
            if (!texts) continue;
            behind.delete(word);
            found.push(...texts);
            said.push(...texts);
        }
    }
    return found.join("\n");
}
