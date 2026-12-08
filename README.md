# Token launch radar (token-radar-01)

[![token-radar-01](https://make.fun/badge/token-radar-01.svg)](https://make.fun/bounty/token-radar-01)
[![rank](https://make.fun/badge/token-radar-01/emasinves0-commits/token-radar/rank.svg)](https://make.fun/bounty/token-radar-01)
[![reward](https://make.fun/badge/token-radar-01/emasinves0-commits/token-radar/reward.svg)](https://make.fun/bounty/token-radar-01)

Entry for make.fun's [Build the best token launch radar](https://make.fun/bounty/token-radar-01) bounty. It reads the sealed DefiLlama snapshot, finds protocols that record no token, prices what a launch could be worth, and writes a costed farm plan for each one. Node 22, standard library only, no network, deterministic.

## What it does

* **Board**: 198 ranked rows: all 40 watchlist protocols, 138 early protocols below the $50M floor and 20 off-list protocols above it that pass the same screen. Rank 1 has the highest implied value. The dashboard also prices the 144-protocol unlikely cohort (bridges, liquid staking / restaking, exchange products, versioned or wrapped products) in its own view with a measured cohort calibration (real token share over predicted share among category peers) and a stated reason per row; exchanges and wrapped products stay off the board because custody TVL alone would put them on top.
* **Ledger**: all 758 protocols fall in exactly one bucket (ranked watchlist / early / off-list, priced comps, token recorded with no usable cap, kin of a token, priced-but-unlikely: bridge / liquid staking / exchange / versioned or wrapped). The page re-adds them.
* **Integrity strip**: the page recomputes nine checks from `data.js` (row count, FNV-1a checksum, ranks 1..N, values never rise, totals, watchlist 40/40, ledger 758/758, tier counts, unlikely cohort priced).
* **Rank stress test**: every board rank is measured to its breaking point — the smallest TVL drop (bisected, rest of the board held still) that pushes it down 10+ places. Rows are classed brittle (<20%), exposed (20–50%) or sturdy (>50%, or unbreakable at a 95% collapse); the median rank breaks at a 32.9% TVL drop. Each row also carries its rank under the combined all-against scenario (TVL −30%, growth to zero, one more tokenless year at once) — the worst fall is #99 → #162, and #3 falls to #59. A stress section lists the biggest falls and the most brittle ranks.
* **Unlikely verdicts**: the 144-protocol priced-but-unlikely cohort gets the same farm arithmetic as the board (2 FARM, 24 THIN, 118 SKIP at the defaults) plus the token odds each plan would need to break even — for 42 of them over 100%, so no launch probability saves the plan. Two bridges (Endurance Bridge, Wan Bridge) clear FARM on fitted odds well above break-even.
* **Dashboard**: sortable and filterable board (including sort by fragility), tier and verdict tabs, farm sandbox (deposit, drop share, horizon) that re-scores every verdict live, CSV and JSON export, a detail drawer with the full model breakdown, stress test, plan and nearest comps, and a four-way compare.

## The model (`lib/model.ts`)

Everything is fitted from the snapshot; no protocol name appears in the code.

1. **Value model**: ridge regression of `log10(market cap)` on `log10(TVL)` over protocols whose token trades (one row per ticker, no exchange / bridge / liquid-staking products; 94 comps). Candidate terms are added in a fixed order (TVL, age x TVL interaction, shrunk category effect, years listed, 7-day growth, chains) and kept only if they lower the held-out median miss in **both** a leave-one-out test and a walk-forward test (fit on protocols listed earlier, test on those listed later). Kept: `log10 TVL` and the age x TVL interaction (shrunk harder, so TVL noise cannot amplify through it). Held-out median miss: **3.41x** leave-one-out (flat median multiple: 4.60x), **2.37x** walk-forward (flat: 4.33x). Ranges come from the leave-one-out residuals (P25-P75 and P10-P90). Every launch value also carries a bootstrap standard error from 200 seeded resamples of the comps.
2. **Odds model**: logistic regression fitted by gradient descent on 310 peers (the probability a protocol ever records a token). Terms are tested the same way on Brier score. Kept: no-token age, 7-day growth, shrunk category effect, age x growth interaction. Brier **0.174** leave-one-out (base rate 0.232) and **0.220** walk-forward (base rate 0.290); held-out AUC **0.803** leave-one-out, with a decile calibration table on the page. The priced-but-unlikely cohort gets a measured calibration factor per cohort (real over predicted token share among category peers).
3. **Implied value = launch value x odds.** The detail view shows every term's multiplier, the bootstrap standard error and the cohort factor where one applies.

Honest limits: market caps spread about 0.9 dex around the fit (TVL explains little of a token's cap), the 7-day growth term enters with a negative sign (peers with a token lost more TVL in the sealed week, partly because their TVL is priced in their own token), and the odds are association, not causation. The model prices a launch; it does not predict whether or when one happens.

## Farm plans (`lib/farm.ts`)

Each plan has six steps built from the protocol's own record: category picks the playbook, its chains pick the cheapest chain to work on (gas per chain is an editable assumption table), TVL and age set the warnings. Every step states an action, a cost (gas + capital + fees) and a time; the exit step carries an explicit T-bill check (what the deposit earns at 4% over the horizon, and what the plan nets after that carry). Economics: `slice = implied x drop share x (deposit / TVL)`; `net = slice - gas - fees - 4% carry`; FARM needs net >= $20 and net/hour >= $10 of active work, THIN is net >= 0, SKIP is below. Defaults: $1,000, 20% drop share, 13 weeks (board verdicts recomputed live in the sandbox).

## Run it

```
mkdir -p out && MAKEFUN_OUTPUT_DIR=out node main.ts --input path/to/snapshot.json
```

Writes `board.json`, `data.js`, `dashboard/`, `screenshots/` and `dossier.json` (via `vendor/makefun-board.ts`) to `out/`, or `/output` when no override is given. Open `out/dashboard/index.html` (it loads `../data.js`). Two runs write identical bytes.

## Layout

`main.ts` entry, `lib/model.ts` fit and tests, `lib/farm.ts` plans and economics, `lib/radar.ts` board, ledger, checksum and `data.js`, `dashboard/` the static page, `screenshots/` three captures of it, `vendor/makefun-board.ts` the house dossier library (unchanged).

License: MIT.
