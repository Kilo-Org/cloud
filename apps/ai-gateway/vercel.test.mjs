import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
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

test('emits wildcard CORS headers on public gateway routes and excludes internal routes', async () => {
  const require = createRequire(import.meta.url);
  const { pathToRegexp } = require('next/dist/compiled/path-to-regexp');
  const { default: nextConfig } = await import('./next.config.mjs');
  const rules = await nextConfig.headers();
  const headersForPath = pathname => {
    const matched = {};
    for (const rule of rules) {
      if (pathToRegexp(rule.source).test(pathname)) {
        for (const header of rule.headers) {
          matched[header.key.toLowerCase()] = header.value;
        }
      }
    }
    return matched;
  };

  for (const pathname of [
    '/.well-known/oauth-protected-resource',
    '/.well-known/oauth-protected-resource/api/v1/chat/completions',
    '/.well-known/oauth-protected-resource/api/v1/profile',
    '/api/v1/openapi.json',
    '/api/v1/chat/completions',
    '/api/v1/responses',
    '/api/v1/messages',
    '/api/v1/models',
    '/api/v1/profile',
    '/api/v1beta/models/gemini-2.5-pro:generateContent',
  ]) {
    const headers = headersForPath(pathname);
    assert.equal(headers['access-control-allow-origin'], '*', pathname);
    assert.equal(headers['access-control-allow-methods'], 'GET, POST, OPTIONS', pathname);
    assert.equal(
      headers['access-control-allow-headers'],
      'Authorization, Content-Type, Accept, X-KiloCode-OrganizationId, *',
      pathname
    );
    assert.match(headers['access-control-expose-headers'] ?? '', /WWW-Authenticate/, pathname);
    assert.match(headers['access-control-expose-headers'] ?? '', /x-kilo-resolved-model/, pathname);
    assert.match(
      headers['access-control-expose-headers'] ?? '',
      /x-kilo-credits-fallback/,
      pathname
    );
    assert.match(headers['access-control-expose-headers'] ?? '', /retry-after-ms/, pathname);
    assert.match(headers['access-control-expose-headers'] ?? '', /request-id/, pathname);
    assert.equal(headers['access-control-allow-credentials'], undefined, pathname);
  }

  for (const pathname of [
    '/api/v1/internal',
    '/api/v1/internal/auto-routing/denied-models',
    '/api/v1/internal/benchmark/case-inference',
    '/.well-known/oauth-protected-resource/api/v1/internal/benchmark/case-inference',
    '/.well-known/oauth-protected-resource/api/v1/internal/auto-routing/denied-models',
  ]) {
    const headers = headersForPath(pathname);
    assert.equal(headers['access-control-allow-origin'], undefined, pathname);
    assert.equal(headers['access-control-allow-methods'], undefined, pathname);
    assert.equal(headers['x-content-type-options'], 'nosniff', pathname);
  }
});

const configTargets = [
  [
    'hosted Vercel production',
    { NODE_ENV: 'production', VERCEL: '1', VERCEL_ENV: 'production' },
    { ignoreBuildErrors: true, removeConsole: { exclude: ['error', 'warn', 'info', 'log'] } },
  ],
  [
    'hosted Vercel preview',
    { NODE_ENV: 'production', VERCEL: '1', VERCEL_ENV: 'preview' },
    { ignoreBuildErrors: true, removeConsole: { exclude: ['error', 'warn', 'info', 'log'] } },
  ],
  [
    'GitHub Actions CI production',
    { NODE_ENV: 'production', VERCEL_ENV: 'production' },
    { ignoreBuildErrors: false, removeConsole: { exclude: ['error', 'warn', 'info', 'log'] } },
  ],
  [
    'local production',
    { NODE_ENV: 'production' },
    { ignoreBuildErrors: false, removeConsole: { exclude: ['error', 'warn', 'info', 'log'] } },
  ],
  [
    'non-1 VERCEL',
    { NODE_ENV: 'production', VERCEL: '0', VERCEL_ENV: 'production' },
    { ignoreBuildErrors: false, removeConsole: { exclude: ['error', 'warn', 'info', 'log'] } },
  ],
  [
    'local development',
    { NODE_ENV: 'development' },
    { ignoreBuildErrors: false, removeConsole: false },
  ],
];

for (const [name, env, expected] of configTargets) {
  test(`${name} configures typescript.ignoreBuildErrors and compiler.removeConsole`, () => {
    const config = JSON.parse(
      execFileSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          "const {default:c}=await import('./next.config.mjs'); console.log(JSON.stringify({ignoreBuildErrors:c.typescript?.ignoreBuildErrors,removeConsole:c.compiler?.removeConsole}));",
        ],
        { cwd: import.meta.dirname, env: { PATH: process.env.PATH, ...env }, encoding: 'utf8' }
      )
    );
    assert.deepEqual(config, expected);
  });
}

const sentryConfigScript = [
  "import { registerHooks } from 'node:module';",
  'registerHooks({',
  '  resolve(specifier, context, nextResolve) {',
  "    if (specifier === '@sentry/nextjs/config') {",
  '      return {',
  "        url: 'data:text/javascript,export function withSentryConfig(c,o){return {...c,__sentryWrapped:true,__sentryConfig:o}}',",
  '        shortCircuit: true,',
  '      };',
  '    }',
  '    return nextResolve(specifier, context);',
  '  },',
  '});',
  "const { default: config } = await import('./next.config.mjs');",
  'console.log(JSON.stringify({ wrapped: config.__sentryWrapped === true, options: config.__sentryConfig }));',
].join('\n');

function loadSentryConfig(env) {
  return JSON.parse(
    execFileSync(process.execPath, ['--input-type=module', '-e', sentryConfigScript], {
      cwd: import.meta.dirname,
      env: { PATH: process.env.PATH, ...env },
      encoding: 'utf8',
    })
  );
}

const sentryCases = [
  [
    'production wraps Sentry',
    {
      NODE_ENV: 'production',
      SENTRY_ORG: 'kilo',
      SENTRY_PROJECT: 'ai-gateway',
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
    { NODE_ENV: 'production', CI_SKIP_SENTRY: '1', SENTRY_AUTH_TOKEN: 'token' },
    true,
  ],
  ['non-1 CI_SKIP_SENTRY keeps Sentry', { NODE_ENV: 'production', CI_SKIP_SENTRY: '0' }, true],
  [
    'CI disables Sentry silent mode',
    {
      NODE_ENV: 'production',
      CI: '1',
      SENTRY_ORG: 'kilo',
      SENTRY_PROJECT: 'ai-gateway',
      SENTRY_AUTH_TOKEN: 'token',
    },
    true,
  ],
];

for (const [name, env, expected] of sentryCases) {
  test(`${name}`, () => {
    const config = loadSentryConfig(env);
    assert.equal(config.wrapped, expected);
    if (expected) {
      assert.deepEqual(
        config.options,
        JSON.parse(
          JSON.stringify({
            org: env.SENTRY_ORG,
            project: env.SENTRY_PROJECT,
            authToken: env.SENTRY_AUTH_TOKEN,
            silent: !env.CI,
            bundleSizeOptimizations: {
              excludeDebugStatements: true,
            },
            telemetry: false,
          })
        )
      );
    }
  });
}
