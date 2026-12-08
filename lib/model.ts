// The radar's model, fitted from the snapshot alone (no protocol names, no network).
//
//  1. Value model  : log10(market cap) ridge-regressed on log10(TVL) (+ shrunk category effects and any other
//                    term that survives a held-out test) over traded-token protocols, one row per ticker.
//  2. Odds model   : probability that a protocol ever records a token, logistic regression fitted by gradient
//                    descent on peers (no-token age, log TVL, 7-day growth, category ...).
//  3. Every term is added in a fixed order and kept only if it lowers the held-out error in BOTH a
//     leave-one-out test and a walk-forward test (fit on protocols listed earlier, test on those listed later).
//  4. implied value = fitted launch value x token odds.

export interface Protocol {
  slug: string; name: string; category: string | null; chains: string[]; tvl_usd: number;
  change_7d: number | null; mcap_usd: number | null; listed_at: string | null; gecko_id: string | null; symbol: string | null;
}
export interface Snapshot { as_of: string; source: string; floor_usd: number; protocols: Protocol[]; watchlist: string[] }

export function parseSnapshot(text: string): Snapshot {
  const s = JSON.parse(text) as Snapshot;
  if (!s || !Array.isArray(s.protocols) || !Array.isArray(s.watchlist) || typeof s.as_of !== 'string') throw new Error('not a token-radar snapshot');
  return s;
}

// ------------------------------------------------------------------ the rankability screen and the ledger
const EXCHANGE = /^(binance|coinbase|bybit|kraken|bitget|okx|bitfinex|gemini)/i;
const VERSION = /\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/;
const WRAPPED = /\b(wrapped|staked|staking)\b/i;
const BRIDGE = new Set(['Bridge', 'Canonical Bridge']);
const STAKING = new Set(['Liquid Staking', 'Liquid Restaking', 'Restaked BTC']);

export type Bucket = 'watch' | 'early' | 'off' | 'comp' | 'nocap' | 'kin' | 'bridge' | 'lst' | 'cex' | 'ver';
export const BUCKETS: { k: Bucket; label: string; note: string }[] = [
  { k: 'watch', label: 'ranked: watchlist', note: 'pre-token, TVL at the floor or above, on the house list' },
  { k: 'early', label: 'ranked: early', note: 'pre-token, below the floor, passes the screen' },
  { k: 'off', label: 'ranked: off-list', note: 'pre-token, above the floor, passes the screen, left off the list' },
  { k: 'comp', label: 'token trades (priced comps)', note: 'token with a usable market cap: the value model learns from these' },
  { k: 'nocap', label: 'token recorded, no usable cap', note: 'a token id is recorded but no market cap' },
  { k: 'kin', label: 'kin of a token', note: 'ticker recorded without its own id: a product of a token that trades' },
  { k: 'bridge', label: 'out: bridge', note: 'pre-token, Bridge or Canonical Bridge' },
  { k: 'lst', label: 'out: liquid staking', note: 'pre-token, liquid staking / restaking / restaked BTC' },
  { k: 'cex', label: 'out: exchange', note: 'pre-token, CEX or an exchange-named product' },
  { k: 'ver', label: 'out: versioned or wrapped', note: 'pre-token, name ends in a version or says wrapped/staked/staking' },
];

export function bucketOf(p: Protocol, watch: Set<string>, floor: number): Bucket {
  if (p.gecko_id) return p.mcap_usd !== null && p.mcap_usd > 0 ? 'comp' : 'nocap';
  if (p.symbol) return 'kin';
  if (p.category === 'CEX' || EXCHANGE.test(p.name)) return 'cex';
  if (p.category !== null && BRIDGE.has(p.category)) return 'bridge';
  if (p.category !== null && STAKING.has(p.category)) return 'lst';
  if (VERSION.test(p.name) || WRAPPED.test(p.name)) return 'ver';
  if (watch.has(p.slug)) return 'watch';
  return p.tvl_usd >= floor ? 'off' : 'early';
}
const isRanked = (b: Bucket): boolean => b === 'watch' || b === 'early' || b === 'off';

// ------------------------------------------------------------------ small numerics
const log10 = Math.log10;
const clamp = (x: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, x));
const median = (a: number[]): number => quantile(a, 0.5);
export function quantile(a: number[], q: number): number {
  if (a.length === 0) return NaN;
  const s = [...a].sort((x, y) => x - y);
  const pos = (s.length - 1) * q, lo = Math.floor(pos), hi = Math.ceil(pos);
  return s[lo]! + (s[hi]! - s[lo]!) * (pos - lo);
}
const mean = (a: number[]): number => a.reduce((x, y) => x + y, 0) / (a.length || 1);
const sd = (a: number[]): number => { const m = mean(a); return Math.sqrt(mean(a.map((x) => (x - m) ** 2))) || 1; };
const round = (x: number, d: number): number => { const f = 10 ** d; return Math.round(x * f) / f; };

/** Solve A x = b by Gaussian elimination with partial pivoting. */
function solve(A: number[][], b: number[]): number[] {
  const n = b.length;
  const M = A.map((r, i) => [...r, b[i]!]);
  for (let c = 0; c < n; c++) {
    let piv = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r]![c]!) > Math.abs(M[piv]![c]!)) piv = r;
    [M[c], M[piv]] = [M[piv]!, M[c]!];
    const d = M[c]![c]! || 1e-12;
    for (let r = c + 1; r < n; r++) {
      const f = M[r]![c]! / d;
      if (f !== 0) for (let k = c; k <= n; k++) M[r]![k]! -= f * M[c]![k]!;
    }
  }
  const x = new Array<number>(n).fill(0);
  for (let r = n - 1; r >= 0; r--) {
    let s = M[r]![n]!;
    for (let k = r + 1; k < n; k++) s -= M[r]![k]! * x[k]!;
    x[r] = s / (M[r]![r]! || 1e-12);
  }
  return x;
}

