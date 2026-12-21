// Shotlist web prototype, PRD v3.0: open on the camera -> Find my spot (1 main + 2 alternatives)
// -> hand to a friend (one hint, sounds for the subject, auto burst) -> first pick + the rest.
import { t, setLang, detectLang, getLang } from './i18n.js';
import { PACKS, drawSkeleton, renderPackCard } from './packs.js';
import { align, aspectFillJoints, JointSmoother, HintStabilizer, worstLimb, placeAt, frameJoints, LIMB_JOINTS } from './posemath.js';
import { rank, sharpness, lockOk, autoGains } from './ranker.js';
import { computeV3 } from './metrics.js';
import { findSpot } from './spot.js';
import * as db from './store.js';
import * as pose from './pose.js';

const $ = (id) => document.getElementById(id);
const VIEW_ASPECT = 3 / 4;       // saved photos are 3:4 portrait, like iPhone photos
const HOLD_MS = 500;             // aligned this long -> countdown -> burst (PRD v3 §7.2)
const DETECT_EVERY_MS = 66;      // ~15 detections per second keeps phones cool
const LEVEL_DEG = 3;             // "Level the phone" above this roll
const FRAME_SCALE = { full: 1, threeQuarter: 1.35, half: 1 };
const DEBUG = new URLSearchParams(location.search).has('debug') ? Object.assign(document.createElement('div'), { className: 'debug' }) : null;

