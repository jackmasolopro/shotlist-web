// Shotlist web prototype, following the product memory on main (memory/2026-12-21.md, Lumi 02–07):
// open on the camera, shutter always works; "AI help me shoot" reads the scene (optional slow pan),
// shows 1 main + 2 alternative plans with "stand here" and "shoot from here", lockable must-keeps and
// a reference you can borrow pose / composition / tone from; both people see the plan before hand-off;
// the friend sees only a ready status, at most one hint for a clear failure, and the shutter;
// review shows one pick, other moments and all originals; keep and share are separate.
import { t, setLang, detectLang } from './i18n.js';
import { PACKS, drawSkeleton, renderPackCard } from './packs.js';
import { aspectFillJoints, placeAt, frameJoints, handoffHint, align, worstLimb, fitToFraming } from './posemath.js';
import { drawGhost, loadImg, ghostRect } from './ghost.js';
import { rank, sharpness, lockOk, autoGains } from './ranker.js';
import { computeField } from './metrics.js';
import { findSpot, framingOf, pickScanFrames } from './spot.js';
import * as db from './store.js';
import * as pose from './pose.js';

const $ = (id) => document.getElementById(id);
const VIEW_ASPECT = 3 / 4;
const DETECT_EVERY_MS = 100;
const LEVEL_DEG = 3;
const SCAN_MAX_MS = 8000, SCAN_EVERY_MS = 400;
const AUTO_HOLD_MS = 700, AUTO_SOON_MS = 600, AUTO_TIMEOUT_MS = 8000, AUTO_BURST = 4;
const FRAME_SCALE = { full: 1, threeQuarter: 1.35, half: 1 };
const TONE_WARM = { warm: 10, natural: 0, cool: -10 };
const DEBUG = new URLSearchParams(location.search).has('debug') ? Object.assign(document.createElement('div'), { className: 'debug' }) : null;

const S = {
  settings: { lang: 'auto', test: false, sound: true, burst: 6 },
  facing: 'environment', mirror: false,
  poseLib: {}, ghosts: {}, ghost: null, guide: { state: 'guide', limb: null }, matchLogged: false,
  handoff: null, target: null, outline: true, burstMode: false, stop: false,
  roll: null, rollTs: 0, lum: [], lastDetect: 0, live: null,
  round: null, roundTs: 0,
  stream: null, raf: 0, busy: false, scanning: false,
  model: 'idle', detErr: 0, demo: false, demoTimer: 0, urls: [], review: null, wake: null, audio: null,
  spot: { frames: [], cur: 0, lock: null, shift: 0, res: null, sel: 0 },
  ref: null, // { sample, borrow: { pose, comp, tone } }
  prefs: null, // remembered on this phone only: { lock, tone, bright }
  prefSkip: false, // "Not this time": off for this round only, never written back
};

const ICONS = {
  back: '<path d="M15 5l-7 7 7 7"/>',
  close: '<path d="M6 6l12 12M18 6L6 18"/>',
  gear: '<path d="M4 6h10M18 6h2M4 12h4M12 12h8M4 18h12"/><circle cx="16" cy="6" r="2"/><circle cx="10" cy="12" r="2"/><circle cx="18" cy="18" r="2"/>',
  flip: '<path d="M4 9a8 8 0 0114-3l2 2M20 15a8 8 0 01-14 3l-2-2M18 3v5h-5M6 21v-5h5"/>',
  pin: '<circle cx="12" cy="10" r="3"/><path d="M12 21s-7-6.5-7-11a7 7 0 0114 0c0 4.5-7 11-7 11z"/>',
  findPerson: '<circle cx="12" cy="8" r="3"/><path d="M6 20c0-3.5 2.7-6 6-6s6 2.5 6 6"/><path d="M3 7V3h4M21 7V3h-4M3 17v4h4M21 17v4h-4"/>',
  stepBack: '<path d="M12 4v14M6 12l6 6 6-6"/>',
  stepCloser: '<path d="M12 20V6M6 12l6-6 6 6"/>',
  aimLeft: '<path d="M20 12H6M12 6l-6 6 6 6"/>',
  aimRight: '<path d="M4 12h14M12 6l6 6-6 6"/>',
  aimUp: '<path d="M12 20V6M6 12l6-6 6 6"/>',
  aimDown: '<path d="M12 4v14M6 12l6 6 6-6"/>',
  level: '<path d="M3 12h18M7 8l-4 4 4 4M17 8l4 4-4 4"/>',
  matchPose: '<circle cx="12" cy="5" r="2"/><path d="M5 9l7 2 7-2M12 11v5l-4 5M12 16l4 5"/>',
  aligned: '<path d="M5 12.5l4.5 4.5L19 7"/>',
  reference: '<rect x="4" y="3" width="16" height="18" rx="2"/><path d="M8 15l3-3 2 2 3-4"/>',
  speaker: '<path d="M4 10v4h4l5 4V6L8 10zM16 9a4 4 0 010 6"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  spark: '<path d="M12 3l1.8 4.7L18.5 9.5l-4.7 1.8L12 16l-1.8-4.7L5.5 9.5l4.7-1.8zM19 15l.8 2.2L22 18l-2.2.8L19 21l-.8-2.2L16 18l2.2-.8z"/>',
  person: '<circle cx="12" cy="6" r="3"/><path d="M7 21v-6a5 5 0 0110 0v6"/>',
  camera: '<path d="M4 8h4l2-3h4l2 3h4v11H4z"/><circle cx="12" cy="13" r="3.5"/>',
  shoes: '<path d="M3 16h7l2-3 3 1 6 2v3H3z"/>',
  head: '<circle cx="12" cy="12" r="5"/><path d="M12 3v3"/>',
};
const icon = (n) => `<svg class="ic" viewBox="0 0 24 24" aria-hidden="true">${ICONS[n] || ''}</svg>`;
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function showSheet(id) {
  for (const s of document.querySelectorAll('.sheet')) s.hidden = s.id !== id;
  // Panels (AI plans, the brief) slide over the camera; full sheets (review, gallery, settings) cover it.
  const panel = !!id && $(id).classList.contains('panel');
  document.body.classList.toggle('sheet-open', !!id && !panel);
  document.body.classList.toggle('panel-open', panel);
  $('sceneLayer').hidden = !panel;
  requestAnimationFrame(fitVf);
}

/** With a panel open, shrink and lift the viewfinder so the whole scene stays visible above it. */
function fitVf() {
  const vf = $('vf'), open = document.body.classList.contains('panel-open');
  const panel = open && [...document.querySelectorAll('.sheet.panel')].find((x) => !x.hidden);
  if (!panel) { vf.style.transform = ''; vf.style.setProperty('--inv', 1); return; }
  if (innerWidth >= innerHeight && (innerWidth >= 900 || innerHeight <= 560)) { // wide screen or landscape phone: the panel sits beside the viewfinder
    const r = vf.getBoundingClientRect(), right = innerWidth - panel.offsetWidth - 48;
    const k = Math.min(1, (innerHeight - 40) / vf.offsetHeight);
    vf.style.transform = `translate(${Math.min(0, right - (vf.offsetLeft + vf.offsetWidth * (1 + k) / 2))}px, ${20 - vf.offsetTop}px) scale(${k.toFixed(3)})`;
    vf.style.setProperty('--inv', (1 / k).toFixed(3));
    return;
  }
  const top = (parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--sat')) || 0) + 10;
  const avail = innerHeight - panel.offsetHeight - top - 10;
  const k = Math.min(1, avail / vf.offsetHeight);
  vf.style.transform = `translateY(${top - vf.offsetTop}px) scale(${k.toFixed(3)})`;
  vf.style.setProperty('--inv', (1 / k).toFixed(3));
}
const camVisible = () => !document.body.classList.contains('sheet-open');

function toast(msg, ms = 2600) {
  const el = $('toast');
  el.textContent = msg; el.classList.add('on');
  clearTimeout(toast.h); toast.h = setTimeout(() => el.classList.remove('on'), ms);
}

function applyTexts() {
  for (const el of document.querySelectorAll('[data-i]')) el.textContent = t(el.dataset.i);
  for (const el of document.querySelectorAll('[data-icon]')) el.innerHTML = icon(el.dataset.icon);
}

function revokeUrls(list = S.urls) { for (const u of list) URL.revokeObjectURL(u); list.length = 0; }
const url = (blob, list = S.urls) => { const u = URL.createObjectURL(blob); list.push(u); return u; };
const packThumbs = {};
const packThumb = (p) => (packThumbs[p.id] ??= renderPackCard(p, 160).toDataURL('image/png'));

function toGray(c) {
  const px = c.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, c.width, c.height).data;
  const g = new Uint8Array(c.width * c.height);
  for (let i = 0, j = 0; j < g.length; i += 4, j++) g[j] = (px[i] * 77 + px[i + 1] * 150 + px[i + 2] * 29) >> 8;
  return g;
}

// ---------- first visit: say what it does before the browser asks for the camera ----------
async function firstVisit() {
  try { if (localStorage.getItem('seen1')) return false; } catch { return false; }
  try { if ((await navigator.permissions?.query({ name: 'camera' }))?.state === 'granted') return false; } catch {}
  return true;
}
function showWelcome() {
  $('welcome').hidden = false; $('entry').hidden = true; $('coach').hidden = true;
  db.log('welcome_shown');
  const go = async (demo) => {
    try { localStorage.setItem('seen1', '1'); } catch {}
    $('welcome').hidden = true; $('entry').hidden = false;
    try { $('coach').hidden = !!localStorage.getItem('coach1'); } catch {}
    db.log('welcome_go', { demo });
    if (demo) S.demo = true;
    await startStream();
  };
  $('welCam').onclick = () => go(false);
  $('welDemo').onclick = () => go(true);
}

