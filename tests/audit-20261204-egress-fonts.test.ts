/**
 * Audit 2026-12-04 B2: with allow_external_fonts a local audit's egress proxy
 * opened public HTTPS to any host. The browser's request policy lets through
 * font requests only, but a connection it does not see (a worker, a
 * preconnect) reached any public host on port 443. The proxy now opens only
 * the hosts the audit approves: the font CDNs and the hosts of the font
 * requests the request policy let through.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import http from "node:http";
import net, { type AddressInfo } from "node:net";
import { auditEgressPolicy, startEgressProxy, vetDestination, type EgressLookup, type EgressPolicy } from "../src/utils/audit-egress.js";

const table = (entries: Record<string, string[]>): EgressLookup => async (host: string) => {
    const addresses = entries[host];
    if (!addresses) throw new Error("ENOTFOUND " + host);
    return addresses.map(address => ({ address, family: net.isIP(address) }));
};
const dns = table({ "127.0.0.1": ["127.0.0.1"], "fonts.example": ["8.8.8.8"], "collector.example": ["8.8.4.4"] });
const approved = (host: string): boolean => host === "fonts.example";

const servers: http.Server[] = [];
afterEach(async () => {
    for (const s of servers.splice(0)) {
        s.closeAllConnections();
        await new Promise<void>(resolve => s.close(() => resolve()));
    }
});

describe("B2: external fonts open the approved hosts only", () => {
    it("vetDestination: an approved font host passes, any other public host is refused before it is resolved", async () => {
        const policy: EgressPolicy = { mode: "loopback", origin: { host: "127.0.0.1", port: 8080 }, allowPublic: true, publicHosts: approved };
        const lookup = vi.fn(dns);
        expect(await vetDestination(policy, "fonts.example", 443, lookup)).toEqual({ addresses: ["8.8.8.8"] });
        expect(await vetDestination(policy, "FONTS.example.", 443, lookup)).toEqual({ addresses: ["8.8.8.8"] });
        lookup.mockClear();
        expect(await vetDestination(policy, "collector.example", 443, lookup)).toHaveProperty("denied");
        expect(lookup).not.toHaveBeenCalled();
        expect(await vetDestination(policy, "127.0.0.1", 8080, lookup)).toEqual({ addresses: ["127.0.0.1"] });
    });

    it("auditEgressPolicy hands the approval to a local audit's policy", async () => {
        const policy = await auditEgressPolicy(new URL("http://127.0.0.1:8080/"), { allowExternalFonts: true, publicHosts: approved }, dns);
        expect(await vetDestination(policy, "collector.example", 443, dns)).toHaveProperty("denied");
        expect(await vetDestination(policy, "fonts.example", 443, dns)).toEqual({ addresses: ["8.8.8.8"] });
    });

    it("the proxy refuses an unapproved public host without counting it as a blocked private destination", async () => {
        const probe = http.createServer((_req, res) => res.end("probe"));
        servers.push(probe);
        await new Promise<void>(resolve => probe.listen(0, "127.0.0.1", () => resolve()));
        const probePort = (probe.address() as AddressInfo).port;
        const policy: EgressPolicy = { mode: "loopback", origin: { host: "127.0.0.1", port: 8080 }, allowPublic: true, publicHosts: approved };
        const proxy = await startEgressProxy(policy, dns);
        const connect = (target: string) => new Promise<number>((resolve, reject) => {
            const req = http.request({ host: "127.0.0.1", port: Number(new URL(proxy.url).port), method: "CONNECT", path: target });
            req.on("connect", (res, socket) => { socket.destroy(); resolve(res.statusCode ?? 0); });
            req.on("response", res => { res.resume(); resolve(res.statusCode ?? 0); });
            req.on("error", reject);
            req.end();
        });
        try {
            expect(await connect("collector.example:443")).toBe(403);
            expect(proxy.blocked()).toBe(0);
            expect(await connect(`127.0.0.1:${probePort}`)).toBe(403);
            expect(proxy.blocked()).toBe(1);
        } finally {
            await proxy.close();
        }
    });
});
