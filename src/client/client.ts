import { ConfigStore } from "../auth/config-store.js";
import { decodeJwt, isJwtExpired } from "../auth/jwt.js";
import { buildAuthorizeUrl, createPkce, exchangeCodeForTokens, generateDeviceUid, refreshTokens, type PkceState } from "../auth/oauth.js";
import { MOBILE_API_BASE, SHIPX_TRACKING_BASE, InPostConsumerApiError, type AccountTokens } from "../auth/types.js";
import { MobileHttp } from "./http.js";
import {
  isActiveParcelStatus,
  reconcileParcelStatus,
  shouldCrossCheckParcelStatus,
  statusMatchesFilter,
} from "./status.js";
import type {
  AccountInfo,
  CompartmentOpenResponse,
  CompartmentValidateResponse,
  DeliveryPointData,
  ListedParcel,
  Parcel,
  ReturnTicket,
  ReturnTicketsResponse,
  ShipXTracking,
} from "./types.js";

interface TrackedParcelsResponse {
  parcels?: Parcel[];
}

export interface ListParcelsOptions {
  phoneNumbers?: string[];
  statuses?: string[];
  /** Default true. Set false to skip ShipX and return mobile statuses only. */
  crossCheckShipX?: boolean;
  /**
   * When true, return only parcels still in progress. Delivered, collected,
   * canceled, returned, and expired parcels are omitted after reconciliation,
   * so a mobile status that ShipX has since finished is not included.
   */
  activeOnly?: boolean;
  /**
   * When true, drop QR codes, status history, and other bulky fields.
   * Omit for the full parcel payload (the default).
   */
  summary?: boolean;
}

export interface ConsumerClientOptions {
  configPath?: string;
  configStore?: ConfigStore;
  baseUrl?: string;
  shipxBaseUrl?: string;
  fetch?: typeof fetch;
}

export class InPostConsumerClient {
  readonly store: ConfigStore;
  private readonly baseUrl: string;
  private readonly http: MobileHttp;
  private readonly shipxBase: string;
  private readonly fetchImpl?: typeof fetch;
  private readonly pendingLogins = new Map<string, PkceState>();

  constructor(opts: ConsumerClientOptions = {}) {
    this.store = opts.configStore ?? new ConfigStore(opts.configPath);
    this.baseUrl = opts.baseUrl ?? MOBILE_API_BASE;
    this.fetchImpl = opts.fetch;
    // Pass custom fetch only when provided (tests). Default transport is node:http —
    // global fetch adds sec-fetch-mode / accept-language that break SMS delivery.
    this.http = new MobileHttp(this.baseUrl, opts.fetch);
    this.shipxBase = opts.shipxBaseUrl ?? SHIPX_TRACKING_BASE;
  }

  // --- Auth: as of the app's OAuth2/OIDC migration, login is a hosted web flow against
  // account.inpost-group.com, not a bare SMS-OTP REST call (see auth/oauth.ts). It's a
  // manual two-step handoff rather than an automated browser: driving the login page via
  // CDP/Playwright trips InPost's Cloudflare bot detection (confirmed live — CAPTCHA
  // solves but the next request fails with "Connection problem"), so the user must
  // complete the hosted login in their own regular browser tab, then hand the final
  // callback URL back to us for the token exchange. ---

  /**
   * Step 1: returns the URL to open in a normal (non-automated) browser. The user
   * completes whatever challenge InPost presents there (phone + SMS, or phone + email
   * magic link — both observed live) and ends up on a `.../callback?code=...` page.
   */
  startLogin(): { authorizeUrl: string; state: string } {
    const pkce = createPkce();
    this.pendingLogins.set(pkce.state, pkce);
    return { authorizeUrl: buildAuthorizeUrl(pkce), state: pkce.state };
  }

