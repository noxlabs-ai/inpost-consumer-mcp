import http from "node:http";
import https from "node:https";
import { MOBILE_API_BASE, InPostConsumerApiError } from "../auth/types.js";

/** Matches the official InPost Mobile Android client identity used by community clients. */
const DEFAULT_USER_AGENT =
  "InPost-Mobile/3.23.0(32300001) (Android 9; unknown; unknown unknown; en)";

/**
 * Prefer Node's http/https over global fetch.
 * Undici fetch injects browser-like headers (`sec-fetch-mode`, `accept-language`,
 * `accept-encoding`) that do not match a real Android client / curl — InPost may
 * accept the request (HTTP 200) while SMS delivery still fails.
 */
export async function nodeHttpRequest(opts: {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<{ status: number; text: string }> {
  const url = new URL(opts.url);
  const lib = url.protocol === "https:" ? https : http;
  const method = opts.method ?? "GET";
  const headers: Record<string, string> = { ...opts.headers };
  if (opts.body !== undefined && headers["Content-Length"] === undefined) {
    headers["Content-Length"] = String(Buffer.byteLength(opts.body));
  }
  return new Promise((resolve, reject) => {
    const req = lib.request(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port || undefined,
        path: `${url.pathname}${url.search}`,
        method,
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            text: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    if (opts.body !== undefined) req.end(opts.body);
    else req.end();
  });
}

export class MobileHttp {
  constructor(
    private readonly baseUrl: string = MOBILE_API_BASE,
    /** Test/mock override. When omitted, uses curl-like node:http(s) (no fetch extras). */
    private readonly fetchImpl?: typeof fetch,
  ) {}

  async request<T>(opts: {
    method?: string;
    path: string;
    query?: Record<string, string | undefined>;
    body?: unknown;
    authToken?: string;
  }): Promise<T> {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(opts.query ?? {})) {
      if (v !== undefined) qs.append(k, v);
    }
    const q = qs.toString();
    const url = `${this.baseUrl}${opts.path}${q ? `?${q}` : ""}`;
    const headers: Record<string, string> = {
      Accept: "application/json",
      "User-Agent": DEFAULT_USER_AGENT,
    };
    // Live mobile API expects the raw JWT (no "Bearer " prefix).
    if (opts.authToken) headers.Authorization = opts.authToken;
    let body: string | undefined;
    if (opts.body !== undefined) {
      headers["Content-Type"] = "application/json; charset=UTF-8";
      body = JSON.stringify(opts.body);
    }

    const { status, text } = await this.send(url, opts.method ?? "GET", headers, body);
    let parsed: unknown = text;
    try {
      parsed = text ? JSON.parse(text) : undefined;
    } catch {
      // keep text
    }
    if (status < 200 || status >= 300) {
      throw new InPostConsumerApiError({
        message: `InPost mobile API ${status}: ${typeof parsed === "object" && parsed && "message" in parsed ? String((parsed as { message: unknown }).message) : text.slice(0, 300)}`,
        status,
        body: parsed,
      });
    }
    return parsed as T;
  }

  /** Absolute-URL GET/POST for ShipX and other hosts (same transport as mobile API). */
  async requestUrl(opts: {
    url: string;
    method?: string;
    headers?: Record<string, string>;
    body?: string;
  }): Promise<{ status: number; text: string }> {
    const headers: Record<string, string> = {
      Accept: "application/json",
      "User-Agent": DEFAULT_USER_AGENT,
      ...opts.headers,
    };
    return this.send(opts.url, opts.method ?? "GET", headers, opts.body);
  }

  private async send(
    url: string,
    method: string,
    headers: Record<string, string>,
    body?: string,
  ): Promise<{ status: number; text: string }> {
    if (this.fetchImpl) {
      const res = await this.fetchImpl(url, { method, headers, body });
      return { status: res.status, text: await res.text() };
    }
    return nodeHttpRequest({ url, method, headers, body });
  }
}
