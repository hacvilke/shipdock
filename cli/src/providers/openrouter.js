// OpenRouter — one key, hundreds of models. OpenAI-compatible chat
// completions, so this binds the shared compatible core to OpenRouter's
// key/base fields. Free models use the ":free" suffix (request-per-day
// limits, no billing). The key goes directly to openrouter.ai (or
// cfg.openrouterBaseUrl for mocks).
import { createCompatibleChatStream, listModelsForCompat, CAPABILITIES } from "./openai.js";

export { CAPABILITIES };

const DEFAULT_BASE_URL = "https://openrouter.ai/api";

export const chatStream = createCompatibleChatStream({
  label: "OpenRouter",
  providerId: "openrouter",
  keyOf: (cfg) => cfg.openrouterKey,
  baseOf: (cfg) => cfg.openrouterBaseUrl || DEFAULT_BASE_URL,
  envVar: "OPENROUTER_API_KEY",
});

export async function listModels(cfg, { fetchImpl = fetch } = {}) {
  return listModelsForCompat({
    label: "OpenRouter",
    providerId: "openrouter",
    apiKey: cfg.openrouterKey || "",
    baseUrl: cfg.openrouterBaseUrl || DEFAULT_BASE_URL,
    fetchImpl: fetchImpl || cfg.fetchImpl || fetch,
  });
}

export { renderHistory, renderTools } from "./openai.js";
