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

        const withoutScripts = masked
            .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, m => m.replace(/[^\n]/g, " "))
            .replace(/<style\b([^>]*)>([\s\S]*?)<\/style>/gi, (_full, _a, cssBody: string) => {
                for (const imp of extractWebImports(cssBody, ".css")) out.add(imp);
                return _full.replace(/[^\n]/g, " ");
            });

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
            .replace(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi, (full, attrs) => `<script${attrs}>` + " ".repeat(Math.max(0, full.length - `<script${attrs}></script>`.length)) + "</script>");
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
                if (checkable && attrs.get("href")) {
                    recordIfMissing(attrs.get("href")!, m.index, `<link rel="${relTokens.join(" ")}">`, masked, baseHref);
                }
            } else {
                const src = attrs.get("src");
                if (src) recordIfMissing(src, m.index, `<${tag} src>`, masked, baseHref);
                if (tag === "video" && attrs.get("poster")) {
                    recordIfMissing(attrs.get("poster")!, m.index, "<video poster>", masked, baseHref);
                }
                if ((tag === "img" || tag === "source") && attrs.get("srcset")) {
                    for (const entry of attrs.get("srcset")!.split(",")) {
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
    return s.replace(/-([a-z0-9])/gi, (_, ch: string) => ch.toUpperCase());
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

    const seenLine = new Set<string>();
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

export { camelToKebab };
