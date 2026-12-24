// ShipDock native binary serializer — writes .rbxl / .rbxm from the shared
// place model (Phase 3, Milestone A).
//
// This is the exact inverse of the reader in binary.js, which implements
// the community-documented "Roblox Binary Model Format, Version 0"
// (rbx-dom spec): 32-byte header, META / SSTR / INST / PROP / PRNT / END
// chunks. Encoding rules mirrored from the reader, type by type:
//   • interleaved (column-major) numeric arrays, zigzag Int32/Int64,
//     Roblox-layout Float32 (sign in LSB), accumulated referents
//   • CFrame: rotation-id byte; id 0 ⇒ 9 LE f32 rotation + interleaved
//     positions; id ≠ 0 ⇒ decoded via the spec's snapped-rotation table
//     (cframe.js) and re-emitted as the id when the matrix matches a
//     table entry exactly, else id 0 + matrix (Phase 3B)
//   • SharedString via SSTR table (16-byte MD5 + string per entry)
//
// SharedString props: emitted as plain String (0x01) by default — NOT as
// 0x1c+SSTR — because rbx-dom (Rojo's parser) resolves 0x1c to a String
// value and then rejects it against the reflection DB ("should be
// SharedString, but it was String"; verified against Rojo 7.8.1 with
// minimal repro files). Studio accepts String-typed Source fine (Rojo's
// own output proves it). Pass { sharedStrings: "shared" } to emit the
// spec-exact SSTR form instead (Studio-native, values identical).
//
// Compression: pure-JS LZ4 block encoder (below), uncompressed fallback per
// chunk when compression doesn't shrink, ZSTD via the optional external
// `zstd` CLI (same trade-off precedent as decoding — see binary.js).
//
// Honesty rules: anything that cannot be encoded faithfully (opaque
// values of unknown/undecomposed types, named XML enum tokens with no
// verified prop-name table entry, dangling referents, malformed shapes)
// is collected into a BinaryWriteUnsupportedError listing EVERY offending
// instance+property — serialization never silently drops data. As of
// Phase 3B every documented binary type has a faithful encoder, including
// Content (0x22), AssetContentMap (0x23), Bytecode pass-through (0x1d),
// UniqueId XML-hex form, and XML enum tokens (numeric per spec, named via
// the verified prop-name tables below). XML <int> encodes as Int32 except
// for the prop literally named BrickColor (0x0b) — see resolveTypeId.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { TYPE_NAMES, findZstdBin } from "./binary.js";
import { walkAll } from "./model.js";
import { rotationIdForMatrix, matricesEqual, matrixForRotationId } from "./cframe.js";

const SIGNATURE = Buffer.from([0x3c, 0x72, 0x6f, 0x62, 0x6c, 0x6f, 0x78, 0x21, 0x89, 0xff, 0x0d, 0x0a, 0x1a, 0x0a]);

// DataModel service classes (stable Roblox reflection facts). Used only
// when a binary-parsed model didn't already record serviceInstance.
const SERVICE_CLASSES = new Set([
  "Workspace", "Players", "ReplicatedStorage", "ServerScriptService",
  "ServerStorage", "StarterGui", "StarterPlayer", "StarterPack",
  "StarterCharacterScripts", "Lighting", "SoundService", "Teams", "Chat",
  "ReplicatedFirst", "ServerStorage", "CoreGui", "MobService",
]);

const NAME_TO_ID = Object.fromEntries(Object.entries(TYPE_NAMES).map(([id, name]) => [name, Number(id)]));

export class BinaryWriteUnsupportedError extends Error {
  constructor(problems) {
    const shown = problems.slice(0, 8).map((p) => `  - ${p.path} ${p.prop}: ${p.reason}`).join("\n");
    super(
      `cannot serialize ${problems.length} propert${problems.length === 1 ? "y" : "ies"} faithfully to binary:\n${shown}` +
        (problems.length > 8 ? `\n  …and ${problems.length - 8} more` : "") +
        `\nNothing was written. Ship the .rbxlx instead, or build the binary with Rojo.`
    );
    this.name = "BinaryWriteUnsupportedError";
    this.code = "BINARY_WRITE_UNSUPPORTED";
    this.problems = problems;
  }
}

// ------------------------------------------------------------- LZ4 encoder --

// Greedy hash-table LZ4 block compressor. Satisfies the block-format end
// conditions real decoders enforce: matches never start in the last 12
// bytes and never extend into the last 5 bytes; the final sequence is
// literals-only. Output may exceed the input for incompressible data —
// callers compare lengths and store uncompressed in that case.
export function lz4BlockCompress(src) {
  const len = src.length;
  const parts = [];
  if (len === 0) return Buffer.from([0x00]);

  const HASH_LOG = 12;
  const table = new Int32Array(1 << HASH_LOG).fill(-1);
  const hashAt = (i) => Math.imul(src.readUInt32LE(i), 2654435761) >>> (32 - HASH_LOG);

  const emitLength = (extra) => {
    const bytes = [];
    while (extra >= 255) {
      bytes.push(255);
      extra -= 255;
    }
    bytes.push(extra);
    parts.push(Buffer.from(bytes));
  };

  const emitSequence = (litStart, litEnd, offset, matchLen) => {
    const litLen = litEnd - litStart;
    const mlNibble = offset ? matchLen - 4 : 0;
    parts.push(Buffer.from([(Math.min(litLen, 15) << 4) | Math.min(mlNibble, 15)]));
    if (litLen >= 15) emitLength(litLen - 15);
    if (litLen > 0) parts.push(Buffer.from(src.subarray(litStart, litEnd)));
    if (offset) {
      const b = Buffer.alloc(2);
      b.writeUInt16LE(offset, 0);
      parts.push(b);
      if (mlNibble >= 15) emitLength(matchLen - 4 - 15);
    }
  };

  let anchor = 0;
  let pos = 0;
  const searchLimit = len - 12; // matches must start at least 12 bytes before the end
  const matchEndLimit = len - 5; // …and stop at least 5 bytes before it
  while (pos + 4 <= len && pos <= searchLimit) {
    const h = hashAt(pos);
    const cand = table[h];
    table[h] = pos;
    if (cand >= 0 && pos - cand <= 65535 && pos - cand > 0 && src.readUInt32LE(cand) === src.readUInt32LE(pos)) {
      let matchLen = 4;
      while (pos + matchLen < matchEndLimit && src[cand + matchLen] === src[pos + matchLen]) matchLen++;
      if (matchLen >= 4) {
        emitSequence(anchor, pos, pos - cand, matchLen);
        pos += matchLen;
        anchor = pos;
        continue;
      }
    }
    pos++;
  }
  emitSequence(anchor, len, 0, 0);
  // No trailing end-mark byte: in the LZ4 *block* format the final
  // literals-only sequence simply runs to the end of input (rbx-binary and
  // our decoder both treat a trailing 0x00 as a phantom match offset).
  return Buffer.concat(parts);
}

