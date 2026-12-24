// Custom OpenAI-compatible endpoint: any gateway/server that speaks
// POST /v1/chat/completions (corporate gateways, self-hosted proxies,
// regional endpoints, ...). Bound to the shared compatible core with
// cfg.compatibleKey / cfg.compatibleBaseUrl. The base URL is REQUIRED
// (SHIPDOCK_COMPAT_BASE_URL or config compatibleBaseUrl) because there is
// no sensible default; the key is optional because some gateways are
// keyless. Explicit selection only (/model compatible:<id>) — never
// auto-picked.
import { createCompatibleChatStream, listModelsForCompat, CAPABILITIES } from "./openai.js";
import { ProviderError, ERROR_KINDS } from "./errors.js";

export { CAPABILITIES };

export const chatStream = createCompatibleChatStream({
  label: "Custom OpenAI-compatible",
  providerId: "compatible",
  keyOf: (cfg) => cfg.compatibleKey || "",
  baseOf: (cfg) => cfg.compatibleBaseUrl || "",
  keyOptional: true,
  baseRequired: true,
  envVar: "SHIPDOCK_COMPAT_API_KEY",
});

export async function listModels(cfg, { fetchImpl = fetch } = {}) {
  if (!cfg.compatibleBaseUrl) {
    throw new ProviderError(
      "No base URL configured for Custom OpenAI-compatible. Set SHIPDOCK_COMPAT_BASE_URL (e.g. https://my-gateway.example/v1).",
      { kind: ERROR_KINDS.CONFIG, retryable: false, providerId: "compatible" }
    );
  }
  return listModelsForCompat({
    label: "Custom OpenAI-compatible",
    providerId: "compatible",
    apiKey: cfg.compatibleKey || "",
    baseUrl: cfg.compatibleBaseUrl,
    fetchImpl: fetchImpl || cfg.fetchImpl || fetch,
  });
}

export { renderHistory, renderTools } from "./openai.js";
