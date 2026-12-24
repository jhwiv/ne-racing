'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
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

function sampleEntries(withRunners) {
  return {
    track: 'SAR',
    date: '2026-08-01',
    races: [{
      raceNumber: 1,
      entries: withRunners ? [
        { pp: 1, horseName: 'Alpha', jockey: 'J', trainer: 'T', ml: '2-1' },
        { pp: 2, horseName: 'Beta', jockey: 'K', trainer: 'U', ml: '5-1' },
      ] : [],
    }],
  };
}

test('immutable R2 snapshots never overwrite a prior timestamped key', async () => {
  const { archiveEntriesWarm, timestampedEntriesKey } = await import(FOUNDATION_URL);
  const r2 = makeFakeR2();
  const env = { ENTRIES_R2: r2, RAILBIRD_DB: makeFakeD1() };
  const first = await archiveEntriesWarm(env, 'SAR', '2026-08-01', sampleEntries(true));
  assert.ok(first.snapshot);
  const original = await (await r2.get(first.snapshot)).text();

  // Force the same timestamp key to already exist and confirm a second put is skipped.
  await r2.put(first.snapshot, original);
  const again = await r2.head(first.snapshot);
  assert.ok(again);

  const second = await archiveEntriesWarm(env, 'SAR', '2026-08-01', sampleEntries(true));
  assert.ok(second.snapshot);
  assert.notEqual(second.snapshot, first.snapshot);
  const keys = Array.from(r2._store.keys()).filter((k) => k.startsWith('entries/SAR-2026-08-01-'));
  assert.equal(keys.length, 2);
  assert.equal(await (await r2.get(first.snapshot)).text(), original);
  assert.ok(timestampedEntriesKey('SAR', '2026-08-01', 'x').includes('SAR-2026-08-01-x'));
});

test('runnerless warm does not clobber a prior latest entries file that still has runners', async () => {
  const { archiveEntriesWarm } = await import(FOUNDATION_URL);
  const r2 = makeFakeR2();
  const env = { ENTRIES_R2: r2 };
  await archiveEntriesWarm(env, 'SAR', '2026-08-01', sampleEntries(true));
  const before = await (await r2.get('entries/SAR-2026-08-01.json')).text();
  const result = await archiveEntriesWarm(env, 'SAR', '2026-08-01', sampleEntries(false));
  assert.equal(result.preservedExistingRunners, true);
  const after = await (await r2.get('entries/SAR-2026-08-01.json')).text();
  assert.equal(after, before);
});

test('auto-settle is idempotent from archived official results', async () => {
  const kv = makeFakeKv();
  const history = makeFakeKv();
  const db = makeFakeD1();
  const env = { ENGINE_ACCURACY: kv, RACE_HISTORY: history, RAILBIRD_DB: db };

  await callWorker(env, '/api/picks/log', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      engine: 'v2', track: 'SAR', date: '2026-08-01', race: 1, pp: 1, amount: 2, betType: 'Win',
    }),
  });
  await history.put('race:SAR:2026-08-01', JSON.stringify({
    track: 'SAR',
    date: '2026-08-01',
    races: [{
      raceNumber: 1,
      official: true,
      finishOrder: [
        { pp: 1, position: 1, winPayoff: 6.4 },
        { pp: 2, position: 2, winPayoff: null },
      ],
      payouts: { exacta: 18.2 },
    }],
  }));

  const first = await callWorker(env, '/api/picks/auto-settle', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ track: 'SAR', date: '2026-08-01' }),
  });
  assert.equal(first.body.settled, 1);

  const second = await callWorker(env, '/api/picks/auto-settle', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ track: 'SAR', date: '2026-08-01' }),
  });
  assert.equal(second.body.settled, 0);
  assert.equal(second.body.alreadySettled, 1);

  const stats = await callWorker(env, '/api/picks/stats');
  assert.equal(stats.body.engines.v2.wins, 1);
  assert.equal(stats.body.engines.v2.settled, 1);
});

test('health reports unsettled picks older than 24h and completed cards with zero runners', async () => {
  const db = makeFakeD1();
  const env = { RAILBIRD_DB: db, DEFAULT_TRACK: 'SAR' };
  const oldTs = new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString();
  await db.prepare(`
    INSERT INTO picks (id, engine, track, date, race, pp, amount, ts)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).bind('SAR:2026-08-01:1:v2:1', 'v2', 'SAR', '2026-08-01', 1, 1, 2, oldTs).run();
  await db.prepare(`
    INSERT INTO race_results (track, date, race, official, payload_json, archived_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).bind('SAR', '2026-08-01', 1, 1, '{}', new Date().toISOString()).run();

  const { body } = await callWorker(env, '/health');
  assert.equal(body.status, 'degraded');
  assert.equal(body.foundation.unsettledOlderThan24h, 1);
  assert.equal(body.foundation.cardsMissingRunners.length, 1);
  assert.equal(body.foundation.cardsMissingRunners[0].date, '2026-08-01');
});

test('post-race join pairs the latest pre-race runner snapshot with official results', async () => {
  const { archiveEntriesWarm, joinRunnersToResults } = await import(FOUNDATION_URL);
  const r2 = makeFakeR2();
  const history = makeFakeKv();
  const db = makeFakeD1();
  const env = { ENTRIES_R2: r2, RACE_HISTORY: history, RAILBIRD_DB: db };
  await archiveEntriesWarm(env, 'SAR', '2026-08-01', sampleEntries(true));
  await history.put('race:SAR:2026-08-01', JSON.stringify({
    races: [{ raceNumber: 1, official: true, finishOrder: [{ pp: 1, position: 1 }] }],
  }));
  const joined = await joinRunnersToResults(env, 'SAR', '2026-08-01');
  assert.equal(joined.runnerCount, 2);
  assert.equal(joined.missingRunners, false);
  const row = await db.prepare('SELECT horse_name FROM race_runners WHERE pp = 1').first();
  assert.equal(row.horse_name, 'Alpha');
});