// ---------- camera ----------
async function startStream() {
  if (S.stream) return true;
  if (S.demo) return startDemo();
  if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) { camMsg(t('camNeedsHttps'), true); return false; }
  camMsg(t('camStarting'));
  try {
    S.stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { facingMode: { ideal: S.facing }, width: { ideal: 4032 }, height: { ideal: 3024 } },
    });
  } catch (e) {
    console.warn(e);
    camMsg(t(e?.name === 'NotFoundError' || e?.name === 'OverconstrainedError' ? 'camNone' : 'camDenied'), true);
    return false;
  }
  const track = S.stream.getVideoTracks()[0];
  try { await track.applyConstraints({ advanced: [{ focusMode: 'continuous' }, { exposureMode: 'continuous' }] }); } catch {}
  // Laptop webcams report no facing mode: treat them like a front camera (mirrored preview, self-pose hints).
  const facing = track.getSettings?.().facingMode;
  S.mirror = facing ? facing === 'user' : !/Android|iPhone|iPad/.test(navigator.userAgent);
  $('vf').classList.toggle('mirror', S.mirror);
  const v = $('video');
  v.srcObject = S.stream;
  await v.play().catch(() => {});
  if (!v.videoWidth) await new Promise((r) => v.addEventListener('loadedmetadata', r, { once: true }));
  camMsg('');
  try { S.wake = await navigator.wakeLock?.request('screen'); } catch {}
  sizeOverlay();
  return true;
}

function stopStream() {
  clearInterval(S.demoTimer);
  S.stream?.getTracks().forEach((tr) => tr.stop());
  S.stream = null;
  $('video').srcObject = null;
  S.wake?.release?.().catch(() => {}); S.wake = null;
}

/** Shows a camera message; with offerDemo, adds a button to try the app on a built-in demo scene. */
function camMsg(m, offerDemo = false) {
  const el = $('camMsg');
  el.hidden = !m;
  el.innerHTML = esc(m) + (offerDemo && HTMLCanvasElement.prototype.captureStream ? `<button id="demoBtn" class="primary">${esc(t('tryDemo'))}</button>` : '');
  $('demoBtn')?.addEventListener('click', () => { S.demo = true; startStream(); });
}

/** No camera (desktop without webcam, blocked in-app browser…): feed a still demo scene as the camera. */
async function startDemo() {
  const img = new Image();
  img.src = 'demo/demo.jpg';
  await img.decode();
  const c = document.createElement('canvas');
  c.width = 720; c.height = 960;
  const ctx = c.getContext('2d');
  let f = 0;
  const draw = () => { // a slow, slight sway so it behaves like a live feed
    const sc = S.handoff?.scene, off = sc ? 70 * Math.max(0, 1 - Math.max(0, performance.now() - sc.t0 - 1500) / 3500) : 0;
    const k = 1 + 0.01 * Math.sin(f / 20), dx = 6 * Math.sin(f++ / 35) - off;
    ctx.fillStyle = '#121216'; ctx.fillRect(0, 0, c.width, c.height);
    ctx.drawImage(img, dx - (k - 1) * 360, -(k - 1) * 480, 720 * k, 960 * k);
    // Demo only: once the phone is handed over, a real person walks into the planned spot, so the whole flow can be tried.
    const dp = S.demoPerson;
    if (dp?.g && S.target) {
      const tIn = Math.max(0, Math.min(1, (performance.now() - dp.t0 - 1200) / 4500)), ease = 1 - Math.pow(1 - tIn, 3);
      const r = ghostRect(dp.g.joints, dp.g.img.width, dp.g.img.height, S.target, 720, 960);
      if (r) ctx.drawImage(dp.g.img, r.x + (1 - ease) * 300 + dx, r.y + Math.sin(f / 9) * 2 * (1 - ease), r.w, r.h);
    }
  };
  draw();
  S.demoTimer = setInterval(draw, 33);
  S.stream = c.captureStream(30);
  S.mirror = false;
  $('vf').classList.remove('mirror');
  const v = $('video');
  v.srcObject = S.stream;
  await v.play().catch(() => {});
  if (!v.videoWidth) await new Promise((r) => v.addEventListener('loadedmetadata', r, { once: true }));
  camMsg('');
  $('demoBadge').hidden = false;
  sizeOverlay();
  db.log('demo_mode', {});
  return true;
}


/** The viewfinder shows exactly the 3:4 photo area, sized to fit the screen (portrait phone or wide laptop). */
function sizeOverlay() {
  const vf = $('vf'), W = innerWidth, H = innerHeight;
  const w = Math.min(W, H * VIEW_ASPECT);
  vf.style.width = w + 'px'; vf.style.height = w / VIEW_ASPECT + 'px';
  const c = $('overlay'), d = devicePixelRatio || 1;
  c.width = Math.round(w * d); c.height = Math.round((w / VIEW_ASPECT) * d);
}

/** Person-only PNG: the sample with everything but the person made transparent. */
async function makeCutout(src, mask) {
  const m = document.createElement('canvas');
  m.width = mask.w; m.height = mask.h;
  const mctx = m.getContext('2d');
  const id = mctx.createImageData(mask.w, mask.h);
  for (let i = 0; i < mask.data.length; i++) id.data[i * 4 + 3] = Math.min(255, Math.max(0, (mask.data[i] - 0.2) * 1.6 * 255));
  mctx.putImageData(id, 0, 0);
  const c = document.createElement('canvas');
  c.width = src.width; c.height = src.height;
  const ctx = c.getContext('2d');
  ctx.filter = 'blur(2px)'; ctx.drawImage(m, 0, 0, c.width, c.height); ctx.filter = 'none';
  ctx.globalCompositeOperation = 'source-in';
  ctx.drawImage(src, 0, 0);
  return new Promise((r) => c.toBlob(r, 'image/png'));
}

/** Draws the centre 3:4 crop of the video into canvas c (optionally scaled to width w). */
function cropFrame(v, c, w) {
  const vw = v.videoWidth, vh = v.videoHeight;
  let sw = vw, sh = vh;
  if (vw / vh > VIEW_ASPECT) sw = Math.round(vh * VIEW_ASPECT); else sh = Math.round(vw / VIEW_ASPECT);
  const ow = w ? Math.min(w, sw) : sw, oh = Math.round(ow / VIEW_ASPECT);
  if (c.width !== ow || c.height !== oh) { c.width = ow; c.height = oh; }
  c.getContext('2d', { willReadFrequently: !!w }).drawImage(v, (vw - sw) >> 1, (vh - sh) >> 1, sw, sh, 0, 0, ow, oh);
  return c;
}

// ---------- rounds (for the field numbers) ----------
function startRound() {
  if (S.round) db.log('round_end', { round: S.round });
  S.round = db.uid(); S.roundTs = Date.now();
  db.log('round_start', { round: S.round, test: S.settings.test, demo: S.demo });
}

async function ensureModel() {
  if (S.model === 'ready' || S.model === 'loading') return;
  S.model = 'loading';
  try { await pose.loadLive(); S.model = 'ready'; }
  catch (e) { console.warn(e); S.model = 'failed'; }
}

const meanRGB = (c) => {
  const d = c.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, c.width, c.height).data;
  let r = 0, g = 0, b = 0, n = 0;
  for (let i = 0; i < d.length; i += 16) { r += d[i]; g += d[i + 1]; b += d[i + 2]; n++; }
  return [r / n, g / n, b / n];
};

function scanFrame() {
  const v = $('video');
  const small = cropFrame(v, document.createElement('canvas'), 60);
  const gray = toGray(small);
  const hist = new Array(8).fill(0);
  for (const x of gray) hist[x >> 5]++;
  return {
    full: cropFrame(v, document.createElement('canvas'), 720).toDataURL('image/jpeg', 0.85),
    gray, w: small.width, h: small.height, rgb: meanRGB(small),
    sharp: sharpness(gray, small.width, small.height), hist: hist.map((x) => x / gray.length),
  };
}

// ---------- AI help me shoot ----------
async function aiShoot() {
  if (S.busy) return;
  if (!S.stream) {
    // No camera (laptop, blocked permission): show what it does on the demo scene instead of doing nothing.
    if (!HTMLCanvasElement.prototype.captureStream) { toast(t('aiNeedsCam')); return; }
    S.demo = true; toast(t('aiDemoInstead'));
    if (!(await startStream())) return;
    await sleep(400);
  }
  unlockAudio(); askMotion();
  flash();
  S.spot = { ...S.spot, frames: [scanFrame()], cur: 0, shift: 0, sel: 0 };
  findLandmarks(S.spot.frames[0]);
  if (S.prefs?.lock && !S.prefSkip && !S.spot.lock) { S.spot.lock = S.prefs.lock; S.spot.fromPref = true; }
  computePlans();
  showSheet('spot');
}

/** Optional slow pan, only when one view isn't enough: up to 8 s, stoppable, keeps sharp and different frames. */
async function scan() {
  showSheet(null);
  S.scanning = true; S.stop = false;
  $('scanBar').hidden = false; $('entry').hidden = true;
  const got = [], t0 = performance.now();
  while (!S.stop && performance.now() - t0 < SCAN_MAX_MS) {
    got.push(scanFrame());
    $('scanText').textContent = t('scanning', { n: got.length, s: Math.ceil((SCAN_MAX_MS - (performance.now() - t0)) / 1000) });
    await sleep(SCAN_EVERY_MS);
  }
  S.scanning = false;
  $('scanBar').hidden = true; $('entry').hidden = !!S.handoff;
  const keep = pickScanFrames(got, 4).map((i) => got[i]);
  // Start on the frame with the most confident plan.
  let best = 0, bestC = -1;
  keep.forEach((f, i) => { const r = findSpot(f.gray, f.w, f.h, { lock: S.spot.lock, rgb: f.rgb }); if ((r.confidence ?? 0) > bestC) { bestC = r.confidence ?? 0; best = i; } });
  S.spot.frames = [...S.spot.frames.slice(0, 1), ...keep];
  S.spot.cur = keep.length ? 1 + best : 0;
  db.log('scan', { round: S.round, frames: got.length, kept: keep.length, stopped: S.stop });
  computePlans();
  showSheet('spot');
}

