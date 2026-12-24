// Web tools, running locally (no backend needed): web_search + url_fetch.
// Search provider order: serper → brave → wikipedia (keyless fallback).
import dns from "node:dns/promises";
import net from "node:net";
import { htmlToText, truncate } from "../util.js";

const UA = "ShipDock/0.2 (+local; roblox studio agent)";

async function serper(q, max, key) {
  const res = await fetch("https://google.serper.dev/search", {
    method: "POST",
    headers: { "X-API-KEY": key, "Content-Type": "application/json" },
    body: JSON.stringify({ q, num: max }),
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`Serper HTTP ${res.status}`);
  const data = await res.json();
  return (data.organic || []).slice(0, max).map((r) => ({ title: r.title, url: r.link, snippet: r.snippet }));
}

async function brave(q, max, key) {
  const url = `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(q)}&count=${max}`;
  const res = await fetch(url, {
    headers: { "X-Subscription-Token": key, Accept: "application/json" },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`Brave HTTP ${res.status}`);
  const data = await res.json();
  const results = (data && data.web && data.web.results) || [];
  return results.slice(0, max).map((r) => ({ title: r.title, url: r.url, snippet: r.description }));
}

async function wikipedia(q, max) {
  const url = `https://en.wikipedia.org/w/api.php?action=opensearch&format=json&limit=${max}&search=${encodeURIComponent(q)}`;
  const res = await fetch(url, { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(`Wikipedia HTTP ${res.status}`);
  const data = await res.json();
  const titles = data[1] || [];
  const urls = data[3] || [];
  return titles.map((t, i) => ({ title: t, url: urls[i] || "", snippet: "Wikipedia (keyless fallback)" }));
}

function pickProvider(cfg) {
  if (cfg.searchProvider && cfg.searchProvider !== "auto") return cfg.searchProvider;
  if (cfg.serperKey) return "serper";
  if (cfg.braveKey) return "brave";
  return "wikipedia";
}

export async function webSearch(cfg, query, max = 6) {
  const provider = pickProvider(cfg);
  const impl = { serper, brave, wikipedia }[provider];
  if (!impl) throw new Error(`unknown search provider '${provider}'`);
  const results = await impl(String(query), max, cfg.serperKey || cfg.braveKey);
  if (!results.length) return "No results found.";
  let out = `Web search results for: ${query} (provider: ${provider}`;
  if (provider === "wikipedia") out += ", keyless fallback";
  out += ")\n";
  results.forEach((r, i) => {
    out += `${i + 1}. ${r.title}\n   ${r.url}\n   ${r.snippet || ""}\n`;
  });
  return out;
}

function ipIsPrivate(ip) {
  if (net.isIPv4(ip)) {
    const [a, b, c] = ip.split(".").map(Number);
    return (
      a === 10 || a === 127 || a === 0 || a >= 224 || // private, loopback, unspecified, multicast/reserved/broadcast
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 169 && b === 254) || // link-local
      (a === 100 && b >= 64 && b <= 127) || // CGNAT shared address space
      (a === 198 && (b === 18 || b === 19)) || // benchmarking
      (a === 192 && b === 0 && (c === 0 || c === 2)) || // IETF assignments + TEST-NET-1
      (a === 198 && b === 51 && c === 100) || // TEST-NET-2
      (a === 203 && b === 0 && c === 113) // TEST-NET-3
    );
  }
  const addr = ip.toLowerCase().split("%")[0];
  if (addr === "::1" || addr === "::") return true;
  // IPv4-embedded forms: ::ffff:a.b.c.d, ::a.b.c.d, ::ffff:xxxx:xxxx (A-10)
  const dotted = addr.match(/(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (dotted && (addr.startsWith("::ffff:") || addr.startsWith("::"))) return ipIsPrivate(dotted[1]);
  const hexMapped = addr.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (hexMapped) {
    const hi = parseInt(hexMapped[1], 16);
    const lo = parseInt(hexMapped[2], 16);
    return ipIsPrivate(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
  }
  const firstSeg = addr.split(":")[0];
  const seg = firstSeg === "" ? 0 : parseInt(firstSeg, 16);
  if ((seg & 0xfe00) === 0xfc00) return true; // fc00::/7 unique-local
  if ((seg & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((seg & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  if (addr.startsWith("2001:db8:") || addr.startsWith("2001:0db8:")) return true; // documentation
  return false;
}

async function assertPublicHost(hostname) {
  const host = hostname.replace(/^\[|\]$/g, "");
  if (net.isIP(host)) {
    if (ipIsPrivate(host)) throw new Error(`Blocked: ${host} is a private/loopback address`);
    return;
  }
  const addresses = await dns.lookup(host, { all: true });
  if (!addresses.length || addresses.some((a) => ipIsPrivate(a.address))) {
    throw new Error(`Blocked: ${host} resolves to a private/loopback address`);
  }
}

// A-04/B-03: enforce the size cap WHILE streaming — the previous
// arrayBuffer()-then-check buffered the entire body (8MiB+ through a
// 512KiB cap) before refusing.
async function readBodyCapped(res, maxBytes) {
  if (!res.body || typeof res.body.getReader !== "function") {
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.byteLength > maxBytes) throw new Error(`Content too large (${buf.byteLength} bytes)`);
    return buf;
  }
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new Error(`Content too large (>${maxBytes} bytes)`);
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks, total);
}

export async function fetchUrl(rawUrl, { maxBytes = 512 * 1024, maxChars = 60000, timeoutMs = 15000 } = {}) {
  let current;
  try {
    current = new URL(String(rawUrl));
  } catch {
    throw new Error("Invalid URL");
  }
  for (let hop = 0; ; hop++) {
    if (!/^https?:$/.test(current.protocol)) throw new Error("Only http/https URLs are allowed");
    await assertPublicHost(current.hostname);
    const res = await fetch(current.toString(), {
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
      headers: { "User-Agent": UA, Accept: "text/html,application/json,text/plain,application/xml,*/*" },
    }).catch((e) => {
      throw new Error(`Fetch failed: ${e.cause?.code || e.message}`);
    });
    if (res.status >= 300 && res.status < 400 && res.headers.get("location")) {
      if (hop + 1 > 5) throw new Error("Too many redirects");
      current = new URL(res.headers.get("location"), current);
      continue;
    }
    if (!res.ok) throw new Error(`Upstream HTTP ${res.status}`);
    const ctype = String(res.headers.get("content-type") || "").toLowerCase();
    if (ctype.includes("octet-stream") || ctype.includes("zip") || ctype.includes("pdf")) {
      throw new Error(`Refusing binary content (${ctype || "unknown type"})`);
    }
    const buf = await readBodyCapped(res, maxBytes);
    let text = buf.toString("utf8");
    if (ctype.includes("html")) text = htmlToText(text);
    text = text.replace(/\r\n/g, "\n").trim();
    if (!text) throw new Error("Fetched content was empty");
    return truncate(text, maxChars);
  }
}

export function webTools() {
  return [
    {
      name: "web_search",
      description: "Search the web and get top results with titles, URLs, and snippets. Use for documentation, APIs, and up-to-date facts about Roblox, Luau, or anything else.",
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string", description: "The search query" },
          max_results: { type: "integer", description: "1-10. Default 6." },
        },
        required: ["query"],
        additionalProperties: false,
      },
      execute: async (args, ctx) => webSearch(ctx.cfg, args.query, Math.min(Math.max(1, Number(args.max_results) || 6), 10)),
    },
    {
      name: "url_fetch",
      description: "Fetch a URL and return its content as text (HTML is converted to plain text). Use to read documentation pages or JSON APIs.",
      inputSchema: {
        type: "object",
        properties: { url: { type: "string", description: "Absolute http(s) URL" } },
        required: ["url"],
        additionalProperties: false,
      },
      execute: async (args) => fetchUrl(args.url),
    },
  ];
}