// ------------------------------------------------------------------ features
export type Term = 'tvl' | 'cat' | 'age' | 'growth' | 'chains' | 'ageTvl' | 'ageLate' | 'tvlSq' | 'ageSat' | 'ageGrowth' | 'growthTvl' | 'absGrowth';
export const TERM_LABEL: Record<Term, string> = {
  tvl: 'log10 TVL', cat: 'category effect (shrunk)', age: 'years since listed', growth: '7-day TVL growth', chains: 'chains counted',
  ageTvl: 'age x TVL interaction', ageLate: 'late-age step (years past 2)', tvlSq: 'TVL squared (mid-size bend)', ageSat: 'saturating age',
  ageGrowth: 'age x growth interaction', growthTvl: 'growth x TVL interaction', absGrowth: 'growth volatility (|7-day change|)',
};
const TERM_NUM: Term[] = ['tvl', 'age', 'growth', 'chains', 'ageTvl', 'ageLate'];

export interface Feat { slug: string; tvl: number; age: number | null; growth: number | null; chains: number; cat: string; listed: string }

export function featOf(p: Protocol, asOf: string): Feat {
  const ms = p.listed_at ? Date.parse(asOf) - Date.parse(p.listed_at) : NaN;
  return {
    slug: p.slug, tvl: log10(Math.max(p.tvl_usd, 1)), age: Number.isFinite(ms) ? Math.max(ms / 31_557_600_000, 0) : null,
    growth: p.change_7d, chains: Math.max(p.chains.length, 1), cat: p.category ?? 'none', listed: p.listed_at ?? '',
  };
}

/** Raw (pre-standardisation) value of a numeric term; null where the record reports none. */
function raw(f: Feat, t: Term): number | null {
  switch (t) {
    case 'tvl': return f.tvl;
    case 'age': return f.age === null ? null : log10(1 + f.age);
    case 'growth': return f.growth === null ? null : clamp(f.growth, -60, 60) / 10;
    case 'chains': return Math.log2(f.chains);
    case 'ageTvl': return f.age === null ? null : log10(1 + f.age) * f.tvl;
    case 'ageLate': return f.age === null ? null : clamp(f.age - 2, 0, 4) / 2;
    case 'tvlSq': return (f.tvl - 8) ** 2;
    case 'ageSat': return f.age === null ? null : f.age / (f.age + 2);
    case 'ageGrowth': return f.age === null || f.growth === null ? null : log10(1 + f.age) * clamp(f.growth, -60, 60) / 10;
    case 'growthTvl': return f.growth === null ? null : clamp(f.growth, -60, 60) / 10 * (f.tvl - 8);
    case 'absGrowth': return f.growth === null ? null : Math.abs(clamp(f.growth, -60, 60)) / 10;
    default: return null;
  }
}

interface Scaler { m: number; s: number; fill: number }
function scalerFor(rows: Feat[], t: Term): Scaler {
  const known = rows.map((r) => raw(r, t)).filter((x): x is number => x !== null);
  const fill = t === 'growth' ? 0 : known.length ? median(known) : 0;
  const all = rows.map((r) => raw(r, t) ?? fill);
  return { m: mean(all), s: sd(all), fill };
}
const zOf = (f: Feat, t: Term, sc: Scaler): number => ((raw(f, t) ?? sc.fill) - sc.m) / sc.s;

// ------------------------------------------------------------------ value model (ridge on log10 market cap)
export interface ValueFit {
  terms: Term[]; c0: number; scalers: Partial<Record<Term, Scaler>>; beta: Partial<Record<Term, number>>; cat: Map<string, number>;
  flat?: number;
}
const LAM_NUM = 1, LAM_CAT = 4;
/** Per-term ridge penalties: the interaction is shrunk harder so TVL noise cannot amplify through it. */
const LAM_TERM: Partial<Record<Term, number>> = { ageTvl: 8, chains: 64, tvlSq: 32, growthTvl: 32 };

export function fitValue(rows: Feat[], y: number[], terms: Term[], weights?: number[]): ValueFit {
  const nums = terms.filter((t) => t !== 'cat');
  const useCat = terms.includes('cat');
  const cats = useCat ? [...new Set(rows.map((r) => r.cat))].sort() : [];
  const scalers: Partial<Record<Term, Scaler>> = {};
  for (const t of nums) scalers[t] = scalerFor(rows, t);
  const m = 1 + nums.length + cats.length;
  const X = rows.map((r) => {
    const x = new Array<number>(m).fill(0);
    x[0] = 1;
    nums.forEach((t, i) => { x[1 + i] = zOf(r, t, scalers[t]!); });
    if (useCat) x[1 + nums.length + cats.indexOf(r.cat)] = 1;
    return x;
  });
  const A = Array.from({ length: m }, () => new Array<number>(m).fill(0));
  const b = new Array<number>(m).fill(0);
  X.forEach((x, k) => {
    const wk = weights ? weights[k]! : 1;
    for (let i = 0; i < m; i++) { if (x[i] === 0) continue; b[i]! += wk * x[i]! * y[k]!; for (let j = 0; j < m; j++) A[i]![j]! += wk * x[i]! * x[j]!; }
  });
  for (let i = 1; i < m; i++) A[i]![i]! += i <= nums.length ? (LAM_TERM[nums[i - 1]!] ?? LAM_NUM) : LAM_CAT;
  const w = solve(A, b);
  const beta: Partial<Record<Term, number>> = {};
  nums.forEach((t, i) => { beta[t] = w[1 + i]!; });
  const cat = new Map<string, number>();
  cats.forEach((c, i) => cat.set(c, w[1 + nums.length + i]!));
  return { terms, c0: w[0]!, scalers, beta, cat };
}

