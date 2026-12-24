// ShipDock binary place backend — .rbxl (place) and .rbxm (model).
//
// Implements the community-documented "Roblox Binary Model Format, Version 0"
// (rbx-dom spec): 32-byte header, then META / SSTR / INST / PROP / PRNT / END
// chunks, each framed with compressed/uncompressed lengths. Chunk payloads
// are LZ4 blocks (older files, Rojo) or ZSTD frames (current Studio).
//
// What ShipDock supports here, honestly:
//   • LZ4 and uncompressed chunks: full decode of the instance hierarchy,
//     names, script sources, and the common property types (see TYPE_NAMES).
//   • ZSTD chunks (Studio's current default): decoded via Node ≥22.15's
//     built-in zlib ZSTD when present, else the optional external `zstd`
//     CLI (see findZstdBin below); with neither, inspecting such a file
//     reports its header + chunk inventory and how to convert it — never
//     a pretend decode. (The CLI fallback is the one place the
//     zero-dependency core shells out.)
//   • Writing binary files lives in binary-write.js (Phase 3 Milestone A):
//     a native serializer (LZ4 encoder built in, ZSTD via the same CLI),
//     used by build.js after the byte-preserving surgery/Rojo paths.
//   • Editing: string properties (script Source, Name) can be rewritten in
//     place by rebuilding only the affected PROP chunks (emitted
//     uncompressed — valid per spec). Structural edits to binary files go
//     through extract → edit → pack to XML, or a Rojo build.
//
// Protected/compiled content is never invented: Bytecode props keep their
// raw bytes (base64 in the model) and pass through verbatim on write —
// never decrypted, interpreted, or fabricated (Phase 3B).
import { spawnSync } from "node:child_process";
import * as zlib from "node:zlib";
import { makeNode, setProp, linkParents } from "./model.js";
import { matrixForRotationId } from "./cframe.js";

// Optional external `zstd` decoder. Trade-off (deliberate): Node 20 ships no
// zstd in node:zlib, and a pure-JS ZSTD decoder (FSE+Huffman+sequences) is
// 1k+ risky lines. The CLI follows the existing rojo/luau-analyze precedent:
// zero-dependency core, optional binary when present. Override the binary
// with SHIPDOCK_ZSTD_BIN. When absent, ZSTD files get inventory+guidance.
const zstdProbeCache = new Map();
export function findZstdBin() {
  const bin = process.env.SHIPDOCK_ZSTD_BIN || "zstd";
  if (zstdProbeCache.has(bin)) return zstdProbeCache.get(bin);
  let found = null;
  try {
    const r = spawnSync(bin, ["--version"], { encoding: "utf8", timeout: 8000 });
    if (r.status === 0) found = bin;
  } catch { /* not installed */ }
  zstdProbeCache.set(bin, found);
  return found;
}

// Built-in ZSTD (Node ≥22.15 ships zlib.zstdDecompressSync; absent on older
// Node). Feature-detected, never assumed — older runtimes fall back to the
// external CLI, and with neither, ZSTD files report inventory+guidance.
export function findZstdBuiltin() {
  return typeof zlib.zstdDecompressSync === "function";
}

export function zstdDecoderAvailable() {
  return findZstdBuiltin() || Boolean(findZstdBin());
}

export function zstdCompressAvailable() {
  return typeof zlib.zstdCompressSync === "function" || Boolean(findZstdBin());
}

// Capability summary for doctor/reporting: what this install can actually
// decode/encode right now (never aspirational).
export function binaryCapabilities() {
  const builtin = findZstdBuiltin();
  const cli = findZstdBin();
  return {
    node: process.version,
    xml: true,
    lz4: true,
    uncompressed: true,
    zstd: { builtin, cli: cli || null, decode: builtin || Boolean(cli), encode: typeof zlib.zstdCompressSync === "function" || Boolean(cli) },
  };
}

export function zstdDecompress(stored, expectedLen) {
  if (findZstdBuiltin()) {
    try {
      const out = zlib.zstdDecompressSync(stored, { maxOutputLength: expectedLen });
      if (out && out.length === expectedLen) return out;
    } catch { /* fall through to the CLI decoder */ }
  }
  const bin = findZstdBin();
  if (!bin) return null;
  const r = spawnSync(bin, ["-d", "-q", "-c"], { input: stored, maxBuffer: 256 * 1024 * 1024 });
  if (r.status !== 0 || !r.stdout || r.stdout.length !== expectedLen) return null;
  return r.stdout;
}

