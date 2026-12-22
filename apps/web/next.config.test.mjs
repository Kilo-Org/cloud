import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

const stubs = {
  fs: 'data:text/javascript,export function statSync(){return {size:2048}}',
  '@sentry/nextjs/config': 'data:text/javascript,export function withSentryConfig(c){return c}',
  '@next/mdx': 'data:text/javascript,export default function createMDX(){return c=>c}',
  '@next/bundle-analyzer': 'data:text/javascript,export default function analyze(){return c=>c}',
};

// Jest resolves the config through its own module loader with these
// dependencies available; only Node's native test runner needs the ESM stubs.
if (typeof globalThis.test !== 'function') {
  registerHooks({
    resolve(specifier, context, nextResolve) {
      const url = stubs[specifier];
      return url ? { url, shortCircuit: true } : nextResolve(specifier, context);
    },
  });
} else {
  const fs = process.getBuiltinModule('node:fs');
  const statSync = fs.statSync;
  fs.statSync = (path, options) =>
    String(path).endsWith('kilo-anim.mp4') ? { size: 2048 } : statSync(path, options);
}

const ENV_KEYS = ['NODE_ENV', 'VERCEL', 'VERCEL_ENV', 'ANALYZE', 'APP_URL_OVERRIDE'];
const configURL = pathToFileURL(join(import.meta.dirname, 'next.config.mjs')).href;

let caseIndex = 0;

function resetJestModules() {
  if (typeof jest !== 'undefined' && typeof jest.resetModules === 'function') {
    jest.resetModules();
  }
}

async function loadIgnoreBuildErrors(env) {
  const saved = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
  for (const key of ENV_KEYS) delete process.env[key];
  Object.assign(process.env, env);
  try {
    resetJestModules();
    const { default: nextConfig } = await import(`${configURL}?case=${caseIndex++}`);
    return nextConfig.typescript?.ignoreBuildErrors;
  } finally {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
}

const cases = [
  [
    'hosted Vercel production',
    { NODE_ENV: 'production', VERCEL: '1', VERCEL_ENV: 'production' },
    true,
  ],
  ['hosted Vercel preview', { NODE_ENV: 'production', VERCEL: '1', VERCEL_ENV: 'preview' }, true],
  ['GitHub Actions CI production', { NODE_ENV: 'production', VERCEL_ENV: 'production' }, false],
  ['local production', { NODE_ENV: 'production' }, false],
  ['non-1 VERCEL', { NODE_ENV: 'production', VERCEL: '0', VERCEL_ENV: 'production' }, false],
  ['local development', { NODE_ENV: 'development' }, false],
];

for (const [name, env, expected] of cases) {
  test(`${name} sets typescript.ignoreBuildErrors to ${expected}`, async () => {
    assert.equal(await loadIgnoreBuildErrors(env), expected);
  });
}

test('redirects /organizations/:id/usage to /organizations/:id/usage-details', async () => {
  const saved = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
  for (const key of ENV_KEYS) delete process.env[key];
  try {
    resetJestModules();
    const { default: nextConfig } = await import(`${configURL}?case=${caseIndex++}`);
    const redirects = await nextConfig.redirects();
    assert.deepEqual(
      redirects.find(rule => rule.source === '/organizations/:id/usage'),
      {
        source: '/organizations/:id/usage',
        destination: '/organizations/:id/usage-details',
        permanent: true,
      }
    );
  } finally {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
});
