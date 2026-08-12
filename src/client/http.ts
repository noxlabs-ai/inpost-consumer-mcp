import { MOBILE_API_BASE, InPostConsumerApiError } from "../auth/types.js";

/** Matches the official InPost Mobile Android client identity used by community clients. */
const DEFAULT_USER_AGENT =
  "InPost-Mobile/3.23.0(32300001) (Android 9; unknown; unknown unknown; en)";

export class MobileHttp {
  constructor(
    private readonly baseUrl: string = MOBILE_API_BASE,
    private readonly fetchImpl: typeof fetch = globalThis.fetch.bind(globalThis),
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
    const res = await this.fetchImpl(url, {
      method: opts.method ?? "GET",
      headers,
      body,
    });
    const text = await res.text();
    let parsed: unknown = text;
    try {
      parsed = text ? JSON.parse(text) : undefined;
    } catch {
      // keep text
    }
    if (!res.ok) {
      throw new InPostConsumerApiError({
        message: `InPost mobile API ${res.status}: ${typeof parsed === "object" && parsed && "message" in parsed ? String((parsed as { message: unknown }).message) : text.slice(0, 300)}`,
        status: res.status,
        body: parsed,
      });
    }
    return parsed as T;
  }
}