function zstdCompress(payload) {
  const bin = findZstdBin();
  if (!bin) return null;
  const r = spawnSync(bin, ["-q", "-c"], { input: payload, maxBuffer: 256 * 1024 * 1024 });
  if (r.status !== 0 || !r.stdout) return null;
  return r.stdout;
}

// ------------------------------------------------------------ small helpers --

function u32le(n) {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n >>> 0, 0);
  return b;
}

function lenString(s) {
  const data = Buffer.from(String(s), "utf8");
  return Buffer.concat([u32le(data.length), data]);
}

function lenStringBytes(data) {
  return Buffer.concat([u32le(data.length), data]);
}

// Column-major interleave: write all records' byte 0, then byte 1, …
function interleave(records, width) {
  const count = records.length;
  const out = Buffer.alloc(count * width);
  for (let c = 0; c < width; c++) {
    for (let i = 0; i < count; i++) out[c * count + i] = records[i][c];
  }
  return out;
}

function zigzag32(v) {
  return (v >= 0 ? 2 * v : -2 * v - 1) >>> 0;
}

// Inverse of binary.js robloxFloatFromBE: IEEE754 bits → sign-LSB layout.
function robloxFloatBE(v) {
  const b = Buffer.alloc(4);
  b.writeFloatBE(v, 0);
  const bits = b.readUInt32BE(0);
  const sign = (bits >>> 31) & 1;
  const exp = (bits >>> 23) & 0xff;
  const mant = bits & 0x7fffff;
  const rec = Buffer.alloc(4);
  rec.writeUInt32BE(((exp << 24) | (mant << 1) | sign) >>> 0, 0);
  return rec;
}

function encodeInterleavedU32(values, { zigzag = false } = {}) {
  const recs = values.map((v) => {
    const b = Buffer.alloc(4);
    b.writeUInt32BE(zigzag ? zigzag32(v) : v >>> 0, 0);
    return b;
  });
  return interleave(recs, 4);
}

function encodeInterleavedFloats(values) {
  return interleave(values.map(robloxFloatBE), 4);
}

function encodeReferentArray(refs) {
  const deltas = refs.map((r, i) => (i === 0 ? r : r - refs[i - 1]));
  return encodeInterleavedU32(deltas, { zigzag: true });
}

// UniqueId Random bit rotation between binary and XML forms (Phase 3B;
// verified against Rojo 7.8.1 in both directions): treating the 8 Random
// bytes as a bitstring with byte 0 most-significant, the XML form is the
// binary form rotated RIGHT by 1 bit. Time/Index are plain LE in both.
export function rotr1Bits(bytes) {
  const out = Buffer.from(bytes);
  const carry = out.length ? out[out.length - 1] & 1 : 0;
  for (let i = out.length - 1; i >= 1; i--) out[i] = (out[i] >> 1) | ((out[i - 1] & 1) << 7);
  if (out.length) out[0] = (out[0] >> 1) | (carry << 7);
  return out;
}
export function rotl1Bits(bytes) {
  const out = Buffer.from(bytes);
  const carry = out.length ? (out[0] >> 7) & 1 : 0;
  for (let i = 0; i < out.length - 1; i++) out[i] = ((out[i] << 1) | (out[i + 1] >> 7)) & 0xff;
  if (out.length) out[out.length - 1] = ((out[out.length - 1] << 1) | carry) & 0xff;
  return out;
}

function decodeBase64Strict(v, what) {
  if (typeof v !== "string") throw new EncodeProblem(`${what} is not a base64 string`);
  const clean = v.replace(/\s+/g, "");
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(clean) || clean.length % 4 === 1) {
    throw new EncodeProblem(`${what} is not valid base64`);
  }
  return Buffer.from(clean, "base64");
}

function bytecodeBytes(v, what) {
  if (v && typeof v === "object") {
    if (typeof v.__bytecode === "string") return decodeBase64Strict(v.__bytecode, what);
    if (typeof v.__base64 === "string") return decodeBase64Strict(v.__base64, what);
    if ("__bytecodeBytes" in v) throw new EncodeProblem(`${what}: legacy __bytecodeBytes marker retains no bytes — re-parse the source file`);
  }
  if (typeof v === "string") return decodeBase64Strict(v, what);
  throw new EncodeProblem(`${what} is not a Bytecode value`);
}

function f32le(v) {
  const b = Buffer.alloc(4);
  b.writeFloatLE(v, 0);
  return b;
}

// ------------------------------------------------------- value normalizers --
// Accept both binary-decoded shapes ({x,y,z}, {scale,offset}, …) and
// XML-decoded shapes ({X,Y,Z}, {S,O}, …). Shape failures become problems.

class EncodeProblem extends Error {}

function num(v, what) {
  const n = typeof v === "string" && v.trim() !== "" ? Number(v) : v;
  if (typeof n !== "number" || Number.isNaN(n)) throw new EncodeProblem(`${what} is not a number (${JSON.stringify(v)})`);
  return n;
}

function intNum(v, what) {
  const n = num(v, what);
  if (!Number.isInteger(n)) throw new EncodeProblem(`${what} is not an integer (${v})`);
  return n;
}

const pick = (v, lo, hi) => (v && typeof v === "object" ? (v[lo] !== undefined ? v[lo] : v[hi]) : undefined);

