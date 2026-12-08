// Assemble the radar: score every rankable protocol, rank by implied value, write farm plans, the ledger and
// the data the dashboard reads. Everything here is a function of the snapshot's bytes.
import { bootstrapRanks, BUCKETS, bucketOf, fitModel, nearestComps, score, TERM_LABEL } from './model.ts';
import type { Bucket, Model, Protocol, Snapshot, Term } from './model.ts';
import { econ, planFor, stepText } from './farm.ts';

export const DEFAULTS = { deposit: 1000, drop: 0.2, weeks: 13 };

export interface BoardRow {
  slug: string; name: string; rank: number; implied_value_usd: number; farm_steps: string[];
  tier: string; category: string | null; chains: string[]; tvl_usd: number; change_7d: number | null; age_years: number | null;
  token_odds: number; launch_value_usd: number; implied_range_p25_p75: [number, number]; verdict: string; net_usd: number; net_per_hour_usd: number;
  rank_range_p10_p90: [number, number]; rank_median_boot: number; plan_hours: number; risk_flags: string[];
  sensitivity_ranks: { tvl_down_30pct: number; growth_zero: number; age_plus_1y: number };
  rank_under_stress: number; tvl_break_pct: number | null; fragility: 'sturdy' | 'exposed' | 'brittle';
}

/** FNV-1a (32-bit) over the UTF-8 bytes of a string, as 8 hex digits. The page runs the identical function. */
export function fnv1a(text: string): string {
  let h = 0x811c9dc5;
  for (const b of Buffer.from(text, 'utf8')) { h ^= b; h = Math.imul(h, 0x01000193) >>> 0; }
  return h.toString(16).padStart(8, '0');
}
/** The canonical text the checksum covers: one JSON array [slug, rank, implied] per row in rank order. */
export const canonical = (rows: { s: string; k: number; v: number }[]): string => rows.map((r) => JSON.stringify([r.s, r.k, r.v])).join('\n');

const r3 = (x: number): number => Math.round(x * 1000) / 1000;
const r4 = (x: number): number => Math.round(x * 10000) / 10000;
const TIER: Record<string, string> = { watch: 'W', early: 'E', off: 'O', bridge: 'U', lst: 'U', cex: 'U', ver: 'U' };
/** Why an unlikely-cohort protocol is priced but expected to stay tokenless (shown on the board, never hidden). */
const UNLIKELY: Partial<Record<Bucket, string>> = {
  bridge: 'bridge product: value accrues to the chains it connects, a native token is unlikely',
  lst: 'liquid staking / restaking: the yield token already trades, a second launch token is unlikely',
  cex: 'exchange product: any token would be the exchange token, not a new launch',
  ver: 'versioned or wrapped product: a reissue of an existing protocol, priced for completeness',
};

