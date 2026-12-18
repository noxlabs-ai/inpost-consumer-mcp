import http from "node:http";
import https from "node:https";
import { MOBILE_API_BASE, InPostConsumerApiError } from "../auth/types.js";

/**
 * Matches the real InPost Mobile app identity as observed via a live mitmproxy capture
 * of v4.25.0 (iOS) in Dec 2026. The previously hardcoded 3.23.0 Android UA is stale —
 * the mobile API has since moved to OAuth2/PKCE and requires x-app-id + device-uid on
 * every call (see oauth.ts), not just a matching User-Agent.
 */
const DEFAULT_USER_AGENT = "InPost-Mobile/4.25.0 (1)-release (iOS 18.7; iPhone19,2; en)";

/** Bundle id sent as `x-app-id` on every mobile API call (observed in capture). */
export const APP_ID = "pl.inpost.inpostmobile";

/**
 * Unconditional GETs sometimes come back `304 Not Modified` with an empty body.
 * InPost's `/v4/parcels/tracked` uses `ETag` / `If-None-Match` as a page cursor,
 * and 304 means "nothing further" — other clients also see it on the first
 * request, with no validator, when nothing changed or the call was rate-limited.
 * This client does not send `If-None-Match`, `If-Modified-Since`, or
 * `updatedAfter`, and it does not keep a response cache, so an empty 304 is
 * not an empty parcel list. A repeat of the same GET returns the full snapshot.
 * POST is not retried (locker open must not run twice).
 */
const EMPTY_NOT_MODIFIED_ATTEMPTS = 3;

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
    /** JSON body (object) or pre-encoded string (e.g. application/x-www-form-urlencoded). */
    body?: unknown;
    /** Set when body is already a form-encoded string, to skip JSON.stringify + content-type. */
    form?: boolean;
    authToken?: string;
    /** Per-install UUID the real app sends as `device-uid` on every call (per-account). */
    deviceUid?: string;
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
      "x-app-id": APP_ID,
    };
    if (opts.deviceUid) headers["device-uid"] = opts.deviceUid;
    // Real app sends `Authorization: Bearer <access_token>` (confirmed via capture).
    if (opts.authToken) headers.Authorization = `Bearer ${opts.authToken}`;
    let body: string | undefined;
    if (opts.form && typeof opts.body === "string") {
      headers["Content-Type"] = "application/x-www-form-urlencoded";
      body = opts.body;
    } else if (opts.body !== undefined) {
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
    // A 304 that still carries a body is usable. An empty one was already retried.
    if (status === 304 && text.trim()) return parsed as T;
    if (status < 200 || status >= 300) {
      const detail =
        typeof parsed === "object" && parsed && "message" in parsed
          ? String((parsed as { message: unknown }).message)
          : text.slice(0, 300);
      const message =
        status === 304
          ? "InPost mobile API 304: not modified (empty body, no cached snapshot)"
          : `InPost mobile API ${status}: ${detail}`;
      throw new InPostConsumerApiError({ message, status, body: parsed });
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
    const retryEmptyNotModified = method.toUpperCase() === "GET" || method.toUpperCase() === "HEAD";
    const attempts = retryEmptyNotModified ? EMPTY_NOT_MODIFIED_ATTEMPTS : 1;
    let last: { status: number; text: string } = { status: 0, text: "" };
    for (let attempt = 0; attempt < attempts; attempt++) {
      last = await this.dispatch(url, method, headers, body);
      if (last.status !== 304) return last;
      // Non-empty 304 is unusual (the spec forbids a body) but don't discard it.
      if (last.text.trim()) return last;
      if (!retryEmptyNotModified) return last;
    }
    return last;
  }

  private async dispatch(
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
