import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { probeTypesChanged } from './trpc-program-probe.mjs';

const listing = [
  'packages/trpc/src/index.ts',
  'packages/trpc/src/mobile.ts',
  'packages/trpc/src/agent-profiles-mobile.ts',
  'apps/web/src/routers/root-router.ts',
  'packages/db/src/index.ts',
];
const workspaces = [
  'apps/mobile',
  'apps/web',
  'packages/trpc',
  'packages/db',
  'packages/scim-contracts',
  'services/usage-ingest',
];
const records = (...entries) => entries.map(([status, path]) => `${status}\0${path}\0`).join('');
const probe = diff => probeTypesChanged(diff, listing, workspaces);

test('an empty diff or unreadable records answer true', () => {
  assert.equal(probe('').types_changed, true);
  assert.equal(probeTypesChanged(null, listing, workspaces).types_changed, true);
  assert.equal(probeTypesChanged(undefined, listing, workspaces).types_changed, true);
  assert.equal(probe('M\0apps/web/src/page.ts').types_changed, true);
});

test('an empty listing or a missing entry source answers true', () => {
  const diff = records(['M', 'apps/web/src/page.ts']);
  assert.equal(probeTypesChanged(diff, [], workspaces).types_changed, true);
  for (const entry of ['packages/trpc/src/index.ts', 'packages/trpc/src/mobile.ts']) {
    const missing = listing.filter(path => path !== entry);
    assert.equal(
      probeTypesChanged(diff, missing, workspaces).types_changed,
      true,
      `listing without ${entry}`
    );
  }
});

test('a changed path in the declaration program answers true', () => {
  const result = probe(records(['M', 'apps/web/src/routers/root-router.ts']));
  assert.equal(result.types_changed, true);
  assert.match(result.reason, /declaration program/);
});

test('deleted, added, and renamed TypeScript sources inside a listed workspace answer true', () => {
  assert.equal(probe(records(['D', 'apps/web/src/lib/gone.ts'])).types_changed, true);
  assert.equal(probe(records(['A', 'apps/web/src/lib/new.ts'])).types_changed, true);
  assert.equal(
    probe(records(['D', 'apps/web/src/lib/old.ts'], ['A', 'apps/web/src/lib/moved.ts']))
      .types_changed,
    true
  );
  assert.equal(probe(records(['R100', 'apps/web/src/lib/old.ts'])).types_changed, true);
});

test('modified manifests and configs inside a listed workspace answer true', () => {
  assert.equal(probe(records(['M', 'apps/web/package.json'])).types_changed, true);
  assert.equal(probe(records(['M', 'packages/db/tsconfig.json'])).types_changed, true);
  assert.equal(
    probe(records(['M', 'apps/web/src/components/panel.tsx'], ['M', 'apps/web/package.json']))
      .types_changed,
    true
  );
});

test('a modified root file answers true', () => {
  assert.equal(probe(records(['M', 'package.json'])).types_changed, true);
  assert.equal(probe(records(['M', 'tsconfig.json'])).types_changed, true);
  assert.equal(probe(records(['M', 'scripts/example.mjs'])).types_changed, true);
});

test('a modified TypeScript component outside the program answers false', () => {
  const result = probe(records(['M', 'apps/web/src/components/panel.tsx']));
  assert.equal(result.types_changed, false);
  assert.equal(typeof result.reason, 'string');
  assert.ok(result.reason.length > 0);
});

test('changes in an unlisted workspace and a web component outside the program answer false', () => {
  const result = probe(
    records(
      ['M', 'services/usage-ingest/wrangler.jsonc'],
      ['M', 'apps/web/src/components/panel.tsx']
    )
  );
  assert.equal(result.types_changed, false);
});

test('unlisted workspace removals and manifests answer true while source edits answer false', () => {
  assert.equal(
    probe(records(['D', 'packages/scim-contracts/src/index.ts'])).types_changed,
    true,
    'deleting the only source of an unlisted workspace'
  );
  assert.equal(
    probe(records(['M', 'packages/scim-contracts/package.json'])).types_changed,
    true,
    'modifying a manifest in an unlisted workspace'
  );
  assert.equal(
    probe(records(['M', 'packages/scim-contracts/tsconfig.json'])).types_changed,
    true,
    'modifying a tsconfig in an unlisted workspace'
  );
  assert.equal(probe(records(['M', 'packages/scim-contracts/src/index.ts'])).types_changed, false);
  assert.equal(probe(records(['A', 'packages/scim-contracts/src/new.ts'])).types_changed, false);
});

