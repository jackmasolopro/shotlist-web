// On-device pose + face checks with Google MediaPipe (WASM). Model files are served by this site;
// frames never leave the browser.
import { fromMediaPipe } from './posemath.js';

const base = new URL('../vendor/', import.meta.url).href;
let mp, fileset, video, still, face, cpuOnly = false;

/** Some browsers create the GPU detector but then fail on every frame; switch to CPU and rebuild. */
export function useCPU() { cpuOnly = true; video = null; still = null; face = null; }

// MediaPipe tries to post usage logs to a Google endpoint. The page's CSP blocks it anyway; answer it locally so
// nothing is attempted and the console stays clean. Frames and photos were never part of it.
const realFetch = globalThis.fetch.bind(globalThis);
globalThis.fetch = (u, o) => (String(u?.url ?? u).includes('odml.pa.googleapis.com') ? Promise.resolve(new Response(null, { status: 204 })) : realFetch(u, o));

async function lib() {
  mp ??= await import(base + 'mediapipe/vision_bundle.mjs');
  fileset ??= await mp.FilesetResolver.forVisionTasks(base + 'mediapipe/wasm');
  return mp;
}

async function make(Task, model, runningMode, extra = {}) {
  const m = await lib();
  for (const delegate of cpuOnly ? ['CPU'] : ['GPU', 'CPU']) {
    try {
      return await m[Task].createFromOptions(fileset, {
        baseOptions: { modelAssetPath: base + 'models/' + model, delegate },
        runningMode, ...extra,
      });
    } catch (e) {
      if (delegate === 'CPU') throw e;
    }
  }
}

const POSE = 'pose_landmarker_lite.task';

/** Loads the live (VIDEO) detector. Resolves when ready. */
export async function loadLive() {
  if (!video) {
    video = await make('PoseLandmarker', POSE, 'VIDEO', { numPoses: 1 });
    // The first inference compiles shaders and can freeze the page for a second or more: do it now, not at hand-off.
    try { const c = document.createElement('canvas'); c.width = c.height = 64; c.getContext('2d').fillRect(0, 0, 64, 64); lastTs = Math.max(performance.now(), lastTs + 1); video.detectForVideo(c, lastTs); } catch {}
  }
  return video;
}

let lastTs = 0;
/** Detects joints in a live frame (a canvas holding the current crop). Returns normalized joints or null. */
export function detectVideo(el) {
  if (!video || !el.width) return null;
  const ts = Math.max(performance.now(), lastTs + 1);
  lastTs = ts;
  const r = video.detectForVideo(el, ts);
  return fromMediaPipe(r.landmarks?.[0]);
}

/** Detects joints in a still image/canvas (sample import, burst ranking). Reuses the live detector when it is
 *  loaded: every MediaPipe task is its own ~15 MB WASM instance, and phones run out of memory fast. */
export async function detectImage(img) {
  if (video && img.width) {
    try {
      const ts = Math.max(performance.now(), lastTs + 1); lastTs = ts;
      return fromMediaPipe(video.detectForVideo(img, ts).landmarks?.[0]);
    } catch {}
  }
  return (await detectWithMask(img, false)).joints;
}

/** Joints plus a person mask (Float32 0..1, mask.w x mask.h) for cutting the person out of a sample. */
export async function detectWithMask(img, wantMask = true) {
  still ??= make('PoseLandmarker', POSE, 'IMAGE', { numPoses: 1, outputSegmentationMasks: true });
  const d = await still;
  const r = d.detect(img);
  let mask = null;
  const m = r.segmentationMasks?.[0];
  if (m) {
    if (wantMask) mask = { w: m.width, h: m.height, data: m.getAsFloat32Array().slice() };
    m.close();
  }
  return { joints: fromMediaPipe(r.landmarks?.[0]), mask };
}

/** Eyes-open score 0..1 from face blendshapes, or null if no face. Never scores looks. */
export async function faceQuality(img) {
  try {
    face ??= make('FaceLandmarker', 'face_landmarker.task', 'IMAGE', { numFaces: 1, outputFaceBlendshapes: true });
    const d = await face;
    const bs = d.detect(img).faceBlendshapes?.[0]?.categories;
    if (!bs) return null;
    const v = (n) => bs.find((c) => c.categoryName === n)?.score ?? 0;
    return Math.max(0, 1 - Math.max(v('eyeBlinkLeft'), v('eyeBlinkRight')));
  } catch {
    return null;
  }
}

let objects = null;
/** Things in the scene a person can stand next to (for "stand left of the boat"), on-device. Labels are COCO names. */
export async function detectObjects(img) {
  try {
    objects ??= make('ObjectDetector', 'efficientdet_lite2.tflite', 'IMAGE', { scoreThreshold: 0.3, maxResults: 8 });
    const d = await objects;
    const W = img.width, H = img.height;
    return (d.detect(img).detections || []).map((x) => {
      const b = x.boundingBox, c = x.categories?.[0];
      return { label: c?.categoryName, score: c?.score ?? 0, x0: b.originX / W, y0: b.originY / H, x1: (b.originX + b.width) / W, y1: (b.originY + b.height) / H };
    }).filter((o) => o.label);
  } catch (e) {
    console.warn(e);
    return [];
  }
}
