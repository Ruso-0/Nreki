import { setTimeout as delay } from "node:timers/promises";
import { type AuditEvent, findAuditBrowser, withAuditBrowser } from "./utils/audit-browser.js";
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

export async function auditWebPage(root: string, target: WebAuditOptions): Promise<string> {
    const allowExternalFonts = target.allow_external_fonts === true;
    const viewports = resolveViewports(target.viewports);
    return withAuditTarget(root, target, async url => {
        const browser = findAuditBrowser(root);
        if (!browser) throw new Error("Install Chrome/Chromium or Edge, or set CHROME_BIN to its executable.");
        const loaded = new Set<string>();
        const requests = new Map<string, string>();
        const blockedByIsolationFonts = new Set<string>();
        const consoleErrors: string[] = [], resourceErrors: string[] = [];
        let consoleCount = 0, resourceCount = 0, blockedFontCount = 0, lastActivity = 0;
        function onEvent({ method, params }: AuditEvent): void {
            if (method === "Page.lifecycleEvent" && params.name === "load" && params.loaderId) loaded.add(params.loaderId);
            if (method.startsWith("Network.")) lastActivity = Date.now();
            if (params.requestId && method === "Network.requestWillBeSent" && params.request) {
                requests.set(params.requestId, params.request.url);
            }
            if (method === "Network.responseReceived" && params.response && params.response.status >= 400) {
                resourceCount++;
                if (resourceErrors.length < 8) resourceErrors.push(params.response.status + " " + displayUrl(params.response.url));
            }
            if (params.requestId && (method === "Network.loadingFailed" || method === "Network.loadingFinished")) {
                const reqUrl = requests.get(params.requestId) ?? "";
                if (method === "Network.loadingFailed" && !params.canceled) {
                    if (reqUrl && blockedByIsolationFonts.has(reqUrl)) {
                        blockedFontCount++;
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
        const requestPolicy = localTarget
            ? (request: string, resourceType?: string): boolean => {
                const ok = isAuditRequestAllowed(url, request, { allowExternalFonts, resourceType });
                if (ok && allowExternalFonts && isExternalFontRequest(request, resourceType)) {
                    fontHosts.add(stripBrackets(new URL(request).hostname));
                }
                if (!ok && !allowExternalFonts && isExternalFontRequest(request, resourceType)) {
                    blockedByIsolationFonts.add(request);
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
            const nav = await send<{ frameId: string; loaderId?: string; errorText?: string }>("Page.navigate", { url });
            if (nav.errorText) throw new Error("Navigation failed: " + nav.errorText);
            const started = Date.now();
            while (nav.loaderId && !loaded.has(nav.loaderId) && Date.now() - started < 10_000) {
                await delay(50, undefined, { signal });
            }
            // Capture initial asynchronous resource/font loads without waiting for streaming connections.
            const settled = Date.now();
            const maxSettleMs = allowExternalFonts ? 2500 : 1500;
            while (Date.now() - Math.max(lastActivity, settled) < 250 && Date.now() - settled < maxSettleMs) {
                await delay(50, undefined, { signal });
            }
            const world = await send<{ executionContextId: number }>("Page.createIsolatedWorld", { frameId: nav.frameId, worldName: "nreki-audit" });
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
                const layout = await send<{ result: { value?: string }; exceptionDetails?: { text: string } }>("Runtime.evaluate", {
                    contextId: world.executionContextId, expression: auditLayout, returnByValue: true,
                });
                if (layout.exceptionDetails || typeof layout.result.value !== "string") {
                    throw new Error("Could not inspect document layout: " + (layout.exceptionDetails?.text ?? "missing layout result"));
                }
                layoutReports.push(layout.result.value);
            }

            return [
                "Web audit — " + (target.path ?? displayUrl(url)),
                ...(nav.loaderId && !loaded.has(nav.loaderId) ? ["Partial observation: page load is still pending."] : []),
                "Console errors: " + consoleCount, ...consoleErrors.map(line => "  " + line),
                "Failed resources: " + resourceCount, ...resourceErrors.map(line => "  " + line),
                ...(blockedFontCount > 0
                    ? [`External fonts skipped (local isolation): ${blockedFontCount} (pass allow_external_fonts:true to load HTTPS web fonts)`]
                    : []),
                ...(egress.blocked() > 0
                    ? [`Blocked by the audit's network policy (loopback, private or link-local destinations): ${egress.blocked()}`]
                    : []),
                ...layoutReports,
            ].join("\n");
        }, requestPolicy, { proxyServer: egress.url }); } finally {
            await egress.close();
        }
    });
}
