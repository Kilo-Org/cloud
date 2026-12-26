import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import {
  checkWebRuntimeImports,
  discoverWebEntries,
  loadWebNextConfig,
} from './check-web-runtime-imports.mjs';

const SCRIPT = fileURLToPath(new URL('./check-web-runtime-imports.mjs', import.meta.url));
const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));

function resolveInstalledEsbuild() {
  for (const manifest of [
    join(REPO_ROOT, 'apps', 'web', 'package.json'),
    join(REPO_ROOT, 'package.json'),
  ]) {
    try {
      return dirname(createRequire(manifest).resolve('esbuild/package.json'));
    } catch {
      // Try the next manifest; the wiring job installs the root project without web.
    }
  }
  const tsxDir = realpathSync(join(REPO_ROOT, 'node_modules', 'tsx'));
  return dirname(createRequire(join(tsxDir, 'package.json')).resolve('esbuild/package.json'));
}

const INSTALLED_ESBUILD = resolveInstalledEsbuild();

function createFixture(t, files = {}, symlinks = {}, { esbuild = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'web-import-guard-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const defaults = {
    'package.json': `${JSON.stringify({ name: 'fixture-root', private: true })}\n`,
    'pnpm-workspace.yaml': 'packages:\n  - apps/*\n  - packages/*\n',
    'apps/web/package.json': `${JSON.stringify({ name: 'web', private: true })}\n`,
    'apps/web/tsconfig.json': `${JSON.stringify(
      { compilerOptions: { paths: { '@/*': ['./src/*'] } } },
      null,
      2
    )}\n`,
  };
  for (const [path, content] of Object.entries({ ...defaults, ...files })) {
    const full = join(root, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  const fixtureSymlinks = {
    ...(esbuild ? { 'node_modules/esbuild': INSTALLED_ESBUILD } : {}),
    ...symlinks,
  };
  for (const [path, target] of Object.entries(fixtureSymlinks)) {
    const full = join(root, path);
    mkdirSync(dirname(full), { recursive: true });
    symlinkSync(target, full, 'dir');
  }
  return root;
}

function runGuard(root, entryPoints = ['apps/web/src/app/page.tsx'], overrides = {}) {
  return checkWebRuntimeImports({
    root,
    entryPoints: entryPoints.map(entry => (entry.startsWith('/') ? entry : join(root, entry))),
    tsconfigPath: join(root, 'apps/web/tsconfig.json'),
    ...overrides,
  });
}

function runCli(root) {
  const result = spawnSync(process.execPath, [SCRIPT], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env },
  });
  return { ...result, output: `${result.stdout ?? ''}${result.stderr ?? ''}` };
}

const nextConfig = "export default { pageExtensions: ['ts', 'tsx'] };\n";

test('CLI reports a reachable relative .js import with only a .ts sibling', t => {
  const root = createFixture(t, {
    'apps/web/next.config.mjs': nextConfig,
    'apps/web/src/app/page.tsx':
      "import { load } from '../lib/feature';\nexport default function Page() { return load(); }\n",
    'apps/web/src/lib/feature.ts':
      "import { value } from './broken.js';\nexport function load() { return value; }\n",
    'apps/web/src/lib/broken.ts': 'export const value = 1;\n',
  });
  const result = runCli(root);
  assert.equal(result.status, 1, result.output);
  assert.match(
    result.output,
    /FAIL web runtime import guard: 1 reachable relative \.js import defect/
  );
  assert.match(result.output, /importer: apps\/web\/src\/lib\/feature\.ts/);
  assert.match(result.output, /specifier: \.\/broken\.js/);
  assert.match(result.output, /typescript candidate: apps\/web\/src\/lib\/broken\.ts/);
  assert.match(
    result.output,
    /path from entry: apps\/web\/src\/app\/page\.tsx -> apps\/web\/src\/lib\/feature\.ts/
  );
  assert.match(result.output, /Not checked: any other Next build failure/);
});

