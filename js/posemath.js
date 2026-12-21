// Pose alignment math, ported from the iOS prototype (Shotlist/Core/PoseMath.swift).
// Joints: { name: {x, y} } normalized 0..1, origin top-left. Pure module, unit-tested.

export const BONES = [
  ['nose', 'neck'], ['neck', 'leftShoulder'], ['neck', 'rightShoulder'],
  ['leftShoulder', 'leftElbow'], ['leftElbow', 'leftWrist'],
  ['rightShoulder', 'rightElbow'], ['rightElbow', 'rightWrist'],
  ['neck', 'root'], ['root', 'leftHip'], ['root', 'rightHip'],
  ['leftHip', 'leftKnee'], ['leftKnee', 'leftAnkle'],
  ['rightHip', 'rightKnee'], ['rightKnee', 'rightAnkle'],
];

// Hints are for the person holding the phone. One at a time.
export const HINTS = ['findPerson', 'stepBack', 'stepCloser', 'aimLeft', 'aimRight', 'aimUp', 'aimDown', 'matchPose'];

// Maps a point normalized to content (aspect = w/h) into a view showing it with aspect-fill (object-fit: cover).
export function aspectFill(p, contentAspect, viewAspect) {
  if (!(contentAspect > 0) || !(viewAspect > 0)) return p;
  if (contentAspect > viewAspect) {
    const f = viewAspect / contentAspect;
    return { x: (p.x - (1 - f) / 2) / f, y: p.y };
  }
  const f = contentAspect / viewAspect;
  return { x: p.x, y: (p.y - (1 - f) / 2) / f };
}

export function aspectFillJoints(j, contentAspect, viewAspect) {
  if (!j) return j;
  const out = {};
  for (const k in j) out[k] = aspectFill(j[k], contentAspect, viewAspect);
  return out;
}

const centroid = (pts) => {
  const n = Math.max(pts.length, 1);
  return { x: pts.reduce((s, p) => s + p.x, 0) / n, y: pts.reduce((s, p) => s + p.y, 0) / n };
};
const spread = (pts, c) => Math.sqrt(pts.reduce((s, p) => s + (p.x - c.x) ** 2 + (p.y - c.y) ** 2, 0) / Math.max(pts.length, 1));

// Prototype starting values; tune from field logs.
export const TOL = { pos: 0.06, scale: 1.18, shape: 0.3 }; // scale looser than iOS (1.12): web lite model is noisier

function fit(keys, target, live) {
  const t = keys.map((k) => target[k]), l = keys.map((k) => live[k]);
  const tc = centroid(t), lc = centroid(l);
  const ts = spread(t, tc), ls = spread(l, lc);
  const err = keys.map((_, i) => Math.hypot((t[i].x - tc.x) / ts - (l[i].x - lc.x) / ls, (t[i].y - tc.y) / ts - (l[i].y - lc.y) / ls));
  return { tc, lc, ts, ls, err };
}

/**
 * Compares live joints with target joints, both in view space. Returns {score 0..1, hint|null}.
 * Robust to a few badly guessed joints (e.g. hips hidden behind a table): the worst third of joints
 * are dropped before scoring, because the detector still returns guesses for hidden parts.
 */
