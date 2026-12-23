'use strict';

/**
 * Backward-compatible re-export of the canonical scoring engine.
 * Source of truth: packages/scoring/index.js
 *
 * Existing callers (`require('./lib/scoring')`, tests, backtest, daily pick
 * log) keep working without path changes. Do not add scoring logic here.
 */
module.exports = require('../../packages/scoring');
