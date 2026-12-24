// ShipDock publishing — Roblox Open Cloud place publishing (Phase 4F).
//
// Endpoint (Creator Hub docs, "Usage guide for place publishing"; API
// reference "Universes (v1)", re-verified 2026-12):
//   POST https://apis.roblox.com/universes/v1/{universeId}/places/{placeId}/versions?versionType=Published|Saved
//   header: x-api-key: <Open Cloud API key, scope universe-places:write>
//   body:   the .rbxl binary (application/octet-stream) or .rbxlx XML
//           (application/xml)
//   result: { "versionNumber": N } — the ONLY success signal. A 200
//           without a numeric versionNumber is treated as UNCONFIRMED,
//           never as success.
//
//versionType=Saved stages a private version without publishing live;
//=Published makes it live immediately (that's the point of the flag name).
// The key resolves env > credentials vault (roblox/openCloudApiKey) >
// config (ROBLOX_OPEN_CLOUD_API_KEY) and is sent ONLY to apis.roblox.com —
// never logged, never put in URLs or tool output, and redacted out of any
// server-supplied error text before it reaches a user.
//
// Documented platform limits honoured locally (official OpenAPI
// `x-roblox-size-limit` on this operation): place files over 10 MiB are
// refused BEFORE any request is sent. The API also does not update
// EditableImage/EditableMesh/PartOperation/SurfaceAppearance/BaseWrap
// instances — places containing them validate with a warning and should
// be published from Studio for those types to land.
//
// Errors are PublishError with a machine-readable `kind` and (for HTTP
// failures) the numeric `status`: not-configured | invalid-file |
// invalid-request (400) | unauthorized (401) | forbidden (403) |
// not-found (404) | conflict (409) | server (5xx/other) | bad-response |
// timeout | aborted | network. Messages are actionable and never contain
// the API key.
import fs from "node:fs";
import path from "node:path";
import { parsePlaceBuffer, partialBinaryInfo } from "./build.js";
import { ZstdUnsupportedError } from "./binary.js";
import { buildPlaceIndex } from "./index.js";

export const PUBLISH_SIZE_LIMIT_BYTES = 10 * 1024 * 1024; // documented Open Cloud limit for this operation
export const DEFAULT_PUBLISH_TIMEOUT_MS = 300000; // uploads of multi-MB files get longer than the 120s tool default
export const UNSUPPORTED_PUBLISH_CLASSES = ["EditableImage", "EditableMesh", "PartOperation", "SurfaceAppearance", "BaseWrap"];

export class PublishError extends Error {
  constructor(message, { status = null, kind = "unknown" } = {}) {
    super(message);
    this.name = "PublishError";
    this.status = status;
    this.kind = kind;
  }
}

export function publishConfig(cfg = {}) {
  return {
    apiKey: cfg.robloxOpenCloudKey || process.env.ROBLOX_OPEN_CLOUD_API_KEY || "",
    universeId: cfg.robloxUniverseId || process.env.ROBLOX_UNIVERSE_ID || "",
    placeId: cfg.robloxPlaceId || process.env.ROBLOX_PLACE_ID || "",
  };
}

export function hasPublishConfig(cfg) {
  const c = publishConfig(cfg);
  return Boolean(c.apiKey && c.universeId && c.placeId);
}

const PLACE_EXTS = new Set([".rbxl", ".rbxlx"]);

// Pure helper (unit-testable without a place file): which of the API's
// unsupported classes appear in a class-count map, with counts.
export function findUnsupportedPublishClasses(byClass = {}) {
  return UNSUPPORTED_PUBLISH_CLASSES
    .filter((className) => Number(byClass[className] || 0) > 0)
    .map((className) => ({ className, count: Number(byClass[className]) }))
    .sort((a, b) => a.className.localeCompare(b.className));
}

function unsupportedWarning(unsupported) {
  const listing = unsupported.map(({ className, count }) => `${className} ×${count}`).join(", ");
  return (
    `contains ${listing} — the Open Cloud publish API does not update ` +
    `EditableImage/EditableMesh/PartOperation/SurfaceAppearance/BaseWrap content; publish from Studio to update those.`
  );
}

