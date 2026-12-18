import { createHash, randomBytes, randomUUID } from "node:crypto";
import { APP_ID } from "../client/http.js";
import { nodeHttpRequest } from "../client/http.js";

/** Real identity server used by the app for the hosted OAuth2/OIDC login (observed via capture). */
export const IDENTITY_BASE = "https://account.inpost-group.com";
export const OAUTH_CLIENT_ID = "inpost-mobile";
export const OAUTH_REDIRECT_URI = `${IDENTITY_BASE}/callback`;

export interface PkceState {
  verifier: string;
  challenge: string;
  state: string;
  nonce: string;
}

function base64url(buf: Buffer): string {
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function createPkce(): PkceState {
  const verifier = base64url(randomBytes(64));
  const challenge = base64url(createHash("sha256").update(verifier).digest());
  const state = base64url(randomBytes(24));
  const nonce = base64url(randomBytes(24));
  return { verifier, challenge, state, nonce };
}

export function buildAuthorizeUrl(pkce: PkceState): string {
  const params = new URLSearchParams({
    response_type: "code",
    client_id: OAUTH_CLIENT_ID,
    redirect_uri: OAUTH_REDIRECT_URI,
    scope: "openid",
    code_challenge: pkce.challenge,
    code_challenge_method: "S256",
    state: pkce.state,
    nonce: pkce.nonce,
    response_mode: "query",
  });
  return `${IDENTITY_BASE}/oauth2/authorize?${params.toString()}`;
}

export interface OAuthTokenResponse {
  access_token: string;
  refresh_token: string;
  id_token?: string;
  scope?: string;
  token_type?: string;
  expires_in?: number;
}

/** Exchanges an authorization code for tokens against the mobile API host (not the identity host). */
export async function exchangeCodeForTokens(
  code: string,
  verifier: string,
  deviceUid: string,
  mobileApiBase: string,
  fetchImpl?: typeof fetch,
): Promise<OAuthTokenResponse> {
  const body = new URLSearchParams({
    client_id: OAUTH_CLIENT_ID,
    code,
    code_verifier: verifier,
    grant_type: "authorization_code",
    redirect_uri: OAUTH_REDIRECT_URI,
  }).toString();
  return tokenRequest(body, deviceUid, mobileApiBase, fetchImpl);
}

/** Standard OAuth2 refresh_token grant against the same endpoint. Not directly observed in the
 * capture (the session we captured didn't need a refresh), but this is the conventional
 * counterpart to the authorization_code grant seen at /global/oauth2/token and should be
 * verified against a real expired token before relying on it in production. */
export async function refreshTokens(
  refreshToken: string,
  deviceUid: string,
  mobileApiBase: string,
  fetchImpl?: typeof fetch,
): Promise<OAuthTokenResponse> {
  const body = new URLSearchParams({
    client_id: OAUTH_CLIENT_ID,
    refresh_token: refreshToken,
    grant_type: "refresh_token",
  }).toString();
  return tokenRequest(body, deviceUid, mobileApiBase, fetchImpl);
}

async function tokenRequest(
  formBody: string,
  deviceUid: string,
  mobileApiBase: string,
  fetchImpl?: typeof fetch,
): Promise<OAuthTokenResponse> {
  const url = `${mobileApiBase}/global/oauth2/token`;
  const headers = {
    "Content-Type": "application/x-www-form-urlencoded",
    Accept: "application/json",
    "x-app-id": APP_ID,
    "device-uid": deviceUid,
  };
  const { status, text } = fetchImpl
    ? await (async () => {
        const res = await fetchImpl(url, { method: "POST", headers, body: formBody });
        return { status: res.status, text: await res.text() };
      })()
    : await nodeHttpRequest({ url, method: "POST", headers, body: formBody });
  let parsed: unknown;
  try {
    parsed = text ? JSON.parse(text) : undefined;
  } catch {
    parsed = text;
  }
  if (status < 200 || status >= 300) {
    throw new Error(`InPost OAuth token endpoint ${status}: ${text.slice(0, 300)}`);
  }
  return parsed as OAuthTokenResponse;
}

export function generateDeviceUid(): string {
  return randomUUID().toUpperCase().replace(/-/g, "");
}
