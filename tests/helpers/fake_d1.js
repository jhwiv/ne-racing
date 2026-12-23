'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

function makeFakeD1(opts) {
  const db = new DatabaseSync(':memory:');
  const migrate = !opts || opts.migrate !== false;
  if (migrate) {
    const sql = fs.readFileSync(
      path.join(__dirname, '..', '..', 'migrations', '0001_railbird_2027_foundation.sql'),
      'utf8'
    );
    db.exec(sql);
  }
  return {
    _db: db,
    prepare(sql) {
      const stmt = db.prepare(sql);
      let bound = [];
      const api = {
        bind(...args) {
          bound = args;
          return api;
        },
        async first() {
          const row = stmt.get(...bound);
          return row === undefined ? null : row;
        },
        async all() {
          return { results: stmt.all(...bound) };
        },
        async run() {
          const info = stmt.run(...bound);
          return { success: true, meta: info };
        },
      };
      return api;
    },
  };
}

module.exports = { makeFakeD1 };
