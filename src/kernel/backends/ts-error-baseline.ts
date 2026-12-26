/**
 * ts-error-baseline.ts — the TypeScript errors a program had before an edit, to tell them from the ones the edit adds.
 *
 * Only what an edit adds refuses it. Each old error accounts for one after the edit, and is tied to the declaration that
 * holds it, not to its line: the edit itself moves lines. But the same error does not always read the same:
 *  - "Did you mean 'x'?" goes to the first ten unknown names a checker meets, so it depends on the order the files are
 *    checked in, and on what the edit declares. The error's code changes with it (TS2304, TS2552);
 *  - a type lists its members in the order the checker met them, and a long one is cut at another place. With the field
 *    or the `undefined` that the edit gave it, it is printed so, and the message may explain another of its members;
 *  - of the fields that an object lacks, or the arguments that a call does, the edit may leave fewer;
 *  - the edit may rename the declaration that holds the error, or the one the error names.
 * The first is left out of what is compared. For the others the code has to be the same one (see CodeBefore): where the
 * edit wrote something else, an error that reads otherwise is a new one.
 */
import * as path from "path";
import * as ts from "typescript";
import { escapeRegExp } from "../../utils/imports.js";
import { toPosix } from "../../utils/to-posix.js";
import { CodeBefore, WORD, anonymousLabel, childrenOf, declarationName, groupBy, isAnonymousScope, sha256, withoutIndex, wordsIn } from "./ts-code-before.js";
import { shareable } from "./ts-installed-files.js";

/** What a position belongs to (see PLACES). */
interface DiagnosticSite {
    /** "Class.method", "CONFIG", "handlers.[1]#1.count", `describe("api")#1.it("lists")#1`. */
    owners: string;
    /**
     * The same chain without what an insertion shifts (`#k`, an array index):
     * "handlers.[].count", `describe("api").it("lists")`. A test's name stays:
     * the body of `it("adds")` moved into `it("subtracts")` is a new error.
     */
    shape: string;
    /** Source of the innermost anonymous scope in `owners`, or null. */
    anonymousText: string | null;
}

/**
 * "Class.method", "fn", "CONFIG": the declarations that hold a position. A
 * baseline error is tied to its declaration, not to its line (lines move with
 * every edit above them). Keyed by file + code + message only, fixing an old
 * error in one function and adding the same one in another function of the
 * file kept the count, and the new error was accepted.
 *
 * Anonymous scopes (callbacks, array elements) count too, as their label and
 * place among same-label siblings of their scope: two callbacks of a
 * `handlers` array that each declared `count` both read "handlers.count", and
 * moving an error from the first to the second was accepted (audit of 0d48ca4).
 */
function diagnosticSite(sf: ts.SourceFile, pos: number): DiagnosticSite {
    const owners: string[] = [];
    const shape: string[] = [];
    let anonymousText: string | null = null;
    const ancestors: ts.Node[] = [];
    /** Anonymous scopes of each label seen before `pos` in the current scope. */
    let before = new Map<string, number>();
    const countBefore = (node: ts.Node): void => {
        if (isAnonymousScope(node)) {
            const label = anonymousLabel(node, ancestors, sf);
            if (label !== null) before.set(label, (before.get(label) ?? 0) + 1);
            return;
        }
        if (declarationName(node) !== null) return; // a scope of its own
        ancestors.push(node);
        ts.forEachChild(node, countBefore);
        ancestors.pop();
    };
    let node: ts.Node = sf;
    for (;;) {
        ancestors.push(node);
        // The child holding `pos`; the ones before it are counted on the way.
        const next = ts.forEachChild(node, (child): ts.Node | undefined => {
            if (child.end <= pos) { countBefore(child); return undefined; }
            return pos >= child.pos ? child : undefined;
        });
        if (!next) break;
        const name = declarationName(next);
        if (name !== null) {
            owners.push(name);
            shape.push(name);
            before = new Map();
        } else if (isAnonymousScope(next)) {
            const label = anonymousLabel(next, ancestors, sf);
            if (label !== null) {
                owners.push(`${label}#${(before.get(label) ?? 0) + 1}`);
                shape.push(withoutIndex(label));
                anonymousText = sf.text.slice(next.getStart(sf), next.end);
            }
            before = new Map();
        }
        node = next;
    }
    return { owners: owners.join("."), shape: shape.join("."), anonymousText };
}

