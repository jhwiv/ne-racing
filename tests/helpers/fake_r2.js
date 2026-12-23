'use strict';

function makeFakeR2() {
  const store = new Map();
  return {
    _store: store,
    async put(key, value, opts) {
      const body = typeof value === 'string' ? value : String(value);
      store.set(key, { body, opts: opts || {} });
    },
    async get(key) {
      const entry = store.get(key);
      if (!entry) return null;
      return {
        async text() { return entry.body; },
        async json() { return JSON.parse(entry.body); },
      };
    },
    async head(key) {
      return store.has(key) ? { key } : null;
    },
    async list({ prefix } = {}) {
      const objects = Array.from(store.keys())
        .filter((k) => !prefix || k.startsWith(prefix))
        .sort()
        .map((key) => ({ key }));
      return { objects };
    },
  };
}

module.exports = { makeFakeR2 };