// Compress one chunk payload with ZSTD (built-in when available, else the
// optional CLI). Returns null when no encoder is available.
export function zstdCompress(payload) {
  if (typeof zlib.zstdCompressSync === "function") {
    try {
      return zlib.zstdCompressSync(payload);
    } catch { /* fall through to the CLI */ }
  }
  const bin = findZstdBin();
  if (!bin) return null;
  const r = spawnSync(bin, ["-q", "-c"], { input: payload, maxBuffer: 256 * 1024 * 1024 });
  if (r.status !== 0 || !r.stdout) return null;
  return r.stdout;
}

const SIGNATURE = Buffer.from([0x3c, 0x72, 0x6f, 0x62, 0x6c, 0x6f, 0x78, 0x21, 0x89, 0xff, 0x0d, 0x0a, 0x1a, 0x0a]);
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

export class ZstdUnsupportedError extends Error {
  constructor(inventory, detail = null) {
    super(
      detail ||
      
      `binary place uses ZSTD-compressed chunks (current Roblox Studio default) and no zstd decoder is available. ` +
        `Header reports ${inventory.classCount} classes / ${inventory.instanceCount} instances across ${inventory.chunks.length} chunks. ` +
        `Fixes, in order: (1) install the zstd CLI (https://github.com/facebook/zstd) or use Node \u226522.15 (ships a built-in ZSTD decoder) — ShipDock then decodes ZSTD chunks automatically (or set SHIPDOCK_ZSTD_BIN); ` +
        `(2) open in Studio and Save to File as .rbxlx (XML); (3) rebuild with Rojo (\`rojo build -o game.rbxl\`, LZ4).`
    );
    this.name = "ZstdUnsupportedError";
    this.code = "ZSTD_UNSUPPORTED";
    this.inventory = inventory;
  }
}

export function isBinaryPlace(buf) {
  return Buffer.isBuffer(buf) && buf.length >= 14 && buf.subarray(0, 14).equals(SIGNATURE);
}

// Walk chunk framing without decompressing (works for ZSTD files too).
export function inventoryBinaryPlace(buf) {
  if (!isBinaryPlace(buf)) throw new Error("not a binary Roblox place/model file (bad signature)");
  const version = buf.readUInt16LE(14);
  const classCount = buf.readInt32LE(16);
  const instanceCount = buf.readInt32LE(20);
  const chunks = [];
  let off = 32;
  while (off + 16 <= buf.length) {
    const name = buf.subarray(off, off + 4).toString("latin1").replace(/\0.*$/, "");
    const compressedLen = buf.readUInt32LE(off + 4);
    const uncompressedLen = buf.readUInt32LE(off + 8);
    const payloadStart = off + 16;
    const storedLen = compressedLen === 0 ? uncompressedLen : compressedLen;
    let compression = "none";
    if (compressedLen !== 0) {
      compression = buf.subarray(payloadStart, payloadStart + 4).equals(ZSTD_MAGIC) ? "zstd" : "lz4";
    }
    chunks.push({ name, offset: off, compressedLen, uncompressedLen, compression });
    off = payloadStart + storedLen;
    if (name === "END") break;
  }
  return {
    format: "binary",
    version,
    classCount,
    instanceCount,
    chunks,
    zstdChunks: chunks.filter((c) => c.compression === "zstd").length,
    lz4Chunks: chunks.filter((c) => c.compression === "lz4").length,
    truncated: off > buf.length,
  };
}

// ------------------------------------------------------------- LZ4 blocks ---

export function lz4BlockDecompress(src, expectedLen) {
  const out = Buffer.alloc(expectedLen);
  let sp = 0;
  let op = 0;
  while (sp < src.length) {
    const token = src[sp++];
    let litLen = token >> 4;
    if (litLen === 15) {
      let b;
      do {
        if (sp >= src.length) throw new Error("corrupt LZ4 block (literal length overruns input)");
        b = src[sp++];
        litLen += b;
      } while (b === 255);
    }
    if (sp + litLen > src.length || op + litLen > expectedLen) {
      throw new Error("corrupt LZ4 block (literals overrun)");
    }
    src.copy(out, op, sp, sp + litLen);
    sp += litLen;
    op += litLen;
    if (sp >= src.length) break;
    if (sp + 2 > src.length) throw new Error("corrupt LZ4 block (missing match offset)");
    const offset = src.readUInt16LE(sp);
    sp += 2;
    if (offset === 0 || offset > op) throw new Error(`corrupt LZ4 block (bad match offset ${offset})`);
    let matchLen = token & 0xf;
    if (matchLen === 15) {
      let b;
      do {
        if (sp >= src.length) throw new Error("corrupt LZ4 block (match length overruns input)");
        b = src[sp++];
        matchLen += b;
      } while (b === 255);
    }
    matchLen += 4;
    if (op + matchLen > expectedLen) throw new Error("corrupt LZ4 block (match overruns output)");
    let from = op - offset;
    for (let k = 0; k < matchLen; k++) out[op++] = out[from++];
  }
  if (op !== expectedLen) {
    throw new Error(`LZ4 decompressed to ${op} bytes, expected ${expectedLen} (corrupt chunk?)`);
  }
  return out;
}

