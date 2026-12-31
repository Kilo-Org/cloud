import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, posix, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { load } from 'js-yaml';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

// These structural checks sit outside `scripts/ci` on purpose: the native CI
// planner treats every edit under scripts/ci as a policy change that forces a
// full run, including hosted obligations this pull request does not touch.
test('kwf-task loads without the packed executor and keeps installation closures', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kwf-policy-modules-'));
  try {
    const policyScripts = [
      'scripts/affected-workspaces.mjs',
      'scripts/validate.mjs',
      'scripts/ci-wiring-suites.mjs',
      'scripts/ci/cloud-agent-plan.mjs',
      'scripts/ci/full-inventory.mjs',
      'scripts/ci/match-path-filters.mjs',
      'scripts/ci/pack-selected-tests.mjs',
      'scripts/ci/kwf-task.mjs',
    ];
    for (const file of policyScripts) {
      const target = join(dir, file);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, readFileSync(join(repoRoot, file), 'utf8'));
    }
    const script = join(dir, 'scripts/ci/kwf-task.mjs');
    const result = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import { resolveTaskCommand } from ${JSON.stringify(pathToFileURL(script).href)};
const resolved = resolveTaskCommand({
  taskKey: 'ci/workspace-packed-bin',
  suite: 'ci',
  profile: 'normal',
  input: {
    kind: 'workspace-packed-bin',
    bin: null,
    members: [{ name: 'cloudflare-sts', dir: 'services/sts' }],
  },
});
process.stdout.write(JSON.stringify(resolved.steps[0].args));`,
      ],
      { cwd: dir, encoding: 'utf8' }
    );
    assert.equal(result.status, 0, result.stderr);
    const args = JSON.parse(result.stdout);
    assert.ok(args.includes('cloudflare-sts...'));
    assert.ok(args.includes('cloudflare-git-token-service...'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('pr-test-flake-gate path filters cover dependency closure policy modules', () => {
  const workflow = load(
    readFileSync(join(repoRoot, '.github/workflows/pr-test-flake-gate.yml'), 'utf8')
  ) as { on?: { pull_request?: { paths?: string[] } } };
  const paths = workflow.on?.pull_request?.paths;
  assert.ok(Array.isArray(paths) && paths.length > 0, 'flake gate filters pull_request paths');

  // The dependency-closure policy the stress runner consumes must live in a
  // module whose edits trigger this workflow; otherwise policy changes bypass
  // the gate entirely.
  const closureOwnerFiles = [
    'scripts/ci/run-packed-tests.mjs',
    'scripts/ci/pack-selected-tests.mjs',
  ];
  const closurePolicySymbols = ['EXTRA_CLOSURES', 'installFiltersFor'];
  for (const symbol of closurePolicySymbols) {
    const definitionPattern = new RegExp(`^export\\s+(?:const|function)\\s+${symbol}\\b`, 'm');
    const symbolOwners = closureOwnerFiles.filter(file =>
      definitionPattern.test(readFileSync(join(repoRoot, file), 'utf8'))
    );
    assert.ok(
      symbolOwners.length > 0,
      `dependency closure policy symbol ${symbol} is defined in an owned CI module`
    );
    for (const owner of symbolOwners) {
      assert.ok(
        paths.some(pattern => posix.matchesGlob(owner, pattern)),
        `${owner} defining ${symbol} triggers the flake gate`
      );
    }
  }
});
