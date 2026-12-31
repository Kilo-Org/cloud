import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  EXTRA_TEST_INPUTS,
  LINT_GROUPS,
  expandWorkspacePattern,
  fullSelection,
  isModuleSpecifier,
  isNeutral,
  lintGroupForWorkspace,
  packageTypecheckGroups,
  packageTypecheckGroupsForRepository,
  parseWorkspacePatterns,
  relativeReferences,
  selectAffected,
  selectGroups,
  workspaceDirectories,
  workspaceDirs,
} from './affected-workspaces.mjs';

test('the --full command line keeps the real base and its validity', () => {
  const script = fileURLToPath(new URL('./affected-workspaces.mjs', import.meta.url));
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const valid = JSON.parse(
    execFileSync(process.execPath, [script, '--full', head], { encoding: 'utf8' })
  );
  assert.equal(valid.full, true);
  assert.equal(valid.base, head);
  assert.equal(valid.base_valid, true);
  assert.deepEqual(valid.reasons, ['explicit-full']);
  const invalid = JSON.parse(
    execFileSync(process.execPath, [script, '--full', '0'.repeat(40)], { encoding: 'utf8' })
  );
  assert.equal(invalid.full, true);
  assert.equal(invalid.base, '0'.repeat(40));
  assert.equal(invalid.base_valid, false);
  const afterBase = JSON.parse(
    execFileSync(process.execPath, [script, head, '--full'], { encoding: 'utf8' })
  );
  assert.equal(afterBase.full, true, '--full is accepted after the base argument');
  assert.equal(afterBase.base, head);
  assert.equal(afterBase.base_valid, true);
  const mutable = JSON.parse(
    execFileSync(process.execPath, [script, '--full', 'HEAD'], { encoding: 'utf8' })
  );
  assert.equal(mutable.base, 'HEAD');
  assert.equal(mutable.base_valid, false, 'a non-SHA revision is never a valid pinned base');
});

test('fullSelection selects every workspace and keeps the real base', () => {
  const result = fullSelection({
    base: 'c'.repeat(40),
    items: [
      { name: 'b-pkg', dir: 'packages/b', manifest: {} },
      { name: 'a-pkg', dir: 'apps/a', manifest: {} },
    ],
  });
  assert.equal(result.base, 'c'.repeat(40));
  assert.equal(result.full, true);
  assert.deepEqual(result.full_checks, ['lint', 'typecheck']);
  assert.deepEqual(result.dirs, ['apps/a', 'packages/b']);
  assert.deepEqual(result.packages, ['a-pkg', 'b-pkg']);
});

const workspace = (name, dir, dependencies = {}, scripts = { test: 'vitest run' }) => ({
  name,
  dir,
  manifest: { dependencies, scripts },
});
const items = [
  workspace('@kilocode/db', 'packages/db'),
  workspace('@kilocode/trpc', 'packages/trpc', { '@kilocode/db': 'workspace:*' }),
  workspace('@kilocode/harness-sdk', 'packages/harness-sdk'),
  workspace('web', 'apps/web', { '@kilocode/db': 'workspace:*' }),
  workspace('kilo-app', 'apps/mobile', {
    '@kilocode/trpc': 'workspace:*',
    '@kilocode/harness-sdk': 'workspace:*',
  }),
  workspace('agent', 'services/agent'),
  workspace('agent-wrapper', 'services/agent/wrapper'),
  workspace('leaf', 'services/leaf'),
];
const references = [
  ['packages/trpc/src/index.ts', 'apps/web/src/routers/root-router'],
  ['apps/web/src/lib/preview.ts', 'services/agent/src/shared/preview'],
  ['services/leaf/vitest.config.ts', 'tools/shared'],
  // The app's oxlint configs load the plugins from tools/oxlint.
  ['apps/mobile/.oxlintrc.json', 'tools/oxlint'],
];
const select = (changedFiles, dependencyDirs = []) =>
  selectAffected({ items, changedFiles, dependencyDirs, references });
const noTests = {
  test_only_dirs: [],
  test_only_packages: [],
  test_only_files: [],
  own_test_only_dirs: [],
  config_test_dirs: [],
};

test('a leaf change selects only the leaf', () => {
  assert.deepEqual(select(['services/leaf/src/index.ts']), {
    full: false,
    reasons: [],
    full_checks: [],
    dirs: ['services/leaf'],
    deploy_dirs: ['services/leaf'],
    packages: ['leaf'],
    ...noTests,
  });
});

test('a canonical EAS targets manifest change selects the mobile app and env-config checks', () => {
  const references = relativeReferences(['apps/mobile', 'packages/env-config']);
  assert.ok(
    references.some(
      ([file, target, asPath]) =>
        file === 'apps/mobile/app.config.ts' && target === 'config/env/targets.yaml' && asPath
    ),
    'apps/mobile/app.config.ts must reference config/env/targets.yaml'
  );
  assert.ok(
    references.some(
      ([file, target, asPath]) =>
        file === 'apps/mobile/vitest.config.ts' && target === 'config/env/targets.yaml' && asPath
    ),
    'apps/mobile/vitest.config.ts must reference config/env/targets.yaml'
  );
  const result = selectAffected({
    items: [
      workspace('kilo-app', 'apps/mobile'),
      workspace('@kilocode/env-config', 'packages/env-config'),
    ],
    changedFiles: ['config/env/targets.yaml'],
    dependencyDirs: [],
    references,
  });
  assert.equal(result.full, false);
  assert.deepEqual(result.packages, ['@kilocode/env-config', 'kilo-app']);
  assert.deepEqual(result.dirs, ['apps/mobile', 'packages/env-config']);
});

test('every EXTRA_TEST_INPUTS test file exists in the repository', () => {
  const root = dirname(dirname(fileURLToPath(import.meta.url)));
  for (const [, , files] of EXTRA_TEST_INPUTS) {
    for (const file of files) assert.ok(existsSync(join(root, file)), file);
  }
  // The environment-build-status scan reads only non-test web sources.
  const [webScan] = EXTRA_TEST_INPUTS.filter(
    ([, reader]) => reader === 'services/cloud-agent-next'
  );
  assert.ok(webScan[0].test('apps/web/src/app/page.tsx'));
  assert.ok(webScan[0].test('apps/web/src/lib/cloud-agent-next/client.ts'));
  assert.ok(!webScan[0].test('apps/web/src/lib/foo.test.ts'));
  assert.ok(!webScan[0].test('apps/web/src/lib/foo.spec.tsx'));
  assert.ok(!webScan[0].test('apps/web/src/components/panel.test.tsx'));
});

test('a web .env change selects ai-gateway, which builds with those files', () => {
  const result = selectAffected({
    items: [...items, workspace('ai-gateway', 'apps/ai-gateway')],
    changedFiles: ['apps/web/.env.test'],
    dependencyDirs: [],
    references: [],
  });
  assert.ok(result.packages.includes('ai-gateway'));
  assert.ok(result.deploy_dirs.includes('apps/ai-gateway'));
});

test('a Worker config change in any workspace selects the STS and UTS repository suites', () => {
  const workers = [
    ...items,
    workspace('cloudflare-sts', 'services/sts'),
    workspace('cloudflare-uts', 'services/uts'),
    workspace('o11y', 'services/o11y'),
  ];
  const run = changedFiles =>
    selectAffected({ items: workers, changedFiles, dependencyDirs: [], references: [] });
  for (const [file, expectedDeploy] of [
    ['services/o11y/wrangler.jsonc', ['services/o11y']],
    ['services/o11y/worker/wrangler.jsonc', ['services/o11y']],
    ['services/o11y/wrangler.test.jsonc', []],
    ['services/leaf/wrangler.json', ['services/leaf']],
    ['services/agent/wrapper/wrangler.toml', ['services/agent', 'services/agent/wrapper']],
  ]) {
    const result = run([file]);
    assert.ok(!result.dirs.includes('services/sts'), file);
    assert.ok(!result.dirs.includes('services/uts'), file);
    assert.ok(result.test_only_dirs.includes('services/sts'), file);
    assert.ok(result.test_only_dirs.includes('services/uts'), file);
    assert.ok(
      result.test_only_files.includes('services/sts/test/repo/worker-configs.test.ts'),
      file
    );
    assert.ok(
      result.test_only_files.includes('services/uts/test/repo/worker-configs.test.ts'),
      file
    );
    assert.deepEqual(result.deploy_dirs, expectedDeploy, file);
  }
  // Direct edits to STS or UTS deploy and run every shard of their own Worker,
  // while the other Worker runs only its repository suite.
  const stsConfig = run(['services/sts/wrangler.jsonc']);
  assert.deepEqual(stsConfig.dirs, ['services/sts']);
  assert.deepEqual(stsConfig.test_only_dirs, ['services/uts']);
  assert.deepEqual(stsConfig.deploy_dirs, ['services/sts']);
  const utsConfig = run(['services/uts/wrangler.jsonc']);
  assert.deepEqual(utsConfig.dirs, ['services/uts']);
  assert.deepEqual(utsConfig.test_only_dirs, ['services/sts']);
  assert.deepEqual(utsConfig.deploy_dirs, ['services/uts']);
  assert.deepEqual(run(['services/sts/policy/o11y.yaml']).deploy_dirs, ['services/sts']);
  assert.deepEqual(run(['services/o11y/src/index.ts']).dirs, ['services/o11y']);
});

test('a change reaches workspace dependents and relative-import readers', () => {
  assert.deepEqual(select(['packages/db/src/schema.ts']).packages, [
    '@kilocode/db',
    '@kilocode/trpc',
    'kilo-app',
    'web',
  ]);
  assert.deepEqual(select(['services/agent/src/shared/preview.ts']).packages, [
    '@kilocode/trpc',
    'agent',
    'kilo-app',
    'web',
  ]);
});

test('a nested workspace change selects the workspace around it', () => {
  assert.deepEqual(select(['services/agent/wrapper/src/main.ts']).packages.slice(0, 2), [
    '@kilocode/trpc',
    'agent',
  ]);
});

test('documentation and unchecked root paths select nothing', () => {
  for (const file of [
    'README.md',
    'services/leaf/README.md',
    'docs/a.ts',
    '.github/workflows/deploy.yml',
  ]) {
    assert.deepEqual(select([file]).dirs, [], file);
  }
});

test('a root path read by a workspace selects its reader', () => {
  const result = select(['tools/shared/setup.ts']);
  assert.deepEqual(result.packages, ['leaf']);
  assert.deepEqual(result.deploy_dirs, ['services/leaf']);
});

test('the shared tool helpers are attributed to the app that runs them', () => {
  // `i18n-leftover` runs the catalog, class and walk checks that read these
  // helpers. Without the `tools/lib` entry in `OWNED` the path selects every
  // workspace instead, which still reports `mobile: true` and runs the suite
  // this attribution exists to scope.
  assert.deepEqual(select(['tools/lib/source-files.mjs']).packages, ['kilo-app']);
  assert.deepEqual(select(['tools/lib/catalogs.mjs']).packages, ['kilo-app']);
});

test('the dev scripts the web typecheck reads select the web workspace', () => {
  // `dev/tsconfig.json` is one of the programs the web typecheck group runs, so a
  // change to the program or to a file it includes selects that group. The shared
  // fixture's readers widen `dirs`, so the attribution itself is checked
  // against the web workspace alone.
  const attributed = file =>
    selectAffected({
      items: [workspace('web', 'apps/web')],
      changedFiles: [file],
      dependencyDirs: [],
      references: [],
    });
  for (const file of ['dev/discord-gateway-cron.ts', 'dev/tsconfig.json']) {
    const selection = attributed(file);
    assert.deepEqual(selection.dirs, ['apps/web'], file);
    assert.deepEqual(
      selectGroups({
        full_checks: selection.full_checks,
        dirs: selection.dirs,
        packages: selection.packages,
      }),
      { typecheck_groups: ['web'], lint_groups: ['web-1', 'web-2'] },
      file
    );
  }
  assert.deepEqual(selectGroups(select(['dev/discord-gateway-cron.ts'])).typecheck_groups, ['web']);
  // No program covers the `dev/` subtrees, a file that is not TypeScript, or a
  // second tsconfig beside the program.
  for (const file of ['dev/local/infra-env.ts', 'dev/grafana/a.json', 'dev/tsconfig.probe.json']) {
    assert.deepEqual(select([file]).dirs, [], file);
  }
});

test('an unattributable or global change selects everything', () => {
  for (const file of [
    'package.json',
    'tsconfig.base.json',
    'unknown/file.ts',
    '.github/workflows/ci.yml',
    'scripts/affected-workspaces.mjs',
    'scripts/changed-dependencies.mjs',
    '.github/actions/ttsc-plugin-cache/action.yml',
    'scripts/ttsc-plugin-key.mjs',
    'scripts/build-key-inputs.mjs',
  ]) {
    const result = select([file]);
    assert.equal(result.full, true, file);
    assert.equal(result.dirs.length, items.length, file);
    assert.deepEqual(result.full_checks, ['lint', 'typecheck'], file);
  }
  assert.equal(select(['<no base revision>']).full, true);
});

