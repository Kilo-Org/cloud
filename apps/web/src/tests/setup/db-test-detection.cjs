'use strict';

// Single source of truth for DB-test classification lives in scripts/ci so the
// sparse native policy checkout can load it without apps/web.
module.exports = require('../../../../../scripts/ci/web-test-db-detection.cjs');
