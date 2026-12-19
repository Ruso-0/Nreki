/**
 * audit-egress.ts — Where the audit browser may connect.
 *
 * The audit browser used to be filtered only for local targets, by URL: a
 * remote page's redirects and subresources reached loopback and private
 * services, and an external font was judged by its host NAME, not by the
 * address that name resolved to (audit 2026-12-03 F4). Chromium now sends every
 * connection through this proxy (`--proxy-server` with `<-loopback>`, so not
 * even localhost bypasses it). The proxy resolves the name itself and connects
 * only to an address the policy allows. Link-local (cloud metadata) is never
 * reached.
 *
 * The audit's origin is one of three policies, never a mix:
 *  - loopback: a local file or a localhost URL. The origin is 127.0.0.1 / ::1
 *    on the audit's exact port; with external fonts, public HTTPS (port 443)
 *    to the font hosts the audit approved (before audit 2026-12-04 B2: to any
 *    public host).
 *  - remote: a public site. Every connection resolves the origin again and it
 *    must resolve to public addresses only: a name that later answers with a
 *    private or loopback address (DNS rebinding) is refused. The origin used to
 *    be allowed whatever it resolved to.
 *  - staging: a private host the operator allowed (NREKI_AUDIT_ALLOW_PRIVATE=1
 *    as well as the remote switches). The origin is resolved once, when the
 *    audit starts, and pinned: those addresses and that port only, so the page
 *    cannot reach another internal address or port.
 */
import { promises as dns } from "node:dns";
import http from "node:http";
import net, { BlockList } from "node:net";

export interface EgressOrigin {
    /** Host lowercase, without IPv6 brackets. */
    host: string;
    port: number;
}

export type EgressPolicy =
    /** A local audit: loopback origin; public HTTPS (443) only with external fonts. */
    | {
        mode: "loopback"; origin: EgressOrigin; allowPublic: boolean;
        /** With allowPublic, when set: the public hosts allowed (lowercase, as stripBrackets gives them). */
        publicHosts?: (host: string) => boolean;
    }
    /** A public site: the origin and every other destination must resolve to public addresses. */
    | { mode: "remote"; origin: EgressOrigin }
    /** An authorized private staging host: the origin's first addresses and port, pinned. */
    | { mode: "staging"; origin: EgressOrigin & { addresses: readonly string[] } };

export type EgressLookup = (host: string) => Promise<ReadonlyArray<{ address: string; family: number }>>;

const systemLookup: EgressLookup = host => dns.lookup(host, { all: true, verbatim: true });

const NOT_PUBLIC = new BlockList();
for (const [subnet, prefix] of [
    ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
    ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16],
    ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) NOT_PUBLIC.addSubnet(subnet, prefix, "ipv4");
