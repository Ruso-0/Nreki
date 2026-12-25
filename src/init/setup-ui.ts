/**
 * init/setup-ui.ts — Zero-dependency local browser Setup Box (`127.0.0.1`)
 * opened by `npx nreki init` / `npx nreki key` so each user gets a clean visual
 * card on Windows, macOS, and Linux to paste and verify their Voyage API key
 * and confirm their AI coding agents.
 *
 * Resilience & security:
 *   - Bound strictly to `127.0.0.1` on an ephemeral OS port with a random
 *     128-bit session token (`x-nreki-token`) and no external network assets.
 *   - The page immediately pings `/api/opened` on load. If the browser fails to
 *     open within `openTimeoutMs` (headless SSH, sandbox, broken file handler),
 *     the server closes cleanly and returns `null` so `voyage-prompt.ts` falls
 *     back to the native Windows dialog or hidden terminal prompt.
 *   - Voyage key validation runs inline via `/api/submit` before closing, so a
 *     typo or expired key shows an inline error inside the card without closing.
 */

import { spawn } from "child_process";
import crypto from "crypto";
import http from "http";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "net";
import { jsonAt } from "../utils/json.js";
import { checkVoyageKey, type VoyageKeyCheck } from "../utils/voyage-key.js";
import { isSpanish, type DialogTexts, type VoyageChoice } from "./voyage-prompt.js";

export interface SetupUiOptions {
    texts: DialogTexts;
    locale?: string;
    check?: (key: string) => Promise<VoyageKeyCheck>;
    openBrowser?: (url: string) => boolean;
    /** Max wait for the browser tab to load `/api/opened` before falling back. */
    openTimeoutMs?: number;
    /** Max total idle time once the browser tab is open. */
    sessionTimeoutMs?: number;
}

export interface SetupUiOutcome {
    choice: VoyageChoice;
    /** When `choice.kind === "key"`, the check already completed in `/api/submit`. */
    verified?: VoyageKeyCheck;
}

export function launchSystemBrowser(url: string, platform: NodeJS.Platform = process.platform): boolean {
    try {
        const child = platform === "win32"
            ? spawn("cmd.exe", ["/c", "start", "", url], { stdio: "ignore", detached: true, windowsHide: true })
            : platform === "darwin"
                ? spawn("open", [url], { stdio: "ignore", detached: true })
                : spawn("xdg-open", [url], { stdio: "ignore", detached: true });
        child.on("error", () => { /* handled via /api/opened timeout */ });
        child.unref();
        return true;
    } catch {
        return false;
    }
}

function escapeHtml(s: string): string {
    return s
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
}

