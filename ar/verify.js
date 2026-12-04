// Second-stage check: reads the unique central code of the tracked card from the camera frame.
import { GRID, RECTS, TEMPLATES } from './markers.js';

function normalize(a) {
  let mean = 0; for (const v of a) mean += v; mean /= a.length;
  let sq = 0; const out = new Float32Array(a.length);
  for (let i = 0; i < a.length; i++) { out[i] = a[i] - mean; sq += out[i] * out[i]; }
  const sd = Math.sqrt(sq / a.length);
  if (sd < 12) return null; // flat area: not a readable code
  const n = Math.sqrt(sq); for (let i = 0; i < out.length; i++) out[i] /= n;
  return out;
}
const REF = TEMPLATES.map(normalize);

/**
 * @param claimed  target index reported by MindAR
 * @param sample   (u,v) => grey value 0..255 or null; u,v are card fractions (0..1, top-left origin)
 * @returns scores (best correlation per card) or null when the code is not readable
 */
export function scoreCode(claimed, sample) {
  const [rx, ry, rw, rh] = RECTS[claimed];
  const scores = [-1, -1, -1, -1];
  const buf = new Float32Array(GRID * GRID);
  const shifts = [-0.03, -0.015, 0, 0.015, 0.03];
  let readable = false;
  for (const s of [0.94, 1, 1.06]) for (const dx of shifts) for (const dy of shifts) {
    let ok = true;
    for (let j = 0; j < GRID && ok; j++) for (let i = 0; i < GRID; i++) {
      const g = sample(rx + dx + rw / 2 + ((i + 0.5) / GRID - 0.5) * rw * s,
                       ry + dy + rh / 2 + ((j + 0.5) / GRID - 0.5) * rh * s);
      if (g === null) { ok = false; break; }
      buf[j * GRID + i] = g;
    }
    if (!ok) continue;
    const v = normalize(buf); if (!v) continue;
    readable = true;
    for (let t = 0; t < 4; t++) {
      let c = 0; for (let k = 0; k < v.length; k++) c += v[k] * REF[t][k];
      if (c > scores[t]) scores[t] = c;
    }
  }
  return readable ? scores : null;
}

export function decide(scores) {
  if (!scores) return -1;
  const order = [0, 1, 2, 3].sort((a, b) => scores[b] - scores[a]);
  return scores[order[0]] >= 0.55 && scores[order[0]] - scores[order[1]] >= 0.12 ? order[0] : -1;
}
