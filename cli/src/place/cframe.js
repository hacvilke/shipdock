// ShipDock CFrame rotation-id table (binary types 0x10 / 0x1e).
//
// In the binary format a CFrame rotation is either a full 3x3 matrix or a
// single "rotation id" byte naming one of 24 snapped orientations (the
// cube rotations). The id → (x, y, z) Euler degrees table below is from
// the rbx-dom binary spec (dom.rojo.space/binary.html#CFrame); the
// composition order — matrix = Ry · Rx · Rz (applied Z first, then X,
// then Y) — was fitted empirically against Rojo 7.8.1 in Phase 3B: all 24
// matrices built by Rojo from the table's Euler triples snapped back to
// the table's ids. (The transposed reading also fits the 24 because the
// snapped set is closed under it; decoding by table lookup is exact
// either way, and encoding matches matrices against this same table.)
//
// Matrices here are row-major [R00,R01,R02, R10,R11,R12, R20,R21,R22] —
// the order used by both the binary id-0 form and XML <CoordinateFrame>.

export const ROTATION_EULER = {
  0x02: [0, 0, 0],
  0x03: [90, 0, 0],
  0x05: [0, 180, 180],
  0x06: [-90, 0, 0],
  0x07: [0, 180, 90],
  0x09: [0, 90, 90],
  0x0a: [0, 0, 90],
  0x0c: [0, -90, 90],
  0x0d: [-90, -90, 0],
  0x0e: [0, -90, 0],
  0x10: [90, -90, 0],
  0x11: [0, 90, 180],
  0x14: [0, 180, 0],
  0x15: [-90, -180, 0],
  0x17: [0, 0, 180],
  0x18: [90, 180, 0],
  0x19: [0, 0, -90],
  0x1b: [0, -90, -90],
  0x1c: [0, -180, -90],
  0x1e: [0, 90, -90],
  0x1f: [90, 90, 0],
  0x20: [0, 90, 0],
  0x22: [-90, 90, 0],
  0x23: [0, -90, 180],
};

const DEG = Math.PI / 180;

function rotX(a) {
  const c = Math.cos(a), s = Math.sin(a);
  return [1, 0, 0, 0, c, -s, 0, s, c];
}
function rotY(a) {
  const c = Math.cos(a), s = Math.sin(a);
  return [c, 0, s, 0, 1, 0, -s, 0, c];
}
function rotZ(a) {
  const c = Math.cos(a), s = Math.sin(a);
  return [c, -s, 0, s, c, 0, 0, 0, 1];
}
function mul(a, b) {
  const o = new Array(9);
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 3; c++) {
      o[r * 3 + c] = a[r * 3] * b[c] + a[r * 3 + 1] * b[3 + c] + a[r * 3 + 2] * b[6 + c];
    }
  }
  return o;
}

// Snapped table entries are exact -1/0/1; clean up float residue from
// cos(90°) ≈ 6e-17 etc. so XML output stays readable and matches Studio.
function snapValue(v) {
  const r = Math.round(v);
  return Math.abs(v - r) < 1e-4 ? r : v;
}

// Rotation matrix (row-major 9) for a snapped rotation id, or null when
// the id is not one of the 24 defined ids.
export function matrixForRotationId(id) {
  const e = ROTATION_EULER[id];
  if (!e) return null;
  const [x, y, z] = e;
  const m = mul(rotY(y * DEG), mul(rotX(x * DEG), rotZ(z * DEG)));
  return m.map(snapValue);
}

// Precomputed id → matrix (FROZEN copies; callers must not mutate).
const TABLE_MATRICES = new Map(
  Object.keys(ROTATION_EULER).map((k) => [Number(k), matrixForRotationId(Number(k))])
);

export const ROTATION_IDS = [...TABLE_MATRICES.keys()];

export function matricesEqual(a, b, eps = 1e-4) {
  if (!a || !b || a.length !== 9 || b.length !== 9) return false;
  for (let i = 0; i < 9; i++) {
    if (typeof a[i] !== "number" || typeof b[i] !== "number") return false;
    if (Math.abs(a[i] - b[i]) > eps) return false;
  }
  return true;
}

// The snapped id whose matrix matches `rotation` (within eps), or 0 when
// the matrix is not one of the 24 snapped orientations.
export function rotationIdForMatrix(rotation, eps = 1e-4) {
  if (!Array.isArray(rotation) || rotation.length !== 9) return 0;
  for (const [id, m] of TABLE_MATRICES) {
    if (matricesEqual(rotation, m, eps)) return id;
  }
  return 0;
}