// ---------- landmarks: "stand left of the boat" instead of "left side of the frame" ----------
const LANDMARKS = new Set(['boat', 'bench', 'chair', 'umbrella', 'potted plant', 'car', 'bicycle', 'motorcycle', 'dining table', 'couch', 'surfboard', 'fire hydrant', 'stop sign', 'traffic light', 'clock', 'vase', 'bus', 'truck', 'parking meter', 'kite', 'bed', 'tv', 'dog', 'horse']);
async function findLandmarks(f) {
  if (f.objs) return;
  try {
    const img = await loadImg(f.full); const c = document.createElement('canvas'); c.width = img.width; c.height = img.height; c.getContext('2d').drawImage(img, 0, 0);
    f.objs = (await pose.detectObjects(c)).filter((o) => LANDMARKS.has(o.label) && o.score >= 0.45 && o.x1 - o.x0 < 0.7 && o.y1 > 0.45 && (o.x1 - o.x0) * (o.y1 - o.y0) > 0.02);
  } catch { f.objs = []; }
  db.log('landmarks', { n: f.objs.length });
  if (S.spot.frames[S.spot.cur] === f && !$('spot').hidden) computePlans();
}
/** Where to stand, in words a person can act on: next to a real thing in the scene when there is one. */
function landmarkFor(p, f) {
  const objs = f?.objs; if (!objs?.length) return null;
  const px = viewX(p.x);
  let best = null;
  for (const o of objs) {
    const a = viewX(o.x0), b = viewX(o.x1), l = Math.min(a, b), r = Math.max(a, b);
    const inside = px >= l && px <= r, d = inside ? 0 : Math.min(Math.abs(px - l), Math.abs(px - r));
    // Only things right next to the spot help; a boat across the frame doesn't tell anyone where to stand.
    if (d < 0.16 && (!best || d < best.d)) best = { o, cx: (l + r) / 2, d, inside };
  }
  if (!best) return null;
  const rel = best.inside ? 'front' : px < best.cx ? 'left' : 'right';
  return { label: best.o.label, rel };
}
const whereText = (p) => (p.lm ? t('lm_' + p.lm.rel, { obj: t('obj_' + p.lm.label.replace(' ', '_')) }) : t('at_' + viewSide(p)));

function computePlans() {
  const sp = S.spot, f = sp.frames[sp.cur];
  let res = findSpot(f.gray, f.w, f.h, { lock: sp.lock, shift: sp.shift, rgb: f.rgb });
  let conflict = '';
  const ref = S.ref;
  if (!res.low && ref) {
    const refFraming = framingOf(ref.sample.joints);
    const lockFr = sp.lock === 'full' ? 'full' : sp.lock === 'half' ? 'half' : null;
    let compOk = ref.borrow.comp && refFraming;
    if (compOk && lockFr && lockFr !== refFraming) { compOk = false; conflict = t('conflictComp', { lock: t('fr_' + lockFr), ref: t('fr_' + refFraming) }); }
    res = { ...res, plans: res.plans.map((p) => ({ ...p,
      framing: compOk ? refFraming : p.framing,
      pose: ref.borrow.pose && ref.sample.joints ? 'ref' : p.pose,
    })) };
    if (ref.borrow.tone) res.tone = ref.tone;
    if (ref.borrow.pose && !ref.sample.joints) conflict = t('conflictNoPerson');
  }
  if (!res.low) res = { ...res, plans: res.plans.map((p) => ({ ...p, lm: landmarkFor(p, f) })) };
  sp.res = res; sp.sel = Math.min(sp.sel || 0, (res.plans?.length || 1) - 1); sp.conflict = conflict;
  db.log('plans_shown', { round: S.round, lock: sp.lock, shift: sp.shift, low: !!res.low, ref: !!ref, frames: sp.frames.length });
  renderPlans();
}

const viewSide = (p) => (S.mirror && p.side !== 'centre' ? (p.side === 'left' ? 'right' : 'left') : p.side);
const viewX = (x) => (S.mirror ? 1 - x : x);
const poseName = (p) => (p.pose === 'ref' ? t('refPose') : t(PACKS.find((q) => q.id === p.pose).title));
const poseThumb = (p) => (p.pose === 'ref' ? $('refMini').src : S.poseLib[p.pose]?.photo || packThumb(PACKS.find((q) => q.id === p.pose)));
const poseCue = (p) => (p.pose === 'ref' ? '' : t(PACKS.find((q) => q.id === p.pose).cue || ''));

/** "See the photo before you take it": the analysed frame + the real person in the planned spot + the suggested tone. Mock-up only. */
const looks = new Map();
async function finishedLook(frameUrl, p, tone) {
  const key = frameUrl.length + ':' + frameUrl.slice(-40) + p.pose + p.x + p.framing + tone + S.mirror + (S.ref?.sample.id || '');
  if (looks.has(key)) return looks.get(key);
  const W = 240, H = 320, c = document.createElement('canvas'); c.width = W; c.height = H;
  const ctx = c.getContext('2d');
  const bg = await loadImg(frameUrl);
  ctx.filter = tone === 'warm' ? 'sepia(.2) saturate(1.12) brightness(1.02)' : tone === 'cool' ? 'saturate(.96) hue-rotate(-6deg) brightness(1.03)' : 'none';
  if (S.mirror) { ctx.translate(W, 0); ctx.scale(-1, 1); }
  ctx.drawImage(bg, 0, 0, W, H);
  if (S.mirror) ctx.setTransform(1, 0, 0, 1, 0, 0);
  const g = await ghostFor(p);
  if (g) drawGhost(ctx, g, targetFor(p, viewX(p.x)), W, H, { alpha: 1 });
  ctx.filter = 'none';
  const u = c.toDataURL('image/jpeg', 0.85);
  looks.set(key, u);
  return u;
}

// ---------- real-person guide ----------
/** Joints (view space) where the guide person should stand for plan p. */
function targetFor(p, x = p.x) {
  let joints;
  if (p.pose === 'ref') joints = aspectFillJoints(S.ref.sample.joints, S.ref.sample.aspect, VIEW_ASPECT);
  else {
    const real = S.poseLib[p.pose];
    joints = real ? fitToFraming(aspectFillJoints(real.joints, real.aspect, VIEW_ASPECT), p.framing)
      : frameJoints(PACKS.find((q) => q.id === p.pose).joints, FRAME_SCALE[p.framing]);
  }
  return placeAt(joints, x);
}

/** The real person for plan p: the reference's cut-out, or the built-in pose photo's cut-out. */
async function ghostFor(p) {
  const key = p.pose === 'ref' ? 'ref:' + S.ref?.sample.id : p.pose;
  if (S.ghosts[key] !== undefined) return S.ghosts[key];
  let g = null;
  try {
    if (p.pose === 'ref') {
      const sm = S.ref?.sample;
      if (sm?.cutout && sm.joints) g = { img: await loadImg(sm.cutout), joints: sm.joints };
    } else if (S.poseLib[p.pose]) {
      const r = S.poseLib[p.pose];
      g = { img: await loadImg(r.cut), joints: r.cutJoints || r.joints };
    }
  } catch (e) { console.warn(e); }
  return (S.ghosts[key] = g);
}

/** Paints the guide person onto a canvas laid over a scene photo (plan mock-up and brief). */
async function paintSceneGhost(canvas, img, p) {
  const ctx = canvas.getContext('2d');
  const W = canvas.width = img.clientWidth * (devicePixelRatio || 1), H = canvas.height = img.clientHeight * (devicePixelRatio || 1);
  ctx.clearRect(0, 0, W, H);
  if (!W || !p) return;
  const g = await ghostFor(p);
  if (g) drawGhost(ctx, g, targetFor(p, viewX(p.x)), W, H, { alpha: 0.85 });
  else drawSkeleton(ctx, targetFor(p, viewX(p.x)), W, H, { color: 'rgba(255,255,255,.8)', width: W * 0.02 });
}
const planTitle = (p) => `${t('at_' + viewSide(p))} · ${t('fr_' + p.framing)} · ${poseName(p)}`;
const planBody = (p) => `${t('ht_' + p.height)} ${t('ds_' + p.distance)} ${t('why')}${t(p.why)}`;

function pinsHTML(p, i, main) {
  const y = p.framing === 'half' ? 45 : 62;
  return `<span class="pin ${main ? '' : 'alt'}" style="left:${viewX(p.x) * 100}%;top:${y}%">${icon('person')}<b>${main ? esc(t('standHere')) : i + 1}</b></span>` +
    (main ? `<span class="pin shoot" style="left:${viewX(p.shootFrom.x) * 100}%;top:${Math.min(p.shootFrom.y, 0.93) * 100}%">${icon('camera')}<b>${esc(t('shootHere'))}</b></span>` : '');
}

function renderPlans() {
  const sp = S.spot, r = sp.res, f = sp.frames[sp.cur];
  $('sceneImg').src = f.full;
  $('sceneImg').classList.toggle('mirror', S.mirror);
  $('scanStrip').innerHTML = sp.frames.length > 1 ? sp.frames.map((x, i) => `<button data-frame="${i}" class="${i === sp.cur ? 'on' : ''}"><img alt="" src="${x.full}"></button>`).join('') : '';
  for (const b of document.querySelectorAll('[data-lock]')) b.classList.toggle('on', b.dataset.lock === sp.lock);
  const ref = S.ref;
  $('refMini').hidden = !ref; if (ref) $('refMini').src = ref.url;
  for (const b of document.querySelectorAll('[data-borrow]')) { b.hidden = !ref; b.classList.toggle('on', !!ref?.borrow[b.dataset.borrow]); }
  $('refRemove').hidden = !ref;
  $('conflict').hidden = !sp.conflict; $('conflict').textContent = sp.conflict;
  const usingPref = !!(sp.fromPref && S.prefs?.lock && sp.lock === S.prefs.lock);
  $('prefLine').hidden = !usingPref;
  if (usingPref) $('prefTxt').textContent = t('prefUsing', { what: t('lk_' + sp.lock) });
  if (r.low) {
    $('pins').innerHTML = ''; $('toneTag').hidden = true; $('toneLine').textContent = ''; $('lightNote').hidden = true;
    $('plans').innerHTML = `<div class="plan main"><div><b>${esc(t(r.reason === 'dark' ? 'darkTitle' : 'justShoot'))}</b><small>${esc(t(r.reason === 'dark' ? 'lowDark' : 'lowUnsure'))}</small></div></div>`;
    $('usePlan').textContent = t('backToCamera');
    return;
  }
  const p0 = r.plans[sp.sel];
  $('pins').innerHTML = pinsHTML(r.plans[sp.sel], sp.sel, true); // alternatives live in the cards; one clear pin on the scene
  // Tone is a mock-up on the scene photo, kept apart from the real viewfinder.
  $('sceneImg').style.filter = r.tone === 'warm' ? 'sepia(.18) saturate(1.1)' : r.tone === 'cool' ? 'hue-rotate(-8deg) saturate(.95) brightness(1.02)' : 'none';
  $('toneTag').hidden = false; $('toneTag').textContent = t('mockTag');
  $('lightNote').hidden = !r.backlit;
  $('toneLine').innerHTML = `<i class="sw ${r.tone}"></i>${esc(t('toneLine', { tone: t('tone_' + r.tone) }))}`;
  $('plans').innerHTML = r.plans.map((p, i) => `
    <button class="plan ${i === sp.sel ? 'main' : ''}" data-plan="${i}" aria-pressed="${i === sp.sel}">
      <img alt="" src="${poseThumb(p)}">
      <span class="pt"><span class="tag ${i ? '' : 'top'}">${i ? esc(t('altPlan', { n: i + 1 })) : esc(t('mainPlan'))}</span>
        <b>${esc(poseName(p))}</b>
        <small>${esc(whereText(p))} · ${esc(t('fr_' + p.framing))}</small>
        <small class="why">${esc(t('why'))}${esc(t(p.why))}</small></span>
    </button>`).join('');
  $('plans').querySelector('.main')?.scrollIntoView({ block: 'nearest', inline: 'center' });
  r.plans.forEach((p, i) => finishedLook(f.full, p, r.tone).then((u) => { const im = $('plans').querySelector(`[data-plan="${i}"] img`); if (u && im && S.spot.res === r) im.src = u; }));
  $('usePlan').textContent = t('seePositions');
  requestAnimationFrame(fitVf);
  requestAnimationFrame(() => paintSceneGhost($('sceneGhost'), $('sceneImg'), p0));
}

