// Universal provider registry + routing (Phase 4, Milestone B).
//
// ADAPTER CONTRACT — every provider module implements:
//   chatStream(cfg, params, events) -> Promise<{ text, toolCalls, stopReason, usage }>
//     params: { model, maxTokens?, system?, messages, tools?, signal?, fetchImpl? }
//     events: { onText(delta)?, onToolStart(name, id)? }
//     messages (internal history):
//       { role: "user", text }
//       { role: "assistant", text?, calls?: [{ id, name, args|input }] }
//       { role: "tool", id, name, result, image?: { base64, mediaType } }
//     toolCalls: [{ id, name, input }]; usage: { input_tokens, output_tokens }
//   listModels(cfg, { fetchImpl }?) -> Promise<[{ id, label, contextLength? }]>
//     (contextLength only when the provider itself reports a window —
//      never estimated or hardcoded)
//   CAPABILITIES: { streaming, toolCalling, modelDiscovery,
//                   usageReporting: "provider"|"none", visionInput }
//
// ROUTING (resolveRoute) precedence — manual always beats automatic, and
// the chosen route is always returned WITH its reason so callers can show
// it; nothing ever switches silently:
//   1. explicit cfg.model ref ("provider:model") with a usable provider
//   2. cfg.taskModels[taskKind] (ref, or bare model for the effective
//      provider) — task kinds: search | edit | debug | architecture | chat
//   3. configured provider / auto order (config.effectiveProvider +
//      config.modelFor semantics, incl. free-first)
//   4. cfg.fallbacks entries ("provider:model" refs, in order)
// Fallback EXECUTION (createRoutedProvider) tries candidates in order and
// only moves on for fallback-eligible errors (see errors.js), announcing
// every switch through onSwitch. Model names are NEVER hardcoded here —
// defaults live in config.PROVIDERS (overridable) and live ids come from
// adapter.listModels().
import * as Anthropic from "./anthropic.js";
import * as OpenAI from "./openai.js";
import * as Gemini from "./gemini.js";
import * as Groq from "./groq.js";
import * as OpenRouter from "./openrouter.js";
import * as Local from "./local.js";
import * as Compatible from "./compatible.js";
import { PROVIDERS, providerHasKey, effectiveProvider, modelFor, parseModelRef } from "../config.js";
import { ProviderError, ERROR_KINDS, isFallbackEligible } from "./errors.js";

export { ProviderError, ERROR_KINDS, isFallbackEligible } from "./errors.js";

// Provider id → adapter module. Ids match config.PROVIDERS keys.
export const ADAPTERS = {
  anthropic: Anthropic,
  openai: OpenAI,
  gemini: Gemini,
  groq: Groq,
  openrouter: OpenRouter,
  local: Local,
  compatible: Compatible,
};

export function getAdapter(providerId) {
  return ADAPTERS[providerId] || null;
}

export function adapterIds() {
  return Object.keys(ADAPTERS);
}

// Is this provider usable right now (adapter exists + key/base present)?
function isUsable(cfg, providerId) {
  if (!ADAPTERS[providerId]) return false;
  return providerHasKey(cfg, providerId);
}

// Route for an explicit "provider:model" ref, or null when the provider
// is unknown/unusable or the ref carries no model.
function routeFromRef(cfg, refString, reason) {
  const ref = parseModelRef(refString);
  if (!ref || !isUsable(cfg, ref.provider)) return null;
  if (!ref.model) return null;
  return { providerId: ref.provider, model: ref.model, reason };
}

/**
 * Resolve the primary route for a task kind. Returns
 * { providerId, model, reason } or null when nothing is configured.
 * `reason` is human-readable and MUST be shown to the user.
 */
export function resolveRoute(cfg, { taskKind = "chat" } = {}) {
  const candidates = routeCandidates(cfg, { taskKind });
  return candidates.length ? candidates[0] : null;
}

/**
 * Ordered, de-duplicated candidate routes: the primary route followed by
 * configured fallbacks. Each entry: { providerId, model, reason }.
 */
export function routeCandidates(cfg, { taskKind = "chat" } = {}) {
  const candidates = [];
  const seen = new Set();
  const add = (route) => {
    if (!route || !route.model) return;
    const key = `${route.providerId}:${route.model}`;
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push(route);
  };

  // 1. Explicit model pin ("provider:model" in cfg.model / --model).
  add(routeFromRef(cfg, cfg.model, "explicit model"));

  // 2. Per-task model override (manual routing for this kind of work).
  const taskModel = cfg.taskModels && typeof cfg.taskModels === "object" ? cfg.taskModels[taskKind] : null;
  if (typeof taskModel === "string" && taskModel) {
    const fromRef = routeFromRef(cfg, taskModel, `task model (${taskKind})`);
    if (fromRef) {
      add(fromRef);
    } else if (!parseModelRef(taskModel)) {
      // Bare model id → belongs to the effective provider.
      const providerId = effectiveProvider(cfg);
      if (providerId && isUsable(cfg, providerId)) {
        add({ providerId, model: taskModel, reason: `task model (${taskKind})` });
      }
    }
  }

  // 3. Configured provider (explicit) or auto order (free-first default).
  const effectiveId = effectiveProvider(cfg);
  if (effectiveId) {
    const model = modelFor(cfg);
    const reason = cfg.provider && cfg.provider !== "auto" ? "configured provider" : "auto (free tiers first)";
    add({ providerId: effectiveId, model, reason });
  }

  // 4. User-configured fallbacks, in order.
  const fallbacks = Array.isArray(cfg.fallbacks) ? cfg.fallbacks : [];
  fallbacks.forEach((fallbackRef, index) => {
    add(routeFromRef(cfg, fallbackRef, `fallback #${index + 1}`));
  });

  return candidates;
}

