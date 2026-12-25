import { existsSync, statSync } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { safePath } from "./utils/path-jail.js";
import { type AuditEvent, findAuditBrowser, withAuditBrowser } from "./utils/audit-browser.js";
import { jsonAt } from "./utils/json.js";
import { auditLayout } from "./utils/audit-layout.js";
import { withAuditTarget } from "./utils/audit-target.js";
import { auditEgressPolicy, privateAuditsEnabled, startEgressProxy, stripBrackets } from "./utils/audit-egress.js";

const DEFAULT_AUDIT_VIEWPORTS: ReadonlyArray<{ width: number; height: number }> = [
    { width: 390, height: 844 },
    { width: 1440, height: 900 },
];

const PUBLIC_FONT_STYLESHEET_HOSTS = new Set([
    "fonts.googleapis.com",
    "fonts.gstatic.com",
    "use.typekit.net",
    "p.typekit.net",
    "fonts.bunny.net",
    "api.fontshare.com",
    "cdn.fontshare.com",
    "rsms.me",
]);

function displayUrl(url: string): string {
    try {
        const parsed = new URL(url);
        return (parsed.origin + parsed.pathname).slice(0, 200);
    } catch { return url.slice(0, 200); }
}

/** Reject loopback, RFC1918, CGNAT, link-local, unique-local IPv6, and internal hostnames. */
function isPublicHttpsUrl(u: URL): boolean {
    if (u.protocol !== "https:" || u.username || u.password) return false;
    const host = u.hostname.toLowerCase();
    if (!host || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") ||
        host.endsWith(".internal") || host.endsWith(".home.arpa")) {
        return false;
    }
    if (host.startsWith("[")) {
        if (host === "[::1]" || host === "[::]" || /^\[fe[89ab][0-9a-f]:/i.test(host) ||
            /^\[f[cd][0-9a-f]{2}:/i.test(host) || /^\[::ffff:/i.test(host)) {
            return false;
        }
        return true;
    }
    const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
    if (ipv4) {
        const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
        if (a === 0 || a === 10 || a === 127) return false;
        if (a === 169 && b === 254) return false;
        if (a === 192 && b === 168) return false;
        if (a === 172 && b >= 16 && b <= 31) return false;
        if (a === 100 && b >= 64 && b <= 127) return false;
    }
    return true;
}

/** True when a subresource request is a public HTTPS web-font binary or known font CSS stylesheet. */
export function isExternalFontRequest(request: string, resourceType?: string): boolean {
    try {
        const u = new URL(request);
        if (!isPublicHttpsUrl(u)) return false;
        if (resourceType === "Font") return true;
        if (resourceType === "Stylesheet" && PUBLIC_FONT_STYLESHEET_HOSTS.has(u.hostname.toLowerCase())) return true;
        if ((resourceType === undefined || resourceType === "Other") && /\.(?:woff2?|ttf|otf)$/i.test(u.pathname)) {
            return true;
        }
        if (resourceType === undefined && PUBLIC_FONT_STYLESHEET_HOSTS.has(u.hostname.toLowerCase())) return true;
        return false;
    } catch {
        return false;
    }
}

/** Keep a path-backed audit on its temporary HTTP origin, optionally permitting public HTTPS web fonts. */
export function isAuditRequestAllowed(
    target: string,
    request: string,
    options?: { allowExternalFonts?: boolean; resourceType?: string },
): boolean {
    try {
        const targetUrl = new URL(target);
        const requestUrl = new URL(request);
        if (["data:", "blob:", "about:"].includes(requestUrl.protocol)) return true;
        if (requestUrl.origin === targetUrl.origin) return true;
        if (options?.allowExternalFonts && isExternalFontRequest(request, options.resourceType)) {
            return true;
        }
        return false;
    } catch {
        return false;
    }
}

function resolveViewports(custom?: number[]): ReadonlyArray<{ width: number; height: number }> {
    if (!Array.isArray(custom) || custom.length === 0) return DEFAULT_AUDIT_VIEWPORTS;
    const seen = new Set<number>();
    const out: Array<{ width: number; height: number }> = [];
    for (const raw of custom) {
        const w = Math.round(Number(raw));
        if (!Number.isFinite(w) || w < 240 || w > 3840 || seen.has(w)) continue;
        seen.add(w);
        out.push({ width: w, height: w >= 1024 ? 900 : 844 });
        if (out.length >= 4) break;
    }
    return out.length > 0 ? out : DEFAULT_AUDIT_VIEWPORTS;
}

export interface WebAuditOptions {
    url?: string;
    path?: string;
    allow_remote?: boolean;
    allow_external_fonts?: boolean;
    viewports?: number[];
}

/**
 * What an audit call names (field report 2026-12-19): an http(s) URL passed as `path` is that URL (it used to be read
 * as a file path, `http:\localhost:8093`), a folder is its index.html, and the project folder without one means the
 * repo audit (null). Anything else is left to withAuditTarget's checks.
 */
export function resolveAuditTarget(root: string, target: WebAuditOptions): WebAuditOptions | null {
    if (target.url !== undefined || target.path === undefined) return target;
    const raw = target.path.trim();
    if (/^https?:\/\//i.test(raw)) return { ...target, path: undefined, url: raw };
    const isRoot = path.relative(path.resolve(root), path.resolve(root, raw)) === "";
    let folder: string | null = isRoot ? path.resolve(root) : null;
    if (!isRoot) {
        const jailed = safePath(root, raw);
        try { folder = statSync(jailed).isDirectory() ? jailed : null; } catch { folder = null; }
    }
    if (folder === null) return target;
    const index = path.join(folder, "index.html");
    if (existsSync(index)) return { ...target, path: index };
    if (isRoot) return null;
    throw new Error(`${raw} is a folder without index.html: give an .html file or an http(s) URL, or no path for the repo audit.`);
}

/** "host:port" of a URL as the egress proxy names a destination, default ports filled in; null without a host. */
function destinationOf(raw: string): string | null {
    try {
        const u = new URL(raw);
        if (!u.hostname) return null;
        return `${stripBrackets(u.hostname)}:${u.port || (u.protocol === "https:" || u.protocol === "wss:" ? "443" : "80")}`;
    } catch {
        return null;
    }
}

/**
 * The page's own requests the audit did not let through, by destination. The browser's background connections
 * (updates, sign-in, clock: about ten per run, whatever the page) are refused as well, but they are not the page's and
 * were the whole "Blocked: 11" of the field report 2026-12-19: they are never counted.
 */
function blockedLine(blocked: readonly string[], pageDestinations: ReadonlySet<string>, refused: ReadonlySet<string>): string[] {
    const destinations = new Set(blocked.map(destinationOf).filter((d): d is string => d !== null));
    for (const d of refused) if (pageDestinations.has(d)) destinations.add(d);
    const count = Math.max(blocked.length, destinations.size);
    if (count === 0) return [];
    const shown = [...destinations].slice(0, 5).join(", ") + (destinations.size > 5 ? ", …" : "");
    return [`Blocked by the audit's network policy, not checked: ${count} page request(s)${shown ? " to " + shown : ""}`];
}


export async function auditWebPage(root: string, target: WebAuditOptions): Promise<string> {
    const allowExternalFonts = target.allow_external_fonts === true;
    const viewports = resolveViewports(target.viewports);
    return withAuditTarget(root, target, async url => {
        const browser = findAuditBrowser(root);
        if (!browser) throw new Error("Install Chrome/Chromium or Edge, or set CHROME_BIN to its executable.");
        const loaded = new Set<string>();
        const requests = new Map<string, string>();
        const blockedByIsolationFonts = new Set<string>();
        // Requests the page made and the audit refused: they are not failures of the page.
        const deniedByPolicy = new Set<string>(), pageDestinations = new Set<string>();
        const blockedPage: string[] = [];
        let refusedNow = (): ReadonlySet<string> => new Set<string>();
        const isBlocked = (raw: string): boolean => {
            if (deniedByPolicy.has(raw)) return true;
            const destination = destinationOf(raw);
            return destination !== null && refusedNow().has(destination);
        };
        const consoleErrors: string[] = [], resourceErrors: string[] = [];
        let consoleCount = 0, resourceCount = 0, blockedFontCount = 0, lastActivity = 0;
        function onEvent({ method, params }: AuditEvent): void {
            if (method === "Page.lifecycleEvent" && params.name === "load" && params.loaderId) loaded.add(params.loaderId);
            if (method.startsWith("Network.")) lastActivity = Date.now();
            if (params.requestId && method === "Network.requestWillBeSent" && params.request) {
                requests.set(params.requestId, params.request.url);
                const destination = destinationOf(params.request.url);
                if (destination) pageDestinations.add(destination);
            }
            if (method === "Network.webSocketCreated" && params.url) {
                const destination = destinationOf(params.url);
                if (destination) pageDestinations.add(destination);
            }
            if (method === "Network.responseReceived" && params.response && params.response.status >= 400) {
                if (isBlocked(params.response.url)) blockedPage.push(params.response.url);
                else {
                    resourceCount++;
                    if (resourceErrors.length < 8) resourceErrors.push(params.response.status + " " + displayUrl(params.response.url));
                }
            }
            if (params.requestId && (method === "Network.loadingFailed" || method === "Network.loadingFinished")) {
                const reqUrl = requests.get(params.requestId) ?? "";
                if (method === "Network.loadingFailed" && !params.canceled) {
                    if (reqUrl && blockedByIsolationFonts.has(reqUrl)) {
                        blockedFontCount++;
                    } else if (reqUrl && isBlocked(reqUrl)) {
                        blockedPage.push(reqUrl);
                    } else {
                        resourceCount++;
                        if (resourceErrors.length < 8) {
                            resourceErrors.push(params.errorText + " " + displayUrl(reqUrl));
                        }
                    }
                }
                requests.delete(params.requestId);
            }
            if (method === "Runtime.exceptionThrown" || (method === "Runtime.consoleAPICalled" && ["error", "assert"].includes(params.type ?? ""))) {
                consoleCount++;
                if (consoleErrors.length < 8) {
                    const detail = params.exceptionDetails;
                    const text = detail?.exception?.description ?? detail?.text ??
                        (params.args ?? []).map(arg => String(arg.value ?? arg.description ?? "")).join(" ");
                    consoleErrors.push(text.split("\n")[0].slice(0, 220));
                }
            }
        }
        const targetUrl = new URL(url);
        const localTarget = targetUrl.hostname === "localhost" || targetUrl.hostname === "127.0.0.1" || targetUrl.hostname === "[::1]";
        // Where the browser may connect, checked on the address it really connects to
        // (audit 2026-12-03 F4): a local origin on loopback only (external fonts: public
        // HTTPS), a public origin that must stay public on every connection, or a private
        // staging host the operator allowed, pinned to its first addresses and port.
        // With external fonts, public HTTPS opens to the font CDNs and to the host of
        // each font request the request policy lets through (before the browser
        // connects): not to any public host, also for connections the policy does
        // not see, such as a worker's (audit 2026-12-04 B2).
        const fontHosts = new Set(PUBLIC_FONT_STYLESHEET_HOSTS);
        const egress = await startEgressProxy(await auditEgressPolicy(targetUrl, {
            allowExternalFonts,
            allowPrivate: !localTarget && privateAuditsEnabled(),
            publicHosts: host => fontHosts.has(host),
        }));
        refusedNow = egress.refused;
        const requestPolicy = localTarget
            ? (request: string, resourceType?: string): boolean => {
                const ok = isAuditRequestAllowed(url, request, { allowExternalFonts, resourceType });
                if (ok && allowExternalFonts && isExternalFontRequest(request, resourceType)) {
                    fontHosts.add(stripBrackets(new URL(request).hostname));
                }
                if (!ok && !allowExternalFonts && isExternalFontRequest(request, resourceType)) {
                    blockedByIsolationFonts.add(request);
                } else if (!ok) {
                    deniedByPolicy.add(request);
                }
                return ok;
            }
            : undefined;
        try { return await withAuditBrowser(browser, onEvent, async ({ send, signal }) => {
            await Promise.all([send("Runtime.enable"), send("Page.enable"), send("Network.enable")]);
            if (localTarget) await send("Fetch.enable", { patterns: [{ urlPattern: "*", requestStage: "Request" }] });
            await send("Page.setLifecycleEventsEnabled", { enabled: true });
            const firstVp = viewports[0];
            await send("Emulation.setDeviceMetricsOverride", {
                width: firstVp.width, height: firstVp.height, deviceScaleFactor: 1, mobile: false,
            });
            const nav = await send("Page.navigate", { url });
            if (typeof nav.errorText === "string" && nav.errorText) throw new Error("Navigation failed: " + nav.errorText);
            const { loaderId } = nav;
            const pending = (): boolean => typeof loaderId === "string" && loaderId !== "" && !loaded.has(loaderId);
            const started = Date.now();
            while (pending() && Date.now() - started < 10_000) {
                await delay(50, undefined, { signal });
            }
            // Capture initial asynchronous resource/font loads without waiting for streaming connections.
            const settled = Date.now();
            const maxSettleMs = allowExternalFonts ? 2500 : 1500;
            while (Date.now() - Math.max(lastActivity, settled) < 250 && Date.now() - settled < maxSettleMs) {
                await delay(50, undefined, { signal });
            }
            const world = await send("Page.createIsolatedWorld", { frameId: nav.frameId, worldName: "nreki-audit" });
            // Let decoded @font-face faces settle before measuring text metrics and overflow.
            await send("Runtime.evaluate", {
                contextId: world.executionContextId,
                expression: "document.fonts && document.fonts.ready ? Promise.race([document.fonts.ready, new Promise(r => setTimeout(r, 1500))]) : Promise.resolve()",
                awaitPromise: true,
            }).catch(() => undefined);

            const layoutReports: string[] = [];
            for (let i = 0; i < viewports.length; i++) {
                const vp = viewports[i];
                if (i > 0) {
                    await send("Emulation.setDeviceMetricsOverride", {
                        width: vp.width, height: vp.height, deviceScaleFactor: 1, mobile: false,
                    });
                    await send("Runtime.evaluate", {
                        contextId: world.executionContextId,
                        expression: "new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))",
                        awaitPromise: true,
                    }).catch(() => undefined);
                }
                const layout = await send("Runtime.evaluate", {
                    contextId: world.executionContextId, expression: auditLayout, returnByValue: true,
                });
                const report = jsonAt(layout, "result", "value"), failure = jsonAt(layout, "exceptionDetails", "text");
                if (layout.exceptionDetails || typeof report !== "string") {
                    throw new Error("Could not inspect document layout: " + (typeof failure === "string" ? failure : "missing layout result"));
                }
                layoutReports.push(report);
            }

            return [
                "Web audit — " + (target.path ?? displayUrl(url)),
                ...(pending() ? ["Partial observation: page load is still pending."] : []),
                "Console errors: " + consoleCount, ...consoleErrors.map(line => "  " + line),
                "Failed resources: " + resourceCount, ...resourceErrors.map(line => "  " + line),
                ...(blockedFontCount > 0
                    ? [`External fonts skipped (local isolation): ${blockedFontCount} (pass allow_external_fonts:true to load HTTPS web fonts)`]
                    : []),
                ...blockedLine(blockedPage, pageDestinations, egress.refused()),
                ...layoutReports,
            ].join("\n");
        }, requestPolicy, { proxyServer: egress.url }); } finally {
            await egress.close();
        }
    });
}
