import { t, setLang, detectLang } from './i18n.js';
import { PACKS, drawSkeleton, renderPackCard } from './packs.js';
import { align, aspectFillJoints, JointSmoother, HintStabilizer } from './posemath.js';
import { rank, sharpness } from './ranker.js';
import { computeRisks } from './metrics.js';
import * as db from './store.js';
import * as pose from './pose.js';

const $ = (id) => document.getElementById(id);
const VIEW_ASPECT = 3 / 4;       // viewfinder and saved photos are 3:4 portrait, like iPhone photos
const HOLD_MS = 500;             // aligned this long -> auto burst (same as iOS prototype)
const DETECT_EVERY_MS = 66;      // ~15 detections per second keeps phones cool
const DEBUG = new URLSearchParams(location.search).has('debug') ? Object.assign(document.createElement('div'), { className: 'debug' }) : null;

const S = {
  settings: { lang: 'auto', mode: 'alternate', burst: 6 },
  auto: true,
  sample: null, target: null, arm: 'overlay',
  round: null, roundTs: 0, shot: false, firstAligned: false, firstPerson: false,
  stream: null, raf: 0, lastDetect: 0, alignedSince: null, busy: false,
  smoother: new JointSmoother(), hints: new HintStabilizer(),
  model: 'idle', // idle | loading | ready | failed
  urls: [], review: null, wake: null, audio: null,
};

const ICONS = {
  back: '<path d="M15 5l-7 7 7 7"/>',
  gear: '<path d="M4 6h10M18 6h2M4 12h4M12 12h8M4 18h12"/><circle cx="16" cy="6" r="2"/><circle cx="10" cy="12" r="2"/><circle cx="18" cy="18" r="2"/>',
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
  star: '<path d="M12 3l2.7 5.6 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.9 1-6.1L3.2 9.5l6.1-.9z"/>',
  expand: '<path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
};
const icon = (n, cls = '') => `<svg class="ic ${cls}" viewBox="0 0 24 24" aria-hidden="true">${ICONS[n] || ''}</svg>`;
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

// ---------- screens ----------
function show(id) {
  for (const s of document.querySelectorAll('.screen')) s.hidden = s.id !== id;
  window.scrollTo(0, 0);
}

function toast(msg, ms = 2600) {
  const el = $('toast');
  el.textContent = msg; el.classList.add('on');
  clearTimeout(toast.h); toast.h = setTimeout(() => el.classList.remove('on'), ms);
}

function applyTexts() {
  for (const el of document.querySelectorAll('[data-i]')) el.textContent = t(el.dataset.i);
  for (const el of document.querySelectorAll('[data-icon]')) el.innerHTML = icon(el.dataset.icon);
}

function revokeUrls() { for (const u of S.urls) URL.revokeObjectURL(u); S.urls = []; }
const url = (blob) => { const u = URL.createObjectURL(blob); S.urls.push(u); return u; };

// ---------- home ----------
async function renderHome() {
  revokeUrls();
  const samples = (await db.all('samples')).sort((a, b) => b.createdAt - a.createdAt);
  $('samplesWrap').hidden = !samples.length;
  $('samples').innerHTML = samples.map((s) => `
    <div class="card">
      <button class="pick" data-sample="${esc(s.id)}"><img alt="" src="${url(s.blob)}"></button>
      <button class="del" data-del="${esc(s.id)}" aria-label="${esc(t('delete'))}">×</button>
    </div>`).join('');

  $('packs').innerHTML = PACKS.map((p) => `
    <button class="card pack" data-pack="${p.id}">
      <img alt="" src="${renderPackCard(p, 300).toDataURL('image/png')}">
      <span>${esc(t(p.title))}</span>
    </button>`).join('');

  const bursts = (await db.all('bursts')).sort((a, b) => b.createdAt - a.createdAt).slice(0, 12);
  $('recentWrap').hidden = !bursts.length;
  const items = [];
  for (const b of bursts) {
    const ph = await db.photosOf(b.id);
    if (!ph.length) continue;
    const cover = ph[b.picks?.[0] ?? 0] ?? ph[0];
    items.push(`<button class="card" data-burst="${esc(b.id)}">
      <img alt="" src="${url(cover.blob)}">
      <span>${new Date(b.createdAt).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}
      · ${esc(t('photos', { n: ph.length }))}${b.status === 'recovered' ? ' · ' + esc(t('recovered')) : ''}</span>
    </button>`);
  }
  $('recent').innerHTML = items.join('');
  show('home');
}

