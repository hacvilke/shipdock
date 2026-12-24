// Stage 5: binary parsing reliability — truthful ZSTD capability reporting,
// malformed-file safety (clean errors, no crashes/hangs), and the guarantee
// that a failed build never clobbers the original file.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { parsePlaceFile, buildPlaceFile } from "../src/place/build.js";
import { buildPlaceIndex } from "../src/place/index.js";
import {
  parsePlaceBinary,
  inventoryBinaryPlace,
  isBinaryPlace,
  binaryCapabilities,
  findZstdBuiltin,
  findZstdBin,
  zstdCompressAvailable,
  zstdCompress,
  zstdDecompress,
  ZstdUnsupportedError,
} from "../src/place/binary.js";
import { serializePlaceBinary } from "../src/place/binary-write.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIX = path.join(HERE, "fixtures");
const instanceCount = (model) => buildPlaceIndex(model).counts.instances;
const tmpDir = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shipdock-bin-"));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* gone */ } });
  return dir;
};
const isCleanError = (e) => e instanceof Error && !/outside buffer bounds|ERR_OUT_OF_RANGE/.test(e.message);

test("capabilities: reporting matches this runtime exactly (no aspirational flags)", () => {
  const caps = binaryCapabilities();
  assert.equal(caps.xml, true);
  assert.equal(caps.lz4, true);
  assert.equal(caps.zstd.builtin, findZstdBuiltin());
  assert.equal(caps.zstd.cli, findZstdBin() || null);
  assert.equal(caps.zstd.decode, caps.zstd.builtin || Boolean(caps.zstd.cli));
  assert.equal(caps.zstd.encode, caps.zstd.builtin || Boolean(caps.zstd.cli));
  assert.match(caps.node, /^v\d+/);
  if (caps.zstd.encode) {
    const payload = Buffer.from("hello zstd world ".repeat(100));
    const packed = zstdCompress(payload);
    assert.ok(packed && packed.length > 0, "encoder produced output");
    const back = zstdDecompress(packed, payload.length);
    assert.ok(back && back.equals(payload), "zstd round-trip is lossless");
  }
});

test("zstd binary fixture decodes when an encoder/decoder pair exists", { skip: !zstdCompressAvailable() ? "no zstd encoder on this machine" : false }, () => {
  const model = parsePlaceFile(path.join(FIX, "game.rbxlx"));
  const buf = serializePlaceBinary(model, { compression: "zstd" });
  assert.ok(isBinaryPlace(buf));
  const inv = inventoryBinaryPlace(buf);
  assert.ok(inv.zstdChunks > 0, "fixture really is zstd-framed");
  const back = parsePlaceBinary(buf);
  assert.equal(instanceCount(back), instanceCount(model));
});

test("zstd without any decoder: parsePlaceFile fails honestly with inventory (fresh process)", { skip: !zstdCompressAvailable() ? "no zstd encoder to build the fixture" : false }, (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, "game-zstd.rbxl");
  const model = parsePlaceFile(path.join(FIX, "game.rbxlx"));
  fs.writeFileSync(file, serializePlaceBinary(model, { compression: "zstd" }));
  const child = path.join(dir, "child.mjs");
  const buildUrl = new URL("../src/place/build.js", import.meta.url).href;
  fs.writeFileSync(child, `
    import { parsePlaceFile } from ${JSON.stringify(buildUrl)};
    try {
      parsePlaceFile(${JSON.stringify(file)});
      console.log(JSON.stringify({ ok: true }));
    } catch (e) {
      console.log(JSON.stringify({ ok: false, name: e.name, code: e.code || null, instances: e.inventory ? e.inventory.instanceCount : null, message: e.message }));
    }
  `);
  // SHIPDOCK_ZSTD_BIN points at a missing binary; on Node <22.15 there is no
  // built-in either, so the honest unsupported path must fire.
  const out = execFileSync(process.execPath, [child], {
    encoding: "utf8",
    env: { ...process.env, SHIPDOCK_ZSTD_BIN: "/definitely/missing/zstd" },
  });
  const res = JSON.parse(out.trim().split("\n").at(-1));
  if (findZstdBuiltin()) {
    assert.equal(res.ok, true, "Node ≥22.15 built-in decoder handles it");
  } else {
    assert.equal(res.ok, false);
    assert.equal(res.name, "ZstdUnsupportedError");
    assert.equal(res.code, "ZSTD_UNSUPPORTED");
    assert.ok(res.instances > 0, "header inventory present");
    assert.match(res.message, /22\.15/, "guidance mentions the built-in decoder option");
  }
});