function usePlan() {
  const sp = S.spot, r = sp.res;
  if (r.low) return showSheet(null);
  const p = r.plans[sp.sel];
  db.log('plan_used', { round: S.round, idx: sp.sel, framing: p.framing, side: p.side, lock: sp.lock, ref: !!S.ref });
  // Show both people where they go before the phone changes hands.
  $('pins').innerHTML = pinsHTML(p, sp.sel, true);
  const lockTxt = sp.lock ? ' ' + t('keepLine', { what: t('lk_' + sp.lock) }) : '';
  $('briefSubject').textContent = `${t('subjectLine', { where: whereText(p), pose: poseName(p) })}${lockTxt}`;
  $('briefHolder').textContent = `${t('ht_' + p.height)} ${t('ds_' + p.distance)}${S.spot.res?.backlit ? ' ' + t('holderBacklit') : ''}`;
  $('briefPose').src = poseThumb(p);
  $('briefCue').textContent = poseCue(p);
  $('briefCredit').textContent = p.pose !== 'ref' && S.poseLib[p.pose]?.credit ? t('photoBy', { c: S.poseLib[p.pose].credit }) : '';
  S.pending = p;
  showSheet('brief');
  requestAnimationFrame(() => paintSceneGhost($('sceneGhost'), $('sceneImg'), p));
}

// ---------- references ----------
async function openRefs() {
  revokeUrls();
  const list = (await db.all('samples')).sort((a, b) => b.createdAt - a.createdAt);
  $('refGrid').innerHTML = list.map((s) => `
    <div class="card"><button class="pick" data-sample="${esc(s.id)}"><img alt="" src="${url(s.blob)}"></button>
      <button class="del" data-del="${esc(s.id)}" aria-label="${esc(t('delete'))}">×</button></div>`).join('');
  S.refsFrom = $('spot').hidden ? 'camera' : 'spot';
  showSheet('refs');
}

async function importFiles(files) {
  const f = [...files].find((x) => x.type.startsWith('image/'));
  if (!f) return;
  toast(t('reading'));
  const bmp = await createImageBitmap(f);
  const scale = Math.min(1, 1600 / Math.max(bmp.width, bmp.height));
  const c = document.createElement('canvas');
  c.width = Math.round(bmp.width * scale); c.height = Math.round(bmp.height * scale);
  c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
  bmp.close?.();
  let joints = null, cutout = null;
  try {
    const r = await pose.detectWithMask(c);
    joints = r.joints;
    if (r.mask && joints) cutout = await makeCutout(c, r.mask);
  } catch (e) { console.warn(e); }
  const blob = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.9));
  const s = { id: db.uid(), kind: 'import', blob, cutout, joints, aspect: c.width / c.height, rgb: meanRGB(c), createdAt: Date.now() };
  await db.put('samples', s);
  db.log('ref_import', { person: !!joints });
  setRef(s);
}

function setRef(sample) {
  const { toneFor } = S.spotLib;
  // Default: borrow pose and composition; tone only when asked (a reference from elsewhere keeps the real background).
  S.ref = sample ? { sample, url: url(sample.blob), tone: toneFor(sample.rgb), borrow: { pose: !!sample.joints, comp: !!sample.joints, tone: false } } : null;
  if (S.handoff) { showSheet(null); return; }
  if (S.spot.frames.length) { computePlans(); showSheet('spot'); }
  else { showSheet(null); aiShoot(); }
}

// ---------- hand-off ----------
function startHandoff(p) {
  S.handoff = { plan: p, lock: S.spot.lock || (p.framing === 'full' ? 'full' : null), tone: (!S.prefSkip && S.prefs?.tone) || S.spot.res.tone };
  // Must keep the background = shoot this exact frame: the friend only has to bring the phone back to where the subject framed it.
  const sf = S.spot.frames[S.spot.cur];
  S.frameFit = null;
  if (S.handoff.lock === 'background' && sf?.gray) { S.handoff.scene = { gray: sf.gray, w: sf.w, h: sf.h, t0: performance.now() }; $('onion').src = sf.full; }
  $('onion').hidden = !S.handoff.scene;
  db.log('handoff', { round: S.round, lock: S.handoff.lock });
  showSheet(null);
  S.target = targetFor(p); S.matchLogged = false;
  S.ghost = null; S.guide = { state: 'guide', limb: null };
  ghostFor(p).then((g) => { if (S.handoff?.plan === p) { S.ghost = g; drawOverlay(); } });
  $('refImg').src = poseThumb(p);
  $('refCard').hidden = false; $('refCard').classList.remove('big'); $('refCard').setAttribute('aria-label', t('refCardLbl'));
  $('entry').hidden = true; $('hoTools').hidden = false;
  $('handBackTop').hidden = false; $('explainBtn').hidden = !S.settings.test;
  $('ready').hidden = false;
  S.burstMode = false; renderTools();
  S.lum = [];
  S.auto = { armed: false }; S.checks = null; renderAuto();
  if (S.demo) ghostFor(p).then((g) => { if (S.handoff?.plan === p) S.demoPerson = { g, t0: performance.now() }; });
  ensureModel();
  setHint(undefined);
}

// ---------- must-keep checks + auto-shoot (the signature: hand it over, nothing you asked for gets cut) ----------
const mid = (a, b) => (a && b ? { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 } : a || b || null);
function computeChecks(live) {
  const h = S.handoff; if (!h) return null;
  const out = [{ k: 'person', ok: !!live }];
  if (!live) return out;
  if (h.lock !== 'noface') out.push({ k: 'head', ok: live.nose ? live.nose.y > 0.04 : !!(live.leftShoulder && live.leftShoulder.y > 0.06) });
  if (h.lock === 'full') { const f = [live.leftAnkle?.y, live.rightAnkle?.y].filter((v) => v != null); out.push({ k: 'feet', ok: f.length > 0 && Math.max(...f) < 0.96 }); }
  const lr = mid(live.leftHip, live.rightHip) || mid(live.leftShoulder, live.rightShoulder), tr = mid(S.target.leftHip, S.target.rightHip) || mid(S.target.leftShoulder, S.target.rightShoulder);
  if (lr && tr) out.push({ k: 'spot', ok: Math.abs(lr.x - tr.x) < 0.12 });
  out.push({ k: 'pose', ok: S.guide.state === 'match' || (S.alignScore ?? 0) > 0.7 });
  if (h.scene && !h.scene.gaveUp && S.frameFit) out.unshift({ k: 'frame', ok: S.frameFit.ok, hint: S.frameFit.dir });
  return out;
}
function renderChecks() {
  const el = $('checks'), c = S.checks;
  if (!S.handoff || !c) { el.hidden = true; return; }
  el.hidden = false; $('ready').hidden = true; // the checks say it better than "adjusting light"
  const all = c.length > 1 && c.every((x) => x.ok);
  const html = c.map((x) => `<span class="ck ${x.ok ? 'ok' : ''}"><i></i>${esc(t('ck_' + x.k))}${!x.ok && x.hint ? ` · ${esc(t('fd_' + x.hint))}` : ''}</span>`).join('') + (all ? `<b class="ck-all">${esc(t('allSet'))}</b>` : '');
  if (el.dataset.h !== html) { el.dataset.h = html; el.innerHTML = html; el.classList.toggle('all', all); }
}
function renderAuto() {
  const a = S.auto || {};
  $('autoBtn').classList.toggle('on', !!a.armed);
  $('autoBar').hidden = !a.armed;
  if (a.armed) $('autoText').textContent = t(a.state === 'soon' ? 'autoSoon' : 'autoArmed');
  $('autoBar').classList.toggle('soon', a.state === 'soon');
}
function armAuto(on) {
  S.auto = on ? { armed: true, t0: performance.now(), okSince: 0, state: 'wait', seen: 0 } : { armed: false };
  db.log(on ? 'auto_on' : 'auto_off', { round: S.round });
  ringProgress(0);
  renderAuto();
  if (!on) toast(t('autoOffToast'));
}
function ringProgress(x) { $('ring').style.strokeDashoffset = String(100 - 100 * x); }
/** Called every detection tick during hand-off. Auto fires once, then hands control back to the person. */
function stepAuto(now) {
  const a = S.auto; if (!a?.armed || S.busy) return;
  const all = S.checks && S.checks.length > 1 && S.checks.every((x) => x.ok);
  if (S.checks?.[0]?.ok && !a.seen) a.seen = now;
  if (now - (a.seen || a.t0) > AUTO_TIMEOUT_MS + (a.seen ? 0 : 4000) && a.state !== 'soon') { S.auto = { armed: false }; ringProgress(0); renderAuto(); toast(t('autoTimeout')); db.log('auto_timeout', { round: S.round }); return; }
  if (!all) { if (a.state === 'soon') db.log('auto_abort', { round: S.round }); a.okSince = 0; a.state = 'wait'; ringProgress(0); renderAuto(); return; }
  if (!a.okSince) a.okSince = now;
  if (a.state === 'wait' && now - a.okSince >= AUTO_HOLD_MS) { a.state = 'soon'; a.soonAt = now; renderAuto(); }
  if (a.state === 'soon') {
    const x = (now - a.soonAt) / AUTO_SOON_MS; ringProgress(Math.min(1, x));
    if (x >= 1) { S.auto = { armed: false }; renderAuto(); ringProgress(0); db.log('auto_fire', { round: S.round }); capture(AUTO_BURST); }
  }
}

