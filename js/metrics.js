// Turns the event log into the five-risk field results. Pure module, unit-tested.

const median = (a) => {
  if (!a.length) return null;
  const s = [...a].sort((x, y) => x - y), m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

export const MIN_N = 5; // below this a risk shows "not enough data"

/** events: [{event, ts(ms), round?, ...}] */
export function computeRisks(events) {
  const rounds = new Map();
  for (const e of events) {
    if (e.event === 'round_start') rounds.set(e.round, { arm: e.arm, start: e.ts, aligned: null, shot: null, trigger: null, ended: false });
    const r = rounds.get(e.round);
    if (!r) continue;
    if (e.event === 'aligned' && r.aligned == null) r.aligned = e.ms;
    if (e.event === 'burst' && r.shot == null) { r.shot = e.ms; r.trigger = e.trigger; }
    if (e.event === 'round_end') r.ended = true;
  }
  const all = [...rounds.values()];
  const overlay = all.filter((r) => r.arm === 'overlay');
  const control = all.filter((r) => r.arm === 'reference');

  // 1. Overlay faster than looking at a screenshot.
  const oT = overlay.filter((r) => r.shot != null).map((r) => r.shot);
  const cT = control.filter((r) => r.shot != null).map((r) => r.shot);
  const mO = median(oT), mC = median(cT);
  const r1 = { overlayMedianMs: mO, controlMedianMs: mC, nOverlay: oT.length, nControl: cT.length,
    status: oT.length < MIN_N || cT.length < MIN_N ? 'na' : mO < mC * 0.8 ? 'go' : 'nogo' };

  // 2. First-time holder aligns without help: % of finished overlay rounds aligned within 30 s.
  const fin = overlay.filter((r) => r.ended || r.shot != null);
  const within = fin.filter((r) => r.aligned != null && r.aligned <= 30000).length;
  const aT = fin.filter((r) => r.aligned != null).map((r) => r.aligned);
  const pct2 = fin.length ? within / fin.length : null;
  const r2 = { medianAlignMs: median(aT), pctWithin30s: pct2, n: fin.length,
    status: fin.length < MIN_N ? 'na' : pct2 >= 0.8 ? 'go' : 'nogo' };

  // 3. Auto burst neither misses nor misfires: share of overlay bursts that were automatic.
  const bursts = events.filter((e) => e.event === 'burst' && e.arm === 'overlay');
  const auto = bursts.filter((e) => e.trigger === 'auto').length;
  const pct3 = bursts.length ? auto / bursts.length : null;
  const r3 = { auto, manual: bursts.length - auto, pctAuto: pct3, n: bursts.length,
    status: bursts.length < MIN_N ? 'na' : pct3 >= 0.7 ? 'go' : 'nogo' };

  // 4. Auto-pick is accurate: share of kept photos that were starred.
  let kept = 0, keptStarred = 0;
  for (const e of events.filter((x) => x.event === 'kept')) {
    kept += e.kept.length;
    keptStarred += e.kept.filter((i) => e.picks.includes(i)).length;
  }
  const pct4 = kept ? keptStarred / kept : null;
  const r4 = { kept, keptStarred, pct: pct4, n: kept, status: kept < MIN_N ? 'na' : pct4 >= 0.8 ? 'go' : 'nogo' };

  // 5. No photo is ever lost.
  let expected = 0, saved = 0, orphans = 0;
  for (const e of events) {
    if (e.event === 'burst_saved') { expected += e.expected; saved += e.saved; }
    if (e.event === 'orphan') { orphans++; expected += e.expected; saved += e.saved; }
  }
  const lost = expected - saved;
  const r5 = { expected, saved, lost, orphans, n: expected,
    status: expected === 0 ? 'na' : lost === 0 ? 'go' : 'nogo' };

  return { r1, r2, r3, r4, r5, rounds: all.length };
}
