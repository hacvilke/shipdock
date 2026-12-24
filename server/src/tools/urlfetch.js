// url_fetch tool — SSRF-guarded fetch with HTML→text extraction.
import dns from "node:dns/promises";
import net from "node:net";
import { config } from "../config.js";
import { HttpError, htmlToText, truncate } from "../util.js";

// Mirrors cli/src/tools/web.js ipIsPrivate (A-10 completion): CGNAT,
// benchmarking, reserved/multicast, documentation ranges, and
// IPv4-mapped IPv6 in dotted AND hex (::ffff:7f00:1) forms.
function ipIsPrivate(ip) {
  if (net.isIPv4(ip)) {
    const [a, b, c] = ip.split(".").map(Number);
    return (
      a === 10 || a === 127 || a === 0 || a >= 224 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 169 && b === 254) ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 198 && (b === 18 || b === 19)) ||
      (a === 192 && b === 0 && (c === 0 || c === 2)) ||
      (a === 198 && b === 51 && c === 100) ||
      (a === 203 && b === 0 && c === 113)
    );
  }
  const addr = ip.toLowerCase().split("%")[0];
  if (addr === "::1" || addr === "::") return true;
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
  if (addr.startsWith("2001:db8:") || addr.startsWith("2001:0db8:")) return true;
  return false;
}

async function assertPublicHost(hostname) {
  const host = hostname.replace(/^\[|\]$/g, "");
  if (net.isIP(host)) {
    if (ipIsPrivate(host)) throw new HttpError(`Blocked: ${host} is a private/loopback address`, 400, "SSRF_BLOCKED");
    return;
  }
  let addresses;
  try {
    addresses = await dns.lookup(host, { all: true });
  } catch (e) {
    throw new HttpError(`DNS lookup failed for ${host}: ${e.message}`, 502, "DNS_FAILED");
  }
  if (!addresses.length || addresses.some((a) => ipIsPrivate(a.address))) {
    throw new HttpError(`Blocked: ${host} resolves to a private/loopback address`, 400, "SSRF_BLOCKED");
  }
}

const MAX_REDIRECTS = 5;

// A-04: enforce the size cap WHILE streaming (mirrors the CLI fix) — the
// previous arrayBuffer()-then-check buffered whole bodies in RAM first.
async function readBodyCapped(res) {
  const maxBytes = config.fetchMaxBytes;
  if (!res.body || typeof res.body.getReader !== "function") {
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.byteLength > maxBytes) {
      throw new HttpError(`Content too large (${buf.byteLength} bytes > ${maxBytes})`, 413, "TOO_LARGE");
    }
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
      throw new HttpError(`Content too large (>${maxBytes} bytes)`, 413, "TOO_LARGE");
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks, total);
}

export async function fetchUrl(rawUrl) {
  let current = new URL(String(rawUrl));
  for (let hop = 0; ; hop++) {
    if (!/^https?:$/.test(current.protocol)) {
      throw new HttpError("Only http/https URLs are allowed", 400, "BAD_URL");
    }
    await assertPublicHost(current.hostname);

    const res = await fetch(current.toString(), {
      redirect: "manual",
      signal: AbortSignal.timeout(config.fetchTimeoutMs),
      headers: {
        "User-Agent": config.userAgent,
        Accept: "text/html,application/json,text/plain,application/xml,*/*",
      },
    }).catch((e) => {
      throw new HttpError(`Fetch failed: ${e.cause?.code || e.message}`, 502, "FETCH_FAILED");
    });

    if (res.status >= 300 && res.status < 400 && res.headers.get("location")) {
      if (hop + 1 > MAX_REDIRECTS) throw new HttpError("Too many redirects", 400, "TOO_MANY_REDIRECTS");
      current = new URL(res.headers.get("location"), current);
      continue;
    }

    if (!res.ok) throw new HttpError(`Upstream HTTP ${res.status} ${res.statusText || ""}`.trim(), 502, "UPSTREAM_STATUS");
    const ctype = String(res.headers.get("content-type") || "").toLowerCase();
    if (ctype.includes("octet-stream") || ctype.includes("zip") || ctype.includes("pdf")) {
      throw new HttpError(`Refusing to fetch binary content (${ctype || "unknown type"})`, 415, "BINARY");
    }

    const buf = await readBodyCapped(res);

    let text = buf.toString("utf8");
    if (ctype.includes("html")) text = htmlToText(text);
    text = text.replace(/\r\n/g, "\n").trim();
    if (!text) throw new HttpError("Fetched content was empty", 502, "EMPTY");
    return truncate(text, config.fetchMaxChars);
  }
}
