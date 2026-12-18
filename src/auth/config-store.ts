import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { dirname } from "node:path";
import { decodeJwt, defaultConfigPath } from "./jwt.js";
import type { AccountTokens, ConsumerConfigFile } from "./types.js";

export class ConfigStore {
  constructor(readonly path: string = defaultConfigPath()) {}

  load(): ConsumerConfigFile {
    if (!existsSync(this.path)) {
      return { configVersion: 2, accounts: [] };
    }
    const raw = JSON.parse(readFileSync(this.path, "utf8")) as Record<string, unknown>;
    return migrate(raw);
  }

  save(config: ConsumerConfigFile): void {
    mkdirSync(dirname(this.path), { recursive: true });
    writeFileSync(this.path, JSON.stringify(config, null, 2) + "\n", { mode: 0o600 });
  }

  upsertAccount(account: AccountTokens): ConsumerConfigFile {
    const cfg = this.load();
    cfg.accounts = cfg.accounts.filter((a) => a.phoneNumber !== account.phoneNumber);
    cfg.accounts.push(account);
    this.save(cfg);
    return cfg;
  }

  removeAccount(phoneNumber: string): ConsumerConfigFile {
    const cfg = this.load();
    cfg.accounts = cfg.accounts.filter((a) => a.phoneNumber !== phoneNumber);
    this.save(cfg);
    return cfg;
  }

  clearAccounts(): ConsumerConfigFile {
    const cfg: ConsumerConfigFile = { configVersion: 2, accounts: [] };
    this.save(cfg);
    return cfg;
  }

  updateAuthToken(phoneNumber: string, authToken: string, extra?: { refreshToken?: string; deviceUid?: string }): void {
    const cfg = this.load();
    const acc = cfg.accounts.find((a) => a.phoneNumber === phoneNumber);
    if (!acc) throw new Error(`No account for ${phoneNumber}`);
    acc.authToken = authToken;
    if (extra?.refreshToken) acc.refreshToken = extra.refreshToken;
    if (extra?.deviceUid) acc.deviceUid = extra.deviceUid;
    this.save(cfg);
  }
}

function migrate(raw: Record<string, unknown>): ConsumerConfigFile {
  if (raw.configVersion === 2 && Array.isArray(raw.accounts)) {
    return {
      configVersion: 2,
      accounts: raw.accounts as AccountTokens[],
    };
  }
  // v1 flat tokens
  const authToken = typeof raw.authToken === "string" ? raw.authToken : "";
  const refreshToken = typeof raw.refreshToken === "string" ? raw.refreshToken : "";
  if (authToken && refreshToken) {
    let phone = "";
    try {
      phone = String(decodeJwt(authToken).sub ?? "");
    } catch {
      phone = "unknown";
    }
    return {
      configVersion: 2,
      accounts: [{ phoneNumber: phone, authToken, refreshToken }],
    };
  }
  return { configVersion: 2, accounts: [] };
}
