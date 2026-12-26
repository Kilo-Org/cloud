import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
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

test('the CLI answers true with a warning on any probe error and exits zero', () => {
  const script = fileURLToPath(new URL('./trpc-program-probe.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [script], {
    encoding: 'utf8',
    env: { ...process.env, TRPC_PROBE_BASE: '' },
  });
  assert.equal(result.status, 0);
  assert.equal(result.stdout.trim(), 'types_changed=true');
  assert.match(result.stderr, /::warning::/);
});
