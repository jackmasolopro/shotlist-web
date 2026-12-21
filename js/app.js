import { t, setLang, detectLang } from './i18n.js';
import { PACKS, drawSkeleton, renderPackCard } from './packs.js';
import { align, aspectFillJoints, JointSmoother, HintStabilizer, worstLimb, placeAt, LIMB_JOINTS } from './posemath.js';
import { rank, sharpness } from './ranker.js';
import { computeRisks } from './metrics.js';
import { analyzeLight, suggestX } from './scene.js';
import * as db from './store.js';
import * as pose from './pose.js';

const $ = (id) => document.getElementById(id);
const VIEW_ASPECT = 3 / 4;       // saved photos are 3:4 portrait, like iPhone photos
const HOLD_MS = 500;             // aligned this long -> auto burst (same as iOS prototype)
const DETECT_EVERY_MS = 66;      // ~15 detections per second keeps phones cool
const SCENE_EVERY_MS = 700;
const DEBUG = new URLSearchParams(location.search).has('debug') ? Object.assign(document.createElement('div'), { className: 'debug' }) : null;

const S = {
  settings: { lang: 'auto', mode: 'alternate', burst: 6 },
  mode: 'photo',               // photo | sample | compose
  auto: true, facing: 'environment', mirror: false,
  sample: null, target: null, arm: 'overlay', limb: null,
  round: null, roundTs: 0, shot: false, firstAligned: false, firstPerson: false,
  stream: null, raf: 0, lastDetect: 0, lastScene: 0, alignedSince: null, busy: false,
  smoother: new JointSmoother(), hints: new HintStabilizer(),
  model: 'idle', detErr: 0, demo: false, demoTimer: 0, urls: [], trayUrls: [], review: null, wake: null, audio: null, scene: null,
};

const ICONS = {
  back: '<path d="M15 5l-7 7 7 7"/>',
  gear: '<path d="M4 6h10M18 6h2M4 12h4M12 12h8M4 18h12"/><circle cx="16" cy="6" r="2"/><circle cx="10" cy="12" r="2"/><circle cx="18" cy="18" r="2"/>',
  flip: '<path d="M4 9a8 8 0 0114-3l2 2M20 15a8 8 0 01-14 3l-2-2M18 3v5h-5M6 21v-5h5"/>',
  findPerson: '<circle cx="12" cy="8" r="3"/><path d="M6 20c0-3.5 2.7-6 6-6s6 2.5 6 6"/><path d="M3 7V3h4M21 7V3h-4M3 17v4h4M21 17v4h-4"/>',
  stepBack: '<path d="M12 4v14M6 12l6 6 6-6"/>',
  stepCloser: '<path d="M12 20V6M6 12l6-6 6 6"/>',
  aimLeft: '<path d="M20 12H6M12 6l-6 6 6 6"/>',
  aimRight: '<path d="M4 12h14M12 6l6 6-6 6"/>',
  aimUp: '<path d="M12 20V6M6 12l6-6 6 6"/>',
  aimDown: '<path d="M12 4v14M6 12l6 6 6-6"/>',
  matchPose: '<circle cx="12" cy="5" r="2"/><path d="M5 9l7 2 7-2M12 11v5l-4 5M12 16l4 5"/>',
  aligned: '<path d="M5 12.5l4.5 4.5L19 7"/>',
  reference: '<rect x="4" y="3" width="16" height="18" rx="2"/><path d="M8 15l3-3 2 2 3-4"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M2 12h2M20 12h2M5 5l1.5 1.5M17.5 17.5L19 19M5 19l1.5-1.5M17.5 6.5L19 5"/>',
  star: '<path d="M12 3l2.7 5.6 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.9 1-6.1L3.2 9.5l6.1-.9z"/>',
  expand: '<path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
};
const icon = (n) => `<svg class="ic" viewBox="0 0 24 24" aria-hidden="true">${ICONS[n] || ''}</svg>`;
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

// ---------- generic ----------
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
  $('demoBtn')?.addEventListener('click', () => { S.demo = true; startStream().then((ok) => ok && demoSample()); });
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

/** In demo mode, add the demo scene as a sample once so "Copy a shot" works end to end. */
async function demoSample() {
  if (await db.get('kv', 'demoSample')) return;
  await db.put('kv', true, 'demoSample');
  const blob = await (await fetch('demo/demo.jpg')).blob();
  await importFiles([new File([blob], 'demo.jpg', { type: 'image/jpeg' })]);
}

