import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import net, { type AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { withAuditTarget } from "../src/utils/audit-target.js";
import {
    AUDIT_STARTUP_MS, auditBrowserArgs, auditStartupMs, findAuditBrowser, findAuditPage, waitForDevToolsPort, withAuditBrowser,
} from "../src/utils/audit-browser.js";
import { isAuditRequestAllowed } from "../src/web-audit.js";

let root: string;
beforeEach(() => {
    root = mkdtempSync(path.join(os.tmpdir(), "nreki-audit-fixture-"));
    writeFileSync(path.join(root, "example page.html"), "<!doctype html><style>body{background:white} #pale{color:#eee;width:700px}</style>" +
        '<p id="pale">Faint text</p><img src="/missing-logo.svg"><dialog open id="help"><button>Close</button></dialog>' +
        '<script src="/site.js"></script>');
    writeFileSync(path.join(root, "site.js"), 'console.error("fixture console error");');
});

afterEach(() => rmSync(root, { recursive: true, force: true, maxRetries: 12, retryDelay: 100 }));

it("waits while Chrome still holds DevToolsActivePort open (EBUSY on Windows CI) and fails on other errors", async () => {
    const failing = (code: string) => Object.assign(new Error(`${code}: DevToolsActivePort`), { code });
    // Missing, then locked by the browser while it writes the file (seen on windows-latest), then empty, then written.
    const steps: Array<string | Error> = [failing("ENOENT"), failing("EBUSY"), failing("EPERM"), "", "53421\n/devtools/browser/0b1d"];
    const reads: string[] = [];
    const read = async (file: string): Promise<string> => {
        reads.push(path.basename(file));
        const step = steps.shift()!;
        if (step instanceof Error) throw step;
        return step;
    };
    await expect(waitForDevToolsPort(root, AbortSignal.timeout(5_000), read)).resolves.toBe("53421");
    expect(reads).toEqual(new Array<string>(5).fill("DevToolsActivePort"));

    await expect(waitForDevToolsPort(root, AbortSignal.timeout(5_000), async () => { throw failing("EISDIR"); })).rejects.toThrow(/EISDIR/);
    await expect(waitForDevToolsPort(root, AbortSignal.timeout(200), async () => { throw failing("EBUSY"); })).rejects.toThrow(/timeout|aborted/i);
});

it("says the browser did not answer when its DevTools port stays silent past the startup time (seen on ubuntu-latest CI)", async () => {
    // The port file is written, but /json/list never answers. CI showed only
    // "TimeoutError: The operation was aborted due to timeout".
    const held: net.Socket[] = [];
    const silent = net.createServer(socket => { held.push(socket); });
    await new Promise<void>(resolve => silent.listen(0, "127.0.0.1", () => resolve()));
    try {
        writeFileSync(path.join(root, "DevToolsActivePort"), `${(silent.address() as AddressInfo).port}\n/devtools/browser/b1`);
        await expect(findAuditPage(root, AbortSignal.timeout(300), 300))
            .rejects.toThrow(/did not answer on its local DevTools port within 0\.3 s \(stage: asking \/json\/list for a page, \d+ ms after start\).*CHROME_BIN/);
    } finally {
        for (const socket of held) socket.destroy();
        await new Promise<void>(resolve => silent.close(() => resolve()));
    }
    // A browser that exited keeps its own reason.
    await expect(findAuditPage(root, AbortSignal.abort(new Error("Browser exited (1).")))).rejects.toThrow(/^Browser exited/);
});

// CI showed only "did not answer within 30 s" three times: the port file never written, /json/list
// silent or the WebSocket never open read the same, and the browser's own output was thrown away.
it("says at which stage a browser start stopped, after how long, and what the browser printed", async () => {
    await expect(findAuditPage(root, AbortSignal.timeout(200), 200))
        .rejects.toThrow(/within 0\.2 s \(stage: waiting for DevToolsActivePort, \d+ ms after start\)/);
    // A "browser" that exits at once and says why on stderr: Node itself, refusing Chrome's flags.
    const failure = withAuditBrowser(process.execPath, () => undefined, async () => "never");
    await expect(failure).rejects.toThrow(/^Browser exited \(9\) while waiting for DevToolsActivePort, \d+ ms after start\. Check CHROME_BIN/);
    await expect(failure).rejects.toThrow(/Browser stderr \(last 4 KB\):[^]*bad option/);
});

it("asks /json/list again while it lists no page yet, and then connects to the page", async () => {
    let asked = 0;
    const devtools = http.createServer((req, res) => {
        asked++;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(asked < 3 ? [] : [{ id: "b1", type: "browser" }, { id: "p1", type: "page" }]));
    });
    await new Promise<void>(resolve => devtools.listen(0, "127.0.0.1", () => resolve()));
    try {
        const port = String((devtools.address() as AddressInfo).port);
        writeFileSync(path.join(root, "DevToolsActivePort"), `${port}\n/devtools/browser/b1`);
        await expect(findAuditPage(root, AbortSignal.timeout(5_000))).resolves.toEqual({ port, pageId: "p1" });
        expect(asked).toBe(3);
    } finally {
        devtools.closeAllConnections();
        await new Promise<void>(resolve => devtools.close(() => resolve()));
    }
});

