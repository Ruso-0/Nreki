import fs from "node:fs";
import path from "node:path";
import { rustTokens } from "./rust-lexer.js";
import { safePath } from "./path-jail.js";

const posix = path.posix;
const IDENT = /^(?:r#)?[_\p{ID_Start}][_\p{ID_Continue}]*$/u;
const PUBLIC_ITEMS = new Set(["mod", "struct", "enum", "union", "trait", "fn", "type", "const", "static"]);

/** Expand use trees iteratively, including grouped imports, self, globs and aliases. */
function useTree(words: string[], from: number): { end: number; paths: string[][]; names: string[] } {
    const paths: string[][] = [], names: string[] = [], groups: string[][] = [];
    let parts: string[] = [], alias: string | undefined;
    let i = from;
    for (; i < words.length; i++) {
        const word = words[i];
        if (word === "::") continue;
        if (word === "as") { alias = words[++i]; continue; }
        if (word === "{") { groups.push(parts); parts = []; continue; }
        if (word === "," || word === "}" || word === ";") {
            if (parts.length) {
                const spec = groups.flat().concat(parts);
                if (spec.at(-1) === "self" && spec.length > 1) spec.pop();
                paths.push(spec);
                names.push(alias ?? spec[spec.length - 1]);
            }
            alias = undefined;
            parts = [];
            if (word === ";") break;
            if (word === "}") groups.pop();
        } else if (word === "*" || IDENT.test(word)) parts.push(word.replace(/^r#/, ""));
        else break;
    }
    return { paths, names, end: i };
}

export function rustModuleFacts(source: string): { imports: string[]; exports: string[] } {
    const words = rustTokens(source).map(t => t.text);
    const imports = new Set<string>(), exports = new Set<string>();
    const scopes: Array<{ name: string; depth: number }> = [];
    let depth = 0;
    for (let i = 0; i < words.length; i++) {
        const word = words[i];
        if (word === "{") depth++;
        if (word === "}") {
            if (scopes.at(-1)?.depth === depth) scopes.pop();
            depth--;
        }
        const name = words[i + 1];
        if (word === "pub" && !scopes.length && !depth) {
            let j = i + 1;
            if (words[j] === "(") { while (j < words.length && words[j] !== ")") j++; j++; }
            while (["async", "unsafe"].includes(words[j]) || (words[j] === "const" && words[j + 1] === "fn")) j++;
            const item = words[j];
            if (item === "use") for (const n of useTree(words, j + 1).names) { if (n !== "*") exports.add(n); }
            if (PUBLIC_ITEMS.has(item)) {
                const n = item === "static" && words[j + 1] === "mut" ? words[j + 2] : words[j + 1];
                if (IDENT.test(n ?? "")) exports.add(n.replace(/^r#/, ""));
            }
        }
        if (word === "mod" && IDENT.test(name ?? "")) {
            if (words[i + 2] === ";") imports.add("mod " + [...scopes.map(s => s.name), name].join("::"));
            else if (words[i + 2] === "{") scopes.push({ name, depth: depth + 1 });
        }
        if (word !== "use") continue;
        const tree = useTree(words, i + 1);
        for (const spec of tree.paths) {
            if (spec[0] === "self" || spec[0] === "super") {
                const relative = scopes.map(s => s.name);
                if (spec[0] === "self") spec.shift();
                while (relative.length && spec[0] === "super") { relative.pop(); spec.shift(); }
                if (spec[0] !== "super") spec.unshift("self", ...relative);
            }
            imports.add(spec.join("::"));
        }
        i = tree.end;
    }
    return { imports: [...imports].sort(), exports: [...exports].sort() };
}

export interface RustCrate {
    dir: string;
    name: string;
    lib: string;
    paths: Map<string, string>;
}

/** Read manifests only above indexed Rust files; never run Cargo or inspect the registry. */
export function discoverRustCrates(root: string, files: readonly string[]): RustCrate[] {
    const dirs = new Set<string>();
    for (const f of files) {
        if (!f.endsWith(".rs")) continue;
        for (let dir = posix.dirname(f); !dirs.has(dir); dir = posix.dirname(dir)) {
            dirs.add(dir);
            if (dir === ".") break;
        }
    }
    const crates: RustCrate[] = [];
    const inherited = new Map<string, Map<string, string>>();
    for (const dir of dirs) {
        const manifest = posix.join(dir, "Cargo.toml");
        let text: string;
        try {
            if (!fs.lstatSync(path.join(root, manifest)).isFile()) continue;
            text = fs.readFileSync(safePath(root, manifest), "utf8");
        } catch { continue; }
        let section = "", pkg = "", libName = "", lib = "src/lib.rs";
        const paths = new Map<string, string>(), workspace = new Map<string, string>();
        for (const line of text.split(/\r?\n/)) {
            const header = /^\s*\[([^\]]+)\]/.exec(line);
            if (header) { section = header[1]; continue; }
            const field = /^\s*([\w-]+)\s*=\s*(.+)/.exec(line);
            if (!field) continue;
            const [, key, value] = field;
            const literal = /^["']([^"']+)["']/.exec(value)?.[1];
            if (section === "package" && key === "name" && literal) pkg = literal;
            if (section === "lib" && literal) {
                if (key === "name") libName = literal;
                if (key === "path") lib = literal;
            }
            if (/(?:^|\.)(?:(?:build|dev)-)?dependencies$/.test(section)) {
                const local = /\bpath\s*=\s*["']([^"']+)["']/.exec(value)?.[1];
                const dest = section === "workspace.dependencies" ? workspace : paths;
                if (local) dest.set(key.replace(/-/g, "_"), posix.join(dir, local));
                else if (/\bworkspace\s*=\s*true/.test(value)) dest.set(key.replace(/-/g, "_"), "");
            }
        }
        if (workspace.size) inherited.set(dir, workspace);
        if (pkg) crates.push({ dir, name: libName || pkg.replace(/-/g, "_"), lib: posix.join(dir, lib), paths });
    }
    for (const crate of crates) for (const [name, local] of crate.paths) {
        if (local) continue;
        for (let dir = crate.dir;; dir = posix.dirname(dir)) {
            const target = inherited.get(dir)?.get(name);
            if (target) { crate.paths.set(name, target); break; }
            if (dir === ".") break;
        }
    }
    return crates;
}

export function rustImportResolver(files: readonly string[], crates: readonly RustCrate[],
    entries: ReadonlyArray<{ filePath: string; exports: string[] }>): (file: string, spec: string) => string | undefined {
    const indexed = new Set(files);
    const exported = new Map(entries.map(e => [e.filePath, new Set(e.exports)]));
    const byDir = new Map(crates.map(c => [c.dir, c]));
    const findModule = (base: string) => [base + ".rs", posix.join(base, "mod.rs")].find(f => indexed.has(f));
    return (file, spec) => {
        let crate: RustCrate | undefined;
        for (let dir = posix.dirname(file);; dir = posix.dirname(dir)) {
            crate = byDir.get(dir);
            if (crate || dir === ".") break;
        }
        const rootDir = crate ? posix.dirname(crate.lib) : file.split("/src/")[0] + "/src";
        const src = !crate && !file.includes("/src/") ? (file.startsWith("src/") ? "src" : ".") : rootDir;
        const isRoot = file === crate?.lib || /(?:^|\/)(?:lib|main|mod)\.rs$/.test(file);
        const current = isRoot ? posix.dirname(file) : file.slice(0, -3);
        if (spec.startsWith("mod ")) return findModule(posix.join(current, ...spec.slice(4).split("::")));
        const parts = spec.split("::");
        let base = src, rootFile = crate?.lib ?? posix.join(src, "lib.rs");
        if (parts[0] === "crate") parts.shift();
        else if (parts[0] === "self" || parts[0] === "super") {
            base = current;
            if (parts[0] === "self") parts.shift();
            while (parts[0] === "super") { if (base === src) return; base = posix.dirname(base); parts.shift(); }
        } else {
            const alias = parts[0];
            const dependency = byDir.get(crate?.paths.get(alias) ?? "");
            if (dependency || alias === crate?.name) {
                parts.shift();
                rootFile = (dependency ?? crate)!.lib;
                base = posix.dirname(rootFile);
            }
        }
        // An import may end at a module, a symbol, or an associated item.
        for (let length = parts.length; length > 0; length--) {
            const target = findModule(posix.join(base, ...parts.slice(0, length)));
            if (target) return target;
        }
        if (base === posix.dirname(rootFile) && indexed.has(rootFile) &&
            (!parts.length || parts[0] === "*" || exported.get(rootFile)?.has(parts[0]))) return rootFile;
        const enclosing = findModule(base);
        if (enclosing && (parts[0] === "*" || exported.get(enclosing)?.has(parts[0]))) return enclosing;
        return undefined;
    };
}
