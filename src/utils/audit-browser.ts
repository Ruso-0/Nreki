import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { isJsonObject, type Json, jsonAt, type JsonObject } from "./json.js";
import { buildSafeChildEnv, killProcessTree, resolveExecutable } from "./safe-exec.js";
import { asError, codeOf } from "./errors.js";
import { onText } from "./chunks.js";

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
        /** Network.webSocketCreated */
        url?: string;
    };
}

const textIn = (value: Json | undefined): string | undefined => typeof value === "string" ? value : undefined;

/** An argument of a console call: a primitive comes as its value, anything else with its description. */
function consoleArgument(arg: Json): { value?: string | number | boolean; description?: string } {
    const value = jsonAt(arg, "value");
    return {
        value: typeof value === "string" || typeof value === "number" || typeof value === "boolean" ? value : undefined,
        description: textIn(jsonAt(arg, "description")),
    };
}

/** The fields the audit uses of what the browser says, each one checked. */
function auditEvent(method: string, params: Json | undefined): AuditEvent {
    const said = isJsonObject(params) ? params : {};
    const text = textIn(jsonAt(said, "exceptionDetails", "text"));
    const requestUrl = textIn(jsonAt(said, "request", "url")), responseUrl = textIn(jsonAt(said, "response", "url"));
    const status = jsonAt(said, "response", "status");
    return {
        method,
        params: {
            type: textIn(said.type),
            args: Array.isArray(said.args) ? said.args.map(consoleArgument) : undefined,
            exceptionDetails: text === undefined ? undefined
                : { text, exception: { description: textIn(jsonAt(said, "exceptionDetails", "exception", "description")) } },
            name: textIn(said.name),
            loaderId: textIn(said.loaderId),
            requestId: textIn(said.requestId),
            resourceType: textIn(said.resourceType),
            request: requestUrl === undefined ? undefined : { url: requestUrl },
            response: responseUrl === undefined || typeof status !== "number" ? undefined : { status, url: responseUrl },
            errorText: textIn(said.errorText),
            canceled: said.canceled === true,
            url: textIn(said.url),
        },
    };
}

export interface AuditConnection {
    /** What the browser answers to one command of its protocol. */
    send(method: string, params?: JsonObject): Promise<JsonObject>;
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
            if (!PORT_FILE_PENDING.has(codeOf(e) ?? "")) throw e;
        }
        await delay(40, undefined, { signal });
    }
}

/**
 * Time for the browser to start and answer on its DevTools port. It does not
 * count toward the audit's own time: a cold start on a busy machine is slow
 * (ubuntu-latest CI once spent the whole audit budget before /json/list answered).
 */
export const AUDIT_STARTUP_MS = 30_000;
/** Time for the audit itself, from the moment its page is connected. */
export const AUDIT_RUN_MS = 25_000;

/** The startup time: NREKI_AUDIT_STARTUP_MS, whole milliseconds from 1 to 600 s; else AUDIT_STARTUP_MS. */
export function auditStartupMs(env: NodeJS.ProcessEnv = process.env): number {
    const raw = env.NREKI_AUDIT_STARTUP_MS ?? "";
    const ms = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
    return ms >= 1_000 && ms <= 600_000 ? ms : AUDIT_STARTUP_MS;
}

/**
 * How far a browser start got, and when: an error names the stage it stopped at. "Did not answer
 * within 30 s" alone read the same for a port file never written, a /json/list that never
 * answered and a WebSocket that never opened (three CI failures, 2026-12-07).
 */
export class StartupProgress {
    private readonly started = performance.now();
    private stage = "waiting for DevToolsActivePort";

    reach(stage: string): void {
        this.stage = stage;
    }

    toString(): string {
        return `${this.stage}, ${Math.round(performance.now() - this.started)} ms after start`;
    }
}

/** A startup that ran out of time, as opposed to a browser that exited or failed. */
function startupTimedOut(startup: AbortSignal): boolean {
    try {
        startup.throwIfAborted();
        return false;
    } catch (reason) {
        return reason instanceof Error && reason.name === "TimeoutError";
    }
}

/** Fails, with its reason, when the signal stops the work: now, if it already did. Nobody has to wait for it. */
function cutBy(signal: AbortSignal): Promise<never> {
    const cut = new Promise<never>((_, reject) => {
        const stop = () => { try { signal.throwIfAborted(); } catch (reason) { reject(asError(reason)); } };
        signal.addEventListener("abort", stop, { once: true });
        stop();
    });
    cut.catch(() => undefined);
    return cut;
}

/** The browser's last output for an error message; nothing when it printed nothing. */
const stderrNote = (output: string): string => output ? `\nBrowser stderr (last 4 KB):\n${output}` : "";