test('core returns the importer, specifier, TypeScript candidate and entry witness', async t => {
  const root = createFixture(t, {
    'apps/web/src/app/page.tsx':
      "import { load } from '../lib/feature';\nexport default function Page() { return load(); }\n",
    'apps/web/src/lib/feature.ts':
      "import { value } from './broken.js';\nexport function load() { return value; }\n",
    'apps/web/src/lib/broken.ts': 'export const value = 1;\n',
  });
  const result = await runGuard(root);
  assert.equal(result.status, 'defect');
  assert.equal(result.entryCount, 1);
  assert.equal(result.checkedRequestCount, 1);
  assert.deepEqual(result.violations, [
    {
      importer: 'apps/web/src/lib/feature.ts',
      specifier: './broken.js',
      typescriptCandidate: 'apps/web/src/lib/broken.ts',
      pathFromEntry: ['apps/web/src/app/page.tsx', 'apps/web/src/lib/feature.ts'],
    },
  ]);
});

test('import type and export type requests are erased and pass', async t => {
  const root = createFixture(t, {
    'apps/web/src/app/page.tsx':
      "import type { T } from './type-only.js';\nexport type { T } from './type-only.js';\nexport default function Page(): T { throw new Error('unused'); }\n",
    'apps/web/src/type-only.ts': 'export type T = number;\n',
  });
  const result = await runGuard(root);
  assert.equal(result.status, 'pass');
  assert.equal(result.checkedRequestCount, 0);
});

test('an ordinary import used only in a type position is erased and passes', async t => {
  const root = createFixture(t, {
    'apps/web/src/app/page.tsx':
      "import { T } from './types.js';\nexport type PageType = T;\nexport default function Page() { return null; }\n",
    'apps/web/src/types.ts': 'export type T = string;\n',
  });
  const result = await runGuard(root);
  assert.equal(result.status, 'pass');
  assert.equal(result.checkedRequestCount, 0);
});

test('a mixed value and type import follows the runtime edge', async t => {
  const root = createFixture(t, {
    'apps/web/src/app/page.tsx':
      "import { type T, value } from '../broken.js';\nexport const answer: T = value;\n",
    'apps/web/src/broken.ts': 'export type T = number;\nexport const value: T = 1;\n',
  });
  const result = await runGuard(root);
  assert.equal(result.status, 'defect');
  assert.equal(result.violations[0].specifier, '../broken.js');
});

test('an unreachable defective module passes until a one-line importer change reaches it', async t => {
  const root = createFixture(t, {
    'apps/web/src/app/page.tsx': 'export default function Page() { return null; }\n',
    'apps/web/src/unreachable.ts': "import { value } from './broken.js';\nexport { value };\n",
    'apps/web/src/broken.ts': 'export const value = 1;\n',
  });
  assert.equal((await runGuard(root)).status, 'pass');

  writeFileSync(
    join(root, 'apps/web/src/app/page.tsx'),
    "import '../unreachable';\nexport default function Page() { return null; }\n"
  );
  const result = await runGuard(root);
  assert.equal(result.status, 'defect');
  assert.equal(result.violations[0].importer, 'apps/web/src/unreachable.ts');
  assert.deepEqual(result.violations[0].pathFromEntry, [
    'apps/web/src/app/page.tsx',
    'apps/web/src/unreachable.ts',
  ]);
});

test('a relative .js request whose .js file exists passes', async t => {
  const root = createFixture(t, {
    'apps/web/src/app/page.tsx':
      "import { value } from '../real.js';\nexport default function Page() { return value; }\n",
    'apps/web/src/real.js': 'export const value = 1;\n',
  });
  const result = await runGuard(root);
  assert.equal(result.status, 'pass');
  assert.equal(result.checkedRequestCount, 1);
});