// ----------------------------------------------------------------- cursor ---

class Cursor {
  constructor(buf) {
    this.buf = buf;
    this.pos = 0;
  }
  // Bounds guard: malformed/truncated chunks must fail with an actionable
  // error — never silent undefined reads, clamped slices, or raw
  // RangeErrors from deep inside property readers.
  _need(n) {
    if (n < 0 || this.pos + n > this.buf.length) {
      throw new Error(`unexpected end of binary chunk data at offset ${this.pos} (need ${n} byte(s), ${Math.max(0, this.buf.length - this.pos)} left) — corrupt or truncated file?`);
    }
  }
  u8() {
    this._need(1);
    const v = this.buf[this.pos];
    this.pos += 1;
    return v;
  }
  u16le() {
    this._need(2);
    const v = this.buf.readUInt16LE(this.pos);
    this.pos += 2;
    return v;
  }
  i16le() {
    this._need(2);
    const v = this.buf.readInt16LE(this.pos);
    this.pos += 2;
    return v;
  }
  u32le() {
    this._need(4);
    const v = this.buf.readUInt32LE(this.pos);
    this.pos += 4;
    return v;
  }
  i32le() {
    this._need(4);
    const v = this.buf.readInt32LE(this.pos);
    this.pos += 4;
    return v;
  }
  f32le() {
    this._need(4);
    const v = this.buf.readFloatLE(this.pos);
    this.pos += 4;
    return v;
  }
  bytes(n) {
    this._need(n);
    const b = this.buf.subarray(this.pos, this.pos + n);
    this.pos += n;
    return b;
  }
  str() {
    const len = this.u32le();
    const b = this.bytes(len);
    return b.toString("utf8");
  }
  get remaining() {
    return this.buf.length - this.pos;
  }
}

function zigzagDecode(u) {
  // u is unsigned 32-bit transformed value.
  return u % 2 === 0 ? u / 2 : -((u + 1) / 2);
}

// De-interleave `width`-byte records stored column-wise (spec: byte
// interleaving). Returns an array of Buffers, one per record.
function deinterleave(cur, count, width) {
  // Every record needs `width` bytes in total (count per column plane);
  // reject absurd counts from corrupt headers BEFORE allocating by them.
  if (!Number.isSafeInteger(count) || count < 0 || count * width > cur.remaining) {
    throw new Error(`corrupt chunk: implausible record count ${count} (only ${Math.max(0, cur.remaining)} byte(s) left)`);
  }
  const cols = [];
  for (let c = 0; c < width; c++) cols.push(cur.bytes(count));
  const out = [];
  for (let i = 0; i < count; i++) {
    const rec = Buffer.alloc(width);
    for (let c = 0; c < width; c++) rec[c] = cols[c][i];
    out.push(rec);
  }
  return out;
}

function readInterleavedU32(cur, count, { zigzag = false } = {}) {
  return deinterleave(cur, count, 4).map((rec) => {
    const u = rec.readUInt32BE(0);
    return zigzag ? zigzagDecode(u) : u;
  });
}

// Roblox float32: BE bytes layout e×8 m×23 s×1 (sign is the LSB).
function robloxFloatFromBE(rec) {
  const bits = rec.readUInt32BE(0);
  const sign = bits & 1;
  const exp = (bits >>> 24) & 0xff;
  const mantissa = (bits >>> 1) & 0x7fffff;
  const ieee = ((sign << 31) | (exp << 23) | mantissa) >>> 0;
  const b = Buffer.alloc(4);
  b.writeUInt32BE(ieee, 0);
  return b.readFloatBE(0);
}

function readInterleavedRobloxFloats(cur, count) {
  return deinterleave(cur, count, 4).map(robloxFloatFromBE);
}

// Referent arrays: interleaved zigzag Int32, then accumulated.
function readReferents(cur, count) {
  const deltas = readInterleavedU32(cur, count, { zigzag: true });
  const out = [];
  let acc = 0;
  for (let i = 0; i < count; i++) {
    acc = i === 0 ? deltas[i] : acc + deltas[i];
    out.push(acc);
  }
  return out;
}

// ------------------------------------------------------------ PROP types ---

