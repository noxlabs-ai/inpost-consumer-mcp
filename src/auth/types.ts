export const MOBILE_API_BASE = "https://api-inmobile-pl.easypack24.net";
export const SHIPX_TRACKING_BASE = "https://api-shipx-pl.easypack24.net";

export class InPostConsumerApiError extends Error {
  readonly status: number;
  readonly body?: unknown;

  constructor(opts: { message: string; status: number; body?: unknown }) {
    super(opts.message);
    this.name = "InPostConsumerApiError";
    this.status = opts.status;
    this.body = opts.body;
  }
}

export interface AccountTokens {
  phoneNumber: string;
  authToken: string;
  refreshToken: string;
  /** Per-install UUID sent as `device-uid` on every mobile API call. Generated once per
   * account on login and reused for subsequent calls/refreshes. */
  deviceUid?: string;
}

export interface ConsumerConfigFile {
  configVersion: 2;
  accounts: AccountTokens[];
}

export interface JwtClaims {
  sub?: string;
  exp?: number;
  /** Present on access tokens issued by the OAuth2/OIDC flow (account.inpost-group.com). */
  phone?: string;
  phone_prefix?: string;
  [key: string]: unknown;
}
