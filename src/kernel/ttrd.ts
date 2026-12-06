/**
 * ttrd.ts - Temporal Type Regression Detection (TTRD) helpers.
 *
 * The kernel compares the type contracts captured BEFORE an edit with those
 * AFTER it and flags edits that weaken a strict type (see nreki-kernel.ts).
 * Here: raw signature extraction + regression check for Python/Go (including
 * per-parameter annotations, PEP 695 generics, @overload groups, and qualified
 * Class.method / Go receiver.Method names), and the toxic-type predicate.
 */

interface ParsedPyParam {
    name: string;
    annotation: string;
}

// Keep comments and complete string literals opaque when looking for punctuation.
const PY_TRIVIA = /#[^\r\n]*|'''(?:\\[\s\S]|[^'\\]|'(?!''))*'''|"""(?:\\[\s\S]|[^"\\]|"(?!""))*"""|'(?:\\[\s\S]|[^'\\\r\n])*'|"(?:\\[\s\S]|[^"\\\r\n])*"/g;
const PY_TYPE_TOKENS = new RegExp(PY_TRIVIA.source + "|[A-Za-z_]\\w*|\\S", "g");

function pythonShape(text: string, keepStrings = false): string {
    return text.replace(PY_TRIVIA, token =>
        keepStrings && !token.startsWith("#") ? token : token.replace(/[^\r\n]/g, " "));
}