function handBack() {
  if (S.busy) return;
  $('onion').hidden = true; S.frameFit = null;
  S.handoff = null; S.target = null; S.ghost = null; S.demoPerson = null; S.auto = { armed: false }; S.checks = null;
  renderChecks(); renderAuto();
  for (const id of ['refCard', 'handBackTop', 'explainBtn', 'ready', 'hoTools']) $(id).hidden = true;
  $('entry').hidden = false;
  setHint(undefined);
  drawOverlay();
  if (S.spot.frames.length && S.spot.res && !S.spot.res.low) S.prevSpot = { frames: S.spot.frames, cur: S.spot.cur, lock: S.spot.lock, sel: S.spot.sel, fromPref: S.spot.fromPref };
  S.spot = { frames: [], cur: 0, lock: S.spot.fromPref ? null : S.spot.lock, shift: 0, res: null, sel: 0 };
  S.prefSkip = false;
  startRound();
}

function renderTools() {
  $('outlineBtn').classList.toggle('on', S.outline);
  $('burstBtn').classList.toggle('on', S.burstMode);
}

const HINT_ICON = { findPerson: 'findPerson', shoesOut: 'shoes', headCut: 'head', level: 'level' };
function setHint(h) {
  const el = $('hint');
  if (!h) { el.hidden = true; el.dataset.k = ''; return; }
  el.hidden = false;
  if (el.dataset.k !== h) { el.dataset.k = h; el.innerHTML = icon(HINT_ICON[h] || 'findPerson') + `<span>${esc(t('hint_' + h))}</span>`; }
}

/** "Adjusting light" until brightness has settled, then "Ready". Web has no real focus/exposure state. */
function updateReady(now) {
  const c = cropFrame($('video'), S.rd ??= document.createElement('canvas'), 32);
  const g = toGray(c); let m = 0; for (const x of g) m += x; m /= g.length;
  S.lum.push([now, m]); while (S.lum.length && now - S.lum[0][0] > 1000) S.lum.shift();
  const vals = S.lum.map((x) => x[1]);
  const settled = S.lum.length >= 3 && Math.max(...vals) - Math.min(...vals) < 4;
  const k = settled ? 'readyOk' : 'readyAdjusting';
  const el = $('ready');
  if (el.dataset.k !== k) { el.dataset.k = k; el.textContent = t(k); el.classList.toggle('ok', settled); }
}

// Level: roll from gravity (phone upright in portrait). iOS asks permission once, on a tap.
function askMotion() {
  if (askMotion.done) return; askMotion.done = true;
  const on = () => addEventListener('devicemotion', (e) => {
    const g = e.accelerationIncludingGravity; if (!g || g.x == null) return;
    S.roll = Math.abs(g.y) < 4 ? null : Math.atan2(g.x, -g.y) * 180 / Math.PI;
    S.rollTs = performance.now();
  });
  const P = window.DeviceMotionEvent?.requestPermission;
  if (P) P().then((r) => r === 'granted' && on()).catch(() => {}); else on();
}

const FRAME_OK = 0.035, FRAME_GIVEUP_MS = 9000;
function frameFitStep(now) {
  const sc = S.handoff.scene; if (sc.gaveUp) return;
  const g = toGray(cropFrame($('video'), S.fitC ??= document.createElement('canvas'), 60));
  if (g.length !== sc.gray.length) return;
  const m = S.spotLib.frameShift(sc.gray, g, sc.w, sc.h, 8);
  const nx = m.dx / sc.w, ny = m.dy / sc.h, ok = Math.abs(nx) < FRAME_OK && Math.abs(ny) < FRAME_OK;
  // live = scene shifted by (dx, dy): content moved right means the phone points too far left, so move it right.
  let dir = null;
  if (!ok) dir = Math.abs(nx) >= Math.abs(ny) ? ((nx > 0) !== S.mirror ? 'right' : 'left') : ny > 0 ? 'down' : 'up';
  S.frameFit = { ok, dir, err: m.err };
  if (ok) sc.okOnce = true;
  $('onion').classList.toggle('fit', ok);
  // Can't line up (crowd, no room, wrong place): drop the frame check rather than block the shot.
  if (!sc.okOnce && now - sc.t0 > FRAME_GIVEUP_MS) { sc.gaveUp = true; $('onion').hidden = true; toast(t('frameGaveUp')); db.log('frame_gave_up', { round: S.round }); }
}

function loop() {
  const tick = (now) => {
    S.raf = requestAnimationFrame(tick);
    if (S.busy || !S.stream || !camVisible() || !S.handoff) return;
    if (now - S.lastDetect < DETECT_EVERY_MS) return;
    S.lastDetect = now;
    updateReady(now);
    let live = null;
    if (S.model === 'ready') {
      try { live = pose.detectVideo(cropFrame($('video'), S.det ??= document.createElement('canvas'), 480)); S.detErr = 0; }
      catch (e) { console.warn(e); if (++S.detErr >= 5) { S.detErr = 0; pose.useCPU(); S.model = 'idle'; ensureModel(); } }
    }
    // One hint at most, only for a clear failure; quiet otherwise (and quiet while the model loads).
    let hint = S.model === 'ready' ? handoffHint(S.handoff.lock, live) : null;
    if (!hint && S.roll != null && now - S.rollTs < 1000 && Math.abs(S.roll) > LEVEL_DEG) hint = 'level';
    if (hint !== S.lastHint) { S.hintSince = now; S.lastHint = hint; }
    setHint(now - S.hintSince > 400 ? hint : $('hint').dataset.k || null);
    // Real-person guide: fades with a green edge once the pose matches; otherwise pulses the arm or leg that differs.
    if (live && S.target) {
      const a = align(S.target, live);
      S.alignScore = a.score;
      S.guide = a.score > 0.8 && !a.hint ? { state: 'match', limb: null } : { state: 'guide', limb: a.hint === 'matchPose' || a.score > 0.55 ? worstLimb(S.target, live) : null };
      if (S.guide.state === 'match' && !S.matchLogged) { S.matchLogged = true; db.log('pose_match', { round: S.round }); }
    } else { S.guide = { state: 'guide', limb: null }; S.alignScore = 0; }
    if (S.handoff.scene) frameFitStep(now);
    if (S.model === 'ready') { S.checks = computeChecks(live); renderChecks(); stepAuto(now); }
    if (DEBUG) DEBUG.textContent = `hint ${hint ?? '-'} roll ${S.roll?.toFixed(1) ?? '-'} model ${S.model}`;
    drawOverlay();
  };
  cancelAnimationFrame(S.raf);
  S.raf = requestAnimationFrame(tick);
}

function drawOverlay() {
  const c = $('overlay'), ctx = c.getContext('2d');
  ctx.clearRect(0, 0, c.width, c.height);
  if (!S.handoff || !S.outline || !S.target) return;
  const allOk = S.checks && S.checks.length > 1 && S.checks.every((x) => x.ok);
  if (allOk) return; // everything ticked: get out of the way of the real person
  if (S.ghost) drawGhost(ctx, S.ghost, S.target, c.width, c.height, { ...S.guide, now: performance.now() });
  else drawSkeleton(ctx, S.target, c.width, c.height, { color: 'rgba(255,255,255,.75)', width: c.width * 0.028 });
}

// ---------- capture ----------
const nextFrame = (v) => new Promise((r) => {
  if (v.requestVideoFrameCallback) v.requestVideoFrameCallback(() => r()); else setTimeout(r, 40);
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function shutter() {
  unlockAudio();
  if (S.busy && S.burstMode) { S.stop = true; return; }  // second tap stops a burst
  if (S.scanning) return;
  if (S.auto?.armed) { S.auto = { armed: false }; ringProgress(0); renderAuto(); db.log('auto_manual_override', { round: S.round }); }
  return capture(S.handoff && S.burstMode ? S.settings.burst : 1);
}

async function capture(n) {
  if (S.busy || !S.stream) return;
  S.busy = true; S.stop = false;
  const v = $('video');
  db.log('shot', { round: S.round, n, handoff: !!S.handoff });
  const b = { id: db.uid(), round: S.round, cx: S.handoff?.plan ? viewX(S.handoff.plan.x) : 0.5, lock: S.handoff?.lock ?? null, tone: S.handoff?.tone ?? 'natural', handoff: !!S.handoff, createdAt: Date.now(), expected: n, status: 'capturing', picks: [] };
  await db.put('bursts', b);
  const frames = [];
  if (n > 1) { beep(880, 0.12); torchBlink(1); $('shutter').classList.add('stop'); $('vf').classList.add('bursting'); }  // start signal for the subject
  else click();
  for (let i = 0; i < n && !S.stop; i++) {
    if (i) await sleep(220);
    await nextFrame(v);
    const c = cropFrame(v, document.createElement('canvas'));
    frames.push(c); flash();
    // Each frame goes to storage straight away, so an interruption keeps what was taken.
    const blob = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.92));
    if (blob) await db.put('photos', { id: `${b.id}:${i}`, burstId: b.id, idx: i, blob, w: c.width, h: c.height });
  }
  if (n > 1) { beep(1320, 0.1); setTimeout(() => beep(1320, 0.1), 160); torchBlink(2); $('shutter').classList.remove('stop'); $('vf').classList.remove('bursting'); } // end signal
  b.expected = frames.length;
  const saved = await db.countPhotos(b.id);
  db.log('burst_saved', { burst: b.id, expected: frames.length, saved, stopped: S.stop });
  b.status = 'saved'; await db.put('bursts', b);
  if (!S.handoff) { b.status = 'done'; b.picks = [0]; b.order = [0]; await db.put('bursts', b); S.busy = false; updateGalleryThumb(); return; }

  // Waiting state: the middle frame, dimmed, and nothing to tap until the pick is ready.
  revokeUrls();
  const mid = frames[Math.floor(frames.length / 2)];
  if (mid) $('heroImg').src = mid.toDataURL('image/jpeg', 0.7);
  $('review').classList.add('picking');
  showSheet('review');
  $('revNote').textContent = t('picking');
  const scores = [];
  for (const c of frames) {
    const s = document.createElement('canvas');
    s.width = 480; s.height = Math.round(c.height * (480 / c.width));
    s.getContext('2d', { willReadFrequently: true }).drawImage(c, 0, 0, s.width, s.height);
    let joints = null;
    try { joints = await pose.detectImage(s); } catch {}
    scores.push({ lock: lockOk(b.lock === 'full' || b.lock === 'half' ? b.lock : null, joints), face: b.lock === 'noface' ? null : await pose.faceQuality(s), sharpness: sharpness(toGray(s), s.width, s.height), pose: null, small: s });
  }
  const order = rank(scores);
  b.picks = [order[0]]; b.order = order; b.status = 'done';
  b.moments = otherMoments(scores.map((x) => x.small), order);
  b.scores = scores.map(({ small, ...x }) => x);
  await db.put('bursts', b);
  db.log('picks', { round: S.round, burst: b.id, first: order[0] });
  S.busy = false;
  updateGalleryThumb();
  openReview(b.id, true);
}