/**
 * Wrap the adapter set in a chatStream-compatible provider that walks the
 * candidate routes: on a fallback-eligible error it announces the switch
 * via onSwitch({ from, to, kind }) and retries the SAME request on the
 * next route. Non-eligible errors (user abort, malformed request) throw
 * immediately. The agent loop therefore never changes providers silently.
 *
 * Options: { taskKind, onSwitch, adapters } — `adapters` overrides the
 * registry (tests inject fakes).
 */
export function createRoutedProvider(cfg, { taskKind = "chat", onSwitch = null, adapters = ADAPTERS } = {}) {
  return {
    async chatStream(_cfg, params, events = {}) {
      const candidates = routeCandidates(cfg, { taskKind });
      if (!candidates.length) {
        throw new ProviderError(
          `No AI provider route is configured. Run \`shipdock login --provider <${adapterIds().join("|")}>\` ` +
            `or set a *_API_KEY env var, then see \`shipdock providers\`.`,
          { kind: ERROR_KINDS.CONFIG, retryable: false }
        );
      }
      let lastError = null;
      for (let index = 0; index < candidates.length; index++) {
        const route = candidates[index];
        const adapter = adapters[route.providerId];
        try {
          return await adapter.chatStream(cfg, { ...params, model: route.model }, events);
        } catch (error) {
          lastError = error;
          const isLast = index === candidates.length - 1;
          if (isLast || !isFallbackEligible(error)) throw error;
          const next = candidates[index + 1];
          if (onSwitch) {
            onSwitch({
              from: { providerId: route.providerId, model: route.model },
              to: { providerId: next.providerId, model: next.model },
              kind: error.kind || ERROR_KINDS.UNKNOWN,
              reason: next.reason,
            });
          }
        }
      }
      throw lastError; // unreachable unless candidates is empty (guarded above)
    },
  };
}

// Human-readable capability summary for `shipdock providers`.
export function capabilitySummary(capabilities) {
  if (!capabilities) return "capabilities unknown";
  const parts = [];
  parts.push(capabilities.streaming ? "streaming" : "no streaming");
  parts.push(capabilities.toolCalling ? "tools" : "no tools");
  if (capabilities.modelDiscovery) parts.push("model discovery");
  parts.push(`usage: ${capabilities.usageReporting || "unknown"}`);
  if (capabilities.visionInput) parts.push("vision input");
  return parts.join(" · ");
}

/**
 * Display/health view of one provider for the CLI: configured?, which
 * model would serve, its capabilities, and whether it is explicit-only.
 * Never includes key material.
 */
export function describeProvider(cfg, providerId) {
  const meta = PROVIDERS[providerId] || null;
  const adapter = getAdapter(providerId);
  const configured = meta ? providerHasKey(cfg, providerId) : false;
  let model = null;
  if (meta && configured) {
    const ref = parseModelRef(cfg.model);
    model =
      ref && ref.provider === providerId
        ? ref.model
        : modelFor({ ...cfg, provider: providerId, model: ref ? "" : cfg.model });
  }
  return {
    id: providerId,
    label: meta ? meta.label : providerId,
    configured,
    // Where the key came from ("env" | "vault" | "config" | "none") —
    // recorded by resolveConfig (Phase 4E). Source only, never the value.
    keySource: meta ? (cfg._credentialSources || {})[meta.keyField] || null : null,
    explicitOnly: Boolean(meta && meta.explicitOnly),
    hasFreeTier: Boolean(meta && meta.hasFreeTier),
    freeModel: meta ? meta.freeModel : null,
    model,
    capabilities: adapter ? adapter.CAPABILITIES || null : null,
    hasListModels: Boolean(adapter && typeof adapter.listModels === "function"),
  };
}

/** Discover live model ids for a provider (adapter.listModels). */
export async function listModelsFor(cfg, providerId, { fetchImpl } = {}) {
  const adapter = getAdapter(providerId);
  if (!adapter) {
    throw new ProviderError(`Unknown provider "${providerId}". Known: ${adapterIds().join(", ")}.`, {
      kind: ERROR_KINDS.CONFIG,
      retryable: false,
      providerId,
    });
  }
  if (typeof adapter.listModels !== "function") {
    throw new ProviderError(`${providerId} does not support model discovery.`, {
      kind: ERROR_KINDS.CONFIG,
      retryable: false,
      providerId,
    });
  }
  return adapter.listModels(cfg, { fetchImpl });
}