test("malformed inputs fail with clean Errors (no raw RangeErrors, no hangs)", (t) => {
  const dir = tmpDir(t);
  const good = fs.readFileSync(path.join(FIX, "game.rbxl"));

  // Truncated at half length
  const trunc = path.join(dir, "trunc.rbxl");
  fs.writeFileSync(trunc, good.subarray(0, Math.floor(good.length / 2)));
  assert.throws(() => parsePlaceFile(trunc), isCleanError);

  // Header claims are fine but first chunk length is absurd
  const badLen = Buffer.from(good);
  badLen.writeUInt32LE(0xffffffff, 32 + 4);
  assert.throws(() => parsePlaceBinary(badLen), isCleanError);

  // Not a binary at all / empty
  const text = path.join(dir, "text.rbxl");
  fs.writeFileSync(text, "this is not a place file");
  assert.equal(isBinaryPlace(fs.readFileSync(text)), false);
  assert.throws(() => parsePlaceFile(text), (e) => isCleanError(e) && /binary|XML|not a/i.test(e.message));
  const empty = path.join(dir, "empty.rbxl");
  fs.writeFileSync(empty, "");
  assert.throws(() => parsePlaceFile(empty), isCleanError);

  // Truncated XML
  const xml = fs.readFileSync(path.join(FIX, "game.rbxlx"), "utf8");
  const badXml = path.join(dir, "bad.rbxlx");
  fs.writeFileSync(badXml, xml.slice(0, Math.floor(xml.length / 3)));
  assert.throws(() => parsePlaceFile(badXml), isCleanError);
});

test("corruption fuzz-lite: random byte flips either parse or throw clean Errors", () => {
  const good = fs.readFileSync(path.join(FIX, "game.rbxl"));
  let seed = 12345;
  const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  let parsed = 0, threw = 0;
  for (let i = 0; i < 24; i++) {
    const buf = Buffer.from(good);
    const at = 16 + Math.floor(rnd() * (buf.length - 16));
    buf[at] ^= 0xff;
    try {
      parsePlaceBinary(buf);
      parsed++;
    } catch (e) {
      threw++;
      assert.ok(isCleanError(e), `flip @${at}: clean error, got: ${e && e.message}`);
    }
  }
  assert.ok(parsed + threw === 24);
});

test("failed build never clobbers the existing output file", async (t) => {
  const dir = tmpDir(t);
  const out = path.join(dir, "game.rbxl");
  const sentinel = Buffer.from("ORIGINAL PLACE BYTES - DO NOT TOUCH");
  fs.writeFileSync(out, sentinel);
  const model = parsePlaceFile(path.join(FIX, "game.rbxlx"));

  const prevEnv = process.env.SHIPDOCK_ZSTD_BIN;
  process.env.SHIPDOCK_ZSTD_BIN = "/definitely/missing/zstd";
  let report = null, threw = null;
  try {
    report = await buildPlaceFile(model, out, { compression: "zstd" });
  } catch (e) {
    threw = e;
  } finally {
    if (prevEnv === undefined) delete process.env.SHIPDOCK_ZSTD_BIN;
    else process.env.SHIPDOCK_ZSTD_BIN = prevEnv;
  }
  if (findZstdBuiltin()) {
    // Built-in encoder exists: the build legitimately succeeds and replaces.
    assert.equal(report?.ok, true);
    assert.ok(parsePlaceBinary(fs.readFileSync(out)));
  } else {
    assert.ok(threw || report?.ok === false, "zstd build without encoder must fail");
    assert.ok(fs.readFileSync(out).equals(sentinel), "original file untouched");
  }
});

test("successful builds verify by reparse and land atomically (lz4 + none)", async (t) => {
  const dir = tmpDir(t);
  const model = parsePlaceFile(path.join(FIX, "game.rbxlx"));
  const before = instanceCount(model);
  for (const compression of ["lz4", "none"]) {
    const out = path.join(dir, `built-${compression}.rbxl`);
    const { ok, report } = await buildPlaceFile(model, out, { compression });
    assert.equal(ok, true, `${compression}: ${JSON.stringify(report.errors)}`);
    const back = parsePlaceFile(out);
    assert.equal(instanceCount(back), before, `${compression} round-trip preserves instances`);
    const inv = inventoryBinaryPlace(fs.readFileSync(out));
    assert.equal(inv.zstdChunks, 0);
  }
  // XML build path too
  const xmlOut = path.join(dir, "built.rbxlx");
  const res = await buildPlaceFile(model, xmlOut);
  assert.equal(res.ok, true);
  assert.equal(instanceCount(parsePlaceFile(xmlOut)), before);
});

test("ZstdUnsupportedError carries inventory and actionable fixes", () => {
  const inv = { classCount: 9, instanceCount: 42, chunks: [{ name: "INST" }], zstdChunks: 1 };
  const e = new ZstdUnsupportedError(inv);
  assert.equal(e.code, "ZSTD_UNSUPPORTED");
  assert.equal(e.inventory, inv);
  assert.match(e.message, /42 instances/);
  assert.match(e.message, /22\.15/);
  assert.match(e.message, /\.rbxlx/);
});