/** Up to 3 other frames that look different from the pick (a different moment, not a near-duplicate). */
function otherMoments(smalls, order) {
  if (smalls.length < 2) return [];
  const g = smalls.map((s) => toGray(s));
  const diff = (a, b) => { let d = 0; for (let i = 0; i < g[a].length; i += 7) d += Math.abs(g[a][i] - g[b][i]); return d; };
  const out = [order[0]];
  for (const i of order.slice(1)) {
    if (out.length >= 4) break;
    if (out.every((j) => diff(i, j) > 2000)) out.push(i);
  }
  return out.slice(1);
}

function flash() { const f = $('flash'); f.classList.remove('on'); void f.offsetWidth; f.classList.add('on'); }

function unlockAudio() {
  try { S.audio ??= new (window.AudioContext || window.webkitAudioContext)(); S.audio.resume?.(); } catch {}
}
function click() {
  const a = S.audio; if (!a) return;
  try {
    const o = a.createOscillator(), g = a.createGain();
    o.type = 'square'; o.frequency.value = 1800;
    g.gain.setValueAtTime(0.15, a.currentTime); g.gain.exponentialRampToValueAtTime(0.001, a.currentTime + 0.06);
    o.connect(g).connect(a.destination); o.start(); o.stop(a.currentTime + 0.07);
  } catch {}
}

/** Signal for the person in the photo (they can't see the screen): the phone's torch blinks where the browser allows it. */
async function torchBlink(times) {
  const tr = S.stream?.getVideoTracks?.()[0];
  if (!tr || S.demo || !tr.getCapabilities?.().torch) return;
  try {
    for (let i = 0; i < times; i++) {
      await tr.applyConstraints({ advanced: [{ torch: true }] }); await sleep(140);
      await tr.applyConstraints({ advanced: [{ torch: false }] }); if (i < times - 1) await sleep(140);
    }
  } catch {}
}
function beep(freq, dur) {
  const a = S.audio; if (!a || !S.settings.sound) return;
  try {
    const o = a.createOscillator(), g = a.createGain();
    o.frequency.value = freq;
    g.gain.setValueAtTime(0.2, a.currentTime); g.gain.exponentialRampToValueAtTime(0.001, a.currentTime + dur);
    o.connect(g).connect(a.destination); o.start(); o.stop(a.currentTime + dur + 0.02);
  } catch {}
}

// ---------- gallery ----------
async function updateGalleryThumb() {
  const bursts = (await db.all('bursts')).sort((a, b) => b.createdAt - a.createdAt);
  const btn = $('galleryBtn');
  for (const b of bursts) {
    const ph = await db.photosOf(b.id);
    if (!ph.length) continue;
    if (btn.dataset.u) URL.revokeObjectURL(btn.dataset.u);
    btn.dataset.u = URL.createObjectURL((ph[b.picks?.[0] ?? 0] ?? ph[0]).blob);
    btn.style.backgroundImage = `url(${btn.dataset.u})`;
    return;
  }
  btn.style.backgroundImage = '';
}

async function openGallery() {
  revokeUrls();
  const bursts = (await db.all('bursts')).sort((a, b) => b.createdAt - a.createdAt).slice(0, 30);
  const items = [];
  for (const b of bursts) {
    const ph = await db.photosOf(b.id);
    if (!ph.length) continue;
    const cover = ph[b.picks?.[0] ?? 0] ?? ph[0];
    items.push(`<button class="card" data-burst="${esc(b.id)}"><img alt="" src="${url(cover.blob)}">
      <span>${new Date(b.createdAt).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}
      · ${esc(t('photos', { n: ph.length }))}${b.status === 'recovered' ? ' · ' + esc(t('recovered')) : ''}</span></button>`);
  }
  $('recent').innerHTML = items.join('');
  $('galEmpty').hidden = !!items.length;
  showSheet('gallery');
}

// ---------- review ----------
/** Global brightness and colour only (plus neutral auto white balance). Never touches faces or bodies. */
async function fixPhoto(blob, bright = 0, warm = 0, maxW = 0, zoom = null) {
  const bmp = await createImageBitmap(blob);
  const k = maxW ? Math.min(1, maxW / bmp.width) : 1;
  const c = document.createElement('canvas');
  c.width = Math.round(bmp.width * k); c.height = Math.round(bmp.height * k);
  const ctx = c.getContext('2d', { willReadFrequently: true });
  if (zoom) {
    // "Bigger me": crop in on the person. Keep the bottom edge when shoes must stay; never upscale past the original.
    const sw = bmp.width / zoom.z, sh = bmp.height / zoom.z;
    const sx = Math.max(0, Math.min(bmp.width - sw, zoom.cx * bmp.width - sw / 2));
    const sy = zoom.keepFeet ? bmp.height - sh : (bmp.height - sh) * 0.35;
    ctx.drawImage(bmp, sx, sy, sw, sh, 0, 0, c.width, c.height);
  } else ctx.drawImage(bmp, 0, 0, c.width, c.height);
  bmp.close?.();
  const img = ctx.getImageData(0, 0, c.width, c.height), d = img.data;
  // White balance from near-neutral pixels only (sand, walls, clothes), not the whole frame: sky and sea are blue on
  // purpose, and a whole-frame grey-world turns beach sand pink.
  let r = 0, g = 0, b = 0, n = 0, nr = 0, ng = 0, nb = 0, nn = 0;
  for (let i = 0; i < d.length; i += 64) {
    const R0 = d[i], G0 = d[i + 1], B0 = d[i + 2]; r += R0; g += G0; b += B0; n++;
    const mx = Math.max(R0, G0, B0), mn = Math.min(R0, G0, B0);
    if (mx > 60 && mx < 250 && mx - mn < mx * 0.18) { nr += R0; ng += G0; nb += B0; nn++; }
  }
  const [kr, kg, kb] = autoGains(r / n, g / n, b / n, nn > n * 0.04 ? [nr / nn, ng / nn, nb / nn] : null);
  const e = 1 + bright / 100, wr = 1 + warm / 200, wb = 1 - warm / 200;
  const R = kr * e * wr, G = kg * e, B = kb * e * wb;
  for (let i = 0; i < d.length; i += 4) { d[i] = Math.min(255, d[i] * R); d[i + 1] = Math.min(255, d[i + 1] * G); d[i + 2] = Math.min(255, d[i + 2] * B); }
  ctx.putImageData(img, 0, 0);
  return new Promise((res) => c.toBlob(res, 'image/jpeg', 0.92));
}

async function openReview(burstId, fresh = false) {
  revokeUrls();
  const b = await db.get('bursts', burstId);
  const photos = await db.photosOf(burstId);
  const first = b.picks?.[0] ?? 0;
  S.review = { b, photos, first, cur: first, kept: new Set(b.kept || []), fresh, all: false, bigger: !!b.edits?.[first]?.bigger };
  $('review').classList.remove('picking');
  $('biggerBtn').classList.toggle('on', S.review.bigger); $('biggerBtn').textContent = t(S.review.bigger ? 'biggerUndo' : 'bigger');
  $('adjBright').value = b.handoff && S.prefs?.tone && S.prefs.tone === b.tone ? (S.prefs.bright || 0) : 0; $('adjWarm').value = TONE_WARM[b.tone] ?? 0;
  $('revNote').textContent = fresh ? t('nailed') : t('recent');
  const thumbs = (list) => list.filter((i) => photos[i]).map((i) => `<button data-show="${i}" aria-label="${esc(t('photoN', { n: i + 1 }))}"><img alt="" src="${url(photos[i].blob)}"></button>`).join('');
  const moments = (b.moments || []).filter((i) => photos[i]);
  $('moments').innerHTML = thumbs([first, ...moments]);
  $('moments').hidden = $('momentsLabel').hidden = photos.length < 2;
  $('allStrip').innerHTML = thumbs(photos.map((_, i) => i));
  $('allStrip').hidden = true;
  $('allToggle').hidden = photos.length < 2;
  $('allToggle').textContent = t('allOriginals', { n: photos.length });
  // Hand-off: the friend sees this round only, and can only hand back or shoot again. Keep / share are the owner's.
  const ho = !!S.handoff;
  $('hoReview').hidden = !ho; $('hoNote').hidden = !ho;
  for (const id of ['keepBtn', 'shareBtn']) $(id).parentElement.hidden = ho;
  $('useAsRef').parentElement.hidden = ho;
  $('biggerBtn').parentElement.hidden = ho; $('momentBtn').hidden = photos.length < 2;
  $('rememberBtn').hidden = ho; $('rememberBox').hidden = true;
  if (!ho && S.fromFriend === burstId) $('revNote').textContent = t('fromFriend');
  $('nextLook').hidden = ho || !(S.prevSpot && S.fromFriend === burstId);
  const nLooks = S.looks?.includes(burstId) ? S.looks.length : 0;
  $('shareSet').hidden = ho || nLooks < 2; $('shareSet').textContent = t('shareSet', { n: nLooks });
  if (ho) S.lastHoBurst = burstId;
  $('invite').hidden = !ho; if (ho) showInvite();
  showSheet('review');
  await showPhoto(first);
}