  /**
   * Step 2: pass the final `https://account.inpost-group.com/callback?code=...&state=...`
   * URL (or just the bare authorization code, if `state` is passed separately) copied from
   * the browser's address bar after finishing the hosted login.
   */
  async completeLogin(callbackUrlOrCode: string, state?: string): Promise<AccountTokens> {
    let code = callbackUrlOrCode.trim();
    let matchedState = state;
    if (code.includes("://")) {
      const parsed = new URL(code);
      code = parsed.searchParams.get("code") ?? "";
      matchedState = matchedState ?? parsed.searchParams.get("state") ?? undefined;
    }
    if (!code) throw new Error("No authorization code found in the provided value.");

    const pkce = matchedState
      ? this.pendingLogins.get(matchedState)
      : this.pendingLogins.size === 1
        ? [...this.pendingLogins.values()][0]
        : undefined;
    if (!pkce) {
      throw new Error(
        "Could not match this login to a pending startLogin() call (missing/ambiguous state). Call startLogin() again.",
      );
    }
    this.pendingLogins.delete(pkce.state);

    const deviceUid = generateDeviceUid();
    const tokens = await exchangeCodeForTokens(code, pkce.verifier, deviceUid, this.baseUrl, this.fetchImpl);
    const claims = decodeJwt(tokens.access_token);
    const phoneNumber = `${claims.phone_prefix ?? ""}${claims.phone ?? ""}` || String(claims.sub ?? "unknown");
    const account: AccountTokens = {
      phoneNumber,
      authToken: tokens.access_token,
      refreshToken: tokens.refresh_token,
      deviceUid,
    };
    this.store.upsertAccount(account);
    return account;
  }

  logout(opts?: { phoneNumber?: string; all?: boolean }): void {
    if (opts?.all) {
      this.store.clearAccounts();
      return;
    }
    if (!opts?.phoneNumber) {
      throw new Error("Provide phoneNumber or all=true");
    }
    this.store.removeAccount(opts.phoneNumber);
  }

  listAccounts(): AccountInfo[] {
    return this.store.load().accounts.map((a) => accountInfo(a));
  }

  async refreshAccount(account: AccountTokens): Promise<AccountTokens> {
    const deviceUid = account.deviceUid ?? generateDeviceUid();
    const data = await refreshTokens(account.refreshToken, deviceUid, this.baseUrl, this.fetchImpl);
    account.authToken = data.access_token;
    account.refreshToken = data.refresh_token;
    account.deviceUid = deviceUid;
    this.store.updateAuthToken(account.phoneNumber, data.access_token, {
      refreshToken: data.refresh_token,
      deviceUid,
    });
    return account;
  }

  async ensureFreshToken(account: AccountTokens): Promise<AccountTokens> {
    if (!isJwtExpired(account.authToken)) return account;
    return this.refreshAccount(account);
  }

  /**
   * Authenticated mobile API call: refresh if JWT is near expiry, then on 401
   * force-refresh once and retry. Callers should not expose refresh as a tool.
   */
  private async authedRequest<T>(
    account: AccountTokens,
    opts: {
      method?: string;
      path: string;
      query?: Record<string, string | undefined>;
      body?: unknown;
    },
  ): Promise<{ data: T; account: AccountTokens }> {
    account = await this.ensureFreshToken(account);
    try {
      const data = await this.http.request<T>({
        ...opts,
        authToken: account.authToken,
        deviceUid: account.deviceUid,
      });
      return { data, account };
    } catch (err) {
      if (!(err instanceof InPostConsumerApiError) || err.status !== 401) throw err;
      account = await this.refreshAccount(account);
      const data = await this.http.request<T>({
        ...opts,
        authToken: account.authToken,
        deviceUid: account.deviceUid,
      });
      return { data, account };
    }
  }

  async refreshAllTokens(phoneFilter?: string[]): Promise<AccountInfo[]> {
    const accounts = this.selectAccounts(phoneFilter);
    for (const a of accounts) {
      await this.ensureFreshToken(a);
    }
    return this.listAccounts().filter(
      (info) => !phoneFilter?.length || phoneFilter.includes(info.phoneNumber),
    );
  }

