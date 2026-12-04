import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { withAuditTarget } from "../src/utils/audit-target.js";
import { findAuditBrowser, waitForDevToolsPort } from "../src/utils/audit-browser.js";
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
    expect(reads).toEqual(Array(5).fill("DevToolsActivePort"));

    await expect(waitForDevToolsPort(root, AbortSignal.timeout(5_000), async () => { throw failing("EISDIR"); })).rejects.toThrow(/EISDIR/);
    await expect(waitForDevToolsPort(root, AbortSignal.timeout(200), async () => { throw failing("EBUSY"); })).rejects.toThrow(/timeout|aborted/i);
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
it.skipIf(!browser || (process.platform === "linux" && process.getuid?.() === 0))(
    "returns browser findings through the MCP audit action for HTML paths and URLs", async () => {
        const client = new Client({ name: "web-audit-test", version: "1" });
        const transport = new StdioClientTransport({
            command: process.execPath, cwd: root, stderr: "pipe",
            args: [path.join(repo, "node_modules/tsx/dist/cli.mjs"), path.join(repo, "src/index.ts")],
            env: { VITEST: "true", CHROME_BIN: browser!, NREKI_TRUST_DIR: path.join(root, ".nreki-trust") },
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
    }, 90_000,
);
