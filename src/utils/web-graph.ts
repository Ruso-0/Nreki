/**
 * web-graph.ts — Static dependency and shared-selector graph across HTML, CSS, and JS/TS.
 *
 * Bridges three gaps that module-only import graphs miss in web projects:
 *   1. Asset edges: HTML `<script src>`, `<link href>`, `<img src>`, `<source src>`,
 *      inline `<script type="module">` imports, and CSS `@import` / `url(...)`.
 *   2. Broken local routes (404s): static check that referenced local scripts,
 *      stylesheets, images, and media actually exist on disk.
 *   3. Shared DOM names: `.class`, `#id`, and `data-*` tokens across HTML
 *      attributes, CSS selector headers, and JS DOM queries (`classList`,
 *      `querySelector`, `getElementById`, `dataset`, `className`).
 */

import fs from "node:fs";
import path from "node:path";
import picomatch from "picomatch";
import type { NrekiEngine } from "../engine.js";
import { escapeRegExp } from "./imports.js";
import { isSensitivePath, safePath } from "./path-jail.js";

const EXTERNAL_OR_DYNAMIC_URL = /^(?:[a-z][a-z0-9+.-]*:|\/\/|#|[{<$]|%[0-9a-f]{0,1}$)/i;
const TEMPLATE_INTERPOLATION = /\{\{|\$\{|<%|\{%|__[A-Z0-9_]+__/;
const MEDIA_EXTS = new Set([
    ".png", ".jpg", ".jpeg", ".webp", ".gif", ".svg", ".avif", ".ico",
    ".mp4", ".webm", ".ogg", ".mp3", ".wav", ".pdf",
]);

export interface BrokenWebAsset {
    ref: string;
    resolvedRel: string;
    line: number;
    tag: string;
}

export interface WebSelectorHit {
    file: string;      // project-relative POSIX path
    absPath: string;
    line: number;
    layer: "html" | "css" | "js";
    context: string;
    /** "review": only a bare word inside a JS string, which may be data or a class list. */
    confidence: "high" | "review";
}

/** `file:Lnn`, with `?` when the hit needs review (a bare word in a JS string). */
export function formatWebHitLocation(hit: WebSelectorHit): string {
    return `${hit.file}:L${hit.line}${hit.confidence === "review" ? "?" : ""}`;
}

/** Strip HTML comments and `<script>`/`<style>` interiors while keeping `\n` line offsets intact. */
function maskHtmlComments(html: string): string {
    return html.replace(/<!--[\s\S]*?-->/g, m => m.replace(/[^\n]/g, " "));
}

function maskCssComments(css: string): string {
    return css.replace(/\/\*[\s\S]*?\*\//g, m => m.replace(/[^\n]/g, " "));
}

/**
 * An HTML document's lines seen three ways: tag interiors (attributes),
 * `<style>` bodies and `<script>` bodies. Every other character (visible text
 * and comments included) is a space, so line N of a view is line N of the file.
 * Prose such as "the .badge notation" is not a selector reference (audit 2026-12-03 F15).
 */
function htmlContextLines(html: string): { tags: string[]; style: string[]; script: string[] } {
    const masked = maskHtmlComments(html);
    let tags = "";
    let style = "";
    let script = "";
    const add = (segment: string, view: "tags" | "style" | "script" | null): void => {
        if (!segment) return;
        const blank = segment.replace(/[^\n]/g, " ");
        tags += view === "tags" ? segment : blank;
        style += view === "style" ? segment : blank;
        script += view === "script" ? segment : blank;
    };
    // Quote-aware, so `x-show="a > b"` does not end a tag early.
    const markup = /<(script|style)\b(?:[^>"']|"[^"]*"|'[^']*')*>([\s\S]*?)(<\/\1\s*>|$)|<\/?[A-Za-z][\w:.-]*(?:[^>"']|"[^"]*"|'[^']*')*>/gi;
    let last = 0;
    for (const m of masked.matchAll(markup)) {
        const at = m.index ?? 0;
        add(masked.slice(last, at), null);
        if (m[1]) {
            const body = m[2];
            const close = m[3];
            add(m[0].slice(0, m[0].length - body.length - close.length), "tags");
            add(body, m[1].toLowerCase() === "style" ? "style" : "script");
            add(close, "tags");
        } else {
            add(m[0], "tags");
        }
        last = at + m[0].length;
    }
    add(masked.slice(last), null);
    return { tags: tags.split("\n"), style: style.split("\n"), script: script.split("\n") };
}

const MAX_WEB_SCAN_BYTES = 2 * 1024 * 1024;

function readSmallText(absPath: string): string | null {
    try {
        if (fs.statSync(absPath).size > MAX_WEB_SCAN_BYTES) return null;
        return fs.readFileSync(absPath, "utf8").replace(/^\uFEFF/, "");
    } catch {
        return null;
    }
}

function lineAtOffset(text: string, offset: number): number {
    let line = 1;
    for (let i = 0; i < offset && i < text.length; i++) {
        if (text.charCodeAt(i) === 10) line++;
    }
    return line;
}

function cleanLocalUrl(raw: string): string | null {
    const trimmed = raw.trim().replace(/^["']|["']$/g, "").trim();
    if (!trimmed || EXTERNAL_OR_DYNAMIC_URL.test(trimmed) || TEMPLATE_INTERPOLATION.test(trimmed)) return null;
    const noQuery = trimmed.replace(/[?#].*$/, "").trim();
    if (!noQuery || EXTERNAL_OR_DYNAMIC_URL.test(noQuery)) return null;
    try {
        return decodeURIComponent(noQuery);
    } catch {
        return noQuery;
    }
}

function extractHtmlBaseHref(maskedHtml: string): string | null {
    // Mask script/style interiors so strings inside inline JS do not fake a <base> tag.
    const tagsOnly = maskedHtml
        .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, m => m.replace(/[^\n]/g, " "))
        .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, m => m.replace(/[^\n]/g, " "));
    const baseTag = /<base\b([^>]*)>/i.exec(tagsOnly);
    if (!baseTag) return null;
    const hrefMatch = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>"']+))/i.exec(baseTag[1]);
    const raw = hrefMatch ? (hrefMatch[1] ?? hrefMatch[2] ?? hrefMatch[3] ?? "").trim() : "";
    if (!raw || /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(raw)) return null;
    return raw;
}

function normalizeHtmlSpec(spec: string, baseHref: string | null): string {
    if (spec.startsWith("/")) return spec;
    if (baseHref) {
        const base = baseHref.endsWith("/") ? baseHref : `${baseHref}/`;
        const joined = path.posix.normalize(base + spec);
        return joined.startsWith("/") ? joined : `./${joined}`;
    }
    if (spec.startsWith("./") || spec.startsWith("../")) return spec;
    return `./${spec}`;
}

function parseTagAttrs(attrBlock: string): Map<string, string> {
    const attrs = new Map<string, string>();
    const attrRe = /([A-Za-z_:][\w:.-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>"'=]+)))?/g;
    let m: RegExpExecArray | null;
    while ((m = attrRe.exec(attrBlock)) !== null) {
        const key = m[1].toLowerCase();
        if (!attrs.has(key)) {
            attrs.set(key, m[2] ?? m[3] ?? m[4] ?? "");
        }
    }
    return attrs;
}

/**
 * Extract code/stylesheet dependencies from `.html`/`.htm` and `.css` files
 * for `repo-map.ts` (`DependencyGraph`: `importedBy`, `inDegree`, `findDependents`).
 */
export function extractWebImports(content: string, ext: string): string[] {
    const lowerExt = ext.toLowerCase();
    const out = new Set<string>();

    if (lowerExt === ".html" || lowerExt === ".htm") {
        const masked = maskHtmlComments(content);
        const baseHref = extractHtmlBaseHref(masked);

        // Extract inline <script> blocks first (and mask them before scanning HTML tags).
        const scriptBlockRe = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
        let sm: RegExpExecArray | null;
        while ((sm = scriptBlockRe.exec(masked)) !== null) {
            const attrs = parseTagAttrs(sm[1]);
            const src = attrs.get("src");
            if (src) {
                const cleaned = cleanLocalUrl(src);
                if (cleaned) out.add(normalizeHtmlSpec(cleaned, baseHref));
            }
            const body = sm[2];
            if (body && body.trim()) {
                for (const m of body.matchAll(/(?:from\s+["']([^"']+)["']|import\s*\(\s*["']([^"']+)["']\s*\)|^\s*import\s+["']([^"']+)["'])/gm)) {
                    const spec = cleanLocalUrl(m[1] ?? m[2] ?? m[3] ?? "");
                    if (spec) out.add(normalizeHtmlSpec(spec, baseHref));
                }
            }
        }

        const blank = (text: string): string => text.replace(/[^\n]/g, " ");
        const style = /<style\b[^>]*>([\s\S]*?)<\/style>/gi;
        const withStyles = masked.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, blank);
        for (const [, css] of withStyles.matchAll(style)) {
            for (const imp of extractWebImports(css, ".css")) out.add(imp);
        }
        const withoutScripts = withStyles.replace(style, blank);

        const tagRe = /<(script|link)\b([^>]*)>/gi;
        let tm: RegExpExecArray | null;
        while ((tm = tagRe.exec(withoutScripts)) !== null) {
            const tag = tm[1].toLowerCase();
            const attrs = parseTagAttrs(tm[2]);
            if (tag === "script") {
                const src = attrs.get("src");
                const cleaned = src ? cleanLocalUrl(src) : null;
                if (cleaned) out.add(normalizeHtmlSpec(cleaned, baseHref));
            } else if (tag === "link") {
                const href = attrs.get("href");
                const relTokens = (attrs.get("rel") ?? "").toLowerCase().split(/\s+/).filter(Boolean);
                const isCodeOrStyle = relTokens.some(r => r === "stylesheet" || r === "modulepreload" || r === "preload")
                    || (href ? /\.(?:css|[cm]?[jt]sx?)(?:[?#]|$)/i.test(href) : false);
                if (href && isCodeOrStyle) {
                    const cleaned = cleanLocalUrl(href);
                    if (cleaned) out.add(normalizeHtmlSpec(cleaned, baseHref));
                }
            }
        }
    } else if (lowerExt === ".css") {
        const masked = maskCssComments(content);
        const importRe = /@import\s+(?:url\(\s*(?:"([^"]+)"|'([^']+)'|([^)\s"']+))\s*\)|"([^"]+)"|'([^']+)')/gi;
        let m: RegExpExecArray | null;
        while ((m = importRe.exec(masked)) !== null) {
            const raw = m[1] ?? m[2] ?? m[3] ?? m[4] ?? m[5] ?? "";
            const cleaned = cleanLocalUrl(raw);
            if (cleaned) {
                out.add(cleaned.startsWith("/") || cleaned.startsWith("./") || cleaned.startsWith("../") ? cleaned : `./${cleaned}`);
            }
        }
    }

    return [...out].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function resolveCandidateOnDisk(root: string, fromFileAbs: string, spec: string, baseHref: string | null): string | null {
    const fileDirRel = path.relative(root, path.dirname(fromFileAbs)).replace(/\\/g, "/");
    let joinedRel: string;
    if (spec.startsWith("/")) {
        joinedRel = spec.slice(1);
    } else if (baseHref) {
        const baseClean = baseHref.startsWith("/") ? baseHref.slice(1) : path.posix.join(fileDirRel, baseHref);
        joinedRel = path.posix.join(baseClean, spec);
    } else {
        joinedRel = path.posix.join(fileDirRel === "" ? "." : fileDirRel, spec);
    }
    const normalizedRel = path.posix.normalize(joinedRel).replace(/^\.\//, "");
    if (normalizedRel.startsWith("..")) return null;
    try {
        safePath(root, normalizedRel);
    } catch {
        return null;
    }
    return normalizedRel;
}

/**
 * Check `.html`/`.htm` and `.css` source text for broken local asset links (404s):
 * `<script src>`, `<link href>`, `<img src>`, `<source src>`, `<video src/poster>`,
 * `<audio src>`, CSS `@import`, and CSS `url(...)`.
 */
export function checkBrokenWebAssets(root: string, filePath: string, content: string, maxResults = 15): BrokenWebAsset[] {
    const ext = path.extname(filePath).toLowerCase();
    const absFile = path.isAbsolute(filePath) ? filePath : path.resolve(root, filePath);
    const broken: BrokenWebAsset[] = [];
    const seen = new Set<string>();

    const recordIfMissing = (rawRef: string, offset: number, tag: string, textForLines: string, baseHref: string | null) => {
        if (broken.length >= maxResults) return;
        const cleaned = cleanLocalUrl(rawRef);
        if (!cleaned) return;
        const resolvedRel = resolveCandidateOnDisk(root, absFile, cleaned, baseHref);
        if (!resolvedRel) return;
        const key = `${resolvedRel}\0${tag}`;
        if (seen.has(key)) return;
        const absTarget = path.resolve(root, resolvedRel);
        if (fs.existsSync(absTarget)) return;
        // Common static-site root mounts (`public/`, `static/`, `dist/`): check if served from `public/`
        const publicAlt = path.resolve(root, "public", resolvedRel);
        const staticAlt = path.resolve(root, "static", resolvedRel);
        if (cleaned.startsWith("/") && (fs.existsSync(publicAlt) || fs.existsSync(staticAlt))) return;
        seen.add(key);
        broken.push({
            ref: rawRef.trim(),
            resolvedRel,
            line: lineAtOffset(textForLines, offset),
            tag,
        });
    };

    if (ext === ".html" || ext === ".htm") {
        const masked = maskHtmlComments(content)
            .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, full => {
                const open = full.slice(0, full.indexOf(">") + 1), close = "</script>";
                return open + " ".repeat(full.length - open.length - close.length) + close;
            });
        const baseHref = extractHtmlBaseHref(masked);
        const tagRe = /<(script|link|img|source|video|audio)\b([^>]*)>/gi;
        let m: RegExpExecArray | null;
        while ((m = tagRe.exec(masked)) !== null) {
            const tag = m[1].toLowerCase();
            const attrs = parseTagAttrs(m[2]);
            if (tag === "link") {
                const relTokens = (attrs.get("rel") ?? "").toLowerCase().split(/\s+/).filter(Boolean);
                const checkable = relTokens.some(r =>
                    r === "stylesheet" || r === "icon" || r === "preload" || r === "modulepreload" || r === "manifest" || r === "apple-touch-icon");
                const href = attrs.get("href");
                if (checkable && href) recordIfMissing(href, m.index, `<link rel="${relTokens.join(" ")}">`, masked, baseHref);
            } else {
                const src = attrs.get("src"), poster = attrs.get("poster"), srcset = attrs.get("srcset");
                if (src) recordIfMissing(src, m.index, `<${tag} src>`, masked, baseHref);
                if (tag === "video" && poster) recordIfMissing(poster, m.index, "<video poster>", masked, baseHref);
                if ((tag === "img" || tag === "source") && srcset) {
                    for (const entry of srcset.split(",")) {
                        const urlPart = entry.trim().split(/\s+/)[0];
                        if (urlPart) recordIfMissing(urlPart, m.index, `<${tag} srcset>`, masked, baseHref);
                    }
                }
            }
        }
    } else if (ext === ".css") {
        const masked = maskCssComments(content);
        const importRe = /@import\s+(?:url\(\s*(?:"([^"]+)"|'([^']+)'|([^)\s"']+))\s*\)|"([^"]+)"|'([^']+)')/gi;
        let m: RegExpExecArray | null;
        while ((m = importRe.exec(masked)) !== null) {
            const raw = m[1] ?? m[2] ?? m[3] ?? m[4] ?? m[5] ?? "";
            recordIfMissing(raw, m.index, "@import", masked, null);
        }
        const urlRe = /\burl\(\s*(?:"([^"]+)"|'([^']+)'|([^)\s"']+))\s*\)/gi;
        while ((m = urlRe.exec(masked)) !== null) {
            const raw = m[1] ?? m[2] ?? m[3] ?? "";
            recordIfMissing(raw, m.index, "url()", masked, null);
        }
    }

    return broken;
}

/**
 * Scan static media files in the project and identify assets never referenced
 * by basename or relative path in any source/markup/JSON/Markdown file.
 */
export function findUnreferencedMediaAssets(
    root: string,
    ignorePatterns: ReadonlyArray<string>,
    maxAssets = 50,
): { assets: Array<{ relPath: string; bytes: number }>; totalBytes: number; totalCount: number } {
    const isIgnored = picomatch([...ignorePatterns]);
    const mediaFiles: Array<{ relPath: string; basename: string; bytes: number }> = [];
    const textFiles: string[] = [];
    // Include the formats used by static-site generators and deployment metadata.
    // A media file can be referenced from any of these without appearing in an
    // HTML/CSS/JS source file (for example a Jinja partial or a manifest icon).
    const TEXT_REF_EXTS = new Set([
        ".html", ".htm", ".css", ".scss", ".less", ".js", ".jsx", ".mjs", ".cjs",
        ".ts", ".tsx", ".mts", ".cts", ".json", ".webmanifest", ".yml", ".yaml",
        ".md", ".mdx", ".vue", ".svelte", ".astro", ".njk", ".jinja", ".jinja2",
        ".twig", ".hbs", ".handlebars", ".mustache", ".liquid", ".ejs", ".erb", ".php",
    ]);

    const walk = (dir: string) => {
        let entries: fs.Dirent[];
        try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
        for (const entry of entries) {
            if (entry.name.startsWith(".")) continue;
            const full = path.join(dir, entry.name);
            const rel = path.relative(root, full).replace(/\\/g, "/");
            if (entry.isDirectory()) {
                if (!isIgnored(entry.name) && !isIgnored(rel) && !isIgnored(rel + "/")) walk(full);
                continue;
            }
            if (entry.isSymbolicLink() || isIgnored(rel) || isIgnored(entry.name) || isSensitivePath(full)) continue;
            const ext = path.extname(entry.name).toLowerCase();
            if (MEDIA_EXTS.has(ext)) {
                try {
                    const st = fs.statSync(full);
                    mediaFiles.push({ relPath: rel, basename: entry.name, bytes: st.size });
                } catch { /* skip */ }
            } else if (TEXT_REF_EXTS.has(ext)) {
                textFiles.push(full);
            }
        }
    };
    walk(root);
    if (mediaFiles.length === 0) return { assets: [], totalBytes: 0, totalCount: 0 };

    // Build a fast set of referenced basenames across all text files (conservative: avoids false positives).
    const neededBasenames = new Set(mediaFiles.map(m => m.basename));
    const referencedBasenames = new Set<string>();
    // Browsers request a root favicon even when no source file declares it.
    // Static-site conventions also serve public/static files at the URL root.
    for (const media of mediaFiles) {
        const relParts = media.relPath.split("/");
        const inConventionalRoot = relParts.length === 1 ||
            (relParts.length === 2 && /^(?:public|static)$/i.test(relParts[0]));
        if (inConventionalRoot && media.basename.toLowerCase() === "favicon.ico") {
            referencedBasenames.add(media.basename);
        }
    }
    for (const tf of textFiles) {
        let content: string;
        try {
            if (fs.statSync(tf).size > 2 * 1024 * 1024) continue;
            content = fs.readFileSync(tf, "utf8");
        } catch { continue; }
        for (const base of neededBasenames) {
            if (content.includes(base)) {
                referencedBasenames.add(base);
                neededBasenames.delete(base);
            }
        }
        if (neededBasenames.size === 0) break;
    }

    const unused = mediaFiles
        .filter(m => !referencedBasenames.has(m.basename))
        .sort((a, b) => b.bytes - a.bytes || a.relPath.localeCompare(b.relPath));
    const totalBytes = unused.reduce((sum, a) => sum + a.bytes, 0);
    return {
        assets: unused.slice(0, maxAssets).map(({ relPath, bytes }) => ({ relPath, bytes })),
        totalBytes,
        totalCount: unused.length,
    };
}

function camelToKebab(s: string): string {
    return s.replace(/[A-Z]/g, ch => `-${ch.toLowerCase()}`);
}

function kebabToCamel(s: string): string {
    return s.replace(/-[a-z0-9]/gi, pair => pair[1].toUpperCase());
}

export function looksLikeWebSelectorQuery(raw: string): boolean {
    const trimmed = raw.trim();
    if (!trimmed) return false;
    if (/^[.#][A-Za-z_-][\w-]*$/.test(trimmed)) return true;
    if (/^\[?data-[A-Za-z0-9_-]+\]?$/i.test(trimmed)) return true;
    // BEM (`block__elem`, `block--mod`) or kebab-case (`gallery-card`, `verify-layout`)
    if (/^[A-Za-z][\w]*(?:__|--|-)[A-Za-z0-9_-]+$/.test(trimmed)) return true;
    return false;
}

/**
 * Find exact cross-file occurrences of a CSS class, DOM ID, or `data-*` attribute
 * across HTML, CSS, and JS/TS files in the indexed workspace (`fgCache`).
 */
export async function findWebSelectorReferences(
    engine: NrekiEngine,
    root: string,
    rawSelector: string,
    options?: { excludePaths?: ReadonlySet<string>; maxHits?: number },
): Promise<WebSelectorHit[]> {
    const cache = engine.fgCache;
    if (!cache) return [];
    await engine.ensureIndexed();

    const trimmed = rawSelector.trim().replace(/^\[|\]$/g, "");
    const kind: "class" | "id" | "data" | "either" =
        trimmed.startsWith(".") ? "class"
        : trimmed.startsWith("#") ? "id"
        : /^data-[A-Za-z0-9_-]+$/i.test(trimmed) ? "data"
        : "either";
    const bare = kind === "class" || kind === "id" ? trimmed.slice(1) : trimmed;
    if (bare.length < 2) return [];

    const maxHits = options?.maxHits ?? 200;
    const esc = escapeRegExp(bare);
    const cssClassOrIdRe = kind === "class"
        ? new RegExp(`\\.${esc}(?![\\w-])`)
        : kind === "id"
            ? new RegExp(`#${esc}(?![\\w-])`)
            : kind === "data"
                ? new RegExp(`\\[\\s*${esc}(?:\\s*[~|^$*]?=|\\s*\\])`, "i")
                : new RegExp(`[.#]${esc}(?![\\w-])`);

    const htmlClassTokenRe = new RegExp(`\\bclass\\s*=\\s*(?:"[^"]*?(?<![\\w-])${esc}(?![\\w-])[^"]*"|'[^']*?(?<![\\w-])${esc}(?![\\w-])[^']*')`, "i");
    const htmlIdTokenRe = new RegExp(`\\b(?:id|for|aria-labelledby|aria-controls|aria-describedby)\\s*=\\s*(?:"${esc}"|'${esc}'|${esc}(?=[\\s>]))`, "i");
    const htmlDataAttrRe = new RegExp(`(?<![\\w-])${esc}(?=[\\s=>])`, "i");

    const datasetProp = kind === "data" ? kebabToCamel(bare.slice(5)) : "";
    // Calls and attributes that take class names, so a word in their string
    // arguments is a class: `classList.add("active")`, `className = "btn active"`.
    const classContext = `(?:classList\\.(?:add|remove|toggle|contains|replace)|getElementsByClassName|className\\b|` +
        `\\bclass\\s*=|setAttribute\\s*\\(\\s*["'\`]class["'\`]|\\b(?:clsx|classnames|classNames)\\s*\\()`;
    const jsLineRe = kind === "data"
        ? new RegExp(`(?:(?<![\\w-])${esc}(?![\\w-])|\\.dataset\\.${escapeRegExp(datasetProp)}\\b)`)
        : kind === "id"
            ? new RegExp(`(?:getElementById\\s*\\(\\s*["'\`]${esc}["'\`]|#${esc}(?![\\w-])|\\bid\\s*[:=]\\s*["'\`]${esc}["'\`])`)
            : new RegExp(
                // Outside a string, a dot attached to an identifier, call,
                // index or optional chain is a property read: `state.active`,
                // `getState().active`, `items[0].active`, `state?.active`.
                // CSS-in-JS lines such as `&.active {` keep matching.
                `(?:(?<![\\w$?)\\]])\\.${esc}(?![\\w-])|` +
                `${classContext}[^\\n]*?["'\`][^"'\`\\n]*(?<![\\w-])${esc}(?![\\w-])` +
                (kind === "either"
                    ? `|getElementById\\s*\\(\\s*["'\`]${esc}["'\`]|\\bid\\s*[:=]\\s*["'\`]${esc}["'\`]`
                    : "") +
                `)`,
            );
    // A bare word inside any other string ("btn active", status === "active")
    // may be a class list or plain data, so it is reported for review only.
    const jsBareWordRe = kind === "class" || kind === "either"
        ? new RegExp(`["'\`](?:[^"'\`\\n]*\\s)?${esc}(?:\\s[^"'\`\\n]*)?["'\`]`)
        : null;
    // Inside a same-line string literal every dot-class is a selector, also in
    // a compound one such as `querySelector("li.active")`, which the
    // property-read guard above has to reject outside strings.
    const jsStringSelectorRe = kind === "class" ? new RegExp(`\\.${esc}(?![\\w-])`)
        : kind === "either" ? new RegExp(`[.#]${esc}(?![\\w-])`)
            : null;
    const inJsString = (line: string): boolean => {
        if (!jsStringSelectorRe) return false;
        for (const literal of line.matchAll(/(["'`])((?:\\.|(?!\1)[^\\\n])*)\1/g)) {
            if (jsStringSelectorRe.test(literal[2])) return true;
        }
        return false;
    };

    const mentions = (s: string): boolean => s.includes(bare) || (datasetProp !== "" && s.includes(datasetProp));
    // One line of a page: attribute rules (and selectors written in attribute
    // values) inside tags, the CSS grammar inside <style>, the JS rules inside
    // <script>. Visible text is never a reference.
    const htmlLineRefers = (tagView: string, styleView: string, scriptView: string): boolean => {
        if (mentions(tagView)) {
            const inTag = kind === "class" ? htmlClassTokenRe.test(tagView) || cssClassOrIdRe.test(tagView)
                : kind === "id" ? htmlIdTokenRe.test(tagView) || cssClassOrIdRe.test(tagView)
                    : kind === "data" ? htmlDataAttrRe.test(tagView)
                        : htmlClassTokenRe.test(tagView) || htmlIdTokenRe.test(tagView) || cssClassOrIdRe.test(tagView);
            if (inTag) return true;
        }
        if (styleView.includes(bare) && cssClassOrIdRe.test(styleView)) return true;
        return mentions(scriptView) && (jsLineRe.test(scriptView) || inJsString(scriptView));
    };

    const seenLine = new Set<string>();
    const pagesRead = new Set<string>();
    const hits: WebSelectorHit[] = [];

    for (let i = 0; i < cache.size && hits.length < maxHits; i++) {
        const absPath = cache.paths[i];
        if (!absPath || isSensitivePath(absPath)) continue;
        if (options?.excludePaths?.has(absPath)) continue;
        const raw = cache.rawCodes[i];
        if (!raw.includes(bare) && !(datasetProp && raw.includes(datasetProp))) continue;

        const ext = path.extname(absPath).toLowerCase();
        const isHtml = ext === ".html" || ext === ".htm";
        const isCss = ext === ".css" || ext === ".scss" || ext === ".less";
        const isJs = /^\.[cm]?[jt]sx?$/.test(ext);
        if (!isHtml && !isCss && !isJs) continue;

        const rel = path.relative(root, absPath).replace(/\\/g, "/");
        if (rel.startsWith("..")) continue;

        if (isHtml) {
            // The whole page, once, from disk: which part of a line is a tag,
            // <style> or <script> depends on the lines before it.
            if (pagesRead.has(absPath)) continue;
            const page = readSmallText(absPath);
            if (page !== null) {
                pagesRead.add(absPath);
                const views = htmlContextLines(page);
                const physical = page.split("\n");
                for (let ln = 0; ln < physical.length && hits.length < maxHits; ln++) {
                    const lineText = physical[ln];
                    if (!mentions(lineText) || !htmlLineRefers(views.tags[ln], views.style[ln], views.script[ln])) continue;
                    const lineKey = `${rel}\0${ln + 1}`;
                    if (seenLine.has(lineKey)) continue;
                    seenLine.add(lineKey);
                    hits.push({ file: rel, absPath, line: ln + 1, layer: "html", context: lineText.trim().slice(0, 140), confidence: "high" });
                }
                continue;
            }
            // Over 2 MB or unreadable: the indexed chunk's lines, as before.
        }

        const lines = raw.split("\n");
        const startLine = cache.startLines[i];
        for (let ln = 0; ln < lines.length && hits.length < maxHits; ln++) {
            const lineText = lines[ln];
            if (!lineText.includes(bare) && !(datasetProp && lineText.includes(datasetProp))) continue;
            const lineNum = startLine + ln;
            const lineKey = `${rel}\0${lineNum}`;
            if (seenLine.has(lineKey)) continue;

            let matchedLayer: "html" | "css" | "js" | null = null;
            let confidence: WebSelectorHit["confidence"] = "high";
            if (isCss) {
                if (cssClassOrIdRe.test(lineText)) matchedLayer = "css";
            } else if (isHtml) {
                if (kind === "class" && (htmlClassTokenRe.test(lineText) || cssClassOrIdRe.test(lineText))) matchedLayer = "html";
                else if (kind === "id" && (htmlIdTokenRe.test(lineText) || cssClassOrIdRe.test(lineText))) matchedLayer = "html";
                else if (kind === "data" && htmlDataAttrRe.test(lineText)) matchedLayer = "html";
                else if (kind === "either" && (htmlClassTokenRe.test(lineText) || htmlIdTokenRe.test(lineText) || cssClassOrIdRe.test(lineText))) {
                    matchedLayer = "html";
                }
            } else if (isJs) {
                const trimmedLine = lineText.trim();
                if (!trimmedLine.startsWith("//") && !trimmedLine.startsWith("*")) {
                    if (jsLineRe.test(lineText) || inJsString(lineText)) matchedLayer = "js";
                    else if (jsBareWordRe?.test(lineText)) {
                        matchedLayer = "js";
                        confidence = "review";
                    }
                }
            }

            if (matchedLayer) {
                seenLine.add(lineKey);
                hits.push({
                    file: rel,
                    absPath,
                    line: lineNum,
                    layer: matchedLayer,
                    context: lineText.trim().slice(0, 140),
                    confidence,
                });
            }
        }
    }

    return hits.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
}

/** Extract `.class` and `#id` tokens defined in CSS rule headers inside `cssSnippet`. */
export function extractCssDefinedSelectors(cssSnippet: string): Set<string> {
    const tokens = new Set<string>();
    const masked = maskCssComments(cssSnippet);
    // Match selector headers preceding `{`, skipping `@media` / `@keyframes` / `@supports` wrappers.
    for (const m of masked.matchAll(/([^{};]+)\{/g)) {
        const header = m[1].trim();
        if (!header || header.startsWith("@") || /^(?:from|to|\d+%)$/i.test(header)) continue;
        const stripped = header.replace(/\[[^\]]*\]|"[^"]*"|'[^']*'/g, " ");
        for (const tok of stripped.matchAll(/([.#][A-Za-z_-][\w-]*)/g)) {
            tokens.add(tok[1]);
        }
        for (const dataAttr of header.matchAll(/\[\s*(data-[A-Za-z0-9_-]+)/gi)) {
            tokens.add(dataAttr[1].toLowerCase());
        }
    }
    return tokens;
}

/** Extract `#id` and `.class` tokens on HTML elements inside `htmlSnippet`. */
export function extractHtmlDefinedIds(htmlSnippet: string): Set<string> {
    const ids = new Set<string>();
    const masked = maskHtmlComments(htmlSnippet);
    for (const m of masked.matchAll(/\bid\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>"']+))/gi)) {
        const id = (m[1] ?? m[2] ?? m[3] ?? "").trim();
        if (id) ids.add(`#${id}`);
    }
    return ids;
}

/**
 * Collect every CSS selector token still defined in unedited `.css`/`.scss`/`.less`
 * stylesheets or inline `<style>` blocks across the indexed workspace.
 * Prevents false-positive `[WEB BLAST RADIUS]` alerts when an override rule in
 * one stylesheet drops a shared class (e.g. `.eyebrow` or `.is-active`) that is
 * still defined in `base.css`.
 */
export async function collectRemainingWorkspaceCssSelectors(
    engine: NrekiEngine,
    editedAbsPaths: ReadonlySet<string>,
    candidates: ReadonlySet<string>,
): Promise<Set<string>> {
    const stillDefined = new Set<string>();
    if (candidates.size === 0) return stillDefined;
    const cache = engine.fgCache;
    if (!cache) return stillDefined;
    await engine.ensureIndexed();

    const normPath = (p: string): string => {
        const resolved = path.resolve(p).replace(/\\/g, "/");
        return process.platform === "win32" ? resolved.toLowerCase() : resolved;
    };
    const editedNorm = new Set([...editedAbsPaths].map(normPath));
    const bareCandidates = [...candidates].map(sel => ({
        sel,
        bare: sel.startsWith(".") || sel.startsWith("#") ? sel.slice(1) : sel,
    }));

    const candidateFiles = new Set<string>();
    for (let i = 0; i < cache.size; i++) {
        const absPath = cache.paths[i];
        if (!absPath || editedNorm.has(normPath(absPath)) || isSensitivePath(absPath)) continue;
        const ext = path.extname(absPath).toLowerCase();
        const isStyle = ext === ".css" || ext === ".scss" || ext === ".less";
        const isHtml = ext === ".html" || ext === ".htm";
        if (!isStyle && !isHtml) continue;
        const raw = cache.rawCodes[i];
        if (bareCandidates.some(({ bare }) => raw.includes(bare))) {
            candidateFiles.add(absPath);
        }
    }

    for (const fileAbs of candidateFiles) {
        const content = readSmallText(fileAbs);
        if (content === null) continue;
        for (const tok of selectorsDefinedIn(fileAbs, content)) {
            if (candidates.has(tok)) stillDefined.add(tok);
        }
        if (stillDefined.size === candidates.size) break;
    }

    return stillDefined;
}

/** The `.class`, `#id` and `data-*` tokens a file's own rules define: a stylesheet's rules, or a page's `<style>` blocks. */
export function selectorsDefinedIn(fileAbs: string, content: string): Set<string> {
    const ext = path.extname(fileAbs).toLowerCase();
    if (ext !== ".html" && ext !== ".htm") return extractCssDefinedSelectors(content);
    const defined = new Set<string>();
    for (const sm of maskHtmlComments(content).matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)) {
        for (const tok of extractCssDefinedSelectors(sm[1])) defined.add(tok);
    }
    return defined;
}

const READ_STYLE_FILE = /\.(?:css|scss|less)$/i;
const SCRIPT_FILE = /\.[cm]?[jt]sx?$/i;
/** Files that can carry styles in a syntax `extractCssDefinedSelectors` does not read. */
const UNREAD_STYLE_FILE = /\.(?:sass|styl|stylus|pcss|postcss|vue|svelte|astro|mdx)$/i;
const REMOTE_URL = /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i;
/** Server or client templating: the page's real <head> may come from another file. */
const PAGE_TEMPLATE = /\{\{|\{%|<%|<\?(?:php|=)|<!--\s*#\s*include\b/i;
/** Stylesheets added at run time. */
const RUNTIME_STYLES = /createElement\(\s*["'`](?:link|style)["'`]|\.rel\s*=\s*["'`]stylesheet|insertRule\s*\(|adoptedStyleSheets|new\s+CSSStyleSheet\b/;
const JS_IMPORT_SPEC = /\bfrom\s*["']([^"'\n]+)["']|\brequire\s*\(\s*["']([^"'\n]+)["']\s*\)|\bimport\s*\(\s*["']([^"'\n]+)["']\s*\)|^\s*import\s*["']([^"'\n]+)["']/gm;
const MODULE_SUFFIXES = [".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".mts", ".cts"];

function isFile(absPath: string): boolean {
    try {
        return fs.statSync(absPath).isFile();
    } catch {
        return false;
    }
}

/** A path that names a stylesheet, a script, or a module without an extension. */
function namesStyleOrScript(spec: string): boolean {
    const file = spec.replace(/[?#].*$/, "");
    return READ_STYLE_FILE.test(file) || SCRIPT_FILE.test(file) || UNREAD_STYLE_FILE.test(file) || !/\.[A-Za-z0-9]+$/.test(file);
}

/** A script's local import, resolved as bundlers do: as written, with an extension, as a folder index, or `.js` written for `.ts`. */
function resolveModuleFile(root: string, fromAbs: string, spec: string): string | null {
    const base = resolveCandidateOnDisk(root, fromAbs, spec, null);
    if (base === null) return null;
    const candidates = [
        base,
        ...MODULE_SUFFIXES.map(ext => base + ext),
        ...MODULE_SUFFIXES.map(ext => `${base}/index${ext}`),
        base.replace(/\.([mc]?)js(x?)$/i, ".$1ts$2"),
    ];
    return candidates.find(rel => isFile(path.join(root, rel))) ?? null;
}

/** Every `@import` URL of a stylesheet, local or remote; null when one is written in a form this does not read. */
function cssImportUrls(css: string): string[] | null {
    const masked = maskCssComments(css);
    if (/@(?:use|forward)\b/.test(masked)) return null; // Sass modules
    const urls: string[] = [];
    for (const m of masked.matchAll(/@import\b([^;]*)/gi)) {
        const u = /^\s*(?:url\(\s*(?:"([^"]+)"|'([^']+)'|([^)\s"']+))\s*\)|"([^"]+)"|'([^']+)')/i.exec(m[1]);
        const raw = u ? (u[1] ?? u[2] ?? u[3] ?? u[4] ?? u[5] ?? "").trim() : "";
        if (!raw) return null;
        urls.push(raw);
    }
    return urls;
}

interface LoadFacts {
    /** What the file's own rules define (a page: its `<style>` blocks). */
    defines: ReadonlySet<string>;
    /** The local stylesheets and scripts it loads, project-relative POSIX. */
    loads: string[];
    /** False when it may load styles this cannot see: a path that does not resolve, a package, a template, a sheet added at run time. */
    known: boolean;
}

/**
 * Whether a page still gets a selector that an edit removed from one
 * stylesheet (audit 2026-12-03 F12). Only what the page loads counts: its own
 * `<style>`, its `<link>`ed sheets and their `@import`s, and the CSS its
 * scripts import, read from the files as they are now. A sheet that defines
 * the selector but that the page never loads does not keep it.
 *
 * When what a page loads cannot be fully known (a path that does not resolve,
 * as with a web root other than the project root; a package or alias import; a
 * templated page; a component file NREKI does not read; a file over 2 MB), the
 * page counts as keeping the selector: no warning rests on a partial view.
 */
export class PageStyleCoverage {
    private readonly facts = new Map<string, LoadFacts | null>();
    private readonly styledByPage = new Map<string, string[] | null>();

    /** @param edited the edited files' content after the edit, by project-relative POSIX path */
    constructor(
        private readonly root: string,
        private readonly edited: ReadonlyMap<string, string>,
    ) {}

    /** True when `page` (project-relative POSIX) still gets `selector`, or when what it loads cannot be fully known. */
    keeps(page: string, selector: string): boolean {
        let styled = this.styledByPage.get(page);
        if (styled === undefined) {
            styled = this.walk(page);
            this.styledByPage.set(page, styled);
        }
        if (styled === null) return true;
        return styled.some(file => this.factsOf(file)?.defines.has(selector) ?? true);
    }

    /** The page and every stylesheet it loads, directly or through `@import` and script imports; null when not fully known. */
    private walk(page: string): string[] | null {
        const styled = [page];
        const seen = new Set([page]);
        const queue = [page];
        for (let file = queue.shift(); file !== undefined; file = queue.shift()) {
            const facts = this.factsOf(file);
            if (facts === null || !facts.known || seen.size > 2000) return null;
            for (const next of facts.loads) {
                if (seen.has(next)) continue;
                seen.add(next);
                if (READ_STYLE_FILE.test(next)) styled.push(next);
                queue.push(next);
            }
        }
        return styled;
    }

    private factsOf(file: string): LoadFacts | null {
        if (this.facts.has(file)) return this.facts.get(file) ?? null;
        const abs = path.join(this.root, file);
        const text = this.edited.get(file) ?? (isSensitivePath(abs) ? null : readSmallText(abs));
        const facts = text === null ? null : this.read(abs, text);
        this.facts.set(file, facts);
        return facts;
    }

    private read(abs: string, text: string): LoadFacts {
        const ext = path.extname(abs).toLowerCase();
        const loads: string[] = [];
        let known = true;
        const take = (target: string | null, spec: string): void => {
            if (target !== null && (READ_STYLE_FILE.test(target) || SCRIPT_FILE.test(target))) loads.push(target);
            else if (target !== null ? UNREAD_STYLE_FILE.test(target) : namesStyleOrScript(spec)) known = false;
        };
        const onDisk = (spec: string): string | null => {
            const target = resolveCandidateOnDisk(this.root, abs, spec, null);
            return target !== null && isFile(path.join(this.root, target)) ? target : null;
        };

        if (ext === ".html" || ext === ".htm") {
            if (PAGE_TEMPLATE.test(text) || RUNTIME_STYLES.test(text)) known = false;
            // Specs come back with <base href> applied, relative to the page's folder.
            for (const spec of extractWebImports(text, ext)) take(onDisk(spec), spec);
            return { defines: selectorsDefinedIn(abs, text), loads, known };
        }
        if (READ_STYLE_FILE.test(abs)) {
            const urls = cssImportUrls(text);
            if (urls === null) known = false;
            for (const raw of urls ?? []) {
                if (REMOTE_URL.test(raw)) continue;
                const spec = cleanLocalUrl(raw);
                if (spec === null) {
                    known = false; // an interpolated path
                    continue;
                }
                const relSpec = spec.startsWith("/") || spec.startsWith("./") || spec.startsWith("../") ? spec : `./${spec}`;
                take(onDisk(relSpec), relSpec);
            }
            return { defines: selectorsDefinedIn(abs, text), loads, known };
        }

        // A script: its static imports. A computed import path, a package or an alias may bring in anything.
        if (RUNTIME_STYLES.test(text) || /\b(?:import|require)\s*\((?!\s*["'])/.test(text)) known = false;
        for (const m of text.matchAll(JS_IMPORT_SPEC)) {
            const spec = (m[1] ?? m[2] ?? m[3] ?? m[4] ?? "").trim();
            if (REMOTE_URL.test(spec)) continue;
            if (!spec.startsWith("./") && !spec.startsWith("../") && !spec.startsWith("/")) {
                known = false;
                continue;
            }
            take(resolveModuleFile(this.root, abs, spec), spec);
        }
        return { defines: new Set<string>(), loads, known };
    }
}

/** True when an HTML document explicitly declares `<link rel="stylesheet">` dependencies. */
export function htmlDeclaresStylesheetLinks(absPath: string): boolean {
    try {
        if (fs.statSync(absPath).size > 2 * 1024 * 1024) return false;
        const masked = maskHtmlComments(fs.readFileSync(absPath, "utf8"));
        return /<link\b[^>]*\brel\s*=\s*(?:"[^"]*\bstylesheet\b[^"]*"|'[^']*\bstylesheet\b[^']*'|stylesheet\b)/i.test(masked);
    } catch {
        return false;
    }
}

export { camelToKebab };
