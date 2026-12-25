/**
 * Audit 2026-12-03 F4: a remote web audit lost control of where the browser
 * connects after the first URL. Redirects and subresources reached loopback
 * and private services, and the external-font check judged a host by its name,
 * not by the address the browser connected to. Every connection of the audit
 * browser now goes through NREKI's local egress proxy, which resolves the name
 * itself and connects only to an address the policy allows. The origin is one
 * of three policies (13.4.0): loopback, remote (public on every resolution) or
 * an authorized private staging host (pinned to its first addresses and port).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import net, {  } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { auditWebPage } from "../src/web-audit.js";
import { findAuditBrowser } from "../src/utils/audit-browser.js";
import { auditEgressPolicy, startEgressProxy, vetDestination, type EgressLookup, type EgressPolicy } from "../src/utils/audit-egress.js";
import { messageOf } from "../src/utils/errors.js";
import { defined } from "./defined.js";
import { onText } from "../src/utils/chunks.js";
import { portOf } from "../src/utils/port-of.js";

let root: string;
const servers: http.Server[] = [];
beforeEach(() => { root = mkdtempSync(path.join(os.tmpdir(), "nreki-egress-")); });
afterEach(async () => {
    vi.unstubAllEnvs();
    for (const s of servers.splice(0)) {
        s.closeAllConnections();
        await new Promise<void>(resolve => s.close(() => resolve()));
    }
    rmSync(root, { recursive: true, force: true, maxRetries: 12, retryDelay: 100 });
});

async function serve(host: string, handler: http.RequestListener): Promise<number> {
    const server = http.createServer(handler);
    servers.push(server);
    await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, host, () => resolve());
    });
    return portOf(server);
}

const repo = fileURLToPath(new URL("../", import.meta.url));
const browser = findAuditBrowser(repo);
// CI sets NREKI_REQUIRE_AUDIT_BROWSER=1 where Chrome or Edge is installed and 127.0.0.2 can be
// served (Linux, Windows): there F4 must run, and what would skip it fails it instead.
const required = process.env.NREKI_REQUIRE_AUDIT_BROWSER === "1";
const linuxRoot = process.platform === "linux" && process.getuid?.() === 0;

describe("F4: the audit browser connects only where the policy allows", () => {
    it.skipIf(!required && (!browser || linuxRoot))(
        "a remote page reaches no loopback service: not by subresource, redirect, fetch or a name resolving there", async (ctx) => {
            if (!browser) throw new Error("NREKI_REQUIRE_AUDIT_BROWSER=1, but no Chrome or Edge was found: set CHROME_BIN.");
            if (linuxRoot) throw new Error("NREKI_REQUIRE_AUDIT_BROWSER=1, but Linux runs as root: Chrome's sandbox refuses root.");
            const hits: string[] = [];
            const probePort = await serve("127.0.0.1", (req, res) => { hits.push(req.url ?? ""); res.end("probe"); });
            const page = `<!doctype html><title>remote</title><p>remote page</p>
<img src="http://127.0.0.1:${probePort}/img">
<img src="http://localhost:${probePort}/by-name">
<img src="/redirect">
<link rel="stylesheet" href="http://127.0.0.1:${probePort}/style.css">
<script>fetch("http://127.0.0.1:${probePort}/fetch", { mode: "no-cors" }).catch(() => {});</script>`;
            // 127.0.0.2 is not a loopback spelling the audit treats as local: it is a remote target.
            let sitePort: number;
            try {
                sitePort = await serve("127.0.0.2", (req, res) => {
                    if (req.url === "/redirect") res.writeHead(302, { Location: `http://127.0.0.1:${probePort}/redirected` }).end();
                    else if (req.url === "/") res.writeHead(200, { "Content-Type": "text/html" }).end(page);
                    else res.writeHead(404).end();
                });
            } catch (err) {
                if (required) throw new Error(`NREKI_REQUIRE_AUDIT_BROWSER=1, but 127.0.0.2 cannot be served: ${messageOf(err)}`);
                ctx.skip(); // 127.0.0.2 is not configured on this machine (macOS)
                return;
            }
            vi.stubEnv("NREKI_AUDIT_ALLOW_REMOTE", "1");
            // A non-public origin is a private staging host: the operator allows those separately.
            vi.stubEnv("NREKI_AUDIT_ALLOW_PRIVATE", "1");

            const report = await auditWebPage(root, { url: `http://127.0.0.2:${sitePort}/`, allow_remote: true, viewports: [390] });

            expect(report).toContain("Web audit");
            expect(hits).toEqual([]);
            expect(report).toMatch(/Blocked by the audit's network policy/);
        }, 120_000,
    );
});

/** A DNS table for the tests: unknown names do not resolve. */
const table = (entries: Record<string, string[]>): EgressLookup => async (host: string) => {
    const addresses = entries[host];
    if (!addresses) throw new Error("ENOTFOUND " + host);
    return addresses.map(address => ({ address, family: net.isIP(address) }));
};

