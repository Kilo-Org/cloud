import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_SUITE_SECONDS,
  MAX_CONCURRENT_INVOCATIONS,
  SUITE_CONCURRENCY,
  WIRING_SHARD_COUNT,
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
import { splitSuiteProblems } from './ci/split-suite-guard.mjs';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));

for (const count of [1, 2, 3, 4, 5, 6, 7, 8, WIRING_SHARD_COUNT]) {
  test(`every suite and extra lands in exactly one of ${count} shards`, () => {
    const shards = wiringShards(count);
    const expected = wiringSuites.flatMap(file => {
      const parts = wiringSuiteParts[file]?.parts;
      if (parts === undefined) return [file];
      return Array.from({ length: parts }, (_value, index) => `${file}#${index + 1}/${parts}`);
    });
    assert.deepEqual(
      shards
        .flat()
        .filter(item => item.kind !== 'command')
        .map(item => item.id)
        .sort(),
      expected.sort(),
      'each suite, and each declared part of a split suite, runs once'
    );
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

for (const [file, { parts: configured, testSeconds = {} }] of Object.entries(wiringSuiteParts)) {
  test(`parts of ${file} select every top-level test exactly once`, () => {
    const source = readSuite(file);
    const names = topLevelTestNames(source);
    assert.deepEqual(splitSuiteProblems(file, source), []);
    for (const name of Object.keys(testSeconds)) {
      assert.ok(names.includes(name), `weighted test no longer exists: ${name}`);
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
    assert.equal(splitSuiteProblems(file, source).length, 1);
  });
}

test('the split-suite guard rejects every name it cannot read', () => {
  const header = "import test from 'node:test';\ntest('a', () => {});\n";
  const problems = body => splitSuiteProblems('split.test.mjs', header + body);
  assert.deepEqual(problems("test('b', async t => {\n  await t.test('c', () => {});\n});"), []);
  assert.equal(problems('test("b", () => {});').length, 1, 'the planner reads single quotes');
  assert.deepEqual(problems('const ok = /a/.test(process.argv[2]);'), []);
  for (const body of [
    "test('b' + suffix, () => {});",
    'test(name, () => {});',
    'test(`b ${name}`, () => {});',
    "test('b\\n', () => {});",
    "test('a', () => {});",
    'test(() => {});',
    "{ test('b', () => {}); }",
    "test.skip('b', () => {});",
    "it('b', () => {});",
    "describe('b', () => {});",
    "test('b', async t => { await t.test(name, () => {}); });",
    "test('b', async t => { await t['test'](name, () => {}); });",
    "test('b', async t => { await t.test('c' + name, () => {}); });",
    "test('b', async t => { await t.test('a', () => {}); });",
    "test('b', async t => { await t.test(checkSomething); });",
    "test('b', async t => { await t.test(() => {}); });",
    "test('b', async t => { const sub = t.test; await sub(name); });",
    "test('b', async ({ test: sub }) => { await sub(name); });",
    "import { test as check } from 'node:test';",
  ]) {
    const [problem, ...others] = problems(body);
    assert.match(problem ?? '', /^split\.test\.mjs:3: /, body);
    assert.deepEqual(others, [], body);
  }
});

function runFixture(source, driver) {
  const dir = mkdtempSync(join(tmpdir(), 'wiring-parts-'));
  try {
    const file = join(dir, 'split.test.mjs');
    const log = join(dir, 'ran.log');
    writeFileSync(file, source);
    writeFileSync(log, '');
    const env = { ...process.env, RAN_LOG: log };
    delete env.NODE_TEST_CONTEXT;
    const result = driver(file, env);
    return { result, ran: readFileSync(log, 'utf8').split('\n').filter(Boolean).sort() };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const fixtureHeader = [
  "import { appendFileSync } from 'node:fs';",
  "import test, { describe, it } from 'node:test';",
  'const ran = name => appendFileSync(process.env.RAN_LOG, `${name}\\n`);',
];

const runAllParts = (source, parts, testSeconds) =>
  runFixture(source, (file, env) => {
    for (const flag of partFlags(source, parts, testSeconds)) {
      const result = spawnSync(process.execPath, ['--test', flag, file], { encoding: 'utf8', env });
      assert.equal(result.status, 0, result.stdout + result.stderr);
    }
  }).ran;

test('the real runner executes every test of a split file in exactly one part', () => {
  const source = [
    ...fixtureHeader,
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
  assert.deepEqual(runAllParts(source, 3), [
    'a',
    'a nested',
    'b',
    'c',
    'inner',
    'looped 1',
    'looped 2',
  ]);
});

test('the guard rejects a computed subtest that the last part would skip', () => {
  const source = [
    ...fixtureHeader,
    "test('exact', () => ran('exact'));",
    "test('parent', async t => {",
    "  for (const name of ['exact']) await t.test(name, () => ran('child'));",
    "  ran('parent');",
    '});',
  ].join('\n');
  assert.deepEqual(runAllParts(source, 2, { exact: 9 }), ['exact', 'parent'], 'the child is lost');
  assert.deepEqual(splitSuiteProblems('split.test.mjs', source), [
    'split.test.mjs:6: the test title must be one string literal',
  ]);
});

test('a part that executes no test fails', () => {
  const moduleUrl = new URL('./ci-wiring-suites.mjs', import.meta.url).href;
  const runPart = title =>
    runFixture(
      [
        ...fixtureHeader,
        `test('alone'${title}, () => ran('alone'));`,
        "test('b', () => ran('b'));",
      ].join('\n'),
      (file, env) => {
        const item = { kind: 'suite-part', id: 'split#1/2', file, part: 0, parts: 2, seconds: 1 };
        const script = `import { runShardItems } from ${JSON.stringify(moduleUrl)};
          process.exit(await runShardItems([${JSON.stringify(item)}]));`;
        return spawnSync(process.execPath, ['--input-type=module', '--eval', script], {
          encoding: 'utf8',
          env,
        });
      }
    );
  const kept = runPart('');
  assert.equal(kept.result.status, 0, kept.result.stderr);
  assert.deepEqual(kept.ran, ['alone']);
  const renamed = runPart(" + ' renamed'");
  assert.equal(renamed.result.status, 1);
  assert.match(renamed.result.stderr, /split#1\/2 executed no tests/);
  assert.deepEqual(renamed.ran, []);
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
    const suiteInvocation = invocations.find(invocation =>
      invocation.args[1]?.startsWith('--test-concurrency=')
    );
    const expectedSuites = shard.filter(item => item.kind === 'suite').map(item => item.file);
    if (expectedSuites.length === 0) {
      assert.equal(suiteInvocation, undefined);
      assert.equal(invocations.length, shard.length, 'only parts and commands run');
      continue;
    }
    assert.ok(suiteInvocation, 'whole suites run in one invocation');
    const [flag, concurrency, ...suites] = suiteInvocation.args;
    assert.deepEqual([flag, concurrency], ['--test', `--test-concurrency=${SUITE_CONCURRENCY}`]);
    assert.deepEqual(suites, expectedSuites);
    assert.equal(
      invocations.length,
      1 + shard.filter(item => item.kind !== 'suite').length,
      'parts and commands are the only other processes'
    );
  }
});

test('at most MAX_CONCURRENT_INVOCATIONS invocations run at once', async () => {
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
    const items = Array.from({ length: MAX_CONCURRENT_INVOCATIONS + 2 }, (_value, index) => ({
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
    assert.equal(peak, MAX_CONCURRENT_INVOCATIONS);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the leg names follow the shard count', () => {
  assert.deepEqual(wiringLegNames(), [
    'ci-wiring (1/12)',
    'ci-wiring (2/12)',
    'ci-wiring (3/12)',
    'ci-wiring (4/12)',
    'ci-wiring (5/12)',
    'ci-wiring (6/12)',
    'ci-wiring (7/12)',
    'ci-wiring (8/12)',
    'ci-wiring (9/12)',
    'ci-wiring (10/12)',
    'ci-wiring (11/12)',
    'ci-wiring (12/12)',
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