/** The log10 contribution of each term to one protocol's predicted cap (c0 is the intercept). */
export function valueParts(fit: ValueFit, f: Feat): { c0: number; parts: [Term, number][]; pred: number } {
  if (fit.flat !== undefined) return { c0: fit.flat + f.tvl, parts: [], pred: fit.flat + f.tvl };
  const parts: [Term, number][] = [];
  let pred = fit.c0;
  for (const t of fit.terms) {
    const v = t === 'cat' ? fit.cat.get(f.cat) ?? 0 : fit.beta[t]! * zOf(f, t, fit.scalers[t]!);
    parts.push([t, v]);
    pred += v;
  }
  return { c0: fit.c0, parts, pred };
}
const predictValue = (fit: ValueFit, f: Feat): number => valueParts(fit, f).pred;

/** Huber-IRLS refit of the ridge value model: downweights the wildest comps so one outlier cannot bend the slope. */
export function fitValueHuber(rows: Feat[], y: number[], terms: Term[]): ValueFit {
  let fit = fitValue(rows, y, terms);
  for (let it = 0; it < 6; it++) {
    const resid = rows.map((r, i) => y[i]! - predictValue(fit, r));
    const s = 1.4826 * median(resid.map(Math.abs)) || 0.1;
    const weights = resid.map((r) => Math.min(1, (1.345 * s) / Math.max(Math.abs(r), 1e-9)));
    fit = fitValue(rows, y, terms, weights);
  }
  return fit;
}
/** Ensemble value prediction: the mean of the ridge and Huber fits (log10 space). */
export const predictValueEns = (ridge: ValueFit, huber: ValueFit, f: Feat): number => (predictValue(ridge, f) + predictValue(huber, f)) / 2;
/** Held-out misses for the ridge+Huber ensemble. Rows must be sorted by listing day. */
export function heldValueEns(rows: Feat[], y: number[], terms: Term[]): Held {
  const looSigned: number[] = [], wfSigned: number[] = [];
  for (let i = 0; i < rows.length; i++) {
    const tr = rows.map((_, k) => k).filter((k) => k !== i);
    const trF = tr.map((k) => rows[k]!), trY = tr.map((k) => y[k]!);
    looSigned.push(y[i]! - predictValueEns(fitValue(trF, trY, terms), fitValueHuber(trF, trY, terms), rows[i]!));
  }
  for (const fold of walkFolds(rows.length)) {
    const trF = fold.train.map((k) => rows[k]!), trY = fold.train.map((k) => y[k]!);
    const r = fitValue(trF, trY, terms), h = fitValueHuber(trF, trY, terms);
    for (const k of fold.test) wfSigned.push(y[k]! - predictValueEns(r, h, rows[k]!));
  }
  return { loo: looSigned.map(Math.abs), wf: wfSigned.map(Math.abs), looSigned, wfSigned };
}

function fitFlat(rows: Feat[], y: number[]): ValueFit {
  return { terms: [], c0: 0, scalers: {}, beta: {}, cat: new Map(), flat: median(rows.map((r, i) => y[i]! - r.tvl)) };
}
const fitFor = (rows: Feat[], y: number[], terms: Term[] | null): ValueFit => (terms === null ? fitFlat(rows, y) : fitValue(rows, y, terms));

/** Walk-forward folds: peers sorted by listing day (unreported first), five chunks, train on earlier chunks, test on the next. */
export function walkFolds(n: number): { train: number[]; test: number[] }[] {
  const chunk = Math.ceil(n / 5), folds: { train: number[]; test: number[] }[] = [];
  for (let k = 1; k < 5; k++) {
    const train = [], test = [];
    for (let i = 0; i < n; i++) { if (i < k * chunk) train.push(i); else if (i < (k + 1) * chunk) test.push(i); }
    if (test.length) folds.push({ train, test });
  }
  return folds;
}

export interface Held { loo: number[]; wf: number[]; looSigned: number[]; wfSigned: number[] }
/** Held-out absolute log10 misses for one term set (null = the flat-multiple baseline). Rows must be sorted by listing day. */
export function heldValue(rows: Feat[], y: number[], terms: Term[] | null): Held {
  const looSigned: number[] = [], wfSigned: number[] = [];
  for (let i = 0; i < rows.length; i++) {
    const tr = rows.map((_, k) => k).filter((k) => k !== i);
    const fit = fitFor(tr.map((k) => rows[k]!), tr.map((k) => y[k]!), terms);
    looSigned.push(y[i]! - predictValue(fit, rows[i]!));
  }
  for (const fold of walkFolds(rows.length)) {
    const fit = fitFor(fold.train.map((k) => rows[k]!), fold.train.map((k) => y[k]!), terms);
    for (const k of fold.test) wfSigned.push(y[k]! - predictValue(fit, rows[k]!));
  }
  return { loo: looSigned.map(Math.abs), wf: wfSigned.map(Math.abs), looSigned, wfSigned };
}

