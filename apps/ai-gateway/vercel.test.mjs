import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const targets = [
  ['unknown target', {}],
  ['CI staging target', { TARGET_ENVIRONMENT: 'staging' }],
  ['hosted staging target', { VERCEL_TARGET_ENV: 'staging', VERCEL_ENV: 'preview' }],
  [
    'hosted staging with the legacy queue selector',
    { VERCEL_TARGET_ENV: 'staging', VERCEL_ENV: 'preview', USAGE_QUEUE_TRANSPORT: 'vercel' },
  ],
  ['CI production target', { TARGET_ENVIRONMENT: 'production' }],
  ['hosted production', { VERCEL_TARGET_ENV: 'production', VERCEL_ENV: 'production' }],
  ['preview target', { VERCEL_TARGET_ENV: 'preview', VERCEL_ENV: 'preview' }],
];

for (const [name, env] of targets) {
  test(`${name} builds the ordinary gateway without queue callbacks or triggers`, () => {
    const config = JSON.parse(
      execFileSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          "const {config}=await import('./vercel.mjs'); console.log(JSON.stringify(config));",
        ],
        { cwd: import.meta.dirname, env: { PATH: process.env.PATH, ...env }, encoding: 'utf8' }
      )
    );
    assert.deepEqual(config, {
      buildCommand: 'pnpm run build',
      regions: ['fra1', 'sfo1'],
      skipMiddlewareRequestBody: true,
    });
  });
}

test('the build script runs the migration hook and then only the Next build', () => {
  const manifest = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'));
  // The hook prints one line and exits 0 unless the project's production environment holds the
  // writer token, so the ordinary build is the Next build alone.
  assert.equal(
    manifest.scripts.build,
    'node ../../scripts/secrets-migration/batch-copy/vercel-export-build.mjs kilocode-ai-gateway && next build'
  );
});

test('the build inlines the bearer-only authentication setting', async () => {
  const { default: nextConfig } = await import('./next.config.mjs');
  assert.equal(nextConfig.env?.KILO_BROWSER_SESSIONS, 'disabled');
});

test('the build inlines the STS workload of its Vercel identity', async () => {
  const { default: nextConfig } = await import('./next.config.mjs');
  assert.equal(nextConfig.env?.KILO_STS_WORKLOAD, 'ai-gateway');
});