/** An unknown name TypeScript has a similar one for. */
const SUGGESTED_NAME = new Set([2552, 2570, 2833]);

/** Next to a suggested name TypeScript keeps the error it gives without one. The property is not in its public types. */
function errorBehindSuggestion(diag: ts.Diagnostic): { code: number; text: string } | null {
    if (!SUGGESTED_NAME.has(diag.code) || !("canonicalHead" in diag)) return null;
    const head = diag.canonicalHead;
    if (typeof head !== "object" || head === null || !("code" in head) || !("messageText" in head)) return null;
    const { code, messageText: text } = head;
    return typeof code === "number" && typeof text === "string" ? { code, text } : null;
}

/** A longer message is compared as it is. */
const MESSAGE_MAX_CHARS = 10_000;

/** The error as TypeScript words it when it has nothing to suggest. */
export function withoutSuggestion(diag: ts.Diagnostic): { code: number; text: string } {
    const { code, text } = errorBehindSuggestion(diag)
        ?? { code: diag.code, text: ts.flattenDiagnosticMessageText(diag.messageText, "\n") };
    if (text.length > MESSAGE_MAX_CHARS) return { code, text };
    return {
        code,
        text: text.replace(/ (?:Did you mean|Do you need|Did you forget)\b.*/g, "")
            // Three that change more than the suggestion with it.
            .replace(/^(?:Module |Namespace )?('.*') has no exported member (?:named )?('.*')\.$/gm, "$1 does not export $2.")
            .replace(/^Module ('.*') declares ('.*') locally, but it is (?:not exported|exported as '.*')\.$/gm, "$1 does not export $2.")
            .replaceAll("may only specify known properties, but ", "may only specify known properties, and "),
    };
}