const startupTimeoutError = (ms: number, progress: StartupProgress, output = ""): Error =>
    new Error(`The browser did not answer on its local DevTools port within ${ms / 1000} s (stage: ${progress}). ` +
        "Run the audit again; if it keeps failing, check CHROME_BIN." + stderrNote(output));

/** Chromium leaves the process running after rejecting the DevTools profile. */
const DEVTOOLS_REFUSED_RE = /DevTools remote debugging requires a non-default data directory/i;

/** Reads `stream` to its end, so the browser never blocks on a full pipe, keeping its last 4 KB. */
function keepTail(stream: Readable | null, onUpdate: (output: string) => void): () => string {
    let tail = "";
    onText(stream, text => {
        // Match across chunk boundaries and before trimming a noisy chunk.
        const output = tail + text;
        tail = output.slice(-4096);
        onUpdate(output);
    });
    return () => tail.trim();
}

/** `promise` settled within `ms` (true) or not yet (false); the wait keeps no process alive. */
const within = (promise: Promise<void>, ms: number): Promise<boolean> =>
    Promise.race([promise.then(() => true), delay(ms, false, { ref: false })]);

/**
 * Chrome's arguments for one audit. The temporary profile stays away from the
 * OS keyring: `--password-store=basic` skips the Linux Secret Service, whose
 * D-Bus calls can stall a start for D-Bus's 25 s default timeout, and
 * `--use-mock-keychain` skips the macOS Keychain and its prompt.
 */
export function auditBrowserArgs(profile: string, proxyServer?: string): string[] {
    // Every connection through NREKI's egress proxy (audit-egress.ts): "<-loopback>" removes
    // Chromium's implicit localhost bypass; QUIC and WebRTC UDP would not go through a proxy.
    const egress = proxyServer ? [
        "--proxy-server=" + proxyServer, "--proxy-bypass-list=<-loopback>", "--disable-quic",
        "--dns-prefetch-disable", "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
    ] : [];
    return [
        "--headless", "--remote-debugging-address=127.0.0.1", "--remote-debugging-port=0",
        "--user-data-dir=" + profile, "--no-first-run", "--no-default-browser-check",
        "--disable-extensions", "--disable-background-networking",
        "--password-store=basic", "--use-mock-keychain", ...egress, "about:blank",
    ];
}

/**
 * The DevTools port and first page of the browser starting in `profile`. The
 * page can be listed a moment after the port file is written: /json/list is
 * asked again every 50 ms until it lists one. When `startup` times out first,
 * the error says that the browser did not answer, and at which stage, not just
 * that an operation was aborted.
 */
export async function findAuditPage(
    profile: string,
    startup: AbortSignal,
    startupMs: number = AUDIT_STARTUP_MS,
    read?: (file: string) => Promise<string>,
    progress: StartupProgress = new StartupProgress(),
): Promise<{ port: string; pageId: string }> {
    try {
        const port = await waitForDevToolsPort(profile, startup, read);
        if (!/^\d{1,5}$/.test(port)) throw new Error("Invalid local DevTools port.");
        progress.reach("asking /json/list for a page");
        for (;;) {
            try {
                const tabs = await (await fetch("http://127.0.0.1:" + port + "/json/list", { signal: startup })).json();
                const pageId = Array.isArray(tabs) ? jsonAt(tabs.find(target => jsonAt(target, "type") === "page"), "id") : undefined;
                if (typeof pageId === "string") return { port, pageId };
            } catch (error) {
                // A refused connection or a half-written list is asked again; an abort ends the wait.
                if (startup.aborted) throw error;
            }
            await delay(50, undefined, { signal: startup });
        }
    } catch (error) {
        if (startupTimedOut(startup)) throw startupTimeoutError(startupMs, progress);
        throw error;
    }
}

