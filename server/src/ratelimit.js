// In-memory sliding-window rate limiter.
// Single-node MVP; for production, swap the Map for Redis with the same API.
const windows = new Map(); // key -> number[] of timestamps (ascending)

// A-11: keys were retained forever (measured ~271B/key; 30k distinct keys
// ≈ 7.8MB and growing). When the map grows past the cap, sweep keys whose
// windows have fully expired.
const MAX_KEYS = 4096;
function sweep(now) {
  const cutoff = now - 60_000;
  for (const [k, arr] of windows) {
    while (arr.length && arr[0] <= cutoff) arr.shift();
    if (!arr.length) windows.delete(k);
  }
}

export function checkRate(key, limitPerMin, now = Date.now()) {
  if (windows.size >= MAX_KEYS) sweep(now);
  const cutoff = now - 60_000;
  let arr = windows.get(key);
  if (!arr) {
    arr = [];
    windows.set(key, arr);
  }
  while (arr.length && arr[0] <= cutoff) arr.shift();
  if (arr.length >= limitPerMin) {
    const retryAfterSec = Math.max(1, Math.ceil((arr[0] + 60_000 - now) / 1000));
    return { allowed: false, remaining: 0, retryAfterSec };
  }
  arr.push(now);
  return { allowed: true, remaining: limitPerMin - arr.length, retryAfterSec: 0 };
}

export function _reset() {
  windows.clear();
}

export function _size() {
  return windows.size;
}