function asVec3(v, what) {
  return { x: num(pick(v, "x", "X"), `${what}.x`), y: num(pick(v, "y", "Y"), `${what}.y`), z: num(pick(v, "z", "Z"), `${what}.z`) };
}
function asVec2(v, what) {
  return { x: num(pick(v, "x", "X"), `${what}.x`), y: num(pick(v, "y", "Y"), `${what}.y`) };
}
function asColor3(v, what) {
  return { r: num(pick(v, "r", "R"), `${what}.r`), g: num(pick(v, "g", "G"), `${what}.g`), b: num(pick(v, "b", "B"), `${what}.b`) };
}
function asUDim(v, what) {
  return { scale: num(pick(v, "scale", "S"), `${what}.scale`), offset: intNum(pick(v, "offset", "O"), `${what}.offset`) };
}
function asUDim2(v, what) {
  if (v && (v.XS !== undefined || v.XO !== undefined)) {
    return {
      x: { scale: num(v.XS, `${what}.XS`), offset: intNum(v.XO, `${what}.XO`) },
      y: { scale: num(v.YS, `${what}.YS`), offset: intNum(v.YO, `${what}.YO`) },
    };
  }
  if (v && v.x && v.y) return { x: asUDim(v.x, `${what}.x`), y: asUDim(v.y, `${what}.y`) };
  throw new EncodeProblem(`${what} is not a UDim2 shape`);
}
function asCFrame(v, what) {
  // Binary shape: { position:{x,y,z}, rotationId, rotation?:number[9] }
  // XML shape:    CoordinateFrame children { X,Y,Z,R00..R22 }
  let position, rotation = null, rotationId = 0;
  if (v && typeof v === "object" && v.position) {
    position = asVec3(v.position, `${what}.position`);
    rotationId = v.rotationId === undefined ? 0 : intNum(v.rotationId, `${what}.rotationId`);
    if (Array.isArray(v.rotation) && v.rotation.length === 9) {
      rotation = v.rotation.map((r, i) => num(r, `${what}.rotation[${i}]`));
    } else if (rotationId !== 0) {
      rotation = matrixForRotationId(rotationId); // null for undefined ids
    }
  } else if (v && typeof v === "object" && v.X !== undefined) {
    const names = ["R00", "R01", "R02", "R10", "R11", "R12", "R20", "R21", "R22"];
    rotation = names.map((n) => num(v[n], `${what}.${n}`));
    position = { x: num(v.X, `${what}.X`), y: num(v.Y, `${what}.Y`), z: num(v.Z, `${what}.Z`) };
  } else {
    throw new EncodeProblem(`${what} is not a CFrame shape`);
  }
  if (!rotation) {
    // Undefined snapped id with no matrix: preserve the id byte verbatim.
    if (rotationId !== 0) return { rotationId, rotation: null, position };
    throw new EncodeProblem(`${what}: rotationId 0 but no 9-element rotation matrix`);
  }
  // Canonical emission (Phase 3B): a snapped id whose table matrix matches
  // wins — Studio's own form; any other matrix emits id 0 + full matrix.
  if (rotationId !== 0 && matricesEqual(rotation, matrixForRotationId(rotationId))) {
    return { rotationId, rotation, position };
  }
  return { rotationId: rotationIdForMatrix(rotation), rotation, position };
}
function asOptionalCFrame(v, what) {
  if (v === null || v === undefined) return null;
  if (typeof v === "object" && !v.position && v.CFrame) return asCFrame(v.CFrame, `${what}.CFrame`);
  if (typeof v === "object" && Object.keys(v).length === 0) return null; // XML empty OptionalCoordinateFrame
  return asCFrame(v, what);
}

// Content source normalization. Binary-decoded shape:
//   {type:"none"} | {type:"uri",uri} | {type:"object"|"externalObject",referent}
// XML-decoded shapes: {uri} | {null:""} | {Ref}. One source per instance
// (the binary format's pooled layout — see binary.js case 0x22).
function asContent(v, what) {
  if (v === null || v === undefined || v === "") return { type: "none" };
  if (typeof v !== "object") throw new EncodeProblem(`${what} is not a Content shape`);
  if (v.type === "none") return { type: "none" };
  if (v.type === "uri") return { type: "uri", uri: String(v.uri ?? "") };
  if (v.type === "object" || v.type === "externalObject") {
    return { type: v.type, referent: intNum(v.referent, `${what}.referent`) };
  }
  if (v.uri !== undefined) return { type: "uri", uri: String(v.uri) };
  if (v.Ref !== undefined) return { type: "object", referent: intNum(v.Ref, `${what}.Ref`) };
  if (v.null !== undefined) return { type: "none" };
  throw new EncodeProblem(`${what} is not a Content shape`);
}