// Validate a place file BEFORE anything is uploaded:
//   hard failures (PublishError, kind invalid-file): wrong extension,
//   missing file, empty file, over the 10 MiB limit, unparseable content.
//   soft failures (warnings, publish may proceed): ZSTD-compressed binary
//   ShipDock cannot decode locally (bytes still upload unchanged), and
//   instances of classes the API does not update.
// Returns { bytes, format, instanceCount|null, unsupported, warnings }.
export function validatePublishFile(file) {
  const ext = path.extname(String(file)).toLowerCase();
  if (!PLACE_EXTS.has(ext)) {
    throw new PublishError(
      `refusing to publish "${file}": Open Cloud accepts .rbxl or .rbxlx place files. Build one first (shipdock build …).`,
      { kind: "invalid-file" }
    );
  }
  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    throw new PublishError(`refusing to publish: no such file: ${file}`, { kind: "invalid-file" });
  }
  if (!stat.isFile() || stat.size === 0) {
    throw new PublishError(`refusing to publish "${file}": file is empty. Build the place first (shipdock build …).`, {
      kind: "invalid-file",
    });
  }
  if (stat.size > PUBLISH_SIZE_LIMIT_BYTES) {
    const actualMiB = (stat.size / (1024 * 1024)).toFixed(1);
    throw new PublishError(
      `refusing to publish "${file}": ${actualMiB} MiB exceeds the documented 10 MiB Open Cloud publish limit ` +
        `(10,485,760 bytes). Publish the binary .rbxl instead of .rbxlx (usually far smaller), or trim the place, then retry.`,
      { kind: "invalid-file" }
    );
  }

  const warnings = [];
  let model;
  try {
    model = parsePlaceBuffer(fs.readFileSync(file));
  } catch (error) {
    if (error instanceof ZstdUnsupportedError || error.code === "ZSTD_UNSUPPORTED") {
      // A Studio-saved ZSTD binary is a perfectly valid upload — we just
      // cannot decode it locally for indexing. Warn, don't block.
      warnings.push(
        "binary place uses Zstandard compression ShipDock cannot decode locally — uploading the bytes unchanged; " +
          "verify the published version in Studio/Creators Dashboard afterwards."
      );
      let instanceCount = null;
      try {
        instanceCount = partialBinaryInfo(file)?.instanceCount ?? error.inventory?.instanceCount ?? null;
      } catch {
        instanceCount = null;
      }
      return { bytes: stat.size, format: "binary", instanceCount, unsupported: [], warnings };
    }
    throw new PublishError(
      `refusing to publish "${file}": file does not parse as a place file (${error.message}). ` +
        `Rebuild it (shipdock build …) or re-save it in Studio, then try again.`,
      { kind: "invalid-file" }
    );
  }

  const index = buildPlaceIndex(model);
  const unsupported = findUnsupportedPublishClasses(index.counts.byClass);
  if (unsupported.length > 0) warnings.push(unsupportedWarning(unsupported));
  return {
    bytes: stat.size,
    format: model.format === "binary" ? "binary" : "xml",
    instanceCount: index.counts.instances,
    unsupported,
    warnings,
  };
}

// Server error text, capped and with our key redacted out defensively
// (Roblox should never echo it — but error surfaces must be safe by
// construction, not by assumption).
function serverDetail(data, apiKey) {
  let detail = "";
  if (data && typeof data === "object") {
    detail = String(data.message || data.error || (Array.isArray(data.errors) && data.errors[0]?.message) || "");
  }
  if (apiKey && detail.includes(apiKey)) detail = detail.split(apiKey).join("[redacted]");
  return detail.length > 240 ? `${detail.slice(0, 240)}…` : detail;
}

function httpPublishError(status, data, { apiKey, universe, place }) {
  const detail = serverDetail(data, apiKey);
  const suffix = detail ? ` Server said: ${detail}` : "";
  switch (status) {
    case 400:
      return new PublishError(
        `Open Cloud rejected the upload (400 Invalid request): the file content or ids were refused.${suffix} ` +
          `Check the file is a valid .rbxl/.rbxlx built for THIS universe/place.`,
        { status, kind: "invalid-request" }
      );
    case 401:
      return new PublishError(
        `Open Cloud rejected the API key (401): the key is invalid, expired, or lacks the universe-places:write ` +
          `permission for this game. Create or repair it in Creator Dashboard → Access → API Keys ` +
          `(user-owned key, universe-places Access Permission, Write operation).${suffix}`,
        { status, kind: "unauthorized" }
      );
    case 403:
      return new PublishError(
        `Open Cloud refused this publish (403 Publish not allowed): this place/experience does not allow ` +
          `publishing with this key or account.${suffix} Check the experience's publish permissions in Creator Dashboard.`,
        { status, kind: "forbidden" }
      );
    case 404:
      return new PublishError(
        `Open Cloud could not find the universe or place (404): verify universe ${universe} and place ${place} ` +
          `in Creator Dashboard (Copy Universe ID / place configure URL).${suffix}`,
        { status, kind: "not-found" }
      );
    case 409:
      return new PublishError(
        `Open Cloud reported a conflict (409): either place ${place} is not part of universe ${universe}, or this ` +
          `key account's public publish limit is exceeded (documented 30 publishes/minute per key owner).${suffix}`,
        { status, kind: "conflict" }
      );
    default:
      return new PublishError(
        `Open Cloud publish failed (HTTP ${status}).${suffix || " Try again later; if it persists, check Creator Dashboard."}`,
        { status, kind: status >= 500 ? "server" : "invalid-request" }
      );
  }
}