  /**
   * Refresh each saved session independently. Does not throw when some fail —
   * used by login to prefer token refresh over a new SMS OTP when possible.
   */
  async tryRefreshSessions(phoneFilter?: string[]): Promise<{
    accounts: AccountInfo[];
    refreshed: string[];
    failed: { phoneNumber: string; message: string }[];
  }> {
    const accounts = this.selectAccounts(phoneFilter);
    const refreshed: string[] = [];
    const failed: { phoneNumber: string; message: string }[] = [];
    for (const a of accounts) {
      try {
        await this.ensureFreshToken(a);
        refreshed.push(a.phoneNumber);
      } catch (err) {
        failed.push({
          phoneNumber: a.phoneNumber,
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return {
      accounts: this.listAccounts().filter((info) => refreshed.includes(info.phoneNumber)),
      refreshed,
      failed,
    };
  }

  selectAccounts(phoneFilter?: string[]): AccountTokens[] {
    const all = this.store.load().accounts;
    if (!phoneFilter?.length) return [...all];
    const set = new Set(phoneFilter);
    return all.filter((a) => set.has(a.phoneNumber));
  }

  // --- Parcels ---

  /**
   * List tracked parcels. By default cross-checks in-progress parcels against
   * public ShipX tracking and sets `status` to the reconciled value (ShipX wins
   * when available), because mobile `/v4/parcels/tracked` can lag behind real
   * delivery state. Parcels the mobile API already marks delivered, collected,
   * or canceled are not looked up again.
   */
  async listParcels(opts?: ListParcelsOptions): Promise<ListedParcel[]> {
    const accounts = this.selectAccounts(opts?.phoneNumbers);
    if (!accounts.length) throw new Error("No logged-in accounts. Call inpost_consumer_login first.");
    const crossCheck = opts?.crossCheckShipX !== false;
    const out: ListedParcel[] = [];
    for (let account of accounts) {
      const { data, account: fresh } = await this.authedRequest<TrackedParcelsResponse>(account, {
        method: "GET",
        path: "/v4/parcels/tracked",
      });
      account = fresh;
      for (const p of data.parcels ?? []) {
        out.push({
          ...p,
          recipientPhoneNumber: account.phoneNumber,
          mobileStatus: p.status,
        });
      }
    }

    if (crossCheck && out.length) {
      const jobs: Promise<void>[] = [];
      for (const parcel of out) {
        const sn = parcel.shipmentNumber?.trim();
        if (!sn) {
          parcel.shipxChecked = false;
          continue;
        }
        if (!shouldCrossCheckParcelStatus(parcel.mobileStatus, { activeOnly: opts?.activeOnly })) {
          parcel.shipxChecked = false;
          parcel.status = reconcileParcelStatus(parcel.mobileStatus, undefined);
          continue;
        }
        jobs.push(this.applyShipXStatus(parcel, sn));
      }
      if (jobs.length) await Promise.all(jobs);
    }

    const filtered = out.filter((p) => {
      if (opts?.activeOnly && !isActiveParcelStatus(p.status)) return false;
      return statusMatchesFilter(p.status, opts?.statuses);
    });
    return opts?.summary ? filtered.map(summarizeListedParcel) : filtered;
  }

  /** Reconcile one in-progress parcel. ShipX wins; a lookup failure keeps the mobile status. */
  private async applyShipXStatus(parcel: ListedParcel, shipmentNumber: string): Promise<void> {
    try {
      const tracking = await this.track(shipmentNumber);
      parcel.shipxChecked = true;
      parcel.shipxStatus = tracking.status;
      parcel.status = reconcileParcelStatus(parcel.mobileStatus, tracking.status);
    } catch (err) {
      parcel.shipxChecked = true;
      parcel.shipxError = err instanceof Error ? err.message : String(err);
      parcel.status = reconcileParcelStatus(parcel.mobileStatus, undefined);
    }
  }

  async getParcel(
    shipmentNumberOrPrefix: string,
    opts?: { phoneNumbers?: string[] },
  ): Promise<{ parcel: Parcel; phoneNumber: string }> {
    const { shipmentNumber, account } = await this.resolveShipment(
      shipmentNumberOrPrefix,
      opts?.phoneNumbers,
    );
    const { data: parcel } = await this.authedRequest<Parcel>(account, {
      method: "GET",
      path: `/v4/parcels/tracked/${encodeURIComponent(shipmentNumber)}`,
    });
    if (!parcel) throw new Error(`Parcel not found: ${shipmentNumber}`);
    return { parcel, phoneNumber: account.phoneNumber };
  }

  async resolveShipment(
    shipmentNumberOrPrefix: string,
    phoneFilter?: string[],
  ): Promise<{ shipmentNumber: string; account: AccountTokens }> {
    const passed = shipmentNumberOrPrefix.trim();
    if (!passed) throw new Error("shipmentNumber is required");

    let accounts = this.selectAccounts(phoneFilter);
    if (!accounts.length) throw new Error("No logged-in accounts. Call inpost_consumer_login first.");

    if (passed.length === 24 && accounts.length === 1) {
      const only = accounts[0]!;
      // Proactively refresh so the returned account is usable for follow-up calls.
      return {
        shipmentNumber: passed,
        account: await this.ensureFreshToken(only),
      };
    }

    const matches: Array<{ shipmentNumber: string; account: AccountTokens }> = [];
    for (let account of accounts) {
      const { data, account: fresh } = await this.authedRequest<TrackedParcelsResponse>(account, {
        method: "GET",
        path: "/v4/parcels/tracked",
      });
      account = fresh;
      for (const p of data.parcels ?? []) {
        const sn = p.shipmentNumber ?? "";
        if (sn.startsWith(passed) || sn === passed) {
          matches.push({ shipmentNumber: sn, account });
        }
      }
    }
    if (matches.length === 0) throw new Error(`No parcel matching "${passed}"`);
    if (matches.length > 1) {
      throw new Error(
        `Ambiguous shipment prefix "${passed}": ${matches.map((m) => m.shipmentNumber).join(", ")}`,
      );
    }
    return matches[0]!;
  }

  // --- Compartment ---

  /**
   * Validate + open compartment.
   * DANGEROUS: no real distance check — package theft risk if locker is wrong.
   */
  async openCompartment(opts: {
    shipmentNumber: string;
    openCode?: string;
    phoneNumbers?: string[];
    /** Must be true to actually open (safety gate for MCP). */
    confirm: boolean;
  }): Promise<{
    sessionUuid: string;
    open: CompartmentOpenResponse;
    parcel: Parcel;
  }> {
    if (!opts.confirm) {
      throw new Error(
        "Refusing to open compartment without confirm=true. This remotely opens a Paczkomat with no distance limit.",
      );
    }
    let { shipmentNumber, account } = await this.resolveShipment(
      opts.shipmentNumber,
      opts.phoneNumbers,
    );
    const { data: parcel, account: afterParcel } = await this.authedRequest<Parcel>(account, {
      method: "GET",
      path: `/v4/parcels/tracked/${encodeURIComponent(shipmentNumber)}`,
    });
    account = afterParcel;
    if (!parcel) throw new Error("Parcel not found");

    const openCode = opts.openCode || parcel.openCode;
    if (!openCode) throw new Error("openCode missing; pass openCode explicitly");

    // Live mobile responses use pickUpPoint; client Parcel type uses pickupPoint.
    const point =
      parcel.pickupPoint ??
      (parcel as Parcel & { pickUpPoint?: Parcel["pickupPoint"] }).pickUpPoint;
    const lat = point?.location?.latitude;
    const lng = point?.location?.longitude;
    if (typeof lat !== "number" || typeof lng !== "number") {
      throw new Error("Parcel pickup point coordinates missing; cannot validate");
    }

    const { data: validated, account: afterValidate } =
      await this.authedRequest<CompartmentValidateResponse>(account, {
        method: "POST",
        path: "/v2/collect/validate",
        body: {
          geoPoint: { accuracy: 10.0, latitude: lat, longitude: lng },
          parcel: { openCode, shipmentNumber },
        },
      });
    account = afterValidate;

    try {
      const { data: open } = await this.authedRequest<CompartmentOpenResponse>(account, {
        method: "POST",
        path: "/v1/collect/compartment/open",
        body: { sessionUuid: validated.sessionUuid },
      });
      return { sessionUuid: validated.sessionUuid, open, parcel };
    } catch (err) {
      try {
        await this.terminateSession(validated.sessionUuid, { phoneNumbers: [account.phoneNumber] });
      } catch {
        // ignore terminate errors
      }
      throw err;
    }
  }

  async terminateSession(
    sessionUuid: string,
    opts?: { phoneNumbers?: string[] },
  ): Promise<void> {
    const accounts = this.selectAccounts(opts?.phoneNumbers);
    if (accounts.length !== 1 && !opts?.phoneNumbers?.length) {
      if (accounts.length !== 1) {
        throw new Error("Specify phoneNumbers with exactly one account for terminateSession");
      }
    }
    const account = accounts[0];
    if (!account) throw new Error("No account");
    await this.authedRequest(account, {
      method: "POST",
      path: "/v1/collect/terminate",
      body: { sessionUuid },
    });
  }

  // --- Returns ---

  async listReturns(opts?: {
    phoneNumbers?: string[];
    statuses?: string[];
  }): Promise<Array<ReturnTicket & { recipientPhoneNumber: string }>> {
    const accounts = this.selectAccounts(opts?.phoneNumbers);
    if (!accounts.length) throw new Error("No logged-in accounts. Call inpost_consumer_login first.");
    const out: Array<ReturnTicket & { recipientPhoneNumber: string }> = [];
    for (const account of accounts) {
      const { data, account: fresh } = await this.authedRequest<ReturnTicketsResponse>(account, {
        method: "GET",
        path: "/v1/returns/tickets",
      });
      for (const t of data.tickets ?? []) {
        if (!statusMatchesFilter(t.status, opts?.statuses)) continue;
        out.push({ ...t, recipientPhoneNumber: fresh.phoneNumber });
      }
    }
    return out;
  }

  // --- ShipX tracking (public) ---

  async track(shipmentNumber: string): Promise<ShipXTracking> {
    let number = shipmentNumber.trim();
    if (number.length !== 24) {
      try {
        const resolved = await this.resolveShipment(number);
        number = resolved.shipmentNumber;
      } catch {
        // allow full public tracking number without login when exact
        if (number.length < 10) throw new Error("Invalid shipment number");
      }
    }
    const url = `${this.shipxBase}/v1/tracking/${encodeURIComponent(number)}`;
    const { status, text } = await this.http.requestUrl({ url });
    if (status < 200 || status >= 300) {
      throw new Error(`ShipX tracking HTTP ${status}: ${text.slice(0, 300)}`);
    }
    return JSON.parse(text) as ShipXTracking;
  }
}

const SUMMARY_PARCEL_KEYS = [
  "shipmentNumber",
  "shipmentType",
  "status",
  "senderName",
  "phoneNumber",
  "openCode",
  "expiryDate",
  "storedDate",
  "pickupDate",
  "returnedToSenderDate",
  "endOfWeekCollection",
  "isMobileCollectPossible",
  "isObserved",
  "mobileStatus",
  "shipxStatus",
  "shipxChecked",
  "shipxError",
] as const satisfies readonly (keyof ListedParcel)[];

const SUMMARY_POINT_KEYS = [
  "name",
  "locationDescription",
  "location",
  "addressDetails",
  "type",
  "location247",
] as const satisfies readonly (keyof DeliveryPointData)[];

function copyDefined<T extends object>(target: T, source: T, keys: readonly (keyof T)[]): void {
  for (const key of keys) {
    const value = source[key];
    if (value !== undefined) target[key] = value;
  }
}

/** Shorter list payload: no QR code, status history, or other bulky fields. */
function summarizeListedParcel(parcel: ListedParcel): ListedParcel {
  const summary: ListedParcel = { recipientPhoneNumber: parcel.recipientPhoneNumber };
  copyDefined(summary, parcel, SUMMARY_PARCEL_KEYS);
  if (parcel.cashOnDelivery) summary.cashOnDelivery = { ...parcel.cashOnDelivery };
  if (parcel.pickupPoint) {
    const pickupPoint: DeliveryPointData = {};
    copyDefined(pickupPoint, parcel.pickupPoint, SUMMARY_POINT_KEYS);
    summary.pickupPoint = pickupPoint;
  }
  return summary;
}

function accountInfo(a: AccountTokens): AccountInfo {
  try {
    const claims = decodeJwt(a.authToken);
    const exp = typeof claims.exp === "number" ? claims.exp * 1000 : undefined;
    return {
      phoneNumber: a.phoneNumber,
      subject: typeof claims.sub === "string" ? claims.sub : undefined,
      expiresAt: exp ? new Date(exp).toISOString() : undefined,
      expired: isJwtExpired(a.authToken),
    };
  } catch {
    return { phoneNumber: a.phoneNumber, expired: true };
  }
}