// AssetContentMap normalization. Binary-decoded shape:
//   { bundleAssetId?: string, entries: [{key, data(base64)}] }
// XML form is a JSON-array text: [{"key":..,"data":"<base64>"}] (no bundle
// concept in XML — see the rbx XML spec).
function asAssetContentMap(v, what) {
  if (v === null || v === undefined) return { entries: [] };
  if (typeof v === "string") {
    let parsed;
    try { parsed = JSON.parse(v); } catch { throw new EncodeProblem(`${what} is not a JSON AssetContentMap`); }
    return asAssetContentMap({ entries: parsed }, what);
  }
  if (typeof v !== "object" || !Array.isArray(v.entries)) {
    throw new EncodeProblem(`${what} is not an AssetContentMap shape`);
  }
  const entries = v.entries.map((e, k) => {
    if (!e || typeof e !== "object" || typeof e.key !== "string" || typeof e.data !== "string") {
      throw new EncodeProblem(`${what}.entries[${k}] is not a {key,data} pair`);
    }
    return { key: e.key, data: e.data };
  });
  const out = { entries };
  if (v.bundleAssetId !== undefined) out.bundleAssetId = String(v.bundleAssetId);
  return out;
}
function asFont(v, what) {
  if (!v || typeof v !== "object") throw new EncodeProblem(`${what} is not a Font shape`);
  const urlOf = (x) => (x && typeof x === "object" ? String(x.url ?? "") : String(x ?? ""));
  if (v.family !== undefined || v.weight !== undefined) {
    const style = v.style === undefined ? 0 : typeof v.style === "number" ? v.style : v.style === "Italic" ? 1 : 0;
    return { family: String(v.family ?? ""), weight: intNum(v.weight ?? 0, `${what}.weight`), style: intNum(style, `${what}.style`), cachedFaceId: String(v.cachedFaceId ?? "") };
  }
  const style = v.Style === "Italic" ? 1 : v.Style === "Normal" ? 0 : intNum(v.Style ?? 0, `${what}.Style`);
  return {
    family: urlOf(v.Family),
    weight: intNum(v.Weight ?? 0, `${what}.Weight`),
    style,
    cachedFaceId: v.CachedFaceId !== undefined ? urlOf(v.CachedFaceId) : "",
  };
}
function asPhysicalProperties(v, what) {
  if (v === null || v === undefined) return null;
  if (typeof v !== "object") throw new EncodeProblem(`${what} is not PhysicalProperties`);
  const customRaw = v.CustomPhysics !== undefined ? v.CustomPhysics : v.density !== undefined ? true : false;
  const custom = customRaw === true || customRaw === "true";
  if (!custom) return null;
  const g = (lo, hi) => num(pick(v, lo, hi), `${what}.${lo}`);
  const out = {
    density: g("density", "Density"),
    friction: g("friction", "Friction"),
    elasticity: g("elasticity", "Elasticity"),
    frictionWeight: g("frictionWeight", "FrictionWeight"),
    elasticityWeight: g("elasticityWeight", "ElasticityWeight"),
  };
  const aa = pick(v, "acousticAbsorption", "AcousticAbsorption");
  if (aa !== undefined) out.acousticAbsorption = num(aa, `${what}.acousticAbsorption`);
  return out;
}
function asNumberRange(v, what) {
  if (typeof v === "string") {
    const parts = v.trim().split(/\s+/).map(Number);
    if (parts.length !== 2 || parts.some(Number.isNaN)) throw new EncodeProblem(`${what} "${v}" is not "min max"`);
    return { min: parts[0], max: parts[1] };
  }
  return { min: num(pick(v, "min", "Min"), `${what}.min`), max: num(pick(v, "max", "Max"), `${what}.max`) };
}
function asKeypoints(v, arity, what) {
  let flat;
  if (typeof v === "string") flat = v.trim().split(/\s+/).filter(Boolean).map(Number);
  else if (Array.isArray(v) && v.length && typeof v[0] === "number") flat = v.map((n) => num(n, what));
  else if (Array.isArray(v)) {
    return v.map((k, i) => {
      if (arity === 3) return { time: num(pick(k, "time", "Time"), `${what}[${i}].time`), value: num(pick(k, "value", "Value"), `${what}[${i}].value`), envelope: num(pick(k, "envelope", "Envelope"), `${what}[${i}].envelope`) };
      return { time: num(pick(k, "time", "Time"), `${what}[${i}].time`), r: num(pick(k, "r", "R"), `${what}[${i}].r`), g: num(pick(k, "g", "G"), `${what}[${i}].g`), b: num(pick(k, "b", "B"), `${what}[${i}].b`), envelope: num(pick(k, "envelope", "Envelope"), `${what}[${i}].envelope`) };
    });
  } else {
    throw new EncodeProblem(`${what} is not a sequence`);
  }
  if (flat.some(Number.isNaN) || flat.length % arity !== 0) throw new EncodeProblem(`${what} has ${flat.length} numbers, not a multiple of ${arity}`);
  const out = [];
  for (let i = 0; i < flat.length; i += arity) {
    out.push(arity === 3
      ? { time: flat[i], value: flat[i + 1], envelope: flat[i + 2] }
      : { time: flat[i], r: flat[i + 1], g: flat[i + 2], b: flat[i + 3], envelope: flat[i + 4] });
  }
  return out;
}
function asRect(v, what) {
  if (v && v.min && v.max) return { minX: num(pick(v.min, "x", "X"), `${what}.min.x`), minY: num(pick(v.min, "y", "Y"), `${what}.min.y`), maxX: num(pick(v.max, "x", "X"), `${what}.max.x`), maxY: num(pick(v.max, "y", "Y"), `${what}.max.y`) };
  return { minX: num(pick(v, "minX", "MinX"), `${what}.minX`), minY: num(pick(v, "minY", "MinY"), `${what}.minY`), maxX: num(pick(v, "maxX", "MaxX"), `${what}.maxX`), maxY: num(pick(v, "maxY", "MaxY"), `${what}.maxY`) };
}
function asFaceOrAxes(v, key, what) {
  if (typeof v === "number") return intNum(v, what);
  if (v && typeof v === "object") return intNum(pick(v, key, key.toUpperCase()), what);
  return intNum(v, what);
}

// ------------------------------------------------------------- type tables --

// XML tag → binary typeId, only where the mapping is unambiguous.
const XML_TAG_TO_ID = {
  string: 0x01, ProtectedString: 0x01, bool: 0x02, int64: 0x1b,
  float: 0x04, double: 0x05, Vector3: 0x0e, Vector2: 0x0d, Vector3int16: 0x14,
  Color3: 0x0c, Color3f3: 0x0c, Color3uint8: 0x1a, CoordinateFrame: 0x10,
  OptionalCoordinateFrame: 0x1e, UDim: 0x06, UDim2: 0x07, Rect2D: 0x18,
  Ray: 0x08, Faces: 0x09, Axes: 0x0a, NumberRange: 0x17, NumberSequence: 0x15,
  ColorSequence: 0x16, PhysicalProperties: 0x19, Font: 0x20, Ref: 0x13,
  BinaryString: 0x1d,
};

const IDENTITY_CFRAME = { rotationId: 0, rotation: [1, 0, 0, 0, 1, 0, 0, 0, 1], position: { x: 0, y: 0, z: 0 } };

function defaultValue(typeId) {
  switch (typeId) {
    case 0x01: case 0x1c: return "";
    case 0x02: return false;
    case 0x03: case 0x04: case 0x05: case 0x0b: case 0x12: case 0x1b: return 0;
    case 0x06: return { scale: 0, offset: 0 };
    case 0x07: return { x: { scale: 0, offset: 0 }, y: { scale: 0, offset: 0 } };
    case 0x08: return { origin: { x: 0, y: 0, z: 0 }, direction: { x: 0, y: 0, z: 0 } };
    case 0x09: case 0x0a: return 0;
    case 0x0c: case 0x1a: return { r: 0, g: 0, b: 0 };
    case 0x0d: return { x: 0, y: 0 };
    case 0x0e: case 0x14: return { x: 0, y: 0, z: 0 };
    case 0x10: return IDENTITY_CFRAME;
    case 0x13: return -1;
    case 0x15: return [{ time: 0, value: 0, envelope: 0 }];
    case 0x16: return [{ time: 0, r: 0, g: 0, b: 0, envelope: 0 }];
    case 0x17: return { min: 0, max: 0 };
    case 0x18: return { minX: 0, minY: 0, maxX: 0, maxY: 0 };
    case 0x19: return null;
    case 0x1e: return null;
    case 0x1f: return { index: 0, time: 0, random: "0" };
    case 0x20: return { family: "", weight: 0, style: 0, cachedFaceId: "" };
    case 0x1d: return { __bytecode: "" };
    case 0x22: return { type: "none" };
    case 0x23: return { entries: [] };
    default: return undefined;
  }
}