test('a relative .js request is accepted when both the .js and a .ts sibling exist', async t => {
  const root = createFixture(t, {
    'apps/web/src/app/page.tsx':
      "import { value } from '../real.js';\nexport default function Page() { return value; }\n",
    'apps/web/src/real.js': 'export const value = 1;\n',
    'apps/web/src/real.ts': 'export const value = 2;\n',
  });
  const result = await runGuard(root);
  assert.equal(result.status, 'pass');
  assert.equal(result.checkedRequestCount, 1);
  assert.deepEqual(result.violations, []);
});

test('a missing .js target reports its importer and specifier as a production build failure', async t => {
  const root = createFixture(t, {
    'apps/web/next.config.mjs': nextConfig,
    'apps/web/src/app/page.tsx':
      "import { value } from './gone.js';\nexport default function Page() { return value; }\n",
  });
  const result = await runGuard(root);
  assert.equal(result.status, 'missing_target');
  assert.deepEqual(result.violations, []);
  assert.deepEqual(result.missingTargets, [
    {
      importer: 'apps/web/src/app/page.tsx',
      specifier: './gone.js',
      pathFromEntry: ['apps/web/src/app/page.tsx'],
    },
  ]);
  const cli = runCli(root);
  assert.equal(cli.status, 1, cli.output);
  assert.match(
    cli.output,
    /FAIL web runtime import guard: 1 reachable relative \.js import target/
  );
  assert.match(cli.output, /importer: apps\/web\/src\/app\/page\.tsx/);
  assert.match(cli.output, /specifier: \.\/gone\.js/);
  assert.match(
    cli.output,
    /No \.js or \.ts\/\.tsx file exists at that path; the production build would fail too\./
  );
  assert.doesNotMatch(cli.output, /INCOMPLETE CHECK/);
});

test('fails closed when esbuild cannot be resolved from apps/web', async t => {
  const root = createFixture(
    t,
    {
      'apps/web/next.config.mjs': nextConfig,
      'apps/web/src/app/page.tsx': 'export default function Page() { return null; }\n',
    },
    {},
    { esbuild: false }
  );
  const result = await runGuard(root);
  assert.equal(result.status, 'retryable');
  assert.equal(result.code, 'esbuild_unavailable');
  assert.match(result.message, /apps\/web\/package\.json/);
  assert.match(result.message, /esbuild/);
  const cli = runCli(root);
  assert.equal(cli.status, 3, cli.output);
  assert.match(cli.output, /RETRYABLE ERROR web runtime import guard:/);
  assert.match(cli.output, /cannot resolve esbuild from .*apps\/web\/package\.json/);
});

test('a reachable literal dynamic import of a missing .js with a .ts sibling fails', async t => {
  const root = createFixture(t, {
    'apps/web/src/app/page.tsx':
      "import { load } from '../lib/feature';\nexport default function Page() { return load(); }\n",
    'apps/web/src/lib/feature.ts':
      "export async function load() { return import('./dynamic.js'); }\n",
    'apps/web/src/lib/dynamic.ts': 'export const dynamic = 1;\n',
  });
  const result = await runGuard(root);
  assert.equal(result.status, 'defect');
  assert.equal(result.violations[0].specifier, './dynamic.js');
  assert.deepEqual(result.violations[0].pathFromEntry, [
    'apps/web/src/app/page.tsx',
    'apps/web/src/lib/feature.ts',
  ]);
});

test('tsconfig paths aliases are followed through to a defective module', async t => {
  const root = createFixture(t, {
    'apps/web/src/app/page.tsx':
      "import { load } from '@/lib/feature';\nexport default function Page() { return load(); }\n",
    'apps/web/src/lib/feature.ts':
      "import { value } from './broken.js';\nexport function load() { return value; }\n",
    'apps/web/src/lib/broken.ts': 'export const value = 1;\n',
  });
  const result = await runGuard(root);
  assert.equal(result.status, 'defect');
  assert.equal(result.violations[0].importer, 'apps/web/src/lib/feature.ts');
});