describe("F4: the egress policy, address by address", () => {
    const dns = table({
        "127.0.0.1": ["127.0.0.1"], "::1": ["::1"], "localhost": ["::1", "127.0.0.1"],
        "fonts.example": ["8.8.8.8"], "v6.example": ["2001:4860:4860::8888"], "mixed.example": ["10.0.0.5", "8.8.8.8"],
        "rebind.example": ["10.0.0.5"], "cgnat.example": ["100.64.1.1"], "metadata.example": ["169.254.169.254"],
        "mapped.example": ["::ffff:10.0.0.5"], "ula.example": ["fd00::1"], "v6-link.example": ["fe80::1"],
        "staging.internal": ["10.1.2.3"], "10.1.2.3": ["10.1.2.3"], "meta.internal": ["169.254.169.254"],
        "site.example": ["93.184.216.34"],
    });

    it("a local audit: its own loopback origin only; external fonts add public HTTPS, port 443 only", async () => {
        const local: EgressPolicy = { mode: "loopback", origin: { host: "127.0.0.1", port: 8080 }, allowPublic: false };
        expect(await auditEgressPolicy(new URL("http://127.0.0.1:8080/"), { allowExternalFonts: false }, dns)).toEqual(local);
        expect(await vetDestination(local, "127.0.0.1", 8080, dns)).toEqual({ addresses: ["127.0.0.1"] });
        expect(await vetDestination(local, "localhost", 8080, dns)).toEqual({ addresses: ["::1", "127.0.0.1"] });
        expect(await vetDestination(local, "127.0.0.1", 8081, dns)).toHaveProperty("denied");
        expect(await vetDestination(local, "fonts.example", 443, dns)).toHaveProperty("denied");

        const fonts: EgressPolicy = { ...local, allowPublic: true };
        expect(await vetDestination(fonts, "fonts.example", 443, dns)).toEqual({ addresses: ["8.8.8.8"] });
        expect(await vetDestination(fonts, "v6.example", 443, dns)).toEqual({ addresses: ["2001:4860:4860::8888"] });
        expect(await vetDestination(fonts, "fonts.example", 80, dns)).toEqual({ denied: "external fonts load over HTTPS (port 443) only" });
        // Judged by the address the name resolves to, not by the name.
        for (const host of ["rebind.example", "cgnat.example", "metadata.example", "mapped.example", "ula.example", "v6-link.example", "localhost", "nowhere.example"]) {
            expect(await vetDestination(fonts, host, 443, dns), host).toHaveProperty("denied");
        }
        expect(await vetDestination(fonts, "mixed.example", 443, dns)).toEqual({ addresses: ["8.8.8.8"] });
        expect(await vetDestination({ mode: "loopback", origin: { host: "::1", port: 8080 }, allowPublic: false }, "[::1]", 8080, dns))
            .toEqual({ addresses: ["::1"] });
    });

    it("a remote audit: a public origin only, never a private or link-local one unless the operator allows staging", async () => {
        expect(await auditEgressPolicy(new URL("https://site.example/"), { allowExternalFonts: false }, dns))
            .toEqual({ mode: "remote", origin: { host: "site.example", port: 443 } });
        await expect(auditEgressPolicy(new URL("http://staging.internal/"), { allowExternalFonts: false }, dns))
            .rejects.toThrow(/NREKI_AUDIT_ALLOW_PRIVATE=1/);
        await expect(auditEgressPolicy(new URL("http://mixed.example/"), { allowExternalFonts: false }, dns))
            .rejects.toThrow(/private or loopback/);
        for (const allowPrivate of [false, true]) {
            await expect(auditEgressPolicy(new URL("http://meta.internal/"), { allowExternalFonts: false, allowPrivate }, dns))
                .rejects.toThrow(/link-local/);
        }
        await expect(auditEgressPolicy(new URL("http://nowhere.example/"), { allowExternalFonts: false }, dns))
            .rejects.toThrow(/does not resolve/);
        expect(await auditEgressPolicy(new URL("http://staging.internal:8443/"), { allowExternalFonts: false, allowPrivate: true }, dns))
            .toEqual({ mode: "staging", origin: { host: "staging.internal", port: 8443, addresses: ["10.1.2.3"] } });
    });

    it("the proxy refuses CONNECT and plain HTTP to a forbidden address before connecting, and carries the allowed origin", async () => {
        let probeConnections = 0;
        const probePort = await serve("127.0.0.1", (_req, res) => res.end("probe"));
        servers[servers.length - 1].on("connection", () => { probeConnections++; });
        const sitePort = await serve("127.0.0.1", (_req, res) => res.end("site"));
        const proxy = await startEgressProxy({ mode: "loopback", origin: { host: "127.0.0.1", port: sitePort }, allowPublic: true });
        const proxyPort = Number(new URL(proxy.url).port);
        const viaProxy = (options: http.RequestOptions) => new Promise<{ status: number; body: string; socket?: net.Socket }>((resolve, reject) => {
            const req = http.request({ host: "127.0.0.1", port: proxyPort, ...options });
            req.on("connect", (res, socket) => resolve({ status: res.statusCode ?? 0, body: "", socket }));
            req.on("response", res => {
                let body = "";
                onText(res, text => { body += text; });
                res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
            });
            req.on("error", reject);
            req.end();
        });
        try {
            expect((await viaProxy({ method: "CONNECT", path: `127.0.0.1:${probePort}` })).status).toBe(403);
            expect((await viaProxy({ method: "GET", path: `http://127.0.0.1:${probePort}/`, headers: { host: `127.0.0.1:${probePort}` } })).status).toBe(403);
            expect((await viaProxy({ method: "CONNECT", path: `localhost:${probePort}` })).status).toBe(403);
            expect(probeConnections).toBe(0);
            expect(proxy.blocked()).toBe(3);

            const page = await viaProxy({ method: "GET", path: `http://127.0.0.1:${sitePort}/`, headers: { host: `127.0.0.1:${sitePort}` } });
            expect(page).toMatchObject({ status: 200, body: "site" });
            const tunnel = await viaProxy({ method: "CONNECT", path: `127.0.0.1:${sitePort}` });
            expect(tunnel.status).toBe(200);
            const socket = defined(tunnel.socket);
            const reply = await new Promise<string>(resolve => {
                let data = "";
                onText(socket, text => { data += text; if (data.includes("site")) resolve(data); });
                socket.write(`GET / HTTP/1.1\r\nHost: 127.0.0.1:${sitePort}\r\nConnection: close\r\n\r\n`);
            });
            expect(reply).toMatch(/^HTTP\/1\.1 200/);
            socket.destroy();
        } finally {
            await proxy.close();
        }
    });
});