// Validate, upload, and confirm ONE place version.
// `fetchImpl` is injectable for tests. versionType: "Published" (live) or "Saved"
// (staged private version). Resolves only after Roblox confirms a numeric
// versionNumber; the returned object carries validation `warnings` and
// `unsupported` class findings for the caller to surface.
export async function publishPlaceFile(
  file,
  { cfg = {}, universeId, placeId, versionType = "Published", fetchImpl = fetch, timeoutMs = DEFAULT_PUBLISH_TIMEOUT_MS, signal } = {}
) {
  const c = publishConfig(cfg);
  const universe = String(universeId || c.universeId || "").trim();
  const place = String(placeId || c.placeId || "").trim();
  if (!c.apiKey) {
    throw new PublishError(
      "no Roblox Open Cloud API key. Create one in Creator Dashboard → Access → API Keys (user-owned, with the universe publish permission), " +
        "then set ROBLOX_OPEN_CLOUD_API_KEY (or `shipdock credentials set roblox openCloudApiKey`) and ROBLOX_UNIVERSE_ID / ROBLOX_PLACE_ID.",
      { kind: "not-configured" }
    );
  }
  if (!universe || !place) {
    throw new PublishError(
      "universeId and placeId are required (Universe ID from the experience page, Place ID from the place's configure URL).",
      { kind: "not-configured" }
    );
  }
  if (!/^\d+$/.test(universe) || !/^\d+$/.test(place)) {
    throw new PublishError("universeId and placeId must be numeric ids", { kind: "invalid-request" });
  }
  if (versionType !== "Published" && versionType !== "Saved") {
    throw new PublishError(`versionType must be Published or Saved, got "${versionType}"`, { kind: "invalid-request" });
  }

  // Local validation first — nothing is uploaded for an invalid file.
  const validation = validatePublishFile(file);
  const body = fs.readFileSync(file);
  const url = `https://apis.roblox.com/universes/v1/${universe}/places/${place}/versions?versionType=${versionType}`;

  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const onExternalAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener("abort", onExternalAbort, { once: true });
  }

  let res;
  try {
    res = await fetchImpl(url, {
      method: "POST",
      headers: {
        "x-api-key": c.apiKey,
        // Content-Type follows the DETECTED format (a misnamed file still
        // uploads with the type Roblox expects for its actual bytes).
        "Content-Type": validation.format === "binary" ? "application/octet-stream" : "application/xml",
      },
      body,
      signal: controller.signal,
      // C-01: never auto-follow redirects on an authenticated POST — a 3xx
      // must surface as an error, not silently re-target the upload.
      redirect: "manual",
    });
  } catch (error) {
    if (timedOut) {
      throw new PublishError(
        `Open Cloud publish timed out after ${timeoutMs}ms — the upload may or may not have landed. ` +
          `Check the place's version history in Creator Dashboard before retrying (a retry creates a new version).`,
        { kind: "timeout" }
      );
    }
    if (signal && signal.aborted) {
      throw new PublishError("Open Cloud publish aborted before completion — check the place's version history before retrying.", {
        kind: "aborted",
      });
    }
    throw new PublishError(`Open Cloud publish request failed: ${error?.message || error}`, { kind: "network" });
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener("abort", onExternalAbort);
  }

  const data = await res.json().catch(() => null);
  if (!res.ok) {
    throw httpPublishError(res.status, data, { apiKey: c.apiKey, universe, place });
  }
  const versionNumber = Number(data?.versionNumber);
  if (!Number.isFinite(versionNumber)) {
    // A 200 without a version number proves nothing — never report success
    // the server did not confirm.
    throw new PublishError(
      `Roblox accepted the upload (HTTP ${res.status}) but returned no versionNumber — the publish outcome is ` +
        `UNCONFIRMED. Verify the place's version history in Creator Dashboard before retrying.`,
      { status: res.status, kind: "bad-response" }
    );
  }
  return {
    versionNumber,
    versionType,
    universeId: universe,
    placeId: place,
    bytes: body.length,
    warnings: validation.warnings,
    unsupported: validation.unsupported,
  };
}
