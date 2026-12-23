/* RAILBIRD_SCORING_INLINE_BEGIN */
/* RailbirdScoring — inlined from packages/scoring/index.js
 * DO NOT EDIT THIS BLOCK BY HAND. Regenerate with:
 *   node scripts/build/inline_scoring.js
 */
(function(global) {
  "use strict";

/**
 * scoring.js — pure scoring + probability engine for the Railbird advice system.
 *
 * Extracted from runAdviceEngine() in index.html so that:
 *   1. The engine can be unit-tested in isolation (`node --test`).
 *   2. The same code runs in the browser PWA and in the offline backtest harness.
 *   3. v1 (heuristic) and v2 (methodology-fixed) implementations live side-by-side
 *      and can be A/B compared on identical inputs.
 *
 * No DOM, no fetch, no storage. Inputs are plain objects; outputs are plain objects.
 *
 * ─── v1 vs v2 ────────────────────────────────────────────────────────────────
 * v1 = exact replication of the current index.html math (for parity tests).
 * v2 = methodology fixes from the May 2026 peer review:
 *   - Real probability via temperature-scaled softmax (NOT score/Σscore).
 *   - Field-strength normalization so composites are comparable across cards.
 *   - Trainer & jockey treated as INDEPENDENT features (not averaged), avoiding
 *     the double-count in races where a leading barn uses the leading rider.
 *   - Bias modifiers are explicitly capped and ordered (style FIRST, rail bump
 *     SECOND, with a single cap) so two boosts can't compound past 100.
 *   - Expert-consensus modifier is OFF in the composite by default (it's still
 *     surfaced separately as a benchmark). Caller can re-enable via opts.
 *   - Data-completeness penalty is unchanged in v2 (already sound).
 *
 *  Both implementations accept the SAME race/horse shape, so callers (UI,
 *  backtest) can swap engines by changing one string.
 */

// ── Class scale (mirrors CLASS_SCALE in index.html) ──────────────────────────
const CLASS_SCALE = {
  'STK-G1': 100, 'STK-G2': 85, 'STK-G3': 72, 'STK-L': 62,
  'AOC': 52, 'ALW': 48, 'MSW': 42, 'MCL': 28, 'CLM': 30,
};

function classValueFor(raceType) {
  if (!raceType) return 40;
  if (CLASS_SCALE[raceType] != null) return CLASS_SCALE[raceType];
  // Lightweight fuzzy match — mirrors mapRaceTypeToCode() in index.html.
  const s = String(raceType).toLowerCase();
  if (s.includes('grade 1') || s.includes('g1')) return CLASS_SCALE['STK-G1'];
  if (s.includes('grade 2') || s.includes('g2')) return CLASS_SCALE['STK-G2'];
  if (s.includes('grade 3') || s.includes('g3')) return CLASS_SCALE['STK-G3'];
  if (s.includes('listed') || s.includes('stakes')) return CLASS_SCALE['STK-L'];
  if (s.includes('optional')) return CLASS_SCALE['AOC'];
  if (s.includes('allowance')) return CLASS_SCALE['ALW'];
  if (s.includes('maiden claim')) return CLASS_SCALE['MCL'];
  if (s.includes('maiden')) return CLASS_SCALE['MSW'];
  if (s.includes('claim')) return CLASS_SCALE['CLM'];
  return 40;
}

// ── Odds parsing (mirrors parseOddsToNum in advice-utils.js) ─────────────────
function parseOddsToNum(ml) {
  if (ml == null) return NaN;
  const s = String(ml).trim();
  const m = s.match(/^(\d+)\s*[\-\/]\s*(\d+)$/);
  if (!m) {
    const n = parseFloat(s);
    return isFinite(n) ? n : NaN;
  }
  const num = parseInt(m[1], 10), den = parseInt(m[2], 10);
  if (!den) return NaN;
  return num / den;
}

// ── Expert-pick matching (mirrors advice-utils.js) ───────────────────────────
function expertPickMatchesHorse(ep, horse) {
  if (!ep || !horse) return false;
  const hasPp = (ep.pick != null && ep.pick !== '');
  if (hasPp) return ep.pick === horse.pp;
  return !!ep.horseName && !!horse.name && ep.horseName === horse.name;
}

function countExpertPicks(race, horse) {
  if (!race || !race.expertPicks || !race.expertPicks.length) return 0;
  const seen = Object.create(null);
  let n = 0;
  race.expertPicks.forEach((ep, i) => {
    if (!expertPickMatchesHorse(ep, horse)) return;
    const key = ep.source || ('__' + i);
    if (seen[key]) return;
    seen[key] = 1;
    n++;
  });
  return n;
}

// ── Per-factor sub-scores (shared between v1 and v2) ─────────────────────────
//
// v2.49.21: brought this into parity with the live engine's Prime-Power-
// blended speedSubScore (index.html/app.html). Previously this file's
// version was figs-only, while extract_features.js (scripts/training/)
// imports THIS function to build the "speed" feature fed to the
// conditional-logit fitter — meaning the fitter would have been calibrating
// its speed weight against a completely different quantity than the one
// the live engine actually multiplies that weight against, a silent
// train/serve skew. This has no effect on live scoring today (this file is
// not what index.html/app.html run inline) but fixes the skew for whenever
// fitted weights are next trained. The Prime Power calibration below uses
// the corrected piecewise-linear anchors (PP100->30, PP120->55, PP140->80,
// PP160->95) fixed the same day in the live engine — see CHANGELOG.md.
function speedSubScore(horse) {
  const figs = (horse.speedFigs || []).filter(f => f != null);
  const pp = (horse.primePower != null && isFinite(horse.primePower)) ? horse.primePower : null;

  const PP_CAL = [[100, 30], [120, 55], [140, 80], [160, 95]];
  let ppScore = null;
  if (pp != null) {
    if (pp <= PP_CAL[0][0]) {
      const slope = (PP_CAL[1][1] - PP_CAL[0][1]) / (PP_CAL[1][0] - PP_CAL[0][0]);
      ppScore = PP_CAL[0][1] + slope * (pp - PP_CAL[0][0]);
    } else if (pp >= PP_CAL[PP_CAL.length - 1][0]) {
      const last = PP_CAL.length - 1;
      const slope = (PP_CAL[last][1] - PP_CAL[last - 1][1]) / (PP_CAL[last][0] - PP_CAL[last - 1][0]);
      ppScore = PP_CAL[last][1] + slope * (pp - PP_CAL[last][0]);
    } else {
      for (let i = 0; i < PP_CAL.length - 1; i++) {
        if (pp >= PP_CAL[i][0] && pp <= PP_CAL[i + 1][0]) {
          const slope = (PP_CAL[i + 1][1] - PP_CAL[i][1]) / (PP_CAL[i + 1][0] - PP_CAL[i][0]);
          ppScore = PP_CAL[i][1] + slope * (pp - PP_CAL[i][0]);
          break;
        }
      }
    }
    ppScore = Math.min(100, Math.max(0, ppScore));
  }

  let figScore = null;
  if (figs.length) {
    const avg = figs.reduce((a, b) => a + b, 0) / figs.length;
    figScore = Math.min(100, Math.max(0, ((avg - 45) / 45) * 100));
    const latest = figs[figs.length - 1];
    const highest = Math.max(...figs);
    if (latest === highest && figs.length > 1) figScore = Math.min(100, figScore + 8);
    const lowest = Math.min(...figs);
    if (latest === lowest && figs.length > 1) figScore = Math.max(0, figScore - 5);
  }

  let s;
  if (ppScore != null && figScore != null) s = ppScore * 0.7 + figScore * 0.3;
  else if (ppScore != null) s = ppScore;
  else if (figScore != null) s = figScore;
  else return { score: 50, n: 0 };

  return { score: s, n: figs.length, ppUsed: ppScore != null };
}

function classSubScore(horse, raceClassVal) {
  const lastClassVal = (horse.lastClass && CLASS_SCALE[horse.lastClass] != null)
    ? CLASS_SCALE[horse.lastClass]
    : raceClassVal;
  const diff = lastClassVal - raceClassVal;
  if (diff > 20) return 90;
  if (diff > 10) return 75;
  if (diff > 0)  return 60;
  if (diff === 0) return 50;
  if (diff > -10) return 35;
  return 20;
}

// ── Piecewise-linear interpolation (shared, v2 continuous sub-scores) ───────
// v2.49.75: classSubScore/freshnessSubScore/trainerJockeySubScore_v2 squash a
// genuinely continuous underlying quantity (class-level diff, days since last
// race, jockey/trainer win%) into 4-6 discrete step values, throwing away real
// resolution the conditional logit fitter could otherwise use. This threw
// away information for no benefit -- the step boundaries were never
// backtested, just hand-picked, and a continuous function through the SAME
// anchor points (bucket midpoints, so the calibration intent is preserved)
// loses nothing the steps had and gains real resolution between and beyond
// them. `knots` = [[x0,y0],[x1,y1],...] sorted ascending by x; flat
// extrapolation beyond the first/last knot (matches the old step functions'
// own flat-beyond-the-extremes behavior).
function piecewiseLinear(x, knots) {
  if (!knots.length) return 50;
  if (x <= knots[0][0]) return knots[0][1];
  if (x >= knots[knots.length - 1][0]) return knots[knots.length - 1][1];
  for (let i = 0; i < knots.length - 1; i++) {
    const [x0, y0] = knots[i], [x1, y1] = knots[i + 1];
    if (x >= x0 && x <= x1) {
      if (x1 === x0) return y0;
      const t = (x - x0) / (x1 - x0);
      return y0 + t * (y1 - y0);
    }
  }
  return knots[knots.length - 1][1];
}

// v2: continuous replacement for classSubScore's discrete diff buckets.
// Knots are the OLD buckets' representative midpoints (e.g. diff=5 for the
// (0,10] bucket that used to flatly return 60), so the calibration intent is
// unchanged -- only the plateaus become smooth interpolation.
const CLASS_KNOTS_V2 = [[-15, 20], [-5, 35], [0, 50], [5, 60], [15, 75], [25, 90]];
function classSubScore_v2(horse, raceClassVal) {
  const lastClassVal = (horse.lastClass && CLASS_SCALE[horse.lastClass] != null)
    ? CLASS_SCALE[horse.lastClass]
    : raceClassVal;
  const diff = lastClassVal - raceClassVal;
  return piecewiseLinear(diff, CLASS_KNOTS_V2);
}

// v2.49.53: 'E' and 'EP' were the only front-running codes recognized here
// and in buildPaceContext() below. Real running-style data (confirmed
// against 1272 real horse-entries) uses 'E/P' (slash form) for the same
// Early/Presser style, and 'P' (Presser) for the single most common style
// value in the corpus -- together over half of all real entries, every one
// of which silently fell through to the neutral 50 regardless of context.
// isFrontRunning() is the one place both functions now read from.
function isFrontRunning(style) {
  return style === 'E' || style === 'EP' || style === 'E/P';
}
function isCloserStyle(style) {
  return style === 'S' || style === 'SS';
}

function paceSubScore(horse, paceContext) {
  const style = horse.runningStyle || '';
  const { loneSpeed, hotPace } = paceContext;
  if (loneSpeed && isFrontRunning(style)) return 80;
  if (hotPace && isCloserStyle(style)) return 70;
  if (hotPace && isFrontRunning(style)) return 30;
  return 50;
}

// v1: average of (jockey%, trainer%) then bucketize. Double-counts when a leading
//     barn uses a leading rider, which is the most common scenario at SAR/BEL/AQU.
function trainerJockeySubScore_v1(horse) {
  const jky = parseFloat(horse.jockeyPct) || 0;
  const trn = parseFloat(horse.trainerPct) || 0;
  const avg = (jky + trn) / 2;
  if (avg >= 22) return 95;
  if (avg >= 18) return 80;
  if (avg >= 14) return 65;
  if (avg >= 10) return 50;
  if (avg >= 6)  return 35;
  return 20;
}

// v2: score jockey and trainer independently, then take a soft-max blend so a
//     hot rider on a cold barn still gets credit, and the same hot rider on the
//     same hot barn does NOT get scored ~2× as much as either alone.
// v2.49.75: replaced the discrete 6-step bucket() with piecewiseLinear()
// through the same anchor points (bucket midpoints) -- continuous now, same
// calibration intent. See the piecewiseLinear() comment above classSubScore_v2.
const TJ_KNOTS_V2 = [[3, 20], [8, 35], [12, 50], [16, 65], [20, 80], [25, 95]];
function trainerJockeySubScore_v2(horse) {
  const jky = parseFloat(horse.jockeyPct) || 0;
  const trn = parseFloat(horse.trainerPct) || 0;
  const jScore = piecewiseLinear(jky, TJ_KNOTS_V2);
  const tScore = piecewiseLinear(trn, TJ_KNOTS_V2);
  // Blend: 60% the better of the two, 40% the worse. Avoids double-counting
  // while still rewarding two-strong setups slightly over one-strong.
  const hi = Math.max(jScore, tScore);
  const lo = Math.min(jScore, tScore);
  return 0.6 * hi + 0.4 * lo;
}

// v1: apply style bonus, then rail bonus on top — can stack to 95 with no cap on the
//     intermediate step. v2: cap each step explicitly and apply rail as a smaller
//     additive shift rather than +15 on the already-boosted value.
function biasSubScore_v1(horse, bias) {
  if (!bias) return 50;
  const style = horse.runningStyle || '';
  const pp = horse.pp || 0;
  let s = 50;
  if (bias.style === 'Speed' && (style === 'E' || style === 'EP')) s = 80;
  else if (bias.style === 'Closers' && (style === 'S' || style === 'SS')) s = 80;
  if (bias.rail === 'Inside' && pp <= 3) s = Math.min(100, s + 15);
  else if (bias.rail === 'Outside' && pp >= 7) s = Math.min(100, s + 15);
  return s;
}

function biasSubScore_v2(horse, bias) {
  if (!bias) return 50;
  const style = horse.runningStyle || '';
  const pp = horse.pp || 0;
  // Style component: -15..+25 around 50.
  let styleBump = 0;
  if (bias.style === 'Speed' && (style === 'E' || style === 'EP')) styleBump = 25;
  else if (bias.style === 'Closers' && (style === 'S' || style === 'SS')) styleBump = 25;
  else if (bias.style === 'Speed' && (style === 'S' || style === 'SS')) styleBump = -15;
  else if (bias.style === 'Closers' && (style === 'E' || style === 'EP')) styleBump = -15;
  // Rail component: independent additive, smaller magnitude than v1.
  let railBump = 0;
  if (bias.rail === 'Inside' && pp <= 3) railBump = 10;
  else if (bias.rail === 'Outside' && pp >= 7) railBump = 10;
  else if (bias.rail === 'Inside' && pp >= 9) railBump = -8;
  else if (bias.rail === 'Outside' && pp <= 2) railBump = -8;
  return Math.max(0, Math.min(100, 50 + styleBump + railBump));
}

function freshnessSubScore(horse, today) {
  if (!horse.lastRaceDate) return 50;
  const ref = today ? new Date(today + 'T12:00:00') : new Date();
  const daysSince = Math.floor((ref - new Date(horse.lastRaceDate + 'T12:00:00')) / 86400000);
  if (daysSince >= 14 && daysSince <= 28) return 80;
  if (daysSince >= 7 && daysSince < 14)   return 65;
  if (daysSince > 28 && daysSince <= 60)  return 55;
  if (daysSince > 60 && daysSince <= 90)  return 35;
  if (daysSince > 90) return 20;
  return 50;
}

// v2: continuous replacement for the discrete daysSince buckets above -- a
// non-monotonic "bump" peaking at the old sweet-spot bucket's representative
// day count, falling off (asymmetrically, matching the old buckets' own
// asymmetry) on both sides. Knots are the old buckets' midpoints.
const FRESH_KNOTS_V2 = [[3, 50], [10, 65], [21, 80], [44, 55], [75, 35], [120, 20]];
function freshnessSubScore_v2(horse, today) {
  if (!horse.lastRaceDate) return 50;
  const ref = today ? new Date(today + 'T12:00:00') : new Date();
  const daysSince = Math.floor((ref - new Date(horse.lastRaceDate + 'T12:00:00')) / 86400000);
  return piecewiseLinear(daysSince, FRESH_KNOTS_V2);
}

// v2.49.74: the market's own price is, by a wide margin, the single most
// informative signal available for any given race -- baseline_ml (morning-
// line favorite) hits 29.2% of races outright, comfortably beating every
// composite-score configuration tried so far (21-22% top-1, even after the
// v2.49.72 sign fix). Rather than try to out-predict the market from a
// standing start using six hand-designed heuristics, fold the market's own
// implied win probability in as a seventh feature and let conditional logit
// decide how much weight the OTHER six deserve on top of it. This is the
// standard shape a real edge takes: market probability + a residual term
// from information the market hasn't fully priced in -- not a fully
// independent model that has to out-forecast the market cold. It also turns
// `overlay` (modelProb - impliedProb, see attachOverlay below) into a
// genuine measure of "how much do our OTHER features move us away from the
// market," instead of noise from an under-powered from-scratch model.
function marketSubScore(horse) {
  const mlOdds = parseOddsToNum(horse.ml);
  const liveOdds = horse.liveOdds ? parseOddsToNum(horse.liveOdds) : 0;
  const marketOdds = liveOdds > 0 ? liveOdds : mlOdds;
  if (!(marketOdds > 0) || !isFinite(marketOdds)) return { score: 50, n: 0 };
  const impliedProb = 1 / (marketOdds + 1);
  // Map implied probability to a 0..100 scale via its logit, affine-fit so
  // p=0.02 (50-1) -> ~10, p=0.10 (9-1) -> ~40, p=0.333 (2-1) -> ~68,
  // p=0.50 (even) -> ~80 -- a monotonic, roughly-centered transform of the
  // same quantity attachOverlay() below compares modelProb against.
  const clamped = Math.min(0.9, Math.max(0.01, impliedProb));
  const logit = Math.log(clamped / (1 - clamped));
  const score = Math.max(0, Math.min(100, 80 + 18 * logit));
  return { score, n: 1 };
}

// ── Independent PP-feed sub-scores (workouts, trip trouble, data-driven bias) ──
//
// v2.49.78 (unfitted, opt-in): tools/parse_pp_feed.js reads a real, independent
// (confirmed non-Brisnet) PP source that carries two things nothing else in
// this pipeline has: a workout tab (up to 12 works/horse) and full trip
// comments + running-line points of call for up to 10 past races/horse. These
// three functions are NEW -- not a replacement for any existing sub-score --
// and are deliberately NOT wired into compositeForHorse()'s default weight set
// (DEFAULT_V2_WEIGHTS has no keys for them, and no fitted-weights payload can
// yet, since only one day's data exists as of this writing). scoreRace() only
// computes and attaches them when `horse.ppFeed` is present (opts.ppFeed data
// merged onto the horse by the caller) -- existing production behavior for
// every horse without this data is completely unchanged.
//
// Each returns a 0-100 score, 50 = neutral/no-signal, same convention as every
// other sub-score in this file. Do NOT fold these into DEFAULT_V2_WEIGHTS or
// treat their current hand-picked shape as validated -- that requires a real
// chronological holdout backtest once enough days of this feed accumulate to
// have known outcomes to fit against (a single pre-race card has no results
// yet). See docs/DATA_WISHLIST.md's decision log (2026-08-26 entry).

function parsePpDate(yyyymmdd) {
  if (!yyyymmdd || yyyymmdd.length !== 8) return null;
  const iso = `${yyyymmdd.slice(0, 4)}-${yyyymmdd.slice(4, 6)}-${yyyymmdd.slice(6, 8)}T12:00:00`;
  const d = new Date(iso);
  return isNaN(d.getTime()) ? null : d;
}

// Recency of the most recent workout, bumped for a tight recent cluster of
// works and for the most recent work being a bullet (fastest of the day at
// that distance) -- both standard, well-established handicapping signals for
// physical readiness. Knots: a work too recent (<3d) is discounted slightly
// (no time to absorb it); the sweet spot is ~5-10 days out; stale (>35d with
// no intervening race) is a real fitness concern.
const WORKOUT_RECENCY_KNOTS = [[2, 55], [6, 68], [10, 62], [21, 50], [35, 38], [60, 25]];
function workoutSubScore(horse, today) {
  const workouts = (horse.ppFeed && horse.ppFeed.workouts) || [];
  if (!workouts.length) return 50;
  const ref = today ? new Date(today + 'T12:00:00') : new Date();
  const dated = workouts
    .map(w => ({ w, d: parsePpDate(w.date) }))
    .filter(x => x.d)
    .sort((a, b) => b.d - a.d);
  if (!dated.length) return 50;

  const mostRecent = dated[0];
  const daysSince = Math.floor((ref - mostRecent.d) / 86400000);
  let score = piecewiseLinear(daysSince, WORKOUT_RECENCY_KNOTS);

  const within45 = dated.filter(x => (ref - x.d) / 86400000 <= 45).length;
  if (within45 >= 4) score += 8;
  else if (within45 <= 1) score -= 8;

  if (mostRecent.w.bullet) score += 10;

  return Math.max(0, Math.min(100, score));
}

// Free-text trip comment from the single most recent past race, checked for
// established trouble-in-running language. A troubled trip that still
// finished close to the winner is a real, well-established "improve next out"
// signal (the horse ran into traffic/bad luck, not a lack of ability); a
// clean, trouble-free trip is left neutral (absence of trouble is not itself
// positive evidence -- it's the default, most-common case).
const TRIP_TROUBLE_RE = /steadi|block|check|bump|forced|in tight|altered course|stumbl|broke slow|broke in a tangle|no room|taken up|clipped heels|shuffled back/i;
function tripTroubleSubScore(horse) {
  const past = (horse.ppFeed && horse.ppFeed.pastRaces) || [];
  if (!past.length) return 50;
  const last = past[0];
  const text = `${last.tripComment || ''} ${last.extendedStartComment || ''}`.toLowerCase();
  if (!TRIP_TROUBLE_RE.test(text)) return 50;
  const margin = last.finishMargin;
  if (margin == null) return 55;
  if (margin <= 2) return 70;
  if (margin <= 5) return 60;
  return 45;
}

// Cross-references this meet's REAL, quantified post-position and
// running-style win% (from tools/parse_pp_feed.js's biasStats block) against
// this horse's own post position and running style. Distinct from the
// existing biasSubScore_v1/v2 (which apply a coarse hand-entered {style,rail}
// classification with no numbers behind it) -- this is the data-driven
// version of the same concept, computed only when real meet stats are present.
function dataDrivenBiasSubScore(horse) {
  const stats = horse.ppFeed && horse.ppFeed.biasStats;
  if (!stats) return 50;
  // Prefer the ppFeed's own parsed post position (F4 Post Position) over
  // horse.pp -- pp is the program number, not the starting gate position,
  // and the two are not guaranteed to match.
  const pp = (horse.ppFeed && horse.ppFeed.postPosition != null)
    ? horse.ppFeed.postPosition
    : (horse.postPosition || horse.pp || 0);
  const style = horse.runningStyle || '';

  let postWinPct = null;
  const post = stats.postBiasMeet || {};
  if (pp >= 1 && pp <= 1 && post.rail != null) postWinPct = post.rail;
  else if (pp >= 1 && pp <= 3 && post.oneToThree != null) postWinPct = post.oneToThree;
  else if (pp >= 4 && pp <= 7 && post.fourToSeven != null) postWinPct = post.fourToSeven;
  else if (pp >= 8 && post.eightPlus != null) postWinPct = post.eightPlus;

  let styleWinPct = null;
  const paceStats = stats.paceStyleWinPctMeet || {};
  if (isFrontRunning(style)) styleWinPct = style === 'P' ? paceStats.P : (paceStats.EP != null ? paceStats.EP : paceStats.E);
  else if (isCloserStyle(style)) styleWinPct = paceStats.S;

  const pcts = [postWinPct, styleWinPct].filter(v => v != null);
  if (!pcts.length) return 50;
  const avgPct = pcts.reduce((a, b) => a + b, 0) / pcts.length;
  // A single-style/single-post-zone meet-average win% would be ~(100/fieldSize)
  // in a bias-free world; real fields run ~6-10 horses, so ~12-16% is neutral.
  // Map 0%->20, 14%->50, 40%+->85, roughly linear between.
  const score = 20 + (avgPct / 40) * 65;
  return Math.max(0, Math.min(100, score));
}

function dataCompleteness(horse) {
  let n = 0;
  const figs = (horse.speedFigs || []).filter(f => f != null);
  if (figs.length >= 1) n++;
  if (figs.length >= 2) n++;
  if (figs.length >= 3) n++;
  if (horse.runningStyle) n++;
  if ((parseFloat(horse.jockeyPct) || 0) > 0) n++;
  if ((parseFloat(horse.trainerPct) || 0) > 0) n++;
  if (horse.lastClass) n++;
  // v2.46.0: when Brisnet Prime Power is present, the runner has full PP
  // coverage from a primary vendor — anchor completeness to 1.0 so the
  // sub-3/7 and sub-4/7 penalty multipliers in compositeForHorse() do not
  // unfairly knock down well-documented Brisnet horses just because the
  // legacy fig/jky/trainer fields are sparse.
  // v2.49.20: use the same >0 guard as jockeyPct/trainerPct above -- a real
  // Brisnet Prime Power is never legitimately 0 (documented range ~80-165),
  // so primePower:0 only occurs from malformed upstream data. `!= null`
  // treated that as "fully complete" (return 1, no penalty) at the exact
  // same time speedSubScore() computes the worst-possible speed sub-score
  // for it -- a data-completeness signal directly contradicting the speed
  // signal for the same malformed row.
  //
  // v2.49.72: restored here after discovering this fix existed live in
  // index.html/app.html's hand-inlined RailbirdScoring block but had never
  // been ported back into this canonical module -- the inline-sync check
  // (tests/inline-scoring-sync.test.js) had been failing, silently, for an
  // unknown period before this session, meaning scripts/lib/scoring.js (the
  // source every unit test and backtest run treats as ground truth) had
  // already drifted from what the live app actually runs. Restoring parity
  // in this direction (bring scoring.js up to what's live) rather than the
  // other way (regenerate the live block from the stale scoring.js and
  // silently drop the fix), which is what a blind re-sync would have done.
  if ((parseFloat(horse.primePower) || 0) > 0) return 1;
  return n / 7;
}

// ── Pace context (shared) ────────────────────────────────────────────────────
function buildPaceContext(horses) {
  const styles = horses.map(h => h.runningStyle || '');
  const frontRunners = styles.filter(isFrontRunning).length;
  return { frontRunners, loneSpeed: frontRunners === 1, hotPace: frontRunners >= 3 };
}

// ── Field-strength normalization (v2 only) ───────────────────────────────────
// Returns a multiplier that pulls composites toward 50 when the field is weak
// (so a 75 in a 5-horse MCL is not treated like a 75 in a 12-horse stakes).
function fieldStrengthMultiplier(scoredArr) {
  const speeds = scoredArr.map(s => s.speedScore).filter(v => v != null);
  if (!speeds.length) return 1;
  const avg = speeds.reduce((a, b) => a + b, 0) / speeds.length;
  const max = Math.max(...speeds);
  // Strong field: high avg AND high max. Weak field: low avg.
  // Multiplier ranges roughly 0.92..1.08.
  const strength = (avg / 60 + max / 90) / 2; // ~1.0 at avg=60, max=90
  return Math.max(0.92, Math.min(1.08, strength));
}

// ── Composite scoring ────────────────────────────────────────────────────────
// Hand-picked v2 defaults (the 6-vector originally hard-coded in compositeForHorse).
// Sum to 1.0 by construction so the composite stays on the same 0..100 scale.
const DEFAULT_V2_WEIGHTS = Object.freeze({
  speed: 0.35, class: 0.20, pace: 0.15, tj: 0.15, bias: 0.10, fresh: 0.05,
});

/**
 * Validate and accept a fitted-weights payload (the data/weights/v2.json shape
 * written by scripts/training/fit_logit.py).
 *
 * Returns `{ weights, n_races, status }` when the payload is usable, else null.
 * Callers may further gate on n_races (the engine wires this with a 200-race
 * threshold, matching --min-races in the fitter).
 */
function loadFittedWeights(payload) {
  if (!payload || typeof payload !== 'object') return null;
  if (payload.status && payload.status !== 'fitted') return null;
  const arr = Array.isArray(payload.weights_normalized) ? payload.weights_normalized : null;
  const feats = Array.isArray(payload.features) ? payload.features : null;
  // v2.49.74: 7 features (added `market`, see marketSubScore() above). A
  // pre-v2.49.74 6-feature payload is rejected here (falls back to
  // DEFAULT_V2_WEIGHTS at every call site) rather than partially accepted --
  // safer during rollout than silently treating market as some default.
  if (!arr || !feats || arr.length !== 7 || feats.length !== 7) return null;
  // Build a {speed,class,pace,tj,bias,fresh,market} object from the fitted features.
  const required = ['speed', 'class', 'pace', 'tj', 'bias', 'fresh', 'market'];
  const w = {};
  for (let i = 0; i < required.length; i++) {
    const featIdx = feats.indexOf(required[i]);
    if (featIdx < 0) return null;
    const v = Number(arr[featIdx]);
    if (!isFinite(v)) return null;
    w[required[i]] = v;
  }
  // Normalize MAGNITUDE only, by dividing every beta by the sum of absolute
  // values (so Σ|w_k| = 1) -- but keep the SIGN the fit actually found.
  //
  // v2.49.72: this used to Math.abs() every beta before normalizing, discarding
  // sign entirely, on the stated assumption that "higher sub-score = better" is
  // always true. It isn't -- the real fitted data/weights/v2.json (559 real SAR
  // races) came back with beta_pace = -0.985 (se 0.38, |z|~2.6) and
  // beta_fresh = -2.294 (se 0.79, |z|~2.9): both are statistically real
  // negative effects, not noise (contrast beta_bias = 0.0006 with se 31.6 --
  // that one really is unidentified noise, and stays ~0 either way). Stripping
  // that sign meant compositeForHorse() was adding paceScore/freshnessScore
  // in with a POSITIVE weight when the fitted data said horses scoring higher
  // on those two sub-scores were, controlling for the rest, LESS likely to
  // win -- fresh alone carried 30% of the total composite weight, applied
  // backwards. Confirmed via scripts/backtest/run.js against the real 2023-
  // 2026 corpus: v2's top-1 hit rate (21.5%) was *worse* than baseline_ml
  // (morning-line favorite, 29.2%), and live pick history showed Best Bet
  // (the single highest-composite horse) at 1-20 (4.8%) and Value Play
  // (overlay-selected) at 0-12 -- both selection paths read directly off this
  // composite/modelProb, so a sign error here corrupts them most. See
  // compositeForHorse() below for how the now-signed weight is applied.
  let absSum = 0;
  for (const k of required) absSum += Math.abs(w[k]);
  if (absSum === 0) return null;
  for (const k of required) w[k] /= absSum;
  return {
    weights: w,
    n_races: Number(payload.n_races) || 0,
    status: payload.status || 'fitted',
    trained_at: payload.trained_at || null,
  };
}

function compositeForHorse(horse, race, paceCtx, bias, opts) {
  const version = opts.version;
  const raceClassVal = classValueFor(race.type);

  const speedRes = speedSubScore(horse);
  const speedScore = speedRes.score;
  // v2.49.75: v2 gets the continuous (piecewise-linear) replacements for
  // class/freshness's discrete step buckets; v1 stays on the original
  // functions, unchanged, same as the existing tj/bias version split.
  const classScore = version === 'v2'
    ? classSubScore_v2(horse, raceClassVal)
    : classSubScore(horse, raceClassVal);
  const paceScore  = paceSubScore(horse, paceCtx);
  const tjScore    = version === 'v2'
    ? trainerJockeySubScore_v2(horse)
    : trainerJockeySubScore_v1(horse);
  const biasScore  = version === 'v2'
    ? biasSubScore_v2(horse, bias)
    : biasSubScore_v1(horse, bias);
  const freshScore = version === 'v2'
    ? freshnessSubScore_v2(horse, opts.today)
    : freshnessSubScore(horse, opts.today);
  // v2.49.74: only meaningful for v2 (fed to the fitter as a 7th feature so
  // it earns its own weight rather than being hand-picked); v1 stays exactly
  // as it always scored, since DEFAULT_V2_WEIGHTS has no `market` key and the
  // `|| 0` below gives it zero contribution whenever a weights map lacks one.
  const marketScore = version === 'v2' ? marketSubScore(horse).score : 50;
  const completeness = dataCompleteness(horse);

  // Use fitted v2 weights when supplied (and only for v2 engine); else fall
  // back to the hand-picked defaults. DEFAULT_V2_WEIGHTS are all-positive and
  // sum to 1 by construction; fittedWeights (v2.49.72+) are signed and sum in
  // ABSOLUTE VALUE to 1 (loadFittedWeights above), since conditional logit can
  // -- and here, does -- find a feature runs the opposite direction from the
  // hand-designed "higher sub-score = better" assumption.
  //
  // Apply each weight to the sub-score's DEVIATION from the neutral midpoint
  // (50), not the raw sub-score, so a negative weight correctly PULLS the
  // composite down when that sub-score is above-neutral, instead of requiring
  // every weight to be positive and sum to exactly 1. When all weights are
  // positive and sum to 1 (DEFAULT_V2_WEIGHTS, or an all-positive fit) this is
  // algebraically identical to the old plain weighted sum -- it only changes
  // behavior for a negatively-signed fitted feature (pace, fresh today).
  //
  // `market` (v2.49.74) is looked up with `|| 0` because DEFAULT_V2_WEIGHTS
  // has no `market` key at all -- the hand-picked heuristic blend never used
  // market odds, and stays that way; only a real fit (data/weights/v2.json,
  // 7-feature schema) gives it a nonzero weight.
  const w = (version === 'v2' && opts.fittedWeights) ? opts.fittedWeights : DEFAULT_V2_WEIGHTS;
  let composite = 50
                + (speedScore - 50) * w.speed + (classScore - 50) * w.class
                + (paceScore  - 50) * w.pace  + (tjScore     - 50) * w.tj
                + (biasScore  - 50) * w.bias  + (freshScore  - 50) * w.fresh
                + (marketScore - 50) * (w.market || 0);

  // Equipment change (both versions keep this; small directional effect).
  if (horse.equipmentChanges) composite = Math.min(100, composite + 5);

  // Data completeness penalty (both versions).
  if (completeness < 3 / 7) composite *= 0.70;
  else if (completeness < 4 / 7) composite *= 0.85;

  // Expert consensus:
  //   v1 = add into composite (legacy double-counting concern)
  //   v2 = OFF by default (still surfaced as a separate benchmark in the UI)
  const expertCount = countExpertPicks(race, horse);
  const includeExpertInComposite = opts.includeExpertInComposite === true
    || (version === 'v1' && opts.includeExpertInComposite !== false);

  if (includeExpertInComposite) {
    if (expertCount >= 4) composite = Math.min(100, composite + 14);
    else if (expertCount === 3) composite = Math.min(100, composite + 10);
    else if (expertCount === 2) composite = Math.min(100, composite + 6);
    else if (expertCount === 1) composite = Math.min(100, composite + 3);
  }

  // v2.49.78: independent PP-feed sub-scores. Computed and attached whenever
  // horse.ppFeed is present, purely as new diagnostic fields -- deliberately
  // NOT added into `composite` above (no fitted weight exists for them; see
  // the comment above workoutSubScore()). A horse with no ppFeed data behaves
  // completely unchanged.
  const hasPpFeed = !!horse.ppFeed;
  const workoutScore = hasPpFeed ? workoutSubScore(horse, opts.today) : null;
  const tripScore = hasPpFeed ? tripTroubleSubScore(horse) : null;
  const dataBiasScore = hasPpFeed ? dataDrivenBiasSubScore(horse) : null;

  return {
    horse,
    score: composite,
    speedScore, classScore, paceScore, tjScore, biasScore, freshnessScore: freshScore,
    marketScore,
    workoutScore, tripScore, dataBiasScore,
    completeness,
    expertMatchCount: expertCount,
    modelProb: 0, impliedProb: 0, overlay: 0,
  };
}

// ── Probability normalization ────────────────────────────────────────────────
// v1: score-share. Mathematically not a probability (just a normalization of
//     positive numbers); kept for parity with current production.
// v2: temperature-scaled softmax over composites.
//     T=13, backtested 2026-08-21 (v2.49.74, after adding `market` as a 7th
//     fitted feature -- see marketSubScore() above) against the real 2023-
//     2026 corpus across the same 4 independent chronological holdout splits
//     (train-frac 0.5/0.6/0.7/0.8) used for the original T=20 decision: T=13
//     minimized holdout log-loss in every split (flat optimum spans T=12-14;
//     an oracle search of the HOLDOUT itself, not just train, agreed within
//     that same narrow band on all 4 splits). T=20 was calibrated for the
//     OLD, 6-feature composite's dispersion -- once `market` (which alone
//     carries more than half the fitted composite weight) was added, the
//     composite's typical spread changed enough that T=20 was no longer
//     optimal; re-validating temperature after any material composite change
//     going forward, not just assuming a prior T carries over, is the
//     takeaway here. Temperature only rescales probability DISPERSION -- it
//     cannot change which horse ranks #1 (softmax is monotonic in the
//     underlying score), so this has zero effect on Best Bet/Action Bet
//     selection or their ROI; it only makes modelProb (and therefore the
//     overlay = modelProb - market calculation) a more honest estimate.
function probabilityNormalizeV1(scored) {
  const sum = scored.reduce((acc, s) => acc + Math.max(s.score, 1), 0);
  scored.forEach(s => { s.modelProb = Math.max(s.score, 1) / sum; });
}

function probabilityNormalizeV2(scored, temperature) {
  const T = temperature || 13;
  // Softmax with numerical stability.
  const maxS = Math.max(...scored.map(s => s.score));
  const exps = scored.map(s => Math.exp((s.score - maxS) / T));
  const sum = exps.reduce((a, b) => a + b, 0) || 1;
  scored.forEach((s, i) => { s.modelProb = exps[i] / sum; });
}

// ── Overlay (shared) ─────────────────────────────────────────────────────────
function attachOverlay(scored) {
  scored.forEach(s => {
    const mlOdds = parseOddsToNum(s.horse.ml);
    const liveOdds = s.horse.liveOdds ? parseOddsToNum(s.horse.liveOdds) : 0;
    const marketOdds = liveOdds > 0 ? liveOdds : mlOdds;
    s.impliedProb = marketOdds > 0 ? 1 / (marketOdds + 1) : 0;
    s.overlay = s.impliedProb > 0 ? s.modelProb - s.impliedProb : 0;
    s.mlImpliedProb = mlOdds > 0 ? 1 / (mlOdds + 1) : 0;
    s.mlOverlay = s.mlImpliedProb > 0 ? s.modelProb - s.mlImpliedProb : 0;
    s.usedLiveOdds = liveOdds > 0;
  });
}

// ── Public: score a single race ──────────────────────────────────────────────
/**
 * Score a race.
 *
 * @param {Object} race           — { type, horses[], expertPicks?[] }
 * @param {Object} opts
 * @param {string} opts.version   — 'v1' (parity) | 'v2' (methodology-fixed)
 * @param {Object} opts.bias      — { style, rail } or null
 * @param {string} opts.today     — 'YYYY-MM-DD' for freshness calc; defaults to now
 * @param {number} opts.temperature — softmax temperature (v2 only); default 20
 * @param {boolean} opts.includeExpertInComposite — override default per-version
 * @returns {Array} scored — sorted by composite desc, with modelProb / overlay attached
 */
function scoreRace(race, opts) {
  opts = opts || {};
  const version = opts.version === 'v2' ? 'v2' : 'v1';
  const horses = (race.horses || []).filter(h => !h.scratched);
  if (!horses.length) return [];

  // Resolve fitted weights (v2-only). Caller may pass either a parsed
  // weights-file payload (we normalize it) or an already-normalized weights map.
  let fittedWeights = null;
  if (version === 'v2' && opts.fittedWeights) {
    if (opts.fittedWeights.weights_normalized) {
      // raw weights-file payload
      const loaded = loadFittedWeights(opts.fittedWeights);
      if (loaded) fittedWeights = loaded.weights;
    } else if (typeof opts.fittedWeights.speed === 'number') {
      fittedWeights = opts.fittedWeights;
    }
  }

  const paceCtx = buildPaceContext(horses);
  let scored = horses.map(h => compositeForHorse(h, race, paceCtx, opts.bias, {
    version, today: opts.today,
    includeExpertInComposite: opts.includeExpertInComposite,
    fittedWeights,
  }));

  if (version === 'v2') {
    const mult = fieldStrengthMultiplier(scored);
    scored.forEach(s => {
      // Pull weak-field scores toward 50; boost strong-field scores slightly.
      s.score = 50 + (s.score - 50) * mult;
      s.fieldStrengthMult = mult;
    });
    probabilityNormalizeV2(scored, opts.temperature);
  } else {
    probabilityNormalizeV1(scored);
  }

  attachOverlay(scored);
  scored.sort((a, b) => b.score - a.score);
  return scored;
}

// ── Public: score every race on a card ───────────────────────────────────────
function scoreCard(races, opts) {
  return (races || []).map(race => ({
    race,
    scored: scoreRace(race, opts),
  }));
}

// ── Public: grade + confidence (shared) ──────────────────────────────────────
function scoreToGrade(score) {
  if (score >= 90) return 'A+';
  if (score >= 80) return 'A';
  if (score >= 73) return 'B+';
  if (score >= 65) return 'B';
  if (score >= 50) return 'C';
  return 'D';
}

function confidenceFor(scored) {
  // Live PWA path: index.html defines relativeConfidence() on the page, and
  // the inlined RailbirdScoring IIFE delegates to it so Best Bet / Action Bet
  // confidence stays on the v2.42.0 relative engine. Node tests and the
  // offline backtest do not load that helper, so they keep the completeness-
  // gated gap rules below (locked by tests/scoring.test.js).
  if (!scored || !scored.length) return 'low';
  const root = (typeof globalThis !== 'undefined') ? globalThis : {};
  if (typeof root.relativeConfidence === 'function') {
    return root.relativeConfidence(scored, scored.length);
  }
  const top = scored[0];
  const gap = scored.length > 1 ? scored[0].score - scored[1].score : 0;
  const topCompleteness = top.completeness || 0;
  const fieldSize = scored.length;
  if (gap > 12 && topCompleteness >= 0.70 && fieldSize >= 5) return 'high';
  if (gap > 6  && topCompleteness >= 0.50) return 'medium';
  return 'low';
}
  global.RailbirdScoring = {
    scoreRace: scoreRace,
    scoreCard: scoreCard,
    scoreToGrade: scoreToGrade,
    confidenceFor: confidenceFor,
    loadFittedWeights: loadFittedWeights,
    DEFAULT_V2_WEIGHTS: DEFAULT_V2_WEIGHTS,
    classValueFor: classValueFor,
    parseOddsToNum: parseOddsToNum,
    expertPickMatchesHorse: expertPickMatchesHorse,
    countExpertPicks: countExpertPicks,
    speedSubScore: speedSubScore,
    classSubScore: classSubScore,
    classSubScore_v2: classSubScore_v2,
    paceSubScore: paceSubScore,
    isFrontRunning: isFrontRunning,
    isCloserStyle: isCloserStyle,
    trainerJockeySubScore_v1: trainerJockeySubScore_v1,
    trainerJockeySubScore_v2: trainerJockeySubScore_v2,
    biasSubScore_v1: biasSubScore_v1,
    biasSubScore_v2: biasSubScore_v2,
    freshnessSubScore: freshnessSubScore,
    freshnessSubScore_v2: freshnessSubScore_v2,
    marketSubScore: marketSubScore,
    workoutSubScore: workoutSubScore,
    tripTroubleSubScore: tripTroubleSubScore,
    dataDrivenBiasSubScore: dataDrivenBiasSubScore,
    piecewiseLinear: piecewiseLinear,
    dataCompleteness: dataCompleteness,
    buildPaceContext: buildPaceContext,
    fieldStrengthMultiplier: fieldStrengthMultiplier,
    probabilityNormalizeV1: probabilityNormalizeV1,
    probabilityNormalizeV2: probabilityNormalizeV2,
    attachOverlay: attachOverlay,
    CLASS_SCALE: CLASS_SCALE,
  };
})(typeof window !== "undefined" ? window : globalThis);
/* RAILBIRD_SCORING_INLINE_END */
