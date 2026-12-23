'use strict';

// In-memory D1 stand-in for Worker tests. Uses Python's stdlib sqlite3 so the
// suite runs on Node 20 (GitHub Actions) as well as newer Node versions that
// happen to ship experimental node:sqlite.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const PY = `
import json, sqlite3, sys
req = json.load(sys.stdin)
conn = sqlite3.connect(req["db"])
conn.row_factory = sqlite3.Row
conn.execute("PRAGMA foreign_keys = ON")
mode = req["mode"]
if mode == "exec":
    conn.executescript(req["sql"])
    conn.commit()
    print(json.dumps({"ok": True}))
    sys.exit(0)
cur = conn.execute(req["sql"], req.get("params") or [])
if mode == "first":
    row = cur.fetchone()
    print(json.dumps(dict(row) if row is not None else None))
elif mode == "all":
    print(json.dumps([dict(r) for r in cur.fetchall()]))
else:
    conn.commit()
    print(json.dumps({"changes": cur.rowcount}))
`;

function runSqlite(payload) {
  const result = spawnSync('python3', ['-c', PY], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
  });
  if (result.status !== 0) {
    throw new Error(`fake D1 sqlite failed: ${result.stderr || result.stdout}`);
  }
  return JSON.parse(result.stdout);
}

function normalizeParams(args) {
  return args.map((v) => (v === undefined ? null : v));
}

function makeFakeD1(opts) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'railbird-d1-'));
  const dbPath = path.join(dir, 'test.sqlite');
  const migrate = !opts || opts.migrate !== false;
  if (migrate) {
    const sql = fs.readFileSync(
      path.join(__dirname, '..', '..', 'migrations', '0001_railbird_2027_foundation.sql'),
      'utf8'
    );
    runSqlite({ db: dbPath, mode: 'exec', sql });
  }
  return {
    _dbPath: dbPath,
    prepare(sql) {
      let bound = [];
      const api = {
        bind(...args) {
          bound = normalizeParams(args);
          return api;
        },
        async first() {
          return runSqlite({ db: dbPath, mode: 'first', sql, params: bound });
        },
        async all() {
          return { results: runSqlite({ db: dbPath, mode: 'all', sql, params: bound }) };
        },
        async run() {
          const meta = runSqlite({ db: dbPath, mode: 'run', sql, params: bound });
          return { success: true, meta };
        },
      };
      return api;
    },
  };
}

module.exports = { makeFakeD1 };