export function align(target, live) {
  if (!live || !target) return { score: 0, hint: 'findPerson' };
  // root is derived from the hips, so scoring it would count hip errors twice.
  let keys = Object.keys(target).filter((k) => k !== 'root' && k in live).sort();
  if (keys.length < 4) return { score: 0, hint: 'findPerson' };
  let f = fit(keys, target, live);
  if (f.ts <= 0.001 || f.ls <= 0.001) return { score: 0, hint: 'findPerson' };
  const drop = keys.length >= 6 ? Math.floor(keys.length / 3) : 0;
  if (drop) {
    const worst = new Set(keys.map((k, i) => [k, f.err[i]]).sort((a, b) => b[1] - a[1]).slice(0, drop).map((x) => x[0]));
    keys = keys.filter((k) => !worst.has(k));
    f = fit(keys, target, live);
    if (f.ts <= 0.001 || f.ls <= 0.001) return { score: 0, hint: 'findPerson' };
  }
  const { tc, lc, ts, ls } = f;
  const shapeErr = f.err.reduce((a, b) => a + b, 0) / keys.length;
  const dx = lc.x - tc.x, dy = lc.y - tc.y;
  const ratio = ls / ts;

  const posScore = Math.max(0, 1 - Math.hypot(dx, dy) / 0.25);
  const scaleScore = Math.max(0, 1 - Math.abs(Math.log(ratio)) / Math.log(1.6));
  const shapeScore = Math.max(0, 1 - shapeErr / 0.6);
  const score = 0.35 * posScore + 0.3 * scaleScore + 0.35 * shapeScore;

  // PRD v3 §7.2: show only the first unmet item, in this order: distance -> left/right -> pose.
  // (Camera height and level come from the device, so the app slots them in between.)
  const scaleDef = Math.abs(Math.log(ratio)) / Math.log(TOL.scale);
  const posDef = Math.max(Math.abs(dx), Math.abs(dy)) / TOL.pos;
  const shapeDef = (1 - shapeScore) / TOL.shape;
  let hint = null;
  if (scaleDef > 1) hint = ratio > 1 ? 'stepBack' : 'stepCloser';
  else if (posDef > 1) {
    // Subject sits right of target -> pan the phone right to bring them left.
    if (Math.abs(dx) >= Math.abs(dy)) hint = dx > 0 ? 'aimRight' : 'aimLeft';
    else hint = dy > 0 ? 'aimDown' : 'aimUp';
  } else if (shapeDef > 1) hint = 'matchPose';
  return { score, hint };
}

/** Scales joints about (cx, top) so a pose can be shown full body, three-quarter or half body. */
export function frameJoints(joints, scale, anchorY = 0.1) {
  const out = {};
  for (const k in joints) out[k] = { x: 0.5 + (joints[k].x - 0.5) * scale, y: anchorY + (joints[k].y - anchorY) * scale };
  return out;
}

/** Smooths live joints so the overlay and score don't jitter. */
export class JointSmoother {
  constructor(alpha = 0.5, dropAfterMisses = 3) { this.alpha = alpha; this.drop = dropAfterMisses; this.joints = null; this.misses = 0; }
  update(next) {
    if (!next) {
      this.misses++;
      if (this.misses >= this.drop) this.joints = null;
      return this.joints;
    }
    this.misses = 0;
    if (!this.joints) return (this.joints = next);
    const out = {};
    for (const k in next) {
      const o = this.joints[k], p = next[k];
      out[k] = o ? { x: o.x + this.alpha * (p.x - o.x), y: o.y + this.alpha * (p.y - o.y) } : p;
    }
    return (this.joints = out);
  }
}

/** Only switches the shown hint after the new one repeats. null means aligned. */
export class HintStabilizer {
  constructor(framesToSwitch = 2) { this.n = framesToSwitch; this.shown = 'findPerson'; this.candidate = 'findPerson'; this.count = 0; }
  update(hint) {
    if (hint === this.shown) { this.candidate = hint; this.count = 0; return this.shown; }
    if (hint === this.candidate) this.count++; else { this.candidate = hint; this.count = 1; }
    if (this.count >= this.n) { this.shown = hint; this.count = 0; }
    return this.shown;
  }
}

/** MediaPipe Pose (33 landmarks) -> our joint names. Drops low-visibility or off-frame points. */
const MP = { nose: 0, leftShoulder: 11, rightShoulder: 12, leftElbow: 13, rightElbow: 14, leftWrist: 15, rightWrist: 16, leftHip: 23, rightHip: 24, leftKnee: 25, rightKnee: 26, leftAnkle: 27, rightAnkle: 28 };
export function fromMediaPipe(lms, minVis = 0.65) {
  if (!lms || !lms.length) return null;
  const j = {};
  for (const k in MP) {
    const p = lms[MP[k]];
    if (!p || (p.visibility ?? 1) < minVis || p.x < -0.05 || p.x > 1.05 || p.y < -0.05 || p.y > 1.05) continue;
    j[k] = { x: p.x, y: p.y };
  }
  const mid = (a, b) => (j[a] && j[b] ? { x: (j[a].x + j[b].x) / 2, y: (j[a].y + j[b].y) / 2 } : null);
  const neck = mid('leftShoulder', 'rightShoulder'); if (neck) j.neck = neck;
  const root = mid('leftHip', 'rightHip'); if (root) j.root = root;
  return Object.keys(j).length >= 4 ? j : null;
}