// Enum name → id tables, keyed by PROPERTY name. XML <token> elements
// carry no enum-class name — only the prop name — so named tokens can only
// be resolved where (class-independent) prop name → enum mapping is known.
// Values were extracted empirically from Rojo 7.8.1's reflection DB
// (Phase 3B probes: build a project per name, read the emitted id back) —
// never invented. Numeric tokens (the XML spec's canonical form) never
// consult these tables. Newer material names Rojo 7.8.1 rejects
// (Mudstone, SaltFlat, CeramicTile, SpanishTile, TerracottaTiles) are
// deliberately absent: unknown ids must fail loudly, not be guessed.
const ENUM_TABLES_BY_PROP = {
  Material: {
    Plastic: 256, SmoothPlastic: 272, Neon: 288, Wood: 512, WoodPlanks: 528,
    Marble: 784, Basalt: 788, CrackedLava: 804, Slate: 800, Concrete: 816,
    Limestone: 820, Granite: 832, Pavement: 836, Brick: 848, Pebble: 864,
    Rock: 896, Sandstone: 912, CorrodedMetal: 1040, DiamondPlate: 1056,
    Foil: 1072, Metal: 1088, Grass: 1280, LeafyGrass: 1284, Sand: 1296,
    Fabric: 1312, Snow: 1328, Mud: 1344, Ground: 1360, Asphalt: 1376,
    Salt: 1392, Glacier: 1552, Ice: 1536, Glass: 1568, ForceField: 1584,
    Cardboard: 2304, Carpet: 2305, ClayRoofTiles: 2307, Plaster: 2310,
    Rubber: 2311,
  },
  Shape: { Ball: 0, Block: 1, Cylinder: 2 }, // PartType
  RunContext: { Legacy: 0, Server: 1, Client: 2 },
};

function enumNameToId(propName, name) {
  const t = ENUM_TABLES_BY_PROP[propName];
  return t && Object.prototype.hasOwnProperty.call(t, name) ? t[name] : null;
}

function enumTokenResolvable(propName, v) {
  if (typeof v === "number") return Number.isInteger(v);
  if (typeof v !== "string") return false;
  const t = v.trim();
  if (/^-?\d+$/.test(t)) return true;
  return enumNameToId(propName, t) !== null;
}

function enumValue(propName, v, what) {
  if (typeof v === "number") return intNum(v, what);
  if (typeof v === "string") {
    const t = v.trim();
    if (/^-?\d+$/.test(t)) return intNum(Number(t), what);
    const id = enumNameToId(propName, t);
    if (id !== null) return id;
  }
  throw new EncodeProblem(
    `${what}: enum value ${JSON.stringify(v)} for prop "${propName}" is neither numeric nor a name in the verified tables (Material/Shape/RunContext)`
  );
}

// Resolve one prop record to a binary typeId, or record a problem.
// Returns typeId or null (problem recorded).
function resolveTypeId(rec, propName, problems, path) {
  const fail = (reason) => {
    problems.push({ path, prop: propName, reason });
    return null;
  };
  const v = rec.value;
  if (v && typeof v === "object" && v.__opaque) {
    return fail(`opaque binary value (type 0x${Number(v.binaryType || 0).toString(16)}) was not decoded — re-derive the file from Studio/Rojo instead`);
  }
  if (typeof rec.binaryType === "number") {
    // Binary-sourced record: its exact type id is known. Content (0x22),
    // AssetContentMap (0x23) and Bytecode (0x1d) decode fully since Phase
    // 3B and re-emit faithfully, so no refusal is needed here. (Opaque
    // records never reach this branch — refused above.)
    return rec.binaryType;
  }
  const tag = rec.tag;
  if (tag === "int") {
    // XML <int> is Int32 in practice (the rbx XML Int32 element). The one
    // systematic exception is the BrickColor-typed prop, whose prop name
    // is literally "BrickColor"; Int64 has its own <int64> element.
    return propName === "BrickColor" ? 0x0b : 0x03;
  }
  if (tag === "token" || tag === "Enum") {
    if (enumTokenResolvable(propName, v)) return 0x12;
    return fail(`enum value ${JSON.stringify(v)} for prop "${propName}" cannot be resolved to a numeric id (named enums need a verified Material/Shape/RunContext table entry; numeric tokens always work)`);
  }
  if (NAME_TO_ID[tag] !== undefined) return NAME_TO_ID[tag];
  if (XML_TAG_TO_ID[tag] !== undefined) return XML_TAG_TO_ID[tag];
  return fail(`tag "${tag}" has no faithful binary encoding`);
}

// ------------------------------------------------------------ value encoder --

