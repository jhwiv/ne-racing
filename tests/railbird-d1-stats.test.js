'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { makeFakeD1 } = require('./helpers/fake_d1');
const { makeFakeKv } = require('./helpers/fake_kv');

const WORKER_URL = 'file://' + path.join(__dirname, '..', 'worker.js');

async function callWorker(env, pathname, init) {
  const worker = (await import(WORKER_URL)).default;
  const request = new Request('https://fake.test' + pathname, init || { method: 'GET' });
  const res = await worker.fetch(request, env, {});
  return { status: res.status, body: await res.json() };
}

test('D1 SQL /api/picks/stats aggregates by engine without KV scans', async () => {
  const db = makeFakeD1();
  const kv = makeFakeKv();
  const env = { ENGINE_ACCURACY: kv, RAILBIRD_DB: db };

  await callWorker(env, '/api/picks/log', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      engine: 'v2', track: 'SAR', date: '2026-07-13', race: 1, pp: 3,
      amount: 2, betType: 'Win', betTag: 'best', prob: 0.42, ml: '5-2',
    }),
  });
  await callWorker(env, '/api/picks/settle', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      engine: 'v2', track: 'SAR', date: '2026-07-13', race: 1, pp: 3,
      position: 1, payout: 6.4, won: true, betType: 'Win',
    }),
  });
  await callWorker(env, '/api/picks/log', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      engine: 'v2', track: 'SAR', date: '2026-07-13', race: 2, pp: 5,
      amount: 4, betType: 'Exacta Box', betTag: 'value', partnerPp: 7,
    }),
  });
  await callWorker(env, '/api/picks/settle', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      engine: 'v2', track: 'SAR', date: '2026-07-13', race: 2, pp: 5,
      position: 3, payout: 0, won: false, betType: 'Exacta Box',
    }),
  });

  const { body } = await callWorker(env, '/api/picks/stats');
  assert.equal(body.source, 'd1');
  assert.equal(body.truncated, false);
  assert.equal(body.engines.v2.picks, 2);
  assert.equal(body.engines.v2.settled, 2);
  assert.equal(body.engines.v2.wins, 1);
  assert.equal(body.engines.v2.byBetType.Win.wins, 1);
  assert.equal(body.engines.v2.byBetType['Exacta Box'].wins, 0);
  assert.equal(body.engines.v2.byBetTag.best.roi, 2.2);
  assert.equal(body.engines.v2.byBetTag.value.roi, -1);
});

test('D1 SQL /api/picks/stats honors engine and date filters', async () => {
  const db = makeFakeD1();
  const kv = makeFakeKv();
  const env = { ENGINE_ACCURACY: kv, RAILBIRD_DB: db };

  for (const rec of [
    { engine: 'v2', date: '2026-07-12', pp: 3, won: true, payout: 6.4 },
    { engine: 'v2', date: '2026-07-13', pp: 5, won: false, payout: 0 },
    { engine: 'crowd', date: '2026-07-13', pp: 2, won: true, payout: 4 },
  ]) {
    await callWorker(env, '/api/picks/log', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        engine: rec.engine, track: 'SAR', date: rec.date, race: 1, pp: rec.pp, amount: 2, betType: 'Win',
      }),
    });
    await callWorker(env, '/api/picks/settle', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        engine: rec.engine, track: 'SAR', date: rec.date, race: 1, pp: rec.pp,
        position: rec.won ? 1 : 3, payout: rec.payout, won: rec.won, betType: 'Win',
      }),
    });
  }

  const filtered = await callWorker(env, '/api/picks/stats?engine=v2');
  assert.equal(filtered.body.engines.v2.settled, 2);
  assert.equal(filtered.body.engines.crowd, undefined);

  const today = await callWorker(env, '/api/picks/stats?date=2026-07-13');
  assert.equal(today.body.appliedDateFilter, '2026-07-13');
  assert.equal(today.body.engines.v2.settled, 1);
  assert.equal(today.body.engines.v2.wins, 0);
  assert.equal(today.body.engines.crowd.wins, 1);
});

test('KV stats path still works when D1 is unbound', async () => {
  const kv = makeFakeKv();
  await kv.put('pick:SAR:2026-07-13:1:v2:3', JSON.stringify({ engine: 'v2', amount: 2, betType: 'Win' }), { metadata: { engine: 'v2' } });
  await kv.put('outcome:SAR:2026-07-13:1:v2:3', JSON.stringify({ won: true, payout: 6.4, betType: 'Win', position: 1 }));
  const { body } = await callWorker({ ENGINE_ACCURACY: kv }, '/api/picks/stats');
  assert.equal(body.engines.v2.wins, 1);
  assert.notEqual(body.source, 'd1');
});