for (const [subnet, prefix] of [
    ["::", 96], ["::1", 128], ["::ffff:0:0:0", 96], ["64:ff9b::", 96], ["64:ff9b:1::", 48], ["100::", 64],
    ["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["fc00::", 7], ["fe80::", 10], ["fec0::", 10], ["ff00::", 8],
] as const) NOT_PUBLIC.addSubnet(subnet, prefix, "ipv6");

const LINK_LOCAL = new BlockList();
LINK_LOCAL.addSubnet("169.254.0.0", 16, "ipv4");
LINK_LOCAL.addSubnet("fe80::", 10, "ipv6");
LINK_LOCAL.addSubnet("::a9fe:0", 112, "ipv6");
LINK_LOCAL.addSubnet("::ffff:0:a9fe:0", 112, "ipv6");

function family(address: string): "ipv4" | "ipv6" | null {
    const f = net.isIP(address);
    return f === 4 ? "ipv4" : f === 6 ? "ipv6" : null;
}

/** A globally routable unicast address: not loopback, private, CGNAT, link-local, unique-local, multicast or reserved. */
export function isPublicAddress(address: string): boolean {
    const f = family(address);
    return f !== null && !NOT_PUBLIC.check(address, f);
}

function isLinkLocalAddress(address: string): boolean {
    const f = family(address);
    return f === null || LINK_LOCAL.check(address, f);
}

/** The loopback addresses a local audit serves on. */
const isLoopbackAddress = (address: string): boolean => address === "127.0.0.1" || address === "::1";
const LOOPBACK_NAMES = new Set(["localhost", "127.0.0.1", "::1"]);
/** External fonts load over HTTPS only. */
const FONT_PORT = 443;
/** A public host the audit did not approve: refused, but not counted among the blocked destinations the report lists. */
const NOT_APPROVED = "not one of the font hosts this audit approved";

/** A host as the policy compares it: lowercase, without IPv6 brackets or trailing dots. */
export const stripBrackets = (host: string): string => host.replace(/^\[|\]$/g, "").replace(/\.+$/, "").toLowerCase();

async function resolveAll(name: string, lookup: EgressLookup): Promise<string[] | null> {
    try {
        return (await lookup(name)).map(r => r.address);
    } catch {
        return null;
    }
}

/** Public destinations (not the origin): the public addresses a name resolves to. */
async function vetPublic(name: string, lookup: EgressLookup): Promise<{ addresses: string[] } | { denied: string }> {
    const resolved = await resolveAll(name, lookup);
    if (!resolved) return { denied: "unresolvable" };
    const addresses = resolved.filter(isPublicAddress);
    return addresses.length > 0 ? { addresses } : { denied: "loopback, private or link-local address" };
}

/** The addresses a connection to host:port may use, in lookup order, or why none. */
export async function vetDestination(
    policy: EgressPolicy, host: string, port: number, lookup: EgressLookup = systemLookup,
): Promise<{ addresses: string[] } | { denied: string }> {
    const name = stripBrackets(host);
    if (policy.mode === "loopback") {
        if (port === policy.origin.port && (name === policy.origin.host || LOOPBACK_NAMES.has(name))) {
            const resolved = await resolveAll(name, lookup);
            if (!resolved) return { denied: "unresolvable" };
            const addresses = resolved.filter(isLoopbackAddress);
            return addresses.length > 0 ? { addresses } : { denied: "the audit's origin is not on loopback" };
        }
        // Checked before any lookup: a denied name is not even resolved.
        if (!policy.allowPublic) return { denied: "not the audit's origin" };
        if (port !== FONT_PORT) return { denied: "external fonts load over HTTPS (port 443) only" };
        if (policy.publicHosts && !policy.publicHosts(name)) return { denied: NOT_APPROVED };
        return vetPublic(name, lookup);
    }
    if (policy.mode === "staging") {
        const pinned = policy.origin.addresses;
        if (name === policy.origin.host) {
            // Never resolved again: the addresses the audit started with.
            return port === policy.origin.port ? { addresses: [...pinned] }
                : { denied: `the audit's origin is pinned to port ${policy.origin.port}` };
        }
        // The same staging host addressed by one of its pinned IP literals: same address, same port.
        // Another internal hostname resolving to the same shared ingress IP is refused (vhost/SNI pivot).
        if (net.isIP(name) !== 0 && pinned.includes(name)) {
            return port === policy.origin.port ? { addresses: [name] }
                : { denied: `the audit's origin is pinned to port ${policy.origin.port}` };
        }
        return vetPublic(name, lookup);
    }
    if (name === policy.origin.host) {
        // Resolved on every connection, and only public answers count: a name that
        // turns to a private or loopback address mid-audit (DNS rebinding) is refused.
        const resolved = await resolveAll(name, lookup);
        if (!resolved) return { denied: "unresolvable" };
        if (resolved.length === 0 || !resolved.every(isPublicAddress)) {
            return { denied: "the audit's origin no longer resolves to public addresses only" };
        }
        return { addresses: resolved };
    }
    return vetPublic(name, lookup);
}

/** The operator's switch for auditing a private (non-public) host. */
export function privateAuditsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
    return /^(1|on|true)$/i.test((env.NREKI_AUDIT_ALLOW_PRIVATE ?? "").trim());
}

