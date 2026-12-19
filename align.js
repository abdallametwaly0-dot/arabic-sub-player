// Timing helpers: silence-aware windows + snapping Whisper cue times to real speech (energy VAD).

const FRAME_SEC = 0.02;

function frameRms(a, sr) {
  const hop = Math.round(sr * FRAME_SEC);
  const n = Math.floor(a.length / hop);
  const out = new Float32Array(n);
  for (let f = 0; f < n; f++) {
    let s = 0;
    const o = f * hop;
    for (let i = 0; i < hop; i++) s += a[o + i] * a[o + i];
    out[f] = Math.sqrt(s / hop);
  }
  return out;
}

// End index (samples) for a window starting at `pos`: <= maxSec, cut at the quietest spot in the last lookSec.
export function windowEnd(a, sr, pos, maxSec = 30, lookSec = 6) {
  const total = a.length;
  const hardEnd = pos + Math.round(maxSec * sr);
  if (hardEnd >= total) return total;
  const step = Math.round(sr * 0.05);
  const from = Math.max(pos + Math.round(10 * sr), hardEnd - Math.round(lookSec * sr));
  let best = hardEnd;
  let bestE = Infinity;
  for (let p = from; p + step <= hardEnd; p += step) {
    let s = 0;
    for (let i = 0; i < step; i++) s += a[p + i] * a[p + i];
    if (s <= bestE) { bestE = s; best = p + (step >> 1); } // ties -> later point
  }
  return best;
}

// Speech regions [[startSec, endSec], ...] relative to the start of `a`.
export function speechSegments(a, sr) {
  const r = frameRms(a, sr);
  if (!r.length) return [];
  const sorted = Float32Array.from(r).sort();
  const q = (p) => sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];
  const peak = q(0.95);
  if (peak < 0.003) return [];
  const th = Math.max(0.002, q(0.1) * 3, peak * 0.12);
  const mask = r.map((v) => (v > th ? 1 : 0));
  // fill short gaps (< 0.3 s)
  const gap = Math.round(0.3 / FRAME_SEC);
  let i = 0;
  while (i < mask.length) {
    if (mask[i]) { i++; continue; }
    let j = i;
    while (j < mask.length && !mask[j]) j++;
    if (i > 0 && j < mask.length && j - i < gap) for (let k = i; k < j; k++) mask[k] = 1;
    i = j;
  }
  const segs = [];
  i = 0;
  while (i < mask.length) {
    if (!mask[i]) { i++; continue; }
    let j = i;
    while (j < mask.length && mask[j]) j++;
    if ((j - i) * FRAME_SEC >= 0.1) segs.push([i * FRAME_SEC, j * FRAME_SEC]);
    i = j;
  }
  return segs;
}

// Snap one cue (times relative to the same window as `segs`).
export function snapCue(s, e, segs, dur, minStart = 0) {
  let ns = s;
  let ne = e;
  const inside = (t) => segs.find((g) => g[0] <= t && t <= g[1]);

  const gs = inside(s);
  if (gs) {
    if (s - gs[0] <= 0.5) ns = gs[0];
  } else {
    const next = segs.find((g) => g[0] > s);
    if (next && next[0] < e && next[0] - s <= 4) ns = next[0];
  }

  const ge = inside(e);
  if (ge) {
    if (ge[1] - e <= 1.0) ne = ge[1] + 0.1;
  } else {
    let prev = null;
    for (const g of segs) if (g[1] < e) prev = g;
    if (prev && prev[1] > ns) ne = prev[1] + 0.1;
  }

  ns = Math.max(ns, minStart);
  ne = Math.min(Math.max(ne, ns + 0.5), dur);
  if (ne <= ns) ne = ns + 0.5;
  return [ns, ne];
}
