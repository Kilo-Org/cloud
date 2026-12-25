import assert from 'node:assert/strict';
import test from 'node:test';

import { SUITES, discoverDevLocalTests, parseShard, selectSuites } from './run-test-scripts.mjs';

const isDevShardSuite = ([, args]) =>
  args[0] === 'pnpm' && args[1] === 'exec' && args[2] === 'tsx' && args[3] === '--test';

test('dev-local tests are discovered deterministically', () => {
  const devTests = discoverDevLocalTests();
  assert.ok(devTests.length > 0);
  assert.deepEqual(
    devTests,
    [...devTests].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
  );
  for (const file of devTests) {
    assert.match(file, /^dev\/(?:.+\/)*[^/]+\.test\.ts$/);
  }
});

test('sharded runs cover every script suite and dev-local test exactly once and evenly', () => {
  const devTests = discoverDevLocalTests();
  const total = 4;
  const expectedNonDevSuites = SUITES.map(([name]) => name)
    .filter(name => name !== 'test:dev-local')
    .sort();
  const seenNonDevSuites = [];
  const devTestShards = new Map();
  const devFileCounts = [];

  for (let shard = 1; shard <= total; shard++) {
    const suites = selectSuites({ shard, total }, devTests);
    const devEntries = suites.filter(isDevShardSuite);
    assert.equal(devEntries.length, 1, `shard ${shard}/${total} should run a dev-local partition`);

    const devFiles = devEntries[0][1].slice(4);
    devFileCounts.push(devFiles.length);
    for (const file of devFiles) {
      assert.ok(!devTestShards.has(file), `${file} was assigned to multiple shards`);
      devTestShards.set(file, shard);
    }

    seenNonDevSuites.push(...suites.filter(suite => !isDevShardSuite(suite)).map(([name]) => name));
  }

  assert.deepEqual(seenNonDevSuites.sort(), expectedNonDevSuites);
  assert.deepEqual([...devTestShards.keys()].sort(), devTests);
  assert.ok(
    Math.max(...devFileCounts) - Math.min(...devFileCounts) <= 1,
    `dev-local partitions are unbalanced: ${devFileCounts.join(', ')}`
  );
});

test('unsharded runs keep the full dev-local suite unchanged', () => {
  const suites = selectSuites(null);
  assert.deepEqual(suites, SUITES);
  assert.ok(
    suites.some(([name, args]) => name === 'test:dev-local' && args[2] === 'test:dev-local')
  );
});

test('parseShard accepts both --shard spellings', () => {
  assert.deepEqual(parseShard(['--shard', '2/4']), { shard: 2, total: 4 });
  assert.deepEqual(parseShard(['--shard=3/4']), { shard: 3, total: 4 });
  assert.equal(parseShard([]), null);
});
