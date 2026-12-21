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
 * scores: [{pose: 0..1|null, sharpness: number, face: 0..1|null}]
 * Fills .total and returns sorted indices of the 1–3 recommended takes.
 */
export function rank(scores, hasTarget) {
  if (!scores.length) return [];
  const maxSharp = Math.max(...scores.map((s) => s.sharpness), 1e-6);
  for (const s of scores) {
    const sharp = s.sharpness / maxSharp;
    const face = s.face ?? 0.3; // missing face counts against (turned away / blurred)
    s.total = hasTarget ? 0.45 * (s.pose ?? 0) + 0.25 * sharp + 0.3 * face : 0.45 * sharp + 0.55 * face;
  }
  const order = scores.map((_, i) => i).sort((a, b) => scores[b].total - scores[a].total);
  const best = scores[order[0]].total;
  const picks = [order[0]];
  for (const i of order.slice(1)) {
    if (picks.length >= 3 || scores[i].total < best - 0.08) continue;
    // Skip a frame right next to an existing pick: near-duplicate in a short burst.
    if (picks.some((p) => Math.abs(p - i) === 1) && scores[i].total < best - 0.02) continue;
    picks.push(i);
  }
  return picks.sort((a, b) => a - b);
}