async function showPhoto(i) {
  const r = S.review; r.cur = i;
  for (const el of document.querySelectorAll('#moments [data-show], #allStrip [data-show]')) el.classList.toggle('on', +el.dataset.show === i);
  $('heroBadge').hidden = i !== r.first || r.photos.length < 2;
  if (r.cur !== r.first && !r.swapLogged) { db.log('swap', { round: S.round, from: r.first, to: i }); r.swapLogged = true; }
  await renderHero();
  $('keepBtn').textContent = t(r.kept.has(i) ? 'keptDone' : 'keep');
  $('keepBtn').classList.toggle('done', r.kept.has(i));
}

async function renderHero() {
  const r = S.review, i = r.cur;
  const blob = await fixPhoto(r.photos[i].blob, +$('adjBright').value, +$('adjWarm').value, 900, zoomOf(r));
  if (r.cur !== i) return;
  const hero = $('heroImg');
  hero.src = url(blob);
  hero.dataset.fixed = hero.src;
  hero.dataset.orig = url(r.photos[i].blob);
}

const fileName = (i) => `shotlist-${new Date(S.review.b.createdAt).toISOString().slice(0, 19).replace(/[:T]/g, '-')}-${i + 1}.jpg`;
const zoomOf = (r) => (r.bigger ? { z: 1.18, cx: r.b.cx ?? 0.5, keepFeet: r.b.lock === 'full' } : null);
const fullFixed = (i) => fixPhoto(S.review.photos[i].blob, +$('adjBright').value, +$('adjWarm').value, 0, zoomOf(S.review));

/** Keep = stays on this device. Nothing is shared unless the person taps Share. */
async function keep() {
  const r = S.review, i = r.cur;
  if (r.kept.has(i)) return;
  r.kept.add(i);
  r.b.kept = [...r.kept]; r.b.edits = { ...(r.b.edits || {}), [i]: { bright: +$('adjBright').value, warm: +$('adjWarm').value, bigger: !!r.bigger } };
  await db.put('bursts', r.b);
  db.log('kept', { round: S.round, burst: r.b.id, first: r.first, kept: [...r.kept] });
  $('keepBtn').textContent = t('keptDone'); $('keepBtn').classList.add('done');
  toast(t('keptToast'));
}

async function share() {
  const r = S.review, i = r.cur;
  const files = [new File([await fullFixed(i)], fileName(i), { type: 'image/jpeg' })];
  let method = 'download';
  if (navigator.canShare?.({ files })) {
    try { await navigator.share({ files }); method = 'share'; }
    catch (e) { if (e.name === 'AbortError') return; downloadFiles(files); toast(t('shareFallback')); }
  } else downloadFiles(files);
  db.log('shared', { round: S.round, burst: r.b.id, idx: i, method });
}

// The friend who just took the photos has seen the whole thing work: the best moment to offer it to them.
// A QR they can scan with their own phone. Nothing is added to the photos.
async function showInvite() {
  if (!$('inviteQr').src) {
    try {
      const { default: qrcode } = await import('../vendor/qrcode-1.4.4/qrcode.mjs');
      const q = qrcode(0, 'M'); q.addData(location.origin + location.pathname); q.make();
      $('inviteQr').src = q.createDataURL(4, 2);
    } catch { $('invite').hidden = true; return; }
  }
  db.log('invite_shown', { round: S.round });
}

/** One tap: the chosen photo of every look shot here, in order, as one carousel post. */
async function shareSet() {
  const files = [];
  for (const [k, id] of (S.looks || []).entries()) {
    const live = S.review?.b.id === id;
    const b = live ? S.review.b : await db.get('bursts', id); if (!b) continue;
    const photos = live ? S.review.photos : await db.photosOf(id);
    const i = live ? S.review.cur : (b.kept?.[0] ?? b.picks?.[0] ?? 0); if (!photos[i]) continue;
    const ed = live ? { bright: +$('adjBright').value, warm: +$('adjWarm').value, bigger: !!S.review.bigger } : (b.edits?.[i] || { bright: 0, warm: TONE_WARM[b.tone] ?? 0, bigger: false });
    const zoom = ed.bigger ? { z: 1.18, cx: b.cx ?? 0.5, keepFeet: b.lock === 'full' } : null;
    files.push(new File([await fixPhoto(photos[i].blob, ed.bright, ed.warm, 0, zoom)], `shotlist-look-${k + 1}.jpg`, { type: 'image/jpeg' }));
  }
  if (!files.length) return;
  let method = 'download';
  if (navigator.canShare?.({ files })) {
    try { await navigator.share({ files }); method = 'share'; }
    catch (e) { if (e.name === 'AbortError') return; downloadFiles(files); toast(t('shareFallback')); }
  } else downloadFiles(files);
  db.log('shared_set', { round: S.round, n: files.length, method });
}

async function useAsRef() {
  const r = S.review;
  const f = new File([r.photos[r.cur].blob], fileName(r.cur), { type: 'image/jpeg' });
  showSheet(null);
  if (S.handoff) handBack();
  await importFiles([f]);
}

// ---------- remember how this was shot (owner only, this phone only) ----------
function openRemember() {
  const b = S.review.b;
  const lock = b.lock === 'full' || b.lock === 'half' || b.lock === 'noface' || b.lock === 'background' ? b.lock : null;
  $('remLockRow').hidden = !lock; $('remLock').checked = !!lock;
  if (lock) $('remLockTxt').textContent = t('remLock', { what: t('lk_' + lock) });
  $('remToneTxt').textContent = t('remTone', { tone: t('tone_' + (b.tone || 'natural')) });
  $('remTone').checked = false;
  $('rememberBox').hidden = false; $('rememberBtn').hidden = true;
}
async function saveRemember() {
  const b = S.review.b, lockOn = !$('remLockRow').hidden && $('remLock').checked, toneOn = $('remTone').checked;
  if (!lockOn && !toneOn) { toast(t('nothingToRemember')); return; }
  S.prefs = { ...(S.prefs || {}), ...(lockOn ? { lock: b.lock } : {}), ...(toneOn ? { tone: b.tone || 'natural', bright: +$('adjBright').value } : {}) };
  await db.put('kv', S.prefs, 'prefs');
  db.log('pref_saved', { lock: lockOn, tone: toneOn });
  $('rememberBox').hidden = true; $('rememberBtn').hidden = false;
  toast(t('rememberedToast'));
}
function prefText() {
  const p = S.prefs; if (!p) return t('prefNone');
  return [p.lock ? t('remLock', { what: t('lk_' + p.lock) }) : '', p.tone ? t('remTone', { tone: t('tone_' + p.tone) }) : ''].filter(Boolean).join(' · ');
}

function closeSheets() { showSheet(null); }

// ---------- settings ----------
const fmtMs = (ms) => (ms == null ? '–' : (ms / 1000).toFixed(1) + ' s');
const pct = (x) => (x == null ? '–' : Math.round(x * 100) + '%');

async function renderSettings() {
  $('prefSet').textContent = prefText(); $('prefClear').hidden = !S.prefs;
  $('setLang').value = S.settings.lang;
  $('setTest').checked = S.settings.test;
  $('setSound').checked = S.settings.sound;
  $('setBurst').value = String(S.settings.burst);
  const R = computeField(await db.all('events'));
  const rows = [
    ['f_prep', R.prep, t('f_prepM', { s: fmtMs(R.prep.ms), n: R.prep.n })],
    ['f_explain', R.explain, t('f_explainM', { m: R.explain.median ?? '–', n: R.explain.n })],
    ['f_time', R.timeToKeep, t('f_timeM', { p: fmtMs(R.timeToKeep.plannedMs), d: fmtMs(R.timeToKeep.directMs), np: R.timeToKeep.nP, nd: R.timeToKeep.nD })],
    ['f_retakes', R.retakes, t('f_retakesM', { p: R.retakes.planned ?? '–', d: R.retakes.direct ?? '–' })],
    ['f_first', R.firstPick, t('f_firstM', { k: R.firstPick.kept, b: R.firstPick.of, p: pct(R.firstPick.pct) })],
    ['f_lost', R.lost, t('f_lostM', { s: R.lost.saved, e: R.lost.expected, l: R.lost.lost, o: R.lost.orphans })],
  ];
  $('risks').innerHTML = rows.map(([k, r, m], i) => `
    <li class="risk ${r.status}"><span class="num">${i + 1}</span>
      <div><b>${esc(t(k))}</b><p>${esc(m)}</p></div>
      ${r.status === 'info' ? '' : `<span class="badge">${esc(t(r.status === 'na' ? 'notEnough' : r.status))}</span>`}</li>`).join('');
  try {
    const est = await navigator.storage?.estimate?.();
    $('storage').textContent = est ? t('storage', { s: (est.usage / 1048576).toFixed(1) + ' MB' }) : '';
  } catch {}
}

const saveSettings = () => db.put('kv', S.settings, 'settings');

function downloadFiles(files) {
  files.forEach((f, i) => setTimeout(() => {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(f); a.download = f.name;
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  }, i * 350));
}

async function exportFile(name, text, type) {
  const file = new File([text], name, { type });
  if (navigator.canShare?.({ files: [file] })) {
    try { await navigator.share({ files: [file] }); return; } catch (e) { if (e.name === 'AbortError') return; }
  }
  downloadFiles([file]);
}

