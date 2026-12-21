// PRD v3 §6 field numbers from the event log. Pure module, unit-tested.

const median = (a) => {
  if (!a.length) return null;
  const s = [...a].sort((x, y) => x - y), m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
export const MIN_N = 5;

export function computeV3(events) {
  const shown = events.filter((e) => e.event === 'plans_shown').length;
  const used = events.filter((e) => e.event === 'plan_used').length;
  const pctPlan = shown ? used / shown : null;
  const m1 = { shown, used, pct: pctPlan, status: shown < MIN_N ? 'na' : pctPlan >= 0.5 ? 'go' : 'nogo' };

  const bursts = events.filter((e) => e.event === 'picks');
  const firstKept = events.filter((e) => e.event === 'kept' && e.first != null && e.kept.includes(e.first)).length;
  const pctFirst = bursts.length ? firstKept / bursts.length : null;
  const m2 = { bursts: bursts.length, firstKept, pct: pctFirst, status: bursts.length < MIN_N ? 'na' : pctFirst >= 0.4 ? 'go' : 'nogo' };

  const rounds = new Map();
  for (const e of events) {
    if (e.event === 'round_start') rounds.set(e.round, { arm: e.arm, shot: null, explain: 0 });
    const r = rounds.get(e.round);
    if (!r) continue;
    if (e.event === 'burst' && r.shot == null) r.shot = e.ms;
    if (e.event === 'explain') r.explain++;
  }
  const all = [...rounds.values()].filter((r) => r.shot != null);
  const ov = all.filter((r) => r.arm === 'overlay'), ref = all.filter((r) => r.arm === 'reference');
  const mO = median(ov.map((r) => r.shot)), mR = median(ref.map((r) => r.shot));
  const m3 = { overlayMs: mO, referenceMs: mR, nO: ov.length, nR: ref.length,
    status: ov.length < MIN_N || ref.length < MIN_N ? 'na' : mO < mR ? 'go' : 'nogo' };

  const exp = median(ov.map((r) => r.explain));
  const m4 = { median: exp, n: ov.length, status: ov.length < MIN_N ? 'na' : exp <= 1 ? 'go' : 'nogo' };

  let expected = 0, saved = 0, orphans = 0;
  for (const e of events) {
    if (e.event === 'burst_saved') { expected += e.expected; saved += e.saved; }
    if (e.event === 'orphan') { orphans++; expected += e.expected; saved += e.saved; }
  }
  const m5 = { expected, saved, lost: expected - saved, orphans, status: expected === 0 ? 'na' : expected === saved ? 'go' : 'nogo' };
  return { m1, m2, m3, m4, m5 };
}
