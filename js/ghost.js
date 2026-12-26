// Real-person pose guide: a cut-out of a real person, scaled and moved so their joints land on the target.
// Used in the plan mock-up, the brief and the viewfinder. No stick figures when a cut-out exists.
import { LIMB_JOINTS } from './posemath.js';

/** Uniform scale + shift that maps the cut-out's joints (normalized to the image) onto target joints (normalized to W x H). */
export function ghostRect(srcJoints, iw, ih, target, W, H) {
  const keys = Object.keys(target).filter((k) => k !== 'root' && srcJoints[k]);
  if (keys.length < 3) return null;
  const box = (pts) => {
    const xs = pts.map((p) => p.x), ys = pts.map((p) => p.y);
    return { x0: Math.min(...xs), x1: Math.max(...xs), y0: Math.min(...ys), y1: Math.max(...ys) };
  };
  const s = box(keys.map((k) => ({ x: srcJoints[k].x * iw, y: srcJoints[k].y * ih })));
  const t = box(keys.map((k) => ({ x: target[k].x * W, y: target[k].y * H })));
  const sh = s.y1 - s.y0, th = t.y1 - t.y0, sw = s.x1 - s.x0, tw = t.x1 - t.x0;
  const k = sh > 1 && th > 1 ? th / sh : tw / Math.max(sw, 1);
  const x = (t.x0 + t.x1) / 2 - ((s.x0 + s.x1) / 2) * k;
  const y = (t.y0 + t.y1) / 2 - ((s.y0 + s.y1) / 2) * k;
  const r = { x, y, w: iw * k, h: ih * k };
  // Full body (the target's ankles are in frame): keep the whole real person inside the frame with a little room,
  // so feet and shoes stay visible. Three-quarter and half framings are meant to be cut, so leave them as fitted.
  const wantsFeet = ['leftAnkle', 'rightAnkle'].some((k) => target[k] && target[k].y <= 0.97);
  const top = Math.max(r.y, H * 0.04), bottom = H * 0.94;
  if (wantsFeet && r.y + r.h > bottom && r.h > 0) {
    const z = (bottom - top) / r.h, cx = r.x + r.w / 2;
    return { x: cx - (r.w * z) / 2, y: top, w: r.w * z, h: r.h * z };
  }
  return r;
}

/**
 * Draws the real-person guide. state: 'guide' (normal), 'match' (pose matched: faint, green edge),
 * limb: name of the limb to pulse (the one that differs most), or null.
 */
export function drawGhost(ctx, g, target, W, H, { state = 'guide', limb = null, now = 0, alpha } = {}) {
  if (!g?.img || !target) return false;
  const r = ghostRect(g.joints, g.img.width, g.img.height, target, W, H);
  if (!r) return false;
  ctx.save();
  if (state === 'match') {
    ctx.globalAlpha = alpha ?? 0.12;
    ctx.shadowColor = 'rgba(80,230,150,.95)'; ctx.shadowBlur = W * 0.02;
  } else {
    ctx.globalAlpha = alpha ?? 0.55;
    ctx.shadowColor = 'rgba(255,255,255,.9)'; ctx.shadowBlur = W * 0.012;
  }
  ctx.drawImage(g.img, r.x, r.y, r.w, r.h);
  ctx.restore();
  if (limb && LIMB_JOINTS[limb]) {
    // A soft pulse on the real person's arm or leg: "this part is different".
    const j = LIMB_JOINTS[limb].map((k) => target[k]).filter(Boolean);
    if (j.length) {
      const p = j[j.length - 1], pulse = 0.5 + 0.5 * Math.sin(now / 180);
      ctx.save();
      ctx.strokeStyle = `rgba(255,92,138,${0.55 + 0.4 * pulse})`;
      ctx.lineWidth = W * 0.012;
      ctx.beginPath(); ctx.arc(p.x * W, p.y * H, W * (0.05 + 0.015 * pulse), 0, Math.PI * 2); ctx.stroke();
      ctx.restore();
    }
  }
  return true;
}

/** Loads an image from a URL or Blob. */
export function loadImg(src) {
  return new Promise((res, rej) => {
    const i = new Image();
    i.onload = () => res(i); i.onerror = rej;
    i.src = src instanceof Blob ? URL.createObjectURL(src) : src;
  });
}