function encodePropValues(typeId, rawValues, ctx, problems, path, propName) {
  const fail = (reason) => {
    problems.push({ path, prop: propName, reason });
    return null;
  };
  const vals = rawValues;
  try {
    switch (typeId) {
      case 0x01: return Buffer.concat(vals.map((v) => lenString(v ?? "")));
      case 0x02: return Buffer.from(vals.map((v) => (v ? 1 : 0)));
      case 0x03: return encodeInterleavedU32(vals.map((v, i) => intNum(v, `value[${i}]`)), { zigzag: true });
      case 0x04: return encodeInterleavedFloats(vals.map((v, i) => num(v, `value[${i}]`)));
      case 0x05: {
        const parts = vals.map((v, i) => {
          const b = Buffer.alloc(8);
          b.writeDoubleLE(num(v, `value[${i}]`), 0);
          return b;
        });
        return Buffer.concat(parts);
      }
      case 0x06: {
        const vs = vals.map((v, i) => asUDim(v, `value[${i}]`));
        return Buffer.concat([encodeInterleavedFloats(vs.map((v) => v.scale)), encodeInterleavedU32(vs.map((v) => v.offset), { zigzag: true })]);
      }
      case 0x07: {
        const vs = vals.map((v, i) => asUDim2(v, `value[${i}]`));
        return Buffer.concat([
          encodeInterleavedFloats(vs.map((v) => v.x.scale)),
          encodeInterleavedFloats(vs.map((v) => v.y.scale)),
          encodeInterleavedU32(vs.map((v) => v.x.offset), { zigzag: true }),
          encodeInterleavedU32(vs.map((v) => v.y.offset), { zigzag: true }),
        ]);
      }
      case 0x08: {
        const parts = [];
        vals.forEach((v, i) => {
          const o = asVec3(v.origin, `value[${i}].origin`);
          const d = asVec3(v.direction, `value[${i}].direction`);
          parts.push(f32le(o.x), f32le(o.y), f32le(o.z), f32le(d.x), f32le(d.y), f32le(d.z));
        });
        return Buffer.concat(parts);
      }
      case 0x09: return Buffer.from(vals.map((v, i) => asFaceOrAxes(v, "faces", `value[${i}]`)));
      case 0x0a: return Buffer.from(vals.map((v, i) => asFaceOrAxes(v, "axes", `value[${i}]`)));
      case 0x0b: return encodeInterleavedU32(vals.map((v, i) => intNum(v, `value[${i}]`)));
      case 0x0c: {
        const vs = vals.map((v, i) => asColor3(v, `value[${i}]`));
        return Buffer.concat([encodeInterleavedFloats(vs.map((v) => v.r)), encodeInterleavedFloats(vs.map((v) => v.g)), encodeInterleavedFloats(vs.map((v) => v.b))]);
      }
      case 0x0d: {
        const vs = vals.map((v, i) => asVec2(v, `value[${i}]`));
        return Buffer.concat([encodeInterleavedFloats(vs.map((v) => v.x)), encodeInterleavedFloats(vs.map((v) => v.y))]);
      }
      case 0x0e: {
        const vs = vals.map((v, i) => asVec3(v, `value[${i}]`));
        return Buffer.concat([encodeInterleavedFloats(vs.map((v) => v.x)), encodeInterleavedFloats(vs.map((v) => v.y)), encodeInterleavedFloats(vs.map((v) => v.z))]);
      }
      case 0x10: return encodeCFrameArray(vals.map((v, i) => asCFrame(v, `value[${i}]`)));
      case 0x12: return encodeInterleavedU32(vals.map((v, i) => enumValue(propName, v, `value[${i}]`)));
      case 0x13: {
        const refs = vals.map((v, i) => {
          if (v === -1 || v === "-1" || v === null || v === undefined || v === "null") return -1;
          const old = intNum(v, `value[${i}]`);
          const mapped = ctx.refMap.get(old);
          if (mapped === undefined) throw new EncodeProblem(`value[${i}] refers to referent ${old}, which is not in this model (binary has no externals)`);
          return mapped;
        });
        return encodeReferentArray(refs);
      }
      case 0x14: {
        const parts = [];
        vals.forEach((v, i) => {
          const p = asVec3(v, `value[${i}]`);
          for (const k of ["x", "y", "z"]) {
            const b = Buffer.alloc(2);
            b.writeInt16LE(intNum(p[k], `value[${i}].${k}`), 0);
            parts.push(b);
          }
        });
        return Buffer.concat(parts);
      }
      case 0x15: {
        const parts = [];
        vals.forEach((v, i) => {
          const kp = asKeypoints(v, 3, `value[${i}]`);
          parts.push(u32le(kp.length), ...kp.flatMap((k) => [f32le(k.time), f32le(k.value), f32le(k.envelope)]));
        });
        return Buffer.concat(parts);
      }
      case 0x16: {
        const parts = [];
        vals.forEach((v, i) => {
          const kp = asKeypoints(v, 5, `value[${i}]`);
          parts.push(u32le(kp.length), ...kp.flatMap((k) => [f32le(k.time), f32le(k.r), f32le(k.g), f32le(k.b), f32le(k.envelope)]));
        });
        return Buffer.concat(parts);
      }
      case 0x17: {
        const parts = [];
        vals.forEach((v, i) => {
          const r = asNumberRange(v, `value[${i}]`);
          parts.push(f32le(r.min), f32le(r.max));
        });
        return Buffer.concat(parts);
      }
      case 0x18: {
        const vs = vals.map((v, i) => asRect(v, `value[${i}]`));
        return Buffer.concat([
          encodeInterleavedFloats(vs.map((v) => v.minX)),
          encodeInterleavedFloats(vs.map((v) => v.minY)),
          encodeInterleavedFloats(vs.map((v) => v.maxX)),
          encodeInterleavedFloats(vs.map((v) => v.maxY)),
        ]);
      }
      case 0x19: {
        const parts = [];
        vals.forEach((v, i) => {
          const p = asPhysicalProperties(v, `value[${i}]`);
          if (!p) {
            parts.push(Buffer.from([0]));
            return;
          }
          const flags = p.acousticAbsorption !== undefined ? 0x03 : 0x01;
          parts.push(Buffer.from([flags]), f32le(p.density), f32le(p.friction), f32le(p.elasticity), f32le(p.frictionWeight), f32le(p.elasticityWeight));
          if (p.acousticAbsorption !== undefined) parts.push(f32le(p.acousticAbsorption));
        });
        return Buffer.concat(parts);
      }
      case 0x1a: {
        const rs = [], gs = [], bs = [];
        vals.forEach((v, i) => {
          let r, g, b;
          if (typeof v === "number") {
            r = (v >>> 16) & 0xff; g = (v >>> 8) & 0xff; b = v & 0xff;
          } else {
            const c = asColor3(v, `value[${i}]`);
            r = intNum(c.r, `value[${i}].r`); g = intNum(c.g, `value[${i}].g`); b = intNum(c.b, `value[${i}].b`);
          }
          rs.push(r & 0xff); gs.push(g & 0xff); bs.push(b & 0xff);
        });
        return Buffer.concat([Buffer.from(rs), Buffer.from(gs), Buffer.from(bs)]);
      }
      case 0x1b: {
        const recs = vals.map((v, i) => {
          let bi;
          try {
            bi = typeof v === "bigint" ? v : BigInt(typeof v === "number" ? Math.trunc(v) : String(v));
          } catch {
            throw new EncodeProblem(`value[${i}] is not an int64 (${JSON.stringify(v)})`);
          }
          const u = bi >= 0n ? bi * 2n : -bi * 2n - 1n;
          const b = Buffer.alloc(8);
          b.writeBigUInt64BE(u & 0xffffffffffffffffn, 0);
          return b;
        });
        return interleave(recs, 8);
      }
      case 0x1c: {
        const idxs = vals.map((v, i) => {
          const s = String(v ?? "");
          const idx = ctx.sstrIndex.get(s);
          if (idx === undefined) throw new EncodeProblem(`value[${i}] shared string missing from SSTR table (internal)`);
          return idx;
        });
        return encodeInterleavedU32(idxs);
      }
      case 0x1e: {
        const frames = vals.map((v, i) => asOptionalCFrame(v, `value[${i}]`));
        const body = encodeCFrameArray(frames.map((f) => f || IDENTITY_CFRAME));
        const bools = Buffer.from(frames.map((f) => (f ? 1 : 0)));
        return Buffer.concat([Buffer.from([0x10]), body, Buffer.from([0x02]), bools]);
      }
      case 0x1f: {
        const recs = vals.map((v, i) => {
          if (typeof v === "string") {
            // XML form: 32 hex chars = Random(8B) | Time(4B) | Index(4B),
            // components little-endian, Random bit-rotated vs binary.
            const hex = v.trim().toLowerCase();
            if (!/^[0-9a-f]{32}$/.test(hex)) throw new EncodeProblem(`value[${i}] is not a 32-char UniqueId hex string`);
            const xb = Buffer.from(hex, "hex");
            const b = Buffer.alloc(16);
            rotl1Bits(xb.subarray(0, 8)).copy(b, 8); // binary Random bytes
            xb.copy(b, 4, 8, 12); // Time LE
            xb.copy(b, 0, 12, 16); // Index LE
            return b;
          }
          if (!v || typeof v !== "object") throw new EncodeProblem(`value[${i}] is not a UniqueId shape`);
          const b = Buffer.alloc(16);
          b.writeUInt32LE(intNum(v.index ?? 0, `value[${i}].index`) >>> 0, 0);
          b.writeUInt32LE(intNum(v.time ?? 0, `value[${i}].time`) >>> 0, 4);
          let rand;
          try { rand = BigInt(v.random ?? 0); } catch { throw new EncodeProblem(`value[${i}].random is not an int64`); }
          b.writeBigInt64LE(rand, 8);
          return b;
        });
        return interleave(recs, 16);
      }
      case 0x20: {
        const parts = [];
        vals.forEach((v, i) => {
          const f = asFont(v, `value[${i}]`);
          const w = Buffer.alloc(2);
          w.writeUInt16LE(f.weight & 0xffff, 0);
          parts.push(lenString(f.family), w, Buffer.from([f.style & 0xff]), lenString(f.cachedFaceId));
        });
        return Buffer.concat(parts);
      }
      case 0x1d: {
        // Bytecode pass-through (Phase 3B): bytes re-emitted verbatim,
        // never interpreted. Writes no SIGN chunk, so preserved bytecode
        // stays inert (unsigned) exactly as the binary spec prescribes.
        return Buffer.concat(vals.map((v, i) => lenStringBytes(bytecodeBytes(v, `value[${i}]`))));
      }
      case 0x22: {
        const sources = vals.map((v, i) => asContent(v, `value[${i}]`));
        const typeOf = (s) => (s.type === "none" ? 0 : s.type === "uri" ? 1 : 2);
        const remap = (old, i) => {
          const mapped = ctx.refMap.get(old);
          if (mapped === undefined) throw new EncodeProblem(`value[${i}] refers to referent ${old}, which is not in this model (binary has no externals)`);
          return mapped;
        };
        const uris = [], objRefs = [], extRefs = [];
        sources.forEach((s, i) => {
          if (s.type === "uri") uris.push(s.uri);
          else if (s.type === "object") objRefs.push(remap(s.referent, i));
          else if (s.type === "externalObject") extRefs.push(remap(s.referent, i));
        });
        return Buffer.concat([
          encodeInterleavedU32(sources.map(typeOf), { zigzag: true }),
          u32le(uris.length), ...uris.map((u) => lenString(u)),
          u32le(objRefs.length), encodeReferentArray(objRefs),
          u32le(extRefs.length), encodeReferentArray(extRefs),
        ]);
      }
      case 0x23: {
        const parts = [];
        vals.forEach((v, i) => {
          const acm = asAssetContentMap(v, `value[${i}]`);
          const hasBundle = acm.bundleAssetId !== undefined && acm.bundleAssetId !== "" && acm.bundleAssetId !== "0";
          let flags = 0;
          const head = [];
          if (hasBundle) { flags |= 0x01; head.push(lenString(acm.bundleAssetId)); }
          if (acm.entries.length || !hasBundle) {
            // Entries block whenever entries exist; otherwise the
            // canonical empty map is flags=0x02 + zero i64 count (spec).
            flags |= 0x02;
            const cnt = Buffer.alloc(8);
            cnt.writeBigInt64LE(BigInt(acm.entries.length), 0);
            head.push(cnt);
            for (const e of acm.entries) {
              head.push(lenString(e.key), lenStringBytes(decodeBase64Strict(e.data, `value[${i}].entries`)));
            }
          }
          parts.push(Buffer.from([flags]), ...head);
        });
        return Buffer.concat(parts);
      }
      default:
        return fail(`type 0x${typeId.toString(16)} (${TYPE_NAMES[typeId] || "unknown"}) has no encoder`);
    }
  } catch (e) {
    if (e instanceof EncodeProblem) return fail(e.message);
    throw e;
  }
}