test('a single-package build action selects its package and that package readers', () => {
  for (const file of [
    '.github/actions/trpc-declarations/action.yml',
    'scripts/trpc-declaration-key.mjs',
  ]) {
    assert.deepEqual(select([file]), {
      full: false,
      reasons: [],
      full_checks: [],
      dirs: ['apps/mobile', 'packages/trpc'],
      deploy_dirs: ['apps/mobile', 'packages/trpc'],
      packages: ['@kilocode/trpc', 'kilo-app'],
      ...noTests,
    });
  }
  for (const file of [
    '.github/actions/harness-sdk-build/action.yml',
    '.github/actions/harness-sdk-build/step.sh',
    'scripts/harness-sdk-build-key.mjs',
  ]) {
    assert.deepEqual(select([file]).dirs, ['apps/mobile', 'packages/harness-sdk'], file);
  }
  // The trpc rows run only on a full check, so the key change starts no
  // typecheck row; the packages lint group still covers every workspace it lints.
  assert.deepEqual(selectGroups(select(['scripts/trpc-declaration-key.mjs'])), {
    typecheck_groups: [],
    lint_groups: ['packages'],
  });
});

test('an action no table attributes stays global', () => {
  for (const file of [
    '.github/actions/pnpm-store/action.yml',
    '.github/actions/pnpm-store/cleanup/cleanup.cjs',
    '.github/actions/brand-new-action/action.yml',
  ]) {
    assert.equal(select([file]).full, true, file);
  }
  // A global path in the same diff keeps the whole selection full.
  assert.equal(
    select([
      '.github/actions/trpc-declarations/action.yml',
      '.github/actions/pnpm-store/action.yml',
    ]).full,
    true
  );
});

test('a check script change runs only that check everywhere', () => {
  assert.deepEqual(select(['scripts/lint-all.sh']), {
    full: false,
    reasons: [],
    full_checks: ['lint'],
    dirs: [],
    deploy_dirs: [],
    packages: [],
    ...noTests,
  });
  const both = select(['scripts/typecheck-all.sh', 'services/leaf/src/a.ts']);
  assert.deepEqual(both.full_checks, ['typecheck']);
  assert.deepEqual(both.packages, ['leaf']);
});

test('a lint-only input lints every workspace and typechecks none', () => {
  // No typecheck program reads the lint config or its plugins, so such a change
  // must not start a typecheck row, while the lint rows still cover every
  // workspace through full_checks.
  for (const file of [
    '.oxlintrc.json',
    'oxlint-plugin-drizzle.js',
    'tools/oxlint/anti-slop/index.ts',
  ]) {
    const result = select([file]);
    assert.deepEqual(
      result,
      {
        full: false,
        reasons: [],
        full_checks: ['lint'],
        dirs: [],
        deploy_dirs: [],
        packages: [],
        ...noTests,
      },
      file
    );
    assert.deepEqual(
      selectGroups(result),
      {
        typecheck_groups: [],
        lint_groups: ['trpc', 'web-1', 'web-2', 'packages', 'services-1', 'services-2'],
      },
      file
    );
  }
});

test('a lint plugin change is not a workspace change', () => {
  // The app's oxlint configs point at tools/oxlint, and kilo-app CI names that
  // path in its own change detection, so the selection stays lint-only here and
  // does not drag the app's readers into a typecheck.
  const result = select(['tools/oxlint/anti-slop/index.ts']);
  assert.deepEqual(result.dirs, []);
  assert.deepEqual(result.full_checks, ['lint']);
});

test('a formatter config change selects no check', () => {
  // ci.yml's format-check job reads no selection, so the formatter config needs
  // no workspace, typecheck or lint row.
  const result = select(['.oxfmtrc.json']);
  assert.deepEqual(result, {
    full: false,
    reasons: [],
    full_checks: [],
    dirs: [],
    deploy_dirs: [],
    packages: [],
    ...noTests,
  });
  assert.deepEqual(selectGroups(result), { typecheck_groups: [], lint_groups: [] });
});

test('kilo-app-ci.yml change selects only services/sts checks, not every workspace', () => {
  // The mobile workflow runs its own change detection and ci-wiring reads every
  // workflow, while STS repo/worker suites inspect kilo-app-ci.yml directly.
  const result = selectAffected({
    items: [...items, workspace('cloudflare-sts', 'services/sts')],
    changedFiles: ['.github/workflows/kilo-app-ci.yml'],
    dependencyDirs: [],
    references,
  });
  assert.equal(result.full, false);
  assert.deepEqual(result.dirs, ['services/sts']);
  assert.deepEqual(result.deploy_dirs, []);
  assert.deepEqual(result.packages, ['cloudflare-sts']);
  // ci.yml still defines the whole pipeline and stays global.
  assert.equal(select(['.github/workflows/ci.yml']).full, true);
});

const groups = selection => selectGroups({ dirs: [], packages: [], ...selection });

test('a selection that affects the extension leaves both trpc rows out', () => {
  // extension CI typechecks and lints the extension for the same selection, so
  // ci.yml must not pay for a second copy.
  assert.deepEqual(groups({ dirs: ['apps/extension'], packages: ['kilo-extension'] }), {
    typecheck_groups: [],
    lint_groups: [],
  });
  // The same holds when another workspace is affected, including one that
  // reaches the extension through a workspace read: changed-workspaces.sh reads
  // this detector's `dirs`, so extension CI selects the extension there too.
  const reachedFromMobile = {
    dirs: ['apps/extension', 'apps/mobile', 'apps/web', 'packages/trpc'],
    packages: ['@kilocode/trpc', 'kilo-app', 'kilo-extension', 'web'],
  };
  assert.deepEqual(groups(reachedFromMobile), {
    typecheck_groups: ['web'],
    lint_groups: ['web-1', 'web-2', 'packages'],
  });
  assert.deepEqual(
    groups({
      dirs: ['apps/extension', 'packages/trpc'],
      packages: ['@kilocode/trpc', 'kilo-extension'],
    }),
    { typecheck_groups: [], lint_groups: ['packages'] }
  );
});

test('a full check keeps every group, including both trpc rows', () => {
  assert.deepEqual(
    groups({
      full_checks: ['lint', 'typecheck'],
      dirs: ['apps/extension', 'apps/mobile', 'apps/web'],
      packages: ['kilo-app', 'kilo-extension', 'web'],
    }),
    {
      typecheck_groups: [
        'web',
        'storybook',
        'trpc',
        'packages-1',
        'packages-2',
        'packages-3',
        'packages-4',
      ],
      lint_groups: ['trpc', 'web-1', 'web-2', 'packages', 'services-1', 'services-2'],
    }
  );
});

test('a check-script change keeps that check full and leaves the other quiet', () => {
  assert.deepEqual(groups({ full_checks: ['typecheck'] }), {
    typecheck_groups: [
      'web',
      'storybook',
      'trpc',
      'packages-1',
      'packages-2',
      'packages-3',
      'packages-4',
    ],
    lint_groups: [],
  });
  assert.deepEqual(groups({ full_checks: ['lint'] }), {
    typecheck_groups: [],
    lint_groups: ['trpc', 'web-1', 'web-2', 'packages', 'services-1', 'services-2'],
  });
});

test('a partial selection keeps only the groups its workspaces need', () => {
  assert.deepEqual(groups({ packages: ['web'], dirs: ['apps/web'] }), {
    typecheck_groups: ['web'],
    lint_groups: ['web-1', 'web-2'],
  });
  assert.deepEqual(groups({ packages: ['@kilocode/storybook'], dirs: ['apps/storybook'] }), {
    typecheck_groups: ['storybook'],
    lint_groups: ['packages'],
  });
  const repoGroups = packageTypecheckGroupsForRepository();
  const dbGroup = Object.keys(repoGroups).find(group => repoGroups[group].includes('@kilocode/db'));
  assert.deepEqual(groups({ packages: ['@kilocode/db'], dirs: ['packages/db'] }), {
    typecheck_groups: [dbGroup],
    lint_groups: ['packages'],
  });
  // @kilocode/trpc is built by the trpc-declarations producer, and kilo-app
  // typechecks and lints in kilo-app CI: neither selects a typecheck row, and
  // only the trpc package's own sources reach the packages lint group.
  assert.deepEqual(groups({ packages: ['@kilocode/trpc'], dirs: ['packages/trpc'] }), {
    typecheck_groups: [],
    lint_groups: ['packages'],
  });
  assert.deepEqual(groups({ packages: ['kilo-app'], dirs: ['apps/mobile'] }), {
    typecheck_groups: [],
    lint_groups: [],
  });
  assert.deepEqual(groups({ dirs: ['services/leaf'] }), {
    typecheck_groups: [],
    lint_groups: ['services-2'],
  });
  assert.deepEqual(groups({ dirs: ['services/agent'] }), {
    typecheck_groups: [],
    lint_groups: ['services-1'],
  });
  assert.deepEqual(groups({ dirs: ['services/leaf', 'packages/db'] }), {
    typecheck_groups: [],
    lint_groups: ['packages', 'services-2'],
  });
});

test('the lint groups cover every workspace exactly once', () => {
  assert.deepEqual(LINT_GROUPS, ['trpc', 'web-1', 'web-2', 'packages', 'services-1', 'services-2']);
  const dirs = [...items.map(item => item.dir), 'apps/extension', 'apps/storybook'];
  const byGroup = new Map(LINT_GROUPS.map(group => [group, []]));
  for (const dir of dirs) {
    const groups = dir === 'apps/web' ? ['web-1', 'web-2'] : [lintGroupForWorkspace(dir)];
    for (const group of groups) {
      assert.ok(LINT_GROUPS.includes(group), `${dir} belongs to a lint group`);
      byGroup.get(group).push(dir);
    }
  }
  assert.deepEqual(
    [...new Set([...byGroup.values()].flat())].sort(),
    [...dirs].sort(),
    'the groups cover every workspace once with no gap'
  );
  assert.deepEqual(byGroup.get('trpc'), ['apps/mobile', 'apps/extension']);
  assert.deepEqual(byGroup.get('web-1'), ['apps/web']);
  assert.deepEqual(byGroup.get('web-2'), ['apps/web']);
  assert.ok(byGroup.get('packages').every(dir => !dir.startsWith('services/')));
  assert.ok(byGroup.get('services-1').every(dir => dir.startsWith('services/')));
  assert.ok(byGroup.get('services-2').every(dir => dir.startsWith('services/')));
  assert.ok(byGroup.get('services-1').includes('services/agent/wrapper'));
  assert.ok(byGroup.get('services-2').includes('services/leaf'));
  assert.deepEqual(groups({ full_checks: ['lint'] }).lint_groups, LINT_GROUPS);
});

test('the groups mode prints the groups for a selection on standard input', () => {
  const script = fileURLToPath(new URL('./affected-workspaces.mjs', import.meta.url));
  const output = execFileSync(process.execPath, [script, '--groups'], {
    input: JSON.stringify({ dirs: ['apps/extension'], packages: ['kilo-extension'] }),
    encoding: 'utf8',
  });
  assert.deepEqual(JSON.parse(output), { typecheck_groups: [], lint_groups: [] });
  const full = execFileSync(process.execPath, [script, '--groups'], {
    input: JSON.stringify({
      dirs: ['apps/extension'],
      packages: ['kilo-extension'],
      full_checks: ['lint', 'typecheck'],
    }),
    encoding: 'utf8',
  });
  assert.deepEqual(JSON.parse(full), {
    typecheck_groups: [
      'web',
      'storybook',
      'trpc',
      'packages-1',
      'packages-2',
      'packages-3',
      'packages-4',
    ],
    lint_groups: ['trpc', 'web-1', 'web-2', 'packages', 'services-1', 'services-2'],
  });
});

