// Field numbers from the event log, as listed in the product memory (2026-12-21, test prep 07):
// prep time, extra instructions after hand-off, time to the first photo worth keeping, retakes,
// top pick kept, nothing lost. Rounds are "planned" (AI help me shoot) or "direct" (just shoot). Pure, unit-tested.

const median = (a) => {
  if (!a.length) return null;
  const s = [...a].sort((x, y) => x - y), m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
export const MIN_N = 5;

export function computeField(events) {
  const rounds = new Map();
  for (const e of events) {
    if (e.event === 'round_start') rounds.set(e.round, { ts: e.ts, planned: false, handoff: null, explain: 0, shots: 0, keep: null });
    const r = rounds.get(e.round);
    if (!r) continue;
    if (e.event === 'plans_shown' && !r.planned) { r.planned = true; r.planTs = e.ts; }
    if (e.event === 'handoff' && r.handoff == null) r.handoff = e.ts;
    if (e.event === 'explain') r.explain++;
    if (e.event === 'shot') r.shots++;
    if (e.event === 'kept' && e.kept?.length && r.keep == null) r.keep = e.ts;
  }
  const all = [...rounds.values()].filter((r) => r.shots > 0);
  const planned = all.filter((r) => r.planned), direct = all.filter((r) => !r.planned);
  const kept = (list) => list.filter((r) => r.keep != null);

  const prep = median(planned.filter((r) => r.handoff).map((r) => r.handoff - r.planTs));
  const explain = median(planned.map((r) => r.explain));
  const tP = median(kept(planned).map((r) => r.keep - r.ts)), tD = median(kept(direct).map((r) => r.keep - r.ts));
  const reP = median(kept(planned).map((r) => r.shots - 1)), reD = median(kept(direct).map((r) => r.shots - 1));

  const picks = events.filter((e) => e.event === 'picks').length;
  const firstKept = events.filter((e) => e.event === 'kept' && e.first != null && e.kept.includes(e.first)).length;

  let expected = 0, saved = 0, orphans = 0;
  for (const e of events) {
    if (e.event === 'burst_saved') { expected += e.expected; saved += e.saved; }
    if (e.event === 'orphan') { orphans++; expected += e.expected; saved += e.saved; }
  }
  const st = (n, ok) => (n < MIN_N ? 'na' : ok ? 'go' : 'nogo');
  return {
    prep: { ms: prep, n: planned.length, status: 'info' },
    explain: { median: explain, n: planned.length, status: st(planned.length, explain <= 1) },
    timeToKeep: { plannedMs: tP, directMs: tD, nP: kept(planned).length, nD: kept(direct).length,
      status: st(Math.min(kept(planned).length, kept(direct).length), tP <= tD) },
    retakes: { planned: reP, direct: reD, status: st(Math.min(kept(planned).length, kept(direct).length), reP <= reD) },
    firstPick: { kept: firstKept, of: picks, pct: picks ? firstKept / picks : null, status: st(picks, firstKept / picks >= 0.4) },
    lost: { expected, saved, lost: expected - saved, orphans, status: expected === 0 ? 'na' : expected === saved ? 'go' : 'nogo' },
  };
}