// ---------- startup ----------
async function recoverOrphans() {
  for (const b of await db.all('bursts')) {
    if (b.status === 'capturing') {
      const saved = await db.countPhotos(b.id);
      db.log('orphan', { burst: b.id, expected: b.expected, saved });
      b.status = 'recovered'; b.picks = [];
      await db.put('bursts', b);
    } else if (b.status === 'saved') {
      b.status = 'done'; b.picks ??= [];
      await db.put('bursts', b);
    }
  }
}

function bind() {
  $('fileInput').addEventListener('change', (e) => { importFiles(e.target.files); e.target.value = ''; });
  $('aiBtn').onclick = () => { if (!$('coach').hidden) { $('coach').hidden = true; try { localStorage.setItem('coach1', '1'); } catch {} } aiShoot(); };
  try { $('coach').hidden = !!localStorage.getItem('coach1'); } catch { $('coach').hidden = true; }
  $('refBtn').onclick = $('refAdd2').onclick = openRefs;
  $('importBtn').onclick = () => $('fileInput').click();
  $('refGrid').addEventListener('click', async (e) => {
    const s = e.target.closest('[data-sample]'), d = e.target.closest('[data-del]');
    if (d) { await db.del('samples', d.dataset.del); if (S.ref?.sample.id === d.dataset.del) S.ref = null; openRefs(); }
    else if (s) setRef(await db.get('samples', s.dataset.sample));
  });
  $('refsBack').onclick = () => showSheet(S.refsFrom === 'spot' ? 'spot' : null);
  $('refRemove').onclick = () => { S.ref = null; computePlans(); };
  for (const b of document.querySelectorAll('[data-borrow]')) b.onclick = () => { S.ref.borrow[b.dataset.borrow] = !S.ref.borrow[b.dataset.borrow]; computePlans(); };
  $('scanStrip').addEventListener('click', (e) => { const f = e.target.closest('[data-frame]'); if (f) { S.spot.cur = +f.dataset.frame; S.spot.shift = 0; computePlans(); } });
  $('scanBtn').onclick = scan;
  $('scanStop').onclick = () => { S.stop = true; };
  $('plans').addEventListener('click', (e) => { const p = e.target.closest('[data-plan]'); if (p) { S.spot.sel = +p.dataset.plan; renderPlans(); } });
  for (const b of document.querySelectorAll('[data-lock]')) b.onclick = () => { S.spot.lock = S.spot.lock === b.dataset.lock ? null : b.dataset.lock; S.spot.fromPref = false; S.spot.shift = 0; computePlans(); };
  $('another').onclick = () => { S.spot.shift++; computePlans(); };
  $('rememberBtn').onclick = openRemember;
  $('remCancel').onclick = () => { $('rememberBox').hidden = true; $('rememberBtn').hidden = false; };
  $('remSave').onclick = saveRemember;
  $('prefSkip').onclick = () => { S.prefSkip = true; S.spot.lock = null; S.spot.fromPref = false; db.log('pref_skip', { round: S.round }); toast(t('prefSkipped')); computePlans(); };
  $('prefClear').onclick = async () => { S.prefs = null; await db.del('kv', 'prefs'); db.log('pref_cleared', {}); toast(t('prefCleared')); renderSettings(); };
  $('usePlan').onclick = usePlan;
  $('briefBack').onclick = () => { showSheet('spot'); renderPlans(); };
  $('goHandoff').onclick = () => startHandoff(S.pending);
  $('spotBack').onclick = $('galBack').onclick = $('setBack').onclick = closeSheets;
  $('handBackTop').onclick = handBack;
  $('explainBtn').onclick = () => { db.log('explain', { round: S.round }); toast('+1'); };
  $('outlineBtn').onclick = () => { S.outline = !S.outline; renderTools(); drawOverlay(); db.log('outline', { on: S.outline }); };
  $('autoBtn').onclick = () => armAuto(!S.auto?.armed);
  $('autoCancel').onclick = () => armAuto(false);
  $('burstBtn').onclick = () => { S.burstMode = !S.burstMode; renderTools(); toast(t(S.burstMode ? 'burstOnToast' : 'burstOffToast')); };
  $('shutter').onclick = shutter;
  $('flipBtn').onclick = async () => {
    if (S.demo) return;
    S.facing = S.facing === 'environment' ? 'user' : 'environment'; stopStream(); await startStream();
  };
  $('refCard').onclick = () => $('refCard').classList.toggle('big');
  $('galleryBtn').onclick = openGallery;
  $('recent').addEventListener('click', (e) => { const b = e.target.closest('[data-burst]'); if (b) openReview(b.dataset.burst); });
  $('btnSettings').onclick = async () => { await renderSettings(); showSheet('settings'); };
  addEventListener('resize', () => { sizeOverlay(); fitVf(); });
  document.addEventListener('visibilitychange', async () => {
    if (document.hidden && !S.busy) stopStream();
    else if (!document.hidden && !S.stream) await startStream();
  });

  for (const id of ['moments', 'allStrip']) $(id).addEventListener('click', (e) => { const b = e.target.closest('[data-show]'); if (b) showPhoto(+b.dataset.show); });
  $('allToggle').onclick = () => { const r = S.review; r.all = !r.all; $('allStrip').hidden = !r.all; };
  let adjT;
  for (const id of ['adjBright', 'adjWarm']) $(id).oninput = () => { clearTimeout(adjT); adjT = setTimeout(renderHero, 120); };
  const hero = $('heroImg');
  const orig = (on) => { if (hero.dataset.orig) hero.src = on ? hero.dataset.orig : hero.dataset.fixed; };
  hero.addEventListener('pointerdown', () => orig(true));
  for (const ev of ['pointerup', 'pointerleave', 'pointercancel']) hero.addEventListener(ev, () => orig(false));
  $('keepBtn').onclick = keep;
  $('shareBtn').onclick = share;
  $('shareSet').onclick = shareSet;
  $('handBack').onclick = () => {
    const last = S.lastHoBurst; showSheet(null); handBack();
    if (last) { S.fromFriend = last; S.lastHoBurst = null; S.looks = [...(S.looks || []).filter((x) => x !== last), last].slice(-10); openReview(last, false); } // straight to the owner's pick
  };
  $('biggerBtn').onclick = () => { const r = S.review; r.bigger = !r.bigger; $('biggerBtn').classList.toggle('on', r.bigger); $('biggerBtn').textContent = t(r.bigger ? 'biggerUndo' : 'bigger'); db.log('bigger', { on: r.bigger }); renderHero(); };
  $('momentBtn').onclick = () => { const r = S.review, ms = [...document.querySelectorAll('#moments [data-show]')].map((x) => +x.dataset.show); const nx = ms[(ms.indexOf(r.cur) + 1) % ms.length]; if (nx != null) showPhoto(nx); db.log('next_moment', {}); };
  $('nextLook').onclick = () => {
    const ps = S.prevSpot; if (!ps) return;
    showSheet(null);
    S.spot = { frames: ps.frames, cur: ps.cur, lock: ps.lock, fromPref: ps.fromPref, shift: 0, res: null, sel: (ps.sel + 1) % 3 };
    db.log('next_look', { from: ps.sel });
    showSheet('spot'); computePlans();
    setTimeout(() => $('plans').querySelector('.main')?.scrollIntoView({ block: 'nearest', inline: 'center', behavior: 'smooth' }), 350);
  };
  $('retakeBtn').onclick = () => { showSheet(null); db.log('retake', { round: S.round }); };
  $('useAsRef').onclick = useAsRef;
  $('revBack').onclick = closeSheets;

  $('setLang').onchange = async (e) => { S.settings.lang = e.target.value; setLang(detectLang(S.settings.lang)); applyTexts(); await saveSettings(); renderSettings(); };
  $('setTest').onchange = async (e) => { S.settings.test = e.target.checked; await saveSettings(); };
  $('setSound').onchange = async (e) => { S.settings.sound = e.target.checked; await saveSettings(); };
  $('setBurst').onchange = async (e) => { S.settings.burst = +e.target.value; await saveSettings(); };
  $('exportLog').onclick = async () => {
    const ev = await db.all('events');
    exportFile(`shotlist-events-${Date.now()}.jsonl`, ev.map((x) => JSON.stringify(x)).join('\n') + '\n', 'application/x-ndjson');
  };
  $('exportSummary').onclick = async () => {
    const R = computeField(await db.all('events'));
    exportFile(`shotlist-summary-${Date.now()}.json`, JSON.stringify({ exportedAt: new Date().toISOString(), userAgent: navigator.userAgent, ...R }, null, 2), 'application/json');
  };
  let armed = 0;
  $('clearData').onclick = async () => {
    if (Date.now() - armed > 4000) { armed = Date.now(); toast(t('clearConfirm'), 4000); return; }
    await db.clearAll(); armed = 0; S.ref = null; S.prefs = null; toast(t('saved')); renderSettings(); updateGalleryThumb();
  };
}

async function init() {
  if (DEBUG) { document.body.append(DEBUG); window.__S = S; }
  S.spotLib = await import('./spot.js');
  try { S.poseLib = await (await fetch('poses/poses.json')).json(); } catch { S.poseLib = {}; }
  try {
    const s = await db.get('kv', 'settings');
    if (s) { S.settings.lang = s.lang ?? 'auto'; S.settings.test = !!s.test; S.settings.sound = s.sound ?? true; S.settings.burst = s.burst ?? 6; }
  } catch {}
  S.settings.burst = Math.min(8, Math.max(4, S.settings.burst));
  try { S.prefs = (await db.get('kv', 'prefs')) || null; } catch {}
  setLang(detectLang(S.settings.lang));
  applyTexts();
  bind();
  try { await recoverOrphans(); } catch (e) { console.warn(e); }
  db.log('app_open', { lang: document.documentElement.lang, standalone: matchMedia('(display-mode: standalone)').matches });
  navigator.storage?.persist?.().catch(() => {});
  const ios = /iP(hone|ad|od)/.test(navigator.userAgent);
  $('installTip').hidden = !ios || matchMedia('(display-mode: standalone)').matches;
  sizeOverlay();
  updateGalleryThumb();
  if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => {});
  startRound();
  if (await firstVisit()) showWelcome(); else await startStream();
  loop();
  setTimeout(() => ensureModel(), 300);
}

init();
