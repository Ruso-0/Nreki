import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { buildSafeChildEnv, resolveExecutable } from "./safe-exec.js";

export function findAuditBrowser(projectRoot: string): string | null {
    const standard = process.platform === "win32"
        ? [process.env.ProgramFiles, process.env["ProgramFiles(x86)"], process.env.LOCALAPPDATA]
            .filter((dir): dir is string => Boolean(dir))
            .flatMap(dir => [path.join(dir, "Google/Chrome/Application/chrome.exe"), path.join(dir, "Microsoft/Edge/Application/msedge.exe")])
        : ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
            "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge", "google-chrome", "chromium", "chromium-browser", "microsoft-edge"];
    const candidates = process.env.CHROME_BIN ? [process.env.CHROME_BIN] : standard;
    return candidates.map(bin => resolveExecutable(bin, { projectRoot })).find(bin => bin !== null) ?? null;
}

/** Only the protocol fields used by the read-only page audit. */
export interface AuditEvent {
    method: string;
    params: {
        type?: string;
        args?: { value?: string | number | boolean; description?: string }[];
        exceptionDetails?: { text: string; exception?: { description?: string } };
        name?: string;
        loaderId?: string;
        requestId?: string;
        resourceType?: string;
        request?: { url: string };
        response?: { status: number; url: string };
        errorText?: string;
        canceled?: boolean;
    };
}

export interface AuditConnection {
    send<T = void>(method: string, params?: object): Promise<T>;
    signal: AbortSignal;
}

export type AuditRequestPolicy = (url: string, resourceType?: string) => boolean;

/**
 * Not there yet: the file does not exist, or Chrome on Windows still holds it
 * open while writing it (EBUSY, a sharing violation; EPERM, a pending replace).
 */
const PORT_FILE_PENDING = new Set(["ENOENT", "EBUSY", "EPERM"]);

/**
 * The port Chrome writes to `<profile>/DevToolsActivePort` once its DevTools
 * server listens ("<port>\n/devtools/browser/<id>"). Polls every 40 ms until
 * the file can be read; `signal` bounds the wait.
 */
export async function waitForDevToolsPort(
    profile: string,
    signal: AbortSignal,
    read: (file: string) => Promise<string> = file => readFile(file, "utf8"),
): Promise<string> {
    for (;;) {
        signal.throwIfAborted();
        try {
            const port = (await read(path.join(profile, "DevToolsActivePort"))).split(/\r?\n/)[0];
            if (port) return port;
        } catch (e) {
            if (!PORT_FILE_PENDING.has((e as NodeJS.ErrnoException).code ?? "")) throw e;
        }
        await delay(40, undefined, { signal });
    }
}

/** Connect only to the new page in our own temporary profile and loopback port. */
export async function withAuditBrowser<T>(
    executable: string,
    onEvent: (event: AuditEvent) => void,
    inspect: (connection: AuditConnection) => Promise<T>,
    allowRequest: AuditRequestPolicy = () => true,
    launch: { proxyServer?: string } = {},
): Promise<T> {
    const profile = await mkdtemp(path.join(tmpdir(), "nreki-web-audit-"));
    let socket: WebSocket | undefined;
    // Every connection through NREKI's egress proxy (audit-egress.ts): "<-loopback>" removes
    // Chromium's implicit localhost bypass; QUIC and WebRTC UDP would not go through a proxy.
    const egress = launch.proxyServer ? [
        "--proxy-server=" + launch.proxyServer, "--proxy-bypass-list=<-loopback>", "--disable-quic",
        "--dns-prefetch-disable", "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
    ] : [];
    const browser = spawn(executable, [
        "--headless", "--remote-debugging-address=127.0.0.1", "--remote-debugging-port=0",
        "--user-data-dir=" + profile, "--no-first-run", "--no-default-browser-check",
        "--disable-extensions", "--disable-background-networking", ...egress, "about:blank",
    ], {
        cwd: profile, stdio: "ignore", windowsHide: true,
        env: buildSafeChildEnv(["HOME", "PATH", "TMPDIR", "TEMP", "TMP", "LANG", "XDG_RUNTIME_DIR"]),
    });
    const stopped = new AbortController();
    browser.once("error", e => stopped.abort(e));
    const closed = new Promise<void>(resolve => browser.once("close", (code, reason) => {
        stopped.abort(new Error("Browser exited (" + (code ?? reason) + "). Check CHROME_BIN and browser sandbox support."));
        resolve();
    }));
    const signal = AbortSignal.any([stopped.signal, AbortSignal.timeout(25_000)]);
    try {
        const port = await waitForDevToolsPort(profile, signal);
        if (!/^\d{1,5}$/.test(port)) throw new Error("Invalid local DevTools port.");
        const tabs: { id: string; type: string }[] = await (await fetch("http://127.0.0.1:" + port + "/json/list", { signal })).json();
        const tab = tabs.find(target => target.type === "page");
        if (!tab) throw new Error("Browser did not create an audit page.");
        const ws = new WebSocket("ws://127.0.0.1:" + port + "/devtools/page/" + encodeURIComponent(tab.id));
        socket = ws;
        ws.addEventListener("close", () => stopped.abort(new Error("Browser disconnected.")));
        ws.addEventListener("error", () => stopped.abort(new Error("Local DevTools connection failed.")));
        await once(ws, "open", { signal });

        let nextId = 0;
        const replies = new EventTarget();
        const send = async <R>(method: string, params: object = {}): Promise<R> => {
            const id = ++nextId;
            const reply = once(replies, String(id), { signal });
            ws.send(JSON.stringify({ id, method, params }));
            const [event] = await reply;
            const packet = (event as CustomEvent<{ error?: { message: string }; result: R }>).detail;
            if (packet.error) throw new Error(method + ": " + packet.error.message);
            return packet.result;
        };
        ws.addEventListener("message", event => {
            const packet = JSON.parse(String(event.data));
            if (packet.id !== undefined) replies.dispatchEvent(new CustomEvent(String(packet.id), { detail: packet }));
            else {
                if (packet.method === "Fetch.requestPaused" && packet.params?.requestId) {
                    const requestUrl = packet.params.request?.url;
                    const permitted = typeof requestUrl === "string" && allowRequest(requestUrl, packet.params.resourceType);
                    const method = permitted ? "Fetch.continueRequest" : "Fetch.failRequest";
                    const params = permitted
                        ? { requestId: packet.params.requestId }
                        : { requestId: packet.params.requestId, errorReason: "BlockedByClient" };
                    void send(method, params).catch(() => undefined);
                }
                onEvent(packet);
            }
        });
        return await inspect({
            signal,
            send,
        });
    } catch (error) {
        if (signal.aborted) throw signal.reason;
        throw error;
    } finally {
        try {
            if (socket?.readyState === WebSocket.OPEN) {
                socket.send(JSON.stringify({ id: -1, method: "Browser.close" }));
                await Promise.race([closed, delay(1000)]);
            }
        } finally {
            socket?.close();
            if (browser.exitCode === null && browser.signalCode === null) browser.kill();
            await closed;
            await rm(profile, { recursive: true, force: true, maxRetries: 12, retryDelay: 100 });
        }
    }
}
