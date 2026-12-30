// The app decision runs the real workspace detector against real commits: these
// tests build throwaway git repositories, commit real two-commit diffs (a move,
// a .gitattributes edit, a Markdown page, test-only edits) and run
// scripts/vercel-app-decision.mjs, which in turn runs
// scripts/affected-workspaces.mjs. Each fixture writes a pnpm-workspace.yaml so
// the detector discovers its workspaces without an installation.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import { decide as decideApp } from './vercel-app-decision.mjs';

const DECISION = fileURLToPath(new URL('./vercel-app-decision.mjs', import.meta.url));

const MANIFESTS = {
  'packages/db/package.json': { name: '@kilocode/db', scripts: { test: 'vitest run' } },
  'apps/web/package.json': {
    name: 'web',
    dependencies: { '@kilocode/db': 'workspace:*' },
    scripts: { test: 'vitest run' },
  },
  'apps/ai-gateway/package.json': { name: 'ai-gateway', scripts: { test: 'vitest run' } },
};

const GIT_ENV = {
  GIT_AUTHOR_NAME: 'decision-test',
  GIT_AUTHOR_EMAIL: 'decision-test@example.com',
  GIT_COMMITTER_NAME: 'decision-test',
  GIT_COMMITTER_EMAIL: 'decision-test@example.com',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_SYSTEM: '/dev/null',
};

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'vercel-decision-'));

  const git = (...args) =>
    execFileSync('git', args, {
      cwd: directory,
      encoding: 'utf8',
      env: { ...process.env, ...GIT_ENV },
    }).trim();

  const write = (path, contents) => {
    mkdirSync(join(directory, dirname(path)), { recursive: true });
    writeFileSync(join(directory, path), contents);
  };

  const commit = message => {
    git('add', '-A');
    git('commit', '-q', '-m', message);
    return git('rev-parse', 'HEAD');
  };

  git('init', '-q', '-b', 'main');
  write('pnpm-workspace.yaml', 'packages:\n  - apps/*\n  - packages/*\n');
  for (const [path, manifest] of Object.entries(MANIFESTS)) {
    write(path, JSON.stringify(manifest, null, 2));
  }
  write('packages/db/src/schema.ts', 'export const schema = 1;\n');
  write('apps/web/src/page.ts', 'export const page = 1;\n');
  write('apps/ai-gateway/src/index.ts', 'export const gateway = 1;\n');

  const base = commit('base');

  /** Runs the decision for one role on the current checkout. */
  const decide = (role, live) =>
    decideApp({ role, live, target: git('rev-parse', 'HEAD'), cwd: directory });

  return { directory, git, write, commit, base, decide };
}

function withFixture(run) {
  const repo = fixture();
  try {
    run(repo);
  } finally {
    rmSync(repo.directory, { recursive: true, force: true });
  }
}

test('a change nothing builds stages nothing', () =>
  withFixture(({ write, commit, base, decide }) => {
    write('docs/note.md', 'documentation\n');
    commit('docs');
    assert.equal(decide('app', base).deploy, false);
    assert.equal(decide('ai_gateway', base).deploy, false);
    assert.match(decide('app', base).reason, /inputs unchanged/);
  }));

test('a config/env change stages only the Vercel app whose resolved production vars changed', () =>
  withFixture(({ write, commit, decide }) => {
    const renderManifest = (appVal, sharedVal, ghVal) => `version: 1
visibility: public
targets:
  vercel:kilocode-app:
    kind: vercel
    projectName: kilocode-app
    projectId: prj_AAnAlIuYPrpU0aDbT1kdm0ymL7hR
  vercel:kilocode-ai-gateway:
    kind: vercel
    projectName: kilocode-ai-gateway
    projectId: prj_cFtsRYRBCm4qa8D35LC2j183FohC
  github:repo:
    kind: github-repo
    repository: Kilo-Org/cloud
vars:
  APP_ONLY:
    description: Web app only var.
    production: ${appVal}
    targets: [vercel:kilocode-app]
  SHARED_VAR:
    description: Shared between app and gateway.
    production: ${sharedVal}
    targets: [vercel:kilocode-app, vercel:kilocode-ai-gateway]
  GH_ONLY:
    description: CI var only.
    production: ${ghVal}
    targets: [github:repo]
`;

    write('config/env/targets.yaml', renderManifest('v1', 's1', 'ci1'));
    const baseline = commit('add env manifest');

    // Changing only GH_ONLY stages NEITHER Vercel app.
    write('config/env/targets.yaml', renderManifest('v1', 's1', 'ci2'));
    const ghChanged = commit('change github var');
    assert.equal(decide('app', baseline).deploy, false);
    assert.equal(decide('ai_gateway', baseline).deploy, false);

    // Changing APP_ONLY stages ONLY app, not ai_gateway.
    write('config/env/targets.yaml', renderManifest('v2', 's1', 'ci2'));
    const appChanged = commit('change app var');
    const appDecision = decide('app', ghChanged);
    assert.equal(appDecision.deploy, true);
    assert.match(appDecision.reason, /vercel:kilocode-app/);
    assert.equal(decide('ai_gateway', ghChanged).deploy, false);

    // Changing SHARED_VAR stages BOTH app and ai_gateway.
    write('config/env/targets.yaml', renderManifest('v2', 's2', 'ci2'));
    commit('change shared var');
    assert.equal(decide('app', appChanged).deploy, true);
    assert.equal(decide('ai_gateway', appChanged).deploy, true);
  }));