function renderSetupHtml(texts: DialogTexts, token: string, es: boolean): string {
    const ui = es
        ? {
            heading: "Búsqueda semántica", clients: "Clientes compatibles", optional: "Opcional",
            keyLink: "Obtener una clave", privacy: "Datos que se envían a Voyage",
            saved: "Clave disponible", show: "Mostrar", hide: "Ocultar",
            checking: "Verificando la clave con Voyage AI…", doneTitle: "Configuración recibida",
            doneBody: "Ya puedes cerrar esta pestaña y volver a tu terminal.",
        }
        : {
            heading: "Semantic search", clients: "Supported clients", optional: "Optional",
            keyLink: "Get an API key", privacy: "Data sent to Voyage",
            saved: "Key available", show: "Show", hide: "Hide",
            checking: "Checking the key with Voyage AI…", doneTitle: "Setup received",
            doneBody: "You can close this tab and return to your terminal.",
        };
    const [instructions, ...privacy] = texts.message.split(/\r?\n\s*\r?\n/);
    const style = readFileSync(new URL("../../templates/voyage-setup.css", import.meta.url), "utf8");
    // The card is always dark: keep the wordmark's dark-scheme colors on, whether or not the
    // browser passes the page's color-scheme into an <img> (current Chromium and Firefox do).
    const logo = Buffer.from(readFileSync(new URL("../../templates/nreki-logo.svg", import.meta.url), "utf8")
        .replace("@media (prefers-color-scheme: dark)", "@media all"), "utf8").toString("base64");
    const icon = readFileSync(new URL("../../templates/nreki-icono.svg", import.meta.url), "base64");
    const cfgJson = JSON.stringify({
        token, hasSavedKey: texts.hasSavedKey, emptyField: texts.emptyField, initialError: texts.error ?? "",
        showText: ui.show, hideText: ui.hide, checkingText: ui.checking, doneBody: ui.doneBody,
    }).replace(/</g, "\\u003c");

    return `<!doctype html>
<html lang="${es ? "es" : "en"}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(texts.title)}</title>
<link rel="icon" type="image/svg+xml" href="data:image/svg+xml;base64,${icon}">
<style>${style}</style>
</head>
<body>
  <main class="card">
    <header class="masthead">
      <img class="wordmark" src="data:image/svg+xml;base64,${logo}" alt="NREKI" width="112" height="31">
      <span class="host"><span aria-hidden="true"></span>127.0.0.1</span>
    </header>
    <div id="formView">
      <section class="settings" aria-labelledby="heading">
        <h1 id="heading">${escapeHtml(ui.heading)}</h1>
        <p class="intro" id="keyHelp">${escapeHtml(instructions)}</p>
        <div class="label-row">
          <label for="keyInput">Voyage API Key</label>
          <span class="field-state">${escapeHtml(texts.hasSavedKey ? ui.saved : ui.optional)}</span>
        </div>
        <div class="input-row">
          <input id="keyInput" type="password" autocomplete="off" autocapitalize="none" spellcheck="false"
            aria-describedby="keyHelp statusBox" placeholder="pa-…" autofocus>
          <button id="toggleBtn" type="button" aria-controls="keyInput">${escapeHtml(ui.show)}</button>
        </div>
        <div id="statusBox" class="status" role="status" aria-live="polite"></div>
        <a class="key-link" href="https://dashboard.voyageai.com/" target="_blank" rel="noopener noreferrer">${escapeHtml(ui.keyLink)}
          <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M4 12 12 4M4.5 4H12v7.5" stroke="currentColor" stroke-width="1.4"/></svg>
        </a>
        ${privacy.length ? `<aside class="privacy"><h2>${escapeHtml(ui.privacy)}</h2>${privacy.map(p => `<p>${escapeHtml(p)}</p>`).join("")}</aside>` : ""}
        <div class="actions">
          <button id="localBtn" class="secondary" type="button">${escapeHtml(texts.secondary)}</button>
          <button id="saveBtn" class="primary" type="button">${escapeHtml(texts.primary)}</button>
        </div>
      </section>
      <footer class="clients">
        <h2>${escapeHtml(ui.clients)}</h2>
        <ul><li>Claude Code</li><li>Antigravity</li><li>Cursor</li><li>Codex</li><li>VS Code</li></ul>
      </footer>
    </div>
    <section id="doneView" class="done" aria-labelledby="doneTitle" hidden>
      <svg width="32" height="32" viewBox="0 0 32 32" aria-hidden="true" fill="none">
        <circle cx="16" cy="16" r="14" stroke="currentColor"/><path d="m9.5 16.2 4.2 4.1 8.8-9" stroke="currentColor" stroke-width="1.8"/>
      </svg>
      <h1 id="doneTitle" tabindex="-1">${escapeHtml(ui.doneTitle)}</h1>
      <p id="doneBody"></p>
    </section>
  </main>
<script>
  const CFG = ${cfgJson};
  const input = document.getElementById("keyInput");
  const toggleBtn = document.getElementById("toggleBtn");
  const saveBtn = document.getElementById("saveBtn");
  const localBtn = document.getElementById("localBtn");
  const statusBox = document.getElementById("statusBox");

  if (CFG.initialError) statusBox.textContent = CFG.initialError;

  fetch("/api/opened", {
    method: "POST",
    headers: { "x-nreki-token": CFG.token }
  }).catch(() => {});

  toggleBtn.addEventListener("click", () => {
    const hidden = input.type === "password";
    input.type = hidden ? "text" : "password";
    toggleBtn.textContent = hidden ? CFG.hideText : CFG.showText;
    input.focus();
  });

  function setBusy(busy, infoText) {
    saveBtn.disabled = busy;
    localBtn.disabled = busy;
    toggleBtn.disabled = busy;
    input.disabled = busy;
    if (infoText !== undefined) {
      statusBox.className = busy ? "status info" : "status";
      statusBox.textContent = infoText;
    }
  }

  async function submitChoice(payload) {
    setBusy(true, payload.action === "key" ? CFG.checkingText : "");
    try {
      const res = await fetch("/api/submit", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-nreki-token": CFG.token },
        body: JSON.stringify(payload)
      });
      const data = await res.json();
      if (!data.ok) {
        setBusy(false, data.error || "Error");
        input.focus();
        return;
      }
      input.value = "";
      document.getElementById("formView").hidden = true;
      document.getElementById("doneBody").textContent = data.message || CFG.doneBody;
      document.getElementById("doneView").hidden = false;
      document.getElementById("doneTitle").focus();
      setTimeout(() => { try { window.close(); } catch {} }, 1200);
    } catch (err) {
      setBusy(false, String(err));
    }
  }

  saveBtn.addEventListener("click", () => {
    const key = input.value.trim();
    if (key) {
      submitChoice({ action: "key", key });
    } else if (CFG.hasSavedKey) {
      submitChoice({ action: "use-saved" });
    } else {
      statusBox.className = "status";
      statusBox.textContent = CFG.emptyField;
      input.focus();
    }
  });

  localBtn.addEventListener("click", () => {
    submitChoice({ action: "local" });
  });

  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); saveBtn.click(); }
  });
</script>
</body>
</html>`;
}

