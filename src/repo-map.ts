/**
 * repo-map.ts - Static repository map for Anthropic prompt cache optimization.
 *
 * Generates a deterministic text representation of all file signatures,
 * exports, and imports. Same repo state produces identical text output,
 * enabling Anthropic's prompt caching ($0.30/M vs $3.00/M input tokens).
 */

import fs from "fs";
import path from "path";
import crypto from "crypto";
import { ASTParser } from "./parser.js";
import { DEFAULT_EXTENSIONS, ProjectFilter, walkProjectFiles } from "./utils/project-filter.js";
import type { EngineConfig } from "./engine-types.js";
import { setImmediate as yieldToIO } from "node:timers/promises";
import { shouldProcess } from "./utils/file-filter.js";
import { extractWebImports } from "./utils/web-graph.js";
import { discoverRustCrates, rustImportResolver, rustModuleFacts, type RustCrate } from "./utils/rust-modules.js";
import { rustCharLiteralClose, rustRawStringClose } from "./utils/rust-lexer.js";
import { readSource } from "./utils/read-source.js";
import { readAdmittedSource } from "./utils/safe-read.js";
import { escapeRegExp } from "./utils/imports.js";
import { isJsonObject, type Json, type JsonObject, withoutPrototypeKeys } from "./utils/json.js";
import { signState, verifyState } from "./utils/trust.js";
import { writeStateFile } from "./utils/path-jail.js";
import { logger } from "./utils/logger.js";
import { messageOf } from "./utils/errors.js";

// ─── Types ───────────────────────────────────────────────────────────

export interface RepoMapEntry {
    filePath: string;
    exports: string[];
    signatures: string[];
    imports: string[];
    lineCount: number;
    purpose?: string;
    /**
     * Extra import candidates read only by the dependency graph (never rendered):
     * Python `from pkg import mod` → "pkg.mod", imports inside functions, and
     * `import a, b` split per module.
     */
    graphImports?: string[];
}

/** A Go module of the project: directory of its go.mod (posix, "" = root) and its module path. */
export interface GoModule {
    dir: string;
    modulePath: string;
}

export interface GraphOptions {
    navigationOnly?: boolean;
    goModules?: GoModule[];
    rustCrates?: RustCrate[];
}

export interface RepoMap {
    version: string;
    generatedAt: string;
    totalFiles: number;
    totalLines: number;
    entries: RepoMapEntry[];
    graph?: DependencyGraph;
}

/** Cache format version. Bump when CachedRepoMap structure changes. */
const CACHE_FORMAT_VERSION = 6; // Shared project filter and Rust module edges.

export interface CachedRepoMap {
    formatVersion?: number;
    digest: string;
    map: RepoMap;
    text: string;
    graph?: DependencyGraphData;
}

export interface DependencyGraph {
    /** Files that import this file (reverse edges). */
    importedBy: Map<string, Set<string>>;
    /** Number of files importing each file. */
    inDegree: Map<string, number>;
    /** Tier classification by in-degree percentile. */
    tiers: Map<string, "core" | "logic" | "leaf">;
    clusters?: Map<string, "cluster_a" | "cluster_b" | "bridge" | "orphan">;
    v2Score?: Map<string, number>;
    fiedler?: number;
}

/** JSON-serializable form of DependencyGraph for caching. */
interface DependencyGraphData {
    importedBy: Record<string, string[]>;
    inDegree: Record<string, number>;
    tiers: Record<string, "core" | "logic" | "leaf">;
    clusters?: Record<string, "cluster_a" | "cluster_b" | "bridge" | "orphan">;
    v2Score?: Record<string, number>;
    fiedler?: number;
}

// ─── Constants ──────────────────────────────────────────────────────