/**
 * The egress policy for an audit of `target` (already admitted by
 * withAuditTarget: a remote target has NREKI_AUDIT_ALLOW_REMOTE=1 and
 * allow_remote:true). Throws when the origin may not be audited at all.
 */
export async function auditEgressPolicy(
    target: URL,
    opts: {
        allowExternalFonts: boolean; allowPrivate?: boolean;
        /** A local audit with external fonts: the public hosts it may reach (see EgressPolicy). */
        publicHosts?: (host: string) => boolean;
    },
    lookup: EgressLookup = systemLookup,
): Promise<EgressPolicy> {
    const origin: EgressOrigin = {
        host: stripBrackets(target.hostname),
        port: Number(target.port || (target.protocol === "https:" ? 443 : 80)),
    };
    if (LOOPBACK_NAMES.has(origin.host)) return { mode: "loopback", origin, allowPublic: opts.allowExternalFonts, publicHosts: opts.publicHosts };
    const resolved = await resolveAll(origin.host, lookup);
    if (!resolved || resolved.length === 0) throw new Error(`The audit origin ${origin.host} does not resolve.`);
    if (resolved.some(isLinkLocalAddress)) {
        throw new Error(`The audit origin ${origin.host} resolves to a link-local address (such as a cloud metadata service): refused.`);
    }
    if (opts.allowPrivate) return { mode: "staging", origin: { ...origin, addresses: resolved } };
    if (!resolved.every(isPublicAddress)) {
        throw new Error(`The audit origin ${origin.host} resolves to a private or loopback address. ` +
            "To audit a private staging host the operator must also start the MCP server with NREKI_AUDIT_ALLOW_PRIVATE=1.");
    }
    return { mode: "remote", origin };
}

/**
 * A lookup that answers only with the vetted addresses: the connection never
 * resolves the name again, so a second DNS answer cannot point it elsewhere.
 */
function pinnedLookup(addresses: string[]): net.LookupFunction {
    const all = addresses.map(address => ({ address, family: net.isIP(address) }));
    return ((_hostname: string, options: { all?: boolean }, callback: (...args: unknown[]) => void): void => {
        if (options?.all) callback(null, all);
        else callback(null, all[0].address, all[0].family);
    }) as unknown as net.LookupFunction;
}

/** Connect to host:port on one of the vetted addresses (tried in turn). */
function connectVetted(host: string, addresses: string[], port: number): Promise<net.Socket> {
    return new Promise((resolve, reject) => {
        const socket = net.connect({ host: host.replace(/^\[|\]$/g, ""), port, lookup: pinnedLookup(addresses), autoSelectFamily: true });
        socket.setTimeout(10_000);
        const fail = (): void => {
            socket.destroy();
            reject(new Error("unreachable"));
        };
        socket.once("error", fail);
        socket.once("timeout", fail);
        socket.once("connect", () => {
            socket.removeListener("error", fail);
            socket.removeListener("timeout", fail);
            socket.setTimeout(0);
            resolve(socket);
        });
    });
}

export interface EgressProxy {
    /** For Chromium's --proxy-server. */
    url: string;
    /** Connections refused so far. */
    blocked: () => number;
    /** The destinations refused so far, as "host:port" (host lowercase, without brackets). */
    refused: () => ReadonlySet<string>;
    close: () => Promise<void>;
}