// ------------------------------------------------------------------ odds model (logistic regression by gradient descent)
export interface OddsFit { terms: Term[]; scalers: Partial<Record<Term, Scaler>>; cats: string[]; w: number[]; nNum: number }
const LAM_ODDS = 3, LAM_ODDS_CAT = 1.5, LR = 0.5;
/** Per-term odds penalties: bend/count terms are shrunk harder so they cannot overfit one era. */
const LAM_ODDS_TERM: Partial<Record<Term, number>> = { tvlSq: 48, chains: 48, ageLate: 3, ageGrowth: 3, ageTvl: 6, absGrowth: 6 };

/** Sparse design: flat typed arrays, row k holds entries off[k]..off[k+1] of (col, val); column 0 is the intercept. */
interface Sparse { off: Int32Array; col: Int32Array; val: Float64Array }
function designOdds(rows: Feat[], terms: Term[], like?: OddsFit): { X: Sparse; scalers: Partial<Record<Term, Scaler>>; cats: string[]; nNum: number } {
  const nums = terms.filter((t) => t !== 'cat');
  const cats = like ? like.cats : terms.includes('cat') ? [...new Set(rows.map((r) => r.cat))].sort() : [];
  const scalers: Partial<Record<Term, Scaler>> = like ? like.scalers : {};
  if (!like) for (const t of nums) scalers[t] = scalerFor(rows, t);
  const width = 2 + nums.length;
  const off = new Int32Array(rows.length + 1), col = new Int32Array(rows.length * width), val = new Float64Array(rows.length * width);
  let n = 0;
  rows.forEach((r, k) => {
    col[n] = 0; val[n++] = 1;
    nums.forEach((t, i) => { col[n] = 1 + i; val[n++] = zOf(r, t, scalers[t]!); });
    const c = cats.length ? cats.indexOf(r.cat) : -1;
    if (c >= 0) { col[n] = 1 + nums.length + c; val[n++] = 1; }
    off[k + 1] = n;
  });
  return { X: { off, col, val }, scalers, cats, nNum: nums.length };
}
const sigmoid = (z: number): number => 1 / (1 + Math.exp(-z));

function gd(X: Sparse, y: number[], width: number, nNum: number, iters: number, w0?: number[], penNum?: number[]): number[] {
  const w = new Float64Array(width);
  if (w0) w.set(w0);
  const n = y.length, g = new Float64Array(width);
  const { off, col, val } = X;
  for (let it = 0; it < iters; it++) {
    g.fill(0);
    for (let k = 0; k < n; k++) {
      let z = 0;
      for (let e = off[k]!; e < off[k + 1]!; e++) z += w[col[e]!]! * val[e]!;
      const err = 1 / (1 + Math.exp(-z)) - y[k]!;
      for (let e = off[k]!; e < off[k + 1]!; e++) g[col[e]!]! += err * val[e]!;
    }
    for (let j = 0; j < width; j++) {
      const pen = j === 0 ? 0 : j <= nNum ? (penNum?.[j - 1] ?? LAM_ODDS) : LAM_ODDS_CAT;
      w[j]! -= (LR * (g[j]! + pen * w[j]!)) / n;
    }
  }
  return Array.from(w);
}

export function fitOdds(rows: Feat[], y: number[], terms: Term[], iters = 700, warm?: OddsFit): OddsFit {
  const d = designOdds(rows, terms);
  const width = 1 + d.nNum + d.cats.length;
  const penNum = terms.filter((t) => t !== 'cat').map((t) => LAM_ODDS_TERM[t] ?? LAM_ODDS);
  return { terms, scalers: d.scalers, cats: d.cats, nNum: d.nNum, w: gd(d.X, y, width, d.nNum, iters, warm && warm.w.length === width ? warm.w : undefined, penNum) };
}

/** The log-odds contribution of each term for one protocol: intercept first, then the terms in order. */
export function oddsParts(fit: OddsFit, f: Feat): { b0: number; parts: [Term, number][]; logit: number } {
  const nums = fit.terms.filter((t) => t !== 'cat');
  const parts: [Term, number][] = [];
  let logit = fit.w[0]!;
  for (const t of fit.terms) {
    let v = 0;
    if (t === 'cat') { const c = fit.cats.indexOf(f.cat); v = c >= 0 ? fit.w[1 + nums.length + c]! : 0; }
    else v = fit.w[1 + nums.indexOf(t)]! * zOf(f, t, fit.scalers[t]!);
    parts.push([t, v]);
    logit += v;
  }
  return { b0: fit.w[0]!, parts, logit };
}
const predictOdds = (fit: OddsFit, f: Feat): number => sigmoid(oddsParts(fit, f).logit);

export interface HeldOdds { loo: number[]; wf: { i: number; p: number }[] }
/** Held-out probabilities. terms === null is the base rate. Rows must be sorted by listing day. */
export function heldOdds(rows: Feat[], y: number[], terms: Term[] | null, full?: OddsFit): HeldOdds {
  const loo: number[] = [];
  const wf: { i: number; p: number }[] = [];
  if (terms === null) {
    const tot = y.reduce((a, b) => a + b, 0);
    for (let i = 0; i < rows.length; i++) loo.push((tot - y[i]!) / (rows.length - 1));
    for (const fold of walkFolds(rows.length)) {
      const br = mean(fold.train.map((k) => y[k]!));
      for (const k of fold.test) wf.push({ i: k, p: br });
    }
    return { loo, wf };
  }
  const base = full ?? fitOdds(rows, y, terms);
  for (let i = 0; i < rows.length; i++) {
    const tr = rows.map((_, k) => k).filter((k) => k !== i);
    const fit = fitOdds(tr.map((k) => rows[k]!), tr.map((k) => y[k]!), terms, 70, base);
    loo.push(predictOdds(fit, rows[i]!));
  }
  for (const fold of walkFolds(rows.length)) {
    const fit = fitOdds(fold.train.map((k) => rows[k]!), fold.train.map((k) => y[k]!), terms);
    for (const k of fold.test) wf.push({ i: k, p: predictOdds(fit, rows[k]!) });
  }
  return { loo, wf };
}