/** The code an error marks, without the quotes of a string. */
function markedCode({ file, start, length = 0 }: ts.Diagnostic): string {
    return file && start !== undefined ? file.text.slice(start, start + length).replace(/^(["'`])(.*)\1$/s, "$2") : "";
}

/**
 * What an error says is wrong, whatever its code. The suggestion counts only when nothing else names the code at fault:
 * "Relative import paths need explicit file extensions. Did you mean './store.js'?"
 */
export function errorText(diag: ts.Diagnostic): string {
    const { text } = withoutSuggestion(diag);
    return text.includes(`'${markedCode(diag)}'`) ? text : ts.flattenDiagnosticMessageText(diag.messageText, "\n");
}

/** A line of a message: the names and types it cites, and the rest of it. */
interface Line {
    outline: string;
    cites: readonly string[];
    /** The properties that an object lacks, by name, and how many more, or how many arguments a call does. */
    lacks: readonly string[];
    lacksMore: number;
    /** Whether it says of one member of a union what the line above says of all of it: the lines below are about that one. */
    isAboutOne: boolean;
}
/** The apostrophe of "can't" or "it's" neither opens nor closes a quote. */
const CITED = /(?<=^|[\s(])'((?:[^'\n]|'(?=\w))*)'(?=[\s.,;:)]|$)/g;
/** TypeScript says it otherwise of an object that lacks a single property, and it can leave out the line before: that it is not assignable. */
const LACKS_ONE = /^( *)Property '(.+)' is missing in type '(.+)' but required in type '(.+)'\.$/gm;
const LACKS = /^ *Type '(.+)' is missing the following properties from type '(.+?)': .+$/gm;

/** What a line says that is lacking, and the rest of the line. */
function lacksIn(line: string): { text: string; lacks: string[]; lacksMore: number } {
    const [, text, names, more = 0] = /^(Type '.+' is missing the following properties from type '.+?': )(.+?)(?:, and (\d+) more\.)?$/.exec(line) ?? [];
    if (text) return { text, lacks: names.split(", "), lacksMore: Number(more) };
    const [, least, got] = /^Expected (?:at least )?(\d+)(?:-\d+)? arguments, but got (\d+)\.$/.exec(line) ?? [];
    const lacksMore = Number(least) - Number(got);
    return lacksMore > 0 ? { text: "Expected more arguments.", lacks: [], lacksMore } : { text: line, lacks: [], lacksMore: 0 };
}

/** A message without a suggestion, by lines. */
function linesOf(message: string): readonly Line[] {
    if (message.length > MESSAGE_MAX_CHARS) return [{ outline: message, cites: [], lacks: [], lacksMore: 0, isAboutOne: false }];
    const lines: Line[] = [], said = message.replace(LACKS_ONE, "$1Type '$3' is missing the following properties from type '$4': $2")
        .replace(LACKS, "Type '$1' is not assignable to type '$2'.\n$&").replaceAll("'null' or 'undefined'", "'null | undefined'");
    for (const line of said.split("\n")) {
        const { text, ...lacking } = lacksIn(line.trim()), cites: string[] = [], above = lines.at(-1);
        const outline = text.replace(CITED, quoted => {
            cites.push(quoted.slice(1, -1));
            return "'…'";
        }).replace(/^Argument of type (.+) parameter of type/, "Type $1 type");
        const isAboutOne = outline === above?.outline && cites.filter((cited, i) => cited !== above.cites[i]).length === 1;
        lines.push({ outline, cites, ...lacking, isAboutOne });
    }
    return lines;
}

/** An error with what tells it from the others of its file, each worked out once and only if it is compared. */
class SeenError {
    private knownText?: string;
    private knownSite?: DiagnosticSite;
    private knownCallback?: string;
    private knownLines?: readonly Line[];

    constructor(readonly diag: ts.Diagnostic, readonly file: string, private readonly folders: RegExp) {}

    /** What is wrong, without this machine's folders. */
    get text(): string {
        return this.knownText ??= errorText(this.diag).replace(this.folders, "<ROOT>");
    }
    /** The same by lines, and without any suggestion. */
    get said(): readonly Line[] {
        return this.knownLines ??= linesOf(withoutSuggestion(this.diag).text.replace(this.folders, "<ROOT>"));
    }
    get owners(): string {
        return this.site.owners;
    }
    /** The callback that holds it, by its source: the same one after it moved, or got a sibling inserted before it. */
    get callback(): string | null {
        const { shape, anonymousText } = this.site;
        if (anonymousText === null) return null;
        return this.knownCallback ??= `${shape}\0${sha256(anonymousText)}`;
    }
    private get site(): DiagnosticSite {
        const { file, start } = this.diag;
        return this.knownSite ??= file && start !== undefined ? diagnosticSite(file, start) : { owners: "", shape: "", anonymousText: null };
    }
    /** The line it starts on, or what is around it in a line longer than any hand-written one. */
    get line(): string {
        const { file, start } = this.diag;
        if (!file || start === undefined) return "";
        const end = file.text.indexOf("\n", start);
        return file.text.slice(Math.max(file.text.lastIndexOf("\n", start - 1) + 1, start - 300), Math.min(end < 0 ? file.text.length : end, start + 300)).trim();
    }
}

/** Where two errors that say the same are the same one, from the surest place to the loosest. */
const PLACES: ReadonlyArray<(e: SeenError) => string | null> = [
    e => e.callback,
    // Of several in a function, the one on a line the edit wrote is the one to report.
    e => `${e.line}\0${e.owners}`,
    e => e.owners,
];

/** Where TypeScript cuts a type short: `... 3 more ...`, `Map<...>`. The dots of `...rest: string[]` are code. */
const isCut = (type: string): boolean => /\.\.\.(?![\p{L}_$[(])/u.test(type.replace(/"[^"\n]*"/g, ""));

/** The type that a message prints, or null if it is something else: a name with a hyphen, `(Anonymous class)`. */
function parseType(text: string): ts.TypeNode | null {
    const sf = ts.createSourceFile("type.ts", `type T = ${text}`, ts.ScriptTarget.Latest, true), [only] = sf.statements;
    return only && ts.isTypeAliasDeclaration(only) && only.type.end === sf.text.length ? only.type : null;
}

/**
 * Whether two types are one that gained or lost parts: members of a union, fields of an object, which can also have
 * changed their types, or the last parameters of a function. `Promise<User>` is not `User` with something more.
 */
function isSameType(a: ts.Node, b: ts.Node): boolean {
    if (ts.isParenthesizedTypeNode(a)) return isSameType(a.type, b);
    if (ts.isParenthesizedTypeNode(b)) return isSameType(a, b.type);
    const inOrder = <T extends { length: number }>(x: T, y: T): [T, T] => x.length <= y.length ? [x, y] : [y, x];
    const membersOf = (type: ts.Node): readonly ts.Node[] => ts.isUnionTypeNode(type) ? type.types : [type];
    const [less, more] = inOrder(membersOf(a), membersOf(b));
    if (more.length > 1) return less.every(one => more.some(other => isSameType(one, other)));
    if (ts.isTypeLiteralNode(a) && ts.isTypeLiteralNode(b)) {
        const fieldsOf = (type: ts.TypeLiteralNode): string[] => type.members.map(member => (member.name ?? member).getText());
        const [some, all] = inOrder(fieldsOf(a), fieldsOf(b));
        return some.every(field => all.includes(field));
    }
    if (ts.isFunctionTypeNode(a) && ts.isFunctionTypeNode(b)) {
        const typesOf = ({ parameters }: ts.FunctionTypeNode): ts.Node[] => parameters.map(parameter => parameter.type ?? parameter);
        const [some, all] = inOrder(typesOf(a), typesOf(b));
        return some.every((type, i) => isSameType(type, all[i])) && isSameType(a.type, b.type);
    }
    const [mine, others] = [childrenOf(a), childrenOf(b)];
    if (a.kind !== b.kind || mine.length !== others.length) return false;
    if (mine.length === 0) return a.getText() === b.getText();
    /** What is not in a child: `keyof`, `typeof import(…)`, the brackets. */
    const own = (node: ts.Node, children: readonly ts.Node[]): string =>
        children.reduceRight((text, child) => text.slice(0, child.getStart() - node.getStart()) + text.slice(child.end - node.getStart()), node.getText());
    return own(a, mine) === own(b, others) && mine.every((child, i) => isSameType(child, others[i]));
}

/** A renamed thing has its new name, and a type can have gained or lost parts. If it is now another one, that is the edit's doing. */
function isSameCited(was: string, is: string, code: CodeBefore): boolean {
    if (was === is) return true;
    const had = new Set(wordsIn(was));
    const text = is.replace(WORD, word => had.has(word) ? word : code.formerNames(word).find(name => had.has(name)) ?? word);
    if (text === was || isCut(was) || isCut(text)) return true; // nobody knows what a type cut short had
    const before = parseType(was), after = parseType(text);
    return before !== null && after !== null && isSameType(before, after);
}

/** Whether what was lacking still is, or some of it. What only the new message names has to be of what the old one only counts. */
function lacksNoMore(was: Line, is: Line, code: CodeBefore): boolean {
    const unnamed = is.lacks.filter(name => ![name, ...code.formerNames(name)].some(former => was.lacks.includes(former)));
    return unnamed.length + is.lacksMore <= was.lacksMore;
}

/** Whether two errors of the same code say the same. Of a union, the edit can change which member the message goes on about. */
function saySame({ said: was }: SeenError, { said: is }: SeenError, code: CodeBefore): boolean {
    const isSame = (old: Line, now: Line): boolean =>
        old.outline === now.outline && old.cites.every((cited, i) => isSameCited(cited, now.cites[i], code)) && lacksNoMore(old, now, code);
    for (let i = 0; i < Math.max(was.length, is.length); i++) {
        const old = was.at(i), now = is.at(i);
        if (!old || !now || !isSame(old, now)) return Boolean(old?.isAboutOne || now?.isAboutOne);
    }
    return true;
}

/** The old errors that a new one can be. */
interface Candidates {
    all: readonly SeenError[];
    /** The ones before it are taken. */
    next: number;
}
type Way = (e: SeenError) => Candidates | undefined;

/** The ones that say the same, in the same place. */
function sameWords(old: readonly SeenError[], place: (e: SeenError) => string | null): Way {
    const keyOf = (e: SeenError): string | null => {
        const at = place(e);
        return at === null ? null : `${e.file}\0${e.text}\0${at}`;
    };
    let known: Map<string | null, Candidates> | undefined;
    return e => {
        if (old.length === 0) return undefined;
        known ??= new Map([...groupBy(old, keyOf)].map(([key, all]) => [key, { all, next: 0 }]));
        const key = keyOf(e);
        return key === null ? undefined : known.get(key);
    };
}

/** The ones of the same code, whatever the words. */
function sameCode(old: readonly SeenError[], codeBefore: () => CodeBefore): Way {
    const firstLine = ({ said }: SeenError): string => said[0].outline;
    const byFirstLine = new Map<string, Map<string, SeenError[]>>(), known = new Map<string, Candidates>();
    return e => {
        const { file, start } = e.diag, first = firstLine(e);
        if (!file || start === undefined) return undefined;
        let oldAt = byFirstLine.get(first);
        if (!oldAt) {
            oldAt = groupBy(old.filter(o => firstLine(o) === first), ({ diag }) =>
                diag.file && diag.start !== undefined ? codeBefore().placeBefore(diag.file, diag.start) : "");
            byFirstLine.set(first, oldAt);
        }
        if (oldAt.size === 0) return undefined;
        const places = codeBefore().placesNow(file, start), key = [e.text, ...places].join("\0");
        let candidates = known.get(key);
        if (!candidates) {
            const all = places.flatMap(place => oldAt.get(place) ?? []).filter(o => saySame(o, e, codeBefore()));
            known.set(key, candidates = { all, next: 0 });
        }
        return candidates;
    };
}

/** Which old error accounts for each new one. */
class Accounts {
    private readonly takenBy = new Map<SeenError, SeenError>();
    private readonly taken = new Map<SeenError, SeenError>();

    /** The new errors that no old one is left for. The first ways to tell are the surest. */
    public unaccounted(now: readonly SeenError[], old: readonly SeenError[], ways: readonly Way[]): SeenError[] {
        let left = [...now], free = old.filter(o => !this.takenBy.has(o)).length;
        for (const way of ways) {
            left = left.filter(e => {
                const candidates = free > 0 ? way(e) : undefined;
                while (candidates && candidates.next < candidates.all.length) {
                    const one = candidates.all[candidates.next++];
                    if (this.takenBy.has(one)) continue;
                    this.take(one, e);
                    free--;
                    return false;
                }
                return true;
            });
        }
        // By old error, the new one that asks for it. Where a search ended in nothing, the next one will too.
        let askedBy = new Map<SeenError, SeenError>(), asked = new Set<Candidates>();
        /** Finds an old error for `e` by giving another one to those that have the ones it can be. */
        const rearrange = (e: SeenError): boolean => {
            const asking = [e];
            for (const next of asking) {
                for (const way of ways) {
                    const candidates = way(next);
                    if (!candidates || asked.has(candidates)) continue;
                    asked.add(candidates);
                    for (const one of candidates.all) {
                        if (askedBy.has(one)) continue;
                        askedBy.set(one, next);
                        const holder = this.takenBy.get(one);
                        if (holder) { asking.push(holder); continue; }
                        // Free: on the way back to `e`, each takes what it asked for and leaves what it had.
                        let given: SeenError | undefined = one;
                        while (given) {
                            const by = askedBy.get(given);
                            if (!by) break;
                            const had = this.taken.get(by);
                            this.take(given, by);
                            given = had;
                        }
                        askedBy = new Map();
                        asked = new Set();
                        return true;
                    }
                }
            }
            return false;
        };
        return left.filter(e => {
            if (free === 0 || !rearrange(e)) return true;
            free--;
            return false;
        });
    }

    private take(old: SeenError, by: SeenError): void {
        this.takenBy.set(old, by);
        this.taken.set(by, old);
    }
}

export class TsErrorBaseline {
    private readonly byFile = new Map<string, SeenError[]>();
    private readonly files: readonly ts.SourceFile[];
    private readonly options: ts.CompilerOptions | undefined;
    private readonly folders: RegExp;
    private texts?: ReadonlySet<string>;
    private count = 0;

    /** `program`: the one these errors come from. Only its files are kept, not its checker. */
    constructor(private readonly root: string, program?: ts.Program) {
        this.files = program?.getSourceFiles() ?? [];
        this.options = program?.getCompilerOptions();
        const native = path.resolve(root);
        this.folders = new RegExp([...new Set([native, toPosix(native), root || native])].map(escapeRegExp).join("|"), "ig");
    }

    public add(diag: ts.Diagnostic): void {
        const seen = this.seen(diag), others = this.byFile.get(seen.file);
        if (others) others.push(seen); else this.byFile.set(seen.file, [seen]);
        this.texts = undefined;
        this.count++;
    }

    /** Whether the project had an error that says the same, in any place. */
    public has(diag: ts.Diagnostic): boolean {
        this.texts ??= new Set([...this.byFile.values()].flat().map(e => e.text));
        return this.texts.has(this.seen(diag).text);
    }

    /** What each thing of the edited `program` was. */
    public codeBefore(program: ts.Program): CodeBefore {
        return new CodeBefore(this.files, program);
    }

    /**
     * The files as they were. The new ones of the edit are there too: with the same files TypeScript has far less to do again.
     * It is made when somebody asks for it: to keep it would take the memory of two projects.
     */
    public programBefore(program: ts.Program, host: ts.CompilerHost): ts.Program {
        const files = new Map(this.files.map(file => [file.fileName, file])), folders = new Map<string, boolean>();
        const goneFiles = [...files.keys()].filter(name => !program.getSourceFile(name));
        return ts.createProgram({
            rootNames: [...program.getRootFileNames(), ...goneFiles], options: program.getCompilerOptions(), oldProgram: program,
            host: {
                ...host,
                fileExists: name => files.has(name) || host.fileExists(name),
                getSourceFile: (name, ...how) => shareable(files.get(name)) ?? shareable(program.getSourceFile(name)) ?? host.getSourceFile(name, ...how),
                // TypeScript asks for the same `node_modules` folders with each package that is not there.
                directoryExists: name => {
                    let known = folders.get(name);
                    if (known === undefined) folders.set(name, known = host.directoryExists?.(name) ?? true);
                    return known;
                },
            },
        });
    }

    /** Whether a file besides `edited` changed, came or went since these errors were noted, or the options did. */
    public isOld(program: ts.Program, edited: ReadonlySet<string>): boolean {
        const isOther = (file: ts.SourceFile): boolean => !edited.has(toPosix(file.fileName)), before = this.files.filter(isOther);
        return JSON.stringify(this.options) !== JSON.stringify(program.getCompilerOptions())
            || before.length !== program.getSourceFiles().filter(isOther).length
            || before.some(old => {
                const now = program.getSourceFile(old.fileName);
                // The same text is another module once its package.json says so.
                return now?.text !== old.text || now.impliedNodeFormat !== old.impliedNodeFormat;
            });
    }

    public get size(): number {
        return this.count;
    }

    /** One check of the edited `program`: call the result with the errors of each file, for the ones this baseline does not account for. */
    public compare(program: ts.Program): (diags: readonly ts.Diagnostic[]) => ts.Diagnostic[] {
        const accounts = new Accounts();
        let code: CodeBefore | undefined;
        const codeBefore = (): CodeBefore => code ??= this.codeBefore(program);
        return diags => {
            const now = diags.map(d => this.seen(d));
            const old = [...new Set(now.map(e => e.file))].flatMap(file => this.byFile.get(file) ?? []);
            if (old.length === 0) return [...diags];
            const texts = new Set(now.map(e => e.text)), sameText = old.filter(o => texts.has(o.text));
            const ways = [...PLACES.map(place => sameWords(sameText, place)), sameCode(old, codeBefore)];
            return accounts.unaccounted(now, old, ways).map(e => e.diag);
        };
    }

    private seen(diag: ts.Diagnostic): SeenError {
        return new SeenError(diag, diag.file ? toPosix(path.resolve(this.root, diag.file.fileName)) : "GLOBAL", this.folders);
    }
}