/** Start the proxy on a loopback port. */
export async function startEgressProxy(policy: EgressPolicy, lookup: EgressLookup = systemLookup): Promise<EgressProxy> {
    let blocked = 0;
    const refused = new Set<string>();
    /** A host the audit did not approve is refused but not counted (NOT_APPROVED). */
    const refuse = (host: string, port: number, reason: string): void => {
        if (reason === NOT_APPROVED) return;
        blocked++;
        refused.add(`${stripBrackets(host)}:${port}`);
    };
    const sockets = new Set<net.Socket>();
    const track = (s: net.Socket): void => {
        sockets.add(s);
        s.once("close", () => sockets.delete(s));
    };

    // Plain HTTP: "GET http://host:port/path HTTP/1.1".
    const server = http.createServer((req, res) => {
        void (async () => {
            let target: URL;
            try {
                target = new URL(req.url ?? "");
                if (target.protocol !== "http:") throw new Error("not http");
            } catch {
                res.writeHead(400).end();
                return;
            }
            const port = Number(target.port || 80);
            const vetted = await vetDestination(policy, target.hostname, port, lookup);
            if ("denied" in vetted) {
                refuse(target.hostname, port, vetted.denied);
                res.writeHead(403, { "Content-Type": "text/plain" }).end("Blocked by the NREKI audit network policy.");
                return;
            }
            const headers = { ...req.headers };
            delete headers["proxy-connection"];
            delete headers["proxy-authorization"];
            delete headers["keep-alive"];
            headers.connection = "close"; // one upstream socket per request: none lingers after the audit
            const upstream = http.request({
                host: target.hostname.replace(/^\[|\]$/g, ""), port, method: req.method, path: target.pathname + target.search,
                headers, agent: false, lookup: pinnedLookup(vetted.addresses),
            }, upstreamRes => {
                res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
                upstreamRes.pipe(res);
            });
            upstream.on("socket", s => track(s));
            upstream.on("error", () => {
                if (!res.headersSent) res.writeHead(502);
                res.end();
            });
            req.pipe(upstream);
        })().catch(() => {
            if (!res.headersSent) res.writeHead(502);
            res.end();
        });
    });

    // HTTPS and WebSockets: "CONNECT host:port".
    server.on("connect", (req: http.IncomingMessage, client: net.Socket, head: Buffer) => {
        track(client);
        client.on("error", () => client.destroy());
        void (async () => {
            let host: string;
            let port: number;
            try {
                const u = new URL(`http://${req.url ?? ""}`);
                host = u.hostname;
                port = Number(u.port || 443);
            } catch {
                client.end("HTTP/1.1 400 Bad Request\r\n\r\n");
                return;
            }
            const vetted = await vetDestination(policy, host, port, lookup);
            if ("denied" in vetted) {
                refuse(host, port, vetted.denied);
                client.end("HTTP/1.1 403 Forbidden\r\n\r\n");
                return;
            }
            let upstream: net.Socket;
            try {
                upstream = await connectVetted(host, vetted.addresses, port);
            } catch {
                client.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
                return;
            }
            track(upstream);
            upstream.on("error", () => client.destroy());
            client.on("close", () => upstream.destroy());
            upstream.on("close", () => client.destroy());
            client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
            if (head.length > 0) upstream.write(head);
            upstream.pipe(client);
            client.pipe(upstream);
        })().catch(() => client.destroy());
    });

    // A WebSocket upgrade sent as a plain request: Chromium tunnels them with CONNECT.
    server.on("upgrade", (req: http.IncomingMessage, socket: net.Socket) => {
        let target: URL | null = null;
        try { target = new URL(req.url ?? ""); } catch { /* counted below without a destination */ }
        if (target) refuse(target.hostname, Number(target.port || 80), "plain WebSocket upgrade");
        else blocked++;
        socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
    });
    server.on("connection", track);

    await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => resolve());
    });
    const { port } = server.address() as net.AddressInfo;
    return {
        url: `http://127.0.0.1:${port}`,
        blocked: () => blocked,
        refused: () => refused,
        close: async () => {
            for (const s of sockets) s.destroy();
            await new Promise<void>(resolve => server.close(() => resolve()));
        },
    };
}
