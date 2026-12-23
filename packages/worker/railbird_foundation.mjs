/**
 * RailbirdAI 2027 foundation helpers.
 *
 * Dual-writes picks/outcomes to D1 when RAILBIRD_DB is bound, computes
 * /api/picks/stats with SQL GROUP BY, archives immutable pre-race runner
 * snapshots to R2, joins those runners to official results, and auto-settles
 * logged picks idempotently from archived results.
 *
 * KV remains the fallback read path so existing tests and an unmigrated
 * ENGINE_ACCURACY namespace keep working.
 */

import { pickId } from './pick_id.mjs';

const OVERLAY_MIN = 0.08;

export function parseOddsToNum(ml) {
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

export function raceRunnersFromEntries(body) {
  const races = (body && Array.isArray(body.races)) ? body.races : [];
  const runners = [];
  for (const race of races) {
    const raceNum = parseInt(race.raceNumber || race.race_number || race.num, 10);
    const entries = race.entries || race.horses || [];
    if (!Number.isFinite(raceNum) || !Array.isArray(entries)) continue;
    for (const e of entries) {
      const pp = parseInt(e.pp, 10);
      if (!Number.isFinite(pp)) continue;
      runners.push({
        race: raceNum,
        pp,
        horseName: e.horseName || e.name || null,
        jockey: e.jockey || null,
        trainer: e.trainer || null,
        ml: e.ml || null,
        scratched: e.scratched === true || e.status === 'SCRATCHED' ? 1 : 0,
        payload: e,
      });
    }
  }
  return runners;
}

export function entriesHaveRunners(body) {
  return raceRunnersFromEntries(body).length > 0;
}

export function snapshotTimestamp(date = new Date()) {
  return date.toISOString().replace(/[-:]/g, '').replace('.', '');
}

export function latestEntriesKey(track, date) {
  return `entries/${String(track).toUpperCase()}-${date}.json`;
}

export function timestampedEntriesKey(track, date, ts) {
  return `entries/${String(track).toUpperCase()}-${date}-${ts}.json`;
}

export function gradePick(payload, raceResult) {
  if (!raceResult || !Array.isArray(raceResult.finish_positions) || !raceResult.finish_positions.length) {
    return null;
  }
  const finisher = raceResult.finish_positions.find((f) => f.pp === payload.pp);
  const position = finisher ? finisher.position : null;

  if (payload.partnerPp) {
    const top2 = raceResult.finish_positions.filter((f) => f.position === 1 || f.position === 2);
    const won = top2.length === 2
      && top2.some((f) => f.pp === payload.pp)
      && top2.some((f) => f.pp === payload.partnerPp);
    const exoticPayout = won ? (raceResult.exotics || []).find((e) => e.type === 'exacta') : null;
    return {
      position,
      won,
      payout: exoticPayout ? (parseFloat(exoticPayout.payout) || 0) : 0,
      betType: 'Exacta Box',
    };
  }

  const won = position === 1;
  const payout = (won && finisher && finisher.win_payout != null) ? (parseFloat(finisher.win_payout) || 0) : 0;
  return { position, won, payout, betType: 'Win' };
}

export function normalizeRaceResult(race) {
  if (!race) return null;
  if (race.results && Array.isArray(race.results.finish_positions)) return race.results;
  const finishOrder = Array.isArray(race.finishOrder) ? race.finishOrder : [];
  const finish_positions = finishOrder.map((f) => ({
    pp: f.pp,
    horseName: f.horseName,
    position: f.position,
    win_payout: f.winPayoff != null ? f.winPayoff : f.win_payout,
  }));
  const payouts = race.payouts || {};
  const exotics = [
    { type: 'exacta', payout: payouts.exacta },
    { type: 'trifecta', payout: payouts.trifecta },
    { type: 'superfecta', payout: payouts.superfecta },
  ].filter((e) => e.payout != null);
  if (!finish_positions.length) return null;
  return { finish_positions, exotics };
}

async function d1Ready(env) {
  if (!env || !env.RAILBIRD_DB) return false;
  try {
    await env.RAILBIRD_DB.prepare('SELECT 1 FROM picks LIMIT 1').first();
    return true;
  } catch (_) {
    return false;
  }
}

export async function dualWritePick(env, record) {
  if (!(await d1Ready(env))) return false;
  const id = pickId(record);
  await env.RAILBIRD_DB.prepare(`
    INSERT INTO picks (
      id, engine, track, date, race, pp, horse_name, bet_type, bet_tag,
      amount, score, prob, ml, device_id, partner_pp, partner_name, ts
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      horse_name=excluded.horse_name,
      bet_type=excluded.bet_type,
      bet_tag=excluded.bet_tag,
      amount=excluded.amount,
      score=excluded.score,
      prob=excluded.prob,
      ml=excluded.ml,
      device_id=excluded.device_id,
      partner_pp=excluded.partner_pp,
      partner_name=excluded.partner_name,
      ts=excluded.ts
  `).bind(
    id,
    record.engine,
    record.track,
    record.date,
    record.race,
    record.pp,
    record.horseName || null,
    record.betType || 'Win',
    record.betTag || 'manual',
    record.amount != null ? record.amount : 2,
    record.score != null ? record.score : null,
    record.prob != null ? record.prob : null,
    record.ml || null,
    record.deviceId || null,
    record.partnerPp != null ? record.partnerPp : null,
    record.partnerName || null,
    record.ts || new Date().toISOString(),
  ).run();
  return true;
}

export async function ensurePickInD1(env, record) {
  if (!(await d1Ready(env))) return false;
  const existing = await env.RAILBIRD_DB.prepare('SELECT id FROM picks WHERE id = ?').bind(pickId(record)).first();
  if (existing) return true;
  return dualWritePick(env, record);
}

export async function dualWriteOutcome(env, record) {
  if (!(await d1Ready(env))) return false;
  const id = pickId(record);
  const won = typeof record.won === 'boolean' ? (record.won ? 1 : 0) : null;
  await env.RAILBIRD_DB.prepare(`
    INSERT INTO outcomes (
      pick_id, engine, track, date, race, pp, position, payout, won, bet_type, settled_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(pick_id) DO UPDATE SET
      position=excluded.position,
      payout=excluded.payout,
      won=excluded.won,
      bet_type=excluded.bet_type,
      settled_at=excluded.settled_at
  `).bind(
    id,
    record.engine,
    record.track,
    record.date,
    record.race,
    record.pp,
    record.position,
    record.payout != null ? record.payout : 0,
    won,
    record.betType || null,
    record.settledAt || new Date().toISOString(),
  ).run();
  return true;
}

function emptyEngine() {
  return {
    picks: 0, settled: 0, wins: 0, places: 0, totalReturn: 0, totalStake: 0,
    byBetType: {}, byBetTag: {},
    calibration: Array.from({ length: 10 }, () => ({ n: 0, sumProb: 0, wins: 0 })),
    overlay: {
      qualifying: { settled: 0, wins: 0, totalStake: 0, totalReturn: 0 },
      nonQualifying: { settled: 0, wins: 0, totalStake: 0, totalReturn: 0 },
    },
    truncated: false,
    processedOutcomes: 0,
    totalOutcomes: 0,
  };
}

function ensureBetBucket(map, key) {
  if (!map[key]) map[key] = { settled: 0, wins: 0, totalReturn: 0, totalStake: 0 };
  return map[key];
}

function finalizeEngine(s) {
  s.winRate = s.settled > 0 ? s.wins / s.settled : null;
  s.placeRate = s.settled > 0 ? s.places / s.settled : null;
  s.roi = s.totalStake > 0 ? (s.totalReturn - s.totalStake) / s.totalStake : null;
  for (const bt of Object.keys(s.byBetType)) {
    const b = s.byBetType[bt];
    b.winRate = b.settled > 0 ? b.wins / b.settled : null;
    b.roi = b.totalStake > 0 ? (b.totalReturn - b.totalStake) / b.totalStake : null;
  }
  for (const tag of Object.keys(s.byBetTag)) {
    const b = s.byBetTag[tag];
    b.winRate = b.settled > 0 ? b.wins / b.settled : null;
    b.roi = b.totalStake > 0 ? (b.totalReturn - b.totalStake) / b.totalStake : null;
  }
  s.calibration = s.calibration.map((b, i) => ({
    bucket: i,
    range: [i / 10, (i + 1) / 10],
    n: b.n,
    avgPredicted: b.n > 0 ? b.sumProb / b.n : null,
    empirical: b.n > 0 ? b.wins / b.n : null,
    absError: b.n > 0 ? Math.abs((b.wins / b.n) - (b.sumProb / b.n)) : null,
  }));
  for (const key of ['qualifying', 'nonQualifying']) {
    const ov = s.overlay[key];
    ov.winRate = ov.settled > 0 ? ov.wins / ov.settled : null;
    ov.roi = ov.totalStake > 0 ? (ov.totalReturn - ov.totalStake) / ov.totalStake : null;
  }
  return s;
}

function wonFromRow(row) {
  if (row.won === 1 || row.won === true) return true;
  if (row.won === 0 || row.won === false) return false;
  return row.position === 1;
}

export async function d1HasPickRows(env) {
  if (!(await d1Ready(env))) return false;
  const row = await env.RAILBIRD_DB.prepare('SELECT COUNT(*) AS n FROM picks').first();
  return !!(row && row.n > 0);
}

async function listAllKvKeys(kv, prefix) {
  const keys = [];
  let cursor;
  for (;;) {
    const listed = await kv.list({ prefix, limit: 1000, cursor });
    keys.push(...((listed && listed.keys) || []));
    if (!listed || listed.list_complete !== false || !listed.cursor) break;
    cursor = listed.cursor;
  }
  return keys;
}

async function kvKeyCount(env, prefix) {
  if (!env.ENGINE_ACCURACY) return 0;
  return (await listAllKvKeys(env.ENGINE_ACCURACY, prefix)).length;
}

// D1 is the stats/history source only after it holds at least as many picks
// AND outcomes as KV. A single dual-written row, or a pick-only backfill,
// must not hide the still-live KV history during side-by-side testing.
export async function d1ReadsAreComplete(env) {
  if (!(await d1HasPickRows(env))) return false;
  if (String(env.RAILBIRD_D1_READS || '') === '1') return true;
  const d1Picks = await env.RAILBIRD_DB.prepare('SELECT COUNT(*) AS n FROM picks').first();
  const d1Outcomes = await env.RAILBIRD_DB.prepare('SELECT COUNT(*) AS n FROM outcomes').first();
  const kvPicks = await kvKeyCount(env, 'pick:');
  const kvOutcomes = await kvKeyCount(env, 'outcome:');
  return ((d1Picks && d1Picks.n) || 0) >= kvPicks
    && ((d1Outcomes && d1Outcomes.n) || 0) >= kvOutcomes;
}

export async function computePickStatsFromD1(env, { engineFilter, dateFilter } = {}) {
  if (!(await d1Ready(env))) return null;

  const stats = {};
  const ensureEngine = (eng) => {
    if (!stats[eng]) stats[eng] = emptyEngine();
    return stats[eng];
  };

  const pickWhere = [];
  const pickBinds = [];
  if (engineFilter) { pickWhere.push('engine = ?'); pickBinds.push(engineFilter); }
  if (dateFilter) { pickWhere.push('date = ?'); pickBinds.push(dateFilter); }
  const pickSql = `SELECT engine, COUNT(*) AS picks FROM picks ${pickWhere.length ? 'WHERE ' + pickWhere.join(' AND ') : ''} GROUP BY engine`;
  const pickRows = await env.RAILBIRD_DB.prepare(pickSql).bind(...pickBinds).all();
  for (const row of (pickRows && pickRows.results) || []) {
    ensureEngine(row.engine).picks = row.picks || 0;
  }

  const outcomeWhere = [];
  const outcomeBinds = [];
  if (engineFilter) { outcomeWhere.push('o.engine = ?'); outcomeBinds.push(engineFilter); }
  if (dateFilter) { outcomeWhere.push('o.date = ?'); outcomeBinds.push(dateFilter); }
  const outcomeClause = outcomeWhere.length ? 'WHERE ' + outcomeWhere.join(' AND ') : '';

  const aggSql = `
    SELECT
      o.engine AS engine,
      COUNT(*) AS settled,
      SUM(CASE WHEN (o.won = 1) OR (o.won IS NULL AND o.position = 1) THEN 1 ELSE 0 END) AS wins,
      SUM(CASE WHEN o.position >= 1 AND o.position <= 2 THEN 1 ELSE 0 END) AS places,
      SUM(COALESCE(o.payout, 0)) AS totalReturn,
      SUM(COALESCE(p.amount, 0)) AS totalStake
    FROM outcomes o
    LEFT JOIN picks p ON p.id = o.pick_id
    ${outcomeClause}
    GROUP BY o.engine
  `;
  const aggRows = await env.RAILBIRD_DB.prepare(aggSql).bind(...outcomeBinds).all();
  let totalOutcomes = 0;
  for (const row of (aggRows && aggRows.results) || []) {
    const s = ensureEngine(row.engine);
    s.settled = row.settled || 0;
    s.wins = row.wins || 0;
    s.places = row.places || 0;
    s.totalReturn = row.totalReturn || 0;
    s.totalStake = row.totalStake || 0;
    s.processedOutcomes = s.settled;
    s.totalOutcomes = s.settled;
    s.truncated = false;
    totalOutcomes += s.settled;
  }

  const byTypeSql = `
    SELECT
      o.engine AS engine,
      COALESCE(o.bet_type, p.bet_type, 'Win') AS bet_type,
      COUNT(*) AS settled,
      SUM(CASE WHEN (o.won = 1) OR (o.won IS NULL AND o.position = 1) THEN 1 ELSE 0 END) AS wins,
      SUM(COALESCE(o.payout, 0)) AS totalReturn,
      SUM(COALESCE(p.amount, 0)) AS totalStake
    FROM outcomes o
    LEFT JOIN picks p ON p.id = o.pick_id
    ${outcomeClause}
    GROUP BY o.engine, COALESCE(o.bet_type, p.bet_type, 'Win')
  `;
  const typeRows = await env.RAILBIRD_DB.prepare(byTypeSql).bind(...outcomeBinds).all();
  for (const row of (typeRows && typeRows.results) || []) {
    const b = ensureBetBucket(ensureEngine(row.engine).byBetType, row.bet_type || 'Win');
    b.settled = row.settled || 0;
    b.wins = row.wins || 0;
    b.totalReturn = row.totalReturn || 0;
    b.totalStake = row.totalStake || 0;
  }

  const byTagSql = `
    SELECT
      o.engine AS engine,
      COALESCE(p.bet_tag, 'unknown') AS bet_tag,
      COUNT(*) AS settled,
      SUM(CASE WHEN (o.won = 1) OR (o.won IS NULL AND o.position = 1) THEN 1 ELSE 0 END) AS wins,
      SUM(COALESCE(o.payout, 0)) AS totalReturn,
      SUM(COALESCE(p.amount, 0)) AS totalStake
    FROM outcomes o
    LEFT JOIN picks p ON p.id = o.pick_id
    ${outcomeClause}
    GROUP BY o.engine, COALESCE(p.bet_tag, 'unknown')
  `;
  const tagRows = await env.RAILBIRD_DB.prepare(byTagSql).bind(...outcomeBinds).all();
  for (const row of (tagRows && tagRows.results) || []) {
    const b = ensureBetBucket(ensureEngine(row.engine).byBetTag, row.bet_tag || 'unknown');
    b.settled = row.settled || 0;
    b.wins = row.wins || 0;
    b.totalReturn = row.totalReturn || 0;
    b.totalStake = row.totalStake || 0;
  }

  // Calibration + overlay need per-pick probability; still one bounded join,
  // not N KV gets. Paginate in 500-row pages so a full season stays cheap.
  let offset = 0;
  const PAGE = 500;
  for (;;) {
    const detailSql = `
      SELECT o.engine, o.won, o.position, o.payout, p.amount, p.prob, p.ml
      FROM outcomes o
      LEFT JOIN picks p ON p.id = o.pick_id
      ${outcomeClause}
      ORDER BY o.date, o.race, o.engine, o.pp
      LIMIT ? OFFSET ?
    `;
    const page = await env.RAILBIRD_DB.prepare(detailSql).bind(...outcomeBinds, PAGE, offset).all();
    const rows = (page && page.results) || [];
    for (const row of rows) {
      const s = ensureEngine(row.engine);
      const won = wonFromRow(row);
      const prob = parseFloat(row.prob);
      if (!Number.isFinite(prob) || prob < 0 || prob > 1) continue;
      let idx = Math.floor(prob * 10);
      if (idx >= 10) idx = 9;
      const bucket = s.calibration[idx];
      bucket.n++;
      bucket.sumProb += prob;
      if (won) bucket.wins++;

      const mlOdds = parseOddsToNum(row.ml);
      if (Number.isFinite(mlOdds) && mlOdds > 0) {
        const impliedProb = 1 / (mlOdds + 1);
        const overlay = prob - impliedProb;
        const bucketKey = overlay > OVERLAY_MIN ? 'qualifying' : 'nonQualifying';
        const ov = s.overlay[bucketKey];
        ov.settled++;
        if (won) ov.wins++;
        ov.totalStake += parseFloat(row.amount) || 0;
        ov.totalReturn += parseFloat(row.payout) || 0;
      }
    }
    if (rows.length < PAGE) break;
    offset += PAGE;
  }

  for (const eng of Object.keys(stats)) finalizeEngine(stats[eng]);

  return {
    engines: stats,
    generatedAt: new Date().toISOString(),
    appliedDateFilter: dateFilter || null,
    truncated: false,
    processedOutcomes: totalOutcomes,
    totalOutcomes,
    source: 'd1',
  };
}

export async function computePickHistoryFromD1(env, { engineFilter, limit }) {
  if (!(await d1Ready(env))) return null;
  const where = [];
  const binds = [];
  if (engineFilter) { where.push('p.engine = ?'); binds.push(engineFilter); }
  const sql = `
    SELECT p.*, o.position, o.payout, o.won, o.bet_type AS outcome_bet_type, o.settled_at
    FROM picks p
    LEFT JOIN outcomes o ON o.pick_id = p.id
    ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
    ORDER BY p.date DESC, p.race DESC, p.engine, p.pp
    LIMIT ?
  `;
  const rows = await env.RAILBIRD_DB.prepare(sql).bind(...binds, limit).all();
  const picks = ((rows && rows.results) || []).map((row) => ({
    engine: row.engine,
    track: row.track,
    date: row.date,
    race: row.race,
    pp: row.pp,
    horseName: row.horse_name,
    betType: row.bet_type,
    betTag: row.bet_tag,
    amount: row.amount,
    score: row.score,
    prob: row.prob,
    ml: row.ml,
    partnerPp: row.partner_pp,
    partnerName: row.partner_name,
    ts: row.ts,
    outcome: row.settled_at ? {
      position: row.position,
      payout: row.payout,
      won: row.won === 1 ? true : row.won === 0 ? false : null,
      betType: row.outcome_bet_type,
      settledAt: row.settled_at,
    } : null,
  }));
  const countSql = `SELECT COUNT(*) AS n FROM picks p ${where.length ? 'WHERE ' + where.join(' AND ') : ''}`;
  const countRow = await env.RAILBIRD_DB.prepare(countSql).bind(...binds).first();
  return { picks, total: (countRow && countRow.n) || picks.length, source: 'd1' };
}

async function r2GetJson(bucket, key) {
  if (!bucket) return null;
  const obj = await bucket.get(key);
  if (!obj) return null;
  try {
    return JSON.parse(await obj.text());
  } catch (_) {
    return null;
  }
}

async function r2Head(bucket, key) {
  if (!bucket) return null;
  if (typeof bucket.head === 'function') return bucket.head(key);
  return bucket.get(key);
}

export async function archiveEntriesWarm(env, track, date, body) {
  if (!env.ENTRIES_R2 || !body) return { latest: false, snapshot: null, runners: 0 };
  const latestKey = latestEntriesKey(track, date);
  const hasRunners = entriesHaveRunners(body);
  const existingLatest = await r2GetJson(env.ENTRIES_R2, latestKey);
  const existingHasRunners = entriesHaveRunners(existingLatest);

  // Never let a runnerless payload clobber a previously warmed card that
  // still has the pre-race field. That overwrite is what lost 2026 history.
  if (hasRunners || !existingHasRunners) {
    await env.ENTRIES_R2.put(latestKey, JSON.stringify(body), {
      httpMetadata: { contentType: 'application/json' },
      customMetadata: {
        track: String(track).toUpperCase(),
        date,
        warmedAt: new Date().toISOString(),
        raceCount: String((body.races || []).length),
        runnerCount: String(raceRunnersFromEntries(body).length),
      },
    });
  }

  let snapshotKey = null;
  if (hasRunners) {
    let ts = snapshotTimestamp();
    snapshotKey = timestampedEntriesKey(track, date, ts);
    let already = await r2Head(env.ENTRIES_R2, snapshotKey);
    let bump = 0;
    while (already && bump < 50) {
      bump++;
      snapshotKey = timestampedEntriesKey(track, date, `${ts}-${bump}`);
      already = await r2Head(env.ENTRIES_R2, snapshotKey);
    }
    if (!already) {
      await env.ENTRIES_R2.put(snapshotKey, JSON.stringify(body), {
        httpMetadata: { contentType: 'application/json' },
        customMetadata: {
          track: String(track).toUpperCase(),
          date,
          warmedAt: new Date().toISOString(),
          immutable: '1',
          runnerCount: String(raceRunnersFromEntries(body).length),
        },
      });
    }
    await persistRaceRunners(env, track, date, snapshotKey, body);
  }

  return {
    latest: true,
    snapshot: snapshotKey,
    runners: raceRunnersFromEntries(body).length,
    preservedExistingRunners: !hasRunners && existingHasRunners,
  };
}

export async function listTimestampedSnapshots(env, track, date) {
  if (!env.ENTRIES_R2 || typeof env.ENTRIES_R2.list !== 'function') return [];
  const prefix = `entries/${String(track).toUpperCase()}-${date}-`;
  const listed = await env.ENTRIES_R2.list({ prefix });
  const keys = ((listed && listed.objects) || listed && listed.keys || [])
    .map((o) => o.key || o.name)
    .filter(Boolean)
    .sort();
  return keys;
}

export async function loadLatestPreRaceSnapshot(env, track, date) {
  const keys = await listTimestampedSnapshots(env, track, date);
  for (let i = keys.length - 1; i >= 0; i--) {
    const body = await r2GetJson(env.ENTRIES_R2, keys[i]);
    if (entriesHaveRunners(body)) return { key: keys[i], body };
  }
  const latest = await r2GetJson(env.ENTRIES_R2, latestEntriesKey(track, date));
  if (entriesHaveRunners(latest)) return { key: latestEntriesKey(track, date), body: latest };
  return null;
}

async function officialRaceNumbers(env, track, date) {
  const t = String(track).toUpperCase();
  const official = new Set();
  if (await d1Ready(env)) {
    const rows = await env.RAILBIRD_DB.prepare(
      'SELECT race FROM race_results WHERE track = ? AND date = ? AND official = 1'
    ).bind(t, date).all();
    for (const row of (rows && rows.results) || []) official.add(parseInt(row.race, 10));
  }
  if (env.RACE_HISTORY) {
    const body = await env.RACE_HISTORY.get(`race:${t}:${date}`, 'json');
    for (const race of (body && body.races) || []) {
      if (race && race.official) official.add(parseInt(race.raceNumber || race.num, 10));
    }
  }
  return official;
}

export async function persistRaceRunners(env, track, date, snapshotKey, body) {
  if (!(await d1Ready(env))) return 0;
  // Freeze a race's stored field only after THAT race is official. Later
  // races on the same card can still receive scratch/jockey updates.
  const official = await officialRaceNumbers(env, track, date);
  const runners = raceRunnersFromEntries(body);
  const snapshotTs = new Date().toISOString();
  const frozenRaces = new Set();
  for (const raceNum of official) {
    const stored = await env.RAILBIRD_DB.prepare(
      'SELECT COUNT(*) AS n FROM race_runners WHERE track = ? AND date = ? AND race = ?'
    ).bind(String(track).toUpperCase(), date, raceNum).first();
    if (stored && stored.n > 0) frozenRaces.add(raceNum);
  }
  for (const r of runners) {
    if (frozenRaces.has(r.race)) continue;
    await env.RAILBIRD_DB.prepare(`
      INSERT INTO race_runners (
        track, date, race, pp, horse_name, jockey, trainer, ml, scratched,
        snapshot_key, snapshot_ts, payload_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(track, date, race, pp) DO UPDATE SET
        horse_name=excluded.horse_name,
        jockey=excluded.jockey,
        trainer=excluded.trainer,
        ml=excluded.ml,
        scratched=excluded.scratched,
        snapshot_key=excluded.snapshot_key,
        snapshot_ts=excluded.snapshot_ts,
        payload_json=excluded.payload_json
    `).bind(
      String(track).toUpperCase(),
      date,
      r.race,
      r.pp,
      r.horseName,
      r.jockey,
      r.trainer,
      r.ml,
      r.scratched,
      snapshotKey,
      snapshotTs,
      JSON.stringify(r.payload || {}),
    ).run();
  }
  return runners.length;
}

export async function persistRaceResults(env, track, date, body) {
  if (!(await d1Ready(env)) || !body || !Array.isArray(body.races)) return 0;
  let n = 0;
  const archivedAt = new Date().toISOString();
  for (const race of body.races) {
    const raceNum = parseInt(race.raceNumber || race.num, 10);
    if (!Number.isFinite(raceNum)) continue;
    await env.RAILBIRD_DB.prepare(`
      INSERT INTO race_results (track, date, race, official, payload_json, archived_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(track, date, race) DO UPDATE SET
        official=excluded.official,
        payload_json=excluded.payload_json,
        archived_at=excluded.archived_at
    `).bind(
      String(track).toUpperCase(),
      date,
      raceNum,
      race.official ? 1 : 0,
      JSON.stringify(race),
      archivedAt,
    ).run();
    n++;
  }
  return n;
}

export async function joinRunnersToResults(env, track, date) {
  const snapshot = await loadLatestPreRaceSnapshot(env, track, date);
  if (snapshot) {
    await persistRaceRunners(env, track, date, snapshot.key, snapshot.body);
  }
  let resultsBody = null;
  if (env.RACE_HISTORY) {
    resultsBody = await env.RACE_HISTORY.get(`race:${String(track).toUpperCase()}:${date}`, 'json');
  }
  if (resultsBody) await persistRaceResults(env, track, date, resultsBody);

  let runnerCount = 0;
  if (await d1Ready(env)) {
    const row = await env.RAILBIRD_DB.prepare(
      'SELECT COUNT(*) AS n FROM race_runners WHERE track = ? AND date = ?'
    ).bind(String(track).toUpperCase(), date).first();
    runnerCount = (row && row.n) || 0;
  } else if (snapshot) {
    runnerCount = raceRunnersFromEntries(snapshot.body).length;
  }

  const officialRaces = ((resultsBody && resultsBody.races) || []).filter((r) => r && r.official);
  return {
    track: String(track).toUpperCase(),
    date,
    snapshotKey: snapshot ? snapshot.key : null,
    runnerCount,
    officialRaces: officialRaces.length,
    missingRunners: officialRaces.length > 0 && runnerCount === 0,
  };
}

async function loadLoggedPicks(env, track, date) {
  const byId = new Map();
  const t = String(track).toUpperCase();
  if (env.ENGINE_ACCURACY) {
    const keys = await listAllKvKeys(env.ENGINE_ACCURACY, `pick:${t}:${date}:`);
    for (const { name } of keys) {
      const rec = await env.ENGINE_ACCURACY.get(name, 'json');
      if (rec) byId.set(pickId(rec), rec);
    }
  }
  if (await d1Ready(env)) {
    const rows = await env.RAILBIRD_DB.prepare(
      'SELECT * FROM picks WHERE track = ? AND date = ?'
    ).bind(t, date).all();
    for (const row of (rows && rows.results) || []) {
      const rec = {
        engine: row.engine,
        track: row.track,
        date: row.date,
        race: row.race,
        pp: row.pp,
        horseName: row.horse_name,
        betType: row.bet_type,
        betTag: row.bet_tag,
        partnerPp: row.partner_pp,
        partnerName: row.partner_name,
        amount: row.amount,
        score: row.score,
        prob: row.prob,
        ml: row.ml,
        deviceId: row.device_id,
        ts: row.ts,
      };
      const id = pickId(rec);
      if (!byId.has(id)) byId.set(id, rec);
    }
  }
  return Array.from(byId.values());
}

async function writeOutcomeEverywhere(env, record) {
  const key = `outcome:${record.track}:${record.date}:${record.race}:${record.engine}:${record.pp}`;
  if (env.ENGINE_ACCURACY) {
    await env.ENGINE_ACCURACY.put(key, JSON.stringify(record), {
      expirationTtl: 60 * 60 * 24 * 365 * 2,
    });
  }
  await dualWriteOutcome(env, record);
  return key;
}

export async function autoSettleFromArchive(env, track, date) {
  const t = String(track).toUpperCase();
  let history = null;
  if (env.RACE_HISTORY) {
    history = await env.RACE_HISTORY.get(`race:${t}:${date}`, 'json');
  }
  if (!history && (await d1Ready(env))) {
    const rows = await env.RAILBIRD_DB.prepare(
      'SELECT payload_json FROM race_results WHERE track = ? AND date = ?'
    ).bind(t, date).all();
    const races = ((rows && rows.results) || []).map((r) => {
      try { return JSON.parse(r.payload_json); } catch (_) { return null; }
    }).filter(Boolean);
    if (races.length) history = { track: t, date, races };
  }
  if (!history || !Array.isArray(history.races)) {
    return { settled: 0, skipped: 0, alreadySettled: 0, reason: 'no_archived_results' };
  }

  const resultsByRace = new Map();
  for (const race of history.races) {
    const num = parseInt(race.raceNumber || race.num, 10);
    const normalized = normalizeRaceResult(race);
    if (Number.isFinite(num) && normalized) resultsByRace.set(num, normalized);
  }

  const picks = await loadLoggedPicks(env, t, date);
  let settled = 0, skipped = 0, alreadySettled = 0;
  for (const pick of picks) {
    const raceResult = resultsByRace.get(parseInt(pick.race, 10));
    const grade = gradePick(pick, raceResult);
    if (!grade) { skipped++; continue; }

    const outcomeKey = `outcome:${pick.track}:${pick.date}:${pick.race}:${pick.engine}:${pick.pp}`;
    let kvExisting = null;
    if (env.ENGINE_ACCURACY) kvExisting = await env.ENGINE_ACCURACY.get(outcomeKey, 'json');
    let d1Existing = null;
    if (await d1Ready(env)) {
      d1Existing = await env.RAILBIRD_DB.prepare('SELECT * FROM outcomes WHERE pick_id = ?').bind(pickId(pick)).first();
    }
    const matches = (existing) => existing && (
      (typeof existing.won === 'boolean' ? existing.won : existing.won === 1) === grade.won
    ) && (parseFloat(existing.payout) || 0) === (grade.payout || 0);
    if (matches(kvExisting) && (d1Existing ? matches(d1Existing) : !(await d1Ready(env)))) {
      alreadySettled++;
      continue;
    }
    if (matches(kvExisting) && !d1Existing) {
      await ensurePickInD1(env, pick);
      await dualWriteOutcome(env, {
        engine: pick.engine,
        track: pick.track,
        date: pick.date,
        race: pick.race,
        pp: pick.pp,
        position: kvExisting.position,
        payout: kvExisting.payout,
        won: typeof kvExisting.won === 'boolean' ? kvExisting.won : grade.won,
        betType: kvExisting.betType || grade.betType,
        settledAt: kvExisting.settledAt || new Date().toISOString(),
      });
      alreadySettled++;
      continue;
    }

    await ensurePickInD1(env, pick);
    await writeOutcomeEverywhere(env, {
      engine: pick.engine,
      track: pick.track,
      date: pick.date,
      race: pick.race,
      pp: pick.pp,
      position: grade.position,
      payout: grade.payout,
      won: grade.won,
      betType: grade.betType,
      settledAt: new Date().toISOString(),
    });
    settled++;
  }

  await joinRunnersToResults(env, t, date);
  return { settled, skipped, alreadySettled, picks: picks.length };
}

export async function collectFoundationHealth(env, { track, now } = {}) {
  const t = String(track || env.DEFAULT_TRACK || 'SAR').toUpperCase();
  const nowMs = now ? new Date(now).getTime() : Date.now();
  const cutoff = new Date(nowMs - 24 * 60 * 60 * 1000).toISOString();
  const health = {
    d1Bound: !!env.RAILBIRD_DB,
    d1SchemaReady: await d1Ready(env),
    r2Bound: !!env.ENTRIES_R2,
    unsettledOlderThan24h: 0,
    unsettledSample: [],
    cardsMissingRunners: [],
  };

  if (health.d1SchemaReady) {
    const rows = await env.RAILBIRD_DB.prepare(`
      SELECT p.engine, p.track, p.date, p.race, p.pp, p.ts
      FROM picks p
      LEFT JOIN outcomes o ON o.pick_id = p.id
      WHERE o.pick_id IS NULL AND p.ts < ?
      ORDER BY p.ts ASC
      LIMIT 50
    `).bind(cutoff).all();
    const list = (rows && rows.results) || [];
    const countRow = await env.RAILBIRD_DB.prepare(`
      SELECT COUNT(*) AS n
      FROM picks p
      LEFT JOIN outcomes o ON o.pick_id = p.id
      WHERE o.pick_id IS NULL AND p.ts < ?
    `).bind(cutoff).first();
    health.unsettledOlderThan24h = (countRow && countRow.n) || 0;
    health.unsettledSample = list.slice(0, 10);

    const missing = await env.RAILBIRD_DB.prepare(`
      SELECT r.track, r.date, COUNT(*) AS official_races,
             (SELECT COUNT(*) FROM race_runners rr WHERE rr.track = r.track AND rr.date = r.date) AS runners
      FROM race_results r
      WHERE r.official = 1
      GROUP BY r.track, r.date
      HAVING runners = 0
      LIMIT 50
    `).all();
    health.cardsMissingRunners = (missing && missing.results) || [];
  } else if (env.ENGINE_ACCURACY) {
    const pickList = await env.ENGINE_ACCURACY.list({ prefix: 'pick:', limit: 1000 });
    for (const { name } of pickList.keys || []) {
      const pick = await env.ENGINE_ACCURACY.get(name, 'json');
      if (!pick || !pick.ts || pick.ts >= cutoff) continue;
      const outcome = await env.ENGINE_ACCURACY.get(name.replace(/^pick:/, 'outcome:'), 'json');
      if (!outcome) {
        health.unsettledOlderThan24h++;
        if (health.unsettledSample.length < 10) {
          health.unsettledSample.push({
            engine: pick.engine, track: pick.track, date: pick.date, race: pick.race, pp: pick.pp, ts: pick.ts,
          });
        }
      }
    }
  }

  health.status = (health.unsettledOlderThan24h > 0 || health.cardsMissingRunners.length > 0) ? 'degraded' : 'ok';
  health.track = t;
  return health;
}
