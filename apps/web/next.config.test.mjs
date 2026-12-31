import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

import { buildAiGatewayRewrites } from './ai-gateway-rewrites.mjs';
import { FOREIGN_RSC_REWRITE } from './foreign-rsc-rewrite.mjs';

const stubs = {
  fs: [
    'data:text/javascript,',
    'const lfs=()=>globalThis.__nextConfigLfs??{stats:{size:2048},text:""};',
    'export function statSync(){return lfs().stats}',
    'export function readFileSync(){return lfs().text}',
  ].join(''),
  '@sentry/nextjs/config':
    'data:text/javascript,export function withSentryConfig(c,o){return {...c,__sentryWrapped:true,__sentryConfig:o}}',
  '@next/mdx': 'data:text/javascript,export default function createMDX(){return c=>c}',
  '@next/bundle-analyzer': 'data:text/javascript,export default function analyze(){return c=>c}',
};

registerHooks({
  resolve(specifier, context, nextResolve) {
    const url = stubs[specifier];
    return url ? { url, shortCircuit: true } : nextResolve(specifier, context);
  },
});

const ENV_KEYS = [
  'NODE_ENV',
  'VERCEL',
  'VERCEL_ENV',
  'VERCEL_TARGET_ENV',
  'ANALYZE',
  'APP_URL_OVERRIDE',
  'CI',
  'CI_SKIP_NEXT_TYPECHECK',
  'CI_SKIP_SENTRY',
  'SENTRY_ORG',
  'SENTRY_PROJECT',
  'SENTRY_AUTH_TOKEN',
  'CI_VERIFY_LFS_POINTER',
  'AI_GATEWAY_URL',
  'KILO_PORT_OFFSET',
];
const configURL = pathToFileURL(join(import.meta.dirname, 'next.config.mjs')).href;

let caseIndex = 0;