test('workspace package exact and wildcard exports are followed', async t => {
  const root = createFixture(
    t,
    {
      'packages/pkg/package.json': `${JSON.stringify({
        name: '@fixture/pkg',
        type: 'module',
        exports: { '.': './src/index.ts', './*': './src/*.ts' },
      })}\n`,
      'packages/pkg/src/index.ts': "export { value } from './broken.js';\n",
      'packages/pkg/src/broken.ts': 'export const value = 1;\n',
      'packages/pkg/src/clean.ts': 'export const clean = 1;\n',
      'apps/web/src/app/page.tsx':
        "import { clean } from '@fixture/pkg/clean';\nexport default function Page() { return clean; }\n",
    },
    { 'node_modules/@fixture/pkg': '../../packages/pkg' }
  );
  const clean = await runGuard(root);
  assert.equal(clean.status, 'pass', JSON.stringify(clean));

  writeFileSync(
    join(root, 'apps/web/src/app/page.tsx'),
    "import { value } from '@fixture/pkg';\nexport default function Page() { return value; }\n"
  );
  const wildcard = await runGuard(root);
  assert.equal(wildcard.status, 'defect');
  assert.equal(wildcard.violations[0].importer, 'packages/pkg/src/index.ts');
  assert.equal(wildcard.violations[0].specifier, './broken.js');
});

test('a relative import across workspaces is followed', async t => {
  const root = createFixture(t, {
    'packages/other/package.json': `${JSON.stringify({ name: '@fixture/other' })}\n`,
    'packages/other/src/file.ts': "import { value } from './broken.js';\nexport { value };\n",
    'packages/other/src/broken.ts': 'export const value = 1;\n',
    'apps/web/src/app/page.tsx':
      "import { value } from '../../../../packages/other/src/file';\nexport default function Page() { return value; }\n",
  });
  const result = await runGuard(root);
  assert.equal(result.status, 'defect');
  assert.equal(result.violations[0].importer, 'packages/other/src/file.ts');
});

test('transitive re-exports are followed', async t => {
  const root = createFixture(t, {
    'apps/web/src/app/page.tsx':
      "import { value } from '../barrel';\nexport default function Page() { return value; }\n",
    'apps/web/src/barrel.ts': "export * from './deep.js';\n",
    'apps/web/src/deep.ts': 'export const value = 1;\n',
  });
  const result = await runGuard(root);
  assert.equal(result.status, 'defect');
  assert.equal(result.violations[0].importer, 'apps/web/src/barrel.ts');
  assert.equal(result.violations[0].specifier, './deep.js');
});

test('a module cycle terminates and reports a defect inside the cycle', async t => {
  const root = createFixture(t, {
    'apps/web/src/app/page.tsx':
      "import { a } from '../cycle-a';\nexport default function Page() { return a; }\n",
    'apps/web/src/cycle-a.ts': "import { b } from './cycle-b';\nexport const a = b;\n",
    'apps/web/src/cycle-b.ts': "import { a } from './cycle-a';\nexport const b = a;\n",
  });
  assert.equal((await runGuard(root)).status, 'pass');

  writeFileSync(
    join(root, 'apps/web/src/cycle-b.ts'),
    "import { a } from './cycle-a';\nimport { value } from './broken.js';\nexport const b = value || a;\n"
  );
  writeFileSync(join(root, 'apps/web/src/broken.ts'), 'export const value = 1;\n');
  const result = await runGuard(root);
  assert.equal(result.status, 'defect');
  assert.equal(result.violations[0].importer, 'apps/web/src/cycle-b.ts');
});

