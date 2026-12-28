import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_SUITE_SECONDS,
  WIRING_SHARD_COUNT,
  countTestCallSites,
  parseShardSpec,
  partFlags,
  runShardItems,
  shardInvocations,
  testNameGroups,
  topLevelTestNames,
  wiringExtras,
  wiringItems,
  wiringLegNames,
  wiringShards,
  wiringSuiteParts,
  wiringSuiteSeconds,
  wiringSuites,
} from './ci-wiring-suites.mjs';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));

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

test('a whole suite weighs less than a command of the same length', () => {
  const items = wiringItems(
    [
      { file: 'a', seconds: 15 },
      { file: 'b', seconds: 12 },
    ],
    [{ name: 'c', command: 'c', seconds: 10 }]
  );
  assert.deepEqual(
    wiringShards(2, items).map(shard => shard.map(item => item.id)),
    [['c'], ['a', 'b']]
  );
});

test('shard specs reject out-of-range indexes', () => {
  assert.deepEqual(parseShardSpec('2/4'), { index: 2, count: 4 });
  for (const spec of ['0/4', '5/4', '1/0', 'x/4', '1', '']) {
    assert.throws(() => parseShardSpec(spec), /invalid --shard value/);
  }
});

test('execution mode rejects a denominator that is not the leg count', () => {
  for (const spec of ['1/5', '100/100', '2/3']) {
    const result = spawnSync(process.execPath, ['scripts/ci-wiring-suites.mjs', '--shard', spec], {
      encoding: 'utf8',
      cwd: repoRoot,
    });
    assert.notEqual(result.status, 0, `${spec} must not run`);
    assert.match(result.stderr, /denominator/);
  }
});

test('an empty shard run is rejected', async () => {
  await assert.rejects(runShardItems([]), /empty shard: no items to run/);
});

test('weights and parts name only suites in the list', () => {
  for (const file of [...Object.keys(wiringSuiteSeconds), ...Object.keys(wiringSuiteParts)]) {
    assert.ok(wiringSuites.includes(file), `${file} is not a wiring suite`);
  }
});

const readSuite = file => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');

const selects = flag => {
  const separator = flag.indexOf('=');
  const pattern = new RegExp(flag.slice(separator + 1));
  return flag.slice(0, separator) === '--test-skip-pattern'
    ? name => !pattern.test(name)
    : name => pattern.test(name);
};

const assertVisibleTests = source =>
  assert.equal(
    countTestCallSites(source),
    topLevelTestNames(source).length,
    'every registration has a literal top-level name, so the parts stay balanced'
  );

for (const [file, { parts: configured, testSeconds }] of Object.entries(wiringSuiteParts)) {
  test(`parts of ${file} select every top-level test exactly once`, () => {
    const source = readSuite(file);
    const names = topLevelTestNames(source);
    assertVisibleTests(source);
    assert.equal(new Set(names).size, names.length, 'top-level test names are unique');
    for (const name of Object.keys(testSeconds)) {
      assert.ok(names.includes(name), `weighted test no longer exists: ${name}`);
    }
    // The skip pattern also applies to subtests, so a subtest that shares a
    // top-level name would be dropped from the complement part.
    for (const [, name] of source.matchAll(/\bt\.test\(\s*'((?:\\.|[^'\\])*)'/g)) {
      assert.ok(!names.includes(name), `subtest shares a top-level name: ${name}`);
    }
    for (const parts of new Set([2, 3, 4, 5, 6, configured])) {
      const selectors = partFlags(source, parts, testSeconds).map(selects);
      for (const name of names) {
        assert.equal(selectors.filter(select => select(name)).length, 1, `${parts}: ${name}`);
      }
    }
  });

  test(`a looped test added to ${file} runs in exactly one part and fails the guard`, () => {
    const looped = '\nfor (const c of [1, 2]) {\n  test(`looped ${c}`, () => {});\n}\n';
    const source = readSuite(file) + looped;
    const selectors = partFlags(source, configured, testSeconds).map(selects);
    for (const name of ['looped 1', 'looped 2']) {
      assert.deepEqual(
        selectors.flatMap((select, index) => (select(name) ? [index] : [])),
        [configured - 1]
      );
    }
    assert.throws(() => assertVisibleTests(source), assert.AssertionError);
  });
}