async function withIsolatedEnv(env, run) {
  const saved = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
  for (const key of ENV_KEYS) delete process.env[key];
  Object.assign(process.env, env);
  try {
    return await run();
  } finally {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
}

async function loadConfig(env, lfs) {
  const hadLfs = Object.hasOwn(globalThis, '__nextConfigLfs');
  const savedLfs = globalThis.__nextConfigLfs;
  if (lfs === undefined) delete globalThis.__nextConfigLfs;
  else globalThis.__nextConfigLfs = lfs;
  try {
    return await withIsolatedEnv(env, async () => {
      const { default: nextConfig } = await import(`${configURL}?case=${caseIndex++}`);
      return nextConfig;
    });
  } finally {
    if (hadLfs) globalThis.__nextConfigLfs = savedLfs;
    else delete globalThis.__nextConfigLfs;
  }
}

const buildErrorCases = [
  [
    'hosted Vercel production',
    { NODE_ENV: 'production', VERCEL: '1', VERCEL_ENV: 'production' },
    true,
  ],
  ['hosted Vercel preview', { NODE_ENV: 'production', VERCEL: '1', VERCEL_ENV: 'preview' }, true],
  ['GitHub Actions CI production', { NODE_ENV: 'production', VERCEL_ENV: 'production' }, false],
  ['GitHub Actions CI build skip', { NODE_ENV: 'production', CI_SKIP_NEXT_TYPECHECK: '1' }, true],
  ['non-1 CI_SKIP_NEXT_TYPECHECK', { NODE_ENV: 'production', CI_SKIP_NEXT_TYPECHECK: '0' }, false],
  ['local production', { NODE_ENV: 'production' }, false],
  ['non-1 VERCEL', { NODE_ENV: 'production', VERCEL: '0', VERCEL_ENV: 'production' }, false],
  ['local development', { NODE_ENV: 'development' }, false],
];

for (const [name, env, expected] of buildErrorCases) {
  test(`${name} sets typescript.ignoreBuildErrors to ${expected}`, async () => {
    const config = await loadConfig(env);
    assert.equal(config.typescript?.ignoreBuildErrors, expected);
  });
}

const sentryCases = [
  [
    'production wraps Sentry',
    {
      NODE_ENV: 'production',
      SENTRY_ORG: 'kilo',
      SENTRY_PROJECT: 'web',
      SENTRY_AUTH_TOKEN: 'token',
    },
    true,
  ],
  ['development leaves Sentry unwrapped', { NODE_ENV: 'development' }, false],
  [
    'CI_SKIP_SENTRY without a token skips Sentry',
    { NODE_ENV: 'production', CI_SKIP_SENTRY: '1' },
    false,
  ],
  [
    'CI_SKIP_SENTRY with a token keeps Sentry',
    {
      NODE_ENV: 'production',
      CI_SKIP_SENTRY: '1',
      SENTRY_AUTH_TOKEN: 'token',
    },
    true,
  ],
  ['non-1 CI_SKIP_SENTRY keeps Sentry', { NODE_ENV: 'production', CI_SKIP_SENTRY: '0' }, true],
  [
    'CI disables Sentry silent mode',
    {
      NODE_ENV: 'production',
      CI: '1',
      SENTRY_ORG: 'kilo',
      SENTRY_PROJECT: 'web',
      SENTRY_AUTH_TOKEN: 'token',
    },
    true,
  ],
];

for (const [name, env, expected] of sentryCases) {
  test(`${name}`, async () => {
    const config = await loadConfig(env);
    assert.equal(config.__sentryWrapped === true, expected);
    if (expected) {
      assert.deepEqual(config.__sentryConfig, {
        org: env.SENTRY_ORG,
        project: env.SENTRY_PROJECT,
        authToken: env.SENTRY_AUTH_TOKEN,
        silent: !env.CI,
        bundleSizeOptimizations: {
          excludeDebugStatements: true,
        },
        telemetry: false,
      });
    }
  });
}

const validPointer = [
  'version https://git-lfs.github.com/spec/v1',
  `oid sha256:${'a'.repeat(64)}`,
  'size 2048',
  '',
].join('\n');
const pointerFile = { stats: { size: 130 }, text: validPointer };

test('CI_VERIFY_LFS_POINTER accepts a valid Git LFS pointer', async () => {
  await loadConfig({ NODE_ENV: 'production', CI_VERIFY_LFS_POINTER: '1' }, pointerFile);
});

test('CI_VERIFY_LFS_POINTER rejects corrupt, small, or missing LFS pointers', async () => {
  await assert.rejects(
    loadConfig(
      { NODE_ENV: 'production', CI_VERIFY_LFS_POINTER: '1' },
      { stats: { size: 130 }, text: 'not an lfs pointer\n' }
    ),
    /not a valid Git LFS pointer/
  );
  await assert.rejects(
    loadConfig(
      { NODE_ENV: 'production', CI_VERIFY_LFS_POINTER: '1' },
      { stats: { size: 130 }, text: validPointer.replace('size 2048', 'size 512') }
    ),
    /not a valid Git LFS pointer/
  );
  await assert.rejects(
    loadConfig(
      { NODE_ENV: 'production', CI_VERIFY_LFS_POINTER: '1' },
      { stats: undefined, text: '' }
    ),
    /was not found in LFS/
  );
});

test('without CI_VERIFY_LFS_POINTER a small pointer file still throws', async () => {
  await assert.rejects(loadConfig({ NODE_ENV: 'production' }, pointerFile), /was not found in LFS/);
});

test('traces config/env manifests into serverless bundles', async () => {
  const nextConfig = await loadConfig({ NODE_ENV: 'production' });
  const includes = nextConfig.outputFileTracingIncludes?.['/**'] ?? [];
  assert.ok(
    includes.includes('../../config/env/*.yaml'),
    'missing config/env/*.yaml in outputFileTracingIncludes'
  );
});

test('serves /.well-known/atproto-did as text/plain', async () => {
  const { default: nextConfig } = await import(`${configURL}?case=${caseIndex++}`);
  const rules = await nextConfig.headers();
  const rule = rules.find(entry => entry.source === '/.well-known/atproto-did');
  assert.ok(rule, 'missing header rule for /.well-known/atproto-did');
  const contentType = rule.headers.find(header => header.key.toLowerCase() === 'content-type');
  assert.equal(contentType?.value, 'text/plain; charset=utf-8');
});

test('rewrites foreign RSC requests to /api/foreign-rsc after gateway rewrites', async () => {
  const env = { NODE_ENV: 'production' };
  const nextConfig = await loadConfig(env);
  const { beforeFiles } = await withIsolatedEnv(env, () => nextConfig.rewrites());
  const expectedGateway = buildAiGatewayRewrites(env);

  assert.equal(beforeFiles.length, expectedGateway.length + 1);
  assert.deepEqual(beforeFiles.slice(0, expectedGateway.length), expectedGateway);
  assert.deepEqual(beforeFiles[expectedGateway.length], FOREIGN_RSC_REWRITE);
});

test('no static Cache-Control header rule can override /api/foreign-rsc no-store', async () => {
  const rscHas = FOREIGN_RSC_REWRITE.has.find(
    entry => entry.type === 'header' && entry.key.toLowerCase() === 'rsc'
  );
  assert.ok(rscHas, 'FOREIGN_RSC_REWRITE must match an rsc header');
  const nextConfig = await loadConfig({ NODE_ENV: 'production' });
  const rules = await nextConfig.headers();
  for (const rule of rules) {
    const cacheControl = rule.headers.find(header => header.key.toLowerCase() === 'cache-control');
    if (!cacheControl || cacheControl.value.toLowerCase().includes('no-store')) continue;
    const excludesRsc = (rule.missing ?? []).some(
      entry =>
        entry.type === 'header' && entry.key.toLowerCase() === 'rsc' && entry.value === rscHas.value
    );
    assert.ok(
      excludesRsc,
      `headers() rule for ${rule.source} sets Cache-Control without excluding RSC: ${rscHas.value}`
    );
  }
});

test('redirects /organizations/:id/subscription to /organizations/:id/subscriptions', async () => {
  const nextConfig = await loadConfig({ NODE_ENV: 'production' });
  const rules = await nextConfig.redirects();
  const rule = rules.find(entry => entry.source === '/organizations/:id/subscription');
  assert.ok(rule, 'missing redirect rule for /organizations/:id/subscription');
  assert.equal(rule.destination, '/organizations/:id/subscriptions');
  assert.equal(rule.permanent, true);
});

test('redirects /organizations/:id/usage to /organizations/:id/usage-details', async () => {
  const nextConfig = await loadConfig({ NODE_ENV: 'production' });
  const rules = await nextConfig.redirects();
  const rule = rules.find(entry => entry.source === '/organizations/:id/usage');
  assert.ok(rule, 'missing redirect rule for /organizations/:id/usage');
  assert.equal(rule.destination, '/organizations/:id/usage-details');
  assert.equal(rule.permanent, true);
});

test('active Next.js apps resolve one catalog-honored Next.js version in the lockfile', () => {
  const repoRoot = join(import.meta.dirname, '../..');
  const workspace = readFileSync(join(repoRoot, 'pnpm-workspace.yaml'), 'utf8');
  const catalogSection = workspace.slice(
    workspace.indexOf('\ncatalog:'),
    workspace.indexOf('\ncatalogs:')
  );
  const overridesSection = workspace.slice(
    workspace.indexOf('\noverrides:'),
    workspace.indexOf('\npackageExtensions:')
  );
  const catalogNext = /^ {2}next: (\S+)$/m.exec(catalogSection)?.[1];
  assert.ok(catalogNext, 'pnpm-workspace.yaml catalog.next is missing');
  assert.equal(
    /^ {2}next: 'catalog:'$/m.test(overridesSection),
    true,
    'overrides.next must use catalog:'
  );

  for (const manifestPath of [
    'apps/web/package.json',
    'apps/ai-gateway/package.json',
    'apps/ai-gateway-secure-proxy/package.json',
  ]) {
    const manifest = JSON.parse(readFileSync(join(repoRoot, manifestPath), 'utf8'));
    assert.equal(
      manifest.dependencies.next,
      catalogNext,
      `${manifestPath} next pin drifted from catalog`
    );
  }

  const lockfile = readFileSync(join(repoRoot, 'pnpm-lock.yaml'), 'utf8');
  const importerNext = [
    ...lockfile.matchAll(/^ {6}next:\n {8}specifier: (\S+)\n {8}version: ([^( \n]+)/gm),
  ];
  assert.ok(importerNext.length > 0, 'no Next.js importers found in pnpm-lock.yaml');
  for (const [, specifier, version] of importerNext) {
    assert.equal(specifier, catalogNext, 'lockfile importer next specifier drifted from catalog');
    assert.equal(version, catalogNext, 'lockfile importer next version drifted from catalog');
  }
  const nextFamilyVersions = new Set(
    [...lockfile.matchAll(/^ {2}'(@next\/(?:env|swc-[^@]+))@([^']+)':$/gm)].map(
      ([, name, version]) => {
        assert.equal(name.startsWith('@next/'), true);
        return version;
      }
    )
  );
  assert.deepEqual(
    [...nextFamilyVersions],
    [catalogNext],
    'lockfile Next.js platform packages drifted'
  );
});