export function buildRadar(snap: Snapshot): { board: BoardRow[]; data: unknown; model: Model } {
  const watch = new Set(snap.watchlist);
  const model = fitModel(snap);
  const counts = new Map<Bucket, number>(BUCKETS.map((b) => [b.k, 0]));
  const scored: { p: Protocol; b: Bucket; s: ReturnType<typeof score> }[] = [];
  const unlikely: { p: Protocol; b: Bucket; s: ReturnType<typeof score> }[] = [];
  for (const p of snap.protocols) {
    const b = bucketOf(p, watch, snap.floor_usd);
    counts.set(b, counts.get(b)! + 1);
    // The board ranks launch candidates (watch/early/off). The unlikely cohort (bridge/lst/cex/ver) is
    // priced separately below: exchanges and wrapped products would otherwise top the board on custody
    // TVL alone, which is exactly the confusion the house screen exists to prevent.
    if (b === 'watch' || b === 'early' || b === 'off') scored.push({ p, b, s: score(model, p) });
    else if (b === 'bridge' || b === 'lst' || b === 'cex' || b === 'ver') unlikely.push({ p, b, s: score(model, p) });
  }
  scored.sort((a, b) => b.s.implied - a.s.implied || (a.p.slug < b.p.slug ? -1 : 1));

  // Bootstrap rank ranges: where each protocol lands when the comps and peers are resampled and both
  // models refit (the same seeded refits behind the standard errors). A wide range is the radar saying
  // the neighbours are not separable; the point rank never hides that.
  const rankRanges = bootstrapRanks(model, scored.map((x) => x.p));
  // Sensitivity: the rank each protocol would take if one input moved against it (TVL -30%, growth to
  // zero, one more year with no token), every other row held at its scored value.
  const impliedSorted = scored.map((x) => x.s.implied);
  const rankOf = (v: number, self: number): number => 1 + impliedSorted.filter((x, i) => x > v && i !== self).length;
  const sensOf = (p: Protocol, self: number): BoardRow['sensitivity_ranks'] => {
    const minusYear = p.listed_at ? new Date(Date.parse(p.listed_at) - 31_557_600_000).toISOString().slice(0, 10) : null;
    return {
      tvl_down_30pct: rankOf(score(model, { ...p, tvl_usd: Math.round(p.tvl_usd * 0.7) }).implied, self),
      growth_zero: rankOf(score(model, { ...p, change_7d: p.change_7d === null ? null : 0 }).implied, self),
      age_plus_1y: rankOf(score(model, { ...p, listed_at: minusYear }).implied, self),
    };
  };
  // Rank stress test: the measured breaking point behind "what breaks this rank". For each row we find
  // the smallest TVL drop (bisected) that pushes its rank down 10+ places with the rest of the board held
  // still, plus the rank under the combined all-against scenario (TVL -30%, growth to zero, one more
  // tokenless year at once). A rank that breaks on a small drop is brittle: its neighbours are within
  // noise of it, and the board says so with a number instead of a shrug.
  const stressRankOf = (p: Protocol, self: number): number => {
    const minusYear = p.listed_at ? new Date(Date.parse(p.listed_at) - 31_557_600_000).toISOString().slice(0, 10) : null;
    return rankOf(score(model, { ...p, tvl_usd: Math.round(p.tvl_usd * 0.7), change_7d: p.change_7d === null ? null : 0, listed_at: minusYear }).implied, self);
  };
  const breakPctOf = (p: Protocol, self: number): number | null => {
    const rank = self + 1, target = rank + 10;
    const rankAt = (mult: number): number => rankOf(score(model, { ...p, tvl_usd: Math.max(1, Math.round(p.tvl_usd * mult)) }).implied, self);
    let lo = 1, hi: number | null = null;
    for (let m = 0.98; m >= 0.05; m -= 0.02) {
      if (rankAt(m) >= target) { hi = m; break; }
      lo = m;
    }
    if (hi === null) return null; // even a 95% TVL collapse does not cost it 10 places
    for (let i = 0; i < 10; i++) {
      const mid = (lo + hi) / 2;
      if (rankAt(mid) >= target) hi = mid; else lo = mid;
    }
    return Math.round((1 - hi) * 1000) / 10;
  };
  const fragilityOf = (bp: number | null): BoardRow['fragility'] => (bp === null || bp > 50 ? 'sturdy' : bp >= 20 ? 'exposed' : 'brittle');
  // The token odds at which a plan exactly breaks even (net = 0) at the default deposit, drop share and
  // horizon: needed = (gas + fees + carry) / (launch value x drop share x deposit / TVL). For the
  // priced-but-unlikely cohort this turns "unlikely" into a measured gap in odds points.
  const oddsNeededOf = (e: ReturnType<typeof econ>, cap: number, tvl: number): number =>
    Math.round(((e.gas + e.fees + e.carry) / Math.max(cap * DEFAULTS.drop * (DEFAULTS.deposit / tvl), 1e-9)) * 10000) / 10000;
  // Risk flags a farmer reads before depositing: drawn straight from the protocol's own record.
  const flagsOf = (p: Protocol, age: number | null): string[] => {
    const fl: string[] = [];
    if (p.change_7d !== null && p.change_7d <= -10) fl.push('TVL falling fast');
    if (p.change_7d !== null && p.change_7d >= 25) fl.push('TVL spiking (dilution)');
    if (age !== null && age < 0.75) fl.push('young protocol');
    if (age !== null && age >= 3) fl.push('3y+ with no token');
    if (p.tvl_usd < 10_000_000) fl.push('thin TVL');
    if (p.chains.length <= 1) fl.push('single chain');
    if (p.change_7d === null) fl.push('growth unreported');
    if (age === null) fl.push('listing date unreported');
    return fl;
  };

  const board: BoardRow[] = [];
  const rows: Record<string, unknown>[] = [];
  let total = 0;
  scored.forEach(({ p, b, s }, i) => {
    const plan = planFor(p, s.f.age, DEFAULTS.deposit);
    const e = econ(plan.steps, s.implied, p.tvl_usd, DEFAULTS.deposit, DEFAULTS.drop, DEFAULTS.weeks);
    const rank = i + 1;
    total += s.implied;
    const rg = [s.capLo10, s.capLo25, s.capHi75, s.capHi90].map((x) => Math.max(1, Math.round(x * s.odds)));
    // The exit step carries the T-bill comparison: what the same deposit earns risk-free over the horizon,
    // and what the plan nets after that carry. Numbers come from this row's own economics.
    const stepsText = plan.steps.map((st) => stepText(st, DEFAULTS.deposit, DEFAULTS.weeks));
    const carryLine = ` T-bill check: $${DEFAULTS.deposit.toLocaleString('en-US')} in 4% T-bills earns $${e.carry.toFixed(2)} over ${DEFAULTS.weeks} weeks; this plan nets $${e.net.toFixed(2)} after that carry (${e.verdict}). Sensitivity: at half the implied token value it nets $${e.netHalf.toFixed(2)} (${e.verdictHalf}); at half value and half the drop share $${e.netQuarter.toFixed(2)} (${e.verdictQuarter}).`;
    stepsText[stepsText.length - 1] = `${stepsText[stepsText.length - 1]}${carryLine}`.slice(0, 600);
    const rr = rankRanges.get(p.slug)!, sn = sensOf(p, i), fl = flagsOf(p, s.f.age);
    const sr = stressRankOf(p, i), bp = breakPctOf(p, i), fr = fragilityOf(bp);
    board.push({
      slug: p.slug, name: p.name, rank, implied_value_usd: s.implied, farm_steps: stepsText,
      tier: TIER[b]!, category: p.category, chains: p.chains, tvl_usd: p.tvl_usd, change_7d: p.change_7d, age_years: s.f.age === null ? null : r3(s.f.age),
      token_odds: r4(s.odds), launch_value_usd: Math.round(s.cap), implied_range_p25_p75: [rg[1]!, rg[2]!], verdict: e.verdict, net_usd: Math.round(e.net * 100) / 100, net_per_hour_usd: Math.round(e.perHour * 100) / 100,
      rank_range_p10_p90: [rr.lo, rr.hi], rank_median_boot: rr.med, plan_hours: r3(e.hours), risk_flags: fl, sensitivity_ranks: sn,
      rank_under_stress: sr, tvl_break_pct: bp, fragility: fr,
    });
    rows.push({
      s: p.slug, n: p.name, k: rank, t: TIER[b], c: p.category, h: p.chains, ch: plan.chain, v: s.implied, tv: p.tvl_usd, g: p.change_7d, a: s.f.age === null ? null : r3(s.f.age),
      o: r4(s.odds), lv: Math.round(s.cap), r: rg, vt: s.valueParts.map(([t, x]) => [t, r3(x)]), ot: s.oddsParts.map(([t, x]) => [t, r3(x)]), c0: r3(s.c0), b0: r3(s.b0),
      se: r3(s.bootSe), ose: r4(s.oddsSe), ilo: s.impliedLo, ihi: s.impliedHi, why: UNLIKELY[b] ?? null, cf: r3(s.cohortFactor),
      rr: [rr.lo, rr.med, rr.hi], sn: [sn.tvl_down_30pct, sn.growth_zero, sn.age_plus_1y], fl, hr: r3(e.hours),
      sr, bp, fr: fr === 'sturdy' ? 'S' : fr === 'exposed' ? 'E' : 'B', on: oddsNeededOf(e, s.cap, p.tvl_usd),
      st: plan.steps.map((st) => [st.a, r4(st.gas), r3(st.cap), r4(st.fee), st.min, st.w]),
      cm: nearestComps(model, p).map((c) => [c.name, c.symbol, c.tvl, c.mcap]),
    });
  });

  // The unlikely cohort, priced with the same models and its measured cohort calibration, ranked within
  // itself for the dashboard's priced-but-unlikely view. It never enters board.json.
  unlikely.sort((a, b) => b.s.implied - a.s.implied || (a.p.slug < b.p.slug ? -1 : 1));
  const unlikelyRows = unlikely.map(({ p, b, s }, i) => {
    const plan = planFor(p, s.f.age, DEFAULTS.deposit);
    const e = econ(plan.steps, s.implied, p.tvl_usd, DEFAULTS.deposit, DEFAULTS.drop, DEFAULTS.weeks);
    const rg = [s.capLo10, s.capLo25, s.capHi75, s.capHi90].map((x) => Math.max(1, Math.round(x * s.odds)));
    return {
      s: p.slug, n: p.name, k: i + 1, t: TIER[b], c: p.category, h: p.chains, ch: plan.chain, v: s.implied, tv: p.tvl_usd, g: p.change_7d, a: s.f.age === null ? null : r3(s.f.age),
      o: r4(s.odds), lv: Math.round(s.cap), r: rg, vt: s.valueParts.map(([t, x]) => [t, r3(x)]), ot: s.oddsParts.map(([t, x]) => [t, r3(x)]), c0: r3(s.c0), b0: r3(s.b0),
      se: r3(s.bootSe), ose: r4(s.oddsSe), ilo: s.impliedLo, ihi: s.impliedHi, why: UNLIKELY[b] ?? null, cf: r3(s.cohortFactor),
      rr: null, sn: null, fl: flagsOf(p, s.f.age), hr: r3(e.hours),
      // Farm verdicts for the unlikely cohort, measured the same way as the board's: the verdict at the
      // defaults, and the token odds the plan would need to break even — the gap between that and the
      // fitted odds is what "unlikely" costs, in odds points, per protocol.
      sr: null, bp: null, fr: null, on: oddsNeededOf(e, s.cap, p.tvl_usd), vd: e.verdict, net: Math.round(e.net * 100) / 100, ph: Math.round(e.perHour * 100) / 100,
      st: plan.steps.map((st) => [st.a, r4(st.gas), r3(st.cap), r4(st.fee), st.min, st.w]),
      cm: nearestComps(model, p).map((c) => [c.name, c.symbol, c.tvl, c.mcap]),
    };
  });
  // Stress summary for the cover and the stress section: how much of the board is brittle, and the
  // measured breaking points at both ends.
  const breaks = board.map((r) => r.tvl_break_pct).filter((x): x is number => x !== null).sort((a, b) => a - b);
  const stressSummary = {
    brittle: board.filter((r) => r.fragility === 'brittle').length,
    exposed: board.filter((r) => r.fragility === 'exposed').length,
    sturdy: board.filter((r) => r.fragility === 'sturdy').length,
    medianBreak: breaks.length ? Math.round(breaks[Math.floor(breaks.length / 2)]! * 10) / 10 : null,
    top20Brittle: board.slice(0, 20).filter((r) => r.fragility === 'brittle').length,
    mostBrittle: [...board].filter((r) => r.tvl_break_pct !== null).sort((a, b) => a.tvl_break_pct! - b.tvl_break_pct!).slice(0, 10).map((r) => ({ s: r.slug, n: r.name, k: r.rank, bp: r.tvl_break_pct, sr: r.rank_under_stress })),
    biggestFalls: [...board].filter((r) => r.rank_under_stress > r.rank).sort((a, b) => (b.rank_under_stress - b.rank) - (a.rank_under_stress - a.rank)).slice(0, 10).map((r) => ({ s: r.slug, n: r.name, k: r.rank, bp: r.tvl_break_pct, sr: r.rank_under_stress })),
    sturdiest: [...board].sort((a, b) => (b.tvl_break_pct ?? 999) - (a.tvl_break_pct ?? 999)).slice(0, 10).map((r) => ({ s: r.slug, n: r.name, k: r.rank, bp: r.tvl_break_pct, sr: r.rank_under_stress })),
  };
  const unlikelyVerdicts = {
    farm: unlikelyRows.filter((r) => r.vd === 'FARM').length,
    thin: unlikelyRows.filter((r) => r.vd === 'THIN').length,
    skip: unlikelyRows.filter((r) => r.vd === 'SKIP').length,
    hopeless: unlikelyRows.filter((r) => (r.on as number) > 1).length,
  };

  const ledger = BUCKETS.map((b) => ({ k: b.k, label: b.label, note: b.note, n: counts.get(b.k)! }));
  const grid = [5, 6, 7, 8, 9, 10, 11, 12];
  const synth = (x: number) => score(model, { ...snap.protocols[0]!, tvl_usd: 10 ** x, category: null, change_7d: null, listed_at: null, chains: ['x'], mcap_usd: null, gecko_id: null, symbol: null }).logCap;
  const fitInfo = {
    valueTable: model.valueTable, oddsTable: model.oddsTable, valueKept: model.valueKept.map((t) => TERM_LABEL[t]), oddsKept: model.oddsKept.map((t) => TERM_LABEL[t]),
    termLabel: TERM_LABEL as Record<Term, string>, resid: Object.fromEntries(Object.entries(model.resid).map(([k, v]) => [k, r3(v)])),
    calib: Object.fromEntries(Object.entries(model.calib).map(([k, v]) => [k, r4(v)])), miss: Object.fromEntries(Object.entries(model.missFinal).map(([k, v]) => [k, r3(v)])),
    oddsFinal: Object.fromEntries(Object.entries(model.oddsFinal).map(([k, v]) => [k, r4(v)])),
    valueCoef: { c0: r3(model.valueFit.c0), ...Object.fromEntries(Object.entries(model.valueFit.beta).map(([k, v]) => [k, r3(v!)])), nComps: model.comps.length },
    oddsCoef: model.oddsFit.w.slice(0, 1 + model.oddsKept.filter((t) => t !== 'cat').length).map(r3),
    auc: { loo: r4(model.aucLoo), wf: r4(model.aucWf) },
    deciles: model.deciles.map((d) => ({ lo: r4(d.lo), hi: r4(d.hi), n: d.n, real: r4(d.real), pred: r4(d.pred) })),
    bootN: model.bootN,
    cohortAdj: model.cohortAdj.map((c) => ({ bucket: c.bucket, n: c.n, real: r4(c.real), pred: r4(c.pred), factor: r3(c.factor) })),
  };
  const data = {
    meta: { asOf: snap.as_of, source: snap.source, version: model.version, floor: snap.floor_usd, protocols: snap.protocols.length, defaults: DEFAULTS },
    rows, unlikely: unlikelyRows, ledger, watch: snap.watchlist, fit: fitInfo, stress: stressSummary, unlikelyVerdicts,
    charts: {
      comps: model.comps.map((c) => [r3(c.f.tvl), r3(c.y)]), board: rows.map((r) => [r3(Math.log10(r.tv as number)), r3(Math.log10(r.v as number))]),
      line: grid.map((x) => [x, r3(synth(x))]), band: [r3(model.resid.p10), r3(model.resid.p90)], ageBars: model.ageBars.map((a) => ({ ...a, real: r4(a.real), pred: r4(a.pred) })),
    },
    check: { rows: rows.length, total, checksum: fnv1a(canonical(rows as { s: string; k: number; v: number }[])) },
  };
  return { board, data, model };
}

