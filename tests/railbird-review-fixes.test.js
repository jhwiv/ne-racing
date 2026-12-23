'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { makeFakeD1 } = require('./helpers/fake_d1');
const { makeFakeKv } = require('./helpers/fake_kv');
const { makeFakeR2 } = require('./helpers/fake_r2');

const WORKER_URL = 'file://' + path.join(__dirname, '..', 'worker.js');
const FOUNDATION_URL = 'file://' + path.join(__dirname, '..', 'packages', 'worker', 'railbird_foundation.mjs');

async function callWorker(env, pathname, init) {
  const worker = (await import(WORKER_URL)).default;
  const request = new Request('https://fake.test' + pathname, init || { method: 'GET' });
  const res = await worker.fetch(request, env, {});
  return { status: res.status, body: await res.json() };
}

test('incomplete D1 pick table does not hide KV stats history', async () => {
  const kv = makeFakeKv();
  const db = makeFakeD1();
  await kv.put('pick:SAR:2026-07-13:1:v2:3', JSON.stringify({ engine: 'v2', track: 'SAR', date: '2026-07-13', race: 1, pp: 3, amount: 2, betType: 'Win' }), { metadata: { engine: 'v2' } });
  await kv.put('outcome:SAR:2026-07-13:1:v2:3', JSON.stringify({ engine: 'v2', track: 'SAR', date: '2026-07-13', race: 1, pp: 3, won: true, payout: 6.4, betType: 'Win', position: 1 }));
  await kv.put('pick:SAR:2026-07-13:2:v2:5', JSON.stringify({ engine: 'v2', track: 'SAR', date: '2026-07-13', race: 2, pp: 5, amount: 2, betType: 'Win' }), { metadata: { engine: 'v2' } });
  await kv.put('outcome:SAR:2026-07-13:2:v2:5', JSON.stringify({ engine: 'v2', track: 'SAR', date: '2026-07-13', race: 2, pp: 5, won: false, payout: 0, betType: 'Win', position: 3 }));
  await db.prepare(`
    INSERT INTO picks (id, engine, track, date, race, pp, amount, bet_type, ts)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).bind('SAR:2026-07-13:1:v2:3', 'v2', 'SAR', '2026-07-13', 1, 3, 2, 'Win', new Date().toISOString()).run();

  const { body } = await callWorker({ ENGINE_ACCURACY: kv, RAILBIRD_DB: db }, '/api/picks/stats');
  assert.notEqual(body.source, 'd1');
  assert.equal(body.engines.v2.picks, 2);
  assert.equal(body.engines.v2.settled, 2);
});

test('auto-settle copies a matching KV outcome into D1', async () => {
  const kv = makeFakeKv();
  const history = makeFakeKv();
  const db = makeFakeD1();
  const env = { ENGINE_ACCURACY: kv, RACE_HISTORY: history, RAILBIRD_DB: db };
  await kv.put('pick:SAR:2026-08-01:1:v2:1', JSON.stringify({
    engine: 'v2', track: 'SAR', date: '2026-08-01', race: 1, pp: 1, amount: 2, betType: 'Win',
  }));
  await kv.put('outcome:SAR:2026-08-01:1:v2:1', JSON.stringify({
    engine: 'v2', track: 'SAR', date: '2026-08-01', race: 1, pp: 1,
    position: 1, payout: 6.4, won: true, betType: 'Win', settledAt: '2026-08-01T22:00:00.000Z',
  }));
  await history.put('race:SAR:2026-08-01', JSON.stringify({
    races: [{ raceNumber: 1, official: true, finishOrder: [{ pp: 1, position: 1, winPayoff: 6.4 }] }],
  }));

  const { body } = await callWorker(env, '/api/picks/auto-settle', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ track: 'SAR', date: '2026-08-01' }),
  });
  assert.equal(body.alreadySettled, 1);
  const row = await db.prepare('SELECT won, payout FROM outcomes WHERE pick_id = ?').bind('SAR:2026-08-01:1:v2:1').first();
  assert.equal(row.won, 1);
  assert.equal(row.payout, 6.4);
});

test('official results freeze the pre-race runner field against later warms', async () => {
  const { archiveEntriesWarm, persistRaceResults, joinRunnersToResults } = await import(FOUNDATION_URL);
  const env = { ENTRIES_R2: makeFakeR2(), RAILBIRD_DB: makeFakeD1(), RACE_HISTORY: makeFakeKv() };
  await archiveEntriesWarm(env, 'SAR', '2026-08-01', {
    races: [{ raceNumber: 1, entries: [{ pp: 1, horseName: 'Alpha' }, { pp: 2, horseName: 'Beta' }] }],
  });
  await persistRaceResults(env, 'SAR', '2026-08-01', {
    races: [{ raceNumber: 1, official: true, finishOrder: [{ pp: 1, position: 1 }] }],
  });
  await env.RACE_HISTORY.put('race:SAR:2026-08-01', JSON.stringify({
    races: [{ raceNumber: 1, official: true, finishOrder: [{ pp: 1, position: 1 }] }],
  }));
  await joinRunnersToResults(env, 'SAR', '2026-08-01');
  await archiveEntriesWarm(env, 'SAR', '2026-08-01', {
    races: [
      { raceNumber: 1, entries: [{ pp: 1, horseName: 'ScratchedOut' }] },
      { raceNumber: 2, entries: [{ pp: 3, horseName: 'LaterRace' }] },
    ],
  });
  const frozen = await env.RAILBIRD_DB.prepare('SELECT horse_name FROM race_runners WHERE race = 1 AND pp = 1').first();
  assert.equal(frozen.horse_name, 'Alpha');
  const later = await env.RAILBIRD_DB.prepare('SELECT horse_name FROM race_runners WHERE race = 2 AND pp = 3').first();
  assert.equal(later.horse_name, 'LaterRace');
  await archiveEntriesWarm(env, 'SAR', '2026-08-01', {
    races: [{ raceNumber: 1, entries: [{ pp: 1, horseName: 'Alpha' }, { pp: 9, horseName: 'LateAdd' }] }],
  });
  const added = await env.RAILBIRD_DB.prepare('SELECT horse_name FROM race_runners WHERE race = 1 AND pp = 9').first();
  assert.equal(added, null);
});

test('auto-settle does not wipe score/prob on an existing dual-written pick', async () => {
  const kv = makeFakeKv();
  const history = makeFakeKv();
  const db = makeFakeD1();
  const env = { ENGINE_ACCURACY: kv, RACE_HISTORY: history, RAILBIRD_DB: db };
  await callWorker(env, '/api/picks/log', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      engine: 'v2', track: 'SAR', date: '2026-08-01', race: 1, pp: 1,
      amount: 2, betType: 'Win', score: 81, prob: 0.42, ml: '5-2',
    }),
  });
  await history.put('race:SAR:2026-08-01', JSON.stringify({
    races: [{ raceNumber: 1, official: true, finishOrder: [{ pp: 1, position: 1, winPayoff: 6.4 }] }],
  }));
  const { status } = await callWorker(env, '/api/picks/auto-settle', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ track: 'SAR', date: '2026-08-01' }),
  });
  assert.equal(status, 200);
  const row = await db.prepare('SELECT score, prob, ml FROM picks WHERE id = ?').bind('SAR:2026-08-01:1:v2:1').first();
  assert.equal(row.score, 81);
  assert.equal(row.prob, 0.42);
  assert.equal(row.ml, '5-2');
});

test('D1 reads stay off when KV has more outcomes than D1', async () => {
  const kv = makeFakeKv();
  const db = makeFakeD1();
  await kv.put('pick:SAR:2026-07-13:1:v2:3', JSON.stringify({ engine: 'v2', track: 'SAR', date: '2026-07-13', race: 1, pp: 3, amount: 2 }), { metadata: { engine: 'v2' } });
  await kv.put('outcome:SAR:2026-07-13:1:v2:3', JSON.stringify({ won: true, payout: 6.4, position: 1, betType: 'Win' }));
  await db.prepare(`
    INSERT INTO picks (id, engine, track, date, race, pp, amount, ts)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).bind('SAR:2026-07-13:1:v2:3', 'v2', 'SAR', '2026-07-13', 1, 3, 2, new Date().toISOString()).run();
  const { body } = await callWorker({ ENGINE_ACCURACY: kv, RAILBIRD_DB: db }, '/api/picks/stats');
  assert.notEqual(body.source, 'd1');
  assert.equal(body.engines.v2.wins, 1);
});