const brier = (ps: number[], ys: number[]): number => mean(ps.map((p, i) => (p - ys[i]!) ** 2));
const rightShare = (ps: number[], ys: number[]): number => mean(ps.map((p, i) => ((p >= 0.5 ? 1 : 0) === ys[i]! ? 1 : 0)));

// ------------------------------------------------------------------ the whole fit
export interface ValueRow { term: string; loo: number; wf: number; verdict: 'baseline' | 'kept' | 'dropped'; note: string }
export interface OddsRow { term: string; brierLoo: number; brierWf: number; rightLoo: number; rightWf: number; verdict: 'baseline' | 'kept' | 'dropped' }

export interface Model {
  asOf: string; version: string;
  comps: { f: Feat; y: number; p: Protocol }[]; valueFit: ValueFit; valueKept: Term[];
  valueTable: ValueRow[]; resid: { p10: number; p25: number; p75: number; p90: number; sigma: number };
  calib: { looIqr: number; looIdr: number; wfIqr: number; wfIdr: number; nLoo: number; nWf: number };
  missFinal: { loo: number; wf: number; baseLoo: number; baseWf: number };
  oddsFit: OddsFit; oddsKept: Term[]; oddsTable: OddsRow[]; peers: { f: Feat; y: number; slug: string }[];
  oddsFinal: { brierLoo: number; brierWf: number; baseLoo: number; baseWf: number; n: number; rate: number; nWf: number; rawLoo: number; rawWf: number; plattA: number; plattB: number };
  ageBars: { label: string; n: number; real: number; pred: number }[];
  aucLoo: number; aucWf: number;
  deciles: { lo: number; hi: number; n: number; real: number; pred: number }[];
  boot: ValueFit[]; bootN: number;
  bootOdds: OddsFit[];
  platt: { a: number; b: number };
  cohortAdj: { bucket: Bucket; n: number; real: number; pred: number; factor: number }[];
  watchSet: Set<string>; floor: number;
}

const VALUE_ORDER: Term[] = ['tvl', 'ageTvl', 'cat', 'age', 'growth', 'chains', 'growthTvl'];
const ODDS_ORDER: Term[] = ['age', 'growth', 'cat', 'ageGrowth', 'ageLate', 'tvl', 'chains', 'tvlSq', 'absGrowth', 'ageTvl'];
const byListed = <T extends { f: Feat }>(a: T, b: T): number => (a.f.listed < b.f.listed ? -1 : a.f.listed > b.f.listed ? 1 : a.f.slug < b.f.slug ? -1 : 1);
const OUT_OF_UNIVERSE = (p: Protocol): boolean => p.category === 'CEX' || (p.category !== null && (BRIDGE.has(p.category) || STAKING.has(p.category))) || EXCHANGE.test(p.name);

