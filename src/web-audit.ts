import { setTimeout as delay } from "node:timers/promises";
import { type AuditEvent, findAuditBrowser, withAuditBrowser } from "./utils/audit-browser.js";
import { auditLayout } from "./utils/audit-layout.js";
import { withAuditTarget } from "./utils/audit-target.js";

function displayUrl(url: string): string {
    try {
        const parsed = new URL(url);
        return (parsed.origin + parsed.pathname).slice(0, 200);
    } catch { return url.slice(0, 200); }
}

/** Keep a path-backed audit on its temporary HTTP origin, including redirects and assets. */
export function isAuditRequestAllowed(target: string, request: string): boolean {
    try {
        const targetUrl = new URL(target);
        const requestUrl = new URL(request);
        if (["data:", "blob:", "about:"].includes(requestUrl.protocol)) return true;
        return requestUrl.origin === targetUrl.origin;
    } catch {
        return false;
    }
}

export async function auditWebPage(root: string, target: { url?: string; path?: string; allow_remote?: boolean }): Promise<string> {
    return withAuditTarget(root, target, async url => {
        const browser = findAuditBrowser(root);
        if (!browser) throw new Error("Install Chrome/Chromium or Edge, or set CHROME_BIN to its executable.");
        const loaded = new Set<string>();
        const requests = new Map<string, string>();
        const consoleErrors: string[] = [], resourceErrors: string[] = [];
        let consoleCount = 0, resourceCount = 0, lastActivity = 0;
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
                if (method === "Network.loadingFailed" && !params.canceled) {
                    resourceCount++;
                    if (resourceErrors.length < 8) {
                        resourceErrors.push(params.errorText + " " + displayUrl(requests.get(params.requestId) ?? ""));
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
        const localTarget = new URL(url).hostname === "localhost" ||
            new URL(url).hostname === "127.0.0.1" || new URL(url).hostname === "[::1]";
        return withAuditBrowser(browser, onEvent, async ({ send, signal }) => {
            await Promise.all([send("Runtime.enable"), send("Page.enable"), send("Network.enable")]);
            if (localTarget) await send("Fetch.enable", { patterns: [{ urlPattern: "*", requestStage: "Request" }] });
            await send("Page.setLifecycleEventsEnabled", { enabled: true });
            await send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: false });
            const nav = await send<{ frameId: string; loaderId?: string; errorText?: string }>("Page.navigate", { url });
            if (nav.errorText) throw new Error("Navigation failed: " + nav.errorText);
            const started = Date.now();
            while (nav.loaderId && !loaded.has(nav.loaderId) && Date.now() - started < 10_000) {
                await delay(50, undefined, { signal });
            }
            // Capture initial asynchronous resource errors without waiting for streaming connections.
            const settled = Date.now();
            while (Date.now() - Math.max(lastActivity, settled) < 250 && Date.now() - settled < 1500) {
                await delay(50, undefined, { signal });
            }
            const world = await send<{ executionContextId: number }>("Page.createIsolatedWorld", { frameId: nav.frameId, worldName: "nreki-audit" });
            const layout = await send<{ result: { value?: string }; exceptionDetails?: { text: string } }>("Runtime.evaluate", {
                contextId: world.executionContextId, expression: auditLayout, returnByValue: true,
            });
            if (layout.exceptionDetails || typeof layout.result.value !== "string") {
                throw new Error("Could not inspect document layout: " + (layout.exceptionDetails?.text ?? "missing layout result"));
            }
            return [
                "Web audit — " + (target.path ?? displayUrl(url)),
                ...(nav.loaderId && !loaded.has(nav.loaderId) ? ["Partial observation: page load is still pending."] : []),
                "Console errors: " + consoleCount, ...consoleErrors.map(line => "  " + line),
                "Failed resources: " + resourceCount, ...resourceErrors.map(line => "  " + line),
                layout.result.value,
            ].join("\n");
        }, localTarget ? request => isAuditRequestAllowed(url, request) : undefined);
    });
}
