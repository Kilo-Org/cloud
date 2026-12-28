'use strict';

const fs = require('node:fs');
const { createRequire } = require('node:module');
const path = require('node:path');

const { pathClassWeight } = require('./timing-path-class.cjs');

// Deterministic duration-weighted sharding for `jest --shard`. A file listed in
// timing-manifest.json weighs its measured median duration; any other file weighs the measured
// median of its path class. scripts/ci/build-web-timing-manifest.mjs generates the manifest.
// Without a valid manifest every file weighs its path class (8/4/3/1). The two scales never mix.

const MANIFEST_PATH = path.join(__dirname, 'timing-manifest.json');
const MANIFEST_SCHEMA = 'web-jest-timing-manifest-v1';
const CLASS_WEIGHTS = [1, 3, 4, 8];
const REPO_ROOT = path.resolve(__dirname, '../../../../..');

function isDuration(value) {
  return Number.isFinite(value) && value > 0;
}

function loadManifest() {
  try {
    const { schema, classMediansMs, files } = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
    const valid =
      schema === MANIFEST_SCHEMA &&
      CLASS_WEIGHTS.every(weight => isDuration(classMediansMs[weight])) &&
      Object.values(files).every(isDuration);
    return valid ? { classMediansMs, files: new Map(Object.entries(files)) } : null;
  } catch {
    return null;
  }
}

const manifest = loadManifest();

function testWeight(testPath) {
  const classWeight = pathClassWeight(testPath);
  if (manifest === null) return classWeight;
  const file = path.relative(REPO_ROOT, testPath).replace(/\\/g, '/');
  return manifest.files.get(file) ?? manifest.classMediansMs[classWeight];
}

function compareByWeightThenPath(left, right) {
  if (left.weight !== right.weight) return right.weight - left.weight;
  if (left.test.path < right.test.path) return -1;
  if (left.test.path > right.test.path) return 1;
  return 0;
}

/**
 * Longest-processing-time bin-packing: sort tests from heaviest to lightest, then assign each
 * to the currently lightest shard. Ties break on lowest shard index and path, so every shard is
 * deterministic, disjoint, and together cover every test file exactly once.
 */
function shardTests(tests, { shardIndex, shardCount }) {
  if (
    !Number.isInteger(shardCount) ||
    shardCount < 1 ||
    !Number.isInteger(shardIndex) ||
    shardIndex < 1 ||
    shardIndex > shardCount
  ) {
    throw new Error(
      `timing-sequencer: invalid shard ${shardIndex}/${shardCount}; expected 1 <= index <= count`
    );
  }
  const ordered = tests
    .map(test => ({ test, weight: testWeight(test.path) }))
    .sort(compareByWeightThenPath);
  const shards = Array.from({ length: shardCount }, () => []);
  const loads = new Array(shardCount).fill(0);
  for (const { test, weight } of ordered) {
    let target = 0;
    for (let index = 1; index < shardCount; index++) {
      if (loads[index] < loads[target]) target = index;
    }
    loads[target] += weight;
    shards[target].push(test);
  }
  return shards[shardIndex - 1];
}

function resolveJestTestSequencer() {
  const chains = [
    ['jest', '@jest/core', 'jest-config', '@jest/test-sequencer'],
    ['jest', 'jest-cli', '@jest/core', 'jest-config', '@jest/test-sequencer'],
    ['jest-cli', '@jest/core', 'jest-config', '@jest/test-sequencer'],
    ['@jest/core', 'jest-config', '@jest/test-sequencer'],
    ['jest-config', '@jest/test-sequencer'],
    ['@jest/test-sequencer'],
  ];
  const baseRequire = createRequire(__filename);
  for (const chain of chains) {
    try {
      let req = baseRequire;
      let resolved;
      for (const name of chain) {
        resolved = req.resolve(name);
        req = createRequire(resolved);
      }
      const mod = req(resolved);
      return mod.default ?? mod;
    } catch {
      continue;
    }
  }
  throw new Error('timing-sequencer: cannot resolve @jest/test-sequencer from the web workspace');
}

function blacksmithSelectionActive() {
  // In Jest workers the sequencer is only imported by a test exercising its pure shard helper;
  // never pull the ESM-only Blacksmith sequencer into a Jest test sandbox.
  if (process.env.JEST_WORKER_ID) return false;
  return (
    process.env.BLACKSMITH_TEST_SELECTION === '1' ||
    (process.env.GITHUB_ACTIONS === 'true' && process.env.BLACKSMITH_TEST_SELECTION !== '0')
  );
}

function loadBlacksmithSequencer() {
  // jest.config.ts replaces the testSequencer withBlacksmith installs with this module. Extend
  // Blacksmith's own sequencer so its selection planning and recording still run;
  // @useblacksmith/jest exports only its entrypoint, so load its sibling from the package.
  const baseRequire = createRequire(__filename);
  const entry = baseRequire.resolve('@useblacksmith/jest');
  const sequencerPath = path.join(path.dirname(entry), 'sequencer.js');
  const mod = baseRequire(sequencerPath);
  const base = mod.default ?? mod;
  if (typeof base !== 'function') {
    throw new Error('timing-sequencer: @useblacksmith/jest did not export a sequencer class');
  }
  return base;
}

const useBlacksmithSequencer = blacksmithSelectionActive();
const BaseSequencer = useBlacksmithSequencer
  ? loadBlacksmithSequencer()
  : resolveJestTestSequencer();

class TimingSequencer extends BaseSequencer {
  shard(tests, options) {
    if (useBlacksmithSequencer) {
      // Blacksmith's shard records the shard and full test list for its selection session. It
      // returns hash-sliced tests; replace that slice with the deterministic LPT partition.
      super.shard(tests, options);
    }
    return shardTests(tests, options);
  }
}

module.exports = TimingSequencer;
module.exports.default = TimingSequencer;
module.exports.shardTests = shardTests;
module.exports.testWeight = testWeight;