export const TYPE_NAMES = {
  0x01: "String", 0x02: "Bool", 0x03: "Int32", 0x04: "Float32",
  0x05: "Float64", 0x06: "UDim", 0x07: "UDim2", 0x08: "Ray",
  0x09: "Faces", 0x0a: "Axes", 0x0b: "BrickColor", 0x0c: "Color3",
  0x0d: "Vector2", 0x0e: "Vector3", 0x10: "CFrame", 0x12: "Enum",
  0x13: "Referent", 0x14: "Vector3int16", 0x15: "NumberSequence",
  0x16: "ColorSequence", 0x17: "NumberRange", 0x18: "Rect",
  0x19: "PhysicalProperties", 0x1a: "Color3uint8", 0x1b: "Int64",
  0x1c: "SharedString", 0x1d: "Bytecode", 0x1e: "OptionalCFrame",
  0x1f: "UniqueId", 0x20: "Font", 0x22: "Content", 0x23: "AssetContentMap",
};

class SkipType extends Error {}

function readVector3Array(cur, count) {
  const xs = readInterleavedRobloxFloats(cur, count);
  const ys = readInterleavedRobloxFloats(cur, count);
  const zs = readInterleavedRobloxFloats(cur, count);
  return xs.map((x, i) => ({ x, y: ys[i], z: zs[i] }));
}

function readCFrameArray(cur, count) {
  const heads = [];
  for (let i = 0; i < count; i++) {
    const id = cur.u8();
    let rotation = null;
    if (id === 0) {
      rotation = [];
      for (let k = 0; k < 9; k++) rotation.push(cur.f32le());
    } else {
      // Snapped orientation: resolve via the spec table (cframe.js) so the
      // model always carries a matrix; undefined ids stay null and are
      // re-emitted verbatim by the writer.
      rotation = matrixForRotationId(id);
    }
    heads.push({ id, rotation });
  }
  const positions = readVector3Array(cur, count);
  return heads.map((h, i) => ({ position: positions[i], rotationId: h.id, rotation: h.rotation }));
}