/** Connect only to the new page in our own temporary profile and loopback port. */
export async function withAuditBrowser<T>(
    executable: string,
    onEvent: (event: AuditEvent) => void,
    inspect: (connection: AuditConnection) => Promise<T>,
    allowRequest: AuditRequestPolicy = () => true,
    launch: {
        proxyServer?: string;
        spawnBrowser?: (executable: string, args: string[], options: SpawnOptions) => ChildProcess;
    } = {},
): Promise<T> {
    const profile = await mkdtemp(path.join(tmpdir(), "nreki-web-audit-"));
    const startupMs = auditStartupMs();
    const progress = new StartupProgress();
    let socket: WebSocket | undefined;
    // Its stderr is read throughout; its last 4 KB go into an error, if one comes.
    const spawnFn = launch.spawnBrowser ?? spawn;
    const browser = spawnFn(executable, auditBrowserArgs(profile, launch.proxyServer), {
        cwd: profile, stdio: ["ignore", "ignore", "pipe"], windowsHide: true,
        env: buildSafeChildEnv(["HOME", "PATH", "TMPDIR", "TEMP", "TMP", "LANG", "XDG_RUNTIME_DIR"]),
    });
    const stopped = new AbortController();
    let starting = true;
    const output = keepTail(browser.stderr, text => {
        if (!starting || stopped.signal.aborted || !DEVTOOLS_REFUSED_RE.test(text)) return;
        const detail = /\b0x3F0\b/i.test(text)
            ? " The browser also reported Windows error 0x3F0. Check access to the user profile."
            : " Check whether the browser accepts the temporary user profile.";
        stopped.abort(new Error(
            `Browser refused local DevTools remote debugging while ${progress}.${detail}` +
            stderrNote(text.slice(-4096).trim()),
        ));
    });
    browser.once("error", e => stopped.abort(e));
    const closed = new Promise<void>(resolve => browser.once("close", (code, reason) => {
        stopped.abort(new Error(`Browser exited (${code ?? reason}) while ${progress}. ` +
            "Check CHROME_BIN and browser sandbox support." + stderrNote(output())));
        resolve();
    }));
    const startup = AbortSignal.any([stopped.signal, AbortSignal.timeout(startupMs)]);
    let signal = startup;
    try {
        const { port, pageId } = await findAuditPage(profile, startup, startupMs, undefined, progress);
        progress.reach("opening the DevTools WebSocket");
        const ws = new WebSocket("ws://127.0.0.1:" + port + "/devtools/page/" + encodeURIComponent(pageId));
        socket = ws;
        ws.addEventListener("close", () => stopped.abort(new Error("Browser disconnected.")));
        ws.addEventListener("error", () => stopped.abort(new Error("Local DevTools connection failed.")));
        const opened = new Promise<void>(resolve => ws.addEventListener("open", () => resolve(), { once: true }));
        await Promise.race([opened, cutBy(startup)]);
        starting = false;
        progress.reach("running the audit");
        signal = AbortSignal.any([stopped.signal, AbortSignal.timeout(AUDIT_RUN_MS)]);

        let nextId = 0;
        /** The commands that wait for their reply, by number. */
        const waiting = new Map<number, (reply: JsonObject) => void>();
        const running = signal, cut = cutBy(running);
        const send = async (method: string, params: JsonObject = {}): Promise<JsonObject> => {
            running.throwIfAborted();
            const id = ++nextId;
            const answered = new Promise<JsonObject>(resolve => waiting.set(id, resolve));
            ws.send(JSON.stringify({ id, method, params }));
            const reply = await Promise.race([answered, cut]);
            if (reply.error) throw new Error(method + ": " + (textIn(jsonAt(reply, "error", "message")) ?? "the browser refused the command"));
            return isJsonObject(reply.result) ? reply.result : {};
        };
        ws.addEventListener("message", (event: MessageEvent<string | ArrayBuffer | Blob>) => {
            const packet = typeof event.data === "string" ? JSON.parse(event.data) : null;
            if (!isJsonObject(packet)) return;
            if (typeof packet.id === "number") {
                waiting.get(packet.id)?.(packet);
                waiting.delete(packet.id);
            } else if (typeof packet.method === "string") {
                const heard = auditEvent(packet.method, packet.params);
                const { requestId, request, resourceType } = heard.params;
                if (heard.method === "Fetch.requestPaused" && requestId) {
                    const permitted = request !== undefined && allowRequest(request.url, resourceType);
                    void (permitted ? send("Fetch.continueRequest", { requestId })
                        : send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" })).catch(() => undefined);
                }
                onEvent(heard);
            }
        });
        return await inspect({
            signal,
            send,
        });
    } catch (error) {
        if (signal === startup && startupTimedOut(startup)) throw startupTimeoutError(startupMs, progress, output());
        signal.throwIfAborted();
        throw error;
    } finally {
        starting = false;
        try {
            if (socket?.readyState === WebSocket.OPEN) {
                socket.send(JSON.stringify({ id: -1, method: "Browser.close" }));
                await within(closed, 1000);
            }
        } finally {
            socket?.close();
            if (browser.exitCode === null && browser.signalCode === null) browser.kill();
            // The wait is bounded: a browser the kill does not end, or whose children keep its
            // output open, goes with its whole process tree before the profile is removed.
            if (!await within(closed, 2_000)) {
                killProcessTree(browser);
                await within(closed, 3_000);
            }
            await rm(profile, { recursive: true, force: true, maxRetries: 12, retryDelay: 100 });
        }
    }
}