export const dataScript = (data: unknown): string => `window.RADAR=${JSON.stringify(data)};\n`;

/** The gate's own checks on a board, so a bad board never reaches /output. null when it passes. */
export function boardIssue(board: BoardRow[], snap: Snapshot): string | null {
  if (board.length < 100 || board.length > 4000) return `${board.length} rows`;
  const slugs = new Set(snap.protocols.map((p) => p.slug));
  const seen = new Set<string>();
  let prev = Infinity;
  for (let i = 0; i < board.length; i++) {
    const r = board[i]!;
    if (!slugs.has(r.slug) || seen.has(r.slug)) return `slug ${r.slug}`;
    seen.add(r.slug);
    if (r.rank !== i + 1) return `rank ${r.rank} at ${i + 1}`;
    if (!Number.isInteger(r.implied_value_usd) || r.implied_value_usd < 1 || r.implied_value_usd > prev) return `value at rank ${r.rank}`;
    prev = r.implied_value_usd;
    if (r.farm_steps.length < 3 || r.farm_steps.length > 12 || r.farm_steps.some((s) => s.trim().length < 20 || s.trim().length > 600)) return `farm steps of ${r.slug}`;
  }
  for (const w of snap.watchlist) if (!seen.has(w)) return `watchlist slug ${w} missing`;
  if (new Set(board.map((r) => r.implied_value_usd)).size < 2) return 'all values equal';
  return null;
}