function encodeCFrameArray(frames) {
  const parts = [];
  for (const f of frames) {
    if (f.rotationId !== 0) {
      parts.push(Buffer.from([f.rotationId & 0xff]));
    } else {
      parts.push(Buffer.from([0]), ...f.rotation.map(f32le));
    }
  }
  parts.push(encodeInterleavedFloats(frames.map((f) => f.position.x)));
  parts.push(encodeInterleavedFloats(frames.map((f) => f.position.y)));
  parts.push(encodeInterleavedFloats(frames.map((f) => f.position.z)));
  return Buffer.concat(parts);
}

// ------------------------------------------------------------- serializer --

function frameChunk(name, payload, compression) {
  let stored = payload;
  let compLen = 0;
  if (name !== "END" && compression !== "none" && payload.length > 0) {
    let c = null;
    if (compression === "lz4") c = lz4BlockCompress(payload);
    else if (compression === "zstd") {
      c = zstdCompress(payload);
      if (!c) throw new Error(`zstd compression failed for ${name} chunk (is the zstd CLI working?)`);
    }
    if (c && c.length < payload.length) {
      stored = c;
      compLen = c.length;
    }
  }
  const head = Buffer.alloc(16);
  head.write(name.padEnd(4, "\0"), 0, 4, "latin1");
  head.writeUInt32LE(compLen, 4);
  head.writeUInt32LE(payload.length, 8);
  return Buffer.concat([head, stored]);
}

