'use strict';

function makeFakeKv() {
  const map = new Map();
  return {
    _map: map,
    async put(key, value, opts) {
      map.set(key, { value, metadata: (opts && opts.metadata) || null });
    },
    async get(key, type) {
      const entry = map.get(key);
      if (!entry) return null;
      return type === 'json' ? JSON.parse(entry.value) : entry.value;
    },
    async list(opts) {
      const prefix = (opts && opts.prefix) || '';
      const keys = Array.from(map.keys())
        .filter((k) => k.startsWith(prefix))
        .map((k) => ({ name: k, metadata: map.get(k).metadata }));
      const limit = (opts && opts.limit) || keys.length;
      const start = opts && opts.cursor ? parseInt(opts.cursor, 10) || 0 : 0;
      const slice = keys.slice(start, start + limit);
      const next = start + slice.length;
      return {
        keys: slice,
        list_complete: next >= keys.length,
        cursor: next >= keys.length ? undefined : String(next),
      };
    },
  };
}

module.exports = { makeFakeKv };