// Decode one PROP values array. `sharedStrings` resolves SharedString.
// Throws SkipType for types we deliberately don't interpret (unknown ids,
// Content/AssetContentMap values whose pools can't be attributed) — the
// caller marks them opaque with a warning, never a silent drop.
function readPropValues(cur, typeId, count, sharedStrings) {
  switch (typeId) {
    case 0x01: { // String
      const out = [];
      for (let i = 0; i < count; i++) out.push(cur.str());
      return out;
    }
    case 0x02: { // Bool
      const out = [];
      for (let i = 0; i < count; i++) out.push(cur.u8() !== 0);
      return out;
    }
    case 0x03: // Int32
      return readInterleavedU32(cur, count, { zigzag: true });
    case 0x04: // Float32 (Roblox format)
      return readInterleavedRobloxFloats(cur, count);
    case 0x05: { // Float64 LE sequential
      const out = [];
      for (let i = 0; i < count; i++) {
        out.push(cur.buf.readDoubleLE(cur.pos));
        cur.pos += 8;
      }
      return out;
    }
    case 0x06: { // UDim: Float32 array + Int32 array
      const scales = readInterleavedRobloxFloats(cur, count);
      const offsets = readInterleavedU32(cur, count, { zigzag: true });
      return scales.map((s, i) => ({ scale: s, offset: offsets[i] }));
    }
    case 0x07: { // UDim2: XScale, YScale, XOffset, YOffset arrays
      const xs = readInterleavedRobloxFloats(cur, count);
      const ys = readInterleavedRobloxFloats(cur, count);
      const xo = readInterleavedU32(cur, count, { zigzag: true });
      const yo = readInterleavedU32(cur, count, { zigzag: true });
      return xs.map((_, i) => ({
        x: { scale: xs[i], offset: xo[i] },
        y: { scale: ys[i], offset: yo[i] },
      }));
    }
    case 0x08: { // Ray: 6 LE f32 sequential
      const out = [];
      for (let i = 0; i < count; i++) {
        const c = [];
        for (let k = 0; k < 6; k++) c.push(cur.f32le());
        out.push({ origin: { x: c[0], y: c[1], z: c[2] }, direction: { x: c[3], y: c[4], z: c[5] } });
      }
      return out;
    }
    case 0x09: // Faces
    case 0x0a: { // Axes
      const out = [];
      for (let i = 0; i < count; i++) out.push(cur.u8());
      return out;
    }
    case 0x0b: // BrickColor: interleaved BE u32 (untransformed)
      return readInterleavedU32(cur, count);
    case 0x0c: { // Color3: R,G,B float arrays
      const r = readInterleavedRobloxFloats(cur, count);
      const g = readInterleavedRobloxFloats(cur, count);
      const b = readInterleavedRobloxFloats(cur, count);
      return r.map((_, i) => ({ r: r[i], g: g[i], b: b[i] }));
    }
    case 0x0d: { // Vector2
      const x = readInterleavedRobloxFloats(cur, count);
      const y = readInterleavedRobloxFloats(cur, count);
      return x.map((_, i) => ({ x: x[i], y: y[i] }));
    }
    case 0x0e: // Vector3
      return readVector3Array(cur, count);
    case 0x10: // CFrame
      return readCFrameArray(cur, count);
    case 0x12: // Enum
      return readInterleavedU32(cur, count);
    case 0x13: // Referent (accumulated)
      return readReferents(cur, count);
    case 0x14: { // Vector3int16 LE sequential
      const out = [];
      for (let i = 0; i < count; i++) out.push({ x: cur.i16le(), y: cur.i16le(), z: cur.i16le() });
      return out;
    }
    case 0x15: { // NumberSequence
      const out = [];
      for (let i = 0; i < count; i++) {
        const n = cur.u32le();
        const kp = [];
        for (let k = 0; k < n; k++) kp.push({ time: cur.f32le(), value: cur.f32le(), envelope: cur.f32le() });
        out.push(kp);
      }
      return out;
    }
    case 0x16: { // ColorSequence
      const out = [];
      for (let i = 0; i < count; i++) {
        const n = cur.u32le();
        const kp = [];
        for (let k = 0; k < n; k++) kp.push({ time: cur.f32le(), r: cur.f32le(), g: cur.f32le(), b: cur.f32le(), envelope: cur.f32le() });
        out.push(kp);
      }
      return out;
    }
    case 0x17: { // NumberRange
      const out = [];
      for (let i = 0; i < count; i++) out.push({ min: cur.f32le(), max: cur.f32le() });
      return out;
    }
    case 0x18: { // Rect: Min.X Min.Y Max.X Max.Y float arrays
      const a = readInterleavedRobloxFloats(cur, count);
      const b = readInterleavedRobloxFloats(cur, count);
      const c = readInterleavedRobloxFloats(cur, count);
      const d = readInterleavedRobloxFloats(cur, count);
      return a.map((_, i) => ({ minX: a[i], minY: b[i], maxX: c[i], maxY: d[i] }));
    }
    case 0x19: { // PhysicalProperties
      const out = [];
      for (let i = 0; i < count; i++) {
        const flag = cur.u8();
        let v = null;
        if (flag & 1) {
          v = { density: cur.f32le(), friction: cur.f32le(), elasticity: cur.f32le(), frictionWeight: cur.f32le(), elasticityWeight: cur.f32le() };
          if (flag & 2) v.acousticAbsorption = cur.f32le();
        }
        out.push(v);
      }
      return out;
    }
    case 0x1a: { // Color3uint8: R,G,B byte arrays (planar, no interleave)
      // NOTE: spread to plain arrays first — Buffer.prototype.map would
      // coerce the object results to 0, silently zeroing every value
      // (latent bug found by the Phase 3A serializer oracle tests).
      const r = [...cur.bytes(count)];
      const g = [...cur.bytes(count)];
      const b = [...cur.bytes(count)];
      return r.map((_, i) => ({ r: r[i], g: g[i], b: b[i] }));
    }
    case 0x1b: { // Int64 interleaved BE zigzag
      const recs = deinterleave(cur, count, 8);
      return recs.map((rec) => {
        let u = rec.readBigUInt64BE(0);
        const neg = (u & 1n) === 1n;
        const mag = neg ? (u + 1n) / 2n : u / 2n;
        const v = neg ? -mag : mag;
        return v >= BigInt(Number.MIN_SAFE_INTEGER) && v <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(v) : v.toString();
      });
    }
    case 0x1c: { // SharedString: interleaved BE u32 indices into SSTR
      const idx = readInterleavedU32(cur, count);
      return idx.map((i) => sharedStrings[i] ?? "");
    }
    case 0x1d: { // Bytecode: string-framed; bytes retained verbatim (base64)
      const out = [];
      for (let i = 0; i < count; i++) {
        const len = cur.u32le();
        out.push({ __bytecode: Buffer.from(cur.bytes(len)).toString("base64") });
      }
      return out;
    }
    case 0x1e: { // OptionalCFrame: 0x10 marker + CFrame array + 0x02 + bools
      const marker = cur.u8();
      if (marker !== 0x10) throw new SkipType("OptionalCFrame marker");
      const frames = readCFrameArray(cur, count);
      const boolMarker = cur.u8();
      if (boolMarker !== 0x02) throw new SkipType("OptionalCFrame bool marker");
      return frames.map((f, i) => (cur.u8() !== 0 ? f : null));
    }
    case 0x1f: { // UniqueId: 16-byte structs, interleaved
      const recs = deinterleave(cur, count, 16);
      return recs.map((rec) => ({
        index: rec.readUInt32LE(0),
        time: rec.readUInt32LE(4),
        random: rec.readBigInt64LE(8).toString(),
      }));
    }
    case 0x20: { // Font: String, u16LE, u8, String (sequential)
      const out = [];
      for (let i = 0; i < count; i++) {
        const family = cur.str();
        const weight = cur.u16le();
        const style = cur.u8();
        const cachedFaceId = cur.str();
        out.push({ family, weight, style, cachedFaceId });
      }
      return out;
    }
    case 0x22: { // Content: one source per instance, values pooled chunk-wide
      // Layout (verified byte-for-byte against Rojo 7.8.1 output, Phase 3B):
      //   [sourceTypes: interleaved zigzag i32 ×count] (None=0, Uri=1, Object=2)
      //   [uriCount u32le][uris: length-prefixed strings]
      //   [objectCount u32le][objectRefs: referent array]
      //   [externalObjectCount u32le][externalRefs: referent array]
      // Pools are consumed in instance order. An Object source draws from
      // the internal pool first, then the external pool; anything left over
      // cannot be attributed and makes the chunk opaque (never dropped).
      const types = readInterleavedU32(cur, count, { zigzag: true });
      const uriCount = cur.u32le();
      if (uriCount > 1e6) throw new SkipType("Content uri count out of range");
      const uris = [];
      for (let i = 0; i < uriCount; i++) uris.push(cur.str());
      const objCount = cur.u32le();
      if (objCount > 1e6) throw new SkipType("Content object count out of range");
      const objRefs = readReferents(cur, objCount);
      const extCount = cur.u32le();
      if (extCount > 1e6) throw new SkipType("Content external-object count out of range");
      const extRefs = readReferents(cur, extCount);
      let ui = 0, oi = 0, ei = 0;
      const out = types.map((t) => {
        if (t === 0) return { type: "none" };
        if (t === 1) {
          if (ui >= uris.length) throw new SkipType("Content uri pool exhausted before all instances attributed");
          return { type: "uri", uri: uris[ui++] };
        }
        if (t === 2) {
          if (oi < objRefs.length) return { type: "object", referent: objRefs[oi++] };
          if (ei < extRefs.length) return { type: "externalObject", referent: extRefs[ei++] };
          throw new SkipType("Content object pools exhausted before all instances attributed");
        }
        throw new SkipType(`Content source type ${t} is not None/Uri/Object`);
      });
      if (ui !== uris.length || oi !== objRefs.length || ei !== extRefs.length) {
        throw new SkipType("Content pools have unattributable leftover values");
      }
      return out;
    }
    case 0x23: { // AssetContentMap: sequential per instance (NOT interleaved)
      const out = [];
      for (let i = 0; i < count; i++) {
        const flags = cur.u8();
        const v = { entries: [] };
        if (flags & 0x01) v.bundleAssetId = cur.str();
        if (flags & 0x02) {
          const n = Number(cur.buf.readBigInt64LE(cur.pos));
          cur.pos += 8;
          if (!Number.isSafeInteger(n) || n < 0 || n > 1e6) throw new SkipType("AssetContentMap entry count out of range");
          for (let k = 0; k < n; k++) {
            const key = cur.str();
            const len = cur.u32le();
            const data = Buffer.from(cur.bytes(len)).toString("base64");
            v.entries.push({ key, data });
          }
        }
        out.push(v);
      }
      return out;
    }
    default:
      throw new SkipType(`type 0x${typeId.toString(16)}`);
  }
}

