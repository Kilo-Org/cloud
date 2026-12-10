import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';

const targets = [
  ['unknown target', {}],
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

test('the build inlines the bearer-only authentication setting', async () => {
  const { default: nextConfig } = await import('./next.config.mjs');
  assert.equal(nextConfig.env?.KILO_BROWSER_SESSIONS, 'disabled');
});

test('the build inlines the STS workload of its Vercel identity', async () => {
  const { default: nextConfig } = await import('./next.config.mjs');
  assert.equal(nextConfig.env?.KILO_STS_WORKLOAD, 'ai-gateway');
});

test('refuses the retired staging target in vercel.mjs and next.config.mjs with or without VERCEL', () => {
  for (const mod of ['./vercel.mjs', './next.config.mjs']) {
    for (const extra of [{ VERCEL: '1' }, {}]) {
      assert.throws(
        () =>
          execFileSync(process.execPath, ['--input-type=module', '-e', `await import('${mod}');`], {
            cwd: import.meta.dirname,
            env: { PATH: process.env.PATH, VERCEL_TARGET_ENV: 'staging', ...extra },
            encoding: 'utf8',
            stdio: 'pipe',
          }),
        /The staging Vercel target is retired/
      );
    }
  }
});