test('the CLI answers true with a warning on any probe error and exits zero', () => {
  const script = fileURLToPath(new URL('./trpc-program-probe.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [script], {
    encoding: 'utf8',
    env: { ...process.env, TRPC_PROBE_BASE: '' },
  });
  assert.equal(result.status, 0);
  assert.equal(result.stdout.trim(), 'types_changed=true');
  assert.match(result.stderr, /^::warning::trpc program probe: reason=no_base changed=0$/m);
  assert.equal(
    result.stderr.split('\n').filter(line => line.startsWith('::')).length,
    1,
    'an error path emits one warning annotation'
  );
});

function runCliFixture(t, change) {
  const dir = mkdtempSync(join(tmpdir(), 'trpc-probe-cli-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const write = (path, content, mode = 0o644) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content, { mode });
  };
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
  write('.gitignore', 'node_modules/\n');
  write('package.json', '{"name":"fixture-root","private":true}\n');
  write('pnpm-workspace.yaml', 'packages:\n  - "apps/*"\n  - "packages/*"\n');
  write('apps/web/package.json', '{"name":"web","private":true}\n');
  write('apps/web/src/panel.tsx', 'export const panel = 1;\n');
  write('packages/trpc/package.json', '{"name":"@kilocode/trpc","private":true}\n');
  write('packages/trpc/src/index.ts', 'export const value = 1;\n');
  write('packages/trpc/src/mobile.ts', 'export const mobile = 1;\n');
  write(
    'node_modules/.bin/tsgo',
    '#!/bin/sh\nprintf \'%s\\n\' "$PWD/src/index.ts" "$PWD/src/mobile.ts" "$PWD/../../apps/web/src/panel.tsx"\n',
    0o755
  );
  git('init', '-q');
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'user.name', 'fixture');
  git('add', '-A');
  git('commit', '-qm', 'base');
  const base = git('rev-parse', 'HEAD').trim();
  change({ write, git });
  git('add', '-A');
  git('commit', '-qm', 'change');
  const script = fileURLToPath(new URL('./trpc-program-probe.mjs', import.meta.url));
  return spawnSync(process.execPath, [script], {
    cwd: dir,
    encoding: 'utf8',
    env: {
      ...process.env,
      TRPC_PROBE_BASE: base,
      PATH: `${dir}/node_modules/.bin:${process.env.PATH}`,
    },
  });
}

for (const [command, reason] of [
  ['git', 'git_diff_failed'],
  ['tsgo', 'listing_failed'],
]) {
  test(`the CLI suppresses stderr from a failing ${command}`, t => {
    const result = runCliFixture(t, ({ write }) => {
      write('apps/web/src/panel.tsx', 'export const panel = 2;\n');
      write(
        `node_modules/.bin/${command}`,
        '#!/bin/sh\necho "::error::child" >&2\nexit 1\n',
        0o755
      );
    });
    assert.equal(result.status, 0);
    assert.equal(result.stdout.trim(), 'types_changed=true');
    assert.equal(result.stderr.trim(), `::warning::trpc program probe: reason=${reason} changed=0`);
  });
}

test('the CLI logs a normal positive verdict without a warning annotation', t => {
  const result = runCliFixture(t, ({ write }) => {
    write('packages/trpc/src/index.ts', 'export const value = 2;\n');
  });
  assert.equal(result.status, 0);
  assert.equal(result.stdout.trim(), 'types_changed=true');
  assert.doesNotMatch(result.stderr, /::warning::/);
  assert.match(result.stderr, /^trpc program probe: reason=in_program changed=1 status=M$/m);
});

test('the CLI never prints a raw changed path or workflow command', t => {
  const badPath = 'apps/web/src/evil\n::error::x.ts';
  const result = runCliFixture(t, ({ write }) => {
    write(badPath, 'export const value = 1;\n');
  });
  assert.equal(result.status, 0);
  assert.equal(result.stdout.trim(), 'types_changed=true');
  assert.match(
    result.stderr,
    /^trpc program probe: reason=structural_outside changed=1 status=A$/m
  );
  for (const line of `${result.stdout}\n${result.stderr}`.split('\n').filter(Boolean)) {
    assert.ok(!line.startsWith('::'), `unexpected workflow command: ${line}`);
    assert.ok(!line.includes('evil'), `raw path leaked: ${line}`);
    assert.ok(!line.includes('::error::x'), `raw path leaked: ${line}`);
  }
});