test('the call-site count sees every registration form', () => {
  for (const form of [
    "  test('x', () => {});",
    "test.skip('x', () => {});",
    "it('x', () => {});",
    "  describe('x', () => {});",
    "suite('x', () => {});",
    "await test('x', () => {});",
  ]) {
    assert.equal(countTestCallSites(form), 1, form);
  }
});

test('the real runner executes every test of a split file in exactly one part', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wiring-parts-'));
  try {
    const source = [
      "import { appendFileSync } from 'node:fs';",
      "import test, { describe, it } from 'node:test';",
      'const ran = name => appendFileSync(process.env.RAN_LOG, `${name}\\n`);',
      "test('a', async t => {",
      "  ran('a');",
      "  await t.test('nested', () => ran('a nested'));",
      '});',
      "test('b', () => ran('b'));",
      "test('c', () => ran('c'));",
      'for (const c of [1, 2]) {',
      '  test(`looped ${c}`, () => ran(`looped ${c}`));',
      '}',
      "describe('group', () => {",
      "  it('inner', () => ran('inner'));",
      '});',
    ].join('\n');
    const file = join(dir, 'split.test.mjs');
    const log = join(dir, 'ran.log');
    writeFileSync(file, source);
    writeFileSync(log, '');
    const env = { ...process.env, RAN_LOG: log };
    delete env.NODE_TEST_CONTEXT;
    for (const flag of partFlags(source, 3)) {
      const result = spawnSync(process.execPath, ['--test', flag, file], { encoding: 'utf8', env });
      assert.equal(result.status, 0, result.stdout + result.stderr);
    }
    assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n').sort(), [
      'a',
      'a nested',
      'b',
      'c',
      'inner',
      'looped 1',
      'looped 2',
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an empty part is rejected', () => {
  const source = ["test('a', () => {});", "test('b', () => {});"].join('\n');
  assert.throws(() => partFlags(source, 4), /empty name group/);
  assert.throws(() => partFlags(source, 1), /at least 2 parts/);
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

test('whole suites run in one invocation per shard', () => {
  for (const shard of wiringShards(WIRING_SHARD_COUNT)) {
    const invocations = shardInvocations(shard);
    const suiteInvocations = invocations.filter(
      ({ args }) => args[0] === '--test' && !args[1].startsWith('--')
    );
    assert.equal(suiteInvocations.length, 1, 'one whole-suite invocation');
    assert.deepEqual(
      suiteInvocations[0].args.slice(1),
      shard.filter(item => item.kind === 'suite').map(item => item.file)
    );
    assert.equal(
      invocations.length,
      1 + shard.filter(item => item.kind !== 'suite').length,
      'parts and commands are the only other processes'
    );
  }
});

test('at most two invocations run at once', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wiring-cap-'));
  try {
    const log = join(dir, 'events.log');
    const fixture = join(dir, 'probe.mjs');
    writeFileSync(
      fixture,
      "import { appendFileSync } from 'node:fs';\n" +
        'appendFileSync(process.argv[2], `S ${Date.now()}\\n`);\n' +
        'setTimeout(() => appendFileSync(process.argv[2], `E ${Date.now()}\\n`), 250);\n'
    );
    const items = Array.from({ length: 4 }, (_value, index) => ({
      kind: 'command',
      id: `probe-${index}`,
      command: `${process.execPath} ${fixture} ${log}`,
      seconds: 1,
      order: index,
    }));
    assert.equal(await runShardItems(items), 0);
    const events = readFileSync(log, 'utf8')
      .trim()
      .split('\n')
      .map(line => {
        const [kind, at] = line.split(' ');
        return { kind, at: Number(at) };
      })
      .sort((a, b) => a.at - b.at || (a.kind === 'E' ? -1 : 1));
    let running = 0;
    let peak = 0;
    for (const event of events) {
      running += event.kind === 'S' ? 1 : -1;
      peak = Math.max(peak, running);
    }
    assert.equal(peak, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the leg names follow the shard count', () => {
  assert.deepEqual(wiringLegNames(), [
    'ci-wiring (1/4)',
    'ci-wiring (2/4)',
    'ci-wiring (3/4)',
    'ci-wiring (4/4)',
  ]);
  assert.deepEqual(wiringLegNames(2), ['ci-wiring (1/2)', 'ci-wiring (2/2)']);
});

test('the CLI prints exactly its shard share', () => {
  const result = spawnSync(
    process.execPath,
    ['scripts/ci-wiring-suites.mjs', '--shard', '2/3', '--print'],
    { encoding: 'utf8', cwd: repoRoot }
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
