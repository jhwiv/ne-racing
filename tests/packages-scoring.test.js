'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const canonical = require('../packages/scoring');
const compat = require('../scripts/lib/scoring.js');

test('packages/scoring is the canonical module and scripts/lib/scoring.js re-exports it', () => {
  assert.equal(typeof canonical.scoreRace, 'function');
  assert.equal(canonical.scoreRace, compat.scoreRace);
  assert.equal(canonical.confidenceFor, compat.confidenceFor);
  assert.deepStrictEqual(Object.keys(canonical).sort(), Object.keys(compat).sort());
});

test('canonical confidenceFor uses relativeConfidence when the PWA helper is present', () => {
  const scored = [{ score: 80 }, { score: 70 }, { score: 60 }, { score: 50 }, { score: 40 }];
  const prev = globalThis.relativeConfidence;
  globalThis.relativeConfidence = () => 'medium';
  try {
    assert.equal(canonical.confidenceFor(scored), 'medium');
  } finally {
    if (prev === undefined) delete globalThis.relativeConfidence;
    else globalThis.relativeConfidence = prev;
  }
});

test('canonical confidenceFor keeps the Node completeness gate when relativeConfidence is absent', () => {
  const high = [
    { score: 80, completeness: 0.85 }, { score: 60, completeness: 0.7 },
    { score: 55, completeness: 0.5 }, { score: 50, completeness: 0.5 },
    { score: 45, completeness: 0.5 },
  ];
  assert.equal(canonical.confidenceFor(high), 'high');
});