const S = {
  settings: { lang: 'auto', test: false, sound: true, burst: 6 },
  facing: 'environment', mirror: false,
  handoff: null,               // { kind: 'plan'|'sample', plan?, sample?, lock? }
  target: null, arm: 'overlay', limb: null, roll: null, rollTs: 0,
  round: null, roundTs: 0, shot: false, firstAligned: false, firstPerson: false,
  stream: null, raf: 0, lastDetect: 0, alignedSince: null, busy: false, lastSay: 0,
  smoother: new JointSmoother(), hints: new HintStabilizer(),
  model: 'idle', detErr: 0, demo: false, demoTimer: 0, urls: [], review: null, wake: null, audio: null,
  spot: { lock: null, shift: 0, sel: 0, res: null, gray: null },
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
};
const icon = (n) => `<svg class="ic" viewBox="0 0 24 24" aria-hidden="true">${ICONS[n] || ''}</svg>`;
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function showSheet(id) {
  for (const s of document.querySelectorAll('.sheet')) s.hidden = s.id !== id;
  document.body.classList.toggle('sheet-open', !!id);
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
    const k = 1 + 0.01 * Math.sin(f / 20), dx = 6 * Math.sin(f++ / 35);
    ctx.fillStyle = '#121216'; ctx.fillRect(0, 0, c.width, c.height);
    ctx.drawImage(img, dx - (k - 1) * 360, -(k - 1) * 480, 720 * k, 960 * k);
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

// ---------- Find my spot ----------
async function findMySpot() {
  if (!S.stream || S.busy) return;
  unlockAudio(); askMotion();
  const v = $('video');
  const shot = cropFrame(v, document.createElement('canvas'), 720);
  flash();
  $('sceneImg').src = shot.toDataURL('image/jpeg', 0.85);
  $('sceneImg').classList.toggle('mirror', S.mirror);
  const small = cropFrame(v, document.createElement('canvas'), 60);
  S.spot = { lock: S.spot.lock, shift: 0, sel: 0, res: null, gray: toGray(small), w: small.width, h: small.height };
  computePlans();
  showSheet('spot');
}

function computePlans() {
  const sp = S.spot;
  sp.res = findSpot(sp.gray, sp.w, sp.h, { lock: sp.lock, shift: sp.shift });
  sp.sel = 0;
  db.log('plans_shown', { lock: sp.lock, shift: sp.shift, low: !!sp.res.low });
  renderPlans();
}

const viewSide = (p) => (S.mirror && p.side !== 'centre' ? (p.side === 'left' ? 'right' : 'left') : p.side);
const viewX = (p) => (S.mirror ? 1 - p.x : p.x);
function planTitle(p) {
  return `${t('at_' + viewSide(p))} · ${t('fr_' + p.framing)} · ${t(PACKS.find((q) => q.id === p.pose).title)}`;
}
function planBody(p) {
  return `${t('ht_' + p.height)} ${t('ds_' + p.distance)} ${t('why')}${t(p.why)}`;
}

function renderPlans() {
  const sp = S.spot, r = sp.res;
  for (const b of document.querySelectorAll('[data-lock]')) b.classList.toggle('on', b.dataset.lock === sp.lock);
  if (r.low) {
    $('pins').innerHTML = '';
    $('plans').innerHTML = `<div class="plan main"><div><b>${esc(t('justShoot'))}</b><small>${esc(t(r.reason === 'dark' ? 'lowDark' : 'lowUnsure'))}</small></div></div>`;
    $('usePlan').textContent = t('backToCamera');
    return;
  }
  $('pins').innerHTML = r.plans.map((p, i) => `<span class="pin ${i === sp.sel ? '' : 'alt'}" style="left:${viewX(p) * 100}%;top:${p.framing === 'half' ? 45 : 62}%">${i + 1}</span>`).join('');
  $('plans').innerHTML = r.plans.map((p, i) => `
    <button class="plan ${i === sp.sel ? 'main' : ''}" data-plan="${i}">
      <span class="n ${i ? 'alt' : ''}">${i + 1}</span>
      <img alt="" src="${packThumb(PACKS.find((q) => q.id === p.pose))}">
      <span><b>${esc(planTitle(p))}</b><small>${esc(planBody(p))}</small>${i ? '' : `<em>${esc(t('mainPlan'))}</em>`}</span>
    </button>`).join('');
  $('usePlan').textContent = t('usePlan', { n: sp.sel + 1 });
}

function usePlan() {
  const r = S.spot.res;
  if (r.low) return showSheet(null);
  const p = r.plans[S.spot.sel];
  db.log('plan_used', { idx: S.spot.sel, framing: p.framing, side: p.side, lock: S.spot.lock });
  showSheet(null);
  startHandoff({ kind: 'plan', plan: p, lock: S.spot.lock || (p.framing === 'full' ? 'full' : p.framing === 'half' ? 'half' : null) });
}

// ---------- samples ----------
async function openSamples() {
  revokeUrls();
  const samples = (await db.all('samples')).sort((a, b) => b.createdAt - a.createdAt);
  $('sampleGrid').innerHTML = samples.map((s) => `
    <div class="card"><button class="pick" data-sample="${esc(s.id)}"><img alt="" src="${url(s.blob)}"></button>
      <button class="del" data-del="${esc(s.id)}" aria-label="${esc(t('delete'))}">×</button></div>`).join('');
  showSheet('samples');
}

async function importFiles(files) {
  const list = [...files].filter((f) => f.type.startsWith('image/'));
  if (!list.length) return;
  toast(t('reading'));
  let last;
  for (const f of list) {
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
    last = { id: db.uid(), kind: 'import', blob, cutout, joints, aspect: c.width / c.height, createdAt: Date.now() };
    await db.put('samples', last);
    db.log('sample_import', { sample: last.id, person: !!joints, cutout: !!cutout });
  }
  showSheet(null);
  startHandoff({ kind: 'sample', sample: last });
}

// ---------- hand-off ----------
async function nextArm() {
  if (!S.settings.test) return 'overlay';
  const last = await db.get('kv', 'lastArm');
  return last === 'overlay' ? 'reference' : 'overlay';
}

async function startHandoff(h) {
  if (S.round) endRound();
  S.handoff = h;
  unlockAudio(); askMotion();
  S.arm = await nextArm();
  if (S.settings.test) await db.put('kv', S.arm, 'lastArm');
  $('armBadge').innerHTML = S.settings.test ? (S.arm === 'overlay' ? icon('matchPose') : icon('reference')) + `<span>${esc(t(S.arm === 'overlay' ? 'armOverlay' : 'armReference'))}</span>` : '';
  $('explainBtn').hidden = !S.settings.test;
  $('exitHandoff').hidden = false;
  $('actions').hidden = true;

  let joints = null, ghost = null, refSrc = null;
  if (h.kind === 'plan') {
    const pk = PACKS.find((q) => q.id === h.plan.pose);
    joints = placeAt(frameJoints(pk.joints, FRAME_SCALE[h.plan.framing]), h.plan.x);
    refSrc = packThumb(pk);
    $('sub').textContent = `${t('ht_' + h.plan.height)} ${t('ds_' + h.plan.distance)}`;
  } else {
    const s = h.sample;
    joints = s.joints ? aspectFillJoints(s.joints, s.aspect, VIEW_ASPECT) : null;
    ghost = s.cutout || s.blob;
    refSrc = url(s.blob);
    $('sub').textContent = '';
  }
  S.target = joints;
  const img = $('overlayImg');
  if (ghost && S.arm === 'overlay') { img.src = url(ghost); img.hidden = false; img.classList.toggle('cut', !!h.sample?.cutout); }
  else img.hidden = true;
  $('sub').hidden = !$('sub').textContent;
  $('refImg').src = refSrc;
  $('refCard').hidden = false;
  $('refCard').classList.toggle('control', S.arm === 'reference');
  $('refCard').classList.remove('big');
  startRound();
  if (S.arm === 'overlay' && S.target) ensureModel();
  setHint(S.arm === 'reference' ? 'reference' : S.target ? 'findPerson' : 'noTarget');
  drawOverlay(null);
}

function exitHandoff() {
  if (S.busy) return;
  endRound();
  S.handoff = null; S.target = null; S.limb = null;
  for (const id of ['overlayImg', 'refCard', 'exitHandoff', 'explainBtn', 'sub', 'sayNote']) $(id).hidden = true;
  $('armBadge').innerHTML = '';
  $('actions').hidden = false;
  setHint(undefined);
  drawOverlay(null);
}

function startRound() {
  S.round = db.uid(); S.roundTs = Date.now(); S.shot = false; S.firstAligned = false; S.firstPerson = false;
  S.alignedSince = null; S.smoother = new JointSmoother(); S.hints = new HintStabilizer();
  const v = $('video');
  db.log('round_start', { round: S.round, arm: S.arm, source: S.handoff.kind, target: !!S.target, test: S.settings.test, res: `${v.videoWidth}x${v.videoHeight}`, mirror: S.mirror, demo: S.demo });
}

function endRound() {
  if (S.round) db.log('round_end', { round: S.round, shot: S.shot, ms: Date.now() - S.roundTs });
  S.round = null;
}

async function ensureModel() {
  if (S.model === 'ready' || S.model === 'loading') return;
  S.model = 'loading';
  try { await pose.loadLive(); S.model = 'ready'; }
  catch (e) { console.warn(e); S.model = 'failed'; toast(t('modelFailed'), 4000); }
}

// Level: roll from gravity (phone upright in portrait). iOS asks permission once, on a tap.
function askMotion() {
  if (askMotion.done) return; askMotion.done = true;
  const on = () => addEventListener('devicemotion', (e) => {
    const g = e.accelerationIncludingGravity; if (!g || g.x == null) return;
    S.roll = Math.atan2(g.x, Math.abs(g.y) < 1 ? 1 : -g.y) * 180 / Math.PI;
    if (Math.abs(g.y) < 4) S.roll = null; // phone lying flat or landscape: don't nag
    S.rollTs = performance.now();
  });
  const P = window.DeviceMotionEvent?.requestPermission;
  if (P) P().then((r) => r === 'granted' && on()).catch(() => {}); else on();
}

const SELF = { aimLeft: 'self_left', aimRight: 'self_right', aimUp: 'self_up', aimDown: 'self_down' };
function setHint(h, progress = 0) {
  const el = $('hint');
  if (h === undefined) { el.hidden = true; el.dataset.k = ''; ringProgress(0); return; }
  el.hidden = false;
  let key, ic = h;
  if (h === null) { key = 'hint_aligned'; ic = 'aligned'; }
  else if (h === 'reference') { key = 'refHint'; ic = 'reference'; }
  else if (h === 'noTarget') { key = 'noPersonInSample'; ic = 'reference'; }
  else if (h === 'loading') { key = 'loadingModel'; ic = 'findPerson'; }
  else if (h === 'level') { key = 'hint_level'; ic = 'level'; }
  else if (h === 'matchPose') { key = 'hint_matchPose'; }
  else key = 'hint_' + (S.mirror && SELF[h] ? SELF[h] : h);
  if (el.dataset.k !== key) {
    el.dataset.k = key;
    el.innerHTML = icon(ic) + `<span>${esc(t(key))}</span>`;
    el.classList.toggle('ok', h === null);
  }
  ringProgress(progress);
}
function ringProgress(p) {
  const pr = Math.max(0, Math.min(1, p));
  $('ring').style.strokeDashoffset = String(100 - pr * 100);
  $('ring').style.opacity = pr > 0.01 ? 1 : 0;
}

/** Pose tweaks are for the subject, who can't see the screen: say them out loud (PRD v3 §7.2). */
function sayToSubject(limb) {
  const now = performance.now();
  if (!limb || now - S.lastSay < 4000) return;
  S.lastSay = now;
  const text = t('say_' + limb);
  $('sayNote').innerHTML = icon('speaker') + `<span>${esc(t('saidTo', { s: text }))}</span>`;
  $('sayNote').hidden = false;
  if (S.settings.sound && window.speechSynthesis) {
    try {
      const u = new SpeechSynthesisUtterance(text);
      u.lang = getLang() === 'zh' ? 'zh-CN' : 'en-US';
      speechSynthesis.cancel(); speechSynthesis.speak(u);
    } catch {}
  }
  db.log('say', { round: S.round, limb });
}

function loop() {
  const tick = (now) => {
    S.raf = requestAnimationFrame(tick);
    if (S.busy || !S.stream || !camVisible() || !S.handoff || S.arm !== 'overlay' || !S.target) return;
    if (S.model !== 'ready') { if (S.model === 'loading') setHint('loading'); return; }
    if (now - S.lastDetect < DETECT_EVERY_MS) return;
    S.lastDetect = now;
    let raw = null;
    try { raw = pose.detectVideo(cropFrame($('video'), S.det ??= document.createElement('canvas'), 480)); S.detErr = 0; }
    catch (e) {
      console.warn(e);
      if (++S.detErr >= 5) { S.detErr = 0; pose.useCPU(); S.model = 'idle'; ensureModel(); }
      return;
    }
    const live = S.smoother.update(raw);
    const res = align(S.target, live);
    let hint = res.hint;
    // Order (PRD v3 §7.2): find person -> distance -> level -> left/right -> pose -> ready.
    const tilted = S.roll != null && now - S.rollTs < 1000 && Math.abs(S.roll) > LEVEL_DEG;
    if (tilted && hint !== 'findPerson' && hint !== 'stepBack' && hint !== 'stepCloser') hint = 'level';
    S.limb = hint === 'matchPose' ? worstLimb(S.target, live) : null;
    if (DEBUG) DEBUG.textContent = `score ${res.score.toFixed(2)} raw ${hint ?? 'ok'} ${S.limb ?? ''} roll ${S.roll?.toFixed(1) ?? '-'}`;
    const shown = S.hints.update(hint);
    if (shown === 'matchPose') sayToSubject(S.limb); else if (shown !== null) $('sayNote').hidden = true;
    if (live && !S.firstPerson) { S.firstPerson = true; db.log('first_person', { round: S.round, ms: Date.now() - S.roundTs }); }
    let progress = res.score * 0.35;
    if (shown === null) {
      S.alignedSince ??= now;
      if (!S.firstAligned) { S.firstAligned = true; db.log('aligned', { round: S.round, ms: Date.now() - S.roundTs }); navigator.vibrate?.(20); }
      progress = Math.min(1, (now - S.alignedSince) / HOLD_MS);
      if (progress >= 1) burst('auto');
    } else S.alignedSince = null;
    setHint(shown, progress);
    drawOverlay(live, shown === null);
  };
  cancelAnimationFrame(S.raf);
  S.raf = requestAnimationFrame(tick);
}

function drawOverlay(live, ok) {
  const c = $('overlay'), ctx = c.getContext('2d');
  ctx.clearRect(0, 0, c.width, c.height);
  if (!S.handoff || S.arm !== 'overlay' || !S.target) return;
  const photo = !$('overlayImg').hidden;
  drawSkeleton(ctx, S.target, c.width, c.height, {
    color: ok ? 'rgba(80,230,150,.95)' : photo ? 'rgba(255,255,255,.45)' : 'rgba(255,255,255,.8)',
    width: c.width * (photo ? 0.008 : 0.03), head: !photo,
  });
  if (S.limb && !ok) {
    const part = {}; for (const k of LIMB_JOINTS[S.limb]) if (S.target[k]) part[k] = S.target[k];
    ctx.save(); ctx.shadowColor = '#ff5c8a'; ctx.shadowBlur = 12;
    drawSkeleton(ctx, part, c.width, c.height, { color: '#ff5c8a', width: c.width * 0.03, head: false });
    ctx.restore();
  }
  if (live && DEBUG) drawSkeleton(ctx, live, c.width, c.height, { color: 'rgba(255,214,74,.9)', width: c.width * 0.007, head: false });
}

// ---------- capture ----------
const nextFrame = (v) => new Promise((r) => {
  if (v.requestVideoFrameCallback) v.requestVideoFrameCallback(() => r()); else setTimeout(r, 40);
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function shutter() {
  unlockAudio();
  return burst(S.handoff ? 'manual' : 'photo');
}

async function burst(trigger) {
  if (S.busy || !S.stream) return;
  S.busy = true;
  const v = $('video');
  const plain = trigger === 'photo';
  const n = plain ? 1 : S.settings.burst;
  if (!plain) {
    db.log('burst', { round: S.round, arm: S.arm, trigger, ms: Date.now() - S.roundTs, expected: n });
    S.shot = true;
    // "3-2-1" so the subject knows when it starts, then a closing tone when it ends.
    $('hint').innerHTML = icon('aligned') + `<span>${esc(t('countdown'))}</span>`;
    $('hint').classList.add('ok');
    for (let i = 0; i < 3; i++) { beep(880, 0.08); await sleep(330); }
  }
  const b = { id: db.uid(), round: plain ? null : S.round, arm: plain ? 'photo' : S.arm, trigger, lock: S.handoff?.lock ?? null, createdAt: Date.now(), expected: n, status: 'capturing', picks: [] };
  await db.put('bursts', b);
  click(); navigator.vibrate?.([15, 40, 15]);
  const frames = [];
  for (let i = 0; i < n; i++) {
    if (i) { await nextFrame(v); await nextFrame(v); }
    frames.push(cropFrame(v, document.createElement('canvas')));
    flash();
  }
  if (!plain) { beep(1320, 0.1); setTimeout(() => beep(1320, 0.1), 160); }
  // Each frame goes to disk straight away, so an interruption keeps what was taken (PRD v3 §7.4).
  for (let i = 0; i < n; i++) {
    const blob = await new Promise((r) => frames[i].toBlob(r, 'image/jpeg', 0.92));
    if (blob) await db.put('photos', { id: `${b.id}:${i}`, burstId: b.id, idx: i, blob, w: frames[i].width, h: frames[i].height });
  }
  const saved = await db.countPhotos(b.id);
  db.log('burst_saved', { burst: b.id, expected: n, saved, plain });
  b.status = 'saved'; await db.put('bursts', b);
  if (plain) {
    b.status = 'done'; b.picks = [0]; await db.put('bursts', b);
    S.busy = false; updateGalleryThumb();
    return;
  }
  endRound();
  showSheet('review');
  $('revNote').textContent = t('picking'); $('strip').innerHTML = ''; $('heroImg').removeAttribute('src');
  const scores = [];
  for (const c of frames) {
    const s = document.createElement('canvas');
    s.width = 480; s.height = Math.round(c.height * (480 / c.width));
    s.getContext('2d', { willReadFrequently: true }).drawImage(c, 0, 0, s.width, s.height);
    let joints = null;
    try { joints = await pose.detectImage(s); } catch {}
    scores.push({
      lock: lockOk(b.lock, joints),
      face: await pose.faceQuality(s),
      sharpness: sharpness(toGray(s), s.width, s.height),
      pose: S.target && joints ? align(S.target, joints).score : null,
    });
  }
  const order = rank(scores);
  b.picks = [order[0]]; b.order = order; b.scores = scores; b.status = 'done';
  await db.put('bursts', b);
  db.log('picks', { burst: b.id, first: order[0], order });
  S.busy = false;
  updateGalleryThumb();
  openReview(b.id, true);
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

// ---------- review: first pick + the rest (PRD v3 §7.3) ----------
/** Natural correction only: exposure and white balance. Never touches faces or bodies. */
async function fixPhoto(blob) {
  const bmp = await createImageBitmap(blob);
  const c = document.createElement('canvas');
  c.width = bmp.width; c.height = bmp.height;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(bmp, 0, 0); bmp.close?.();
  const img = ctx.getImageData(0, 0, c.width, c.height), d = img.data;
  let r = 0, g = 0, b = 0, n = 0;
  for (let i = 0; i < d.length; i += 64) { r += d[i]; g += d[i + 1]; b += d[i + 2]; n++; }
  const [kr, kg, kb] = autoGains(r / n, g / n, b / n);
  for (let i = 0; i < d.length; i += 4) {
    d[i] = Math.min(255, d[i] * kr); d[i + 1] = Math.min(255, d[i + 1] * kg); d[i + 2] = Math.min(255, d[i + 2] * kb);
  }
  ctx.putImageData(img, 0, 0);
  return new Promise((res) => c.toBlob(res, 'image/jpeg', 0.92));
}

async function openReview(burstId, fresh = false) {
  revokeUrls();
  const b = await db.get('bursts', burstId);
  const photos = await db.photosOf(burstId);
  const first = b.picks?.[0] ?? 0;
  const order = b.order ?? photos.map((_, i) => i);
  S.review = { b, photos, first, cur: first, fixed: {}, logged: !fresh, saved: new Set(), fresh };
  $('revNote').textContent = fresh ? t('nailed') : t('recent');
  $('heroBadge').hidden = photos.length < 2;
  $('strip').innerHTML = order.filter((i) => photos[i]).map((i) => `<button data-show="${i}" class="${i === first ? 'on' : ''}"><img alt="" src="${url(photos[i].blob)}"></button>`).join('');
  $('strip').hidden = photos.length < 2;
  $('keepAll').hidden = photos.length < 2;
  showSheet('review');
  await showPhoto(first);
}

async function fixedOf(i) {
  const r = S.review;
  r.fixed[i] ??= await fixPhoto(r.photos[i].blob);
  return r.fixed[i];
}

async function showPhoto(i) {
  const r = S.review; r.cur = i;
  for (const el of $('strip').children) el.classList.toggle('on', +el.dataset.show === i);
  $('heroBadge').hidden = i !== r.first || r.photos.length < 2;
  $('heroImg').src = url(await fixedOf(i));
  $('heroImg').dataset.orig = url(r.photos[i].blob);
  $('heroImg').dataset.fixed = $('heroImg').src;
}

const fileName = (i) => `shotlist-${new Date(S.review.b.createdAt).toISOString().slice(0, 19).replace(/[:T]/g, '-')}-${i + 1}.jpg`;

async function saveIdx(list) {
  const r = S.review;
  const files = [];
  for (const i of list) files.push(new File([await fixedOf(i)], fileName(i), { type: 'image/jpeg' }));
  let method = 'download';
  if (navigator.canShare?.({ files })) {
    try { await navigator.share({ files }); method = 'share'; }
    catch (e) { if (e.name === 'AbortError') return; downloadFiles(files); toast(t('shareFallback')); }
  } else downloadFiles(files);
  for (const i of list) r.saved.add(i);
  db.log('export_saved', { burst: r.b.id, n: files.length, method });
  toast(t('saved'));
}

async function logKept() {
  const r = S.review; if (!r || r.b.arm === 'photo' || r.logged) return;
  const kept = [...r.saved].sort((a, b) => a - b);
  r.b.kept = kept; await db.put('bursts', r.b);
  db.log('kept', { burst: r.b.id, first: r.first, kept });
  r.logged = true;
}

async function useAsSample() {
  const r = S.review;
  await logKept();
  showSheet(null);
  await importFiles([new File([r.photos[r.cur].blob], fileName(r.cur), { type: 'image/jpeg' })]);
}

async function closeSheets() {
  if (!$('review').hidden) await logKept();
  showSheet(null);
  if (S.handoff && !S.round) startHandoff(S.handoff);
}

// ---------- settings ----------
const fmtMs = (ms) => (ms == null ? '–' : (ms / 1000).toFixed(1) + ' s');
const pct = (x) => (x == null ? '–' : Math.round(x * 100) + '%');

async function renderSettings() {
  $('setLang').value = S.settings.lang;
  $('setTest').checked = S.settings.test;
  $('setSound').checked = S.settings.sound;
  $('setBurst').value = String(S.settings.burst);
  const R = computeV3(await db.all('events'));
  const rows = [
    ['m1', R.m1, t('m1m', { u: R.m1.used, s: R.m1.shown, p: pct(R.m1.pct) })],
    ['m2', R.m2, t('m2m', { k: R.m2.firstKept, b: R.m2.bursts, p: pct(R.m2.pct) })],
    ['m3', R.m3, t('m3m', { o: fmtMs(R.m3.overlayMs), r: fmtMs(R.m3.referenceMs), no: R.m3.nO, nr: R.m3.nR })],
    ['m4', R.m4, t('m4m', { m: R.m4.median ?? '–', n: R.m4.n })],
    ['m5', R.m5, t('m5m', { s: R.m5.saved, e: R.m5.expected, l: R.m5.lost, o: R.m5.orphans })],
  ];
  $('risks').innerHTML = rows.map(([k, r, m], i) => `
    <li class="risk ${r.status}"><span class="num">${i + 1}</span>
      <div><b>${esc(t(k))}</b><p>${esc(m)}</p></div>
      <span class="badge">${esc(t(r.status === 'na' ? 'notEnough' : r.status))}</span></li>`).join('');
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
  $('findBtn').onclick = findMySpot;
  $('sampleBtn').onclick = openSamples;
  $('importBtn').onclick = () => $('fileInput').click();
  $('sampleGrid').addEventListener('click', async (e) => {
    const s = e.target.closest('[data-sample]'), d = e.target.closest('[data-del]');
    if (d) { await db.del('samples', d.dataset.del); openSamples(); }
    else if (s) { showSheet(null); startHandoff({ kind: 'sample', sample: await db.get('samples', s.dataset.sample) }); }
  });
  $('plans').addEventListener('click', (e) => { const p = e.target.closest('[data-plan]'); if (p) { S.spot.sel = +p.dataset.plan; renderPlans(); } });
  for (const b of document.querySelectorAll('[data-lock]')) b.onclick = () => { S.spot.lock = S.spot.lock === b.dataset.lock ? null : b.dataset.lock; S.spot.shift = 0; computePlans(); };
  $('another').onclick = () => { S.spot.shift++; computePlans(); };
  $('usePlan').onclick = usePlan;
  $('spotBack').onclick = $('samBack').onclick = $('galBack').onclick = $('setBack').onclick = closeSheets;
  $('exitHandoff').onclick = exitHandoff;
  $('explainBtn').onclick = () => { db.log('explain', { round: S.round }); toast('+1'); };
  $('shutter').onclick = shutter;
  $('flipBtn').onclick = async () => {
    if (S.demo) return;
    S.facing = S.facing === 'environment' ? 'user' : 'environment'; stopStream(); await startStream();
  };
  $('refCard').onclick = () => { $('refCard').classList.toggle('big'); db.log('ref_toggle', { round: S.round }); };
  $('galleryBtn').onclick = openGallery;
  $('recent').addEventListener('click', (e) => { const b = e.target.closest('[data-burst]'); if (b) openReview(b.dataset.burst); });
  $('btnSettings').onclick = async () => { await renderSettings(); showSheet('settings'); };
  addEventListener('resize', sizeOverlay);
  document.addEventListener('visibilitychange', async () => {
    if (document.hidden && !S.busy) { endRound(); stopStream(); }
    else if (!document.hidden && !S.stream) { await startStream(); if (S.handoff) startHandoff(S.handoff); }
  });

  $('strip').addEventListener('click', (e) => { const b = e.target.closest('[data-show]'); if (b) showPhoto(+b.dataset.show); });
  const hero = $('heroImg');
  const orig = (on) => { if (hero.dataset.orig) hero.src = on ? hero.dataset.orig : hero.dataset.fixed; };
  hero.addEventListener('pointerdown', () => orig(true));
  for (const ev of ['pointerup', 'pointerleave', 'pointercancel']) hero.addEventListener(ev, () => orig(false));
  $('saveOne').onclick = () => saveIdx([S.review.cur]);
  $('keepAll').onclick = () => saveIdx(S.review.photos.map((_, i) => i));
  $('useAsSample').onclick = useAsSample;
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
    const R = computeV3(await db.all('events'));
    exportFile(`shotlist-summary-${Date.now()}.json`, JSON.stringify({ exportedAt: new Date().toISOString(), userAgent: navigator.userAgent, ...R }, null, 2), 'application/json');
  };
  let armed = 0;
  $('clearData').onclick = async () => {
    if (Date.now() - armed > 4000) { armed = Date.now(); toast(t('clearConfirm'), 4000); return; }
    await db.clearAll(); armed = 0; toast(t('saved')); renderSettings(); updateGalleryThumb();
  };
}

async function init() {
  if (DEBUG) { document.body.append(DEBUG); window.__S = S; }
  try {
    const s = await db.get('kv', 'settings');
    if (s) { Object.assign(S.settings, s); if (s.mode) S.settings.test = s.mode === 'alternate'; delete S.settings.mode; }
  } catch {}
  S.settings.burst = Math.min(8, Math.max(5, S.settings.burst));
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
  await startStream();
  loop();
  setTimeout(() => ensureModel(), 300); // warm up so the first hand-off starts fast
}

init();