// ------------------------------------------------------------ chunk access ---

function decompressChunk(buf, chunk) {
  if (chunk.compression === "none") {
    return buf.subarray(chunk.offset + 16, chunk.offset + 16 + chunk.uncompressedLen);
  }
  const stored = buf.subarray(chunk.offset + 16, chunk.offset + 16 + chunk.compressedLen);
  if (chunk.compression === "zstd") return zstdDecompress(Buffer.from(stored), chunk.uncompressedLen); // null when no zstd CLI (caller checks)
  return lz4BlockDecompress(Buffer.from(stored), chunk.uncompressedLen);
}

// Parse a binary place/model into the shared model:
//   { format:'binary', roots, meta, sharedStrings, warnings, inventory,
//     instances: Map<referent, Node> }
export function parsePlaceBinary(buf) {
  const inventory = inventoryBinaryPlace(buf);
  if (inventory.zstdChunks > 0 && !zstdDecoderAvailable()) throw new ZstdUnsupportedError(inventory);
  const warnings = [];
  const meta = {};
  let sharedStrings = [];
  const classes = new Map(); // classId -> {className, isService, referents:[], nodes:[]}
  const byReferent = new Map();
  const propChunks = [];
  let prnt = null;

  for (const chunk of inventory.chunks) {
    if (chunk.name === "END") break;
    const data = decompressChunk(buf, chunk);
    if (data === null || data === undefined) {
      // A zstd binary was found but the chunk did not decode: corrupt file,
      // or (tests) a synthetic header. Surface as ZstdUnsupportedError so
      // callers keep one clear failure type for ZSTD problems.
      throw new ZstdUnsupportedError(
        inventory,
        `chunk ${chunk.name} at offset ${chunk.offset} failed to decompress (corrupt ZSTD data?)`
      );
    }
    const cur = new Cursor(Buffer.isBuffer(data) ? data : Buffer.from(data));
    if (chunk.name === "META") {
      const n = cur.u32le();
      for (let i = 0; i < n; i++) meta[cur.str()] = cur.str();
    } else if (chunk.name === "SSTR") {
      cur.u32le(); // version
      const n = cur.u32le();
      for (let i = 0; i < n; i++) {
        cur.bytes(16); // MD5, unused by readers
        sharedStrings.push(cur.str());
      }
    } else if (chunk.name === "INST") {
      const classId = cur.u32le();
      const className = cur.str();
      const objectFormat = cur.u8();
      const count = cur.u32le();
      const referents = readReferents(cur, count);
      if (objectFormat === 1) cur.bytes(count); // service markers
      const nodes = referents.map((ref) => {
        const node = makeNode(className, { referent: ref });
        if (objectFormat === 1) node.serviceInstance = true; // writer preserves this (binary-write.js)
        byReferent.set(ref, node);
        return node;
      });
      classes.set(classId, { classId, className, isService: objectFormat === 1, referents, nodes });
    } else if (chunk.name === "PROP") {
      propChunks.push(Buffer.from(data));
    } else if (chunk.name === "PRNT") {
      cur.u8(); // version
      const count = cur.u32le();
      const childRefs = readReferents(cur, count);
      const parentRefs = readReferents(cur, count);
      prnt = { childRefs, parentRefs };
    } else {
      warnings.push(`unknown chunk ${chunk.name} skipped`);
    }
  }

  if (!prnt) throw new Error("binary place has no PRNT chunk (corrupt or truncated file?)");

  let opaqueProps = 0;
  for (const payload of propChunks) {
    const cur = new Cursor(payload);
    const classId = cur.u32le();
    const propName = cur.str();
    const typeId = cur.u8();
    const cls = classes.get(classId);
    if (!cls) {
      warnings.push(`PROP chunk for unknown classId ${classId} (${propName}) skipped`);
      continue;
    }
    let values;
    try {
      values = readPropValues(cur, typeId, cls.nodes.length, sharedStrings);
    } catch (e) {
      if (!(e instanceof SkipType)) throw e;
      opaqueProps++;
      for (const node of cls.nodes) {
        setProp(node, propName, {
          name: propName,
          tag: TYPE_NAMES[typeId] || `type-0x${typeId.toString(16)}`,
          value: { __opaque: true, binaryType: typeId },
          binaryType: typeId,
          dirty: false,
        });
      }
      continue;
    }
    const typeName = TYPE_NAMES[typeId] || `type-0x${typeId.toString(16)}`;
    cls.nodes.forEach((node, i) => {
      setProp(node, propName, { name: propName, tag: typeName, value: values[i], binaryType: typeId, dirty: false });
    });
  }
  if (opaqueProps) {
    warnings.push(`${opaqueProps} PROP chunk type(s) were left opaque (not decoded) — values preserved only in the source file`);
  }

  const roots = [];
  prnt.childRefs.forEach((childRef, i) => {
    const node = byReferent.get(childRef);
    const parentRef = prnt.parentRefs[i];
    if (!node) return;
    if (parentRef === -1 || parentRef === null || parentRef === undefined) {
      roots.push(node);
    } else {
      const parent = byReferent.get(parentRef);
      if (parent) parent.children.push(node);
      else roots.push(node);
    }
  });
  for (const r of roots) linkParents(r);
  // Any instance PRNT didn't place (shouldn't happen) still surfaces.
  const placed = new Set();
  const mark = (n) => {
    placed.add(n);
    n.children.forEach(mark);
  };
  roots.forEach(mark);
  for (const node of byReferent.values()) if (!placed.has(node)) roots.push(node);

  return { format: "binary", version: inventory.version, meta, sharedStrings, roots, warnings, inventory };
}