test('workspace patterns support exclusions and fail closed on unsupported syntax', t => {
  const root = mkdtempSync(join(tmpdir(), 'affected-workspaces-patterns-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const dir of ['packages/a', 'packages/b', 'packages/excluded']) {
    mkdirSync(join(root, dir), { recursive: true });
    writeFileSync(join(root, dir, 'package.json'), JSON.stringify({ name: dir }) + '\n');
  }

  const excluded = 'packages:\n  - packages/*\n  - "!packages/excluded"\n';
  writeFileSync(join(root, 'pnpm-workspace.yaml'), excluded);
  assert.deepEqual(parseWorkspacePatterns(excluded), ['packages/*', '!packages/excluded']);
  assert.deepEqual(expandWorkspacePattern(root, 'packages/*').sort(), [
    'packages/a',
    'packages/b',
    'packages/excluded',
  ]);
  assert.deepEqual(workspaceDirectories(root), ['packages/a', 'packages/b']);

  const excludedFirst = 'packages:\n  - "!packages/excluded"\n  - packages/*\n';
  writeFileSync(join(root, 'pnpm-workspace.yaml'), excludedFirst);
  assert.deepEqual(workspaceDirectories(root), ['packages/a', 'packages/b']);

  for (const [name, content] of [
    ['recursive glob', 'packages:\n  - packages/**\n'],
    ['brace expansion', 'packages:\n  - packages/{a,b}\n'],
    ['character class', 'packages:\n  - "packages/[ab]"\n'],
    ['inline list', 'packages: [packages/*]\n'],
  ]) {
    writeFileSync(join(root, 'pnpm-workspace.yaml'), content);
    assert.throws(() => workspaceDirectories(root), /unsupported/, name);
  }
  assert.throws(() => expandWorkspacePattern(root, 'packages/**'), /unsupported/);
  assert.throws(() => parseWorkspacePatterns('packages: [packages/*]\n'), /unsupported/);
});

test('the packages typecheck groups partition sorted package names alternately', () => {
  const partitioned = packageTypecheckGroups([
    'z-package',
    'web',
    'b-package',
    'a-package',
    '@kilocode/trpc',
    'kilo-extension',
    'kilo-app',
    '@kilocode/storybook',
    'c-package',
  ]);
  assert.deepEqual(partitioned, {
    'packages-1': ['a-package'],
    'packages-2': ['b-package'],
    'packages-3': ['c-package'],
    'packages-4': ['z-package'],
  });
});

test('dependency manifest changes select the workspaces whose dependencies changed', () => {
  for (const manifest of ['pnpm-lock.yaml', 'pnpm-workspace.yaml']) {
    assert.deepEqual(select([manifest], ['services/leaf']), {
      full: false,
      reasons: [],
      full_checks: [],
      dirs: ['services/leaf'],
      deploy_dirs: ['services/leaf'],
      packages: ['leaf'],
      ...noTests,
    });
    assert.deepEqual(select([manifest], []).dirs, [], manifest);
    assert.equal(select([manifest], ['*']).full, true, manifest);
    assert.equal(select([manifest], ['.']).full, true, manifest);
  }
  // Either manifest reaches the readers of the workspace it names.
  assert.deepEqual(select(['pnpm-workspace.yaml'], ['packages/trpc']).packages, [
    '@kilocode/trpc',
    'kilo-app',
  ]);
  assert.deepEqual(select(['pnpm-lock.yaml', 'pnpm-workspace.yaml'], ['packages/db']).packages, [
    '@kilocode/db',
    '@kilocode/trpc',
    'kilo-app',
    'web',
  ]);
});

test('a dependency patch selects the workspaces that carry it', () => {
  // scripts/changed-dependencies.mjs reports the importers whose resolved
  // closure holds the patched selector, and the walk below adds their readers.
  assert.deepEqual(select(['patches/router@1.0.0.patch'], ['apps/mobile']), {
    full: false,
    reasons: [],
    full_checks: [],
    dirs: ['apps/mobile'],
    deploy_dirs: ['apps/mobile'],
    packages: ['kilo-app'],
    ...noTests,
  });
  assert.deepEqual(select(['patches/parser@1.0.0.patch'], ['packages/db']).packages, [
    '@kilocode/db',
    '@kilocode/trpc',
    'kilo-app',
    'web',
  ]);
});

test('a patch that no workspace resolves keeps the selection full', () => {
  for (const dependencyDirs of [[], ['*'], ['.']]) {
    const result = select(['patches/root-only@1.0.0.patch'], dependencyDirs);
    assert.equal(result.full, true, dependencyDirs.join() || 'no consumer');
    assert.equal(result.dirs.length, items.length, dependencyDirs.join());
  }
  // A manifest with no attributed workspace is still a narrow selection: only a
  // patch needs a consumer to be attributable.
  assert.equal(select(['pnpm-workspace.yaml'], []).full, false);
});

test('a workspace test that reads a dependency input runs its tests alone', () => {
  // The release-age policy guard test reads the root workspace file as data, so
  // it runs even though the change selects no check for any workspace.
  const read = [['apps/mobile/src/lib/policy.test.ts', 'pnpm-workspace.yaml', true]];
  const result = selectAffected({
    items,
    changedFiles: ['pnpm-workspace.yaml'],
    dependencyDirs: [],
    references: read,
  });
  assert.equal(result.full, false);
  assert.deepEqual(result.dirs, []);
  assert.deepEqual(result.test_only_dirs, ['apps/mobile']);
  assert.deepEqual(result.test_only_packages, ['kilo-app']);
  assert.deepEqual(selectGroups(result), { typecheck_groups: [], lint_groups: [] });
});

test('documents and neutral root locations are the shared neutral set', () => {
  for (const file of [
    'README.md',
    'packages/db/README.md',
    'packages/db/AGENTS.md',
    'docs/a.ts',
    'dev/a.ts',
    '.github/workflows/deploy.yml',
    'scripts/affected-workspaces.mjs',
    '.oxfmtrc.json',
  ]) {
    assert.equal(isNeutral(file), true, file);
  }
  for (const file of [
    'packages/db/src/schema.ts',
    'apps/mobile/src/app/index.tsx',
    'pnpm-workspace.yaml',
    'package.json',
    // A lint input is not neutral: it selects the lint check through
    // CHECK_INPUTS.
    '.oxlintrc.json',
  ]) {
    assert.equal(isNeutral(file), false, file);
  }
});

test('a file inside a workspace selects it, including a test file', () => {
  // The test matrix runs a workspace when any of its files changed, so a test
  // file inside a workspace must select that workspace and must not be neutral.
  for (const [file, dir] of [
    ['packages/db/src/schema.test.ts', 'packages/db'],
    ['apps/web/src/__tests__/usage-partitions.test.ts', 'apps/web'],
    ['services/agent/wrapper/src/main.spec.ts', 'services/agent/wrapper'],
  ]) {
    assert.equal(isNeutral(file), false, file);
    const result = select([file]);
    assert.equal(result.full, false, file);
    // A test file cannot change the types its workspace exports, so the
    // workspace keeps its own checks and selects no reader.
    assert.deepEqual(result.dirs, [dir], file);
    assert.deepEqual(result.test_only_dirs, [], file);
    // Nothing but its own test files changed, so a build consumer can skip it.
    assert.deepEqual(result.own_test_only_dirs, [dir], file);
  }
});

test('a test-only change keeps the full selection for a workspace without tests', () => {
  // No `test` script means no test matrix row: another workspace's runner may be
  // the only one that runs these files, so the readers stay selected.
  const runnerless = [
    workspace('host', 'services/host'),
    workspace('host-part', 'services/host/part', {}, {}),
    workspace('consumer', 'services/consumer', { 'host-part': 'workspace:*' }),
  ];
  const result = selectAffected({
    items: runnerless,
    changedFiles: ['services/host/part/src/a.test.ts'],
    dependencyDirs: [],
    references: [],
  });
  assert.deepEqual(result.packages, ['consumer', 'host', 'host-part']);
  // A workspace without a test script keeps the fan-out, so it is not a
  // skip-able test-only workspace either.
  assert.deepEqual(result.own_test_only_dirs, []);
});

test('a test file beside a source file in the same workspace keeps the fan-out', () => {
  // One non-test file in the workspace is enough: its exports can change, so the
  // readers stay selected.
  assert.deepEqual(
    select(['packages/db/src/schema.test.ts', 'packages/db/src/schema.ts']).packages,
    ['@kilocode/db', '@kilocode/trpc', 'kilo-app', 'web']
  );
});

test('a test-only workspace that reads a changed workspace still selects its readers', () => {
  // The workspace entered the selection through its test file and also reads a
  // changed workspace, so its own sources carry that change to its readers.
  const chain = [
    workspace('a', 'packages/a'),
    workspace('b', 'packages/b', { a: 'workspace:*' }),
    workspace('c', 'packages/c', { b: 'workspace:*' }),
  ];
  const result = selectAffected({
    items: chain,
    changedFiles: ['packages/a/src/a.ts', 'packages/b/src/b.test.ts'],
    dependencyDirs: [],
    references: [],
  });
  assert.deepEqual(result.packages, ['a', 'b', 'c']);
  // `b` entered the selection through its test file but reads a changed
  // workspace, so its build is not test-only.
  assert.deepEqual(result.own_test_only_dirs, []);
});

test('a test-only change does not run a reader test that reads other files', () => {
  const references = [['services/leaf/src/copy.test.ts', 'apps/mobile/src/i18n/en.json', true]];
  const testOnly = selectAffected({
    items: dataItems,
    changedFiles: ['apps/mobile/src/app/index.test.tsx'],
    dependencyDirs: [],
    references,
  });
  assert.deepEqual(testOnly.dirs, ['apps/mobile']);
  assert.deepEqual(testOnly.test_only_dirs, []);
  assert.deepEqual(testOnly.own_test_only_dirs, ['apps/mobile']);
  // A source change outside the read target scopes the same way: the data
  // the test reads (`en.json`) did not change.
  const source = selectAffected({
    items: dataItems,
    changedFiles: ['apps/mobile/src/app/index.tsx'],
    dependencyDirs: [],
    references,
  });
  assert.deepEqual(source.test_only_dirs, []);
});

test('a test-only change runs a reader test that reads the changed file', () => {
  const changed = 'apps/mobile/src/__tests__/fixtures.json';
  const result = selectAffected({
    items: dataItems,
    changedFiles: [changed],
    dependencyDirs: [],
    references: [['services/leaf/src/copy.test.ts', changed, true]],
  });
  assert.deepEqual(result.dirs, ['apps/mobile']);
  assert.deepEqual(result.test_only_dirs, ['services/leaf']);
  assert.deepEqual(result.test_only_files, ['services/leaf/src/copy.test.ts']);
});

test('the neutral filter keeps every path a check reads', () => {
  // The paths the test matrix still sees after the detector drops the neutral
  // ones.
  const input = [
    'README.md',
    'packages/db/README.md',
    'packages/db/src/schema.ts',
    'apps/web/.env.test',
    'services/leaf/src/index.ts',
  ];
  assert.deepEqual(
    input.filter(file => !isNeutral(file)),
    ['packages/db/src/schema.ts', 'apps/web/.env.test', 'services/leaf/src/index.ts']
  );
});

// leaf-reader depends on leaf, so a full edge into leaf reaches it too.
const dataItems = [
  ...items,
  workspace('leaf-reader', 'services/leaf-reader', { leaf: 'workspace:*' }),
];
const selectData = (changedFiles, references) =>
  selectAffected({ items: dataItems, changedFiles, dependencyDirs: [], references });

test('a test that reads another workspace as data runs only its tests', () => {
  const references = [
    ['services/leaf/src/slash-commands.test.ts', 'apps/mobile/src/i18n/en.json', true],
  ];
  // A change to the exact data file runs only the reading test.
  assert.deepEqual(selectData(['apps/mobile/src/i18n/en.json'], references), {
    full: false,
    reasons: [],
    full_checks: [],
    dirs: ['apps/mobile'],
    deploy_dirs: ['apps/mobile'],
    packages: ['kilo-app'],
    test_only_dirs: ['services/leaf'],
    test_only_packages: ['leaf'],
    test_only_files: ['services/leaf/src/slash-commands.test.ts'],
    // apps/mobile changed a source file, so it is not a test-only workspace.
    own_test_only_dirs: [],
    config_test_dirs: [],
  });
  // A change elsewhere in the read workspace leaves the data unchanged, so
  // the reading test does not run.
  assert.deepEqual(selectData(['apps/mobile/src/app/index.tsx'], references).test_only_dirs, []);
  for (const file of ['services/leaf/src/__tests__/copy.ts', 'services/leaf/src/copy.spec.tsx']) {
    const result = selectData(['apps/mobile/README.md'], [[file, 'apps/mobile/README.md', true]]);
    assert.deepEqual(result.dirs, [], file);
    assert.deepEqual(result.test_only_files, [file]);
  }
});

test('a test data read selects tests only when the read workspace has a changed file', () => {
  const references = [['services/leaf/src/a.test.ts', 'apps/web/src/sandbox.ts', true]];
  const viaDependency = selectData(['packages/db/src/schema.ts'], references);
  assert.ok(viaDependency.packages.includes('web'));
  assert.deepEqual(viaDependency.test_only_dirs, []);
  const nested = selectData(
    ['services/agent/wrapper/src/main.ts'],
    [['services/leaf/src/a.test.ts', 'services/agent', true]]
  );
  assert.deepEqual(nested.test_only_dirs, ['services/leaf']);
});

test('a test that reads a root path as data runs only its tests', () => {
  const result = selectData(
    ['tools/fixtures/a.json'],
    [['services/leaf/src/a.test.ts', 'tools/fixtures', true]]
  );
  assert.equal(result.full, false);
  assert.deepEqual(result.dirs, []);
  assert.deepEqual(result.test_only_dirs, ['services/leaf']);
});

test('test data reads scope by exact file, directory, and code closure', () => {
  const latencyItems = [...dataItems, workspace('latency-ingest', 'services/latency-ingest')];
  const references = [
    ['services/latency-ingest/src/ingest.test.ts', 'apps/mobile/app.config.ts', true],
    [
      'services/latency-ingest/src/latency-ingest-config.test.ts',
      'apps/mobile/.env.local.example',
      true,
    ],
  ];
  const closures = {
    'apps/mobile/app.config.ts': {
      files: ['apps/mobile/app.config.ts', 'apps/mobile/lib/config-base.ts'],
      workspaces: [],
    },
  };
  const run = changedFiles =>
    selectAffected({
      items: latencyItems,
      changedFiles,
      dependencyDirs: [],
      references,
      targetClosures: closures,
    });
  // An unrelated mobile source change selects neither latency-ingest test.
  assert.deepEqual(
    run(['apps/mobile/src/components/detail-screen.tsx']).test_only_dirs,
    [],
    'detail-screen'
  );
  // The exact code target runs only the test that reads it as data.
  const config = run(['apps/mobile/app.config.ts']);
  assert.deepEqual(config.test_only_dirs, ['services/latency-ingest'], 'app.config.ts');
  assert.deepEqual(
    config.test_only_files,
    ['services/latency-ingest/src/ingest.test.ts'],
    'app.config.ts files'
  );
  // A sibling the code target's closure imports still runs that test: a test
  // may execute the target, so closure files stay selected.
  assert.deepEqual(
    run(['apps/mobile/lib/config-base.ts']).test_only_files,
    ['services/latency-ingest/src/ingest.test.ts'],
    'closure sibling'
  );
  // The exact data file runs only the config test.
  const env = run(['apps/mobile/.env.local.example']);
  assert.deepEqual(env.test_only_dirs, ['services/latency-ingest'], '.env.local.example');
  assert.deepEqual(
    env.test_only_files,
    ['services/latency-ingest/src/latency-ingest-config.test.ts'],
    '.env.local.example files'
  );
  // Without a collected closure a code target stays workspace-wide, so a test
  // that executes it through a variable never loses its run.
  const unscoped = selectAffected({
    items: latencyItems,
    changedFiles: ['apps/mobile/src/components/detail-screen.tsx'],
    dependencyDirs: [],
    references,
  });
  assert.deepEqual(unscoped.test_only_files, ['services/latency-ingest/src/ingest.test.ts']);
  // A directory target still runs its reader for any file under the directory,
  // and for a sibling outside it that a module in the directory imports.
  const dirRefs = [['services/leaf/src/a.test.ts', 'apps/mobile/src', true]];
  const dirRun = changedFiles =>
    selectAffected({
      items: dataItems,
      changedFiles,
      dependencyDirs: [],
      references: dirRefs,
      targetClosures: {
        'apps/mobile/src': {
          files: ['apps/mobile/src/index.ts', 'apps/mobile/lib/shared.ts'],
          workspaces: [],
        },
      },
    });
  assert.deepEqual(dirRun(['apps/mobile/src/components/detail-screen.tsx']).test_only_dirs, [
    'services/leaf',
  ]);
  assert.deepEqual(dirRun(['apps/mobile/lib/shared.ts']).test_only_dirs, ['services/leaf']);
  assert.deepEqual(dirRun(['apps/mobile/app.config.ts']).test_only_dirs, []);
  // A directory target with no collected closure stays workspace-wide.
  assert.deepEqual(selectData(['apps/mobile/app.config.ts'], dirRefs).test_only_dirs, [
    'services/leaf',
  ]);
});

test('opaque, directory, extensionless, and nested test reads never narrow unsafely', () => {
  const run = ({ references, changedFiles, closures, deletedFiles }) =>
    selectAffected({
      items: dataItems,
      changedFiles,
      ...(deletedFiles ? { deletedFiles } : {}),
      dependencyDirs: [],
      references,
      ...(closures ? { targetClosures: closures } : {}),
    });
  // Shell and Python targets: the module closure returns only the script
  // itself, so a sourced sibling still runs the reader even with a closure.
  const leaf = 'services/leaf/src/a.test.ts';
  for (const target of ['apps/mobile/scripts/deploy.sh', 'apps/mobile/tools/check.py']) {
    const result = run({
      references: [[leaf, target, true]],
      changedFiles: ['apps/mobile/scripts/sibling.sh'],
      closures: { [target]: { files: [target], workspaces: [] } },
    });
    assert.deepEqual(result.test_only_dirs, ['services/leaf'], target);
  }
  // An extensionless module path resolves through its closure (`mod` ->
  // `mod.ts` plus imports); without a closure it stays workspace-wide.
  const modRefs = [[leaf, 'apps/mobile/src/lib/mod', true]];
  const modClosures = {
    'apps/mobile/src/lib/mod': {
      files: ['apps/mobile/src/lib/mod.ts', 'apps/mobile/src/lib/helper.ts'],
      workspaces: [],
    },
  };
  assert.deepEqual(
    run({
      references: modRefs,
      changedFiles: ['apps/mobile/src/lib/helper.ts'],
      closures: modClosures,
    }).test_only_dirs,
    ['services/leaf']
  );
  assert.deepEqual(
    run({
      references: modRefs,
      changedFiles: ['apps/mobile/src/other.ts'],
      closures: modClosures,
    }).test_only_dirs,
    []
  );
  assert.deepEqual(
    run({ references: modRefs, changedFiles: ['apps/mobile/src/other.ts'] }).test_only_dirs,
    ['services/leaf']
  );
  // A nested workspace in the closure's workspaces still runs the reader,
  // and a deletion in the target's owning workspace fails closed even when
  // the changed file belongs to the nested workspace.
  const nestedRefs = [[leaf, 'services/agent/src/mod.ts', true]];
  assert.deepEqual(
    run({
      references: nestedRefs,
      changedFiles: ['services/agent/wrapper/src/main.ts'],
      closures: {
        'services/agent/src/mod.ts': {
          files: ['services/agent/src/mod.ts'],
          workspaces: ['services/agent/wrapper'],
        },
      },
    }).test_only_dirs,
    ['services/leaf']
  );
  assert.deepEqual(
    run({
      references: nestedRefs,
      changedFiles: ['services/agent/wrapper/src/main.ts'],
      closures: {
        'services/agent/src/mod.ts': { files: ['services/agent/src/mod.ts'], workspaces: [] },
      },
      deletedFiles: ['services/agent/src/gone.ts'],
    }).test_only_dirs,
    ['services/leaf']
  );
  assert.deepEqual(
    run({
      references: nestedRefs,
      changedFiles: ['services/agent/src/unrelated.ts'],
      closures: {
        'services/agent/src/mod.ts': {
          files: ['services/agent/src/mod.ts'],
          workspaces: ['services/agent/wrapper'],
        },
      },
    }).test_only_dirs,
    []
  );
});

test('a module import or a non-test path read stays a full edge', () => {
  for (const reference of [
    ['services/leaf/src/a.test.ts', 'apps/mobile/src/lib/sentinel', false],
    ['services/leaf/vitest.config.ts', 'apps/mobile/src', true],
    ['services/leaf/src/copy.ts', 'apps/mobile/src/i18n/en.json', true],
  ]) {
    const result = selectData(['apps/mobile/src/app/index.tsx'], [reference]);
    assert.deepEqual(result.packages, ['kilo-app', 'leaf', 'leaf-reader'], reference[0]);
    assert.deepEqual(result.test_only_dirs, [], reference[0]);
  }
});

test('module specifiers are told apart from paths read as data', () => {
  const at = (text, literal = "'../x'") => isModuleSpecifier(text, text.indexOf(literal));
  for (const text of [
    "import { a } from '../x';",
    "export * from '../x';",
    "import '../x';",
    "import /* comment */ '../x';",
    "import /* first */ /* second */ '../x';",
    "import /* multi\nline */ '../x';",
    "import // comment\n '../x';",
    "import /* block */ // line\n /* block */ '../x';",
    "import { a } from /* comment */ '../x';",
    "export * from // comment\n '../x';",
    "const url = 'https://example.test'; import /* comment */ '../x';",
    "const a = import /* callee */ (/* argument */ '../x');",
    "vi.mock /* callee */ (// argument\n '../x');",
    "const a = vi.importActual /* callee */ <typeof A> /* type */ (/* argument */ '../x');",
    "const a = await import('../x');",
    "type A = typeof import('../x');",
    "const a = require('../x');",
    "vi.mock('../x', () => ({}));",
    "jest.doMock(\n  '../x'\n);",
    "const a = await vi.importActual<typeof A>('../x');",
    "const a = jest.requireActual<{\n  run(): Promise<void>;\n  map: () => Map<string, number>;\n}>('../x');",
  ]) {
    assert.equal(at(text), true, text);
  }
  for (const text of [
    "const a = new URL('../x', import.meta.url);",
    "const a = fileURLToPath(\n  new URL('../x', import.meta.url)\n);",
    "const a = join(__dirname, '../x');",
    "readFileSync('../x');",
    "it.each(['../x'])('reads %s', () => {});",
    "const a = '../x';",
    "readFileSync(/* comment */ '../x');",
    "const a = /* import */ '../x';",
    "const a = // import\n '../x';",
  ]) {
    assert.equal(at(text), false, text);
  }
});

test('commented imports keep the reader and its dependents fully affected', () => {
  for (const text of [
    "import /* comment */ '../x';",
    "import // comment\n '../x';",
    "vi.mock /* callee */ (/* argument */ '../x');",
  ]) {
    const result = selectData(
      ['apps/mobile/src/app/index.tsx'],
      [
        [
          'services/leaf/src/a.test.ts',
          'apps/mobile/src/lib/sentinel',
          !isModuleSpecifier(text, text.indexOf("'../x'")),
        ],
      ]
    );
    assert.deepEqual(result.packages, ['kilo-app', 'leaf', 'leaf-reader'], text);
    assert.deepEqual(result.test_only_dirs, [], text);
  }
});

test('deploy_dirs excludes test-file imports and test-only changes while keeping runtime imports', () => {
  const repoItems = [
    workspace('@kilocode/web-shared', 'packages/web-shared'),
    workspace('@kilocode/worker-utils', 'packages/worker-utils'),
    workspace('cloudflare-uts', 'services/uts'),
    workspace('kilo-mcp', 'services/kilo-mcp'),
  ];
  const repoRefs = [
    [
      'services/uts/test/runtime/bot-token.test.ts',
      'packages/web-shared/src/lib/ai-gateway/handlers/gateway-uts-access',
      false,
    ],
    ['services/kilo-mcp/src/auth.ts', 'packages/worker-utils/src/cloud-agent-authority', false],
    ['services/uts/test/runtime/root-import.test.ts', 'tools/fixtures', false],
  ];
  const run = changedFiles =>
    selectAffected({ items: repoItems, changedFiles, dependencyDirs: [], references: repoRefs });

  // A test-only cross-workspace module import keeps CI checks on services/uts,
  // but does not select services/uts for deployment.
  const webShared = run(['packages/web-shared/src/lib/ai-gateway/openai-chatgpt/routing.ts']);
  assert.deepEqual(webShared.dirs, ['packages/web-shared', 'services/uts']);
  assert.deepEqual(webShared.deploy_dirs, ['packages/web-shared']);

  // A non-test relative module import keeps the reader in both dirs and deploy_dirs.
  const workerUtils = run(['packages/worker-utils/src/cloud-agent-authority.ts']);
  assert.deepEqual(workerUtils.dirs, ['packages/worker-utils', 'services/kilo-mcp']);
  assert.deepEqual(workerUtils.deploy_dirs, ['packages/worker-utils', 'services/kilo-mcp']);

  // A test-only edit inside a workspace stays out of deploy_dirs.
  const testOnly = run(['services/uts/test/runtime/bot-token.test.ts']);
  assert.deepEqual(testOnly.dirs, ['services/uts']);
  assert.deepEqual(testOnly.own_test_only_dirs, ['services/uts']);
  assert.deepEqual(testOnly.deploy_dirs, []);

  // A test-file module import of a root path selects CI checks, not deploy_dirs.
  const rootImport = run(['tools/fixtures/config.ts']);
  assert.deepEqual(rootImport.dirs, ['services/uts']);
  assert.deepEqual(rootImport.deploy_dirs, []);

  // A global input widens deploy_dirs alongside dirs.
  const globalChange = run(['package.json']);
  assert.equal(globalChange.full, true);
  assert.deepEqual(globalChange.deploy_dirs, globalChange.dirs);
});

const closure = (files, workspaces = []) => ({ files, workspaces });
const graphItems = [
  workspace('@kilocode/db', 'packages/db'),
  workspace('@kilocode/worker-utils', 'packages/worker-utils'),
  workspace('@kilocode/trpc', 'packages/trpc', { '@kilocode/db': 'workspace:*' }),
  workspace('web', 'apps/web', { '@kilocode/db': 'workspace:*' }),
  workspace('cloud-agent-next', 'services/cloud-agent-next', {
    '@kilocode/worker-utils': 'workspace:*',
  }),
  workspace('sandbox-egress', 'services/sandbox-egress', {
    '@kilocode/worker-utils': 'workspace:*',
  }),
  workspace('cloudflare-sts', 'services/sts'),
  workspace('cloudflare-uts', 'services/uts'),
  workspace('kilo-chat', 'services/kilo-chat', { 'cloudflare-sts': 'workspace:*' }),
  workspace('session-sync', 'services/session-sync', { 'cloudflare-sts': 'workspace:*' }),
];
const graphReferences = [
  ['apps/web/tsconfig.json', 'services/cloud-agent-next/src/shared', true],
  ['packages/trpc/tsconfig.json', 'services/cloud-agent-next/src/shared', true],
  ['packages/trpc/src/index.ts', 'apps/web/src/routers/root-router', false],
  [
    'services/cloud-agent-next/deploy/aws/ec2-image/build-bundle.mjs',
    'services/sandbox-egress/src/stack-proxy',
    true,
  ],
  [
    'services/cloud-agent-next/deploy/aws/ec2-image/build-bundle.mjs',
    'services/sandbox-egress/src/proxy-claim',
    true,
  ],
  [
    'services/cloud-agent-next/deploy/aws/ec2-image/build-bundle.mjs',
    'services/sandbox-egress/src/proxy-updater',
    true,
  ],
  ['services/sts/test/worker/policy.test.ts', 'apps/web/src/production-secret-names', false],
  ['services/sts/test/worker/uts-policy.test.ts', 'services/uts/src/secret-names', false],
  [
    'services/uts/test/repo/worker-configs.test.ts',
    'apps/web/src/lib/auth/webauthn-related-origins',
    false,
  ],
  ['services/cloud-agent-next/vitest.config.ts', 'apps/web/src/lib/bounded-service-fetch', true],
  [
    'services/cloud-agent-next/src/telemetry/report-consumer.glanceable.test.ts',
    'apps/web/src/lib/active-sessions-list',
    false,
  ],
];
const graphClosures = {
  'services/cloud-agent-next/src/shared': closure(
    ['services/cloud-agent-next/src/shared/protocol.ts'],
    ['packages/worker-utils']
  ),
  'apps/web/src/routers/root-router': closure(
    ['apps/web/src/routers/root-router.ts'],
    ['packages/db']
  ),
  'services/sandbox-egress/src/stack-proxy': closure([
    'services/sandbox-egress/src/stack-proxy.ts',
    'services/sandbox-egress/src/http-message.ts',
  ]),
  'services/sandbox-egress/src/proxy-claim': closure([
    'services/sandbox-egress/src/proxy-claim.ts',
    'services/sandbox-egress/src/http-message.ts',
  ]),
  'services/sandbox-egress/src/proxy-updater': closure([
    'services/sandbox-egress/src/proxy-updater.ts',
    'services/sandbox-egress/src/http-message.ts',
  ]),
  'apps/web/src/production-secret-names': closure(['apps/web/src/production-secret-names.ts']),
  'services/uts/src/secret-names': closure(['services/uts/src/secret-names.ts']),
  'apps/web/src/lib/auth/webauthn-related-origins': closure([
    'apps/web/src/lib/auth/webauthn-related-origins.ts',
  ]),
  'apps/web/src/lib/bounded-service-fetch': closure(
    ['apps/web/src/lib/bounded-service-fetch.ts'],
    ['packages/web-shared']
  ),
  'apps/web/src/lib/active-sessions-list': closure(
    [
      'apps/web/src/lib/active-sessions-list.ts',
      'apps/web/src/lib/active-sessions-read-error.ts',
      'apps/web/src/lib/bounded-service-fetch.ts',
      'apps/web/src/lib/session-associated-pr.ts',
      'apps/web/src/lib/session-ingest-web-request.ts',
      'apps/web/src/lib/auth/kilo-token-signing.ts',
      'apps/web/src/lib/cloud-agent/session-sync-summaries.ts',
      'apps/web/src/lib/cloud-agent/hosted-session-rows.ts',
      'apps/web/src/lib/cloud-agent/worktree-session-manifest.ts',
      'apps/web/src/lib/web-config.server.ts',
    ],
    ['packages/db']
  ),
};
const graphSelect = changedFiles =>
  selectAffected({
    items: graphItems,
    changedFiles,
    dependencyDirs: [],
    references: graphReferences,
    targetClosures: graphClosures,
  });

test('scoped relative references trigger only on their target closure', () => {
  const unrelated = graphSelect(['apps/web/src/lib/unrelated.ts']);
  assert.equal(unrelated.full, false);
  assert.ok(unrelated.dirs.includes('apps/web'));
  assert.ok(!unrelated.dirs.includes('services/sts'));
  assert.ok(!unrelated.dirs.includes('services/uts'));
  assert.ok(!unrelated.dirs.includes('services/kilo-chat'));
  assert.ok(!unrelated.dirs.includes('services/session-sync'));

  const secret = graphSelect(['apps/web/src/production-secret-names.ts']);
  assert.ok(secret.dirs.includes('apps/web'));
  assert.ok(secret.dirs.includes('services/sts'));
  assert.ok(secret.test_only_files.includes('services/sts/test/worker/policy.test.ts'));
  assert.ok(!secret.dirs.includes('services/uts'));
  assert.ok(!secret.dirs.includes('services/kilo-chat'));
  assert.ok(!secret.dirs.includes('services/session-sync'));
  assert.ok(!secret.deploy_dirs.includes('services/sts'));

  const utsSecret = graphSelect(['services/uts/src/secret-names.ts']);
  assert.ok(utsSecret.dirs.includes('services/uts'));
  assert.ok(utsSecret.dirs.includes('services/sts'));
  assert.ok(utsSecret.test_only_files.includes('services/sts/test/worker/uts-policy.test.ts'));
  assert.ok(!utsSecret.dirs.includes('services/kilo-chat'));
  assert.ok(!utsSecret.dirs.includes('services/session-sync'));
  assert.ok(!utsSecret.deploy_dirs.includes('services/sts'));

  const origins = graphSelect(['apps/web/src/lib/auth/webauthn-related-origins.ts']);
  assert.ok(origins.dirs.includes('apps/web'));
  assert.ok(origins.dirs.includes('services/uts'));
  assert.ok(origins.test_only_files.includes('services/uts/test/repo/worker-configs.test.ts'));
  assert.ok(!origins.dirs.includes('services/sts'));
});

test('a sandbox-egress proxy dependency reaches cloud-agent-next alone', () => {
  const result = graphSelect(['services/sandbox-egress/src/http-message.ts']);
  assert.deepEqual(result.dirs, ['services/cloud-agent-next', 'services/sandbox-egress']);
  assert.deepEqual(result.deploy_dirs, ['services/cloud-agent-next', 'services/sandbox-egress']);
  for (const dir of [
    'apps/web',
    'packages/trpc',
    'services/sts',
    'services/uts',
    'services/kilo-chat',
    'services/session-sync',
  ]) {
    assert.ok(!result.dirs.includes(dir), dir);
  }
});

test('a cloud-agent-next shared change reaches web and trpc readers', () => {
  const result = graphSelect(['services/cloud-agent-next/src/shared/protocol.ts']);
  for (const dir of ['apps/web', 'packages/trpc', 'services/cloud-agent-next']) {
    assert.ok(result.dirs.includes(dir), dir);
  }
  assert.deepEqual(result.deploy_dirs, ['apps/web', 'packages/trpc', 'services/cloud-agent-next']);
});

test('an unrelated web edit does not reach cloud-agent-next while its active-session query does', () => {
  const page = graphSelect(['apps/web/src/app/page.tsx']);
  assert.deepEqual(page.dirs, ['apps/web']);
  assert.deepEqual(page.deploy_dirs, ['apps/web']);
  assert.ok(!page.dirs.includes('services/cloud-agent-next'));
  // The environment-build-status suite readdir-scans every apps/web/src
  // source file, so it alone runs for an unrelated web edit.
  assert.deepEqual(page.test_only_files, [
    'services/cloud-agent-next/src/shared/environment-build-status.test.ts',
  ]);

  // The active-sessions query itself reaches cloud-agent-next only through
  // the report-consumer test's own attributed reference: no config alias
  // names it, so no config-level trigger fires for the reader.
  const active = graphSelect(['apps/web/src/lib/active-sessions-list.ts']);
  assert.ok(active.dirs.includes('services/cloud-agent-next'));
  assert.ok(!active.config_test_dirs.includes('services/cloud-agent-next'));
  assert.deepEqual(active.deploy_dirs, ['apps/web']);
  assert.ok(
    active.test_only_files.includes(
      'services/cloud-agent-next/src/telemetry/report-consumer.glanceable.test.ts'
    )
  );
  assert.ok(
    active.test_only_files.includes(
      'services/cloud-agent-next/src/shared/environment-build-status.test.ts'
    )
  );

  // Files the vitest config aliases still trigger the config-level edge: the
  // bounded-service-fetch alias has no reading test file of its own.
  const bounded = graphSelect(['apps/web/src/lib/bounded-service-fetch.ts']);
  assert.ok(bounded.dirs.includes('services/cloud-agent-next'));
  assert.ok(bounded.config_test_dirs.includes('services/cloud-agent-next'));
  assert.ok(!bounded.deploy_dirs.includes('services/cloud-agent-next'));
  assert.ok(
    bounded.test_only_files.includes(
      'services/cloud-agent-next/src/telemetry/report-consumer.glanceable.test.ts'
    )
  );

  // A closure file with no config alias behaves like the query itself.
  const associated = graphSelect(['apps/web/src/lib/session-associated-pr.ts']);
  assert.ok(associated.dirs.includes('services/cloud-agent-next'));
  assert.ok(!associated.config_test_dirs.includes('services/cloud-agent-next'));
  assert.ok(
    associated.test_only_files.includes(
      'services/cloud-agent-next/src/telemetry/report-consumer.glanceable.test.ts'
    )
  );
});

test('a test closure dep file scopes web-shared changes to the reading test', () => {
  const depClosures = {
    ...graphClosures,
    'apps/web/src/lib/bounded-service-fetch': {
      files: ['apps/web/src/lib/bounded-service-fetch.ts'],
      workspaces: ['packages/web-shared'],
      depFiles: ['packages/web-shared/src/lib/service-fetch-timeout.ts'],
      depWorkspaces: [],
    },
    'apps/web/src/lib/active-sessions-list': {
      ...graphClosures['apps/web/src/lib/active-sessions-list'],
      depFiles: ['packages/web-shared/src/lib/service-fetch-timeout.ts'],
      depWorkspaces: [],
    },
  };
  const run = changedFiles =>
    selectAffected({
      items: [...graphItems, workspace('@kilocode/web-shared', 'packages/web-shared')],
      changedFiles,
      dependencyDirs: [],
      references: graphReferences,
      targetClosures: depClosures,
    });

  const unrelated = run(['packages/web-shared/src/lib/organizations/organization-models.ts']);
  assert.ok(!unrelated.dirs.includes('services/cloud-agent-next'));
  assert.ok(!unrelated.packages.includes('cloud-agent-next'));
  assert.ok(!unrelated.test_only_dirs.includes('services/cloud-agent-next'));

  const dep = run(['packages/web-shared/src/lib/service-fetch-timeout.ts']);
  assert.ok(dep.dirs.includes('services/cloud-agent-next'));
  assert.ok(!dep.deploy_dirs.includes('services/cloud-agent-next'));
  assert.ok(
    dep.test_only_files.includes(
      'services/cloud-agent-next/src/telemetry/report-consumer.glanceable.test.ts'
    )
  );
});

test('a mixed web and web-shared diff attributes the transitive dep test', () => {
  // session-ingest-web-request -> service-sender-auth -> sts-deployment: the
  // sts file is a transitive depFile of the active-sessions closure, beside
  // the direct service-fetch-timeout depFile.
  const stsDepFiles = [
    'packages/web-shared/src/lib/service-fetch-timeout.ts',
    'packages/web-shared/src/lib/sts-deployment.ts',
  ];
  const closures = {
    ...graphClosures,
    'apps/web/src/lib/bounded-service-fetch': {
      files: ['apps/web/src/lib/bounded-service-fetch.ts'],
      workspaces: ['packages/web-shared'],
      depFiles: stsDepFiles,
      depWorkspaces: [],
    },
    'apps/web/src/lib/active-sessions-list': {
      ...graphClosures['apps/web/src/lib/active-sessions-list'],
      depFiles: stsDepFiles,
      depWorkspaces: [],
    },
  };
  const run = changedFiles =>
    selectAffected({
      items: [...graphItems, workspace('@kilocode/web-shared', 'packages/web-shared')],
      changedFiles,
      dependencyDirs: [],
      references: graphReferences,
      targetClosures: closures,
    });

  const mixed = run(['apps/web/src/app/page.tsx', 'packages/web-shared/src/lib/sts-deployment.ts']);
  assert.ok(mixed.dirs.includes('services/cloud-agent-next'));
  assert.ok(mixed.config_test_dirs.includes('services/cloud-agent-next'));
  assert.ok(!mixed.deploy_dirs.includes('services/cloud-agent-next'));
  assert.ok(
    mixed.test_only_files.includes(
      'services/cloud-agent-next/src/shared/environment-build-status.test.ts'
    )
  );
  assert.ok(
    mixed.test_only_files.includes(
      'services/cloud-agent-next/src/telemetry/report-consumer.glanceable.test.ts'
    )
  );
});

test('attributed cross-workspace test imports still select their readers', () => {
  // Each case mirrors a production edge an attributed test-only reference
  // carries: the reader must stay in dirs/packages (its check rows run) and
  // name the reading test, with no config-level trigger.
  const cases = [
    {
      label: 'session-ingest reads security-auto-analysis callbacks',
      items: [
        workspace('cloudflare-session-ingest', 'services/session-ingest'),
        workspace('security-auto-analysis', 'services/security-auto-analysis'),
      ],
      readerDir: 'services/session-ingest',
      readerName: 'cloudflare-session-ingest',
      readerTest: 'services/session-ingest/src/callbacks.test.ts',
      providerFile: 'services/security-auto-analysis/src/callbacks.ts',
      providerTarget: 'services/security-auto-analysis/src/callbacks',
    },
    {
      label: 'ai-gateway reads cloud-agent-next model validation',
      items: [
        workspace('ai-gateway', 'apps/ai-gateway'),
        workspace('cloud-agent-next', 'services/cloud-agent-next'),
      ],
      readerDir: 'apps/ai-gateway',
      readerName: 'ai-gateway',
      readerTest: 'apps/ai-gateway/src/model-validation.test.ts',
      providerFile: 'services/cloud-agent-next/src/model-validation.ts',
      providerTarget: 'services/cloud-agent-next/src/model-validation',
    },
    {
      label: 'sts reads web production secret names',
      items: [workspace('cloudflare-sts', 'services/sts'), workspace('web', 'apps/web')],
      readerDir: 'services/sts',
      readerName: 'cloudflare-sts',
      readerTest: 'services/sts/test/worker/policy.test.ts',
      providerFile: 'apps/web/src/production-secret-names.ts',
      providerTarget: 'apps/web/src/production-secret-names',
    },
    {
      label: 'web reads git-token-service index',
      items: [
        workspace('web', 'apps/web'),
        workspace('cloudflare-git-token-service', 'services/git-token-service'),
      ],
      readerDir: 'apps/web',
      readerName: 'web',
      readerTest: 'apps/web/src/git-token.test.ts',
      providerFile: 'services/git-token-service/src/index.ts',
      providerTarget: 'services/git-token-service/src/index',
    },
  ];
  for (const testCase of cases) {
    const { label, items, readerDir, readerName, readerTest, providerFile, providerTarget } =
      testCase;
    const result = selectAffected({
      items,
      changedFiles: [providerFile],
      dependencyDirs: [],
      references: [[readerTest, providerTarget, false]],
      targetClosures: { [providerTarget]: closure([providerFile]) },
    });
    assert.ok(result.dirs.includes(readerDir), label);
    assert.ok(result.packages.includes(readerName), label);
    assert.ok(result.test_only_files.includes(readerTest), label);
    assert.ok(!result.config_test_dirs.includes(readerDir), label);
    assert.ok(!result.deploy_dirs.includes(readerDir), label);
  }
});

test('a dependency workspace manifest or tsconfig change reaches reading tests', () => {
  const closures = {
    ...graphClosures,
    'apps/web/src/lib/bounded-service-fetch': {
      files: ['apps/web/src/lib/bounded-service-fetch.ts'],
      workspaces: ['packages/web-shared'],
      depFiles: ['packages/web-shared/src/lib/service-fetch-timeout.ts'],
      depWorkspaces: [],
    },
    'apps/web/src/lib/active-sessions-list': {
      ...graphClosures['apps/web/src/lib/active-sessions-list'],
      depFiles: ['packages/web-shared/src/lib/service-fetch-timeout.ts'],
      depWorkspaces: [],
    },
  };
  const run = changedFiles =>
    selectAffected({
      items: [...graphItems, workspace('@kilocode/web-shared', 'packages/web-shared')],
      changedFiles,
      dependencyDirs: [],
      references: graphReferences,
      targetClosures: closures,
    });

  for (const file of ['packages/web-shared/package.json', 'packages/web-shared/tsconfig.json']) {
    const result = run([file]);
    assert.ok(result.dirs.includes('services/cloud-agent-next'), file);
    assert.ok(!result.deploy_dirs.includes('services/cloud-agent-next'), file);
    assert.ok(
      result.test_only_files.includes(
        'services/cloud-agent-next/src/telemetry/report-consumer.glanceable.test.ts'
      ),
      file
    );
  }
});

test('a same-workspace test import attributes no test-only files', () => {
  // The changed file is itself a test file, so the provider is check-affected
  // through the narrowed path but not deploy-affected: only the
  // cross-workspace guard keeps its own test files out of test_only_files.
  const result = selectAffected({
    items: [workspace('provider', 'services/provider')],
    changedFiles: ['services/provider/src/entry.test.ts'],
    dependencyDirs: [],
    references: [['services/provider/src/a.test.ts', 'services/provider/src/entry', false]],
    targetClosures: {
      'services/provider/src/entry': closure(['services/provider/src/entry.test.ts']),
    },
  });
  assert.deepEqual(result.dirs, ['services/provider']);
  assert.deepEqual(result.deploy_dirs, []);
  assert.deepEqual(result.test_only_files, []);
  assert.deepEqual(result.test_only_dirs, []);
});

test('a vitest alias closure resolves tsconfig path aliases across web files', t => {
  const dir = mkdtempSync(join(tmpdir(), 'affected-workspaces-aliases-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const write = (path, content) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  };
  write('package.json', '{"name":"fixture-root","private":true}\n');
  write('pnpm-workspace.yaml', 'packages:\n  - "apps/*"\n  - "services/*"\n');
  write('apps/web/package.json', '{"name":"web","private":true,"scripts":{"test":"vitest run"}}\n');
  write('apps/web/tsconfig.json', '{"compilerOptions":{"paths":{"@/*":["./src/*"]}}}\n');
  write('apps/web/src/app/page.ts', 'export const page = 1;\n');
  write(
    'apps/web/src/lib/active.ts',
    "import { helper } from '@/lib/helper';\nexport const active = helper;\n"
  );
  write('apps/web/src/lib/helper.ts', 'export const helper = 1;\n');
  write(
    'services/svc/package.json',
    '{"name":"svc","private":true,"scripts":{"test":"vitest run"}}\n'
  );
  write(
    'services/svc/vitest.config.ts',
    "export const active = '../../apps/web/src/lib/active.ts';\n"
  );
  write(
    'services/svc/src/active.test.ts',
    "vi.mock('../../../apps/web/node_modules/server-only/index.js', () => ({}));\n" +
      "const active = await import('../../../apps/web/src/lib/active');\n"
  );
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
  const commit = message => {
    git('add', '-A');
    git('-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', message);
  };
  git('init', '-q');
  commit('initial');
  const base = git('rev-parse', 'HEAD').trim();
  const detector = fileURLToPath(new URL('./affected-workspaces.mjs', import.meta.url));
  const select = from =>
    JSON.parse(execFileSync(process.execPath, [detector, from], { cwd: dir, encoding: 'utf8' }));

  write('apps/web/src/app/page.ts', 'export const page = 2;\n');
  commit('unrelated page edit');
  const page = select(base);
  assert.deepEqual(page.dirs, ['apps/web']);
  assert.deepEqual(page.test_only_dirs, []);
  assert.ok(!page.dirs.includes('services/svc'));

  const pageBase = git('rev-parse', 'HEAD').trim();
  write('apps/web/src/lib/helper.ts', 'export const helper = 2;\n');
  commit('helper edit');
  const helper = select(pageBase);
  assert.deepEqual(helper.dirs, ['apps/web', 'services/svc']);
  assert.deepEqual(helper.deploy_dirs, ['apps/web']);
});

test('a blacksmith dependency keyed to a test file runs only that test', t => {
  const dir = mkdtempSync(join(tmpdir(), 'affected-workspaces-blacksmith-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const write = (path, content) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  };
  write('package.json', '{"name":"fixture-root","private":true}\n');
  write('pnpm-workspace.yaml', 'packages:\n  - "apps/*"\n  - "services/*"\n');
  write('apps/web/package.json', '{"name":"web","private":true,"scripts":{"test":"vitest run"}}\n');
  write('apps/web/tsconfig.json', '{}\n');
  write('apps/web/src/app/page.ts', 'export const page = 1;\n');
  write('apps/web/src/components/panel.ts', 'export const panel = 1;\n');
  write(
    'services/svc/package.json',
    '{"name":"svc","private":true,"scripts":{"test":"vitest run"}}\n'
  );
  write(
    'services/svc/vitest.config.ts',
    "import blacksmith from '@useblacksmith/vitest';\n" +
      'export default { plugins: [blacksmith({ dependencies: { ' +
      "'src/env.test.ts': ['../../apps/web/src/components/**'] } })] };\n"
  );
  write('services/svc/src/env.test.ts', 'export const env = 1;\n');
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
  const commit = message => {
    git('add', '-A');
    git('-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', message);
  };
  git('init', '-q');
  commit('initial');
  const detector = fileURLToPath(new URL('./affected-workspaces.mjs', import.meta.url));
  const select = from =>
    JSON.parse(execFileSync(process.execPath, [detector, from], { cwd: dir, encoding: 'utf8' }));

  let base = git('rev-parse', 'HEAD').trim();
  write('apps/web/src/components/panel.ts', 'export const panel = 2;\n');
  commit('panel edit');
  const panel = select(base);
  assert.deepEqual(panel.dirs, ['apps/web']);
  assert.deepEqual(panel.test_only_dirs, ['services/svc']);
  assert.deepEqual(panel.test_only_files, ['services/svc/src/env.test.ts']);

  base = git('rev-parse', 'HEAD').trim();
  write('apps/web/src/app/page.ts', 'export const page = 2;\n');
  commit('page edit');
  const page = select(base);
  assert.deepEqual(page.dirs, ['apps/web']);
  assert.deepEqual(page.test_only_dirs, []);
  assert.deepEqual(page.test_only_files, []);
});

test('a blacksmith dependency keyed to a test file after a spread runs only that test', t => {
  const dir = mkdtempSync(join(tmpdir(), 'affected-workspaces-blacksmith-spread-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const write = (path, content) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  };
  write('package.json', '{"name":"fixture-root","private":true}\n');
  write('pnpm-workspace.yaml', 'packages:\n  - "apps/*"\n');
  write('apps/web/package.json', '{"name":"web","private":true,"scripts":{"test":"vitest run"}}\n');
  write('apps/web/tsconfig.json', '{}\n');
  write('apps/web/src/app/page.ts', 'export const page = 1;\n');
  write('apps/web/tests/mobile-mermaid-host/diagram.spec.ts', 'export const spec = 1;\n');
  write(
    'apps/mobile/package.json',
    '{"name":"kilo-app","private":true,"scripts":{"test":"vitest run"}}\n'
  );
  write(
    'apps/mobile/vitest.config.ts',
    "import blacksmith from '@useblacksmith/vitest';\n" +
      'const buildDeps = () => ({});\n' +
      'export default { plugins: [blacksmith({ dependencies: { ' +
      "'**': ['../../patches/**'], ...buildDeps(), " +
      "'src/mermaid.test.ts': ['src/**', '../../apps/web/tests/mobile-mermaid-host/**'] } })] };\n"
  );
  write('apps/mobile/src/mermaid.test.ts', 'export const mermaid = 1;\n');
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
  const commit = message => {
    git('add', '-A');
    git('-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', message);
  };
  git('init', '-q');
  commit('initial');
  const detector = fileURLToPath(new URL('./affected-workspaces.mjs', import.meta.url));
  const select = from =>
    JSON.parse(execFileSync(process.execPath, [detector, from], { cwd: dir, encoding: 'utf8' }));

  let base = git('rev-parse', 'HEAD').trim();
  write('apps/web/tests/mobile-mermaid-host/diagram.spec.ts', 'export const spec = 2;\n');
  commit('mermaid fixture edit');
  const fixture = select(base);
  assert.deepEqual(fixture.dirs, ['apps/web']);
  assert.deepEqual(fixture.test_only_dirs, ['apps/mobile']);
  assert.deepEqual(fixture.test_only_files, ['apps/mobile/src/mermaid.test.ts']);

  base = git('rev-parse', 'HEAD').trim();
  write('apps/web/src/app/page.ts', 'export const page = 2;\n');
  commit('unrelated web edit');
  const unrelated = select(base);
  assert.deepEqual(unrelated.dirs, ['apps/web']);
  assert.deepEqual(unrelated.test_only_dirs, []);
  assert.deepEqual(unrelated.test_only_files, []);
});

test('real repo: mobile and auto-routing-contracts vitest configs attribute apps/web globs to single test files', () => {
  const refs = relativeReferences(workspaceDirs());
  const mobileConfigWebRefs = refs.filter(
    ([reader, target]) =>
      reader === 'apps/mobile/vitest.config.ts' &&
      (target === 'apps/web' || target.startsWith('apps/web/'))
  );
  assert.deepEqual(
    mobileConfigWebRefs,
    [],
    'apps/mobile/vitest.config.ts must not create a whole-workspace config edge into apps/web'
  );
  assert.ok(
    refs.some(
      ([reader, target]) =>
        reader === 'apps/mobile/src/components/agents/markdown-mermaid-host.test.ts' &&
        target === 'apps/web/tests/mobile-mermaid-host'
    ),
    'markdown-mermaid-host.test.ts must still track apps/web/tests/mobile-mermaid-host'
  );
  const autoRoutingConfigWebRefs = refs.filter(
    ([reader, target]) =>
      reader === 'packages/auto-routing-contracts/vitest.config.ts' &&
      (target === 'apps/web' || target.startsWith('apps/web/'))
  );
  assert.deepEqual(
    autoRoutingConfigWebRefs,
    [],
    'packages/auto-routing-contracts/vitest.config.ts must attribute web fixture globs to prompt-text-equivalence.test.ts'
  );
});

test('relativeReferences scopes git grep to literal dirs and handles root, dot dirs and glob characters', t => {
  const dir = mkdtempSync(join(tmpdir(), 'affected-workspaces-references-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const write = (path, content) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  };
  write('package.json', '{"name":"fixture-root","private":true}\n');
  write('apps/web/package.json', '{"name":"web","private":true}\n');
  write('apps/web/src/page.ts', "import '../shared';\n");
  write('apps/web/src/app/[id]/page.ts', "import '../../../outside';\n");
  write('.github/workflows/ci.ts', "const ref = '../scripts/helper';\n");
  write('.custom/config.json', '{"path":"../apps/web/src/page"}\n');
  write('loose/outside.ts', "import '../apps/web/src/missing';\n");
  write('apps/web/readme.md', '../ignored\n');
  write('apps/web/component.jsx', "export const ignored = '../ignored';\n");
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
  git('init', '-q');
  git('add', '-A');
  git('-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'initial');
  const script = fileURLToPath(new URL('./affected-workspaces.mjs', import.meta.url));
  const query = dirs => {
    const stdout = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import { relativeReferences } from ${JSON.stringify(script)};\n` +
          `process.stdout.write(JSON.stringify(relativeReferences(${JSON.stringify(dirs)})));`,
      ],
      { cwd: dir, encoding: 'utf8' }
    );
    return JSON.parse(stdout);
  };
  const tupleKey = reference => JSON.stringify(reference);
  const expectTuples = (actual, expected, message) => {
    assert.deepEqual(actual.map(tupleKey).sort(), expected.map(tupleKey).sort(), message);
  };
  const webReference = ['apps/web/src/page.ts', 'apps/web/shared', false];
  const globReference = ['apps/web/src/app/[id]/page.ts', 'apps/web/outside', false];
  const githubReference = ['.github/workflows/ci.ts', '.github/scripts/helper', true];
  const customReference = ['.custom/config.json', 'apps/web/src/page', true];
  const looseReference = ['loose/outside.ts', 'apps/web/src/missing', false];

  expectTuples(
    query(['apps/web']),
    [webReference, globReference],
    'apps/web includes its nested [id] directory and excludes readers outside it'
  );
  expectTuples(query(['apps/web/']), [webReference, globReference], 'trailing slash is normalized');
  expectTuples(
    query(['apps/web', 'apps/web/']),
    [webReference, globReference],
    'duplicate dirs are scanned once'
  );
  expectTuples(
    query(['apps/web/src/app/[id]']),
    [globReference],
    'a dir with glob characters is matched literally'
  );
  expectTuples(query(['.github']), [githubReference], 'a dot directory is matched literally');
  expectTuples(query(['.custom']), [customReference], 'a dot directory is matched literally');
  expectTuples(query(['loose']), [looseReference], 'a plain dir is scoped');
  expectTuples(query(['does/not/exist']), [], 'a nonexistent dir matches no references');
  expectTuples(
    query(['.']),
    [webReference, globReference, githubReference, customReference, looseReference],
    'root spans the whole repository and skips non-source extensions'
  );
  expectTuples(
    query(['.', 'apps/web']),
    [webReference, globReference, githubReference, customReference, looseReference],
    'root alongside another dir still spans the whole repository'
  );
});

test('a blacksmith glob dependency key stays on the config', t => {
  const dir = mkdtempSync(join(tmpdir(), 'affected-workspaces-blacksmith-glob-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const write = (path, content) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  };
  write('package.json', '{"name":"fixture-root","private":true}\n');
  write('pnpm-workspace.yaml', 'packages:\n  - "apps/*"\n  - "services/*"\n');
  write('apps/web/package.json', '{"name":"web","private":true,"scripts":{"test":"vitest run"}}\n');
  write('apps/web/tsconfig.json', '{}\n');
  write('apps/web/src/components/panel.ts', 'export const panel = 1;\n');
  write(
    'services/svc/package.json',
    '{"name":"svc","private":true,"scripts":{"test":"vitest run"}}\n'
  );
  write(
    'services/svc/vitest.config.ts',
    "import blacksmith from '@useblacksmith/vitest';\n" +
      'export default { plugins: [blacksmith({ dependencies: { ' +
      "'test/runtime/**/*.test.ts': ['../../apps/web/src/components/**'] } })] };\n"
  );
  write('services/svc/test/runtime/env.test.ts', 'export const env = 1;\n');
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
  const commit = message => {
    git('add', '-A');
    git('-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', message);
  };
  git('init', '-q');
  commit('initial');
  const base = git('rev-parse', 'HEAD').trim();
  write('apps/web/src/components/panel.ts', 'export const panel = 2;\n');
  commit('panel edit');
  const detector = fileURLToPath(new URL('./affected-workspaces.mjs', import.meta.url));
  const panel = JSON.parse(
    execFileSync(process.execPath, [detector, base], { cwd: dir, encoding: 'utf8' })
  );
  // The glob key fails closed onto the config: the workspace is check-selected
  // and no single test file is attributed.
  assert.deepEqual(panel.dirs, ['apps/web', 'services/svc']);
  assert.deepEqual(panel.test_only_files, []);
});

test('expo/tsconfig.base.json stays alias-free for the no-node_modules skip', t => {
  const basePath = fileURLToPath(
    new URL('../apps/mobile/node_modules/expo/tsconfig.base.json', import.meta.url)
  );
  if (!existsSync(basePath)) {
    t.skip(
      'apps/mobile node_modules not installed; enforced in apps/mobile/src/lib/expo-tsconfig-contract.test.ts'
    );
    return;
  }
  const parsed = JSON.parse(readFileSync(basePath, 'utf8'));
  assert.equal(parsed.extends, undefined);
  assert.equal(parsed.compilerOptions?.baseUrl, undefined);
  assert.equal(parsed.compilerOptions?.paths, undefined);
});

test('a mobile-only edit does not trigger latency-ingest without node_modules', t => {
  const dir = mkdtempSync(join(tmpdir(), 'affected-workspaces-mobile-latency-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const write = (path, content) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  };
  write('package.json', '{"name":"fixture-root","private":true}\n');
  write('pnpm-workspace.yaml', 'packages:\n  - "apps/*"\n  - "services/*"\n');
  write(
    'apps/mobile/package.json',
    '{"name":"kilo-app","private":true,"scripts":{"test":"vitest run"}}\n'
  );
  write(
    'apps/mobile/tsconfig.json',
    '{"extends":"expo/tsconfig.base.json","compilerOptions":{"paths":{"@/*":["./src/*"]}}}\n'
  );
  write(
    'apps/mobile/app.config.ts',
    "import type { ExpoConfig } from 'expo/config';\n" +
      "import { ENV_KEYS } from './src/lib/env-keys';\n" +
      "export const config: ExpoConfig = { name: 'fixture', slug: 'fixture', version: '1', extra: ENV_KEYS };\n"
  );
  write('apps/mobile/src/lib/env-keys.js', 'export const ENV_KEYS = {};\n');
  write('apps/mobile/src/screens/foo.ts', 'export const foo = 1;\n');
  write(
    'services/latency-ingest/package.json',
    '{"name":"latency-ingest","private":true,"scripts":{"test":"vitest run"}}\n'
  );
  write(
    'services/latency-ingest/src/ingest.test.ts',
    "import { readFileSync } from 'node:fs';\n" +
      "import { fileURLToPath } from 'node:url';\n" +
      "const APP_CONFIG_TS = fileURLToPath(new URL('../../../apps/mobile/app.config.ts', import.meta.url));\n" +
      "export const readAppConfig = () => readFileSync(APP_CONFIG_TS, 'utf8');\n"
  );
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
  const commit = message => {
    git('add', '-A');
    git('-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', message);
  };
  git('init', '-q');
  commit('initial');
  const detector = fileURLToPath(new URL('./affected-workspaces.mjs', import.meta.url));
  const select = from =>
    JSON.parse(execFileSync(process.execPath, [detector, from], { cwd: dir, encoding: 'utf8' }));

  let base = git('rev-parse', 'HEAD').trim();
  write('apps/mobile/src/screens/foo.ts', 'export const foo = 2;\n');
  commit('unrelated mobile edit');
  const unrelated = select(base);
  assert.deepEqual(unrelated.test_only_dirs, [], 'unrelated mobile file');
  assert.ok(!unrelated.test_only_files.includes('services/latency-ingest/src/ingest.test.ts'));

  base = git('rev-parse', 'HEAD').trim();
  write(
    'apps/mobile/app.config.ts',
    "import type { ExpoConfig } from 'expo/config';\n" +
      "import { ENV_KEYS } from './src/lib/env-keys';\n" +
      "export const config: ExpoConfig = { name: 'fixture', slug: 'fixture', version: '2', extra: ENV_KEYS };\n"
  );
  commit('app config edit');
  const config = select(base);
  assert.deepEqual(config.test_only_dirs, ['services/latency-ingest'], 'app.config.ts');
  assert.deepEqual(
    config.test_only_files,
    ['services/latency-ingest/src/ingest.test.ts'],
    'app.config.ts files'
  );

  base = git('rev-parse', 'HEAD').trim();
  write('apps/mobile/src/lib/env-keys.js', 'export const ENV_KEYS = { changed: true };\n');
  commit('env keys edit');
  const envKeys = select(base);
  assert.deepEqual(envKeys.test_only_dirs, ['services/latency-ingest'], 'env-keys.js');
  assert.deepEqual(
    envKeys.test_only_files,
    ['services/latency-ingest/src/ingest.test.ts'],
    'env-keys.js files'
  );

  // An unallowlisted non-relative `extends` with no node_modules still fails
  // closed to the whole mobile workspace.
  write(
    'apps/mobile/tsconfig.json',
    '{"extends":"unknown-pkg/tsconfig.json","compilerOptions":{"paths":{"@/*":["./src/*"]}}}\n'
  );
  commit('unknown extends');
  base = git('rev-parse', 'HEAD').trim();
  write('apps/mobile/src/screens/foo.ts', 'export const foo = 3;\n');
  commit('unrelated mobile edit under unknown extends');
  const failedClosed = select(base);
  assert.deepEqual(
    failedClosed.test_only_dirs,
    ['services/latency-ingest'],
    'unknown extends fails closed'
  );
});

test('an unrelated cloud-agent-next file does not reach its shared readers', () => {
  const result = graphSelect(['services/cloud-agent-next/src/byoc/aws.ts']);
  assert.deepEqual(result.dirs, ['services/cloud-agent-next']);
  assert.deepEqual(result.deploy_dirs, ['services/cloud-agent-next']);
});

test('an unresolved target closure fails closed to the whole workspace edge', () => {
  const failItems = [
    workspace('provider', 'services/provider'),
    workspace('consumer', 'services/consumer'),
    workspace('consumer-reader', 'services/consumer-reader', { consumer: 'workspace:*' }),
  ];
  const failReferences = [['services/consumer/src/index.ts', 'services/provider/src/entry', false]];
  const resolved = selectAffected({
    items: failItems,
    changedFiles: ['services/provider/src/unrelated.ts'],
    dependencyDirs: [],
    references: failReferences,
    targetClosures: {
      'services/provider/src/entry': closure(['services/provider/src/entry.ts']),
    },
  });
  assert.deepEqual(resolved.dirs, ['services/provider']);
  const failed = selectAffected({
    items: failItems,
    changedFiles: ['services/provider/src/unrelated.ts'],
    dependencyDirs: [],
    references: failReferences,
    targetClosures: { 'services/provider/src/entry': null },
  });
  assert.deepEqual(failed.dirs, [
    'services/consumer',
    'services/consumer-reader',
    'services/provider',
  ]);
  assert.deepEqual(failed.deploy_dirs, [
    'services/consumer',
    'services/consumer-reader',
    'services/provider',
  ]);
});

test('an unresolved test-only reference keeps its workspace narrow', () => {
  const failItems = [
    workspace('provider', 'services/provider'),
    workspace('specs', 'services/specs'),
    workspace('specs-reader', 'services/specs-reader', { specs: 'workspace:*' }),
  ];
  const failReferences = [['services/specs/src/dep.test.ts', 'services/provider/src/entry', false]];
  const result = selectAffected({
    items: failItems,
    changedFiles: ['services/provider/src/unrelated.ts'],
    dependencyDirs: [],
    references: failReferences,
    targetClosures: { 'services/provider/src/entry': null },
  });
  assert.deepEqual(result.dirs, ['services/provider', 'services/specs']);
  assert.deepEqual(result.deploy_dirs, ['services/provider']);
  assert.deepEqual(result.test_only_files, ['services/specs/src/dep.test.ts']);
  assert.ok(!result.dirs.includes('services/specs-reader'));
});

test('a test runner config change never reaches deployment or readers', () => {
  const result = graphSelect(['services/cloud-agent-next/vitest.config.ts']);
  assert.deepEqual(result.dirs, ['services/cloud-agent-next']);
  assert.deepEqual(result.deploy_dirs, []);
  assert.deepEqual(result.own_test_only_dirs, ['services/cloud-agent-next']);
});

test('deleted files, manifests, and test-named closure files trigger scoped edges', () => {
  const delResult = selectAffected({
    items: graphItems,
    changedFiles: ['services/cloud-agent-next/src/deleted-impl.ts'],
    deletedFiles: ['services/cloud-agent-next/src/deleted-impl.ts'],
    dependencyDirs: [],
    references: graphReferences,
    targetClosures: graphClosures,
  });
  assert.ok(delResult.dirs.includes('apps/web'));

  const pkgResult = graphSelect(['services/cloud-agent-next/package.json']);
  assert.ok(pkgResult.dirs.includes('apps/web'));

  const testFixtureItems = [
    workspace('provider', 'services/provider', {}, {}),
    workspace('consumer', 'services/consumer'),
  ];
  const fixtureResult = selectAffected({
    items: testFixtureItems,
    changedFiles: ['services/provider/src/__tests__/fixture.ts'],
    dependencyDirs: [],
    references: [
      ['services/consumer/src/a.test.ts', 'services/provider/src/__tests__/fixture', false],
    ],
    targetClosures: {
      'services/provider/src/__tests__/fixture': closure([
        'services/provider/src/__tests__/fixture.ts',
      ]),
    },
  });
  assert.deepEqual(fixtureResult.dirs, ['services/consumer', 'services/provider']);
  assert.deepEqual(fixtureResult.test_only_files, ['services/consumer/src/a.test.ts']);
});

test('unknown-closure fallback propagates cross-workspace test-named edits without breaking same-workspace test-only narrowing', () => {
  const items = [
    workspace('provider', 'services/provider', {}, { test: 'node --test' }),
    workspace('consumer', 'services/consumer', {}, { test: 'node --test' }),
  ];

  // Cross-workspace unknown closure (e.g. dir/package.json): a test-named file
  // inside provider must reach a non-test consumer for both checks and deploy.
  const crossResult = selectAffected({
    items,
    changedFiles: ['services/provider/src/feature/__tests__/helper.cjs'],
    dependencyDirs: [],
    references: [['services/consumer/src/index.ts', 'services/provider/src/feature', false]],
    targetClosures: {},
  });
  assert.ok(crossResult.dirs.includes('services/consumer'));
  assert.ok(crossResult.deploy_dirs.includes('services/consumer'));

  // Same-workspace relative import: changing only a test file inside provider
  // must keep provider out of deploy_dirs and inside own_test_only_dirs.
  const sameResult = selectAffected({
    items,
    changedFiles: ['services/provider/src/other.test.ts'],
    dependencyDirs: [],
    references: [['services/provider/src/index.ts', 'services/provider/src/feature', false]],
    targetClosures: {},
  });
  assert.deepEqual(sameResult.deploy_dirs, []);
  assert.deepEqual(sameResult.own_test_only_dirs, ['services/provider']);
});

test('omitting the mobile tRPC declaration edge narrows only that edge', t => {
  const dir = mkdtempSync(join(tmpdir(), 'affected-workspaces-mobile-trpc-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const write = (path, content) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  };
  write('package.json', '{"name":"fixture-root","private":true}\n');
  write('pnpm-workspace.yaml', 'packages:\n  - "apps/*"\n  - "packages/*"\n');
  write('apps/web/package.json', '{"name":"web","private":true,"scripts":{"test":"vitest run"}}\n');
  write('apps/web/tsconfig.json', '{}\n');
  write('apps/web/src/page.ts', 'export const page = 1;\n');
  write('apps/web/src/data/values.json', '{"value":1}\n');
  write(
    'packages/trpc/package.json',
    '{"name":"@kilocode/trpc","private":true,"scripts":{"test":"vitest run"}}\n'
  );
  write('packages/trpc/src/index.ts', "export type { Page } from '../../../apps/web/src/page';\n");
  write(
    'packages/app-shared/package.json',
    '{"name":"@kilocode/app-shared","private":true,"scripts":{"test":"vitest run"}}\n'
  );
  write('packages/app-shared/src/index.ts', 'export const shared = 1;\n');
  write(
    'apps/mobile/package.json',
    '{"name":"kilo-app","private":true,"dependencies":{' +
      '"@kilocode/trpc":"workspace:*","@kilocode/app-shared":"workspace:*"},' +
      '"scripts":{"test":"vitest run"}}\n'
  );
  write('apps/mobile/tsconfig.json', '{}\n');
  write('apps/mobile/src/index.ts', 'export const app = 1;\n');
  write(
    'apps/mobile/src/web-data.test.ts',
    "import { readFileSync } from 'node:fs';\n" +
      "const VALUES = '../../../apps/web/src/data/values.json';\n" +
      "export const read = () => readFileSync(VALUES, 'utf8');\n"
  );
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
  const commit = message => {
    git('add', '-A');
    git('-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', message);
  };
  git('init', '-q');
  commit('initial');
  const detector = fileURLToPath(new URL('./affected-workspaces.mjs', import.meta.url));
  const select = (from, omit = false) =>
    JSON.parse(
      execFileSync(
        process.execPath,
        [detector, from, ...(omit ? ['--omit-reader-edge', 'apps/mobile:packages/trpc'] : [])],
        { cwd: dir, encoding: 'utf8' }
      )
    );
  const selectsApp = selection =>
    selection.full ||
    selection.packages.includes('kilo-app') ||
    selection.test_only_packages.includes('kilo-app');

  let base = git('rev-parse', 'HEAD').trim();
  write('apps/web/src/page.ts', 'export const page = 2;\n');
  commit('web source edit');
  const webDefault = select(base);
  assert.ok(selectsApp(webDefault), 'the default selection reaches the app through tRPC');
  const webNarrow = select(base, true);
  assert.equal(webNarrow.full, false);
  assert.ok(!webNarrow.packages.includes('kilo-app'), 'the omitted edge no longer selects the app');
  assert.ok(!webNarrow.test_only_packages.includes('kilo-app'));
  assert.ok(
    webNarrow.packages.includes('@kilocode/trpc'),
    'the declaration workspace stays selected'
  );

  base = git('rev-parse', 'HEAD').trim();
  write('packages/app-shared/src/index.ts', 'export const shared = 2;\n');
  commit('app-shared edit');
  const shared = select(base, true);
  assert.ok(
    shared.packages.includes('kilo-app'),
    'another workspace dependency still selects the app'
  );

  base = git('rev-parse', 'HEAD').trim();
  write('apps/web/src/data/values.json', '{"value":2}\n');
  commit('web data edit');
  const data = select(base, true);
  assert.ok(
    data.test_only_packages.includes('kilo-app'),
    'a mobile test data read of a web file keeps the app selected'
  );

  base = git('rev-parse', 'HEAD').trim();
  write('loose/file.ts', 'export const loose = 1;\n');
  commit('unattributable edit');
  const unattributable = select(base, true);
  assert.equal(unattributable.full, true, 'an unattributable change still fails closed');

  base = git('rev-parse', 'HEAD').trim();
  write('apps/web/src/page.ts', 'export const page = 3;\n');
  write('apps/mobile/src/index.ts', 'export const app = 2;\n');
  commit('mixed edit');
  const mixed = select(base, true);
  assert.ok(
    mixed.packages.includes('kilo-app'),
    'a mixed web and mobile change still selects the app'
  );
});

test('single-pass omitted-edge projection matches a separate omitted-edge run', t => {
  const dir = mkdtempSync(join(tmpdir(), 'affected-workspaces-projection-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const write = (path, content) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  };
  write('package.json', '{"name":"fixture-root","private":true}\n');
  write('pnpm-workspace.yaml', 'packages:\n  - "apps/*"\n  - "packages/*"\n');
  write(
    'packages/trpc/package.json',
    '{"name":"@kilocode/trpc","private":true,"scripts":{"test":"vitest run"}}\n'
  );
  write('packages/trpc/src/index.ts', 'export const trpc = 1;\n');
  write(
    'apps/mobile/package.json',
    '{"name":"kilo-app","private":true,"dependencies":{"@kilocode/trpc":"workspace:*"},' +
      '"scripts":{"test":"vitest run"}}\n'
  );
  write('apps/mobile/tsconfig.json', '{}\n');
  write('apps/mobile/src/index.ts', 'export const app = 1;\n');
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
  const commit = message => {
    git('add', '-A');
    git('-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', message);
  };
  git('init', '-q');
  commit('initial');
  const detector = fileURLToPath(new URL('./affected-workspaces.mjs', import.meta.url));
  const run = (from, args = []) =>
    JSON.parse(
      execFileSync(process.execPath, [detector, from, ...args], { cwd: dir, encoding: 'utf8' })
    );
  const omitEdge = 'apps/mobile:packages/trpc';
  const assertProjection = base => {
    const plain = run(base);
    const omitted = run(base, ['--omit-reader-edge', omitEdge]);
    const combined = run(base, ['--also-omit-reader-edge', omitEdge]);
    assert.ok(combined.without_reader_edge, 'the combined document carries the projection');
    assert.equal(
      JSON.stringify(combined.without_reader_edge),
      JSON.stringify(omitted),
      'the in-memory projection is byte-identical to a separate omitted-edge run'
    );
    assert.equal(
      JSON.stringify(combined),
      JSON.stringify({ ...plain, without_reader_edge: omitted }),
      'the combined document keeps the default selection unchanged'
    );
    return { plain, omitted };
  };

  let base = git('rev-parse', 'HEAD').trim();
  write('packages/trpc/src/index.ts', 'export const trpc = 2;\n');
  commit('trpc edit');
  const trpcOnly = assertProjection(base);
  assert.ok(trpcOnly.plain.packages.includes('kilo-app'), 'the default selection reaches the app');
  assert.ok(
    !trpcOnly.omitted.packages.includes('kilo-app'),
    'the omitted edge leaves the app unselected for a trpc-only change'
  );

  base = git('rev-parse', 'HEAD').trim();
  write('apps/mobile/src/index.ts', 'export const app = 2;\n');
  commit('mobile edit');
  const mobile = assertProjection(base);
  assert.ok(mobile.plain.packages.includes('kilo-app'), 'mobile+trpc selects the app');
  assert.ok(mobile.omitted.packages.includes('kilo-app'), 'the explicit app change keeps the app');

  base = git('rev-parse', 'HEAD').trim();
  write('loose/file.ts', 'export const loose = 1;\n');
  commit('unattributable edit');
  const full = assertProjection(base);
  assert.equal(full.plain.full, true);
  assert.equal(full.omitted.full, true);
});
