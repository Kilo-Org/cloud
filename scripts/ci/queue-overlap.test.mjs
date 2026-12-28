import assert from 'node:assert/strict';
import test from 'node:test';

import { evaluateQueueOverlap } from './queue-overlap.mjs';

const workspace = (dir, dependencies = {}) => ({
  name: dir.split('/')[1],
  dir,
  manifest: { dependencies, scripts: { test: 'vitest run' } },
});
const graph = {
  items: [
    workspace('packages/db'),
    workspace('apps/web', { db: 'workspace:*' }),
    workspace('services/leaf'),
    workspace('services/other'),
  ],
  references: [],
  targetClosures: {},
};
const sha = n => n.toString(16).padStart(40, '0');
const fork = sha(1);
const base = sha(2);
const queue = n => sha(n + 2);
const pr = n => sha(n + 20);
const ref = n => `refs/heads/gh-readonly-queue/main/pr-${n}-${queue(n - 1)}`;
const record = (path, status = 'M', blob = 42) =>
  `:100644 100644 ${sha(41)} ${sha(blob)} ${status}\0${path}\0`;
const leaf = record('services/leaf/src/a.ts');
const other = record('services/other/src/b.ts');
const web = record('apps/web/src/a.ts');
const db = record('packages/db/src/b.ts');
const many = Array.from({ length: 300 }, (_, i) => record(`services/other/${i}.ts`)).join('');

async function evaluate({
  entries = [leaf],
  drift = other,
  env,
  group,
  pull,
  headDiff,
  response,
  history,
  parents,
  remote,
  fetched,
  mergeBase,
  gitError,
  late = false,
} = {}) {
  const count = entries.length;
  const calls = [];
  let time = 0;
  let current = 0;
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    current = calls.length;
    if (response) return response();
    return Response.json({
      number: current,
      state: 'open',
      base: { ref: 'main' },
      head: { sha: pr(current), repo: { full_name: 'Kilo-Org/cloud' } },
      ...pull,
    });
  };
  const git = (args, timeout) => {
    if (gitError === args[0]) throw Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' });
    assert.ok(timeout > 0 && timeout <= 60_000);
    if (args[0] === 'log' && args.includes('--reverse')) {
      assert.equal(args.at(-1), `${base}..${queue(count)}`);
      return (
        history ??
        entries.map((_, i) => `${queue(i + 1)}\t${queue(i)}\tentry (#${i + 1})`).join('\n')
      );
    }
    if (args[0] === 'ls-remote')
      return (
        remote ??
        entries
          .slice(1)
          .map((_, i) => `${queue(i + 1)}\t${ref(i + 1)}`)
          .join('\n')
      );
    if (args[0] === 'fetch') {
      assert.deepEqual(args.slice(-2), [`refs/pull/${current}/head`, base]);
      assert.ok(args.some(arg => arg.startsWith('--depth=')));
      return '';
    }
    if (args[0] === 'rev-parse') return fetched ?? pr(current);
    if (args[0] === 'merge-base') {
      assert.deepEqual(args.slice(-2), [base, pr(current)]);
      return mergeBase ?? fork;
    }
    if (args[0] === 'rev-list') {
      assert.equal(args.at(-1), `${fork}..${queue(current - 1)}`);
      return (
        parents ??
        [
          ...entries
            .slice(0, current - 1)
            .map((_, i) => `${queue(i + 1)} ${queue(i)}`)
            .reverse(),
          `${base} ${fork}`,
        ].join('\n')
      );
    }
    assert.ok(args.includes('--no-renames') && args.includes('-z'));
    if (args[0] === 'log') {
      assert.equal(args.at(-1), `${fork}..${queue(current - 1)}`);
      return drift + entries.slice(0, current - 1).join('');
    }
    assert.equal(args[0], 'diff');
    if (args.at(-2) === fork) {
      assert.equal(args.at(-1), pr(current));
      if (late) time = 120_000;
      return headDiff ?? entries[current - 1];
    }
    assert.deepEqual(args.slice(-2), [queue(current), queue(current + 1)]);
    return entries[current];
  };
  const result = await evaluateQueueOverlap(
    {
      CI_FAST_GATE: 'enforce',
      CI_DEPLOY_GATE: 'enforce',
      GH_TOKEN: 'fixture',
      GITHUB_EVENT_NAME: 'merge_group',
      GITHUB_REPOSITORY: 'Kilo-Org/cloud',
      GITHUB_SHA: queue(count),
      BASE_SHA: base,
      ...env,
    },
    {
      graph,
      git,
      fetchImpl,
      now: () => time,
      group: {
        base_ref: 'refs/heads/main',
        base_sha: queue(count - 1),
        head_ref: ref(count),
        head_sha: queue(count),
        ...group,
      },
    }
  );
  return { ...result, calls };
}

