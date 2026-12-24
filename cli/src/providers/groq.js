// Groq — fast inference for open-weight models (Llama, Gemma, DeepSeek
// distills). OpenAI-compatible, so this binds the shared compatible core
// to Groq's key/base fields. Free tier: ~1,000 req/day per model.
// The key goes directly to api.groq.com (or cfg.groqBaseUrl for mocks).
import { createCompatibleChatStream, listModelsForCompat, CAPABILITIES } from "./openai.js";

export { CAPABILITIES };

const DEFAULT_BASE_URL = "https://api.groq.com/openai";

export const chatStream = createCompatibleChatStream({
  label: "Groq",
  providerId: "groq",
  keyOf: (cfg) => cfg.groqKey,
  baseOf: (cfg) => cfg.groqBaseUrl || DEFAULT_BASE_URL,
  envVar: "GROQ_API_KEY",
});

export async function listModels(cfg, { fetchImpl = fetch } = {}) {
  return listModelsForCompat({
    label: "Groq",
    providerId: "groq",
    apiKey: cfg.groqKey || "",
    baseUrl: cfg.groqBaseUrl || DEFAULT_BASE_URL,
    fetchImpl: fetchImpl || cfg.fetchImpl || fetch,
  });
}

export { renderHistory, renderTools } from "./openai.js";
