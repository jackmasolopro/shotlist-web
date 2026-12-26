// Auto-pick (risk 4). Order follows PRD v2.2 §5: pose match, sharpness, eyes open.
// Never scores skin tone, body shape or "attractiveness". Pure module, unit-tested.

/** Variance of the 4-neighbour Laplacian over a grayscale Uint8 buffer. Higher = sharper. */
export function sharpness(gray, w, h) {
  let sum = 0, sum2 = 0, n = 0;
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      const v = 4 * gray[i] - gray[i - 1] - gray[i + 1] - gray[i - w] - gray[i + w];
      sum += v; sum2 += v * v; n++;
    }
  }
  if (!n) return 0;
  const m = sum / n;
  return sum2 / n - m * m;
}

/**
 * PRD v3 §7.3 ranking: locked elements complete -> eyes open -> sharp -> pose match.
 * scores: [{lock: 0|1|null, face: 0..1|null, sharpness, pose: 0..1|null}]. Fills .total; returns indices best first.
 * Never scores skin tone, body shape or looks.
 */
export function rank(scores) {
  if (!scores.length) return [];
  const maxSharp = Math.max(...scores.map((s) => s.sharpness), 1e-6);
  for (const s of scores) {
    s.total = 0.4 * (s.lock ?? 1) + 0.25 * (s.face ?? 0.3) + 0.2 * (s.sharpness / maxSharp) + 0.15 * (s.pose ?? 0.5);
  }
  return scores.map((_, i) => i).sort((a, b) => scores[b].total - scores[a].total || a - b);
}

/** Does a frame contain what the user locked? full = head to both ankles inside; half = face and shoulders. */
export function lockOk(lock, joints) {
  if (!lock) return null;
  if (!joints) return 0;
  const inside = (k) => joints[k] && joints[k].y > 0.01 && joints[k].y < 0.985 && joints[k].x > 0.01 && joints[k].x < 0.99;
  if (lock === 'full') return inside('nose') && inside('leftAnkle') && inside('rightAnkle') ? 1 : 0;
  if (lock === 'half') return inside('nose') && inside('leftShoulder') && inside('rightShoulder') ? 1 : 0;
  return null;
}

/** Gains for a neutral, natural correction: grey-world white balance and exposure, gently clamped. */
export function autoGains(r, g, b, neutral = null) {
  const lum = 0.299 * r + 0.587 * g + 0.114 * b;
  const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
  const exp = clamp(118 / Math.max(lum, 1), 0.85, 1.35);
  // No neutral reference -> leave colour alone (only exposure). With one, nudge it gently towards grey.
  if (!neutral) return [exp, exp, exp];
  const avg = (neutral[0] + neutral[1] + neutral[2]) / 3;
  return neutral.map((c) => clamp(avg / Math.max(c, 1), 0.94, 1.06) * exp);
}