// ------------------------------------------- binary string-edit write-back ---

function encodeStringPropChunk(classId, propName, typeId, values) {
  const parts = [];
  const head = Buffer.alloc(4);
  head.writeUInt32LE(classId, 0);
  parts.push(head);
  parts.push(encodeLenString(propName));
  parts.push(Buffer.from([typeId]));
  for (const v of values) parts.push(encodeLenString(v));
  return Buffer.concat(parts);
}

function encodeLenString(s) {
  const data = Buffer.from(String(s), "utf8");
  const len = Buffer.alloc(4);
  len.writeUInt32LE(data.length, 0);
  return Buffer.concat([len, data]);
}

function decodeStringPropChunk(payload) {
  const cur = new Cursor(payload);
  const classId = cur.u32le();
  const propName = cur.str();
  const typeId = cur.u8();
  const values = [];
  const count = Number.MAX_SAFE_INTEGER;
  while (cur.remaining >= 4 && values.length < count) {
    values.push(cur.str());
  }
  return { classId, propName, typeId, values };
}

// Rewrite string-valued properties (type 0x01) in an existing binary file.
// edits: Map<referent, Map<propName, newString>>. Only PROP chunks whose
// (classId, propName) an edit touches are rebuilt; every chunk is emitted
// uncompressed (compressedLen=0), which is valid per the format spec.
// Returns { buffer, applied:[{referent,prop}], skipped:[…reasons] }.
export function applyBinaryStringEdits(buf, edits) {
  const inventory = inventoryBinaryPlace(buf);
  if (inventory.zstdChunks > 0 && !zstdDecoderAvailable()) throw new ZstdUnsupportedError(inventory);

  // referent -> {classId, index} via INST chunks
  const where = new Map();
  const payloads = new Map(); // chunk index -> Buffer (decompressed)
  inventory.chunks.forEach((chunk, idx) => {
    if (chunk.name === "END") return;
    payloads.set(idx, Buffer.from(decompressChunk(buf, chunk)));
    if (chunk.name === "INST") {
      const cur = new Cursor(payloads.get(idx));
      const classId = cur.u32le();
      cur.str();
      const objectFormat = cur.u8();
      const count = cur.u32le();
      const referents = readReferents(cur, count);
      referents.forEach((ref, i) => where.set(ref, { classId, index: i }));
    }
  });

  const applied = [];
  const skipped = [];
  const wanted = new Map(); // `${classId}\0${prop}` -> Map<index,string>
  for (const [ref, props] of edits) {
    const w = where.get(ref);
    if (!w) {
      skipped.push(`referent ${ref}: not found in file`);
      continue;
    }
    for (const [prop, value] of props) {
      const key = `${w.classId}\0${prop}`;
      if (!wanted.has(key)) wanted.set(key, new Map());
      wanted.get(key).set(w.index, { value: String(value), ref });
    }
  }

  const rebuiltProps = new Set();
  inventory.chunks.forEach((chunk, idx) => {
    if (chunk.name !== "PROP") return;
    const decoded = decodeStringPropChunk(payloads.get(idx));
    const key = `${decoded.classId}\0${decoded.propName}`;
    const changes = wanted.get(key);
    if (!changes) return;
    if (decoded.typeId !== 0x01) {
      skipped.push(`${decoded.propName} (classId ${decoded.classId}) is type 0x${decoded.typeId.toString(16)}, not String — edit via XML/Rojo instead`);
      return;
    }
    for (const [instIdx, { value, ref }] of changes) {
      if (instIdx >= decoded.values.length) {
        skipped.push(`referent ${ref}: ${decoded.propName} index out of range`);
        continue;
      }
      decoded.values[instIdx] = value;
      applied.push({ referent: ref, prop: decoded.propName });
    }
    payloads.set(idx, encodeStringPropChunk(decoded.classId, decoded.propName, decoded.typeId, decoded.values));
    rebuiltProps.add(key);
  });
  for (const key of wanted.keys()) {
    if (!rebuiltProps.has(key)) skipped.push(`no String PROP chunk found for ${key.replace("\0", " / ")}`);
  }

  const out = [Buffer.from(buf.subarray(0, 32))];
  inventory.chunks.forEach((chunk, idx) => {
    const head = Buffer.alloc(16);
    head.write(chunk.name.padEnd(4, "\0"), 0, 4, "latin1");
    if (chunk.name === "END") {
      head.writeUInt32LE(0, 4);
      head.writeUInt32LE(9, 8);
      out.push(head, Buffer.from("</roblox>"));
      return;
    }
    const payload = payloads.get(idx);
    head.writeUInt32LE(0, 4); // uncompressed
    head.writeUInt32LE(payload.length, 8);
    out.push(head, payload);
  });
  return { buffer: Buffer.concat(out), applied, skipped };
}