it("takes the startup time from NREKI_AUDIT_STARTUP_MS, within 1 to 600 s", () => {
    expect(auditStartupMs({})).toBe(AUDIT_STARTUP_MS);
    expect(auditStartupMs({ NREKI_AUDIT_STARTUP_MS: "60000" })).toBe(60_000);
    for (const wrong of ["", "abc", "999", "600001", "1.5e4", "-30000"]) {
        expect(auditStartupMs({ NREKI_AUDIT_STARTUP_MS: wrong }), wrong).toBe(AUDIT_STARTUP_MS);
    }
});

it("finds the page target on the browser's DevTools port", async () => {
    const devtools = http.createServer((req, res) => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(req.url === "/json/list" ? [{ id: "b1", type: "browser" }, { id: "p1", type: "page" }] : []));
    });
    await new Promise<void>(resolve => devtools.listen(0, "127.0.0.1", () => resolve()));
    try {
        const port = String((devtools.address() as AddressInfo).port);
        writeFileSync(path.join(root, "DevToolsActivePort"), `${port}\n/devtools/browser/b1`);
        await expect(findAuditPage(root, AbortSignal.timeout(5_000))).resolves.toEqual({ port, pageId: "p1" });
    } finally {
        devtools.closeAllConnections();
        await new Promise<void>(resolve => devtools.close(() => resolve()));
    }
});

it("starts the audit browser without the OS keyring, and through the egress proxy when one is given", () => {
    const plain = auditBrowserArgs("audit-profile");
    for (const flag of ["--user-data-dir=audit-profile", "--password-store=basic", "--use-mock-keychain"]) expect(plain).toContain(flag);
    expect(plain.some(arg => arg.startsWith("--proxy-server="))).toBe(false);
    expect(plain.at(-1)).toBe("about:blank");
    const proxied = auditBrowserArgs("audit-profile", "http://127.0.0.1:9");
    for (const flag of ["--proxy-server=http://127.0.0.1:9", "--proxy-bypass-list=<-loopback>", "--password-store=basic"]) expect(proxied).toContain(flag);
});

it("validates HTML targets before opening a browser and forwards HTTP URLs", async () => {
    const inspect = async (url: string) => url;
    await expect(withAuditTarget(root, { path: "../outside.html" }, inspect)).rejects.toThrow(/traversal/);
    await expect(withAuditTarget(root, { path: "site.js" }, inspect)).rejects.toThrow(/HTML/);
    await expect(withAuditTarget(root, { url: "file:///absolute.html" }, inspect)).rejects.toThrow(/HTTP/);
    await expect(withAuditTarget(root, { path: "site.js", url: "http://localhost" }, inspect)).rejects.toThrow(/one/);
    await expect(withAuditTarget(root, { url: "http://localhost:8123/my-page" }, inspect)).resolves.toBe("http://localhost:8123/my-page");
    await expect(withAuditTarget(root, { url: "http://[::1]:8123/my-page" }, inspect)).resolves.toBe("http://[::1]:8123/my-page");
    await expect(withAuditTarget(root, { url: "http://169.254.169.254/latest/meta-data" }, inspect)).rejects.toThrow(/Link-local/);
    await expect(withAuditTarget(root, { url: "https://x.example.test/?dato=secret" }, inspect)).rejects.toThrow(/Remote audit targets are disabled/);
    // The call alone cannot open a remote target: the operator's environment decides.
    await expect(withAuditTarget(root, { url: "https://x.example.test/", allow_remote: true }, inspect))
        .rejects.toThrow(/NREKI_AUDIT_ALLOW_REMOTE=1/);
    vi.stubEnv("NREKI_AUDIT_ALLOW_REMOTE", "1");
    try {
        await expect(withAuditTarget(root, { url: "https://x.example.test/" }, inspect)).rejects.toThrow(/allow_remote:true/);
        await expect(withAuditTarget(root, { url: "https://x.example.test/", allow_remote: true }, inspect)).resolves.toBe("https://x.example.test/");
        // Metadata endpoints stay closed, also in decimal or IPv4-mapped IPv6 spelling.
        for (const metadata of ["http://169.254.169.254/latest/meta-data", "http://2852039166/", "http://[::ffff:169.254.169.254]/", "http://[fe80::1]/"]) {
            await expect(withAuditTarget(root, { url: metadata, allow_remote: true }, inspect), metadata).rejects.toThrow(/Link-local/);
        }
    } finally {
        vi.unstubAllEnvs();
    }
});

