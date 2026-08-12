import { defaultConfigPath } from "../auth/jwt.js";

export function loadConsumerOptionsFromEnv(env: NodeJS.ProcessEnv = process.env) {
  return {
    configPath: env.INPOST_CONSUMER_CONFIG?.trim() || defaultConfigPath(),
    baseUrl: env.INPOST_CONSUMER_BASE_URL?.trim() || undefined,
    shipxBaseUrl: env.INPOST_SHIPX_BASE_URL?.trim() || undefined,
  };
}