async function importFiles(files) {
  const list = [...files].filter((f) => f.type.startsWith('image/'));
  if (!list.length) return;
  toast(t('loadingModel'));
  let last;
  for (const f of list) {
    const bmp = await createImageBitmap(f);
    const scale = Math.min(1, 1600 / Math.max(bmp.width, bmp.height));
    const c = document.createElement('canvas');
    c.width = Math.round(bmp.width * scale); c.height = Math.round(bmp.height * scale);
    c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
    bmp.close?.();
    let joints = null;
    try { joints = await pose.detectImage(c); } catch (e) { console.warn(e); }
    const blob = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.9));
    last = { id: db.uid(), kind: 'import', blob, joints, aspect: c.width / c.height, createdAt: Date.now() };
    await db.put('samples', last);
    db.log('sample_import', { sample: last.id, person: !!joints });
  }
  if (list.length === 1) openCamera(last); else renderHome();
}

// ---------- camera ----------
async function startStream() {
  if (S.stream) return true;
  if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) { camMsg(t('camNeedsHttps')); return false; }
  camMsg(t('camStarting'));
  try {
    S.stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 4032 }, height: { ideal: 3024 } },
    });
  } catch (e) {
    console.warn(e);
    camMsg(t('camDenied'));
    return false;
  }
  const track = S.stream.getVideoTracks()[0];
  try { await track.applyConstraints({ advanced: [{ focusMode: 'continuous' }, { exposureMode: 'continuous' }] }); } catch {}
  const v = $('video');
  v.srcObject = S.stream;
  await v.play().catch(() => {});
  if (!v.videoWidth) await new Promise((r) => v.addEventListener('loadedmetadata', r, { once: true }));
  camMsg('');
  try { S.wake = await navigator.wakeLock?.request('screen'); } catch {}
  return true;
}

function stopStream() {
  cancelAnimationFrame(S.raf);
  S.stream?.getTracks().forEach((tr) => tr.stop());
  S.stream = null;
  $('video').srcObject = null;
  S.wake?.release?.().catch(() => {}); S.wake = null;
}

function camMsg(m) { $('camMsg').textContent = m; $('camMsg').hidden = !m; }

async function nextArm() {
  const m = S.settings.mode;
  if (m === 'overlay' || m === 'reference') return m;
  const last = await db.get('kv', 'lastArm');
  return last === 'overlay' ? 'reference' : 'overlay';
}

async function openCamera(sample) {
  S.sample = sample;
  S.arm = await nextArm();
  await db.put('kv', S.arm, 'lastArm');
  unlockAudio();
  show('camera');
  const cam = $('camera');
  cam.dataset.arm = S.arm;
  $('armBadge').innerHTML = (S.arm === 'overlay' ? icon('matchPose') : icon('reference')) + `<span>${esc(t(S.arm === 'overlay' ? 'armOverlay' : 'armReference'))}</span>`;

  // Overlay image (imported samples) or pack card (reference mode only).
  const img = $('overlayImg'), ref = $('refThumb');
  const src = sample.kind === 'pack' ? renderPackCard(sample.pack, 600).toDataURL('image/png') : url(sample.blob);
  if (sample.kind === 'pack') img.removeAttribute('src'); else img.src = src;
  img.hidden = sample.kind === 'pack' || S.arm !== 'overlay';
  ref.src = src; ref.hidden = S.arm !== 'reference'; ref.classList.remove('big');
  S.target = sample.joints ? aspectFillJoints(sample.joints, sample.aspect, VIEW_ASPECT) : null;
  $('opacityWrap').hidden = S.arm !== 'overlay' || sample.kind === 'pack';
  $('autoToggle').hidden = S.arm !== 'overlay' || !S.target;
  renderAuto();

  if (!(await startStream())) return;
  sizeOverlay();
  startRound();
  if (S.arm === 'overlay' && S.target) ensureModel();
  setHint(S.arm === 'reference' ? 'reference' : S.target ? 'findPerson' : 'noTarget');
  loop();
}

