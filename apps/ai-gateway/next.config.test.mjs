import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

const sentryStub = [
  'data:text/javascript,',
  'export function withSentryConfig(c){return {...c,__sentryWrapped:true}}',
].join('');

registerHooks({
  resolve(specifier, context, nextResolve) {
    return specifier === '@sentry/nextjs/config'
      ? { url: sentryStub, shortCircuit: true }
      : nextResolve(specifier, context);
  },
});

const ENV_KEYS = [
  'NODE_ENV',
  'CI',
  'CI_SKIP_SENTRY',
  'SENTRY_AUTH_TOKEN',
  'SENTRY_ORG',
  'SENTRY_PROJECT',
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

async function loadConfig(env) {
  return withIsolatedEnv(env, async () => {
    const { default: nextConfig } = await import(`${configURL}?case=${caseIndex++}`);
    return nextConfig;
  });
}

const sentryCases = [
  ['production wraps Sentry', { NODE_ENV: 'production' }, true],
  ['development leaves Sentry unwrapped', { NODE_ENV: 'development' }, false],
  [
    'CI_SKIP_SENTRY without a token skips Sentry',
    { NODE_ENV: 'production', CI_SKIP_SENTRY: '1' },
    false,
  ],
  [
    'CI_SKIP_SENTRY with a token keeps Sentry',
    { NODE_ENV: 'production', CI_SKIP_SENTRY: '1', SENTRY_AUTH_TOKEN: 'token' },
    true,
  ],
  ['non-1 CI_SKIP_SENTRY keeps Sentry', { NODE_ENV: 'production', CI_SKIP_SENTRY: '0' }, true],
];

for (const [name, env, expected] of sentryCases) {
  test(`${name}`, async () => {
    const config = await loadConfig(env);
    assert.equal(config.__sentryWrapped === true, expected);
  });
}