test('a module moved out of apps/web still stages the app', () =>
  withFixture(({ directory, git, commit, base, decide }) => {
    // A real two-commit move: the file leaves apps/web for a neutral directory.
    mkdirSync(join(directory, 'docs'), { recursive: true });
    git('mv', 'apps/web/src/page.ts', 'docs/page.ts');
    const moved = commit('move the page out of the app');

    // Without rename detection both sides of the move are named; with it git
    // reports the destination only, which is why the detector turns it off.
    const withRenames = execFileSync('git', ['diff', '--name-only', base, moved], {
      cwd: directory,
      encoding: 'utf8',
    })
      .split('\n')
      .filter(Boolean);
    const withoutRenames = execFileSync(
      'git',
      ['diff', '--no-renames', '--name-only', base, moved],
      { cwd: directory, encoding: 'utf8' }
    )
      .split('\n')
      .filter(Boolean);
    assert.deepEqual(withRenames, ['docs/page.ts']);
    assert.deepEqual(withoutRenames.sort(), ['apps/web/src/page.ts', 'docs/page.ts']);

    const decision = decide('app', base);
    assert.equal(decision.deploy, true);
    assert.match(decision.reason, /apps\/web/);
    // The gateway does not read the moved module.
    assert.equal(decide('ai_gateway', base).deploy, false);
  }));

test('.gitattributes stages the web app and nothing else', () =>
  withFixture(({ write, commit, base, decide }) => {
    write('.gitattributes', '*.png filter=lfs diff=lfs merge=lfs -text\n');
    commit('gitattributes');
    const decision = decide('app', base);
    assert.equal(decision.deploy, true);
    assert.match(decision.reason, /\.gitattributes/);
    assert.equal(decide('ai_gateway', base).deploy, false);
  }));

test('the staging workflow stages both apps', () =>
  withFixture(({ write, commit, base, decide }) => {
    write('.github/workflows/stage-vercel-deployment.yml', 'name: Stage Vercel Deployment\n');
    commit('stage workflow');
    for (const role of ['app', 'ai_gateway']) {
      const decision = decide(role, base);
      assert.equal(decision.deploy, true, role);
      assert.match(decision.reason, /stage-vercel-deployment\.yml/, role);
    }
  }));

test('a CLI installer-only change stages both apps', () =>
  withFixture(({ write, commit, decide }) => {
    const path = '.github/workflows/install-vercel-cli.yml';
    write(path, 'VERCEL_VERSION: 59.5.0\n');
    const before = commit('original CLI pin');
    write(path, 'VERCEL_VERSION: 59.5.1\n');
    commit('update only the CLI pin');
    for (const role of ['app', 'ai_gateway']) {
      const decision = decide(role, before);
      assert.equal(decision.deploy, true, role);
      assert.match(decision.reason, /install-vercel-cli\.yml/, role);
    }
  }));

test('a Markdown page under apps/web stages the web app', () =>
  withFixture(({ write, commit, base, decide }) => {
    write('apps/web/src/app/page.md', '# route\n');
    commit('markdown route');
    const decision = decide('app', base);
    assert.equal(decision.deploy, true);
    assert.match(decision.reason, /Markdown page/);
    assert.equal(decide('ai_gateway', base).deploy, false);
  }));

test('test-only edits under an app stage nothing', () =>
  withFixture(({ write, commit, base, decide }) => {
    write('apps/web/src/page.test.ts', "import './page';\n");
    commit('web test only');
    const decision = decide('app', base);
    assert.equal(decision.deploy, false, decision.reason);
    assert.match(decision.reason, /only tests changed in apps\/web/);
  }));