function startRound() {
  S.round = db.uid(); S.roundTs = Date.now(); S.shot = false; S.firstAligned = false; S.firstPerson = false;
  S.alignedSince = null; S.busy = false; S.smoother = new JointSmoother(); S.hints = new HintStabilizer();
  const v = $('video');
  db.log('round_start', { round: S.round, arm: S.arm, sampleKind: S.sample.kind, target: !!S.target, res: `${v.videoWidth}x${v.videoHeight}` });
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

function sizeOverlay() {
  const c = $('overlay'), r = $('vf').getBoundingClientRect(), d = devicePixelRatio || 1;
  c.width = Math.round(r.width * d); c.height = Math.round(r.height * d);
}

function setHint(h, progress = 0) {
  const el = $('hint');
  let key = h, ic = h;
  if (h === null) { key = 'hint_aligned'; ic = 'aligned'; }
  else if (h === 'reference') { key = 'refHint'; ic = 'reference'; }
  else if (h === 'noTarget') { key = 'noPersonInSample'; ic = 'reference'; }
  else if (h === 'loading') { key = 'loadingModel'; ic = 'findPerson'; }
  else key = 'hint_' + h;
  if (el.dataset.k !== key) {
    el.dataset.k = key;
    el.innerHTML = icon(ic) + `<span>${esc(t(key))}</span>`;
    el.classList.toggle('ok', h === null);
  }
  const pr = Math.max(0, Math.min(1, progress));
  $('ring').style.strokeDashoffset = String(100 - pr * 100);
  $('ring').style.opacity = pr > 0.01 ? 1 : 0;
}

function loop() {
  cancelAnimationFrame(S.raf);
  const tick = (now) => {
    S.raf = requestAnimationFrame(tick);
    if (S.busy || S.arm !== 'overlay' || !S.target) return;
    if (S.model !== 'ready') { if (S.model === 'loading') setHint('loading'); return; }
    if (now - S.lastDetect < DETECT_EVERY_MS) return;
    S.lastDetect = now;
    // Detect on the same 3:4 crop the photo will have, so out-of-view body parts don't count.
    let raw = null;
    try { raw = pose.detectVideo(cropFrame($('video'), S.det ??= document.createElement('canvas'), 480)); } catch (e) { console.warn(e); return; }
    const live = S.smoother.update(raw);
    const res = align(S.target, live);
    if (DEBUG) { DEBUG.textContent = `score ${res.score.toFixed(2)} raw ${res.hint ?? 'ok'}`; window.__live = live; }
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
  S.raf = requestAnimationFrame(tick);
  drawOverlay(null, false);
}

function drawOverlay(live, ok) {
  const c = $('overlay'), ctx = c.getContext('2d');
  ctx.clearRect(0, 0, c.width, c.height);
  if (S.arm !== 'overlay') return;
  if (S.target) {
    drawSkeleton(ctx, S.target, c.width, c.height, { color: ok ? 'rgba(80,230,150,.95)' : 'rgba(255,255,255,.85)', width: c.width * 0.022 });
  }
  if (live) drawSkeleton(ctx, live, c.width, c.height, { color: 'rgba(255,92,138,.9)', width: c.width * 0.008, head: false });
}

/** Draws the centre 3:4 crop of the video into canvas c (optionally scaled to width w). */
function cropFrame(v, c, w) {
  const vw = v.videoWidth, vh = v.videoHeight;
  let sw = vw, sh = vh;
  if (vw / vh > VIEW_ASPECT) sw = Math.round(vh * VIEW_ASPECT); else sh = Math.round(vw / VIEW_ASPECT);
  const ow = w ? Math.min(w, sw) : sw, oh = Math.round(ow / VIEW_ASPECT);
  if (c.width !== ow || c.height !== oh) { c.width = ow; c.height = oh; }
  c.getContext('2d').drawImage(v, (vw - sw) >> 1, (vh - sh) >> 1, sw, sh, 0, 0, ow, oh);
  return c;
}

const nextFrame = (v) => new Promise((r) => {
  if (v.requestVideoFrameCallback) v.requestVideoFrameCallback(() => r()); else setTimeout(r, 40);
});

async function burst(trigger) {
  if (S.busy || !S.stream) return;
  S.busy = true;
  const v = $('video');
  const n = S.settings.burst;
  const ms = Date.now() - S.roundTs;
  db.log('burst', { round: S.round, arm: S.arm, trigger, ms, expected: n });
  S.shot = true;
  const b = { id: db.uid(), round: S.round, sampleId: S.sample.id, arm: S.arm, trigger, createdAt: Date.now(), expected: n, status: 'capturing', picks: [] };
  await db.put('bursts', b);
  setHint(null, 1);
  $('hint').innerHTML = icon('aligned') + `<span>${esc(t('shooting'))}</span>`;
  click(); navigator.vibrate?.([15, 40, 15]);

  // 3:4 crop of the video frame, at the largest size the stream gives.
  const frames = [];
  for (let i = 0; i < n; i++) {
    await nextFrame(v); await nextFrame(v); // ~2 frames apart -> ~0.4 s for 6 shots
    frames.push(cropFrame(v, document.createElement('canvas')));
    flash();
  }
  const sw = frames[0].width, sh = frames[0].height;
  for (let i = 0; i < n; i++) {
    const blob = await new Promise((r) => frames[i].toBlob(r, 'image/jpeg', 0.92));
    if (blob) await db.put('photos', { id: `${b.id}:${i}`, burstId: b.id, idx: i, blob, w: sw, h: sh });
  }
  const saved = await db.countPhotos(b.id);
  db.log('burst_saved', { burst: b.id, expected: n, saved });
  b.status = 'saved'; await db.put('bursts', b);
  endRound();
  stopStream();

  // Rank on small copies.
  show('review');
  $('revNote').textContent = t('picking');
  $('shots').innerHTML = '';
  const scores = [];
  for (const c of frames) {
    const s = document.createElement('canvas');
    const k = 480 / c.width;
    s.width = 480; s.height = Math.round(c.height * k);
    const sctx = s.getContext('2d', { willReadFrequently: true });
    sctx.drawImage(c, 0, 0, s.width, s.height);
    const px = sctx.getImageData(0, 0, s.width, s.height).data;
    const g = new Uint8Array(s.width * s.height);
    for (let i = 0, j = 0; j < g.length; i += 4, j++) g[j] = (px[i] * 77 + px[i + 1] * 150 + px[i + 2] * 29) >> 8;
    let poseScore = null, face = null;
    if (S.target && S.model === 'ready') {
      try { const live = await pose.detectImage(s); poseScore = live ? align(S.target, live).score : 0; } catch {}
    }
    face = await pose.faceQuality(s);
    scores.push({ pose: poseScore, sharpness: sharpness(g, s.width, s.height), face });
  }
  const picks = rank(scores, !!S.target);
  b.picks = picks; b.scores = scores; b.status = 'done';
  await db.put('bursts', b);
  db.log('picks', { burst: b.id, picks });
  S.busy = false;
  openReview(b.id, true);
}

function flash() {
  const f = $('flash');
  f.classList.remove('on'); void f.offsetWidth; f.classList.add('on');
}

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

function leaveCamera() {
  if (S.busy) return;
  endRound();
  stopStream();
  renderHome();
}

// ---------- review ----------
async function openReview(burstId, fresh = false) {
  revokeUrls();
  const b = await db.get('bursts', burstId);
  const photos = await db.photosOf(burstId);
  const picks = b.picks || [];
  const kept = new Set(b.kept ?? picks);
  S.review = { b, photos, kept, picks, logged: false, files: [] };
  $('revNote').textContent = fresh ? t('nailed') : '';
  $('revTip').textContent = t('tapToKeep');
  $('shots').innerHTML = photos.map((p, i) => `
    <div class="shot ${kept.has(i) ? 'kept' : ''}" data-i="${i}">
      <button class="tile" data-keep="${i}" aria-pressed="${kept.has(i)}"><img alt="" src="${url(p.blob)}"></button>
      ${picks.includes(i) ? `<span class="star" title="${esc(t('recommended'))}">${icon('star')}</span>` : ''}
      <span class="check">${icon('aligned')}</span>
      <button class="zoom" data-zoom="${i}" aria-label="zoom">${icon('expand')}</button>
    </div>`).join('');
  const stamp = new Date(b.createdAt).toISOString().slice(0, 19).replace(/[:T]/g, '-');
  S.review.files = photos.map((p, i) => new File([p.blob], `shotlist-${stamp}-${i + 1}.jpg`, { type: 'image/jpeg' }));
  $('retake').hidden = !S.sample || S.sample.id !== b.sampleId;
  updateReviewButtons();
  show('review');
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
  const r = S.review; if (!r) return;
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
    catch (e) { if (e.name === 'AbortError') return; method = 'download'; downloadFiles(files); toast(t('shareFallback')); }
  } else downloadFiles(files);
  db.log('export_saved', { burst: r.b.id, n: files.length, method });
  r.logged = false; // log the final kept set for this save
  await logKept();
  toast(t('saved'));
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
  v.hidden = false;
  v.dataset.i = i;
  $('viewerImg').src = document.querySelector(`.shot[data-i="${i}"] img`).src;
  $('viewerKeep').textContent = t(r.kept.has(i) ? 'kept' : 'keep');
  $('viewerKeep').classList.toggle('on', r.kept.has(i));
}

// ---------- settings & field results ----------
const fmtMs = (ms) => (ms == null ? '–' : (ms / 1000).toFixed(1) + ' s');
const pct = (x) => (x == null ? '–' : Math.round(x * 100) + '%');

async function renderSettings() {
  $('setLang').value = S.settings.lang;
  $('setMode').value = S.settings.mode;
  $('setBurst').value = String(S.settings.burst);
  const events = await db.all('events');
  const R = computeRisks(events);
  const rows = [
    ['r1', R.r1, t('r1m', { o: fmtMs(R.r1.overlayMedianMs), c: fmtMs(R.r1.controlMedianMs), no: R.r1.nOverlay, nc: R.r1.nControl })],
    ['r2', R.r2, t('r2m', { p: pct(R.r2.pctWithin30s), m: fmtMs(R.r2.medianAlignMs), n: R.r2.n })],
    ['r3', R.r3, t('r3m', { a: R.r3.auto, m: R.r3.manual, p: pct(R.r3.pctAuto) })],
    ['r4', R.r4, t('r4m', { s: R.r4.keptStarred, k: R.r4.kept, p: pct(R.r4.pct) })],
    ['r5', R.r5, t('r5m', { s: R.r5.saved, e: R.r5.expected, l: R.r5.lost, o: R.r5.orphans })],
  ];
  $('risks').innerHTML = rows.map(([k, r, m], i) => `
    <li class="risk ${r.status}">
      <span class="num">${i + 1}</span>
      <div><b>${esc(t(k))}</b><p>${esc(m)}</p></div>
      <span class="badge">${esc(t(r.status === 'na' ? 'notEnough' : r.status))}</span>
    </li>`).join('');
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

async function saveSettings() {
  await db.put('kv', S.settings, 'settings');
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
  $('home').addEventListener('click', async (e) => {
    const s = e.target.closest('[data-sample]'), p = e.target.closest('[data-pack]');
    const d = e.target.closest('[data-del]'), b = e.target.closest('[data-burst]');
    if (d) { await db.del('samples', d.dataset.del); renderHome(); }
    else if (s) openCamera(await db.get('samples', s.dataset.sample));
    else if (p) {
      const pack = PACKS.find((x) => x.id === p.dataset.pack);
      openCamera({ id: 'pack:' + pack.id, kind: 'pack', pack, joints: pack.joints, aspect: VIEW_ASPECT });
    } else if (b) { S.sample = null; openReview(b.dataset.burst); }
  });
  $('btnSettings').onclick = async () => { await renderSettings(); show('settings'); };
  $('setBack').onclick = () => renderHome();
  $('camBack').onclick = leaveCamera;
  $('shutter').onclick = () => { unlockAudio(); burst('manual'); };
  $('autoToggle').onclick = () => { S.auto = !S.auto; renderAuto(); db.log('auto_toggle', { round: S.round, auto: S.auto }); };
  $('opacity').oninput = (e) => { $('overlayImg').style.opacity = e.target.value / 100; };
  $('refThumb').onclick = () => { $('refThumb').classList.toggle('big'); db.log('ref_toggle', { round: S.round }); };
  addEventListener('resize', () => { if (!$('camera').hidden) sizeOverlay(); });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden && !$('camera').hidden && !S.busy) { endRound(); stopStream(); }
    else if (!document.hidden && !$('camera').hidden && !S.stream && S.sample) openCamera(S.sample);
  });

  $('shots').addEventListener('click', (e) => {
    const z = e.target.closest('[data-zoom]'), k = e.target.closest('[data-keep]');
    if (z) openViewer(+z.dataset.zoom); else if (k) toggleKeep(+k.dataset.keep);
  });
  $('saveKept').onclick = saveKept;
  $('retake').onclick = async () => { await logKept(); openCamera(S.sample); };
  $('revBack').onclick = $('revDone').onclick = async () => { await logKept(); renderHome(); };
  $('viewerClose').onclick = () => { $('viewer').hidden = true; };
  $('viewerKeep').onclick = () => { const i = +$('viewer').dataset.i; toggleKeep(i); openViewer(i); };

  $('setLang').onchange = async (e) => { S.settings.lang = e.target.value; setLang(detectLang(S.settings.lang)); applyTexts(); await saveSettings(); renderSettings(); };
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
    await db.clearAll(); armed = 0; toast(t('saved')); renderSettings();
  };
}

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
  await renderHome();
  if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => {});
  // Warm up the pose model in the background so the first hand-off starts fast.
  setTimeout(() => ensureModel(), 300);
}

init();
