/**
 * Field report 2026-12-19 (Sweegene, NREKI 14.2.1): what an agent met using the page audit on a static site.
 *
 * - The project folder as `path` failed with "Cannot operate on workspace root directly", although the description
 *   offers "repo, HTML path or url"; a URL as `path` became "http:\localhost:8093" and failed.
 * - Every audit said "Blocked by the audit's network policy (loopback, private or link-local destinations): 11" or 12,
 *   without saying what. Measured: an empty page gets the same ~10. They are the browser's own background connections
 *   (www.google.com, accounts.google.com, update.googleapis.com…), refused by the egress proxy: none was the page's,
 *   and none was loopback, private or link-local.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { auditWebPage, resolveAuditTarget } from "../src/web-audit.js";
import { findAuditBrowser } from "../src/utils/audit-browser.js";

let root: string;
const servers: http.Server[] = [];
beforeEach(() => { root = mkdtempSync(path.join(os.tmpdir(), "nreki-report-1219-")); });
afterEach(async () => {
    for (const s of servers.splice(0)) {
        s.closeAllConnections();
        await new Promise<void>(resolve => s.close(() => resolve()));
    }
    rmSync(root, { recursive: true, force: true, maxRetries: 12, retryDelay: 100 });
});

describe("what an audit call names", () => {
    it("takes a URL given as path as that URL, a folder as its index.html, and the bare project folder as the repo audit", () => {
        expect(resolveAuditTarget(root, { path: "http://localhost:8093/" })).toEqual({ url: "http://localhost:8093/" });
        expect(resolveAuditTarget(root, { path: "HTTPS://example.test/a", allow_remote: true })).toEqual({ url: "HTTPS://example.test/a", allow_remote: true });
        // No index.html: the project folder means the repo audit, whichever way it is spelled.
        for (const spelled of [".", root, root + path.sep, "./"]) expect(resolveAuditTarget(root, { path: spelled }), spelled).toBeNull();
        writeFileSync(path.join(root, "index.html"), "<!doctype html><title>home</title>");
        for (const spelled of [".", root]) {
            expect(resolveAuditTarget(root, { path: spelled }), spelled).toEqual({ path: path.join(path.resolve(root), "index.html") });
        }
        mkdirSync(path.join(root, "web", "empty"), { recursive: true });
        writeFileSync(path.join(root, "web", "index.html"), "<!doctype html><title>web</title>");
        expect(resolveAuditTarget(root, { path: "web" })).toEqual({ path: path.join(root, "web", "index.html") });
        expect(() => resolveAuditTarget(root, { path: "web/empty" })).toThrow(/folder without index\.html.*no path for the repo audit/);
        // Files and URLs pass through to withAuditTarget's checks; the jail still holds for folders.
        expect(resolveAuditTarget(root, { path: "web/index.html" })).toEqual({ path: "web/index.html" });
        expect(resolveAuditTarget(root, { url: "http://localhost:1/" })).toEqual({ url: "http://localhost:1/" });
        expect(() => resolveAuditTarget(root, { path: "../" })).toThrow(/traversal|outside/i);
    });
});

const repo = fileURLToPath(new URL("../", import.meta.url));
const browser = findAuditBrowser(repo);
// CI sets NREKI_REQUIRE_AUDIT_BROWSER=1 where Chrome or Edge is installed: there these tests must run.
const required = process.env.NREKI_REQUIRE_AUDIT_BROWSER === "1";
const linuxRoot = process.platform === "linux" && process.getuid?.() === 0;

describe("the audit says which of the page's requests it blocked, and only those", () => {
    it.skipIf(!required && (!browser || linuxRoot))(
        "an empty page has nothing blocked; a cross-origin image is named as blocked, not as a failed resource", async () => {
            if (!browser) throw new Error("NREKI_REQUIRE_AUDIT_BROWSER=1, but no Chrome or Edge was found: set CHROME_BIN.");
            if (linuxRoot) throw new Error("NREKI_REQUIRE_AUDIT_BROWSER=1, but Linux runs as root: Chrome's sandbox refuses root.");
            writeFileSync(path.join(root, "empty.html"), "<!doctype html><title>t</title><link rel=icon href=\"data:,\"><p>hello</p>");
            const quiet = await auditWebPage(root, { path: "empty.html", viewports: [390] });
            expect(quiet).toContain("Failed resources: 0");
            expect(quiet).not.toMatch(/Blocked/);

            const hits: string[] = [];
            const other = http.createServer((req, res) => { hits.push(req.url ?? ""); res.end("x"); });
            servers.push(other);
            await new Promise<void>(resolve => other.listen(0, "127.0.0.1", () => resolve()));
            const port = (other.address() as AddressInfo).port;
            writeFileSync(path.join(root, "page.html"), "<!doctype html><title>t</title><link rel=icon href=\"data:,\">" +
                `<p>hello</p><img src="http://127.0.0.1:${port}/elsewhere.png">`);
            const report = await auditWebPage(root, { path: "page.html", viewports: [390] });
            expect(hits).toEqual([]);
            expect(report).toContain("Failed resources: 0");
            expect(report).toContain(`Blocked by the audit's network policy, not checked: 1 page request(s) to 127.0.0.1:${port}`);
            expect(report).not.toContain("loopback, private or link-local");
        }, 120_000,
    );
});
