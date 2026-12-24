// Local OpenAI-compatible servers (Ollama, LM Studio, llama.cpp server,
// vLLM, ...). Same shared compatible core, bound to cfg.localKey /
// cfg.localBaseUrl. Local servers usually need NO key — the Authorization
// header is omitted when none is configured. The default endpoint is
// Ollama's OpenAI-compatible surface; point SHIPDOCK_LOCAL_BASE_URL (or
// config localBaseUrl) at any other local server. Explicit selection
// only (/model local:<id> or provider=local) — never auto-picked, since a
// machine may not be running one. Models are discovered via /v1/models
// where the server supports it (`shipdock providers --models local`).
import { createCompatibleChatStream, listModelsForCompat, CAPABILITIES } from "./openai.js";

export { CAPABILITIES };

const DEFAULT_BASE_URL = "http://localhost:11434/v1";

export const chatStream = createCompatibleChatStream({
  label: "Local",
  providerId: "local",
  keyOf: (cfg) => cfg.localKey || "",
  baseOf: (cfg) => cfg.localBaseUrl || DEFAULT_BASE_URL,
  keyOptional: true,
  envVar: "SHIPDOCK_LOCAL_API_KEY",
});

export async function listModels(cfg, { fetchImpl = fetch } = {}) {
  return listModelsForCompat({
    label: "Local",
    providerId: "local",
    apiKey: cfg.localKey || "",
    baseUrl: cfg.localBaseUrl || DEFAULT_BASE_URL,
    fetchImpl: fetchImpl || cfg.fetchImpl || fetch,
  });
}

export { renderHistory, renderTools } from "./openai.js";
