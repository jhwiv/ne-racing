#!/usr/bin/env node
'use strict';

/**
 * One-shot KV → D1 backfill for ENGINE_ACCURACY pick/outcome records.
 * Manual cutover tool. Does not deploy Workers or mutate production by itself
 * unless you point --worker-url at a live Worker that can read KV... this
 * script talks to D1 through wrangler, and expects a JSON dump of KV records.
 *
 * Usage:
 *   node scripts/migrate_kv_picks_to_d1.js --kv-dump picks-kv.json --out d1-backfill.sql
 *
 * Then apply:
 *   npx wrangler d1 execute railbird --remote --config wrangler.railbird.toml --file d1-backfill.sql
 */

const fs = require('fs');

function parseArgs(argv) {
  const out = { kvDump: null, outFile: 'd1-backfill.sql' };
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === '--kv-dump') out.kvDump = argv[++i];
    else if (argv[i] === '--out') out.outFile = argv[++i];
  }
  if (!out.kvDump) {
    console.error('Usage: node scripts/migrate_kv_picks_to_d1.js --kv-dump picks-kv.json [--out d1-backfill.sql]');
    process.exit(1);
  }
  return out;
}

function sqlStr(v) {
  if (v == null) return 'NULL';
  return `'${String(v).replace(/'/g, "''")}'`;
}

function sqlNum(v) {
  const n = parseFloat(v);
  return Number.isFinite(n) ? String(n) : 'NULL';
}

function pickId(rec) {
  return `${String(rec.track || '').toUpperCase()}:${rec.date}:${parseInt(rec.race, 10)}:${String(rec.engine || '').toLowerCase()}:${parseInt(rec.pp, 10)}`;
}

function main() {
  const args = parseArgs(process.argv);
  const dump = JSON.parse(fs.readFileSync(args.kvDump, 'utf8'));
  const records = Array.isArray(dump) ? dump : (dump.records || []);
  const pickLines = [];
  const outcomeLines = [];
  let picks = 0, outcomes = 0;
  for (const rec of records) {
    const key = rec.key || rec.name;
    const value = typeof rec.value === 'string' ? JSON.parse(rec.value) : (rec.value || rec);
    if (!key) continue;
    if (key.startsWith('pick:')) {
      const id = pickId(value);
      pickLines.push(`INSERT INTO picks (id, engine, track, date, race, pp, horse_name, bet_type, bet_tag, amount, score, prob, ml, device_id, partner_pp, partner_name, ts)
        VALUES (${sqlStr(id)}, ${sqlStr(String(value.engine || '').toLowerCase())}, ${sqlStr(String(value.track || '').toUpperCase())}, ${sqlStr(value.date)}, ${sqlNum(value.race)}, ${sqlNum(value.pp)}, ${sqlStr(value.horseName)}, ${sqlStr(value.betType || 'Win')}, ${sqlStr(value.betTag || 'manual')}, ${sqlNum(value.amount || 2)}, ${sqlNum(value.score)}, ${sqlNum(value.prob)}, ${sqlStr(value.ml)}, ${sqlStr(value.deviceId)}, ${sqlNum(value.partnerPp)}, ${sqlStr(value.partnerName)}, ${sqlStr(value.ts || new Date().toISOString())})
        ON CONFLICT(id) DO NOTHING;`);
      picks++;
    } else if (key.startsWith('outcome:')) {
      const id = pickId(value);
      const won = typeof value.won === 'boolean' ? (value.won ? 1 : 0) : 'NULL';
      outcomeLines.push(`INSERT INTO outcomes (pick_id, engine, track, date, race, pp, position, payout, won, bet_type, settled_at)
        VALUES (${sqlStr(id)}, ${sqlStr(String(value.engine || '').toLowerCase())}, ${sqlStr(String(value.track || '').toUpperCase())}, ${sqlStr(value.date)}, ${sqlNum(value.race)}, ${sqlNum(value.pp)}, ${sqlNum(value.position)}, ${sqlNum(value.payout || 0)}, ${won}, ${sqlStr(value.betType)}, ${sqlStr(value.settledAt || new Date().toISOString())})
        ON CONFLICT(pick_id) DO NOTHING;`);
      outcomes++;
    }
  }
  const lines = ['BEGIN;', ...pickLines, ...outcomeLines, 'COMMIT;'];
  fs.writeFileSync(args.outFile, lines.join('\n') + '\n');
  console.log(`Wrote ${args.outFile} (${picks} picks, ${outcomes} outcomes)`);
}

if (require.main === module) main();

module.exports = { pickId, parseArgs };