export function fitModel(snap: Snapshot): Model {
  // value comps: one row per ticker (the largest-TVL protocol keeps it), traded, usable cap, the same kinds of
  // product the board prices (no exchange, bridge or liquid-staking products).
  const seen = new Map<string, Protocol>();
  for (const p of [...snap.protocols].sort((a, b) => b.tvl_usd - a.tvl_usd || (a.slug < b.slug ? -1 : 1))) {
    if (!p.gecko_id || !p.mcap_usd || p.mcap_usd <= 0 || OUT_OF_UNIVERSE(p)) continue;
    const key = p.symbol ?? p.gecko_id;
    if (!seen.has(key) && ![...seen.values()].some((q) => q.gecko_id === p.gecko_id)) seen.set(key, p);
  }
  const comps = [...seen.values()].map((p) => ({ f: featOf(p, snap.as_of), y: log10(p.mcap_usd!), p })).sort(byListed);
  const F = comps.map((c) => c.f), Y = comps.map((c) => c.y);

  const base = heldValue(F, Y, null);
  const valueTable: ValueRow[] = [{ term: 'flat median multiple (baseline)', loo: round(10 ** median(base.loo), 3), wf: round(10 ** median(base.wf), 3), verdict: 'baseline', note: 'cap = TVL x median(cap/TVL)' }];
  let kept: Term[] = [], cur = base;
  for (const t of VALUE_ORDER) {
    const trial = [...kept, t];
    const h = heldValue(F, Y, trial);
    const mLoo = median(h.loo), mWf = median(h.wf);
    const ok = mLoo < median(cur.loo) && mWf < median(cur.wf);
    valueTable.push({ term: `+ ${TERM_LABEL[t]}`, loo: round(10 ** mLoo, 3), wf: round(10 ** mWf, 3), verdict: ok ? 'kept' : 'dropped', note: ok ? 'lowers both held-out misses' : 'does not lower both' });
    if (ok) { kept = trial; cur = h; }
  }
  if (kept.length === 0) kept = ['tvl'];
  const valueFit = fitValue(F, Y, kept);
  const lr = cur.looSigned;
  const resid = { p10: quantile(lr, 0.1), p25: quantile(lr, 0.25), p75: quantile(lr, 0.75), p90: quantile(lr, 0.9), sigma: sd(lr) };

  // calibration: the range's quantiles come from residuals the tested point never touched.
  let inI = 0, inD = 0;
  lr.forEach((r, i) => {
    const o = lr.filter((_, k) => k !== i);
    if (r >= quantile(o, 0.25) && r <= quantile(o, 0.75)) inI++;
    if (r >= quantile(o, 0.1) && r <= quantile(o, 0.9)) inD++;
  });
  let wI = 0, wD = 0, wN = 0;
  for (const fold of walkFolds(F.length)) {
    const trF = fold.train.map((k) => F[k]!), trY = fold.train.map((k) => Y[k]!);
    const inner = fold.train.map((_, i) => {
      const idx = fold.train.filter((__, k) => k !== i);
      return trY[i]! - predictValue(fitValue(idx.map((k) => F[k]!), idx.map((k) => Y[k]!), kept), trF[i]!);
    });
    const fit = fitValue(trF, trY, kept);
    const [a, b, c, d] = [quantile(inner, 0.1), quantile(inner, 0.25), quantile(inner, 0.75), quantile(inner, 0.9)];
    for (const k of fold.test) {
      const r = Y[k]! - predictValue(fit, F[k]!);
      wN++;
      if (r >= b && r <= c) wI++;
      if (r >= a && r <= d) wD++;
    }
  }
  const calib = { looIqr: inI / lr.length, looIdr: inD / lr.length, wfIqr: wI / wN, wfIdr: wD / wN, nLoo: lr.length, nWf: wN };
  const missFinal = { loo: 10 ** median(cur.loo), wf: 10 ** median(cur.wf), baseLoo: 10 ** median(base.loo), baseWf: 10 ** median(base.wf) };

  // odds peers: protocols of the kinds the board prices; a recorded token id is the outcome (kin of a token are left out).
  // Odds peers for the logistic fit: protocols of the kinds the board prices as launch candidates
  // (kin of a token left out, as are exchange/bridge/staking/versioned products). The unlikely cohort
  // gets a measured calibration factor below, learned from its own peers.
  const peerP = snap.protocols.filter((p) => !(p.symbol && !p.gecko_id) && !OUT_OF_UNIVERSE(p) && !VERSION.test(p.name) && !WRAPPED.test(p.name));
  const peers = peerP.map((p) => ({ f: featOf(p, snap.as_of), y: p.gecko_id ? 1 : 0, slug: p.slug })).sort(byListed);
  const PF = peers.map((p) => p.f), PY = peers.map((p) => p.y);
  const bH = heldOdds(PF, PY, null);
  const wfIdx = bH.wf.map((w) => w.i), wfY = wfIdx.map((i) => PY[i]!);
  const oddsTable: OddsRow[] = [{
    term: 'base rate (baseline)', brierLoo: brier(bH.loo, PY), brierWf: brier(bH.wf.map((w) => w.p), wfY),
    rightLoo: rightShare(bH.loo, PY), rightWf: rightShare(bH.wf.map((w) => w.p), wfY), verdict: 'baseline',
  }];
  let oKept: Term[] = [], oCur = { bl: oddsTable[0]!.brierLoo, bw: oddsTable[0]!.brierWf };
  let oFit: OddsFit | undefined;
  for (const t of ODDS_ORDER) {
    const trial = [...oKept, t];
    const full = fitOdds(PF, PY, trial);
    const h = heldOdds(PF, PY, trial, full);
    const bl = brier(h.loo, PY), bw = brier(h.wf.map((w) => w.p), wfY);
    const ok = bl < oCur.bl && bw < oCur.bw;
    oddsTable.push({ term: `+ ${t === 'age' ? 'no-token age (years since listed)' : TERM_LABEL[t]}`, brierLoo: bl, brierWf: bw, rightLoo: rightShare(h.loo, PY), rightWf: rightShare(h.wf.map((w) => w.p), wfY), verdict: ok ? 'kept' : 'dropped' });
    if (ok) { oKept = trial; oCur = { bl, bw }; oFit = full; }
  }
  if (oKept.length === 0) { oKept = ['age']; oFit = fitOdds(PF, PY, oKept); }
  const oddsFit = oFit!;
  const fh = heldOdds(PF, PY, oKept, oddsFit);
  // Platt recalibration of the odds: a two-parameter logistic map fitted on the leave-one-out
  // probabilities (never on the row it scores). The walk-forward figure refits the map inside
  // each fold on that fold's own leave-one-out probabilities, so both numbers stay held-out.
  const logitOf = (p: number): number => { const q = clamp(p, 0.001, 0.999); return Math.log(q / (1 - q)); };
  const plattFit = (pairs: { p: number; y: number }[]): { a: number; b: number } => {
    let a = 1, b = 0;
    for (let it = 0; it < 300; it++) {
      let ga = 0, gb = 0;
      for (const { p, y } of pairs) { const z = logitOf(p); const e = sigmoid(a * z + b) - y; ga += e * z; gb += e; }
      a -= (0.5 * ga) / pairs.length; b -= (0.5 * gb) / pairs.length;
    }
    return { a, b };
  };
  const platt = plattFit(fh.loo.map((p, i) => ({ p, y: PY[i]! })));
  const plattApply = (p: number): number => sigmoid(platt.a * logitOf(p) + platt.b);
  const calLoo = fh.loo.map(plattApply);
  const calWf: { i: number; p: number }[] = [];
  for (const fold of walkFolds(PF.length)) {
    const trF = fold.train.map((k) => PF[k]!), trY = fold.train.map((k) => PY[k]!);
    const inner = heldOdds(trF, trY, oKept);
    const pl = plattFit(inner.loo.map((p, j) => ({ p, y: trY[j]! })));
    const fit = fitOdds(trF, trY, oKept);
    for (const k of fold.test) calWf.push({ i: k, p: sigmoid(pl.a * logitOf(predictOdds(fit, PF[k]!)) + pl.b) });
  }
  const calBrierLoo = brier(calLoo, PY), calBrierWf = brier(calWf.map((w) => w.p), calWf.map((w) => PY[w.i]!));
  const ageBars: Model['ageBars'] = [];
  const edges = [0, 1, 2, 3, 4, 6, 99];
  for (let b = 0; b + 1 < edges.length; b++) {
    const idx = peers.map((_, i) => i).filter((i) => PF[i]!.age !== null && PF[i]!.age! >= edges[b]! && PF[i]!.age! < edges[b + 1]!);
    if (idx.length < 5) continue;
    ageBars.push({ label: b + 2 === edges.length ? `${edges[b]}y+` : `${edges[b]}-${edges[b + 1]}y`, n: idx.length, real: mean(idx.map((i) => PY[i]!)), pred: mean(idx.map((i) => calLoo[i]!)) });
  }
  // Odds discrimination + calibration on held-out probabilities (leave-one-out and walk-forward).
  const aucOf = (ps: number[], ys: number[]): number => {
    const pos = ps.filter((_, i) => ys[i] === 1), neg = ps.filter((_, i) => ys[i] === 0);
    let w = 0; for (const a of pos) for (const b of neg) w += a > b ? 1 : a === b ? 0.5 : 0;
    return pos.length && neg.length ? w / (pos.length * neg.length) : NaN;
  };
  const deciles: Model['deciles'] = [];
  {
    const order = calLoo.map((p, i) => ({ p, i })).sort((a, b) => a.p - b.p);
    const per = Math.floor(order.length / 10);
    for (let d = 0; d < 10; d++) {
      const bin = order.slice(d * per, d === 9 ? order.length : (d + 1) * per);
      if (!bin.length) continue;
      deciles.push({ lo: bin[0]!.p, hi: bin[bin.length - 1]!.p, n: bin.length, real: mean(bin.map((b) => PY[b.i]!)), pred: mean(bin.map((b) => b.p)) });
    }
  }
  // Cohort calibration for the unlikely buckets: each factor is the real token share over the predicted
  // share among the cohort's category peers (token-recording peers of the same kind included, so the
  // rate is learned, not definitional). The logistic fit never trained on these rows.
  const cohortAdj: Model['cohortAdj'] = [];
  {
    const full = snap.protocols.filter((p) => !(p.symbol && !p.gecko_id));
    const COHORT_PEERS: Record<string, (p: Protocol) => boolean> = {
      bridge: (p) => p.category !== null && BRIDGE.has(p.category),
      lst: (p) => p.category !== null && STAKING.has(p.category),
      cex: (p) => p.category === 'CEX' || EXCHANGE.test(p.name),
      ver: (p) => VERSION.test(p.name) || WRAPPED.test(p.name),
    };
    for (const b of ['bridge', 'lst', 'cex', 'ver'] as Bucket[]) {
      const rows = full.filter(COHORT_PEERS[b]!);
      if (!rows.length) continue;
      const ys = rows.map((p) => (p.gecko_id ? 1 : 0));
      const ps = rows.map((p) => plattApply(predictOdds(oddsFit, featOf(p, snap.as_of))));
      const real = mean(ys), pred = mean(ps);
      cohortAdj.push({ bucket: b, n: rows.length, real, pred, factor: clamp(pred > 0 ? real / pred : 1, 0.05, 4) });
    }
  }
  // Bootstrap standard errors for the value fit: 200 seeded resamples of the comps, refit on the kept terms.
  const bootN = 200, boot: ValueFit[] = [];
  // Bootstrap standard errors for the odds fit: 200 seeded resamples of the peers, refit on the kept
  // terms (warm-started from the full fit), each carried through the same Platt map.
  const bootOdds: OddsFit[] = [];
  {
    let seed = 20261208;
    const rnd = (): number => { seed = (seed + 0x6d2b79f5) >>> 0; let t = seed; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
    for (let b = 0; b < bootN; b++) {
      const idx = Array.from({ length: PF.length }, () => Math.floor(rnd() * PF.length));
      bootOdds.push(fitOdds(idx.map((k) => PF[k]!), idx.map((k) => PY[k]!), oKept, 250, oddsFit));
    }
  }
  {
    let seed = 20261207;
    const rnd = (): number => { seed = (seed + 0x6d2b79f5) >>> 0; let t = seed; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
    for (let b = 0; b < bootN; b++) {
      const idx = Array.from({ length: F.length }, () => Math.floor(rnd() * F.length));
      boot.push(fitValue(idx.map((k) => F[k]!), idx.map((k) => Y[k]!), kept));
    }
  }
  return {
    asOf: snap.as_of, version: 'radar-5.0', comps, valueFit, valueKept: kept, valueTable, resid, calib, missFinal,
    oddsFit, oddsKept: oKept, oddsTable, peers,
    oddsFinal: { brierLoo: calBrierLoo, brierWf: calBrierWf, baseLoo: oddsTable[0]!.brierLoo, baseWf: oddsTable[0]!.brierWf, n: PY.length, rate: mean(PY), nWf: wfY.length, rawLoo: oCur.bl, rawWf: oCur.bw, plattA: platt.a, plattB: platt.b },
    ageBars, aucLoo: aucOf(fh.loo, PY), aucWf: aucOf(fh.wf.map((w) => w.p), wfY), deciles, boot, bootN,
    cohortAdj, watchSet: new Set(snap.watchlist), floor: snap.floor_usd, platt, bootOdds,
  };
}

// ------------------------------------------------------------------ scoring one protocol
export interface Scored {
  f: Feat; valueParts: [Term, number][]; c0: number; logCap: number; cap: number; capLo10: number; capLo25: number; capHi75: number; capHi90: number;
  oddsParts: [Term, number][]; b0: number; odds: number; implied: number; ageFilled: boolean; bootSe: number; cohortFactor: number; oddsSe: number; impliedLo: number; impliedHi: number;
}
export function score(m: Model, p: Protocol): Scored {
  const f = featOf(p, m.asOf);
  const v = valueParts(m.valueFit, f), o = oddsParts(m.oddsFit, f);
  const adj = m.cohortAdj.find((c) => c.bucket === bucketOf(p, m.watchSet, m.floor));
  const cohortFactor = adj ? adj.factor : 1;
  // Platt recalibration first (fitted on held-out probabilities), then the cohort's measured
  // token share scales the calibrated odds in probability space.
  const q0 = clamp(sigmoid(o.logit), 0.001, 0.999);
  const odds = sigmoid(m.platt.a * Math.log(q0 / (1 - q0)) + m.platt.b) * cohortFactor;
  const cap = 10 ** v.pred;
  const bootSe = m.boot.length ? sd(m.boot.map((bf) => predictValue(bf, f))) : 0;
  // Odds uncertainty: sd of the calibrated odds across the peer-bootstrap refits.
  const cal = (fit: OddsFit): number => { const q = clamp(sigmoid(oddsParts(fit, f).logit), 0.001, 0.999); return sigmoid(m.platt.a * Math.log(q / (1 - q)) + m.platt.b); };
  const oddsSe = m.bootOdds.length ? sd(m.bootOdds.map(cal)) : 0;
  const impliedLo = Math.max(1, Math.round(10 ** (v.pred + m.resid.p25) * Math.max(odds - oddsSe, 0.001)));
  const impliedHi = Math.max(1, Math.round(10 ** (v.pred + m.resid.p75) * Math.min(odds + oddsSe, 0.999)));
  return {
    f, valueParts: v.parts, c0: v.c0, logCap: v.pred, cap, capLo10: 10 ** (v.pred + m.resid.p10), capLo25: 10 ** (v.pred + m.resid.p25), capHi75: 10 ** (v.pred + m.resid.p75),
    capHi90: 10 ** (v.pred + m.resid.p90), oddsParts: o.parts, b0: o.b0, odds, implied: Math.max(1, Math.round(cap * odds)), ageFilled: f.age === null, bootSe, cohortFactor, oddsSe, impliedLo, impliedHi,
  };
}

/**
 * Bootstrap rank ranges: pair the seeded value and odds bootstrap refits, rescore the whole board under
 * each pair, and record where each protocol lands. The range is the P10-P90 of its bootstrap ranks, so a
 * rank the data cannot tell apart from its neighbours says so instead of pretending to be exact.
 */
export function bootstrapRanks(m: Model, board: Protocol[]): Map<string, { lo: number; med: number; hi: number }> {
  const n = Math.min(m.boot.length, m.bootOdds.length);
  const ranks = new Map<string, number[]>(board.map((p) => [p.slug, []]));
  const feats = board.map((p) => {
    const adj = m.cohortAdj.find((c) => c.bucket === bucketOf(p, m.watchSet, m.floor));
    return { p, f: featOf(p, m.asOf), cf: adj ? adj.factor : 1 };
  });
  for (let b = 0; b < n; b++) {
    const scored = feats.map(({ p, f, cf }) => {
      const q = clamp(sigmoid(oddsParts(m.bootOdds[b]!, f).logit), 0.001, 0.999);
      const odds = sigmoid(m.platt.a * Math.log(q / (1 - q)) + m.platt.b) * cf;
      return { slug: p.slug, v: 10 ** predictValue(m.boot[b]!, f) * odds };
    }).sort((a, z) => z.v - a.v || (a.slug < z.slug ? -1 : 1));
    scored.forEach((s, i) => ranks.get(s.slug)!.push(i + 1));
  }
  const out = new Map<string, { lo: number; med: number; hi: number }>();
  for (const [slug, rs] of ranks) out.set(slug, { lo: Math.round(quantile(rs, 0.1)), med: Math.round(quantile(rs, 0.5)), hi: Math.round(quantile(rs, 0.9)) });
  return out;
}

/** Nearest priced comps: close in TVL, same category preferred. */
export function nearestComps(m: Model, p: Protocol, k = 4): { slug: string; name: string; symbol: string; tvl: number; mcap: number; cat: string | null }[] {
  const f = featOf(p, m.asOf);
  return m.comps
    .map((c) => ({ c, d: Math.abs(c.f.tvl - f.tvl) + (c.f.cat === f.cat ? 0 : 0.6) }))
    .sort((a, b) => a.d - b.d || (a.c.p.slug < b.c.p.slug ? -1 : 1))
    .slice(0, k)
    .map(({ c }) => ({ slug: c.p.slug, name: c.p.name, symbol: c.p.symbol ?? '', tvl: c.p.tvl_usd, mcap: c.p.mcap_usd!, cat: c.p.category }));
}