it("serves project resources, including root-relative assets, and closes the temporary server", async () => {
    writeFileSync(path.join(root, ".env"), "private");
    const url = await withAuditTarget(root, { path: "example page.html" }, async url => {
        expect(await (await fetch(url)).text()).toContain("Faint text");
        expect((await fetch(new URL("/site.js", url))).headers.get("content-type")).toContain("javascript");
        expect((await fetch(new URL("/missing-logo.svg", url))).status).toBe(404);
        expect((await fetch(new URL("/.env", url))).status).toBe(404);
        return url;
    });
    await expect(fetch(url)).rejects.toThrow();
});

it("keeps path-backed browser navigation and subresources on the temporary origin", () => {
    expect(isAuditRequestAllowed("http://127.0.0.1:8123/index.html", "http://127.0.0.1:8123/site.js")).toBe(true);
    expect(isAuditRequestAllowed("http://127.0.0.1:8123/index.html", "http://169.254.169.254/latest/meta-data")).toBe(false);
    expect(isAuditRequestAllowed("http://127.0.0.1:8123/index.html", "https://example.test/redirect")).toBe(false);
    expect(isAuditRequestAllowed("http://127.0.0.1:8123/index.html", "data:text/plain,ok")).toBe(true);
});

const repo = fileURLToPath(new URL("../", import.meta.url));
const browser = findAuditBrowser(repo);
// CI sets NREKI_REQUIRE_AUDIT_BROWSER=1 where Chrome or Edge is installed: there this test must
// run, and a missing browser fails it instead of skipping it.
const required = process.env.NREKI_REQUIRE_AUDIT_BROWSER === "1";
const linuxRoot = process.platform === "linux" && process.getuid?.() === 0;
it.skipIf(!required && (!browser || linuxRoot))(
    "returns browser findings through the MCP audit action for HTML paths and URLs", async () => {
        if (!browser) throw new Error("NREKI_REQUIRE_AUDIT_BROWSER=1, but no Chrome or Edge was found: set CHROME_BIN.");
        if (linuxRoot) throw new Error("NREKI_REQUIRE_AUDIT_BROWSER=1, but Linux runs as root: Chrome's sandbox refuses root.");
        const startup = process.env.NREKI_AUDIT_STARTUP_MS;
        const client = new Client({ name: "web-audit-test", version: "1" });
        const transport = new StdioClientTransport({
            command: process.execPath, cwd: root, stderr: "pipe",
            args: [path.join(repo, "node_modules/tsx/dist/cli.mjs"), path.join(repo, "src/index.ts")],
            env: {
                VITEST: "true", CHROME_BIN: browser, NREKI_TRUST_DIR: path.join(root, ".nreki-trust"),
                ...(startup ? { NREKI_AUDIT_STARTUP_MS: startup } : {}),
            },
        });
        try {
            await client.connect(transport);
            const audit = async (target: { path?: string; url?: string }) => {
                const result = await client.callTool({ name: "nreki_guard", arguments: { action: "audit", ...target } });
                const text = JSON.stringify(result.content);
                expect(result.isError, text).toBeFalsy();
                return text;
            };
            const output = await audit({ path: "example page.html" });
            for (const fragment of ["fixture console error", "404 ", "missing-logo.svg", "Viewport 390px", "Viewport 1440px",
                "Overflow: 1", "Low contrast: 1", "p#pale", "dialog#help outside"]) expect(output).toContain(fragment);
            expect(output.length).toBeLessThan(2500);
            const urlOutput = await withAuditTarget(root, { path: "example page.html" }, url => audit({ url }));
            expect(urlOutput).toContain("fixture console error");
        } finally {
            await client.close();
        }
    }, 120_000,
);