function readRequestBody(req: http.IncomingMessage, maxBytes = 8192): Promise<string> {
    return new Promise((resolve, reject) => {
        let body = "";
        req.setEncoding("utf8");
        req.on("data", (chunk: string) => {
            body += chunk;
            if (body.length > maxBytes) {
                req.destroy();
                reject(new Error("payload too large"));
            }
        });
        req.on("end", () => resolve(body));
        req.on("error", reject);
    });
}

export interface SetupUiHttpReply {
    status: number;
    headers: Record<string, string>;
    body: string;
}

export interface SetupUiController {
    token: string;
    opened: boolean;
    outcome: SetupUiOutcome | null;
    dispatch: (req: {
        method: string;
        pathname: string;
        queryToken?: string | null;
        headerToken?: string | null;
        rawBody?: string;
    }) => Promise<SetupUiHttpReply>;
}

/**
 * Pure HTTP state machine backing the `127.0.0.1` setup box, separated from the
 * TCP socket so unit tests can exercise every route even in no-network sandboxes.
 */
export function createSetupUiController(opts: {
    texts: DialogTexts;
    locale?: string;
    check?: (key: string) => Promise<VoyageKeyCheck>;
    token?: string;
    onOpened?: () => void;
    onFinish?: (outcome: SetupUiOutcome) => void;
}): SetupUiController {
    const es = isSpanish(opts.locale);
    const check = opts.check ?? ((k: string) => checkVoyageKey(k));
    const token = opts.token ?? crypto.randomBytes(16).toString("hex");
    const html = renderSetupHtml(opts.texts, token, es);

    const ctrl: SetupUiController = {
        token,
        opened: false,
        outcome: null,
        dispatch: async ({ method, pathname, queryToken, headerToken, rawBody }): Promise<SetupUiHttpReply> => {
            if (method === "GET" && pathname === "/") {
                if (queryToken !== token) {
                    return {
                        status: 403,
                        headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
                        body: "Forbidden",
                    };
                }
                return {
                    status: 200,
                    headers: {
                        "Content-Type": "text/html; charset=utf-8",
                        "Cache-Control": "no-store",
                        "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src data:;",
                    },
                    body: html,
                };
            }

            if (method === "POST" && headerToken === token) {
                if (pathname === "/api/opened") {
                    ctrl.opened = true;
                    opts.onOpened?.();
                    return {
                        status: 200,
                        headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
                        body: JSON.stringify({ ok: true }),
                    };
                }

                if (pathname === "/api/submit") {
                    ctrl.opened = true;
                    opts.onOpened?.();
                    const sent = JSON.parse(rawBody ?? "{}");
                    const action = jsonAt(sent, "action"), typedKey = jsonAt(sent, "key");

                    if (action === "local") {
                        const outcome: SetupUiOutcome = { choice: { kind: "local" } };
                        ctrl.outcome = outcome;
                        opts.onFinish?.(outcome);
                        return {
                            status: 200,
                            headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
                            body: JSON.stringify({
                                ok: true,
                                message: es
                                    ? "Instalando NREKI con búsqueda local (sin Voyage). Ya puedes cerrar esta pestaña."
                                    : "Installing NREKI with local search only. You can close this tab.",
                            }),
                        };
                    }

                    if (action === "use-saved") {
                        const outcome: SetupUiOutcome = { choice: { kind: "use-saved" } };
                        ctrl.outcome = outcome;
                        opts.onFinish?.(outcome);
                        return {
                            status: 200,
                            headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
                            body: JSON.stringify({
                                ok: true,
                                message: es
                                    ? "Usando tu API key de Voyage guardada. Ya puedes cerrar esta pestaña."
                                    : "Using your saved Voyage API key. You can close this tab.",
                            }),
                        };
                    }

                    if (action === "key" && typeof typedKey === "string") {
                        const key = typedKey.trim();
                        if (!/^[\x21-\x7e]{8,256}$/.test(key)) {
                            return {
                                status: 200,
                                headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
                                body: JSON.stringify({
                                    ok: false,
                                    error: es
                                        ? "Esa clave no tiene formato válido (sin espacios, ej. pa-...)."
                                        : "That does not look like a valid Voyage API key (no spaces, e.g. pa-...).",
                                }),
                            };
                        }
                        const checkResult = await check(key);
                        if (checkResult.status === "invalid") {
                            return {
                                status: 200,
                                headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
                                body: JSON.stringify({
                                    ok: false,
                                    error: es
                                        ? `Voyage rechazó esa clave (HTTP ${checkResult.httpStatus}). Verifica haberla copiado completa.`
                                        : `Voyage rejected that key (HTTP ${checkResult.httpStatus}). Check that you copied the whole key.`,
                                }),
                            };
                        }
                        const message = checkResult.status === "valid"
                            ? (es ? "Voyage aceptó la clave. Continúa la configuración en la terminal."
                                : "Voyage accepted the key. Continue setup in your terminal.")
                            : (es ? "No se pudo verificar la clave con Voyage. Consulta el resultado en la terminal."
                                : "The key could not be verified with Voyage. Check your terminal for the outcome.");
                        const outcome: SetupUiOutcome = { choice: { kind: "key", key }, verified: checkResult };
                        ctrl.outcome = outcome;
                        opts.onFinish?.(outcome);
                        return {
                            status: 200,
                            headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
                            body: JSON.stringify({
                                ok: true,
                                message,
                            }),
                        };
                    }
                }
            }

            return {
                status: 404,
                headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
                body: "Not found",
            };
        },
    };
    return ctrl;
}

