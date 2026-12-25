'use strict';

const { createRequire } = require('node:module');
const path = require('node:path');

// Deterministic duration-weighted sharding for `jest --shard`. Heavy suites are mirrored by
// path (.integration.test., routers/, app/api/); LPT bin-packing spreads them across shards
// so no shard inherits every slow file.

const INTEGRATION_WEIGHT = 8;
const ROUTER_WEIGHT = 4;
const API_ROUTE_WEIGHT = 3;
const UNIT_WEIGHT = 1;

function testWeight(testPath) {
  const normalized = testPath.replace(/\\/g, '/');
  if (/\.integration(?:\.test)?\.[cm]?[jt]sx?$/.test(normalized)) return INTEGRATION_WEIGHT;
  // Heavy DB-backed lib suites: at UNIT_WEIGHT several collide on one shard
  // (web-test max 81s vs min 36s). Weight them so LPT spreads each onto its
  // own shard instead of packing multiple heavy suites together.
  if (/(?:^|\/)lib\/stripe\//.test(normalized)) return INTEGRATION_WEIGHT;
  if (/(?:^|\/)lib\/auto-routing-analytics\//.test(normalized)) return INTEGRATION_WEIGHT;
  if (/(?:^|\/)lib\/integrations\//.test(normalized)) return ROUTER_WEIGHT;
  if (/(?:^|\/)lib\/kilo-pass\//.test(normalized)) return ROUTER_WEIGHT;
  if (/(?:^|\/)deletion-queue\//.test(normalized)) return ROUTER_WEIGHT;
  if (/(?:^|\/)routers\//.test(normalized)) return ROUTER_WEIGHT;
  if (/(?:^|\/)app\/api\//.test(normalized)) return API_ROUTE_WEIGHT;
  return UNIT_WEIGHT;
}

function compareByWeightThenPath(left, right) {
  const weightDelta = testWeight(right.path) - testWeight(left.path);
  if (weightDelta !== 0) return weightDelta;
  if (left.path < right.path) return -1;
  if (left.path > right.path) return 1;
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
  const ordered = [...tests].sort(compareByWeightThenPath);
  const shards = Array.from({ length: shardCount }, () => []);
  const loads = new Array(shardCount).fill(0);
  for (const test of ordered) {
    let target = 0;
    for (let index = 1; index < shardCount; index++) {
      if (loads[index] < loads[target]) target = index;
    }
    loads[target] += testWeight(test.path);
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