test('a source edit next to a test edit stages the app', () =>
  withFixture(({ write, commit, base, decide }) => {
    write('apps/web/src/page.ts', 'export const page = 2;\n');
    write('apps/web/src/page.test.ts', "import './page';\n");
    commit('web source and test');
    assert.equal(decide('app', base).deploy, true);
  }));

test('a dependency the app reads stages the app', () =>
  withFixture(({ write, commit, base, decide }) => {
    write('packages/db/src/schema.ts', 'export const schema = 2;\n');
    commit('db source');
    const decision = decide('app', base);
    assert.equal(decision.deploy, true);
    assert.match(decision.reason, /apps\/web/);
    assert.equal(decide('ai_gateway', base).deploy, false);
  }));

test('a change the detector cannot attribute stages both', () =>
  withFixture(({ write, commit, base, decide }) => {
    write('unattributed.txt', 'root file\n');
    commit('root file');
    for (const role of ['app', 'ai_gateway']) {
      const decision = decide(role, base);
      assert.equal(decision.deploy, true, role);
      assert.match(decision.reason, /widened/, role);
    }
  }));

test('a broken workspace listing stages the app', () =>
  withFixture(({ write, commit, base, decide }) => {
    write('apps/web/src/page.ts', 'export const page = 3;\n');
    commit('web source');
    // A malformed pnpm-workspace.yaml leaves the detector without a workspace graph.
    write('pnpm-workspace.yaml', 'packages:\n  - [broken\n');
    const decision = decide('app', base);
    assert.equal(decision.deploy, true);
    assert.match(decision.reason, /detector failed/);
  }));

test('a missing or malformed serving commit stages the app', () =>
  withFixture(({ decide }) => {
    assert.equal(decide('app', '').deploy, true);
    assert.match(decide('app', '').reason, /no serving commit/);
    assert.equal(decide('app', 'main').deploy, true);
    assert.match(decide('app', 'main').reason, /not a SHA/);
  }));

test('removing a Vercel env var changes the target digest and stages only that app', () =>
  withFixture(({ write, commit, decide }) => {
    write(
      'config/env/env.yaml',
      `targets:
  vercel:kilocode-app:
    kind: vercel
    projectId: prj_AAnAlIuYPrpU0aDbT1kdm0ymL7hR
    projectName: kilocode-app
  vercel:kilocode-ai-gateway:
    kind: vercel
    projectId: prj_cFtsRYRBCm4qa8D35LC2j183FohC
    projectName: kilocode-ai-gateway
vars:
  MANAGED_APP_VAR:
    description: Managed app var.
    production: one
    targets: [vercel:kilocode-app]
  LEGACY_APP_VAR:
    description: App var later removed so reconciliation prunes it.
    production: legacy
    targets: [vercel:kilocode-app]
  MANAGED_GW_VAR:
    description: Managed gateway var.
    production: two
    targets: [vercel:kilocode-ai-gateway]
`
    );
    const live = commit('add manifest with legacy app var');
    write(
      'config/env/env.yaml',
      `targets:
  vercel:kilocode-app:
    kind: vercel
    projectId: prj_AAnAlIuYPrpU0aDbT1kdm0ymL7hR
    projectName: kilocode-app
  vercel:kilocode-ai-gateway:
    kind: vercel
    projectId: prj_cFtsRYRBCm4qa8D35LC2j183FohC
    projectName: kilocode-ai-gateway
vars:
  MANAGED_APP_VAR:
    description: Managed app var.
    production: one
    targets: [vercel:kilocode-app]
  MANAGED_GW_VAR:
    description: Managed gateway var.
    production: two
    targets: [vercel:kilocode-ai-gateway]
`
    );
    commit('remove legacy app var');
    const appDecision = decide('app', live);
    assert.equal(appDecision.deploy, true, appDecision.reason);
    assert.match(appDecision.reason, /env-config production vars changed for vercel:kilocode-app/);
    const gwDecision = decide('ai_gateway', live);
    assert.equal(gwDecision.deploy, false, gwDecision.reason);
  }));

test('a pure CI-only global diff skips staging both Vercel apps', () =>
  withFixture(({ write, commit, base, decide }) => {
    for (const file of [
      '.github/actions/ci-tools/action.yml',
      '.github/actions/pnpm-store/action.yml',
      '.github/workflows/ci.yml',
    ]) {
      write(file, 'name: CI\n');
      commit(`edit ${file}`);
      for (const role of ['app', 'ai_gateway']) {
        const decision = decide(role, base);
        assert.equal(decision.deploy, false, decision.reason);
        assert.match(decision.reason, /CI-only global paths/, role);
      }
    }
  }));