/**
 * Open the local browser Setup Box on `http://127.0.0.1:<port>/?t=<token>`.
 * Resolves to `null` if the server cannot start or the browser does not load
 * the page within `openTimeoutMs`, allowing automatic fallback to native/TTY UI.
 */
export async function askViaBrowserSetupUi(opts: SetupUiOptions): Promise<SetupUiOutcome | null> {
    const es = isSpanish(opts.locale);
    const openBrowser = opts.openBrowser ?? ((u: string) => launchSystemBrowser(u));
    const openTimeoutMs = opts.openTimeoutMs ?? 3_500;
    const sessionTimeoutMs = opts.sessionTimeoutMs ?? 20 * 60_000;

    return await new Promise<SetupUiOutcome | null>((resolve) => {
        let settled = false;
        let openTimer: ReturnType<typeof setTimeout> | undefined;
        let sessionTimer: ReturnType<typeof setTimeout> | undefined;

        const finish = (result: SetupUiOutcome | null) => {
            if (settled) return;
            settled = true;
            if (openTimer) clearTimeout(openTimer);
            if (sessionTimer) clearTimeout(sessionTimer);
            try {
                server.closeAllConnections?.();
                server.close();
            } catch { /* ignore */ }
            resolve(result);
        };

        const controller = createSetupUiController({
            texts: opts.texts,
            locale: opts.locale,
            check: opts.check,
            onOpened: () => {
                if (openTimer) { clearTimeout(openTimer); openTimer = undefined; }
            },
            onFinish: (outcome) => {
                setImmediate(() => finish(outcome));
            },
        });

        const server = http.createServer(async (req, res) => {
            try {
                const url = new URL(req.url ?? "/", "http://127.0.0.1");
                const rawBody = req.method === "POST" ? await readRequestBody(req) : undefined;
                const reply = await controller.dispatch({
                    method: req.method ?? "GET",
                    pathname: url.pathname,
                    queryToken: url.searchParams.get("t"),
                    headerToken: typeof req.headers["x-nreki-token"] === "string" ? req.headers["x-nreki-token"] : null,
                    rawBody,
                });
                res.writeHead(reply.status, reply.headers);
                res.end(reply.body);
            } catch {
                try {
                    res.writeHead(400, { "Content-Type": "application/json" });
                    res.end(JSON.stringify({ ok: false, error: "Invalid request" }));
                } catch { /* socket closed */ }
            }
        });

        server.on("error", () => finish(null));
        server.listen(0, "127.0.0.1", () => {
            const addr = server.address() as AddressInfo | null;
            if (!addr || typeof addr.port !== "number") {
                finish(null);
                return;
            }
            const url = `http://127.0.0.1:${addr.port}/?t=${controller.token}`;
            const launched = openBrowser(url);
            if (!launched) {
                finish(null);
                return;
            }
            process.stderr.write(
                es
                    ? `\n[NREKI] Caja de configuración abierta en tu navegador: ${url}\n`
                    : `\n[NREKI] Setup box opened in your browser: ${url}\n`,
            );
            openTimer = setTimeout(() => {
                if (!controller.opened) finish(null);
            }, openTimeoutMs);
            sessionTimer = setTimeout(() => {
                finish({ choice: { kind: "skip" } });
            }, sessionTimeoutMs);
            sessionTimer.unref?.();
        });
    });
}
