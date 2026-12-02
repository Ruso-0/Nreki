import { once } from "node:events";
import { createReadStream, statSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { safePath } from "./path-jail.js";
import { validatePath } from "./path-guard.js";

const mime: Record<string, string> = {
    ".html": "text/html", ".htm": "text/html", ".css": "text/css", ".js": "text/javascript",
    ".mjs": "text/javascript", ".json": "application/json", ".svg": "image/svg+xml",
    ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif",
    ".webp": "image/webp", ".avif": "image/avif", ".ico": "image/x-icon", ".woff": "font/woff",
    ".woff2": "font/woff2", ".ttf": "font/ttf", ".mp4": "video/mp4", ".webm": "video/webm",
    ".wasm": "application/wasm", ".webmanifest": "application/manifest+json",
};

/** The operator's switch for non-loopback audit targets (same spelling as NREKI_VOYAGE_RERANK). */
function remoteAuditsEnabled(): boolean {
    return /^(1|on|true)$/i.test((process.env.NREKI_AUDIT_ALLOW_REMOTE ?? "").trim());
}

/**
 * 169.254.0.0/16 and fe80::/10, also written as an IPv4-mapped IPv6 literal.
 * The URL parser has already normalized decimal or hex IPv4 forms. A hostname
 * that only resolves to such an address is not caught here.
 */
function isLinkLocalHost(hostname: string): boolean {
    return /^169\.254\.\d{1,3}\.\d{1,3}$/.test(hostname) ||
        /^\[fe[89ab][0-9a-f]:/i.test(hostname) ||
        /^\[::ffff:a9fe:/i.test(hostname);
}

/** Serve project HTML with HTTP semantics (root-relative URLs, modules and 404s). */
export async function withAuditTarget<T>(
    root: string, target: { path?: string; url?: string; allow_remote?: boolean }, inspect: (url: string) => Promise<T>,
): Promise<T> {
    if ((target.path === undefined) === (target.url === undefined)) throw new Error("Provide one HTML path or HTTP(S) URL.");
    if (target.url !== undefined) {
        const url = new URL(target.url);
        if (!["https:", "http:"].includes(url.protocol) || url.username || url.password) {
            throw new Error("Provide an HTTP(S) URL without embedded credentials.");
        }
        // A browser audit is an active network operation. Keep the default
        // target to an explicit loopback endpoint so an untrusted URL cannot
        // make the MCP server probe an intranet or cloud metadata service.
        // A remote target needs two keys: the operator's switch in the server
        // environment, which an agent cannot grant itself, and the caller's
        // allow_remote. Link-local hosts (cloud metadata) stay closed even then.
        const hostname = url.hostname.toLowerCase();
        const loopback = hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]";
        if (!loopback) {
            if (isLinkLocalHost(hostname)) {
                throw new Error("Link-local audit targets (such as cloud metadata services) are always refused.");
            }
            if (!remoteAuditsEnabled()) {
                throw new Error("Remote audit targets are disabled. The operator can enable them by starting the MCP server " +
                    "with NREKI_AUDIT_ALLOW_REMOTE=1; each call must then pass allow_remote:true.");
            }
            if (!target.allow_remote) throw new Error("Remote audit targets need allow_remote:true on the call.");
        }
        return inspect(url.href);
    }
    const file = safePath(root, target.path!);
    const check = validatePath({ absolutePath: file, projectRoot: root, toolName: "audit" });
    if (!check.ok) throw new Error(check.error);
    if (!/\.html?$/i.test(file)) throw new Error("audit path expects an HTML file.");

    const server = createServer((req, res) => {
        const host = "127.0.0.1:" + (server.address() as AddressInfo).port;
        if (req.headers.host !== host || (req.method !== "GET" && req.method !== "HEAD")) {
            res.writeHead(403).end();
            return;
        }
        try {
            const pathname = decodeURIComponent(new URL(req.url ?? "/", "http://" + host).pathname).slice(1);
            const resource = safePath(root, pathname && !pathname.endsWith("/") ? pathname : pathname + "index.html");
            if (!statSync(resource).isFile()) throw new Error("Missing resource");
            res.setHeader("Content-Type", mime[path.extname(resource).toLowerCase()] ?? "application/octet-stream");
            res.setHeader("X-Content-Type-Options", "nosniff");
            if (req.method === "HEAD") res.end();
            else {
                const stream = createReadStream(resource);
                stream.on("error", () => res.destroy());
                res.on("close", () => stream.destroy());
                stream.pipe(res);
            }
        } catch {
            res.writeHead(404).end();
        }
    });
    server.listen(0, "127.0.0.1");
    try {
        await once(server, "listening");
        const relative = path.relative(root, file).split(path.sep).map(encodeURIComponent).join("/");
        return await inspect("http://127.0.0.1:" + (server.address() as AddressInfo).port + "/" + relative);
    } finally {
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
    }
}