test('a mixed CI-only and app diff stages both Vercel apps', () =>
  withFixture(({ write, commit, base, decide }) => {
    write('.github/workflows/ci.yml', 'name: CI\n');
    write('.github/actions/ci-tools/action.yml', 'name: CI tools\n');
    write('apps/web/src/page.ts', 'export const page = 4;\n');
    commit('CI-only global change next to web source');
    for (const role of ['app', 'ai_gateway']) {
      const decision = decide(role, base);
      assert.equal(decision.deploy, true, role);
      assert.match(decision.reason, /widened/, role);
    }
  }));

test('a non-allowlisted global action stages both Vercel apps', () =>
  withFixture(({ write, commit, base, decide }) => {
    write('.github/actions/vercel-oidc-token/action.yml', 'name: Vercel OIDC token\n');
    commit('Vercel OIDC action');
    for (const role of ['app', 'ai_gateway']) {
      const decision = decide(role, base);
      assert.equal(decision.deploy, true, role);
      assert.match(decision.reason, /widened/, role);
    }
  }));

test('a root build input stages both Vercel apps', () =>
  withFixture(({ write, commit, base, decide }) => {
    write('package.json', '{"name":"root"}\n');
    commit('root build input');
    for (const role of ['app', 'ai_gateway']) {
      const decision = decide(role, base);
      assert.equal(decision.deploy, true, role);
      assert.match(decision.reason, /widened/, role);
    }
  }));

test('a GitHub-only manifest change without Vercel targets stages neither Vercel app', () =>
  withFixture(({ write, commit, decide }) => {
    write(
      'config/env/env.yaml',
      `targets:
  github:repo:
    kind: github-repo
    repository: Kilo-Org/cloud
vars:
  GH_ONLY_VAR:
    description: GitHub var v1.
    production: one
    targets: [github:repo]
`
    );
    const live = commit('add github-only manifest');
    write(
      'config/env/env.yaml',
      `targets:
  github:repo:
    kind: github-repo
    repository: Kilo-Org/cloud
vars:
  GH_ONLY_VAR:
    description: GitHub var v2.
    production: two
    targets: [github:repo]
`
    );
    commit('update github-only manifest');
    assert.equal(decide('app', live).deploy, false);
    assert.equal(decide('ai_gateway', live).deploy, false);
  }));

test('the CLI parses its flags, prints one JSON line on stdout and exits with the documented codes', () =>
  withFixture(({ directory, write, commit, base }) => {
    write('apps/web/src/page.ts', 'export const page = 2;\n');
    const head = commit('web source');
    const run = args =>
      spawnSync(process.execPath, [DECISION, ...args], {
        cwd: directory,
        encoding: 'utf8',
      });

    const staged = run(['--role', 'app', '--live', base, '--target', head]);
    assert.equal(staged.status, 0, staged.stderr);
    const stagedDecision = {
      role: 'app',
      workspace: 'apps/web',
      deploy: true,
      reason: 'inputs changed in apps/web',
    };
    assert.equal(staged.stdout, `${JSON.stringify(stagedDecision)}\n`);
    assert.equal(staged.stderr, 'apps/web: stage (inputs changed in apps/web)\n');

    const skipped = run(['--target', head, '--role', 'ai_gateway', '--live', base]);
    assert.equal(skipped.status, 0, skipped.stderr);
    const skippedDecision = {
      role: 'ai_gateway',
      workspace: 'apps/ai-gateway',
      deploy: false,
      reason: `inputs unchanged since ${base}`,
    };
    assert.equal(skipped.stdout, `${JSON.stringify(skippedDecision)}\n`);
    assert.equal(skipped.stderr, `apps/ai-gateway: skip (inputs unchanged since ${base})\n`);

    const unknown = run(['--role', 'other', '--live', base, '--target', head]);
    assert.equal(unknown.status, 0, unknown.stderr);
    assert.deepEqual(JSON.parse(unknown.stdout), {
      role: 'other',
      workspace: '',
      deploy: true,
      reason: 'unknown-role',
    });

    const usage = run(['--live', base, '--target', head]);
    assert.equal(usage.status, 2);
    assert.equal(usage.stdout, '');
    assert.equal(
      usage.stderr,
      'usage: vercel-app-decision.mjs --role <app|ai_gateway> --live <sha> --target <sha>\n'
    );
  }));
