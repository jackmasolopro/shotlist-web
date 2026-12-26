// "Find my spot" on-device rules (PRD v3 §7.1, the no-cloud fallback): 1 main plan + 2 alternatives.
// Input: a small grayscale scene photo. Pure and deterministic, unit-tested.

const COLS = [{ x: 1 / 3, side: 'left' }, { x: 1 / 2, side: 'centre' }, { x: 2 / 3, side: 'right' }];
const FRAMINGS = ['full', 'threeQuarter', 'half'];

function stats(gray, w, h, x0, x1, y0, y1) {
  let sum = 0, edge = 0, n = 0;
  for (let y = Math.max(1, y0); y < Math.min(h - 1, y1); y++) {
    for (let x = Math.max(1, x0); x < Math.min(w - 1, x1); x++) {
      const i = y * w + x, v = gray[i];
      sum += v; n++;
      edge += Math.abs(v - gray[i + 1]) + Math.abs(v - gray[i + w]);
    }
  }
  return { mean: n ? sum / n : 0, clutter: n ? edge / n : 0 };
}

const lightScore = (m) => (m < 50 ? 0.1 : m > 225 ? 0.3 : 1 - Math.abs(m - 145) / 145);

/**
 * Returns {low: true} when it can't say anything useful (too dark), else {plans: [main, alt, alt]}.
 * lock: null | 'full' | 'half'. shift: "Show another" offset.
 */
export function findSpot(gray, w, h, { lock = null, shift = 0, rgb = null } = {}) {
  const all = stats(gray, w, h, 0, w, 0, h);
  if (all.mean < 40) return { low: true, reason: 'dark' };
  const sky = stats(gray, w, h, 0, w, 0, Math.round(h * 0.25)).mean;
  // Backlit: a blown-out top over a much darker middle, where the person's face will be.
  const mid = stats(gray, w, h, Math.round(w * 0.2), Math.round(w * 0.8), Math.round(h * 0.35), Math.round(h * 0.8)).mean;
  const backlit = sky > 195 && sky - mid > 75;
  const cols = COLS.map((c) => {
    const x0 = Math.round((c.x - 0.17) * w), x1 = Math.round((c.x + 0.17) * w);
    const body = stats(gray, w, h, x0, x1, Math.round(h * 0.2), Math.round(h * 0.95));
    return { ...c, light: lightScore(body.mean), clutter: body.clutter, mean: body.mean };
  });
  const maxClutter = Math.max(...cols.map((c) => c.clutter), 1);
  const busy = all.clutter > 18;
  const framings = lock === 'full' || lock === 'background' ? (lock === 'full' ? ['full'] : ['full', 'threeQuarter']) : lock === 'half' ? ['half'] : FRAMINGS;
  const cand = [];
  for (const c of cols) {
    for (const f of framings) {
      const clean = 1 - c.clutter / maxClutter;
      // Busy background -> frame tighter; clean background -> show more.
      const fit = f === 'full' ? (busy ? 0.2 : 0.6) : f === 'half' ? (busy ? 0.6 : 0.3) : 0.45;
      const centreBonus = c.side === 'centre' ? 0.05 : 0;
      cand.push({ col: c, framing: f, score: 0.5 * c.light + 0.3 * clean + 0.2 * fit + centreBonus });
    }
  }
  cand.sort((a, b) => b.score - a.score || a.col.x - b.col.x);
  // Main plan = best; alternatives must differ from it and each other, preferring a new spot and a new framing.
  const picked = [cand[0]];
  const rest = cand.slice(1).map((c) => ({ c, adj: c.score - (c.col === cand[0].col ? 0.2 : 0) - (c.framing === cand[0].framing ? 0.12 : 0) }))
    .sort((a, b) => b.adj - a.adj);
  for (const { c } of rest) {
    if (picked.length >= 3 + shift) break;
    if (picked.some((p) => p.col === c.col && p.framing === c.framing)) continue;
    if (picked.length > 1 && picked.slice(1).some((p) => p.col === c.col) && rest.some(({ c: d }) => !picked.some((p) => p.col === d.col))) continue;
    picked.push(c);
  }
  const rot = picked.slice(shift % picked.length).concat(picked.slice(0, shift % picked.length)).slice(0, 3);
  const confidence = Math.max(0, Math.min(1, rot[0].score));
  if (confidence < 0.35) return { low: true, reason: 'unsure' };
  return { plans: rot.map((c) => plan(c, sky, all.mean, lock, backlit)), confidence, tone: toneFor(rgb), backlit };
}

