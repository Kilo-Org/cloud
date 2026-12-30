import assert from 'node:assert/strict';
import test from 'node:test';

const ENV_KEYS = ['NODE_ENV', 'VERCEL', 'VERCEL_ENV', 'CI_SKIP_NEXT_TYPECHECK'];
const configURL = new URL('./next.config.mjs', import.meta.url).href;

let caseIndex = 0;

async function loadConfig(env) {
  const saved = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
  for (const key of ENV_KEYS) delete process.env[key];
  Object.assign(process.env, env);
  try {
    const { default: nextConfig } = await import(`${configURL}?case=${caseIndex++}`);
    return nextConfig;
  } finally {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
}

const skipTypecheckCases = [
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

for (const [name, env, expected] of skipTypecheckCases) {
  test(`${name} sets typescript.ignoreBuildErrors to ${expected}`, async () => {
    const config = await loadConfig(env);
    assert.equal(config.typescript?.ignoreBuildErrors, expected);
  });
}