test('disjoint entries use exactly one non-redirecting Pulls read per entry', async () => {
  for (const mode of ['enforce', 'packed']) {
    const result = await evaluate({ env: { CI_FAST_GATE: mode }, entries: [leaf, web] });
    assert.equal(result.decision, 'disjoint');
    assert.deepEqual(
      result.calls.map(call => call.url),
      [1, 2].map(n => `https://api.github.com/repos/Kilo-Org/cloud/pulls/${n}`)
    );
    for (const { init } of result.calls) {
      assert.equal(init.redirect, 'error');
      assert.equal(init.headers.Authorization, 'Bearer fixture');
      assert.ok(init.signal instanceof AbortSignal);
    }
  }
});

for (const [label, options, reason] of [
  [
    'fork',
    { pull: { head: { sha: pr(1), repo: { full_name: 'fork/cloud' } } } },
    'unverified-pull',
  ],
  ['alternate base', { pull: { base: { ref: 'stacked' } } }, 'unverified-pull'],
  ['closed', { pull: { state: 'closed' } }, 'unverified-pull'],
  ['wrong pull', { pull: { number: 2 } }, 'unverified-pull'],
  ['new head after API read', { fetched: pr(2) }, 'head-changed'],
  ['other files', { headDiff: web }, 'head-diff-mismatch'],
  [
    'same path, changed blob',
    { headDiff: record('services/leaf/src/a.ts', 'M', 91) },
    'head-diff-mismatch',
  ],
  ['ambiguous fork', { mergeBase: `${fork}\n${base}` }, 'ambiguous-fork'],
  ['non-linear queue', { history: `${queue(1)}\t${base} ${pr(1)}\tentry (#1)` }, 'queue-topology'],
  ['wrong head ref', { group: { head_ref: ref(2) } }, 'queue-topology'],
  ['earlier ref absent', { entries: [leaf, web], remote: '' }, 'queue-topology'],
  ['wrong group parent', { group: { base_sha: fork } }, 'queue-topology'],
  ['too many entries', { entries: Array(11).fill(leaf) }, 'queue-topology'],
  ['non-linear drift', { parents: `${base} ${fork} ${pr(1)}` }, 'drift-range'],
  ['truncated drift', { parents: `${base} ${pr(1)}` }, 'drift-range'],
  [
    'too many commits',
    {
      parents: Array.from(
        { length: 251 },
        (_, i) => `${i ? sha(1000 + i) : base} ${i === 250 ? fork : sha(1001 + i)}`
      ).join('\n'),
    },
    'drift-range',
  ],
  ['entry limit', { entries: [many] }, 'entry-range'],
  ['drift limit', { drift: many }, 'drift-range'],
  ['unknown status', { drift: record('services/other/a.ts', 'T') }, 'drift-range'],
  ['API failure', { response: () => new Response(null, { status: 503 }) }, 'unverified-pull'],
  ['invalid response', { response: () => new Response('{') }, 'lookup-failed'],
  ['git timeout', { gitError: 'fetch' }, 'lookup-failed'],
  ['late final result', { late: true }, 'deadline'],
]) {
  test(`unknown: ${label}`, async () => {
    const result = await evaluate(options);
    assert.equal(result.decision, 'unknown');
    assert.equal(result.reason, reason);
  });
}