test('KV pick counts paginate past the first list page', async () => {
  const { d1ReadsAreComplete } = await import(FOUNDATION_URL);
  const kv = makeFakeKv();
  const db = makeFakeD1();
  for (let i = 1; i <= 1001; i++) {
    await kv.put(`pick:SAR:2026-07-13:1:v2:${i}`, JSON.stringify({ engine: 'v2', amount: 2 }), { metadata: { engine: 'v2' } });
  }
  await db.prepare(`
    INSERT INTO picks (id, engine, track, date, race, pp, amount, ts)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).bind('SAR:2026-07-13:1:v2:1', 'v2', 'SAR', '2026-07-13', 1, 1, 2, new Date().toISOString()).run();
  assert.equal(await d1ReadsAreComplete({ ENGINE_ACCURACY: kv, RAILBIRD_DB: db }), false);
});

test('auto-settle writes a missing D1 pick before a KV-only outcome', async () => {
  const kv = makeFakeKv();
  const history = makeFakeKv();
  const db = makeFakeD1();
  await db.prepare(`
    INSERT INTO picks (id, engine, track, date, race, pp, amount, ts)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).bind('SAR:2026-08-01:1:v2:9', 'v2', 'SAR', '2026-08-01', 1, 9, 2, new Date().toISOString()).run();
  await kv.put('pick:SAR:2026-08-01:1:v2:1', JSON.stringify({
    engine: 'v2', track: 'SAR', date: '2026-08-01', race: 1, pp: 1, amount: 2, betType: 'Win',
  }));
  await history.put('race:SAR:2026-08-01', JSON.stringify({
    races: [{ raceNumber: 1, official: true, finishOrder: [{ pp: 1, position: 1, winPayoff: 6.4 }] }],
  }));
  const { status, body } = await callWorker(
    { ENGINE_ACCURACY: kv, RACE_HISTORY: history, RAILBIRD_DB: db },
    '/api/picks/auto-settle',
    { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ track: 'SAR', date: '2026-08-01' }) },
  );
  assert.equal(status, 200);
  assert.ok(body.settled >= 1);
  const pick = await db.prepare('SELECT id FROM picks WHERE id = ?').bind('SAR:2026-08-01:1:v2:1').first();
  const outcome = await db.prepare('SELECT won FROM outcomes WHERE pick_id = ?').bind('SAR:2026-08-01:1:v2:1').first();
  assert.ok(pick);
  assert.equal(outcome.won, 1);
});