test('builtins, third-party packages and non-code assets are externalized', async t => {
  const root = createFixture(t, {
    'apps/web/src/app/page.tsx': [
      "import fs from 'node:fs';",
      "import { z } from 'zod';",
      "import './globals.css';",
      "import data from './data.json';",
      'export default function Page() { return [fs, z, data]; }',
      '',
    ].join('\n'),
    'apps/web/src/globals.css': 'body { color: red; }\n',
    'apps/web/src/data.json': '{}\n',
  });
  const result = await runGuard(root);
  assert.equal(result.status, 'pass');
});

test('a graph that cannot be built is an incomplete check, distinct from a defect', async t => {
  const root = createFixture(t, {
    'apps/web/next.config.mjs': nextConfig,
    'apps/web/src/app/page.tsx':
      "import { gone } from './missing-module';\nexport default function Page() { return gone; }\n",
  });
  const core = await runGuard(root);
  assert.equal(core.status, 'incomplete');
  assert.equal(core.code, 'graph_build_failed');
  assert.notEqual(core.status, 'defect');

  const cli = runCli(root);
  assert.equal(cli.status, 2, cli.output);
  assert.match(cli.output, /INCOMPLETE CHECK web runtime import guard:/);
  assert.doesNotMatch(cli.output, /^FAIL web runtime import guard:/m);
});

test('zero discovered production entries is an incomplete check', async t => {
  const root = createFixture(t, {
    'apps/web/next.config.mjs': nextConfig,
  });
  const result = await checkWebRuntimeImports({
    root,
    entryPoints: [],
    tsconfigPath: join(root, 'apps/web/tsconfig.json'),
  });
  assert.equal(result.status, 'incomplete');
  assert.equal(result.code, 'no_entries');
});

test('a broken or unsupported Next configuration is an incomplete check', async t => {
  const root = createFixture(t, {
    'apps/web/next.config.mjs':
      "export default { pageExtensions: ['ts', 'tsx'], turbopack: { resolveAlias: { '@': './src' } } };\n",
    'apps/web/src/app/page.tsx': 'export default function Page() { return null; }\n',
  });
  const cli = runCli(root);
  assert.equal(cli.status, 2, cli.output);
  assert.match(cli.output, /INCOMPLETE CHECK web runtime import guard:/);
  assert.match(cli.output, /turbopack\.resolveAlias/);
  assert.doesNotMatch(cli.output, /^FAIL web runtime import guard:/m);

  const throwing = createFixture(t, {
    'apps/web/next.config.mjs': "throw new Error('broken config');\n",
    'apps/web/src/app/page.tsx': 'export default function Page() { return null; }\n',
  });
  const thrown = runCli(throwing);
  assert.equal(thrown.status, 2, thrown.output);
  assert.match(thrown.output, /INCOMPLETE CHECK web runtime import guard:/);
  assert.match(thrown.output, /broken config/);
});

test('Next config discovery reads page extensions and rejects root mismatches', async t => {
  const root = createFixture(t, {
    'apps/web/next.config.mjs':
      "export default { pageExtensions: ['js', 'jsx'], turbopack: { root: import.meta.dirname + '/../..' } };\n",
    'apps/web/src/app/page.jsx': 'export default function Page() { return null; }\n',
    'apps/web/src/proxy.jsx': 'export function proxy() {}\n',
  });
  const config = await loadWebNextConfig(root);
  assert.deepEqual(config.pageExtensions, ['js', 'jsx']);
  const entries = discoverWebEntries({ root, pageExtensions: config.pageExtensions });
  assert.deepEqual(entries, [
    join(root, 'apps/web/src/app/page.jsx'),
    join(root, 'apps/web/src/proxy.jsx'),
  ]);

  const mismatched = createFixture(t, {
    'apps/web/next.config.mjs':
      "export default { pageExtensions: ['ts'], turbopack: { root: '/elsewhere' } };\n",
    'apps/web/src/app/page.tsx': 'export default function Page() { return null; }\n',
  });
  await assert.rejects(() => loadWebNextConfig(mismatched), /not the inspected root/);
});
