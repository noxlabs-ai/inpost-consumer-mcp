import { homedir } from "node:os";
import { join } from "node:path";
import type { JwtClaims } from "./types.js";

/** Decode JWT payload without verifying signature (matches inpost-cli behaviour). */
export function decodeJwt(token: string): JwtClaims {
  const raw = token.replace(/^Bearer\s+/i, "");
  const parts = raw.split(".");
  if (parts.length < 2 || !parts[1]) {
    throw new Error("Invalid JWT");
  }
  const payload = parts[1].replace(/-/g, "+").replace(/_/g, "/");
  const padded = payload + "=".repeat((4 - (payload.length % 4)) % 4);
  return JSON.parse(Buffer.from(padded, "base64").toString("utf8")) as JwtClaims;
}

export function isJwtExpired(token: string, skewSeconds = 30): boolean {
  try {
    const claims = decodeJwt(token);
    if (typeof claims.exp !== "number") return true;
    return claims.exp * 1000 <= Date.now() + skewSeconds * 1000;
  } catch {
    return true;
  }
}

export function defaultConfigPath(): string {
  const override = process.env.INPOST_CONSUMER_CONFIG?.trim();
  if (override) return override;

  const home = homedir();
  if (process.platform === "darwin") {
    return join(home, "Library", "Application Support", "inpost-consumer-mcp", "config.json");
  }
  if (process.platform === "win32") {
    const appData = process.env.APPDATA || join(home, "AppData", "Roaming");
    return join(appData, "inpost-consumer-mcp", "config.json");
  }
  return join(home, ".config", "inpost-consumer-mcp", "config.json");
}
