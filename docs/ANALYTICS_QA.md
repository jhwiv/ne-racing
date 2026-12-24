# Analytics Tab — QA History & Verified Baseline

**Purpose of this file:** the owner reported, in these words, that the
Analytics tab's "Pick Accuracy by Source" card had been wrong — layout and/or
numbers — across more than two dozen prior requests to fix it. This file is
the durable record of what was actually found and fixed, and the last
independently-verified-correct baseline, so the next session doesn't start
from zero or repeat a mistake already made. See `.claude/skills/analytics-qa/
SKILL.md` for the mandatory process to follow before touching this card
again.

---

## 2026-08-14 (v2.49.68) — Global outcome/pick cap produced internally inconsistent per-engine numbers; fixed to per-engine

Owner asked for a UX evaluation and redesign (see v2.49.67 below), then
asked to do a peer review of how other betting/tracking sites tally
numbers before proposing a fix, once the mandatory numbers-verification
step (below) turned up a real problem.

**Full mandatory process followed, in order:** triggered
`qa-verify-analytics.yml` (`workflow_dispatch`, run
[31806473846](https://github.com/jhwiv/ne-racing/actions/runs/31806473846))
to independently recompute every engine's numbers from raw
`/api/picks/history` records and diff against `/api/picks/stats`. **Result:
20 discrepancies found** — not layout, not display rounding, real
divergence in the underlying aggregates:

| Source | `/api/picks/stats` ROI | Recomputed from full raw history |
|---|---|---|
| Our Picks (`v2`) | −25.8% | **−10.5%** |
| Market Favorite (`baseline_ml`) | −7.4% | **−29.7%** |
| Handicapper Consensus (`crowd`) | +15.0% | **−20.7%** (sign flips) |

**Root cause:** `handlePickStats()`'s `MAX_DETAILED_OUTCOMES` cap (added in
v2.49.64 to fix the Cloudflare subrequest-ceiling crash, see §13 above) was
a single **global** budget (400 outcomes) shared across all three engines
combined, not scoped per engine. Real accumulated volume (545 total
settled outcomes as of this session) now exceeds that shared budget, so
whichever engine's outcomes happen to sort more recently in the pooled,
cross-engine list crowds another engine's still-recent outcomes out of the
window — unevenly and unpredictably, engine by engine. `/api/picks/history
?engine=X` (what the verification script calls) has its own, separate
per-engine-filtered cap and wasn't affected the same way, which is exactly
why the two endpoints disagreed.

**Peer review, before proposing a fix (not guessed):** checked how real
handicapper/tipster tracking sites window their numbers — Covers Experts,
CapperTek/TipsGG, and Brisnet's own published jockey/trainer stat
convention (win% + ROI per $2 wagered, which this app already matches
exactly). Every real leaderboard windows **per entity** — "Last 30 Days" /
"All Time" per handicapper — never a shared budget one handicapper's volume
can crowd another's out of. General database/aggregation practice
(incremental materialized views vs. full recompute) further confirms the
architecturally correct long-term answer is a running per-engine tally
updated incrementally at settlement time, not a capped full rescan — noted
as a separate, larger follow-up, not done in this pass.

**Fix shipped (v2.49.68):** `MAX_DETAILED_OUTCOMES_PER_ENGINE` (150) and
`MAX_DETAILED_PICKS_PER_ENGINE` (150) replace the global caps in both
`handlePickStats()` and `handlePickHistory()` (the latter's unfiltered
"All" view had the identical bug). Each engine's own outcomes/picks are
grouped and capped independently before detail-fetching, so one engine's
volume can never distort another's numbers. `/api/picks/stats` now also
reports `truncated`/`processedOutcomes`/`totalOutcomes` **per engine**
(`engines[x].truncated` etc.), not just as a top-level aggregate, so a
future UI change can disclose exactly which engine's numbers are a partial
recent-window view. New tests in `tests/worker-pick-stats.test.js` and
`tests/worker-pick-history.test.js` lock in cross-engine independence
directly: a "busy" engine exceeding the old global cap on its own must not
truncate a "quiet" engine's numbers at all.

**Update, same day:** the fix above was deployed
(`wrangler deploy --config wrangler.toml`, confirmed via real terminal
output) and `qa-verify-analytics.yml` re-run
([31810805968](https://github.com/jhwiv/ne-racing/actions/runs/31810805968)).
Still 22 discrepancies, but a different symptom this time — see the
v2.49.69 entry directly below, which found and fixed a same-day regression
in this fix.

---

## 2026-08-14 (v2.49.69) — v2.49.68's own fix had a same-day regression; the shared cap needed to differ by filtered-vs-pooled

Direct continuation of the entry above. Re-ran
`qa-verify-analytics.yml` after deploying v2.49.68
([31810805968](https://github.com/jhwiv/ne-racing/actions/runs/31810805968)):
still 22 discrepancies, plus a new tell — the verification script's own
"ground truth" fetch (`/api/picks/history?engine=v2`) reported only 150
picks logged for `v2` instead of the real 282, with only 91 of its real
~149 settled outcomes visible.

**Root cause:** v2.49.68 applied ONE shared per-engine cap (150) to both
the pooled "All" case (genuinely needs a small per-engine slice — N
engines share one invocation's subrequest budget) and the already-filtered
`?engine=X` case (exactly one group, never any cross-engine competition —
never needed lowering at all). `verify_analytics_numbers.js` always calls
filtered, so its own baseline got needlessly capped, and because pending
picks for today's still-unsettled races skew newest, the capped window
filled disproportionately with pending picks, pushing older, already-
settled picks out.

**Also confirmed:** `/api/picks/stats`'s `v2` numbers were byte-identical
between the pre- and post-deploy runs (settled=137, wins=26, ROI=−25.8%,
to the decimal) — consistent with a stale `Cache-Control: max-age=300`
response served from Cloudflare's edge to the verification script's own
un-cache-busted fetch shortly after the deploy.

**Fix:** two cap values — 450 for the filtered single-engine case, 150 for
the pooled multi-engine case — in both `handlePickStats()` and
`handlePickHistory()`. Added cache-busting to
`verify_analytics_numbers.js`'s own fetch calls so this can't happen
again. New tests lock in the regression directly (a filtered request for a
single engine with 300 records — over the pooled cap, under the filtered
one — must see its full history).

**Not yet deployed or re-verified.** Requires another
`wrangler deploy --config wrangler.toml`, then a fresh
`qa-verify-analytics.yml` run, before this can be marked confirmed-correct.
Per `.claude/skills/analytics-qa/SKILL.md`'s standing instruction: do not
assume this fix worked without reading the actual log output of that run.

## 2026-07-25 (v2.49.51) — "Our Picks look wildly better" reported directly; verified correct, fixed the presentation

Reported with screenshots of the live card (not a description): "these
numbers don't make sense intuitively, our picks are wildly better than
the others." Ran the full mandatory process: read this file first, then
triggered `qa-verify-analytics.yml` (run 30162170465) against production
rather than trusting the screenshots or re-deriving from memory.

**Result: zero discrepancies.** Every number on the card is exactly what
an independent recomputation from raw `/api/picks/history` produces:

| Source | Settled | W-L | Win rate | ROI | Avg return/win |
|---|---|---|---|---|---|
| Our Picks (`v2`) | 52 | 11-41 | 21.2% | +19.1% | $12.34 |
| Handicapper Consensus (`crowd`) | 70 | 13-57 | 18.6% | -38.2% | $6.66 |
| Market Favorite (`baseline_ml`) | 137 | 30-107 | 21.9% | -41.5% | $5.35 |

Not a bug: win rates cluster within ~3 points of each other; the ROI gap
is entirely payout size (Our Picks' wins pay ~2-2.3x more per hit), not
hit-rate. Same structural finding as the 2026-07-23 (v2.49.47) entry
below, confirmed still holding two days and ~100 more graded picks later.

**Fix:** added a win-rate comparison strip that renders *before* the ROI
hero figure (previously the "ROI ≠ win rate" explanation existed only as
a sentence *under* the hero — third time this exact ordering mistake has
caused a real misread on this card). The strip shows all three sources'
win rates as equal-scale small bars, so "these three are close" is seen
before "this ROI number is huge," not after. See CHANGELOG v2.49.51 for
the full writeup. Also shipped this session, unrelated to this specific
complaint: v2.49.50 made each source's row in this card clickable,
expanding $ stake/return and by-bet-type detail that was already computed
server-side but never surfaced.

---

## 2026-07-23 (v2.49.49) — Full QA/peer-review pass: ROI basis explained BEFORE the numbers, not after

Triggered by a direct question ("does betting the suggested Action Bet
dollar amount actually yield 87.8%?") and an explicit "this is misleading,
do a real QA and peer review" request. Full audit of the whole "Pick
Accuracy by Source" card, not a one-line patch. Findings, in priority
order:

1. **Root cause:** the only explanation that "ROI" uses a flat reference
   stake (not a literal bet size) lived in one sentence at the *bottom* of
   the card — after every ROI number a reader would already have formed an
   impression from. This is the second time a "flashy number first,
   context after" layout has caused a real misread on this exact card
   (first hero ROI vs. win rate, v2.49.47).
2. **Found while auditing, not asked for:** the existing glossary sentence
   said ROI was "per $2 wagered" unconditionally. False — `logPickToEngine()`
   stakes Exacta Box (Value Play) picks at $4 (2 combos), not $2. The one
   piece of explanation that existed was itself wrong for a third of what
   it described.
3. Confirmed the underlying math is fine: ROI as a percentage is
   stake-size-invariant for a straight Win bet, so the reference-stake %
   really does apply to whatever a user actually bets, as long as they bet
   it consistently. The problem was disclosure (placement + accuracy), not
   the arithmetic.

**Fix:** new explanatory note now renders at the very top of the card,
before the hero figure or any row: "ROI below uses a flat reference stake
($2 for Win bets, $4 for Exacta Box combos) to compare sources fairly —
not a literal bet size. Since ROI is a percentage, the same return applies
to whatever you actually bet (e.g. your suggested Action Bet amount), as
long as you bet it consistently across every pick in that group." Bottom
glossary corrected to state the $2/$4 split accurately (was previously
just wrong) instead of removed, so the two don't contradict each other.
Deliberately kept the "ROI" label as-is (standard handicapping vocabulary
for this audience) — renaming it wasn't the actual problem.

Verified via a real Playwright screenshot with the real confirmed numbers
— note renders first, no layout regression, no console errors. Pure
client-side copy/markup change; no worker.js touch, no redeploy needed.

---

## 2026-07-23 (v2.49.48) — By-conviction (betTag) ROI breakdown added

Follow-up: what would the math look like if only high-conviction (Best Bet)
picks were followed? Pulled real data — the answer is the opposite of the
intuitive one:

| Conviction (betTag) | Settled | W-L | Win rate | ROI |
|---|---|---|---|---|
| Best Bet (highest conviction) | 6 | 1-5 | 16.7% | **-49.0%** |
| Value Play | 5 | 0-5 | 0.0% | **-100.0%** |
| Action Bet (lower conviction) | 24 | 7-17 | 29.2% | **+87.8%** |

Our Picks' entire +30.1% overall ROI is carried by Action Bet, the largest
and lowest-conviction bucket — the headline "high conviction" Best Bet
picks are actually losing. Both Best Bet (n=6) and Value Play (n=5) are
single-digit samples, genuinely too small to treat as a settled verdict —
flagged as such in the UI, not stated as fact.

**Added:** `worker.js`'s `/api/picks/stats` now returns `byBetTag` per
engine (mirrors the existing `byBetType`); the client renders an indented
"By conviction" breakdown under Our Picks only (not meaningful for
baseline_ml/crowd — see below), with a "(small sample)" flag under 10
settled picks. Re-run `scripts/qa/verify_analytics_numbers.js` periodically
to watch these three numbers move as more picks settle — that was the
explicit point of adding this rather than treating it as a one-off answer.

**Requires a manual `wrangler deploy`** — this touches `worker.js`.

---

## 2026-07-23 (v2.49.47) — Hero ROI figure could read as "way more effective" than the win rates support

Direct follow-up question after the fixes below: is it misleading that the
"Leading source" hero shows Our Picks at +30.1% ROI with no other context,
when its win rate (22.9%) is barely different from Market Favorite's
(21.9%) and Handicapper Consensus's (21.3%)? Yes — confirmed, not assumed:
ROI is driven mostly by payout size on wins, not pick accuracy, and Our
Picks' ROI is built from only 8 wins (vs. 28 and 13 for the others), making
it the *least* statistically stable of the three despite getting the
biggest visual treatment.

**Fix:** the hero now shows the leading source's own win rate and settled
count directly beneath its ROI figure, plus one fixed sentence: "ROI
reflects how big the payouts were on wins, not how often a source's picks
actually won — compare win rates directly, especially with fewer picks
settled." Verified via a real Playwright screenshot (not code-read-only) —
renders as three clean lines under the hero, no layout regression, no new
console errors.

---

## 2026-07-23 — Three real, confirmed bugs found and fixed

Reported via a screenshot: rows crammed together, rank badges (1st/2nd/3rd)
visually out of order relative to the rows they labeled, and a request to
remove the "Exacta Box bets only" sub-line. Also asked directly whether it
was plausible for Market Favorite and Handicapper Consensus to be deep in
the negative while Our Picks was strongly positive — verified rather than
assumed.

### Bug 1 — Missing `.mb-3` CSS class (the actual cause of "too close together")

`renderAnalyticsAccuracy()` (`app.html`/`index.html`) wraps the volume line,
hero figure, legend, and every per-source row in `<div class="mb-3">` —
intended to give each block 1.5rem of bottom margin, matching the sibling
utility classes `.mb-1` (0.5rem) and `.mb-2` (1rem) already defined nearby.
**`.mb-3` itself was never defined anywhere in the stylesheet** — confirmed
by grep, not assumption:

```
grep -n '\.mb-1 { margin-bottom' app.html
# .mb-1 { margin-bottom: 0.5rem; } .mb-2 { margin-bottom: 1rem; }
grep -n '\.mb-3\b' app.html
# (no output before the fix)
```

`.mt-3` (margin-*top*: 1.5rem) was defined right next to `.mt-1`/`.mt-2` on
the same line — only the bottom-margin counterpart was missing. Every
`class="mb-3"` in this function was silently a no-op, which is exactly why
rows, the hero figure, and the legend all rendered with zero gap between
them.

**Fix:** added `.mb-3 { margin-bottom: 1.5rem; }` next to `.mb-1`/`.mb-2` in
both `app.html` and `index.html`. Verified `mb-3` is used in exactly 4 places
in the codebase, all inside this one function — the fix is scoped
automatically, no risk of affecting anything outside the Analytics card.

### Bug 2 — Rank badges rendered out of visual order

`renderAnalyticsAccuracy()` computes two different orderings that were never
kept in sync:
- `ranked` — sources with `settled >= 3`, sorted by ROI descending. Badge
  numbers (1/2/3, with gold styling for 1st) come from this array's index.
- `present` — sources with any settled picks, in a **fixed** engine order
  (`v2`, `baseline_ml`, `crowd`, `v1`) regardless of ROI.

Rows were rendered by mapping over `present` (fixed order) while badges came
from `ranked` (ROI order). Whenever the fixed engine order didn't match the
ROI order — which is most of the time — a row in the 2nd visual position
could carry a "3" badge and the 3rd visual row a "2" badge. Confirmed exactly
this in the reported screenshot: visual order was Our Picks (badge 1),
Market Favorite (badge **3**), Handicapper Consensus (badge **2**).

**Fix:** rows now render in `rowOrder = ranked.concat(present minus ranked)`
— ranked sources appear in actual rank order, with any present-but-unranked
sources (settled 1–2, no badge yet) following after in their original order.
Badge number and visual position now always agree.

### Bug 3 — Exacta Box breakout removed per explicit request

The nested "↳ Exacta Box bets only" sub-line (with its own mini bar, ROI,
and win/loss count) under each source's row has been removed entirely, along
with the code that computed it. This was a deliberate, explicit request —
not a bug — do not re-add it without being asked.

### Non-bug: the ROI disparity is real, independently verified

Checked whether it's actually plausible for Market Favorite (`baseline_ml`,
the literal lowest-morning-line-odds horse in every race) and Handicapper
Consensus (`crowd`) to be deep in the negative while Our Picks (`v2`) is
strongly positive, given all three have similar ~21–23% win rates. Ran
`scripts/qa/verify_analytics_numbers.js` against the live worker — **zero
discrepancies**, every number independently recomputed from raw
`/api/picks/history` records matches what `/api/picks/stats` reports. The
explanation: win rates are similar, but average payout per win differs a
lot — Our Picks' 8 winners averaged $12.03/$2-stake, baseline_ml's 28
winners averaged only $5.37, crowd's 13 winners averaged $6.66. Similar hit
rate, very different payout profile — legitimate, not a bug. (This also
matches a known, accepted limitation: `baseline_ml` uses each race's
*morning-line* odds, not live/closing odds, to pick the "favorite" — true
betting favorites using closing odds typically run higher win rates than
this, so a ~22% win rate for the ML-favorite proxy is a known, understood
gap, not a new one.)

---

## Verified baseline (2026-07-23, all-time, via `verify_analytics_numbers.js`)

Use this to sanity-check future drift — these should only ever grow (more
picks settle over time), never shrink or contradict themselves.

| Source | Logged | Settled | W-L | Win rate | Stake | Return | ROI |
|---|---|---|---|---|---|---|---|
| Our Picks (`v2`) | 98 | 35 | 8-27 | 22.9% | $74.00 | $96.26 | +30.1% |
| Market Favorite (`baseline_ml`) | 129 | 128 | 28-100 | 21.9% | $256.00 | $150.48 | -41.2% |
| Handicapper Consensus (`crowd`) | 64 | 61 | 13-48 | 21.3% | $122.00 | $86.58 | -29.0% |

Volume line: **291 total picks logged across 3 sources — 224 graded so far,
67 pending.**

Correct rank order (by ROI, min 3 settled): **1. Our Picks, 2. Handicapper
Consensus, 3. Market Favorite.**

`v2`'s Win-only breakdown (excluding its 2 Exacta Box picks, which the UI no
longer shows but the worker still computes): 33 settled, 8 wins, 24.2% win
rate, +45.8% ROI.

**Last verified:** 2026-07-23, against production, via
`scripts/qa/verify_analytics_numbers.js`. Re-run it, don't assume this table
is still current.

**2026-12-23 foundation note:** `/api/picks/stats` on the live shared Worker
still timed out (`verify_analytics_numbers.js` exceeded 25s) during the
Railbird 2027 backend work. That Worker was not redeployed. The D1 SQL stats
path is covered by `tests/railbird-d1-stats.test.js` and is not live until
cutover. Re-run the production verifier after `railbird-api` is serving
Analytics traffic.