test('cancel a streamed Pulls response over the byte limit', async () => {
  let cancelled = false;
  const response = () =>
    new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(1024 * 1024));
          controller.enqueue(new Uint8Array(1));
        },
        cancel() {
          cancelled = true;
        },
      })
    );
  assert.equal((await evaluate({ response })).decision, 'unknown');
  assert.ok(cancelled);
});

test('wrong case or missing deploy enforcement never performs a lookup', async () => {
  for (const fast of ['enforce', 'packed', 'Enforce', 'PACKED', 'off', undefined]) {
    for (const deploy of [undefined, 'shadow', 'hold', 'ENFORCE', 'enforce ']) {
      const result = await evaluate({ env: { CI_FAST_GATE: fast, CI_DEPLOY_GATE: deploy } });
      assert.equal(result.decision, 'unknown');
      assert.equal(
        result.reason,
        ['enforce', 'packed'].includes(fast) ? 'deploy-gate-not-enforcing' : 'disabled'
      );
      assert.equal(result.calls.length, 0);
    }
  }
});

for (const [label, options, reason] of [
  ['entry deletion', { entries: [record('services/leaf/a.ts', 'D')] }, 'entry-deletion'],
  ['drift deletion', { drift: record('services/other/b.ts', 'D') }, 'drift-deletion'],
  [
    'rename source and destination',
    { drift: record('services/other/b.ts', 'D') + record('services/other/c.ts', 'A') },
    'drift-deletion',
  ],
  [
    'same neutral file',
    { entries: [record('docs/a.md')], drift: record('docs/a.md') },
    'same-file',
  ],
  ['same workspace', { drift: record('services/leaf/src/b.ts') }, 'workspace'],
  ['dependency', { entries: [web], drift: db }, 'workspace'],
  ['reader', { entries: [db], drift: web }, 'workspace'],
  ['A and B overlap before unrelated C', { entries: [db, web, leaf] }, 'workspace'],
  ['unattributed path', { drift: record('unknown-root.d.ts') }, 'unattributed'],
  [
    'reverted input',
    { drift: record('scripts/a.sh') + record('scripts/a.sh', 'M', 41) },
    'drift-global',
  ],
]) {
  test(`overlap: ${label}`, async () => {
    const result = await evaluate(options);
    assert.equal(result.decision, 'overlap');
    assert.equal(result.reason, reason);
  });
}

test('global inputs on either side keep static checks', async () => {
  for (const file of [
    '.gitignore',
    'apps/web/.gitignore',
    'pnpm-lock.yaml',
    'pnpm-workspace.yaml',
    'patches/x.patch',
    '.github/workflows/ci.yml',
    'scripts/ci/queue-overlap.mjs',
    'scripts/affected-workspaces.mjs',
    'scripts/lint-all.sh',
    'package.json',
    'packages/db/package.json',
    'tsconfig.base.json',
    'packages/db/tsconfig.json',
    '.oxlintrc.json',
    'tools/oxlint/plugin.ts',
    'oxlint-plugin-drizzle.js',
    'apps/web/.oxfmtrc.json',
    '.gitattributes',
    '.editorconfig',
    '.prettierignore',
    'config/env/github.yaml',
    '.npmrc',
    '.nvmrc',
    '.pnpmfile.cjs',
    '.pnpmfile.mjs',
  ]) {
    const entry = await evaluate({ entries: [record(file)] });
    assert.equal(entry.decision, 'overlap', file);
    assert.equal(entry.reason, 'entry-global', file);
    assert.equal(entry.calls.length, 0);
    const drift = await evaluate({ drift: record(file) });
    assert.equal(drift.decision, 'overlap', file);
    assert.equal(drift.reason, 'drift-global', file);
  }
});
