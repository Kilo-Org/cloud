import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import {
  DEFAULT_SUITE_SECONDS,
  parseShardSpec,
  testNameGroups,
  testNamePattern,
  topLevelTestNames,
  wiringExtras,
  wiringItems,
  wiringShards,
  wiringSuites,
} from './ci-wiring-suites.mjs';

const suiteFilesOf = shards =>
  shards
    .flat()
    .filter(item => item.kind !== 'command')
    .map(item => item.file);

for (const count of [1, 2, 3, 4, 5, 6]) {
  test(`every suite and extra lands in exactly one of ${count} shards`, () => {
    const shards = wiringShards(count);
    const files = suiteFilesOf(shards);
    const partFiles = new Set(
      wiringItems()
        .filter(item => item.kind === 'suite-part')
        .map(item => item.file)
    );
    assert.deepEqual(
      [...new Set(files)].sort(),
      [...wiringSuites].sort(),
      'the shard union is the suite list'
    );
    for (const file of wiringSuites) {
      const occurrences = files.filter(candidate => candidate === file).length;
      if (partFiles.has(file)) {
        const parts = wiringItems().filter(item => item.file === file).length;
        assert.equal(occurrences, parts, `${file} runs once per declared part`);
      } else {
        assert.equal(occurrences, 1, `${file} runs exactly once`);
      }
    }
    const commands = shards
      .flat()
      .filter(item => item.kind === 'command')
      .map(item => item.id)
      .sort();
    assert.deepEqual(
      commands,
      wiringExtras.map(extra => extra.name).sort(),
      'each extra command lands in exactly one shard'
    );
  });
}

test('a suite without a weight is assigned with the default weight', () => {
  const items = wiringItems(
    [{ file: 'scripts/weighted.test.mjs', seconds: 30 }, { file: 'scripts/unweighted.test.mjs' }],
    []
  );
  assert.equal(
    items.find(item => item.id === 'scripts/unweighted.test.mjs').seconds,
    DEFAULT_SUITE_SECONDS
  );
  const shards = wiringShards(2, items);
  assert.deepEqual(
    shards.map(shard => shard.map(item => item.id)),
    [['scripts/weighted.test.mjs'], ['scripts/unweighted.test.mjs']],
    'the unweighted suite still lands in a shard'
  );
});

test('longest items go first into the least-loaded shard', () => {
  const entries = [
    { file: 'a', seconds: 10 },
    { file: 'b', seconds: 9 },
    { file: 'c', seconds: 8 },
    { file: 'd', seconds: 2 },
    { file: 'e', seconds: 1 },
  ];
  const shards = wiringShards(2, wiringItems(entries, []));
  assert.deepEqual(
    shards.map(shard => shard.map(item => item.id)),
    [
      ['a', 'd', 'e'],
      ['b', 'c'],
    ]
  );
});

test('shard specs reject out-of-range indexes', () => {
  assert.deepEqual(parseShardSpec('2/4'), { index: 2, count: 4 });
  for (const spec of ['0/4', '5/4', '1/0', 'x/4', '1', '']) {
    assert.throws(() => parseShardSpec(spec), /invalid --shard value/);
  }
});

test('name groups partition the top-level tests of a parted suite exactly', () => {
  const source = readFileSync(new URL('./ci/execution-record.test.mjs', import.meta.url), 'utf8');
  const names = topLevelTestNames(source);
  const callSites = [...source.matchAll(/^test\(/gm)].length;
  assert.equal(
    names.length,
    callSites,
    'every top-level test carries a literal name the partition can see'
  );
  assert.equal(new Set(names).size, names.length, 'top-level test names are unique');
  for (const parts of [1, 2, 3, 4, 5, 6]) {
    const groups = testNameGroups(source, parts);
    assert.deepEqual([...groups.flat()].sort(), [...names].sort());
    for (const group of groups) {
      const pattern = new RegExp(testNamePattern(group));
      assert.deepEqual(
        names.filter(name => pattern.test(name)),
        group,
        'each part pattern matches exactly its own tests'
      );
    }
  }
});

test('weighted name groups put the heavy tests in different parts', () => {
  const source = [
    "test('a', () => {});",
    "test('b', () => {});",
    "test('c', () => {});",
    "test('d', () => {});",
  ].join('\n');
  assert.deepEqual(testNameGroups(source, 2, { a: 10, b: 9, c: 8, d: 1 }), [
    ['a', 'd'],
    ['b', 'c'],
  ]);
});

test('the CLI prints exactly its shard share', () => {
  const result = spawnSync(
    process.execPath,
    ['scripts/ci-wiring-suites.mjs', '--shard', '2/3', '--print'],
    { encoding: 'utf8' }
  );
  assert.equal(result.status, 0, result.stderr);
  const printed = result.stdout
    .trim()
    .split('\n')
    .map(line => line.split(' ').slice(1).join(' '));
  assert.deepEqual(
    printed,
    wiringShards(3)[1].map(item => item.id)
  );
});
