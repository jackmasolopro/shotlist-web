// Built-in Shot Packs (PRD v2.2 §1): our own pose outlines and copy, no third-party photos.
// Joints are in a 3:4 portrait frame, origin top-left. Same data as the iOS prototype plus two.
import { BONES } from './posemath.js';

const P = (o) => Object.fromEntries(Object.entries(o).map(([k, [x, y]]) => [k, { x, y }]));

export const PACKS = [
  { id: 'standing-full', cue: 'cueStanding', title: 'packStanding', tip: 'packStandingTip', joints: P({
    nose: [0.50, 0.17], neck: [0.50, 0.24], leftShoulder: [0.57, 0.25], rightShoulder: [0.43, 0.25],
    leftElbow: [0.61, 0.36], rightElbow: [0.40, 0.37], leftWrist: [0.56, 0.45], rightWrist: [0.39, 0.49],
    root: [0.50, 0.50], leftHip: [0.545, 0.50], rightHip: [0.455, 0.50], leftKnee: [0.56, 0.67], rightKnee: [0.47, 0.68],
    leftAnkle: [0.56, 0.84], rightAnkle: [0.50, 0.85] }) },
  { id: 'half-hair', cue: 'cueHair', title: 'packHair', tip: 'packHairTip', joints: P({
    nose: [0.50, 0.25], neck: [0.50, 0.38], leftShoulder: [0.64, 0.40], rightShoulder: [0.36, 0.40],
    leftElbow: [0.75, 0.22], leftWrist: [0.60, 0.15], rightElbow: [0.33, 0.62], rightWrist: [0.42, 0.75],
    root: [0.50, 0.90], leftHip: [0.58, 0.90], rightHip: [0.42, 0.90] }) },
  { id: 'cafe-seated', cue: 'cueCafe', title: 'packCafe', tip: 'packCafeTip', joints: P({
    nose: [0.48, 0.22], neck: [0.50, 0.30], leftShoulder: [0.58, 0.32], rightShoulder: [0.42, 0.32],
    leftElbow: [0.62, 0.46], rightElbow: [0.38, 0.46], leftWrist: [0.54, 0.52], rightWrist: [0.46, 0.40],
    root: [0.50, 0.60], leftHip: [0.56, 0.60], rightHip: [0.44, 0.60], leftKnee: [0.60, 0.66], rightKnee: [0.42, 0.66],
    leftAnkle: [0.60, 0.85], rightAnkle: [0.40, 0.85] }) },
  { id: 'walk-lookback', cue: 'cueWalk', title: 'packWalk', tip: 'packWalkTip', joints: P({
    nose: [0.46, 0.19], neck: [0.50, 0.25], leftShoulder: [0.43, 0.27], rightShoulder: [0.57, 0.27],
    leftElbow: [0.40, 0.38], rightElbow: [0.60, 0.38], leftWrist: [0.38, 0.48], rightWrist: [0.63, 0.47],
    root: [0.50, 0.52], leftHip: [0.455, 0.52], rightHip: [0.545, 0.52], leftKnee: [0.44, 0.68], rightKnee: [0.57, 0.66],
    leftAnkle: [0.43, 0.86], rightAnkle: [0.60, 0.82] }) },
  { id: 'wall-lean', cue: 'cueWall', title: 'packWall', tip: 'packWallTip', joints: P({
    nose: [0.47, 0.17], neck: [0.49, 0.24], leftShoulder: [0.56, 0.25], rightShoulder: [0.42, 0.25],
    leftElbow: [0.60, 0.36], rightElbow: [0.37, 0.35], leftWrist: [0.57, 0.47], rightWrist: [0.42, 0.46],
    root: [0.50, 0.50], leftHip: [0.545, 0.50], rightHip: [0.455, 0.50], leftKnee: [0.53, 0.67], rightKnee: [0.52, 0.66],
    leftAnkle: [0.57, 0.84], rightAnkle: [0.46, 0.84] }) },
  { id: 'stairs-seated', title: 'packStairs', tip: 'packStairsTip', joints: P({
    nose: [0.50, 0.30], neck: [0.50, 0.37], leftShoulder: [0.57, 0.38], rightShoulder: [0.43, 0.38],
    leftElbow: [0.62, 0.50], rightElbow: [0.38, 0.50], leftWrist: [0.55, 0.60], rightWrist: [0.45, 0.60],
    root: [0.50, 0.62], leftHip: [0.55, 0.62], rightHip: [0.45, 0.62], leftKnee: [0.58, 0.56], rightKnee: [0.42, 0.56],
    leftAnkle: [0.57, 0.80], rightAnkle: [0.43, 0.80] }) },
];

/** Draws joints as an outline. Used for pack cards and the viewfinder overlay. */
export function drawSkeleton(ctx, joints, w, h, { color = '#fff', width = w * 0.03, head = true } = {}) {
  if (!joints) return;
  ctx.save();
  ctx.strokeStyle = color; ctx.lineWidth = width; ctx.lineCap = 'round'; ctx.lineJoin = 'round';
  ctx.beginPath();
  for (const [a, b] of BONES) {
    const pa = joints[a], pb = joints[b];
    if (pa && pb) { ctx.moveTo(pa.x * w, pa.y * h); ctx.lineTo(pb.x * w, pb.y * h); }
  }
  ctx.stroke();
  if (head && joints.nose) {
    const r = w * 0.06;
    ctx.beginPath(); ctx.arc(joints.nose.x * w, joints.nose.y * h, r, 0, Math.PI * 2); ctx.stroke();
  }
  ctx.restore();
}

/** A plain outline card used as the "sample" image for a pack. Returns a canvas. */
export function renderPackCard(pack, width = 600) {
  const c = document.createElement('canvas');
  c.width = width; c.height = Math.round(width / 0.75);
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#1d1d22'; ctx.fillRect(0, 0, c.width, c.height);
  drawSkeleton(ctx, pack.joints, c.width, c.height, { color: '#fff' });
  return c;
}