function plan(cand, sky, mean, lock, backlit = false) {
  const c = cand.col, f = cand.framing;
  // Crouching puts more sky behind them; against a bright sky that turns the face into a silhouette.
  const height = f === 'full' ? (sky > mean + 25 && !backlit ? 'crouch' : 'waist') : 'chest';
  // Poses that need something to lean on or sit at only where the background is busy (streets, cafes, walls);
  // in an open place (beach, park, plain backdrop) a lean or a seated pose just looks like floating.
  const open = c.clutter < 12;
  const pose = f === 'half' ? (c.side === 'left' && !open ? 'cafe-seated' : 'half-hair')
    : f === 'threeQuarter' ? (c.side === 'centre' ? 'standing-full' : open ? 'walk-lookback' : 'wall-lean')
    : c.side === 'centre' ? 'standing-full' : 'walk-lookback';
  const poseId = lock === 'lookback' || lock === 'noface' ? 'walk-lookback' : pose;
  const why = c.light > 0.75 ? 'whyLight' : c.clutter < 12 ? 'whyClean' : f === 'half' ? 'whyBusy' : 'whySpace';
  // Where the photographer stands: straight in front of the spot, further back for full body.
  const shootFrom = { x: 0.5 + (c.x - 0.5) * 0.5, y: f === 'full' ? 0.97 : f === 'half' ? 0.82 : 0.9 };
  return { x: c.x, side: c.side, framing: f, height, pose: poseId, why, distance: f === 'full' ? 'far' : f === 'half' ? 'close' : 'mid', shootFrom };
}

/** Tone suggestion from the scene's average colour: keep it natural unless the light already leans warm or cool. */
export function toneFor(rgb) {
  if (!rgb) return 'natural';
  const [r, , b] = rgb;
  return r > b * 1.18 ? 'warm' : b > r * 1.12 ? 'cool' : 'natural';
}

/** What framing a reference photo uses, from its joints (for "borrow composition"). */
export function framingOf(joints) {
  if (!joints) return null;
  if (joints.leftAnkle || joints.rightAnkle) return 'full';
  if (joints.leftKnee || joints.rightKnee) return 'threeQuarter';
  return 'half';
}

/** Picks the most useful frame from a slow pan: sharp and different from what's already chosen. */
export function pickScanFrames(frames, max = 4) {
  // frames: [{sharp, mean, hist:[...]}]; returns indices
  const order = frames.map((f, i) => i).sort((a, b) => frames[b].sharp - frames[a].sharp);
  const out = [];
  for (const i of order) {
    if (out.length >= max) break;
    const near = out.some((j) => frames[j].hist.reduce((s, v, k) => s + Math.abs(v - frames[i].hist[k]), 0) < 0.25);
    if (!near) out.push(i);
  }
  return out.sort((a, b) => a - b);
}

/**
 * "Shoot this exact frame": how far the live view has drifted from the scene the subject framed.
 * a = scene gray, b = live gray (same size). Finds the shift (dx, dy) in pixels with live(x, y) ~ scene(x - dx, y - dy),
 * on mean-removed values so a small exposure change doesn't matter. err = mean abs difference at that shift.
 */
export function frameShift(a, b, w, h, R = 8) {
  let ma = 0, mb = 0;
  for (let i = 0; i < a.length; i++) { ma += a[i]; mb += b[i]; }
  ma /= a.length; mb /= b.length;
  let best = { dx: 0, dy: 0, err: Infinity };
  for (let dy = -R; dy <= R; dy++) {
    for (let dx = -R; dx <= R; dx++) {
      let sum = 0, n = 0;
      for (let y = Math.max(0, dy); y < Math.min(h, h + dy); y += 1) {
        const ya = y - dy;
        for (let x = Math.max(0, dx); x < Math.min(w, w + dx); x += 1) {
          sum += Math.abs((b[y * w + x] - mb) - (a[ya * w + x - dx] - ma)); n++;
        }
      }
      const err = n ? sum / n : Infinity;
      if (err < best.err) best = { dx, dy, err };
    }
  }
  return best;
}
