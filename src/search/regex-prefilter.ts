import { RegExpParser, type AST } from "@eslint-community/regexpp";

/** A false result proves the pattern cannot match this text. Null allows every text. */
type Candidate = (text: string) => boolean;

function literal(value: string, ignoreCase: boolean): Candidate {
    if (!ignoreCase) return text => text.includes(value);
    // Use ECMAScript's /i folding (e.g. both lowercase sigmas), without lowercasing
    // entire files. Only fixed UTF-16 escapes reach this RegExp, never user syntax.
    let escaped = "";
    for (let i = 0; i < value.length; i++) {
        escaped += "\\u" + value.charCodeAt(i).toString(16).padStart(4, "0");
    }
    const fixed = new RegExp(escaped, "i");
    return text => fixed.test(text);
}

/** Every mandatory literal run and group must occur, anywhere in the physical text. */
function sequence(branch: AST.Alternative, ignoreCase: boolean): Candidate | null {
    const tests: Candidate[] = [];
    let run = "";
    const flush = (): void => {
        if (run) tests.push(literal(run, ignoreCase));
        run = "";
    };
    for (const node of branch.elements) {
        if (node.type === "Quantifier" && node.min === 0) {
            flush();
            continue;
        }
        const atom = node.type === "Quantifier" ? node.element : node;
        if (atom.type === "Character") {
            run += String.fromCodePoint(atom.value);
            // Keep just the first required occurrence, even for huge counts.
            if (node.type === "Quantifier" && node.max !== 1) flush();
            continue;
        }
        flush();
        // Assertions (including negative lookarounds), classes, backreferences
        // and groups with local flags contribute no constraint.
        if (atom.type === "CapturingGroup" || (atom.type === "Group" && !atom.modifiers)) {
            const test = alternatives(atom.alternatives, ignoreCase);
            if (test) tests.push(test);
        }
    }
    flush();
    if (tests.length <= 1) return tests[0] ?? null;
    return text => {
        for (const test of tests) if (!test(text)) return false;
        return true;
    };
}

/** OR the branches without distributing nested alternatives into a product. */
function alternatives(branches: readonly AST.Alternative[], ignoreCase: boolean): Candidate | null {
    const tests: Candidate[] = [];
    for (const branch of branches) {
        const test = sequence(branch, ignoreCase);
        if (!test) return null; // Even one unconstrained arm (foo|\d+) can match without a literal.
        tests.push(test);
    }
    if (tests.length <= 1) return tests[0] ?? null;
    return text => {
        for (const test of tests) if (test(text)) return true;
        return false;
    };
}

/**
 * Conservative prefilter for fast_grep's non-Unicode-mode JS regexes. The
 * actual worker/native matcher still decides every match, offset and count.
 */
export function regexCandidate(source: string, flags: string): Candidate | null {
    // Bound parser work even for direct engine callers bypassing fast_grep's 400-character cap.
    if (!source || source.length > 1024 || /[^dgimsy]/.test(flags) || new Set(flags).size !== flags.length) return null;
    const ignoreCase = flags.includes("i");
    if (!/[\\^$.*+?()[\]{}|]/.test(source)) return literal(source, ignoreCase);
    try {
        return alternatives(new RegExpParser().parsePattern(source).alternatives, ignoreCase);
    } catch {
        return null; // The matcher owns syntax errors and newer ECMAScript features.
    }
}