test('KV backfill writes canonical ids and inserts picks before outcomes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'railbird-backfill-'));
  const dump = path.join(dir, 'kv.json');
  const out = path.join(dir, 'out.sql');
  fs.writeFileSync(dump, JSON.stringify([
    { key: 'outcome:sar:2026-08-01:1:V2:1', value: { engine: 'V2', track: 'sar', date: '2026-08-01', race: '1', pp: '1', won: true, payout: 6.4 } },
    { key: 'pick:sar:2026-08-01:1:V2:1', value: { engine: 'V2', track: 'sar', date: '2026-08-01', race: '1', pp: '1', amount: 2 } },
  ]));
  execFileSync('node', ['scripts/migrate_kv_picks_to_d1.js', '--kv-dump', dump, '--out', out], {
    cwd: path.join(__dirname, '..'),
  });
  const sql = fs.readFileSync(out, 'utf8');
  const pickAt = sql.indexOf('INSERT INTO picks');
  const outcomeAt = sql.indexOf('INSERT INTO outcomes');
  assert.ok(pickAt !== -1 && outcomeAt !== -1 && pickAt < outcomeAt);
  assert.match(sql, /SAR:2026-08-01:1:v2:1/);
});

test('query worker overrides are allowlisted in both HTML shells', () => {
  for (const file of ['index.html', 'app.html']) {
    const html = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
    assert.match(html, /railbird-api\.jhwiv-online\.workers\.dev/);
    assert.match(html, /railbirdAllowedWorkerUrl/);
    assert.match(html, /railbirdWorkerBaseUrl\(\)/);
  }
  const toml = fs.readFileSync(path.join(__dirname, '..', 'wrangler.railbird.toml'), 'utf8');
  assert.equal(/^\[triggers\]/m.test(toml), false);
});