// Serialize a place model to .rbxl/.rbxm bytes.
// options.compression: "lz4" (default) | "zstd" (needs the zstd CLI) | "none".
// Throws BinaryWriteUnsupportedError (listing every problem) or Error.
export function serializePlaceBinary(model, { compression = "lz4", sharedStrings = "string" } = {}) {
  if (!["lz4", "zstd", "none"].includes(compression)) {
    throw new Error(`compression must be "lz4" | "zstd" | "none", got "${compression}"`);
  }
  if (!["string", "shared"].includes(sharedStrings)) {
    throw new Error(`sharedStrings must be "string" | "shared", got "${sharedStrings}"`);
  }
  if (compression === "zstd" && !findZstdBin()) {
    throw new Error(
      "zstd compression requested but no zstd CLI found — install zstd (https://github.com/facebook/zstd) or set SHIPDOCK_ZSTD_BIN, or rebuild with compression lz4/none"
    );
  }
  const roots = model.roots || [];
  const problems = [];

  // Walk order = referent assignment order; also builds the old→new map.
  const ordered = []; // {node, path}
  walkAll(roots, (node, p) => ordered.push({ node, path: p }));
  const refMap = new Map();
  ordered.forEach(({ node }, i) => {
    node.__newRef = i;
    if (typeof node.referent === "number") refMap.set(node.referent, i);
  });
  const cleanup = () => ordered.forEach(({ node }) => delete node.__newRef);
  try {
    // Group by class (first-appearance order), instances in walk order.
    const classes = [];
    const byClass = new Map();
    for (const { node, path } of ordered) {
      if (!byClass.has(node.className)) {
        byClass.set(node.className, { className: node.className, nodes: [] });
        classes.push(byClass.get(node.className));
      }
      byClass.get(node.className).nodes.push({ node, path });
    }
    classes.forEach((c, i) => (c.classId = i));

    // Pass 1: resolve a typeId per (class, prop) + collect SSTR strings.
    const propPlans = new Map(); // `${classId}\0${prop}` -> {typeId, propName, classRec}
    const useShared = sharedStrings === "shared";
    const sstrValues = [];
    const sstrIndex = new Map();
    const addSstr = (s) => {
      if (!sstrIndex.has(s)) {
        sstrIndex.set(s, sstrValues.length);
        sstrValues.push(s);
      }
    };
    // Reuse the parsed file's SSTR order when still valid (fidelity).
    if (useShared && Array.isArray(model.sharedStrings)) model.sharedStrings.forEach(addSstr);

    for (const cls of classes) {
      const propNames = [];
      const seen = new Set();
      for (const { node } of cls.nodes) {
        for (const rec of node.properties.values()) {
          if (!seen.has(rec.name)) {
            seen.add(rec.name);
            propNames.push(rec.name);
          }
        }
      }
      for (const propName of propNames) {
        const key = `${cls.classId}\0${propName}`;
        let typeId = null;
        let bad = false;
        for (const { node, path } of cls.nodes) {
          const rec = node.properties.get(propName);
          if (!rec) continue;
          const t = resolveTypeId(rec, propName, problems, path);
          if (t === null) {
            bad = true;
            continue;
          }
          if (typeId === null) typeId = t;
          else if (t !== typeId) {
            problems.push({ path, prop: propName, reason: `conflicting types across ${cls.className} instances (0x${typeId.toString(16)} vs 0x${t.toString(16)}) — binary stores one type per PROP chunk` });
            bad = true;
          }
          if (t === 0x1c && useShared) addSstr(String(rec.value ?? ""));
        }
        if (bad || typeId === null) continue;
        if (!useShared && typeId === 0x1c) typeId = 0x01; // String normalization (see header)
        if (typeId === 0x1c) addSstr(defaultValue(0x1c));
        propPlans.set(key, { typeId, propName, classRec: cls });
      }
    }
    if (problems.length) throw new BinaryWriteUnsupportedError(problems);

    const ctx = { refMap, sstrIndex };

    // META (only when the source carried metadata)
    const chunks = [];
    const metaEntries = model.meta && typeof model.meta === "object" ? Object.entries(model.meta) : [];
    if (metaEntries.length) {
      const parts = [u32le(metaEntries.length)];
      for (const [k, v] of metaEntries) parts.push(lenString(k), lenString(v));
      chunks.push(frameChunk("META", Buffer.concat(parts), compression));
    }

    // SSTR (only when SharedString props exist)
    if (sstrValues.length) {
      const parts = [u32le(0), u32le(sstrValues.length)];
      for (const s of sstrValues) {
        parts.push(createHash("md5").update(s, "utf8").digest(), lenString(s));
      }
      chunks.push(frameChunk("SSTR", Buffer.concat(parts), compression));
    }

    // INST per class
    for (const cls of classes) {
      const refs = cls.nodes.map(({ node }) => node.__newRef);
      const isService =
        cls.nodes.some(({ node }) => node.serviceInstance) ||
        (SERVICE_CLASSES.has(cls.className) && cls.nodes.some(({ node }) => !node.parent));
      const parts = [u32le(cls.classId), lenString(cls.className), Buffer.from([isService ? 1 : 0]), u32le(cls.nodes.length), encodeReferentArray(refs)];
      if (isService) parts.push(Buffer.alloc(cls.nodes.length, 1));
      chunks.push(frameChunk("INST", Buffer.concat(parts), compression));
    }

    // PROP per (class, prop)
    for (const plan of propPlans.values()) {
      const cls = plan.classRec;
      const values = cls.nodes.map(({ node }) => {
        const rec = node.properties.get(plan.propName);
        return rec ? rec.value : defaultValue(plan.typeId);
      });
      const body = encodePropValues(plan.typeId, values, ctx, problems, cls.nodes[0]?.path || cls.className, plan.propName);
      if (body === null) continue;
      const payload = Buffer.concat([u32le(cls.classId), lenString(plan.propName), Buffer.from([plan.typeId]), body]);
      chunks.push(frameChunk("PROP", payload, compression));
    }
    if (problems.length) throw new BinaryWriteUnsupportedError(problems);

    // PRNT in depth-first POST-order (children before parents, sibling
    // order preserved) — the order Roblox Studio itself writes, which
    // load-time engine side effects depend on (rbx-dom binary spec).
    const postOrder = [];
    const visitPost = (node) => {
      for (const c of node.children) visitPost(c);
      postOrder.push(node);
    };
    for (const r of roots) visitPost(r);
    const prntParts = [Buffer.from([0]), u32le(postOrder.length)];
    prntParts.push(encodeReferentArray(postOrder.map((n) => n.__newRef)));
    prntParts.push(encodeReferentArray(postOrder.map((n) => (n.parent ? n.parent.__newRef : -1))));
    chunks.push(frameChunk("PRNT", Buffer.concat(prntParts), compression));

    chunks.push(frameChunk("END", Buffer.from("</roblox>", "latin1"), "none"));

    const header = Buffer.alloc(32);
    SIGNATURE.copy(header, 0);
    header.writeUInt16LE(0, 14); // version
    header.writeInt32LE(classes.length, 16);
    header.writeInt32LE(ordered.length, 20);
    return Buffer.concat([header, ...chunks]);
  } finally {
    cleanup();
  }
}