/** Preserve source offsets while hiding Go comments and literal contents from signature scans. */
function goShape(text: string, keepStrings = false): string {
    const trivia = /\/\/[^\r\n]*|\/\*[\s\S]*?(?:\*\/|$)|`[^`]*`|"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'/g;
    return text.replace(trivia, token =>
        keepStrings && token[0] !== "/" ? token : token.replace(/[^\r\n]/g, " "));
}

/** Locate a delimiter outside all nested (), [] and {} in a masked signature. */
function pyDelimiter(shape: string, start: number, delimiters: string): number {
    let depth = 0;
    for (let i = start; i < shape.length; i++) {
        const ch = shape[i];
        if (depth === 0 && delimiters.includes(ch)) return i;
        if ("([{".includes(ch)) depth++;
        else if (")]}".includes(ch)) depth--;
    }
    return shape.length;
}

/** Inspect type positions, including quoted forward references. Literal values and Annotated metadata are data. */
function hasPyAny(type: string): boolean {
    if (!/\bAny\b/.test(type)) return false;
    const levels: Array<{ ignored: boolean; annotated: boolean }> = [];
    let previous = "";
    for (const [token] of type.matchAll(PY_TYPE_TOKENS)) {
        const level = levels.at(-1);
        if (token === "(" || token === "[" || token === "{") {
            levels.push({
                ignored: !!level?.ignored || (token === "[" && previous === "Literal"),
                annotated: token === "[" && previous === "Annotated",
            });
        } else if (token === ")" || token === "]" || token === "}") levels.pop();
        else if (token === "," && level?.annotated) level.ignored = true;
        else if (!level?.ignored) {
            if (token === "Any") return true;
            if (/^['"]/.test(token)) {
                const quotes = token.startsWith(token[0].repeat(3)) ? 3 : 1;
                if (hasPyAny(token.slice(quotes, -quotes))) return true;
            }
        }
        previous = token;
    }
    return false;
}

function parsePyContract(sig: string): { params: ParsedPyParam[]; returns: string } {
    const text = pythonShape(sig, true);
    const shape = pythonShape(text);
    // Skip PEP 695 parameters, whose bounds may themselves contain calls or subscripts.
    const nameEnd = /^(?:async\s+)?def\s+[A-Za-z_]\w*\s*/.exec(shape)?.[0].length ?? 0;
    const start = shape[nameEnd] === "[" ? pyDelimiter(shape, nameEnd + 1, "]") + 1 : nameEnd;
    const open = shape.indexOf("(", start);
    const params: ParsedPyParam[] = [];
    if (open === -1) return { params, returns: "" };
    let i = open + 1;
    while (i < shape.length) {
        const end = pyDelimiter(shape, i, ",)");
        const part = shape.slice(i, end);
        const typeAt = pyDelimiter(part, 0, ":=");
        const name = part.slice(0, typeAt).trim();
        const annotation = part[typeAt] === ":"
            ? text.slice(i + typeAt + 1, i + pyDelimiter(part, typeAt + 1, "=")).trim() : "";
        if (name && name !== "*" && name !== "/" && !(params.length === 0 && !annotation && (name === "self" || name === "cls"))) {
            params.push({ name, annotation });
        }
        if (shape[end] === ")") {
            const tail = text.slice(end + 1).trim().replace(/:\s*$/, "");
            return { params, returns: tail.startsWith("->") ? tail.slice(2).trim() : "" };
        }
        i = end + 1;
    }
    return { params, returns: "" };
}

const indentColumns = (ws: string): number => {
    let cols = 0;
    for (let i = 0; i < ws.length; i++) cols += ws[i] === "\t" ? 4 : 1;
    return cols;
};

/**
 * Extract all signatures per qualified symbol (`func`, `Class.method`, `Receiver.Method`),
 * preserving multiple `@overload` declarations in source order.
 */
export function extractRawSignatureLists(content: string, ext: string): Map<string, string[]> {
    const bySymbol = new Map<string, string[]>();
    const isPy = ext === ".py" || ext === ".pyi";
    if (!isPy && ext !== ".go") return bySymbol;

    if (isPy) {
        const shape = pythonShape(content);
        // Pre-scan Python class headers with byte offsets and indentation columns.
        const classHeaders: Array<{ index: number; indent: number; name: string }> = [];
        const classRe = /^([ \t]*)class\s+([A-Za-z_]\w*)\b/gm;
        let cm: RegExpExecArray | null;
        while ((cm = classRe.exec(shape)) !== null) {
            classHeaders.push({ index: cm.index, indent: indentColumns(cm[1]), name: cm[2] });
        }

        const defRe = /^([ \t]*)(?:async\s+)?def\s+([a-zA-Z_]\w*)\s*/gm;
        let match: RegExpExecArray | null;
        let classCursor = 0;
        const activeClasses: Array<{ indent: number; name: string }> = [];

        while ((match = defRe.exec(shape)) !== null) {
            const defIndent = indentColumns(match[1]);
            const bareName = match[2];
            const startIndex = match.index;

            while (classCursor < classHeaders.length && classHeaders[classCursor].index < startIndex) {
                const hdr = classHeaders[classCursor++];
                while (activeClasses.length > 0 && activeClasses[activeClasses.length - 1].indent >= hdr.indent) {
                    activeClasses.pop();
                }
                activeClasses.push({ indent: hdr.indent, name: hdr.name });
            }
            while (activeClasses.length > 0 && activeClasses[activeClasses.length - 1].indent >= defIndent) {
                activeClasses.pop();
            }

            let open = defRe.lastIndex;
            if (shape[open] === "[") {
                open = pyDelimiter(shape, open + 1, "]") + 1;
                while (open < shape.length && /\s/.test(shape[open])) open++;
            }
            if (shape[open] !== "(") continue;
            const close = pyDelimiter(shape, open + 1, ")");
            const colon = pyDelimiter(shape, close + 1, ":");
            if (colon < shape.length) {
                const rawSig = pythonShape(content.slice(startIndex, colon + 1), true).replace(/\s+/g, " ").trim();
                defRe.lastIndex = colon + 1;
                const qualified = activeClasses.length > 0
                    ? `${activeClasses.map(c => c.name).join(".")}.${bareName}`
                    : bareName;
                const list = bySymbol.get(qualified);
                if (list) list.push(rawSig);
                else bySymbol.set(qualified, [rawSig]);
            }
        }
        return bySymbol;
    }

    // Go: optional method receiver `func (r *Repo[T]) Find[U any](...)`
    const shape = goShape(content);
    const goRe = /^func\s+(?:\(([^)]*)\)\s+)?([a-zA-Z_][a-zA-Z0-9_]*)\s*(?:\[[^[\]\n]*(?:\[[^[\]\n]*\][^[\]\n]*)*\]\s*)?\(/gm;
    let match: RegExpExecArray | null;
    while ((match = goRe.exec(shape)) !== null) {
        const receiverRaw = match[1]?.trim() ?? "";
        const bareName = match[2];
        const recvMatch = /([A-Za-z_]\w*)\s*(?:\[.*\])?$/.exec(receiverRaw);
        const qualified = recvMatch ? `${recvMatch[1]}.${bareName}` : bareName;
        let i = goRe.lastIndex;
        let parenDepth = 1;
        while (i < shape.length && parenDepth > 0) {
            const ch = shape[i++];
            if (ch === "(") parenDepth++;
            else if (ch === ")") parenDepth--;
        }
        if (parenDepth !== 0) continue;
        let sigEnd = i;
        while (sigEnd < shape.length && shape[sigEnd] !== "{" && shape[sigEnd] !== "\n") sigEnd++;
        const rawSig = goShape(content.slice(match.index, sigEnd), true).replace(/\s+/g, " ").trim();
        const list = bySymbol.get(qualified);
        if (list) list.push(rawSig);
        else bySymbol.set(qualified, [rawSig]);
    }
    return bySymbol;
}

export function extractRawSignatures(content: string, ext: string): Map<string, string> {
    const out = new Map<string, string>();
    for (const [sym, list] of extractRawSignatureLists(content, ext)) {
        out.set(sym, list[list.length - 1]);
    }
    return out;
}

/** A Go signature without the type-parameter list after its name. */
function withoutGoTypeParams(sig: string): string {
    return sig.replace(/^(func\s+(?:\([^)]*\)\s+)?[A-Za-z_]\w*)\s*\[(?:[^[\]]|\[[^[\]]*\])*\]/, "$1");
}

function extractGoReturnType(sig: string): string {
    const s = sig.replace(/\s*\{?\s*$/, "").trim();
    let i = 0;
    while (i < s.length && s[i] !== " " && s[i] !== "(") i++;
    while (i < s.length && s[i] === " ") i++;
    if (i < s.length && s[i] === "(") {
        let d = 0;
        while (i < s.length) {
            if (s[i] === "(") d++;
            else if (s[i] === ")") { d--; if (d === 0) { i++; break; } }
            i++;
        }
        while (i < s.length && s[i] === " ") i++;
    }
    while (i < s.length && /[a-zA-Z0-9_]/.test(s[i])) i++;
    while (i < s.length && s[i] === " ") i++;
    if (i < s.length && s[i] === "[") {
        let d = 0;
        while (i < s.length) {
            if (s[i] === "[") d++;
            else if (s[i] === "]") { d--; if (d === 0) { i++; break; } }
            i++;
        }
        while (i < s.length && s[i] === " ") i++;
    }
    if (i >= s.length || s[i] !== "(") return "";
    let d = 0;
    while (i < s.length) {
        if (s[i] === "(") d++;
        else if (s[i] === ")") { d--; if (d === 0) { i++; break; } }
        i++;
    }
    return s.substring(i).trim();
}

export function detectSignatureRegression(
    oldSig: string,
    newSig: string,
    ext: string,
): { isRegression: boolean; reason: string } {
    const isPy = ext === ".py" || ext === ".pyi";
    if (isPy) {
        const before = parsePyContract(oldSig);
        const after = parsePyContract(newSig);
        if (before.returns && !after.returns) {
            return { isRegression: true, reason: "Lost return type annotation (->)" };
        }
        if (hasPyAny(after.returns) && !hasPyAny(before.returns)) {
            return { isRegression: true, reason: "Injected toxic untyped 'Any' in return annotation" };
        }
        const oldByName = new Map(before.params.map(p => [p.name, p]));
        const newNames = new Set(after.params.map(p => p.name));
        for (const [idx, np] of after.params.entries()) {
            const oldAtIndex = before.params[idx];
            const renamed = before.params.length === after.params.length && oldAtIndex && !newNames.has(oldAtIndex.name)
                && oldAtIndex.name.match(/^\*+/)?.[0] === np.name.match(/^\*+/)?.[0];
            const prev = oldByName.get(np.name) ?? (renamed ? oldAtIndex : undefined);
            if (!np.annotation && prev?.annotation) {
                return { isRegression: true, reason: `Lost parameter type annotation on '${np.name}'` };
            }
            if (hasPyAny(np.annotation) && !hasPyAny(prev?.annotation ?? "")) {
                return { isRegression: true, reason: `Injected toxic untyped 'Any' in '${np.name}'` };
            }
        }
    } else if (ext === ".go") {
        const oldShape = goShape(oldSig).replace(/\s+/g, " ");
        const newShape = goShape(newSig).replace(/\s+/g, " ");
        const toxic = /\bany\b|\binterface\s*\{\s*\}/;
        if (!toxic.test(withoutGoTypeParams(oldShape)) && toxic.test(withoutGoTypeParams(newShape))) {
            return { isRegression: true, reason: "Injected toxic untyped 'interface{}'" };
        }
        const oldReturn = extractGoReturnType(oldShape);
        const newReturn = extractGoReturnType(newShape);
        if (oldReturn.length > 0 && newReturn.length === 0) {
            return { isRegression: true, reason: "Lost return type annotation" };
        }
    }

    return { isRegression: false, reason: "" };
}

/** Compare all extracted signatures (including @overload groups and Class.method) between pre/post file texts. */
export function detectFileSignatureRegressions(
    oldContent: string,
    newContent: string,
    ext: string,
): Array<{ symbol: string; oldSig: string; newSig: string; reason: string }> {
    const out: Array<{ symbol: string; oldSig: string; newSig: string; reason: string }> = [];
    const oldMap = extractRawSignatureLists(oldContent, ext);
    const newMap = extractRawSignatureLists(newContent, ext);
    for (const [symbol, oldList] of oldMap) {
        const newList = newMap.get(symbol);
        if (!newList || newList.length === 0) continue;
        if ((ext === ".py" || ext === ".pyi") && oldList.length > newList.length) {
            // Removing overloads shifts the implementation. Its original annotations still apply.
            let retained = 0;
            for (const oldSig of oldList) {
                if (oldSig === newList[retained]) retained++;
            }
            if (retained === newList.length) continue;
        }
        const pairs = Math.min(oldList.length, newList.length);
        for (let i = 0; i < pairs; i++) {
            const check = detectSignatureRegression(oldList[i], newList[i], ext);
            if (check.isRegression) {
                out.push({ symbol, oldSig: oldList[i], newSig: newList[i], reason: check.reason });
                break;
            }
        }
    }
    return out;
}

export function isToxicType(typeStr: string): boolean {
    const s = typeStr.trim();
    if (s === "object" || s.replace(/\s/g, "") === "{}") return true;
    if (/\b(any|unknown|Function)\b/.test(s)) return true;
    return false;
}