/** The viewfinder shows exactly the 3:4 photo area, sized to fit the screen (portrait phone or wide laptop). */
function sizeOverlay() {
  const vf = $('vf'), W = innerWidth, H = innerHeight;
  const w = Math.min(W, H * VIEW_ASPECT);
  vf.style.width = w + 'px'; vf.style.height = w / VIEW_ASPECT + 'px';
  const c = $('overlay'), d = devicePixelRatio || 1;
  c.width = Math.round(w * d); c.height = Math.round((w / VIEW_ASPECT) * d);
}

// ---------- modes ----------
async function setMode(m) {
  if (S.busy) return;
  if (S.round) endRound();
  S.mode = m;
  for (const b of document.querySelectorAll('[data-mode]')) b.classList.toggle('on', b.dataset.mode === m);
  $('tray').hidden = m !== 'sample';
  $('sugg').hidden = m !== 'compose';
  $('overlayImg').hidden = true; $('refCard').hidden = true; $('autoToggle').hidden = true; $('armBadge').innerHTML = '';
  S.target = null; S.limb = null; S.scene = null;
  setHint(m === 'compose' ? 'scanning' : m === 'sample' ? 'pickSample' : undefined);
  if (m === 'sample') { await renderTray(); if (S.sample) useSample(S.sample); }
  if (m === 'compose') ensureModel();
  drawOverlay(null);
}

async function renderTray() {
  revokeUrls(S.trayUrls);
  const samples = (await db.all('samples')).sort((a, b) => b.createdAt - a.createdAt);
  const sel = S.sample?.id;
  $('trayCards').innerHTML = `
    <button class="tcard add" id="importBtn">${icon('plus')}<span>${esc(t('importSample'))}</span></button>
    ${samples.map((s) => `<div class="tcard photo ${s.id === sel ? 'sel' : ''}">
        <button data-sample="${esc(s.id)}"><img alt="" src="${url(s.blob, S.trayUrls)}"></button>
        <button class="del" data-del="${esc(s.id)}" aria-label="${esc(t('delete'))}">×</button></div>`).join('')}
    ${PACKS.map((p) => `<button class="tcard ${'pack:' + p.id === sel ? 'sel' : ''}" data-pack="${p.id}">
        <img alt="" src="${packThumb(p)}"><span>${esc(t(p.title))}</span></button>`).join('')}`;
}
const packThumbs = {};
const packThumb = (p) => (packThumbs[p.id] ??= renderPackCard(p, 160).toDataURL('image/png'));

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
  await renderTray();
  useSample(last);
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

async function nextArm() {
  const m = S.settings.mode;
  if (m === 'overlay' || m === 'reference') return m;
  const last = await db.get('kv', 'lastArm');
  return last === 'overlay' ? 'reference' : 'overlay';
}

/** Puts a sample (imported photo or Shot Pack) on the viewfinder and starts a measured round. */
async function useSample(sample, placeX) {
  if (!sample) return;
  if (S.mode !== 'sample') { S.mode = 'sample'; await setMode('sample'); }
  if (S.round) endRound();
  S.sample = sample;
  for (const el of document.querySelectorAll('.tcard')) el.classList.toggle('sel', el.querySelector(`[data-sample="${CSS.escape(sample.id)}"]`) != null || el.dataset.pack === sample.pack?.id);
  S.arm = await nextArm();
  await db.put('kv', S.arm, 'lastArm');
  unlockAudio();
  $('armBadge').innerHTML = (S.arm === 'overlay' ? icon('matchPose') : icon('reference')) + `<span>${esc(t(S.arm === 'overlay' ? 'armOverlay' : 'armReference'))}</span>`;

  let joints = sample.joints ? aspectFillJoints(sample.joints, sample.aspect, VIEW_ASPECT) : null;
  if (joints && placeX != null) joints = placeAt(joints, placeX);
  S.target = joints;

  // Overlay arm: the real person from the sample, cut out and semi-transparent, in place.
  const img = $('overlayImg');
  const ghost = sample.kind === 'import' ? sample.cutout || sample.blob : null;
  if (ghost && S.arm === 'overlay') { img.src = url(ghost); img.hidden = false; img.classList.toggle('cut', !!sample.cutout); }
  else img.hidden = true;
  img.style.opacity = $('opacity').value / 100;
  $('opacityWrap').hidden = !ghost || S.arm !== 'overlay';

  // Reference card: the full sample photo (small in overlay arm, the only guide in the control arm).
  $('refImg').src = sample.kind === 'pack' ? packThumb(sample.pack) : url(sample.blob);
  $('refCard').hidden = false;
  $('refCard').classList.toggle('control', S.arm === 'reference');
  $('refCard').classList.remove('big');
  $('autoToggle').hidden = S.arm !== 'overlay' || !S.target;
  renderAuto();
  startRound();
  if (S.arm === 'overlay' && S.target) ensureModel();
  setHint(S.arm === 'reference' ? 'reference' : S.target ? 'findPerson' : 'noTarget');
  drawOverlay(null);
}