const LIMBS = {
  leftArm: ['leftShoulder', 'leftElbow', 'leftWrist'], rightArm: ['rightShoulder', 'rightElbow', 'rightWrist'],
  leftLeg: ['leftHip', 'leftKnee', 'leftAnkle'], rightLeg: ['rightHip', 'rightKnee', 'rightAnkle'],
};
export const LIMB_JOINTS = LIMBS;

/**
 * Which limb differs most in direction between target and live (radians summed over its two segments).
 * Used when the overall position and size are fine but the pose isn't, so the hint can say which arm or leg.
 */
export function worstLimb(target, live) {
  if (!target || !live) return null;
  let best = null, bestErr = 0.35; // ignore differences under ~20 degrees
  for (const [name, [a, b, c]] of Object.entries(LIMBS)) {
    let err = 0, n = 0;
    for (const [p, q] of [[a, b], [b, c]]) {
      if (!target[p] || !target[q] || !live[p] || !live[q]) continue;
      const ta = Math.atan2(target[q].y - target[p].y, target[q].x - target[p].x);
      const la = Math.atan2(live[q].y - live[p].y, live[q].x - live[p].x);
      let d = Math.abs(ta - la); if (d > Math.PI) d = 2 * Math.PI - d;
      err += d; n++;
    }
    if (n && err / n > bestErr) { bestErr = err / n; best = name; }
  }
  return best;
}

/** Shifts all joints horizontally so their centroid sits at x (used to place a pose on a thirds line). */
export function placeAt(joints, x) {
  const pts = Object.values(joints);
  const cx = pts.reduce((s, p) => s + p.x, 0) / pts.length;
  const out = {};
  for (const k in joints) out[k] = { x: joints[k].x + (x - cx), y: joints[k].y };
  return out;
}

/**
 * Hand-off hint (product memory 2026-12-21, Lumi 03/05): stay quiet unless something clearly fails.
 * Only: nobody in frame, or a locked element is being cut off. Half body never talks about feet.
 */
export function handoffHint(lock, live) {
  if (!live) return 'findPerson';
  const y = (k) => live[k]?.y;
  if (lock === 'full') {
    const feet = [y('leftAnkle'), y('rightAnkle')].filter((v) => v != null);
    if (feet.length < 2 || Math.max(...feet) > 0.95) return 'shoesOut';
  }
  if ((lock === 'full' || lock === 'half' || lock === 'background') && y('nose') != null && y('nose') < 0.05) return 'headCut';
  return null;
}

const FRAMING_BODY = { full: { torso: 0.18, shoulders: 0.1, nose: 0.3 }, threeQuarter: { torso: 0.34, shoulders: 0.19, nose: 0.2 }, half: { torso: 0.5, shoulders: 0.28, nose: 0.25 } };
/**
 * Rescales a real pose photo's joints (3:4 view space) so the person has the size a framing needs
 * (full body / knees up / half body), head at the usual height. Uses torso length, else shoulder width.
 */
export function fitToFraming(joints, framing) {
  const f = FRAMING_BODY[framing] || FRAMING_BODY.full;
  const mid = (a, b) => (joints[a] && joints[b] ? { x: (joints[a].x + joints[b].x) / 2, y: (joints[a].y + joints[b].y) / 2 } : null);
  const sh = mid('leftShoulder', 'rightShoulder'), hip = mid('leftHip', 'rightHip');
  let k = null;
  if (sh && hip && hip.y - sh.y > 0.02) k = f.torso / (hip.y - sh.y);
  else if (joints.leftShoulder && joints.rightShoulder) k = f.shoulders / Math.max(0.02, Math.abs(joints.leftShoulder.x - joints.rightShoulder.x));
  if (!k) return joints;
  const top = joints.nose || sh;
  const out = {};
  for (const n in joints) out[n] = { x: 0.5 + (joints[n].x - top.x) * k, y: f.nose + (joints[n].y - top.y) * k };
  // Full body: feet must land inside the frame with some room (shoes are the point), so shrink around the head if needed.
  const feet = ['leftAnkle', 'rightAnkle'].map((n) => out[n]?.y).filter((v) => v != null);
  const low = feet.length ? Math.max(...feet) : null;
  if (framing === 'full' && low != null && low > 0.86) {
    const z = (0.86 - f.nose) / (low - f.nose);
    for (const n in out) out[n] = { x: 0.5 + (out[n].x - 0.5) * z, y: f.nose + (out[n].y - f.nose) * z };
  }
  return out;
}