const STRIP_MODIFIER = /^(?:export|default|declare|abstract|public|private|protected|readonly|pub(?:\s*\([^)]*\))?|unsafe|safe|async|extern(?:\s+(?:r#*"[^"]*"#*|"[^"]*"))?|static(?:\s+mut)?(?=\s+[A-Za-z_$])|const(?=\s+(?:unsafe\s+|extern(?:\s+"[^"]*")?\s+)*fn\s+[A-Za-z_]))\s+/;
const STRIP_DECL_KIND = /^(?:(?:function\*?|class|interface|type|enum|const|let|var|def|func|fn|struct|union|trait|mod|impl(?:\s*<[^>]*>)?)\s+|macro_rules!\s*)/;
const RUST_DECL_START = /^(?:\s*(?:\/\/[^\n]*\n|\/\*[\s\S]*?\*\/|#\[[\s\S]*?\]\s*)*)(?:pub(?:\s*\([^)]*\))?\s+)?(?:default\s+)?(?:unsafe\s+|safe\s+)?(?:async\s+)?(?:const\s+)?(?:extern(?:\s+(?:r#*"[^"]*"#*|"[^"]*"))?\s+)?(?:fn|struct|enum\s+[A-Za-z_]\w*\s*<'|union|trait|impl|mod|static|type\s+[A-Za-z_]\w*\s*<'|macro_rules!)\b/;
const RUST_PUB_ENUM_OR_TYPE = /^(?:\s*(?:\/\/[^\n]*\n|\/\*[\s\S]*?\*\/|#\[[\s\S]*?\]\s*)*)pub(?:\s*\([^)]*\))?\s+(?:enum|type|const)\b/;

/** Byte-identical comparator - same result on every OS (no ICU dependency). */
const stableCompare = (a: string, b: string): number =>
    a < b ? -1 : a > b ? 1 : 0;

// ─── Extraction Helpers ─────────────────────────────────────────────

/** Extract signature from raw AST code (everything before opening `{` or `:` for Python). */
export function extractSignature(rawCode: string, isRustHint?: boolean): string {
    const lines = rawCode.split("\n");
    const isRust = isRustHint ?? (RUST_DECL_START.test(rawCode) || RUST_PUB_ENUM_OR_TYPE.test(rawCode));

    let parenDepth = 0;
    let angleDepth = 0;
    let braceDepthInTemplate = 0;
    let inString: string | null = null;
    let inTemplateExpr = false;
    let topLevelAssignmentSeen = false;

    for (let i = 0; i < rawCode.length; i++) {
        const ch = rawCode[i];

        // Track string state - skip everything inside strings
        if (inString) {
            if (ch === "\\" && i + 1 < rawCode.length) {
                i++; // Skip escaped character
            } else if (inString === '`' && ch === '$' && i + 1 < rawCode.length && rawCode[i + 1] === '{') {
                // Enter template expression ${...}
                inTemplateExpr = true;
                braceDepthInTemplate = 1;
                inString = null;
                i++; // skip the {
            } else if (ch === inString) {
                inString = null;
            }
            continue;
        }

        // Track closing of template expressions with proper brace nesting
        if (inTemplateExpr) {
            if (ch === '{') {
                braceDepthInTemplate++;
            } else if (ch === '}') {
                braceDepthInTemplate--;
                if (braceDepthInTemplate === 0) {
                    inTemplateExpr = false;
                    inString = '`'; // Re-enter template literal
                }
            }
            // Track strings inside template expressions too
            if (ch === '"' || ch === "'" || ch === '`') {
                inString = ch;
            }
            continue;
        }

        if (isRust && (ch === "r" || ch === "b" || ch === "c")) {
            const rawEnd = rustRawStringClose(rawCode, i);
            if (rawEnd >= 0) {
                i = rawEnd;
                continue;
            }
        }

        if (isRust && ch === "'") {
            const charEnd = rustCharLiteralClose(rawCode, i);
            if (charEnd >= 0) i = charEnd;
            continue;
        }

        // Detect string start
        if (ch === '"' || ch === "'" || (!isRust && ch === '`')) {
            inString = ch;
            continue;
        }

        if (ch === "(") parenDepth++;
        else if (ch === ")") parenDepth = Math.max(0, parenDepth - 1);
        else if (ch === "<") angleDepth++;
        else if (ch === ">" && !(i > 0 && (rawCode[i - 1] === "=" || rawCode[i - 1] === "-"))) angleDepth = Math.max(0, angleDepth - 1);
        else if (ch === "=" && i + 1 < rawCode.length && rawCode[i + 1] === ">" &&
                 parenDepth === 0 && angleDepth === 0 && topLevelAssignmentSeen) {
            return rawCode.slice(0, i + 2).trim();
        } else if (ch === "=" && parenDepth === 0 && angleDepth === 0) {
            topLevelAssignmentSeen = true;
        }
        else if (ch === "{" && parenDepth === 0 && angleDepth === 0) {
            return rawCode.slice(0, i).trim();
        }
        // A-02: Python colon - only match at depth 0 (skip colons inside type hints)
        else if (ch === ":" && parenDepth === 0 && angleDepth === 0) {
            if (/^(?:async\s+)?def\s|^class\s/.test(rawCode)) {
                return rawCode.slice(0, i).trim();
            }
        }
    }

    return lines[0].trim();
}

/** Strip keyword prefixes from a signature, leaving just name + params + return type. */
export function cleanSignature(rawSig: string): string {
    let sig = rawSig.trim();
    let prev = "";
    while (prev !== sig) {
        prev = sig;
        sig = sig.replace(STRIP_MODIFIER, "");
    }
    return sig.replace(STRIP_DECL_KIND, "").trim();
}

/** Extract exported symbol names from file content using regex. */
export function extractExports(content: string, ext: string): string[] {
    if (ext === ".rs") return rustModuleFacts(content).exports;
    const exports = new Set<string>();

    if ([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts"].includes(ext)) {
        // export function/class/interface/type/enum/const name
        const declRe = /export\s+(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:function|class|interface|type|enum|const|let|var)\s+(\w+)/g;
        let m: RegExpExecArray | null;
        while ((m = declRe.exec(content)) !== null) {
            exports.add(m[1]);
        }
        // export { name1, name2 }
        const namedRe = /export\s*\{([^}]+)\}/g;
        while ((m = namedRe.exec(content)) !== null) {
            for (const name of m[1].split(",")) {
                const names = name.trim().split(/\s+as\s+/), clean = names[names.length - 1].trim();
                if (clean && /^\w+$/.test(clean)) exports.add(clean);
            }
        }
        // CommonJS: module.exports = ... or exports.foo = ...
        for (const cm of content.matchAll(/\b(?:module\.)?exports\.([A-Za-z_$][\w$]*)\s*=/g)) {
            if (cm[1] !== "exports") exports.add(cm[1]);
        }
        for (const obj of content.matchAll(/\bmodule\.exports\s*=\s*\{([^}]+)\}/g)) {
            for (const prop of obj[1].split(",")) {
                const key = prop.trim().split(/\s*:/)[0]?.trim();
                if (key && /^[A-Za-z_$][\w$]*$/.test(key)) exports.add(key);
            }
        }
        if (exports.size === 0 && /\bmodule\.exports\s*=/.test(content)) {
            exports.add("default");
        }
    } else if (ext === ".css") {
        const cleanCss = content.replace(/\/\*[\s\S]*?\*\//g, "").trim();
        if (cleanCss.includes("{")) {
            const firstSel = cleanCss.split("{")[0]?.trim().slice(0, 40);
            exports.add(firstSel || "styles");
        }
    } else if (ext === ".py" || ext === ".pyi") {
        // Python: top-level def/class, `type Name = ...`, and typed module declarations (`Name: TypeAlias = ...`, `X: Final[int]`)
        const pyRe = /^(?:(?:async\s+)?(?:def|class)|type)\s+([A-Za-z]\w*)|^([A-Za-z]\w*)\s*:/gm;
        let m: RegExpExecArray | null;
        while ((m = pyRe.exec(content)) !== null) {
            const sym = m[1] ?? m[2];
            if (sym && !sym.startsWith("_")) exports.add(sym);
        }
    } else if (ext === ".go") {
        // Go: capitalized names are exported
        const goRe = /^(?:func|type)\s+(?:\([^)]*\)\s+)?([A-Z]\w*)/gm;
        let m: RegExpExecArray | null;
        while ((m = goRe.exec(content)) !== null) {
            exports.add(m[1]);
        }
    }

    return [...exports].sort(stableCompare);
}

/** Extract import module names from file content. */
export function extractImports(content: string, ext: string): string[] {
    if (ext === ".rs") return rustModuleFacts(content).imports;
    const imports = new Set<string>();

    if ([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts"].includes(ext)) {
        const fromRe = /from\s+["']([^"']+)["']/g;
        let m: RegExpExecArray | null;
        while ((m = fromRe.exec(content)) !== null) {
            imports.add(m[1]);
        }
        const reqRe = /require\(["']([^"']+)["']\)/g;
        while ((m = reqRe.exec(content)) !== null) {
            imports.add(m[1]);
        }
        const dynRe = /import\s*\(\s*["']([^"']+)["']\s*\)/g;
        while ((m = dynRe.exec(content)) !== null) imports.add(m[1]);
        const sideRe = /^\s*import\s+["']([^"']+)["']/gm;
        while ((m = sideRe.exec(content)) !== null) imports.add(m[1]);
    } else if (ext === ".py" || ext === ".pyi") {
        const pyFromRe = /^from\s+(\S+)\s+import/gm;
        let m: RegExpExecArray | null;
        while ((m = pyFromRe.exec(content)) !== null) {
            imports.add(m[1]);
        }
        const pyImportRe = /^import\s+(\S+)/gm;
        while ((m = pyImportRe.exec(content)) !== null) {
            imports.add(m[1]);
        }
    } else if (ext === ".go") {
        const importBlocks = content.match(/import\s*\([\s\S]*?\)|import\s+"[^"]+"/g);
        if (importBlocks) {
            const goRe = /"([^"]+)"/g;
            for (const block of importBlocks) {
                let m: RegExpExecArray | null;
                while ((m = goRe.exec(block)) !== null) {
                    imports.add(m[1]);
                }
            }
        }
    } else if (ext === ".html" || ext === ".htm" || ext === ".css") {
        for (const spec of extractWebImports(content, ext)) imports.add(spec);
    }

    return [...imports].sort(stableCompare);
}

/**
 * Python import candidates that `extractImports` does not produce (it feeds the
 * rendered map and stays as it is): `from X import a, b` → "X.a", "X.b" (a
 * submodule is imported this way as often as a name), imports nested in a
 * function or class, and every module of `import a, b`.
 */
export function extractPythonGraphImports(content: string): string[] {
    const out = new Set<string>();
    const fromRe = /^[ \t]*from[ \t]+(\.*[\w.]*)[ \t]+import[ \t]+(?:\(([^)]*)\)|([^\n#]*))/gm;
    let m: RegExpExecArray | null;
    while ((m = fromRe.exec(content)) !== null) {
        const mod = m[1];
        if (!mod) continue;
        out.add(mod);
        for (const raw of (m[2] ?? m[3] ?? "").split(",")) {
            const name = raw.replace(/#.*$/gm, "").trim().split(/\s+as\s+/)[0].trim();
            if (/^\w+$/.test(name)) out.add(mod.endsWith(".") ? mod + name : `${mod}.${name}`);
        }
    }
    const importRe = /^[ \t]*import[ \t]+([^\n#]+)/gm;
    while ((m = importRe.exec(content)) !== null) {
        for (const raw of m[1].split(",")) {
            const name = raw.trim().split(/\s+as\s+/)[0].trim();
            if (/^[\w.]+$/.test(name)) out.add(name);
        }
    }
    return [...out].sort(stableCompare);
}

/** go.mod files above the project's Go sources (a Go import is module path + directory). */
export function findGoModules(projectRoot: string, relFiles: string[]): GoModule[] {
    const dirs = new Set<string>();
    for (const f of relFiles) {
        if (!f.endsWith(".go")) continue;
        let d = path.posix.dirname(f.replace(/\\/g, "/"));
        while (!dirs.has(d)) {
            dirs.add(d);
            if (d === ".") break;
            d = path.posix.dirname(d);
        }
    }
    const modules: GoModule[] = [];
    for (const d of [...dirs].sort(stableCompare)) {
        try {
            const text = fs.readFileSync(path.join(projectRoot, d, "go.mod"), "utf8");
            const m = /^[ \t]*module[ \t]+(\S+)/m.exec(text);
            if (m) modules.push({ dir: d === "." ? "" : d, modulePath: m[1].replace(/^"|"$/g, "") });
        } catch { /* no go.mod in this directory */ }
    }
    return modules;
}

/** Shorten an import path for display: strip leading ./ and trailing .js/.ts */
function shortenImport(imp: string): string {
    return imp.replace(/^\.\//, "").replace(/\.js$|\.ts$/, "");
}

// ─── Directory Walking ──────────────────────────────────────────────

type MapConfig = Pick<EngineConfig, "ignorePaths" | "extensions">;
interface MapFile { file: string; stat: fs.Stats }

async function walkFiles(root: string, config: MapConfig): Promise<MapFile[]> {
    const files: MapFile[] = [];
    const extensions = config.extensions ?? DEFAULT_EXTENSIONS;
    const accept = (file: string) => extensions.includes(path.extname(file).toLowerCase());
    for await (const file of walkProjectFiles(root, new ProjectFilter(root, config.ignorePaths), { accept })) {
        const st = fs.lstatSync(file, { throwIfNoEntry: false });
        if (st?.isFile() && shouldProcess(file, st.size).process) files.push({ file, stat: st });
    }
    return files.sort((a, b) => stableCompare(a.file, b.file));
}

// ─── PageRank ───────────────────────────────────────────────────────

/**
 * PageRank via Power Iteration on a Markov Chain.
 * PR(A) = (1-d)/N + d * Σ (PR(Ti) / OutDegree(Ti))
 * Convergence for 5,000 files: < 8ms (20 iterations).
 *
 * @param files All file paths in the project
 * @param importedBy Reverse dependency map: file → set of files that import it
 * @returns Map of file → normalized PageRank score (0 to 1)
 */
export function computePageRank(
    files: string[],
    importedBy: Map<string, Set<string>>,
): Map<string, number> {
    const steps = pageRankSteps(files, importedBy);
    let result = steps.next();
    while (!result.done) result = steps.next();
    return result.value;
}

function* pageRankSteps(
    files: string[], importedBy: Map<string, Set<string>>,
): Generator<void, Map<string, number>, void> {
    const N = files.length;
    let pr = new Map<string, number>();
    if (N === 0) return pr;

    const d = 0.85; // Standard damping factor
    const outDegree = new Map<string, number>();

    // Initialize uniform distribution
    for (const f of files) {
        pr.set(f, 1 / N);
        outDegree.set(f, 0);
    }

    // Compute out-degree (how many things each file imports)
    for (const consumers of importedBy.values()) {
        for (const consumer of consumers) {
            outDegree.set(consumer, (outDegree.get(consumer) || 0) + 1);
        }
    }

    // Power iteration (20 cycles is sufficient for convergence)
    for (let iter = 0; iter < 20; iter++) {
        const nextPr = new Map<string, number>();

        // Sink nodes: files that don't import anything (rank leaks without redistribution)
        let sinkSum = 0;
        for (const f of files) {
            if (outDegree.get(f) === 0) sinkSum += pr.get(f) ?? 0;
        }

        for (const target of files) {
            let rankSum = 0;
            const consumers = importedBy.get(target);
            if (consumers) {
                for (const consumer of consumers) {
                    rankSum += (pr.get(consumer) ?? 0) / (outDegree.get(consumer) || 1);
                }
            }
            nextPr.set(target, ((1 - d) / N) + d * (rankSum + sinkSum / N));
        }
        pr = nextPr;
        if (N > 1000) yield;
    }

    // Normalize to 0-1 range for percentile calculation
    let maxPr = 0;
    for (const rank of pr.values()) {
        if (rank > maxPr) maxPr = rank;
    }
    if (maxPr > 0) {
        for (const [file, rank] of pr.entries()) {
            pr.set(file, rank / maxPr);
        }
    }

    return pr;
}

// ─── Dependency Graph ───────────────────────────────────────────────

/**
 * Build a fast-lookup index for resolving imports to file paths in O(1).
 * Maps extensionless, with-extension, src/-stripped, and index-collapsed variants.
 */
/**
 * Build a fast-lookup index for resolving imports to file paths in O(1).
 * Maps extensionless, with-extension, src/-stripped, index-collapsed variants,
 * AND Monorepo Workspaces.
 */
export function buildFastLookup(allFiles: string[]): Map<string, string> {
    const lookup = new Map<string, string>();
    for (const file of allFiles) {
        const normalized = file.replace(/\\/g, "/");
        // A .pyi stub resolves an import only when no .py module of that name exists.
        const isStub = normalized.endsWith(".pyi");
        const setAlias = (key: string): void => {
            if (!isStub || !lookup.has(key)) lookup.set(key, normalized);
        };
        const noExt = normalized.replace(/\.[^/.]+$/, "");
        setAlias(noExt);
        lookup.set(normalized, normalized);
        if (noExt.startsWith("src/")) {
            setAlias(noExt.slice(4));
        }
        if (noExt.endsWith("/index")) {
            const dir = noExt.slice(0, -6);
            setAlias(dir);
            if (dir.startsWith("src/")) {
                setAlias(dir.slice(4));
            }
        }
        // Python package: `import pkg` / `from pkg import x` reads pkg/__init__.py
        // (a module file pkg.py, if both exist, keeps the key).
        if (noExt.endsWith("/__init__")) {
            const dir = noExt.slice(0, -9);
            if (!lookup.has(dir)) lookup.set(dir, normalized);
            if (dir.startsWith("src/") && !lookup.has(dir.slice(4))) lookup.set(dir.slice(4), normalized);
        }
        const match = noExt.match(/^(?:packages|workspaces|libs|apps)\/([^/]+)\/(?:src\/|lib\/)?(.*)$/);
        if (match) {
            const pkgName = match[1];
            const internalPath = match[2];
            const aliasKey = internalPath ? `${pkgName}/${internalPath}` : pkgName;
            setAlias(aliasKey);
            if (internalPath.endsWith("/index")) {
                const dirAlias = internalPath.slice(0, -6);
                setAlias(dirAlias ? `${pkgName}/${dirAlias}` : pkgName);
            }
        }
    }
    return lookup;
}
/**
 * Resolve an import string to an actual project file path.
 * Returns null for external dependencies.
 */
export function resolveImportFast(
    importStr: string,
    currentFile: string,
    lookup: Map<string, string>,
): string | null {
    // Python relative import: ".mod", "..pkg.mod", "." — dots then a dotted name,
    // never a "/". It used to be joined as a path ("pkg/.mod") and never resolved.
    if ((currentFile.endsWith(".py") || currentFile.endsWith(".pyi")) && /^\.+[\w.]*$/.test(importStr)) {
        const rest = importStr.replace(/^\.+/, "");
        const dots = importStr.length - rest.length;
        let dir = path.posix.dirname(currentFile.replace(/\\/g, "/"));
        for (let i = 1; i < dots; i++) dir = path.posix.dirname(dir);
        const joined = path.posix.join(dir, rest.split(".").filter(Boolean).join("/"));
        const key = joined === "." ? "" : joined;
        return lookup.get(key) ?? lookup.get(key ? `${key}/__init__` : "__init__") ?? null;
    }
    if (!importStr.startsWith(".") && !importStr.startsWith("/") && !importStr.startsWith("@/")) {
        let resolved = lookup.get(importStr);
        if (resolved) return resolved;
        if (importStr.startsWith("@")) {
            const parts = importStr.split("/");
            if (parts.length > 1) {
                const withoutOrg = parts.slice(1).join("/");
                resolved = lookup.get(withoutOrg);
                if (resolved) return resolved;
            }
        }
        // Python dot-notation: "app.core.auth" → "app/core/auth"
        if (importStr.includes(".") && !importStr.includes("/")) {
            const asPath = importStr.replace(/\./g, "/");
            const resolved = lookup.get(asPath);
            if (resolved) return resolved;
            // Try without top-level package: "app.core.auth" → "core/auth"
            const parts = asPath.split("/");
            for (let i = 1; i < parts.length; i++) {
                const sub = parts.slice(i).join("/");
                const r = lookup.get(sub);
                if (r) return r;
            }
        }
        // Go package resolution: "github.com/org/project/utils" → match by suffix
        if (importStr.includes("/") && !importStr.startsWith(".")) {
            const segments = importStr.split("/");
            // Try progressively shorter suffixes: utils, project/utils, org/project/utils
            // Longest suffix first — "org/project/utils" before "utils".
            // Prevents local folder collision with Go module paths.
            for (let i = 0; i < segments.length; i++) {
                const suffix = segments.slice(i).join("/");
                const resolved = lookup.get(suffix);
                if (resolved) return resolved;
            }
        }
        return null;
    }
    let target = importStr.replace(/^@\//, "src/");
    if (target.startsWith("/")) {
        target = target.slice(1);
    } else if (target.startsWith(".")) {
        target = path.posix.join(
            path.posix.dirname(currentFile.replace(/\\/g, "/")),
            target,
        );
    }
    target = target.replace(/^\.\//, "");
    const exactMatch = lookup.get(target);
    if (exactMatch) return exactMatch;
    const stripped = target.replace(/\.(?:[cm]?[jt]sx?)$/i, "");
    return lookup.get(stripped) || null;
}
/**
 * Go: resolve an import path to the files of the package it names.
 *
 * The file-suffix lookup used for other languages never matched a Go import
 * (it names a directory), so no Go file had importers: blast radius was empty
 * and an edit that broke another package was never checked against it.
 * With a go.mod the path is module path + directory; without one, the longest
 * directory suffix. Test files are not importable.
 */
function goImportResolver(allFiles: string[], goModules: GoModule[]): (importPath: string) => string[] {
    const byDir = new Map<string, string[]>();
    for (const f of allFiles) {
        if (!f.endsWith(".go") || f.endsWith("_test.go")) continue;
        const dir = path.posix.dirname(f);
        const list = byDir.get(dir);
        if (list) list.push(f); else byDir.set(dir, [f]);
    }
    const modules = [...goModules].sort((a, b) => b.modulePath.length - a.modulePath.length);
    const none: string[] = [];

    return (importPath: string): string[] => {
        if (byDir.size === 0) return none;
        for (const mod of modules) {
            if (importPath !== mod.modulePath && !importPath.startsWith(mod.modulePath + "/")) continue;
            const rel = importPath.slice(mod.modulePath.length + 1);
            return byDir.get(path.posix.join(mod.dir || ".", rel)) ?? none;
        }
        if (modules.length > 0) return none; // standard library or another module
        const segments = importPath.split("/");
        for (let i = 0; i < segments.length; i++) {
            const files = byDir.get(segments.slice(i).join("/"));
            if (files) return files;
        }
        return none;
    };
}

/**
 * Python: resolve an absolute import whose root is a SUBDIRECTORY of the
 * project ("app.core.auth" for backend/app/core/auth.py). resolveImportFast
 * only strips leading components of the import; this strips them from the
 * file path. Among several candidates the one nearest to the importer wins.
 */
function pythonSuffixResolver(allFiles: string[]): (importStr: string, importer: string) => string[] {
    let bySuffix: Map<string, string[]> | null = null;
    const build = (): Map<string, string[]> => {
        const map = new Map<string, string[]>();
        const all = new Set(allFiles);
        for (const f of allFiles) {
            // A stub stands in only for a module that has no .py beside it.
            if (!f.endsWith(".py") && !(f.endsWith(".pyi") && !all.has(f.slice(0, -1)))) continue;
            const noExt = f.replace(/\.pyi?$/, "");
            const segments = (noExt.endsWith("/__init__") ? noExt.slice(0, -9) : noExt).split("/");
            for (let i = 0; i < segments.length; i++) {
                const key = segments.slice(i).join("/");
                if (key === "__init__") continue;
                const list = map.get(key);
                if (list) list.push(f); else map.set(key, [f]);
            }
        }
        return map;
    };
    const sharedPrefix = (a: string, b: string): number => {
        const as = a.split("/"), bs = b.split("/");
        let n = 0;
        while (n < as.length - 1 && n < bs.length - 1 && as[n] === bs[n]) n++;
        return n;
    };

    return (importStr: string, importer: string): string[] => {
        if (importStr.startsWith(".") || !/^[\w.]+$/.test(importStr)) return [];
        bySuffix ??= build();
        const asPath = importStr.replace(/\./g, "/");
        const candidates = bySuffix.get(asPath);
        if (!candidates || candidates.length === 0) return [];
        if (candidates.length === 1) return candidates;

        const importerDir = path.posix.dirname(importer.replace(/\\/g, "/"));
        const siblingPrefix = importerDir === "." ? "" : `${importerDir}/`;
        // 1. Same-directory sibling (`pkg/main.py` -> `pkg/shared.py`) wins unambiguously.
        const siblings = candidates.filter(c => {
            const noExt = c.replace(/\.pyi?$/, "");
            const mod = noExt.endsWith("/__init__") ? noExt.slice(0, -9) : noExt;
            return mod === `${siblingPrefix}${asPath}`;
        });
        if (siblings.length > 0) return siblings;

        // 2. Otherwise keep every candidate tied for the longest shared directory prefix
        //    (up to 8 so homonymous modules across sibling services are never silently missed).
        let bestShared = -1;
        for (const c of candidates) {
            const s = sharedPrefix(c, importer);
            if (s > bestShared) bestShared = s;
        }
        if (bestShared === 0) {
            const exactRoot = candidates.filter(c => {
                const noExt = c.replace(/\.pyi?$/, "");
                const mod = noExt.endsWith("/__init__") ? noExt.slice(0, -9) : noExt;
                return mod === asPath;
            });
            if (exactRoot.length > 0) return exactRoot;
        }
        return candidates.filter(c => sharedPrefix(c, importer) === bestShared).slice(0, 8);
    };
}

/**
 * Build a dependency graph from repo map entries.
 * Computes in-degree (how many files import each file) and classifies by percentile.
 */
export async function buildDependencyGraph(
    entries: RepoMapEntry[],
    allFiles: string[],
    options: GraphOptions = {},
): Promise<DependencyGraph> {
    const importedBy = new Map<string, Set<string>>();
    const inDegree = new Map<string, number>();

    // Initialize all files with 0
    for (const file of allFiles) {
        inDegree.set(file, 0);
        importedBy.set(file, new Set());
    }

    const addEdge = (target: string, importer: string): void => {
        if (target === importer) return;
        const consumers = importedBy.get(target) || new Set();
        if (consumers.has(importer)) return; // one edge per (importer, target)
        consumers.add(importer);
        importedBy.set(target, consumers);
        inDegree.set(target, (inDegree.get(target) || 0) + 1);
    };

    await resolveGraphImports(entries, allFiles, options, addEdge);
    return rankGraph(allFiles, importedBy, inDegree, options);
}

async function resolveGraphImports(
    entries: RepoMapEntry[], allFiles: string[], options: GraphOptions,
    addEdge: (target: string, importer: string) => void,
): Promise<void> {
    const isPyPath = (f: string): boolean => f.endsWith(".py") || f.endsWith(".pyi");
    const pyFiles = entries.some(e => isPyPath(e.filePath)) ? allFiles.filter(isPyPath) : [];
    const needsAliases = entries.some(e => !isPyPath(e.filePath) && !e.filePath.endsWith(".go") && !e.filePath.endsWith(".rs"));
    const lookup = buildFastLookup(needsAliases ? allFiles.filter(f => !isPyPath(f) && !f.endsWith(".rs")) : []);
    const pyLookup = buildFastLookup(pyFiles);
    const resolveGo = goImportResolver(allFiles, options.goModules ?? []);
    const resolvePython = pythonSuffixResolver(pyFiles);
    const resolveRust = rustImportResolver(allFiles.filter(f => f.endsWith(".rs")), options.rustCrates ?? [],
        entries.filter(e => e.filePath.endsWith(".rs")));

    // Build reverse graph
    let resolvedFiles = 0;
    for (const entry of entries) {
        if (++resolvedFiles % 100 === 0) await yieldToIO();
        if (entry.filePath.endsWith(".rs")) {
            for (const imp of entry.imports) {
                const target = resolveRust(entry.filePath, imp);
                if (target) addEdge(target, entry.filePath);
            }
            continue;
        }
        if (entry.filePath.endsWith(".go")) {
            // A Go import names a PACKAGE: every file of that directory is a target.
            for (const imp of entry.imports) {
                for (const target of resolveGo(imp)) addEdge(target, entry.filePath);
            }
            continue;
        }
        const isPython = isPyPath(entry.filePath);
        if (isPython) {
            const imports = entry.graphImports
                ? [...new Set([...entry.imports, ...entry.graphImports])]
                : entry.imports;
            for (const imp of imports) {
                if (imp.startsWith(".")) {
                    const relTarget = resolveImportFast(imp, entry.filePath, pyLookup);
                    if (relTarget) addEdge(relTarget, entry.filePath);
                    continue;
                }
                const targets = resolvePython(imp, entry.filePath);
                if (targets.length > 0) {
                    for (const t of targets) addEdge(t, entry.filePath);
                } else {
                    const fallback = resolveImportFast(imp, entry.filePath, pyLookup);
                    if (fallback) addEdge(fallback, entry.filePath);
                }
            }
            continue;
        }
        for (const imp of entry.imports) {
            const resolved = resolveImportFast(imp, entry.filePath, lookup);
            if (resolved) addEdge(resolved, entry.filePath);
        }
    }

}

async function rankGraph(
    allFiles: string[], importedBy: Map<string, Set<string>>, inDegree: Map<string, number>, options: GraphOptions,
): Promise<DependencyGraph> {
    // PageRank classification (recursive importance, not naive inDegree)
    const steps = pageRankSteps(allFiles, importedBy);
    let iteration = steps.next();
    while (!iteration.done) {
        await yieldToIO();
        iteration = steps.next();
    }
    const prScores = iteration.value;
    const prScoresArray = Array.from(prScores.values()).sort((a, b) => a - b);

    // B.3 Fix: Symmetric Ecosystem Percentile.
    // Scale percentile logarithmically with repo size so core tier
    // represents comparable architectural importance across scales.
    // Formula from chronos-miner v15.4 empirical calibration.
    const safe_N = Math.max(10, allFiles.length);
    const scale_factor = Math.log10(safe_N / 300.0);
    const target_core = Math.max(0.85, Math.min(0.995, 0.91 + 0.05 * scale_factor));
    const target_logic = Math.max(0.50, Math.min(0.80, 0.60 + 0.10 * scale_factor));

    const p85 = prScoresArray[Math.floor(allFiles.length * target_core)] || 0;
    const p50 = prScoresArray[Math.floor(allFiles.length * target_logic)] || 0;

    const tiers = new Map<string, "core" | "logic" | "leaf">();
    for (const [file, score] of prScores.entries()) {
        // Only CORE/LOGIC if someone actually imports it (prevents orphan anomalies)
        if (score >= p85 && (inDegree.get(file) || 0) > 0) tiers.set(file, "core");
        else if (score >= p50 && (inDegree.get(file) || 0) > 0) tiers.set(file, "logic");
        else tiers.set(file, "leaf");
    }

    // Navigation needs edges and tiers only, at any size: the spectral solve is CPU-bound.
    if (options.navigationOnly) return { importedBy, inDegree, tiers };
    return withSpectralTopology({ importedBy, inDegree, tiers }, allFiles);
}

/** Past this many files an edit's Bridge Guard does not solve the spectral topology. */
export const BRIDGE_GUARD_MAX_FILES = 3000;

/**
 * The graph with its spectral topology (clusters, v2 scores, Fiedler value), computed only
 * where it is read: the edit Bridge Guard and `map`. `allFiles` orders the nodes as
 * buildDependencyGraph does; a graph's tiers hold every file in that order.
 */
export async function withSpectralTopology(
    graph: DependencyGraph, allFiles: readonly string[] = [...graph.tiers.keys()],
): Promise<DependencyGraph> {
    const { importedBy, inDegree } = graph;
    // ─── MACRO-TOPOLOGY SPECTRAL CLUSTERING (Combinatorial Laplacian) ───
    // Large explicit maps run it under the spectral kernel's own size guard.
    const clusters = new Map<string, "cluster_a" | "cluster_b" | "bridge" | "orphan">();
    const v2Score = new Map<string, number>();
    let fiedler = 0;

    const nodeIndex = new Map<string, number>();
    allFiles.forEach((f, i) => nodeIndex.set(f, i));
    const sparseEdges: import("./kernel/spectral-topology.js").SparseEdge[] = [];

    for (const [target, consumers] of importedBy.entries()) {
        const v = nodeIndex.get(target);
        if (v === undefined) continue;
        for (const consumer of consumers) {
            const u = nodeIndex.get(consumer);
            if (u !== undefined && u !== v) {
                sparseEdges.push({ u, v, weight: 1.0 });
            }
        }
    }

    if (allFiles.length > 2 && sparseEdges.length > 0) {
        try {
            const { SpectralMath } = await import("./kernel/spectral-topology.js");

            // normalized=false: Combinatorial Laplacian.
            // Prevents D^{-1/2} from crushing hub v₂ components into false bridges.
            const spectral = SpectralMath.analyzeTopology(allFiles.length, sparseEdges, false);
            fiedler = spectral.fiedler ?? 0;

            if (spectral.v2 && spectral.lambda3 !== undefined && spectral.v3) {
                // σ(v₂): mean ≈ 0 by Gram-Schmidt deflation
                let sumSq = 0;
                for (let i = 0; i < allFiles.length; i++) {
                    sumSq += spectral.v2[i] * spectral.v2[i];
                }
                const sigma = Math.sqrt(sumSq / allFiles.length);

                // γ = λ₃/λ₂: spectral gap ratio (bipartition confidence).
                // The discriminated union on analyzeTopology guarantees that
                // narrowing on `spectral.v2` (line 538 above) gives us
                // `lambda3: number` — no more `!== undefined` paranoia.
                // We still trap NaN explicitly: power iteration on hub-heavy
                // graphs can overflow (c·v - L·v → Infinity - Infinity → NaN),
                // and `NaN > 1e-9` is `false` AND `NaN <= 1e-9` is `false`,
                // so the previous fallback silently degraded to gamma=1.0
                // (a fictitious "λ₃ = λ₂") and produced phantom bridges.
                // Fail-closed: NaN or near-zero fiedler → γ=∞ → 0 bridges.
                const gamma = (Number.isNaN(spectral.fiedler) || spectral.fiedler <= 1e-9)
                    ? Infinity
                    : (spectral.lambda3 / spectral.fiedler);

                // ε = σ/γ with hard bounds [0.01, 0.15]
                const bridgeThreshold = gamma === Infinity
                    ? 0
                    : Math.max(0.01, Math.min(0.15, sigma / gamma));

                for (let i = 0; i < allFiles.length; i++) {
                    const file = allFiles[i];
                    const val = spectral.v2[i];
                    v2Score.set(file, val);
                    const inDeg = inDegree.get(file) || 0;
                    const fanOut = importedBy.get(file)?.size || 0;

                    if (inDeg === 0 && fanOut === 0) {
                        clusters.set(file, "orphan");
                    } else if (Math.abs(val) < bridgeThreshold && (inDeg > 0 || fanOut > 0)) {
                        clusters.set(file, "bridge");
                    } else if (val > 0) {
                        clusters.set(file, "cluster_a");
                    } else {
                        clusters.set(file, "cluster_b");
                    }
                }
            }
        } catch { /* Kernel no activo, fallback silencioso */ }
    }

    if (clusters.size === 0) {
        for (const file of allFiles) {
            clusters.set(file, "orphan");
            v2Score.set(file, 0);
        }
    }

    return { ...graph, clusters, v2Score, fiedler };
}

/** Serialize DependencyGraph to JSON-safe format. */
function serializeGraph(graph: DependencyGraph): DependencyGraphData {
    const importedBy: Record<string, string[]> = {};
    for (const [k, v] of graph.importedBy) {
        if (v.size > 0) importedBy[k] = [...v];
    }
    const inDegree: Record<string, number> = {};
    for (const [k, v] of graph.inDegree) {
        if (v > 0) inDegree[k] = v;
    }
    const tiers: Record<string, "core" | "logic" | "leaf"> = {};
    for (const [k, v] of graph.tiers) {
        tiers[k] = v;
    }

    let clusters: Record<string, "cluster_a" | "cluster_b" | "bridge" | "orphan"> | undefined;
    if (graph.clusters) {
        clusters = {};
        for (const [k, v] of graph.clusters) clusters[k] = v;
    }

    let v2Score: Record<string, number> | undefined;
    if (graph.v2Score) {
        v2Score = {};
        for (const [k, v] of graph.v2Score) v2Score[k] = v;
    }

    return { importedBy, inDegree, tiers, clusters, v2Score, fiedler: graph.fiedler };
}

type Is<T extends Json> = (value: Json | undefined) => value is T;
const isText: Is<string> = value => typeof value === "string";
const isNumber: Is<number> = value => typeof value === "number";
const isList: Is<Json[]> = value => Array.isArray(value);
const isTier: Is<"core" | "logic" | "leaf"> = value => value === "core" || value === "logic" || value === "leaf";
const isCluster: Is<"cluster_a" | "cluster_b" | "bridge" | "orphan"> = value =>
    value === "cluster_a" || value === "cluster_b" || value === "bridge" || value === "orphan";

/** What an object of the cache says of each file. */
function perFile<T extends Json>(value: Json | undefined, is: Is<T>): Map<string, T> {
    const found = new Map<string, T>();
    for (const [file, one] of Object.entries(isJsonObject(value) ? value : {})) if (is(one)) found.set(file, one);
    return found;
}

/** Deserialize DependencyGraphData back to DependencyGraph. */
function deserializeGraph(data: JsonObject): DependencyGraph {
    const importedBy = new Map<string, Set<string>>();
    for (const [file, users] of perFile(data.importedBy, isList)) importedBy.set(file, new Set(users.filter(isText)));
    return {
        importedBy,
        inDegree: perFile(data.inDegree, isNumber),
        tiers: perFile(data.tiers, isTier),
        clusters: data.clusters === undefined ? undefined : perFile(data.clusters, isCluster),
        v2Score: data.v2Score === undefined ? undefined : perFile(data.v2Score, isNumber),
        fiedler: isNumber(data.fiedler) ? data.fiedler : undefined,
    };
}

function cachedEntry(value: Json): RepoMapEntry | null {
    if (!isJsonObject(value)) return null;
    const { filePath, exports, signatures, imports, lineCount, purpose, graphImports } = value;
    if (!isText(filePath) || !isList(exports) || !isList(signatures) || !isList(imports) || !isNumber(lineCount)) return null;
    return {
        filePath, exports: exports.filter(isText), signatures: signatures.filter(isText), imports: imports.filter(isText), lineCount,
        ...(isText(purpose) ? { purpose } : {}), ...(isList(graphImports) ? { graphImports: graphImports.filter(isText) } : {}),
    };
}

/** The map and its text, from a cache signed on this machine; null when it is of other files or of another version of NREKI. */
function cachedRepoMap(cached: JsonObject, digest: string): { map: RepoMap; text: string } | null {
    const { map, text, graph } = cached;
    if (cached.digest !== digest || cached.formatVersion !== CACHE_FORMAT_VERSION || !isText(text) || !isJsonObject(map)) return null;
    const { version, generatedAt, totalFiles, totalLines } = map;
    if (!isText(version) || !isText(generatedAt) || !isNumber(totalFiles) || !isNumber(totalLines) || !isList(map.entries)) return null;
    const entries = map.entries.map(cachedEntry).filter(entry => entry !== null);
    if (entries.length !== map.entries.length) return null;
    return { map: { version, generatedAt, totalFiles, totalLines, entries, ...(isJsonObject(graph) ? { graph: deserializeGraph(graph) } : {}) }, text };
}

// ─── Repo Map Generation ────────────────────────────────────────────

export async function generateRepoMap(
    projectRoot: string, parser: ASTParser, config: MapConfig = {},
): Promise<RepoMap> {
    return collectRepoMap(projectRoot, await walkFiles(projectRoot, config), parser);
}

/** Extract just lexical imports for navigation; signatures are required only for map output. */
export async function generateDependencyGraph(projectRoot: string, config: MapConfig = {}): Promise<DependencyGraph> {
    return (await collectRepoMap(projectRoot, await walkFiles(projectRoot, config))).graph;
}

/** Re-resolve just the changed importers. Renames, additions and removals can
 * change aliases throughout the tree. Rust exports affect other importers, too.
 * In those cases, or with a sparse persisted map, do the normal full walk. */
export async function refreshDependencyGraph(
    projectRoot: string, config: MapConfig, prior: DependencyGraph, changed: ReadonlySet<string>,
): Promise<DependencyGraph> {
    const rebuild = () => generateDependencyGraph(projectRoot, config);
    if (prior.tiers.size !== prior.importedBy.size || prior.tiers.size !== prior.inDegree.size) return rebuild();
    const filter = new ProjectFilter(projectRoot, config.ignorePaths);
    const importers = new Set<string>();
    const edits: RepoMapEntry[] = [];
    for (const changedPath of changed) {
        const file = path.resolve(projectRoot, changedPath);
        const filePath = path.relative(projectRoot, file).replace(/\\/g, "/");
        const ext = path.extname(file).toLowerCase();
        if (!prior.inDegree.has(filePath) || ext === ".rs" || !filter.allowsPath(file, false)) return rebuild();
        const read = await readAdmittedSource(projectRoot, file);
        if (!("text" in read) || !shouldProcess(file, Buffer.byteLength(read.text)).process) return rebuild();
        const imports = extractImports(read.text, ext);
        const graphImports = ext === ".py" || ext === ".pyi"
            ? extractPythonGraphImports(read.text).filter(i => !imports.includes(i))
            : [];
        importers.add(filePath);
        edits.push({ filePath, exports: [], signatures: [], lineCount: 0, imports, graphImports });
    }

    const allFiles = [...prior.inDegree.keys()];
    const options = { navigationOnly: true, goModules: edits.some(e => e.filePath.endsWith(".go"))
        ? findGoModules(projectRoot, allFiles) : [] };
    const additions = new Map<string, Set<string>>();
    await resolveGraphImports(edits, allFiles, options, (target, importer) => {
        if (target === importer) return;
        const set = additions.get(target) ?? new Set<string>();
        set.add(importer);
        additions.set(target, set);
    });

    // Never mutate a graph that a concurrent navigation may still be reading.
    // Keep the original importer order to preserve PageRank ties and consumers.
    const delta = new Map<string, Set<string>>();
    for (const [target, old] of prior.importedBy) {
        const incoming = additions.get(target);
        if (!old.size && !incoming) continue;
        let next: Set<string> | undefined;
        for (const src of old) {
            if (importers.has(src) && !incoming?.has(src)) (next ??= new Set(old)).delete(src);
        }
        if (incoming) for (const src of incoming) {
            if (!old.has(src)) (next ??= new Set(old)).add(src);
        }
        if (next) delta.set(target, new Set([...next].sort(stableCompare)));
    }
    if (!delta.size) return prior;
    const importedBy = new Map(prior.importedBy);
    const inDegree = new Map(prior.inDegree);
    for (const [target, sources] of delta) {
        importedBy.set(target, sources);
        inDegree.set(target, sources.size);
    }
    return rankGraph(allFiles, importedBy, inDegree, options);
}

async function collectRepoMap(projectRoot: string, files: MapFile[], parser?: ASTParser): Promise<RepoMap & { graph: DependencyGraph }> {
    if (parser) await parser.initialize();
    const entries: RepoMapEntry[] = [];
    let totalLines = 0;

    let scanned = 0;
    for (const { file: filePath } of files) {
        if (++scanned % 64 === 0) await yieldToIO();
        let content: string;
        try {
            content = readSource(filePath);
        } catch {
            continue;
        }

        const ext = path.extname(filePath).toLowerCase();
        const lineCount = parser ? content.split("\n").length : 0;
        totalLines += lineCount;

        const rust = ext === ".rs" ? rustModuleFacts(content) : undefined;
        const imports = rust?.imports ?? extractImports(content, ext);
        const exports = rust?.exports ?? (parser ? extractExports(content, ext) : []);
        const graphImports = ext === ".py" || ext === ".pyi"
            ? extractPythonGraphImports(content).filter(i => !imports.includes(i))
            : [];

        // Parse with tree-sitter for signatures
        const signatures: string[] = [];
        if (parser?.isSupported(ext)) {
            const result = await parser.parse(filePath, content);
            const isRustFile = ext === ".rs";
            for (const chunk of result.chunks) {
                const rawSig = extractSignature(chunk.rawCode, isRustFile);
                const cleaned = cleanSignature(rawSig);
                const prefix =
                    chunk.nodeType === "class" ? "class" :
                    chunk.nodeType === "interface" ? "iface" :
                    chunk.nodeType === "type" ? "type" :
                    chunk.nodeType === "var" ? (/\bTypeAlias\b/.test(chunk.rawCode) ? "type" : "var") :
                    chunk.nodeType === "method" ? "method" : "fn";
                signatures.push(`${prefix}: ${cleaned}`);
            }
        }

        // Sort signatures alphabetically for deterministic output
        signatures.sort(stableCompare);

        const purpose = parser ? extractFilePurpose(content, path.basename(filePath)) : undefined;
        const relPath = path.relative(projectRoot, filePath).replace(/\\/g, "/");
        entries.push({
            filePath: relPath,
            exports,
            signatures,
            imports,
            lineCount,
            ...(purpose ? { purpose } : {}),
            ...(graphImports.length > 0 ? { graphImports } : {}),
        });
    }

    // Sort by file path for deterministic output (locale-independent)
    entries.sort((a, b) => stableCompare(a.filePath, b.filePath));

    const allRelPaths = entries.map(e => e.filePath);
    const graph = await buildDependencyGraph(entries, allRelPaths, {
        navigationOnly: !parser,
        goModules: findGoModules(projectRoot, allRelPaths),
        rustCrates: discoverRustCrates(projectRoot, allRelPaths),
    });

    return {
        version: "1.0.0",
        generatedAt: new Date().toISOString(),
        totalFiles: entries.length,
        totalLines,
        entries,
        graph,
    };
}

// ─── Text Rendering (Deterministic) ─────────────────────────────────

/**
 * Extract a concise 1-line purpose description from a file's leading comment block.
 */
function extractFilePurpose(content: string, baseName: string): string | undefined {
    const lines = content.split("\n").slice(0, 20);
    const commentLines: string[] = [];
    let inBlock = false;

    for (const raw of lines) {
        const t = raw.trim();
        if (!inBlock) {
            if (t === "" || t.startsWith("#!")) continue;
            if (t.startsWith("//") || t.startsWith("#")) {
                const c = t.replace(/^(?:\/\/|#)+\s*/, "").trim();
                if (c) commentLines.push(c);
                continue;
            }
            if (t.startsWith("/*")) {
                inBlock = true;
                const c = t.replace(/^\/\*+\s*/, "").replace(/\*+\/\s*$/, "").trim();
                if (c) commentLines.push(c);
                if (t.includes("*/")) inBlock = false;
                continue;
            }
            break;
        } else {
            const c = t.replace(/^\*+\/?\s*/, "").replace(/\*+\/\s*$/, "").trim();
            if (c) commentLines.push(c);
            if (t.includes("*/")) break;
        }
    }

    if (commentLines.length === 0) return undefined;

    const stem = baseName.replace(/\.[^.]+$/, "");
    for (const line of commentLines) {
        if (line.startsWith("@")) continue;
        // Strip leading "filename.ts - " or "dir/filename.ts — " prefix
        const stripped = line
            // stem escaped: "[id].tsx", "a(b.ts" are legal file names, and an
            // unbalanced bracket made this RegExp throw, aborting the whole map.
            .replace(new RegExp(`^(?:[\\w./-]+\\/)?${escapeRegExp(stem)}(?:\\.[a-z0-9]+)?\\s*[-—:]\\s*`, "i"), "")
            .trim();
        if (stripped.length >= 8 && stripped.toLowerCase() !== baseName.toLowerCase()) {
            return stripped.length > 90 ? stripped.slice(0, 87) + "..." : stripped;
        }
    }
    return undefined;
}

/** Signature lines per file in depth:"full" (the rest: names only, then `outline`). */
const FULL_MAP_SIGNATURE_CAP = 15;
const FULL_MAP_HIDDEN_NAME_CAP = 40;
/** Data/markup files: their parser chunks are keys and selectors, not signatures. */
const MAP_NO_SIGNATURES = new Set([".json", ".css", ".html", ".htm"]);

export function repoMapToText(map: RepoMap, depth: "skeleton" | "full" = "skeleton", pressure: number = 0): string {
    const lines: string[] = [];
    const isSkeleton = depth === "skeleton";

    // Static header (prefix cache safe — no volatile data)
    lines.push(`=== NREKI STATIC REPO MAP ===\n`);

    const { graph } = map;
    if (!graph || !graph.clusters) {
        // Fallback for pre-v7.5 caches — render flat list
        for (const entry of map.entries) {
            const purposeSuffix = entry.purpose ? ` — ${entry.purpose}` : "";
            lines.push(`${entry.filePath} (${entry.lineCount} lines)${purposeSuffix}`);
            if (entry.exports.length > 0) lines.push(`  exports: ${entry.exports.join(", ")}`);
            for (const sig of entry.signatures) lines.push(`  ${sig}`);
            if (entry.imports.length > 0) {
                const shortened = entry.imports.map(shortenImport);
                lines.push(`  imports: ${shortened.join(", ")}`);
            }
            lines.push("");
        }
        return lines.join("\n");
    }

    // Group entries by directory
    const dirs = new Map<string, { leafs: number; cores: RepoMapEntry[] }>();
    for (const entry of map.entries) {
        const dir = path.dirname(entry.filePath);
        let inDir = dirs.get(dir);
        if (!inDir) dirs.set(dir, inDir = { leafs: 0, cores: [] });

        const tier = graph.tiers.get(entry.filePath);
        const cluster = graph.clusters.get(entry.filePath);
        const isCritical = tier === "core" || cluster === "bridge";

        if (isSkeleton && !isCritical) {
            inDir.leafs++;
        } else {
            inDir.cores.push(entry);
        }
    }

    for (const [dir, data] of Array.from(dirs.entries()).sort((a, b) => stableCompare(a[0], b[0]))) {
        const cleanDir = dir === "." ? "(root)" : dir;

        // Skeleton = CORE/BRIDGE only (documented contract). Listing every leaf
        // with its purpose line tripled the default map (2.6k -> 8.1k tokens on
        // NREKI itself); leaf purposes are shown by depth:"full".
        if (data.cores.length === 0 && isSkeleton) {
            lines.push(`${cleanDir}/ [${data.leafs} peripheral files]`);
            continue;
        }

        const hiddenMsg = data.leafs > 0 ? ` [${data.leafs} hidden]` : "";
        lines.push(`${cleanDir}/${hiddenMsg}`);

        // Sort cores deterministically for cache stability
        data.cores.sort((a, b) => stableCompare(a.filePath, b.filePath));

        for (const core of data.cores) {
            const tier = graph.tiers.get(core.filePath) || "leaf";
            const relPath = path.relative(dir, core.filePath).replace(/\\/g, "/");
            const cleanName = relPath.startsWith("../") ? path.basename(core.filePath) : relPath;

            if (isSkeleton) {
                // SKELETON: Zero volatile metrics. Cache safe.
                let exportStr = "";
                const isCrit = tier === "core" || graph.clusters.get(core.filePath) === "bridge";
                if (isCrit && core.exports.length > 0 && pressure <= 0.7) {
                    const topExports = core.exports.slice(0, 3).join(", ");
                    const more = core.exports.length > 3 ? ", ..." : "";
                    exportStr = ` exports: ${topExports}${more}`;
                }
                const purposeStr = core.purpose && pressure <= 0.7 ? ` — ${core.purpose}` : "";
                lines.push(`  [${tier.toUpperCase()}] ${cleanName} (${core.lineCount}L)${exportStr}${purposeStr}`);
            } else {
                // FULL: All topology metadata
                const inDeg = graph.inDegree.get(core.filePath) || 0;
                const v2 = graph.v2Score?.get(core.filePath)?.toFixed(3) || "0";
                const cluster = graph.clusters.get(core.filePath) || "orphan";
                const purposeStr = core.purpose ? ` — ${core.purpose}` : "";
                lines.push(`  [${tier.toUpperCase()}] ${cleanName} (${core.lineCount}L) (In:${inDeg}, v2:${v2}, ${cluster})${purposeStr}`);
                // Token cost: a JSON/CSS/HTML file has no signatures (its keys were
                // printed as `class: "type":"module"`), an export named by a
                // signature line was listed twice, and a file of 40 helpers printed
                // 40 lines. `outline` gives the rest on demand.
                const sigs = MAP_NO_SIGNATURES.has(path.extname(core.filePath).toLowerCase()) ? [] : core.signatures;
                const named = new Set(sigs.map(s => /^\w+:\s*([A-Za-z_$][\w$]*)/.exec(s)?.[1]).filter(Boolean));
                const exportsLeft = core.exports.filter(e => !named.has(e));
                if (exportsLeft.length > 0) {
                    lines.push(`    exports: ${exportsLeft.join(", ")}`);
                }
                for (const sig of sigs.slice(0, FULL_MAP_SIGNATURE_CAP)) lines.push(`    ${sig}`);
                if (sigs.length > FULL_MAP_SIGNATURE_CAP) {
                    // The hidden ones keep their NAME (the list is alphabetical: a cut
                    // without names hid `invoiceTotal` behind 24 `consumerValueNN`).
                    const hidden = sigs.slice(FULL_MAP_SIGNATURE_CAP)
                        .map(s => /^\w+:\s*([A-Za-z_$][\w$]*)/.exec(s)?.[1] ?? s);
                    const names = hidden.slice(0, FULL_MAP_HIDDEN_NAME_CAP).join(", ");
                    const rest = hidden.length > FULL_MAP_HIDDEN_NAME_CAP ? `, +${hidden.length - FULL_MAP_HIDDEN_NAME_CAP}` : "";
                    lines.push(`    … +${hidden.length} more: ${names}${rest} (outline ${core.filePath})`);
                }
                if (core.imports.length > 0) {
                    lines.push(`    imports: ${core.imports.map(shortenImport).join(", ")}`);
                }
            }
        }
        lines.push("");
    }

    // Volatile metadata at bottom (prefix cache preserver)
    if (!isSkeleton) {
        const fiedlerStr = map.graph?.fiedler !== undefined ? map.graph.fiedler.toFixed(4) : "0.0000";
        lines.push(`=== TOPOLOGY METADATA ===`);
        lines.push(`Files: ${map.totalFiles} | Lines: ${map.totalLines} | lambda2: ${fiedlerStr}`);
    }

    return lines.join("\n");
}

// ─── Caching ─────────────────────────────────────────────────────────

/**
 * A file's content hash as the index stored it, given its stat now, or undefined when that
 * stat does not prove the file unchanged since it was hashed.
 */
export type VerifiedHash = (file: string, stat: fs.Stats) => string | undefined;

/** The manifests that resolve a source file's imports, by name, in its folder or above. */
const IMPORT_MANIFESTS: ReadonlyArray<{ kind: string; source: RegExp; name: RegExp }> = [
    { kind: "cargo", source: /\.rs$/i, name: /^Cargo\.toml$/ },
    { kind: "go", source: /\.go$/i, name: /^go\.mod$/ },
    { kind: "tsconfig", source: /\.[cm]?[jt]sx?$/i, name: /^tsconfig.*\.json$/i },
];

/** SHA-256 of a file's text as the index reads it (the hash the index stores), or null when unreadable. */
function contentHash(file: string): string | null {
    try {
        return crypto.createHash("sha256").update(readSource(file)).digest("hex");
    } catch {
        return null;
    }
}

/**
 * The map cache's key: each file's content hash (the index's, while the file's stat proves it
 * unchanged since then, else read now) and the content of the manifests that resolve its
 * imports. Size and mtime prove nothing: `import "./a"` → `import "./b"` keeps the size and
 * can keep the mtime.
 */
function computeFileDigest(projectRoot: string, files: MapFile[], verifiedHash?: VerifiedHash): string {
    const hash = crypto.createHash("sha256");
    const root = path.resolve(projectRoot);
    const manifests = new Set<string>();
    const visited = new Set<string>();
    const listings = new Map<string, string[]>();
    const list = (dir: string): string[] => {
        let names = listings.get(dir);
        if (!names) {
            try { names = fs.readdirSync(dir); } catch { names = []; }
            listings.set(dir, names);
        }
        return names;
    };
    for (const { file, stat } of files) {
        const rel = path.relative(root, file).split(path.sep).join("/");
        hash.update(`${rel}:${verifiedHash?.(file, stat) ?? contentHash(file) ?? "unreadable"}\n`);
        for (const manifest of IMPORT_MANIFESTS) {
            if (!manifest.source.test(file)) continue;
            for (let dir = path.dirname(file); !visited.has(`${manifest.kind}\0${dir}`); dir = path.dirname(dir)) {
                visited.add(`${manifest.kind}\0${dir}`);
                for (const name of list(dir)) if (manifest.name.test(name)) manifests.add(path.join(dir, name));
                if (dir === root || path.dirname(dir) === dir) break;
            }
        }
    }
    for (const file of [...manifests].sort(stableCompare)) {
        const stat = fs.lstatSync(file, { throwIfNoEntry: false });
        if (stat?.isFile()) hash.update(`${path.relative(root, file).split(path.sep).join("/")}:${contentHash(file) ?? "unreadable"}\n`);
    }
    return hash.digest("hex");
}

export async function getOrGenerateRepoMap(
    projectRoot: string,
    parser: ASTParser,
    forceRefresh: boolean = false,
    config: MapConfig = {},
    /** The index's content hashes, which spare reading the files they still prove unchanged. */
    verifiedHash?: VerifiedHash,
): Promise<{ map: RepoMap; text: string; fromCache: boolean }> {
    const cachePath = path.join(projectRoot, ".nreki", "repo-map.json");

    const files = await walkFiles(projectRoot, config);
    const currentDigest = computeFileDigest(projectRoot, files, verifiedHash);

    // Check cache
    if (!forceRefresh && fs.existsSync(cachePath)) {
        try {
            const parsed = JSON.parse(fs.readFileSync(cachePath, "utf-8"), withoutPrototypeKeys);
            const signed: JsonObject = isJsonObject(parsed) ? parsed : {};
            const { tag, ...cached } = signed;
            // Its text goes straight into `map` output: a cache shipped with the
            // project (archives keep mtimes, so the digest can match) must not be
            // served. Only a cache signed on this machine is (NREKI-SEC-06).
            const hit = verifyState("repo-map", JSON.stringify(cached), tag) ? cachedRepoMap(cached, currentDigest) : null;
            if (hit) return { ...hit, fromCache: true };
        } catch {
            // Cache corrupted, regenerate
        }
    }

    // Generate fresh map (includes graph)
    const map = await collectRepoMap(projectRoot, files, parser);
    const text = repoMapToText(map);

    // Save to cache (serialize graph for JSON storage)
    const graphData = map.graph ? serializeGraph(map.graph) : undefined;
    // Strip non-serializable graph from the map for JSON storage
    const mapForCache = { ...map, graph: undefined };
    const cacheData: CachedRepoMap = { formatVersion: CACHE_FORMAT_VERSION, digest: currentDigest, map: mapForCache, text, graph: graphData };
    try {
        // Never through a `.nreki` link shipped with the repository (writeStateFile).
        writeStateFile(projectRoot, cachePath, JSON.stringify({ ...cacheData, tag: signState("repo-map", JSON.stringify(cacheData)) }));
    } catch (err) {
        logger.warn(`[NREKI] repo map not cached: ${messageOf(err)}`);
    }

    return { map, text, fromCache: false };
}
