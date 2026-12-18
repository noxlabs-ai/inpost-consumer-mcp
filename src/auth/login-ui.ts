import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { randomBytes } from "node:crypto";
import type { InPostConsumerClient } from "../client/client.js";
import { InPostConsumerApiError } from "./types.js";
import type { AccountInfo } from "../client/types.js";

const DEFAULT_TTL_MS = 5 * 60 * 1000;

export interface LoginUiSession {
  /** Full URL to open in the browser */
  url: string;
  port: number;
  token: string;
  /** Resolves when login succeeds or the session ends */
  completed: Promise<LoginUiResult>;
  close: () => Promise<void>;
}

export type LoginUiResult =
  | { status: "success"; phoneNumber: string; accounts: AccountInfo[] }
  | { status: "cancelled" }
  | { status: "timeout" }
  | { status: "error"; message: string };

interface SessionState {
  result?: LoginUiResult;
  timer: NodeJS.Timeout;
  server: Server;
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const raw = await readBody(req);
  if (!raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return {};
  } catch {
    throw new Error("Invalid JSON body");
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(data),
    "Cache-Control": "no-store",
  });
  res.end(data);
}

function sendHtml(res: ServerResponse, status: number, html: string): void {
  res.writeHead(status, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(html);
}

function loginPageHtml(token: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>InPost Consumer — Sign in</title>
  <style>
    :root {
      --bg: #0f1115;
      --panel: #1a1d24;
      --text: #f4f4f5;
      --muted: #a1a1aa;
      --accent: #ffcc00;
      --accent-ink: #111;
      --danger: #f87171;
      --ok: #4ade80;
      --border: #2a2f3a;
      --focus: #ffe066;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      font-family: "Segoe UI", system-ui, -apple-system, sans-serif;
      background:
        radial-gradient(1200px 600px at 10% -10%, #3a3200 0%, transparent 55%),
        radial-gradient(900px 500px at 100% 0%, #1e293b 0%, transparent 50%),
        var(--bg);
      color: var(--text);
      display: grid;
      place-items: center;
      padding: 24px;
    }
    main {
      width: min(420px, 100%);
      background: color-mix(in srgb, var(--panel) 92%, transparent);
      border: 1px solid var(--border);
      border-radius: 16px;
      padding: 28px 24px 24px;
      box-shadow: 0 20px 50px rgba(0,0,0,.45);
      backdrop-filter: blur(8px);
    }
    .brand {
      display: flex;
      align-items: center;
      gap: 10px;
      margin-bottom: 8px;
    }
    .badge {
      background: var(--accent);
      color: var(--accent-ink);
      font-weight: 800;
      letter-spacing: .02em;
      font-size: 13px;
      padding: 6px 10px;
      border-radius: 8px;
    }
    h1 {
      font-size: 1.35rem;
      margin: 0 0 6px;
      font-weight: 650;
    }
    p.lead {
      margin: 0 0 22px;
      color: var(--muted);
      font-size: .95rem;
      line-height: 1.45;
    }
    label {
      display: block;
      font-size: .8rem;
      color: var(--muted);
      margin-bottom: 6px;
    }
    input {
      width: 100%;
      padding: 12px 14px;
      border-radius: 10px;
      border: 1px solid var(--border);
      background: #12151b;
      color: var(--text);
      font-size: 1rem;
      outline: none;
    }
    input:focus {
      border-color: var(--focus);
      box-shadow: 0 0 0 3px rgba(255, 204, 0, .18);
    }
    .row { margin-bottom: 14px; }
    button {
      width: 100%;
      border: 0;
      border-radius: 10px;
      padding: 12px 14px;
      font-size: 1rem;
      font-weight: 650;
      cursor: pointer;
      background: var(--accent);
      color: var(--accent-ink);
    }
    button:disabled {
      opacity: .55;
      cursor: not-allowed;
    }
    button.secondary {
      background: transparent;
      color: var(--muted);
      border: 1px solid var(--border);
      margin-top: 10px;
    }
    .msg {
      min-height: 1.25rem;
      margin: 10px 0 0;
      font-size: .9rem;
      color: var(--muted);
    }
    .msg.error { color: var(--danger); }
    .msg.ok { color: var(--ok); }
    .hidden { display: none !important; }
    .success {
      text-align: center;
      padding: 12px 0 4px;
    }
    .success h2 {
      margin: 12px 0 8px;
      font-size: 1.2rem;
    }
    .success p { color: var(--muted); margin: 0; line-height: 1.45; }
    .check {
      width: 52px; height: 52px; border-radius: 50%;
      background: color-mix(in srgb, var(--ok) 20%, transparent);
      color: var(--ok);
      display: grid; place-items: center;
      font-size: 1.6rem; margin: 0 auto;
    }
    .powered {
      margin: 22px 0 0;
      padding-top: 16px;
      border-top: 1px solid var(--border);
      text-align: center;
      font-size: .78rem;
      color: var(--muted);
    }
    .powered a {
      color: var(--text);
      text-decoration: none;
      font-weight: 650;
      letter-spacing: .04em;
    }
    .powered a:hover { color: var(--accent); }
  </style>
</head>
<body>
  <main>
    <div class="brand"><span class="badge">InPost</span></div>
    <div id="formView">
      <h1>Sign in to Consumer MCP</h1>
      <p class="lead">InPost's sign-in now runs on their own hosted page and blocks automated browsers, so it has to happen in a real tab you control: open the link below in your normal browser, finish whatever InPost asks for (phone number, then an SMS code or email confirmation link), and paste the final page's URL back here.</p>

      <div class="row">
        <button id="openBtn" type="button">1. Open InPost sign-in page</button>
      </div>

      <div class="row">
        <label for="callback">2. Paste the final URL here (starts with https://account.inpost-group.com/callback?code=...)</label>
        <input id="callback" type="text" autocomplete="off" placeholder="https://account.inpost-group.com/callback?code=..." />
      </div>

      <button id="primaryBtn" type="button">3. Finish sign-in</button>
      <button id="cancelBtn" class="secondary" type="button">Cancel</button>
      <p id="msg" class="msg" role="status"></p>
    </div>

    <div id="doneView" class="success hidden">
      <div class="check" aria-hidden="true">✓</div>
      <h2>You’re signed in</h2>
      <p id="doneDetail">You can close this tab and return to your agent.</p>
    </div>
    <p class="powered">Powered by <a href="https://noxlabsai.com/" target="_blank" rel="noopener noreferrer">NOXLABS</a></p>
  </main>
  <script>
    const token = ${JSON.stringify(token)};
    const openBtn = document.getElementById("openBtn");
    const callbackEl = document.getElementById("callback");
    const primaryBtn = document.getElementById("primaryBtn");
    const cancelBtn = document.getElementById("cancelBtn");
    const msg = document.getElementById("msg");
    const formView = document.getElementById("formView");
    const doneView = document.getElementById("doneView");
    const doneDetail = document.getElementById("doneDetail");
    let authorizeUrl = null;

    function setMsg(text, kind) {
      msg.textContent = text || "";
      msg.className = "msg" + (kind ? " " + kind : "");
    }

    async function api(path, body) {
      const res = await fetch(path, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Login-Token": token },
        body: JSON.stringify(body || {}),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.message || ("Request failed (" + res.status + ")"));
      return data;
    }

    async function ensureAuthorizeUrl() {
      if (authorizeUrl) return authorizeUrl;
      const data = await api("/api/start-oauth", { token });
      authorizeUrl = data.authorizeUrl;
      return authorizeUrl;
    }

    openBtn.addEventListener("click", async () => {
      try {
        const url = await ensureAuthorizeUrl();
        window.open(url, "_blank", "noopener");
      } catch (e) {
        setMsg(e.message || String(e), "error");
      }
    });

    primaryBtn.addEventListener("click", async () => {
      const callbackUrl = callbackEl.value.trim();
      if (!callbackUrl) {
        setMsg("Paste the final callback URL first.", "error");
        return;
      }
      primaryBtn.disabled = true;
      setMsg("Signing in…");
      try {
        const data = await api("/api/complete-oauth", { token, callbackUrl });
        formView.classList.add("hidden");
        doneView.classList.remove("hidden");
        doneDetail.textContent = "Signed in as " + data.phoneNumber + ". You can close this tab and return to your agent.";
      } catch (e) {
        setMsg(e.message || String(e), "error");
        primaryBtn.disabled = false;
      }
    });
    cancelBtn.addEventListener("click", async () => {
      await api("/api/cancel", { token }).catch(() => {});
      setMsg("Cancelled.");
    });
  </script>
</body>
</html>`;
}

function apiErrorMessage(err: unknown): string {
  if (err instanceof InPostConsumerApiError) {
    if (typeof err.body === "object" && err.body && "message" in err.body) {
      return String((err.body as { message: unknown }).message);
    }
    return err.message;
  }
  return err instanceof Error ? err.message : String(err);
}

/**
 * Start a short-lived localhost login UI for SMS OTP.
 * Binds to 127.0.0.1 only; requires a one-time token on page + API calls.
 */
export async function startLoginUi(
  client: InPostConsumerClient,
  opts?: { ttlMs?: number; preferredPort?: number },
): Promise<LoginUiSession> {
  const token = randomBytes(24).toString("base64url");
  const ttlMs = opts?.ttlMs ?? DEFAULT_TTL_MS;

  let state!: SessionState;
  let resolveCompleted!: (result: LoginUiResult) => void;
  const completedPromise = new Promise<LoginUiResult>((resolve) => {
    resolveCompleted = resolve;
  });

  const finish = (result: LoginUiResult) => {
    if (!state || state.result) return;
    state.result = result;
    clearTimeout(state.timer);
    resolveCompleted(result);
    // Close shortly after so the success page can load
    setTimeout(() => {
      state.server.close();
    }, result.status === "success" ? 1500 : 0);
  };

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", `http://127.0.0.1`);
      const method = req.method ?? "GET";

      if (method === "GET" && (url.pathname === "/" || url.pathname === "/login")) {
        const q = url.searchParams.get("token");
        if (q !== token) {
          sendHtml(res, 403, "<!DOCTYPE html><html><body><p>Invalid or expired login link.</p></body></html>");
          return;
        }
        sendHtml(res, 200, loginPageHtml(token));
        return;
      }

      if (method === "POST" && url.pathname === "/api/start-oauth") {
        const body = await readJson(req);
        const headerToken = req.headers["x-login-token"];
        if (body.token !== token && headerToken !== token) {
          sendJson(res, 403, { message: "Invalid login session" });
          return;
        }
        const { authorizeUrl } = client.startLogin();
        sendJson(res, 200, { authorizeUrl });
        return;
      }

      if (method === "POST" && url.pathname === "/api/complete-oauth") {
        const body = await readJson(req);
        const headerToken = req.headers["x-login-token"];
        if (body.token !== token && headerToken !== token) {
          sendJson(res, 403, { message: "Invalid login session" });
          return;
        }
        const callbackUrl = String(body.callbackUrl ?? "").trim();
        if (!callbackUrl) {
          sendJson(res, 400, { message: "callbackUrl is required" });
          return;
        }
        try {
          const account = await client.completeLogin(callbackUrl);
          const accounts = client.listAccounts();
          sendJson(res, 200, { loggedIn: true, phoneNumber: account.phoneNumber, accounts });
          finish({ status: "success", phoneNumber: account.phoneNumber, accounts });
        } catch (err) {
          sendJson(res, 400, { message: apiErrorMessage(err) });
        }
        return;
      }

      if (method === "POST" && url.pathname === "/api/cancel") {
        sendJson(res, 200, { cancelled: true });
        finish({ status: "cancelled" });
        return;
      }

      sendJson(res, 404, { message: "Not found" });
    } catch (err) {
      sendJson(res, 500, { message: apiErrorMessage(err) });
    }
  });

  // Assign before listen so early requests see a defined state.
  state = {
    timer: setTimeout(() => finish({ status: "timeout" }), ttlMs),
    server,
  };

  const port = await new Promise<number>((resolve, reject) => {
    const preferred = opts?.preferredPort ?? 0;
    server.once("error", reject);
    server.listen(preferred, "127.0.0.1", () => {
      const addr = server.address();
      if (addr && typeof addr === "object") resolve(addr.port);
      else reject(new Error("Failed to bind login UI server"));
    });
  });

  const loginUrl = `http://127.0.0.1:${port}/login?token=${encodeURIComponent(token)}`;

  return {
    url: loginUrl,
    port,
    token,
    completed: completedPromise,
    close: async () => {
      clearTimeout(state.timer);
      if (!state.result) finish({ status: "cancelled" });
      await new Promise<void>((resolve) => state.server.close(() => resolve()));
    },
  };
}
