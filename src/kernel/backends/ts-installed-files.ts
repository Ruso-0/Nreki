import * as ts from "typescript";

const IS_INSTALLED = /[\\/]node_modules[\\/]/, IS_DECLARATION = /\.d\.[cm]?ts$/i;
/** Programs that go by without asking for a file before it is forgotten. */
const PROGRAMS_WITHOUT_USE = 16;

/**
 * A file of a program, for a host to give it to another program. When a package is installed twice with the same version,
 * TypeScript puts a file of its own in place of the second copy, and it fails if a host gives it that one. There is none
 * here then: the host has the file that it read.
 */
export const shareable = (file: ts.SourceFile | undefined): ts.SourceFile | undefined =>
    file && Object.hasOwn(file, "statements") ? file : undefined; // the one of TypeScript inherits them from the first copy

/**
 * What the installed packages and the libraries say, for the programs of the configs that an edit is asked about. Each one
 * takes some 200 of those files, and nearly always the same. When each program read and parsed them for itself, an edit
 * in eight packages of a monorepo took 15 seconds.
 */
export class InstalledFiles {
    private readonly texts = new Map<string, string | undefined>();
    private readonly parsed = new Map<string, { file: ts.SourceFile; lastUse: number }>();
    private programs = 0;

    /** For another edit, or another look at the same one: they can have changed. */
    public readAgain(): void {
        this.texts.clear();
    }

    /** The text of a file, that is read once for each edit when it is of a package. */
    public read(name: string, from: (name: string) => string | undefined): string | undefined {
        if (!IS_INSTALLED.test(name)) return from(name);
        if (!this.texts.has(name)) this.texts.set(name, from(name));
        return this.texts.get(name);
    }

    /**
     * Have the host of a program take the declarations that another one parsed from the same text. The options change
     * nothing in how a declaration file is parsed or bound, but the host writes in some of them where the libraries are.
     */
    public shareWith(host: ts.CompilerHost, options: ts.CompilerOptions): void {
        const parse = host.getSourceFile.bind(host), libraries = JSON.stringify([options.target, options.lib, options.noLib]);
        const program = ++this.programs;
        host.getSourceFile = (name, how, onError, isNew) => {
            if (!IS_INSTALLED.test(name) || !IS_DECLARATION.test(name)) return parse(name, how, onError, isNew);
            const { languageVersion, impliedNodeFormat } = typeof how === "object" ? how : { languageVersion: how, impliedNodeFormat: undefined };
            const key = `${name}\0${languageVersion}\0${impliedNodeFormat}\0${libraries}`, known = this.parsed.get(key), text = host.readFile(name);
            if (known && !isNew && known.file.text === text) {
                known.lastUse = program;
                return known.file;
            }
            const file = parse(name, how, onError, isNew);
            if (file && file.text === text) this.parsed.set(key, { file, lastUse: program });
            return file;
        };
        for (const [key, { lastUse }] of this.parsed) if (program - lastUse > PROGRAMS_WITHOUT_USE) this.parsed.delete(key);
    }
}