function startRound() {
  S.round = db.uid(); S.roundTs = Date.now(); S.shot = false; S.firstAligned = false; S.firstPerson = false;
  S.alignedSince = null; S.smoother = new JointSmoother(); S.hints = new HintStabilizer();
  const v = $('video');
  db.log('round_start', { round: S.round, arm: S.arm, sampleKind: S.sample.kind, target: !!S.target, res: `${v.videoWidth}x${v.videoHeight}`, mirror: S.mirror });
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

// Hints for whoever holds the camera; with a mirrored front/laptop camera the person poses themself.
const SELF = { aimLeft: 'self_left', aimRight: 'self_right', aimUp: 'self_up', aimDown: 'self_down' };
function setHint(h, progress = 0) {
  const el = $('hint');
  if (h === undefined) { el.hidden = true; el.dataset.k = ''; ringProgress(0); return; }
  el.hidden = false;
  let key, ic = h, extra = '';
  if (h === null) { key = 'hint_aligned'; ic = 'aligned'; }
  else if (h === 'reference') { key = 'refHint'; ic = 'reference'; }
  else if (h === 'noTarget') { key = 'noPersonInSample'; ic = 'reference'; }
  else if (h === 'loading') { key = 'loadingModel'; ic = 'findPerson'; }
  else if (h === 'pickSample') { key = 'pickSampleHint'; ic = 'matchPose'; }
  else if (h === 'scanning') { key = 'scanning'; ic = 'sun'; }
  else if (h === 'matchPose' && S.limb) {
    // Name the limb by the side of the screen it's on, so nobody has to think about "their left".
    const j = S.target[LIMB_JOINTS[S.limb][0]];
    const screenLeft = j ? (S.mirror ? 1 - j.x : j.x) < 0.5 : true;
    key = S.limb.endsWith('Arm') ? 'hint_arm' : 'hint_leg';
    extra = t(screenLeft ? 'sideLeft' : 'sideRight');
  } else key = 'hint_' + (S.mirror && SELF[h] ? SELF[h] : h);
  const k = key + extra;
  if (el.dataset.k !== k) {
    el.dataset.k = k;
    el.innerHTML = icon(ic) + `<span>${esc(t(key, { side: extra }))}</span>`;
    el.classList.toggle('ok', h === null);
  }
  ringProgress(progress);
}
function ringProgress(p) {
  const pr = Math.max(0, Math.min(1, p));
  $('ring').style.strokeDashoffset = String(100 - pr * 100);
  $('ring').style.opacity = pr > 0.01 ? 1 : 0;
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

function loop() {
  const tick = (now) => {
    S.raf = requestAnimationFrame(tick);
    if (S.busy || !S.stream || !camVisible()) return;
    if (S.mode === 'compose') return sceneTick(now);
    if (S.mode !== 'sample' || S.arm !== 'overlay' || !S.target) return;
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
    S.limb = res.hint === 'matchPose' ? worstLimb(S.target, live) : null;
    if (DEBUG) DEBUG.textContent = `score ${res.score.toFixed(2)} raw ${res.hint ?? 'ok'} ${S.limb ?? ''}`;
    const hint = S.hints.update(res.hint);
    if (live && !S.firstPerson) { S.firstPerson = true; db.log('first_person', { round: S.round, ms: Date.now() - S.roundTs }); }
    let progress = res.score * 0.35;
    if (hint === null) {
      S.alignedSince ??= now;
      if (!S.firstAligned) { S.firstAligned = true; db.log('aligned', { round: S.round, ms: Date.now() - S.roundTs }); navigator.vibrate?.(20); }
      progress = Math.min(1, (now - S.alignedSince) / HOLD_MS);
      if (progress >= 1 && S.auto) burst('auto');
    } else S.alignedSince = null;
    setHint(hint, progress);
    drawOverlay(live, hint === null);
  };
  cancelAnimationFrame(S.raf);
  S.raf = requestAnimationFrame(tick);
}

function drawOverlay(live, ok) {
  const c = $('overlay'), ctx = c.getContext('2d');
  ctx.clearRect(0, 0, c.width, c.height);
  if (S.mode !== 'sample' || S.arm !== 'overlay' || !S.target) return;
  const photo = !$('overlayImg').hidden;
  // With a real-person ghost the skeleton is only a thin guide; packs keep the bold outline.
  drawSkeleton(ctx, S.target, c.width, c.height, {
    color: ok ? 'rgba(80,230,150,.95)' : photo ? 'rgba(255,255,255,.45)' : 'rgba(255,255,255,.85)',
    width: c.width * (photo ? 0.008 : 0.022), head: !photo,
  });
  if (S.limb && !ok) {
    const [a, b, d] = LIMB_JOINTS[S.limb];
    const part = {}; for (const k of [a, b, d]) if (S.target[k]) part[k] = S.target[k];
    ctx.save(); ctx.shadowColor = '#ff5c8a'; ctx.shadowBlur = 12;
    drawSkeleton(ctx, part, c.width, c.height, { color: '#ff5c8a', width: c.width * 0.026, head: false });
    ctx.restore();
  }
  if (live) drawSkeleton(ctx, live, c.width, c.height, { color: 'rgba(255,214,74,.9)', width: c.width * 0.007, head: false });
}

// ---------- help me frame ----------
function sceneTick(now) {
  if (now - S.lastScene < SCENE_EVERY_MS) return;
  S.lastScene = now;
  const c = cropFrame($('video'), S.scn ??= document.createElement('canvas'), 60);
  const px = c.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, c.width, c.height).data;
  const g = new Uint8Array(c.width * c.height);
  for (let i = 0, j = 0; j < g.length; i += 4, j++) g[j] = (px[i] * 77 + px[i + 1] * 150 + px[i + 2] * 29) >> 8;
  const light = analyzeLight(g, c.width, c.height);
  let person = null;
  if (S.model === 'ready') { try { person = pose.detectVideo(cropFrame($('video'), S.det ??= document.createElement('canvas'), 480)); } catch {} }
  const key = `${light.side}|${light.backlit}|${light.dark}|${person ? (person.leftKnee || person.rightKnee ? 'full' : 'half') : 'none'}`;
  if (key === S.scene) return;
  S.scene = key;
  renderSuggestions(light, person);
}

function renderSuggestions(light, person) {
  // Screen side of the light, for the words (the analysis runs on the unmirrored frame).
  const side = light.side && (S.mirror ? (light.side === 'left' ? 'right' : 'left') : light.side);
  const tip = light.dark ? t('sceneDark') : light.backlit ? t('sceneBacklit')
    : side ? t('sceneLight', { side: t(side === 'left' ? 'sideLeft' : 'sideRight'), third: t(side === 'left' ? 'sideLeft' : 'sideRight') })
    : t('sceneEven');
  $('hint').hidden = false; $('hint').dataset.k = 'scene';
  $('hint').innerHTML = icon('sun') + `<span>${esc(tip)}</span>`;
  // Two poses that fit what's in frame: full body if legs are visible, otherwise half-body / seated.
  const full = person && (person.leftKnee || person.rightKnee);
  const ids = full ? ['standing-full', 'walk-lookback'] : person ? ['half-hair', 'cafe-seated'] : ['standing-full', 'half-hair'];
  const x = suggestX(light);
  S.suggX = x;
  $('sugg').innerHTML = ids.map((id, i) => {
    const p = PACKS.find((q) => q.id === id);
    return `<button class="sc ${i ? '' : 'sel'}" data-suggest="${id}"><img alt="" src="${packThumb(p)}">
      <span><b>${esc(t(p.title))}</b>${esc(t(p.tip))}${i ? '' : `<em>${esc(t('recommended'))}</em>`}</span></button>`;
  }).join('');
}

// ---------- capture ----------
const nextFrame = (v) => new Promise((r) => {
  if (v.requestVideoFrameCallback) v.requestVideoFrameCallback(() => r()); else setTimeout(r, 40);
});

async function shutter() {
  unlockAudio();
  if (S.mode === 'sample' && S.sample) return burst('manual');
  return burst('photo');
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
    setHint(null, 1);
    $('hint').innerHTML = icon('aligned') + `<span>${esc(t('shooting'))}</span>`;
  }
  const b = { id: db.uid(), round: plain ? null : S.round, sampleId: plain ? null : S.sample.id, arm: plain ? 'photo' : S.arm, trigger, createdAt: Date.now(), expected: n, status: 'capturing', picks: [] };
  await db.put('bursts', b);
  click(); navigator.vibrate?.([15, 40, 15]);

  const frames = [];
  for (let i = 0; i < n; i++) {
    if (i) { await nextFrame(v); await nextFrame(v); } // ~2 frames apart -> ~0.4 s for 6 shots
    frames.push(cropFrame(v, document.createElement('canvas')));
    flash();
  }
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

  // Rank on small copies.
  showSheet('review');
  $('revNote').textContent = t('picking'); $('revTip').textContent = ''; $('shots').innerHTML = '';
  const scores = [];
  for (const c of frames) {
    const s = document.createElement('canvas');
    s.width = 480; s.height = Math.round(c.height * (480 / c.width));
    const sctx = s.getContext('2d', { willReadFrequently: true });
    sctx.drawImage(c, 0, 0, s.width, s.height);
    const px = sctx.getImageData(0, 0, s.width, s.height).data;
    const g = new Uint8Array(s.width * s.height);
    for (let i = 0, j = 0; j < g.length; i += 4, j++) g[j] = (px[i] * 77 + px[i + 1] * 150 + px[i + 2] * 29) >> 8;
    let poseScore = null;
    if (S.target) { try { const live = await pose.detectImage(s); poseScore = live ? align(S.target, live).score : 0; } catch {} }
    scores.push({ pose: poseScore, sharpness: sharpness(g, s.width, s.height), face: await pose.faceQuality(s) });
  }
  const picks = rank(scores, !!S.target);
  b.picks = picks; b.scores = scores; b.status = 'done';
  await db.put('bursts', b);
  db.log('picks', { burst: b.id, picks });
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

function renderAuto() {
  $('autoToggle').textContent = t(S.auto ? 'autoOn' : 'autoOff');
  $('autoToggle').classList.toggle('off', !S.auto);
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
async function openReview(burstId, fresh = false) {
  revokeUrls();
  const b = await db.get('bursts', burstId);
  const photos = await db.photosOf(burstId);
  const picks = b.picks || [];
  const kept = new Set(b.kept ?? picks);
  S.review = { b, photos, kept, picks, logged: !fresh && b.kept != null, files: [], fresh };
  $('revNote').textContent = fresh ? t('nailed') : t('recent');
  $('revTip').textContent = photos.length > 1 ? t('tapToKeep') : '';
  $('shots').innerHTML = photos.map((p, i) => `
    <div class="shot ${kept.has(i) ? 'kept' : ''}" data-i="${i}">
      <button class="tile" data-keep="${i}" aria-pressed="${kept.has(i)}"><img alt="" src="${url(p.blob)}"></button>
      ${picks.includes(i) && photos.length > 1 ? `<span class="star" title="${esc(t('recommended'))}">${icon('star')}</span>` : ''}
      <span class="check">${icon('aligned')}</span>
      <button class="zoom" data-zoom="${i}" aria-label="zoom">${icon('expand')}</button>
    </div>`).join('');
  const stamp = new Date(b.createdAt).toISOString().slice(0, 19).replace(/[:T]/g, '-');
  S.review.files = photos.map((p, i) => new File([p.blob], `shotlist-${stamp}-${i + 1}.jpg`, { type: 'image/jpeg' }));
  $('retake').hidden = !fresh;
  $('useAsSample').hidden = false;
  updateReviewButtons();
  showSheet('review');
}

function updateReviewButtons() {
  const r = S.review;
  $('saveKept').textContent = t('saveKept', { n: r.kept.size });
  $('saveKept').disabled = !r.kept.size;
}

function toggleKeep(i) {
  const r = S.review;
  r.kept.has(i) ? r.kept.delete(i) : r.kept.add(i);
  const el = document.querySelector(`.shot[data-i="${i}"]`);
  el.classList.toggle('kept', r.kept.has(i));
  el.querySelector('.tile').setAttribute('aria-pressed', r.kept.has(i));
  updateReviewButtons();
}

async function logKept() {
  const r = S.review; if (!r || r.b.arm === 'photo') return;
  const kept = [...r.kept].sort((a, b) => a - b);
  r.b.kept = kept;
  await db.put('bursts', r.b);
  if (!r.logged) { db.log('kept', { burst: r.b.id, kept, picks: r.picks }); r.logged = true; }
}

async function saveKept() {
  const r = S.review;
  const files = [...r.kept].sort((a, b) => a - b).map((i) => r.files[i]);
  if (!files.length) return;
  let method = 'download';
  if (navigator.canShare?.({ files })) {
    try { await navigator.share({ files }); method = 'share'; }
    catch (e) { if (e.name === 'AbortError') return; downloadFiles(files); toast(t('shareFallback')); }
  } else downloadFiles(files);
  db.log('export_saved', { burst: r.b.id, n: files.length, method });
  await logKept();
  toast(t('saved'));
}

/** Turns the first kept photo into a sample: your own demo shot for next time. */
async function useAsSample() {
  const r = S.review;
  const i = [...r.kept][0] ?? 0;
  await logKept();
  showSheet(null);
  await importFiles([r.files[i]]);
}

function downloadFiles(files) {
  files.forEach((f, i) => setTimeout(() => {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(f); a.download = f.name;
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  }, i * 350));
}

function openViewer(i) {
  const r = S.review, v = $('viewer');
  v.hidden = false; v.dataset.i = i;
  $('viewerImg').src = document.querySelector(`.shot[data-i="${i}"] img`).src;
  $('viewerKeep').textContent = t(r.kept.has(i) ? 'kept' : 'keep');
  $('viewerKeep').classList.toggle('on', r.kept.has(i));
}

async function closeSheets() {
  if (!$('review').hidden) await logKept();
  showSheet(null);
  if (S.mode === 'sample' && S.sample && !S.round) useSample(S.sample);
}

// ---------- settings & field results ----------
const fmtMs = (ms) => (ms == null ? '–' : (ms / 1000).toFixed(1) + ' s');
const pct = (x) => (x == null ? '–' : Math.round(x * 100) + '%');

async function renderSettings() {
  $('setLang').value = S.settings.lang;
  $('setMode').value = S.settings.mode;
  $('setBurst').value = String(S.settings.burst);
  const R = computeRisks(await db.all('events'));
  const rows = [
    ['r1', R.r1, t('r1m', { o: fmtMs(R.r1.overlayMedianMs), c: fmtMs(R.r1.controlMedianMs), no: R.r1.nOverlay, nc: R.r1.nControl })],
    ['r2', R.r2, t('r2m', { p: pct(R.r2.pctWithin30s), m: fmtMs(R.r2.medianAlignMs), n: R.r2.n })],
    ['r3', R.r3, t('r3m', { a: R.r3.auto, m: R.r3.manual, p: pct(R.r3.pctAuto) })],
    ['r4', R.r4, t('r4m', { s: R.r4.keptStarred, k: R.r4.kept, p: pct(R.r4.pct) })],
    ['r5', R.r5, t('r5m', { s: R.r5.saved, e: R.r5.expected, l: R.r5.lost, o: R.r5.orphans })],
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

async function exportFile(name, text, type) {
  const file = new File([text], name, { type });
  if (navigator.canShare?.({ files: [file] })) {
    try { await navigator.share({ files: [file] }); return; } catch (e) { if (e.name === 'AbortError') return; }
  }
  downloadFiles([file]);
}

const saveSettings = () => db.put('kv', S.settings, 'settings');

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
  $('trayCards').addEventListener('click', async (e) => {
    const s = e.target.closest('[data-sample]'), p = e.target.closest('[data-pack]'), d = e.target.closest('[data-del]');
    if (e.target.closest('#importBtn')) $('fileInput').click();
    else if (d) { if (S.sample?.id === d.dataset.del) { endRound(); S.sample = null; } await db.del('samples', d.dataset.del); renderTray(); }
    else if (s) useSample(await db.get('samples', s.dataset.sample));
    else if (p) useSample(packSample(p.dataset.pack));
  });
  $('sugg').addEventListener('click', (e) => {
    const s = e.target.closest('[data-suggest]');
    if (s) useSample(packSample(s.dataset.suggest), S.suggX);
  });
  for (const b of document.querySelectorAll('[data-mode]')) b.onclick = () => setMode(b.dataset.mode);
  $('shutter').onclick = shutter;
  $('flipBtn').onclick = async () => {
    if (S.demo) return; S.facing = S.facing === 'environment' ? 'user' : 'environment'; stopStream(); await startStream(); };
  $('autoToggle').onclick = () => { S.auto = !S.auto; renderAuto(); db.log('auto_toggle', { round: S.round, auto: S.auto }); };
  $('opacity').oninput = (e) => { $('overlayImg').style.opacity = e.target.value / 100; };
  $('refCard').onclick = () => { $('refCard').classList.toggle('big'); db.log('ref_toggle', { round: S.round }); };
  $('galleryBtn').onclick = openGallery;
  $('recent').addEventListener('click', (e) => { const b = e.target.closest('[data-burst]'); if (b) openReview(b.dataset.burst); });
  $('btnSettings').onclick = async () => { await renderSettings(); showSheet('settings'); };
  $('setBack').onclick = $('galBack').onclick = closeSheets;
  addEventListener('resize', sizeOverlay);
  document.addEventListener('visibilitychange', async () => {
    if (document.hidden && !S.busy) { endRound(); stopStream(); }
    else if (!document.hidden && !S.stream) { await startStream(); if (S.mode === 'sample' && S.sample) useSample(S.sample); }
  });

  $('shots').addEventListener('click', (e) => {
    const z = e.target.closest('[data-zoom]'), k = e.target.closest('[data-keep]');
    if (z) openViewer(+z.dataset.zoom); else if (k) toggleKeep(+k.dataset.keep);
  });
  $('saveKept').onclick = saveKept;
  $('useAsSample').onclick = useAsSample;
  $('retake').onclick = closeSheets;
  $('revBack').onclick = $('revDone').onclick = closeSheets;
  $('viewerClose').onclick = () => { $('viewer').hidden = true; };
  $('viewerKeep').onclick = () => { const i = +$('viewer').dataset.i; toggleKeep(i); openViewer(i); };

  $('setLang').onchange = async (e) => { S.settings.lang = e.target.value; setLang(detectLang(S.settings.lang)); applyTexts(); await saveSettings(); renderSettings(); setMode(S.mode); };
  $('setMode').onchange = async (e) => { S.settings.mode = e.target.value; await saveSettings(); };
  $('setBurst').onchange = async (e) => { S.settings.burst = +e.target.value; await saveSettings(); };
  $('exportLog').onclick = async () => {
    const ev = await db.all('events');
    exportFile(`shotlist-events-${Date.now()}.jsonl`, ev.map((x) => JSON.stringify(x)).join('\n') + '\n', 'application/x-ndjson');
  };
  $('exportSummary').onclick = async () => {
    const R = computeRisks(await db.all('events'));
    exportFile(`shotlist-summary-${Date.now()}.json`, JSON.stringify({ exportedAt: new Date().toISOString(), userAgent: navigator.userAgent, ...R }, null, 2), 'application/json');
  };
  let armed = 0;
  $('clearData').onclick = async () => {
    if (Date.now() - armed > 4000) { armed = Date.now(); toast(t('clearConfirm'), 4000); return; }
    await db.clearAll(); armed = 0; S.sample = null; toast(t('saved')); renderSettings(); updateGalleryThumb();
  };
}

const packSample = (id) => {
  const pack = PACKS.find((x) => x.id === id);
  return { id: 'pack:' + pack.id, kind: 'pack', pack, joints: pack.joints, aspect: VIEW_ASPECT };
};

async function init() {
  if (DEBUG) { document.body.append(DEBUG); window.__S = S; }
  try { const s = await db.get('kv', 'settings'); if (s) Object.assign(S.settings, s); } catch {}
  setLang(detectLang(S.settings.lang));
  applyTexts();
  bind();
  try { await recoverOrphans(); } catch (e) { console.warn(e); }
  db.log('app_open', { lang: document.documentElement.lang, standalone: matchMedia('(display-mode: standalone)').matches });
  navigator.storage?.persist?.().catch(() => {});
  const ios = /iP(hone|ad|od)/.test(navigator.userAgent);
  $('installTip').hidden = !ios || matchMedia('(display-mode: standalone)').matches;
  sizeOverlay();
  await setMode('photo');
  updateGalleryThumb();
  if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => {});
  await startStream();
  loop();
  setTimeout(() => ensureModel(), 300); // warm up so the first hand-off starts fast
}

init();
