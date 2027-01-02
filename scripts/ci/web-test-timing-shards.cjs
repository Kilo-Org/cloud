'use strict';

const fs = require('node:fs');
const { isDbTestFile, usesOwnPostgres } = require('./web-test-db-detection.cjs');

// Deterministic duration-weighted sharding for `jest --shard`. Heavy suites are mirrored by
// path (.integration.test., routers/, app/api/); LPT bin-packing spreads them across shards
// so no shard inherits every slow file.
//
// This module has no Jest runtime dependency: the native planner requires it to derive the
// DB/pure shard boundary from the exact partition Jest's timing sequencer applies.

const INTEGRATION_WEIGHT = 8;
const ROUTER_WEIGHT = 4;
const API_ROUTE_WEIGHT = 3;
const UNIT_WEIGHT = 1;
const FILE_SIZE_WEIGHT_BYTES = 40_000;

function statSizeBytes(testPath, sizeCache) {
  if (sizeCache?.has(testPath)) return sizeCache.get(testPath);
  let size = 0;
  try {
    size = fs.statSync(testPath).size;
  } catch {
    size = 0;
  }
  sizeCache?.set(testPath, size);
  return size;
}

function categoryWeight(testPath, normalized) {
  if (/\.integration(?:\.test)?\.[cm]?[jt]sx?$/.test(normalized)) return INTEGRATION_WEIGHT;
  // Heavy DB-backed lib suites: at UNIT_WEIGHT several collide on one shard
  // (web-test max 81s vs min 36s). Weight them so LPT spreads each onto its
  // own shard instead of packing multiple heavy suites together.
  if (/(?:^|\/)lib\/stripe\//.test(normalized)) return INTEGRATION_WEIGHT;
  if (/(?:^|\/)lib\/auto-routing-analytics\//.test(normalized)) return INTEGRATION_WEIGHT;
  if (/(?:^|\/)lib\/kfactory\//.test(normalized)) {
    // Only KFactory suites that touch PostgreSQL (worker-cloned cloud DB or their own
    // factory_* database) are heavy; pure unit KFactory suites stay at UNIT_WEIGHT.
    if (isDbTestFile(testPath) || usesOwnPostgres(testPath)) return INTEGRATION_WEIGHT;
  }
  if (/(?:^|\/)lib\/integrations\//.test(normalized)) return ROUTER_WEIGHT;
  if (/(?:^|\/)lib\/kilo-pass(?:-org)?\//.test(normalized)) return ROUTER_WEIGHT;
  if (/(?:^|\/)lib\/providers\//.test(normalized)) {
    // Provider sync/catalog suites that touch the cloned PostgreSQL worker database are heavier
    // than path-only unit tests (some hold open transactions to prove lock ordering); pure
    // provider config suites stay at UNIT_WEIGHT.
    if (isDbTestFile(testPath)) return ROUTER_WEIGHT;
  }
  if (/(?:^|\/)lib\/trpc\//.test(normalized)) {
    // Real-DB tRPC context/router suites mirror routers/ cost; pure tRPC helpers stay light.
    if (isDbTestFile(testPath)) return ROUTER_WEIGHT;
  }
  if (/(?:^|\/)deletion-queue\//.test(normalized)) return ROUTER_WEIGHT;
  if (/(?:^|\/)routers\//.test(normalized)) return ROUTER_WEIGHT;
  if (/(?:^|\/)app\/api\//.test(normalized)) return API_ROUTE_WEIGHT;
  return UNIT_WEIGHT;
}

function testWeight(testPath, sizeCache) {
  const normalized = testPath.replace(/\\/g, '/');
  const sizeWeight = Math.ceil(statSizeBytes(testPath, sizeCache) / FILE_SIZE_WEIGHT_BYTES);
  return Math.max(categoryWeight(testPath, normalized), sizeWeight);
}

/**
 * Longest-processing-time bin-packing: sort tests from heaviest to lightest, then assign each
 * to the currently lightest shard. Ties break on lowest shard index and path, so every shard is
 * deterministic, disjoint, and together cover every test file exactly once.
 */
function packLpt(tests, count, sizeCache) {
  const weightOf = testPath => testWeight(testPath, sizeCache);
  const ordered = [...tests].sort((left, right) => {
    const weightDelta = weightOf(right.path) - weightOf(left.path);
    if (weightDelta !== 0) return weightDelta;
    if (left.path < right.path) return -1;
    if (left.path > right.path) return 1;
    return 0;
  });
  const shards = Array.from({ length: count }, () => []);
  const loads = new Array(count).fill(0);
  for (const test of ordered) {
    let target = 0;
    for (let index = 1; index < count; index++) {
      if (loads[index] < loads[target]) target = index;
    }
    loads[target] += weightOf(test.path);
    shards[target].push(test);
  }
  return shards;
}

/**
 * Partition tests across `shardCount` shards.
 * When both DB-backed and pure suites are present across >= 6 shards, isolate DB-backed suites
 * onto a proportional subset of DB shards (using LPT bin-packing) so pure shards skip Postgres
 * template migration and worker DB cloning completely.
 */
function partitionTests(tests, shardCount) {
  if (!Number.isInteger(shardCount) || shardCount < 1) {
    throw new Error(`timing-sequencer: invalid shard count ${shardCount}; expected count >= 1`);
  }

  const sizeCache = new Map();
  if (shardCount >= 6) {
    const dbTests = [];
    const pureTests = [];
    let dbWeight = 0;
    let pureWeight = 0;
    for (const test of tests) {
      const weight = testWeight(test.path, sizeCache);
      if (isDbTestFile(test.path)) {
        dbTests.push(test);
        dbWeight += weight;
      } else {
        pureTests.push(test);
        pureWeight += weight;
      }
    }
    if (dbTests.length > 0 && pureTests.length > 0) {
      // DB-backed suites carry template migration, worker DB clone, and Postgres query latency
      // (~2.4x per weight unit vs pure suites), so weight DB shard allocation 2.4:1 to balance
      // DB and pure shard wall-clock while keeping pure shards completely Postgres-free.
      const DB_SHARD_COST_MULTIPLIER = 2.4;
      const effectiveDbWeight = dbWeight * DB_SHARD_COST_MULTIPLIER;
      const totalEffectiveWeight = effectiveDbWeight + pureWeight;
      const proportional = Math.round((shardCount * effectiveDbWeight) / totalEffectiveWeight);
      const minDbShards = Math.max(1, shardCount - pureTests.length);
      const dbShardCount = Math.max(
        minDbShards,
        Math.min(shardCount - 1, Math.min(dbTests.length, proportional))
      );
      const pureShardCount = shardCount - dbShardCount;
      const dbShards = packLpt(dbTests, dbShardCount, sizeCache);
      const pureShards = packLpt(pureTests, pureShardCount, sizeCache);
      return {
        shards: [...dbShards, ...pureShards],
        split: true,
        dbShardCount,
        pureShardCount,
      };
    }
  }

  return {
    shards: packLpt(tests, shardCount, sizeCache),
    split: false,
    dbShardCount: shardCount,
    pureShardCount: 0,
  };
}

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
  return partitionTests(tests, shardCount).shards[shardIndex - 1];
}

function requiresPostgres(testPath) {
  return isDbTestFile(testPath) || usesOwnPostgres(testPath);
}

/**
 * Derive the execution profile of every shard from the same partition Jest runs.
 * Only the pure shards (index > dbShardCount) are eligible for `normal`; each is additionally
 * verified to contain zero Postgres-requiring tests (DB-cloned or own-Postgres). Any missing
 * proof keeps the shard on `postgres` (fail closed).
 */
function shardProfiles(tests, shardCount) {
  const partition = partitionTests(tests, shardCount);
  const profiles = Array.from({ length: shardCount }, () => 'postgres');
  if (!partition.split) return { profiles, partition };
  for (let index = partition.dbShardCount; index < shardCount; index++) {
    if (partition.shards[index].some(test => requiresPostgres(test.path))) continue;
    profiles[index] = 'normal';
  }
  // DB shards always keep postgres, even if every test looks pure to path-only classification.
  for (let index = 0; index < partition.dbShardCount; index++) {
    profiles[index] = 'postgres';
  }
  return { profiles, partition };
}

module.exports = {
  partitionTests,
  requiresPostgres,
  shardProfiles,
  shardTests,
  testWeight,
};
