import { ConfigStore } from "../auth/config-store.js";
import { decodeJwt, isJwtExpired } from "../auth/jwt.js";
import { MOBILE_API_BASE, SHIPX_TRACKING_BASE, InPostConsumerApiError, type AccountTokens } from "../auth/types.js";
import { MobileHttp } from "./http.js";
import { phoneNumberBody } from "./phone.js";
import { reconcileParcelStatus, statusMatchesFilter } from "./status.js";
import type {
  AccountInfo,
  CompartmentOpenResponse,
  CompartmentValidateResponse,
  ConfirmSmsResponse,
  ListedParcel,
  Parcel,
  RefreshTokenResponse,
  ReturnTicket,
  ReturnTicketsResponse,
  ShipXTracking,
} from "./types.js";

interface TrackedParcelsResponse {
  parcels?: Parcel[];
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
  private readonly http: MobileHttp;
  private readonly shipxBase: string;

  constructor(opts: ConsumerClientOptions = {}) {
    this.store = opts.configStore ?? new ConfigStore(opts.configPath);
    // Pass custom fetch only when provided (tests). Default transport is node:http —
    // global fetch adds sec-fetch-mode / accept-language that break SMS delivery.
    this.http = new MobileHttp(opts.baseUrl ?? MOBILE_API_BASE, opts.fetch);
    this.shipxBase = opts.shipxBaseUrl ?? SHIPX_TRACKING_BASE;
  }

  // --- Auth (current mobile API: POST /v1/account + /v1/account/verification) ---

  async sendSmsCode(phoneNumber: string): Promise<void> {
    await this.http.request({
      method: "POST",
      path: "/v1/account",
      body: phoneNumberBody(phoneNumber),
    });
  }

  async confirmSmsCode(phoneNumber: string, smsCode: string): Promise<AccountTokens> {
    const data = await this.http.request<ConfirmSmsResponse>({
      method: "POST",
      path: "/v1/account/verification",
      body: {
        ...phoneNumberBody(phoneNumber),
        smsCode,
        devicePlatform: "Android",
      },
    });
    const account: AccountTokens = {
      phoneNumber,
      authToken: data.authToken,
      refreshToken: data.refreshToken,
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
    const data = await this.http.request<RefreshTokenResponse>({
      method: "POST",
      path: "/v1/authenticate",
      body: { phoneOS: "Android", refreshToken: account.refreshToken },
    });
    account.authToken = data.authToken;
    this.store.updateAuthToken(account.phoneNumber, data.authToken);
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
      const data = await this.http.request<T>({ ...opts, authToken: account.authToken });
      return { data, account };
    } catch (err) {
      if (!(err instanceof InPostConsumerApiError) || err.status !== 401) throw err;
      account = await this.refreshAccount(account);
      const data = await this.http.request<T>({ ...opts, authToken: account.authToken });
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
   * List tracked parcels. By default cross-checks each parcel against public ShipX
   * tracking and sets `status` to the reconciled value (ShipX wins when available),
   * because mobile `/v4/parcels/tracked` can lag behind real delivery state.
   */
  async listParcels(opts?: {
    phoneNumbers?: string[];
    statuses?: string[];
    /** Default true. Set false to skip ShipX and return mobile statuses only. */
    crossCheckShipX?: boolean;
  }): Promise<ListedParcel[]> {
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
      await Promise.all(
        out.map(async (parcel) => {
          const sn = parcel.shipmentNumber?.trim();
          if (!sn) {
            parcel.shipxChecked = false;
            return;
          }
          try {
            const tracking = await this.track(sn);
            parcel.shipxChecked = true;
            parcel.shipxStatus = tracking.status;
            parcel.status = reconcileParcelStatus(parcel.mobileStatus, tracking.status);
          } catch (err) {
            parcel.shipxChecked = true;
            parcel.shipxError = err instanceof Error ? err.message : String(err);
            parcel.status = reconcileParcelStatus(parcel.mobileStatus, undefined);
          }
        }),
      );
    }

    return out.filter((p) => statusMatchesFilter(p.status, opts?.statuses));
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
