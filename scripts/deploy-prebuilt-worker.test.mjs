import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import {
  isTransientWranglerFailure,
  runPrebuiltDeploy,
  runWranglerDeployWithRetry,
  wranglerConfigFromArgs,
  wranglerEnvironmentFromArgs,
} from './ci/deploy-prebuilt-worker.mjs';
import { formatSnapshot, generateRoutingSnapshot } from './ci/check-worker-routing.mjs';

test('isTransientWranglerFailure classifies transient Cloudflare metadata/5xx vs deterministic 4xx', () => {
  assert.equal(
    isTransientWranglerFailure(
      '✘ [ERROR] Error Occurred: Unable to fetch bindings, routes, or services metadata from the dashboard. Please try again later.'
    ),
    true
  );
  assert.equal(isTransientWranglerFailure('HTTP 503 Service Unavailable'), true);
  assert.equal(isTransientWranglerFailure('fetch failed: ECONNRESET'), true);
  assert.equal(isTransientWranglerFailure('HTTP 403 Forbidden: Authentication error'), false);
  assert.equal(isTransientWranglerFailure('Invalid access token'), false);
  assert.equal(isTransientWranglerFailure('SyntaxError: Unexpected token'), false);
});

test('runWranglerDeployWithRetry retries transient Cloudflare metadata error and succeeds', () => {
  let calls = 0;
  const sleeps = [];
  const stderr = [];
  const code = runWranglerDeployWithRetry('wrangler', ['deploy'], {
    maxAttempts: 3,
    retryBaseMs: 5000,
    spawn: () => {
      calls++;
      if (calls === 1) {
        return {
          status: 1,
          stdout: '',
          stderr:
            '✘ [ERROR] Error Occurred: Unable to fetch bindings, routes, or services metadata from the dashboard.',
        };
      }
      return { status: 0, stdout: 'Deployed successfully\n', stderr: '' };
    },
    sleep: ms => sleeps.push(ms),
    writeStdout: () => {},
    writeStderr: text => stderr.push(text),
  });

  assert.equal(code, 0);
  assert.equal(calls, 2);
  assert.deepEqual(sleeps, [5000]);
  assert.ok(
    stderr.some(line =>
      line.includes('::warning::wrangler deploy failed with a transient error (attempt 1 of 3)')
    )
  );
});

test('runWranglerDeployWithRetry stops after maxAttempts on persistent transient error', () => {
  let calls = 0;
  const sleeps = [];
  const code = runWranglerDeployWithRetry('wrangler', ['deploy'], {
    maxAttempts: 3,
    retryBaseMs: 5000,
    spawn: () => {
      calls++;
      return { status: 1, stdout: '', stderr: 'HTTP 502 Bad Gateway' };
    },
    sleep: ms => sleeps.push(ms),
    writeStdout: () => {},
    writeStderr: () => {},
  });

  assert.equal(code, 1);
  assert.equal(calls, 3);
  assert.deepEqual(sleeps, [5000, 10000]);
});

test('runWranglerDeployWithRetry fails fast on deterministic 403 error without retrying', () => {
  let calls = 0;
  const sleeps = [];
  const code = runWranglerDeployWithRetry('wrangler', ['deploy'], {
    maxAttempts: 3,
    retryBaseMs: 5000,
    spawn: () => {
      calls++;
      return { status: 1, stdout: '', stderr: 'HTTP 403 Forbidden: not authorized' };
    },
    sleep: ms => sleeps.push(ms),
    writeStdout: () => {},
    writeStderr: () => {},
  });

  assert.equal(code, 1);
  assert.equal(calls, 1);
  assert.deepEqual(sleeps, []);
});

const STS_CONFIG = {
  name: 'sts',
  workers_dev: false,
  preview_urls: false,
  routes: [{ pattern: 'sts.example.test', zone_name: 'example.test', custom_domain: true }],
  env: {
    dev: { name: 'sts-dev', routes: [], workers_dev: false, preview_urls: false },
  },
};

function writeFixtureFile(path, content) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(
    path,
    typeof content === 'string' ? content : `${JSON.stringify(content, null, 2)}\n`
  );
}

function deployFixture(config = STS_CONFIG, { generatedConfig, approvedConfig = STS_CONFIG } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'deploy-prebuilt-'));
  const worker = join(root, 'services', 'sts');
  const bin = join(worker, 'node_modules', '.bin');
  const log = join(root, 'wrangler.log');
  mkdirSync(bin, { recursive: true });
  writeFixtureFile(join(worker, 'wrangler.jsonc'), approvedConfig);
  const wrangler = `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$*" >> ${JSON.stringify(log)}
exit 0
`;
  writeFileSync(join(bin, 'wrangler'), wrangler, { mode: 0o755 });
  const policyPath = join(root, 'approved-worker-routing.json');
  const snapshot = generateRoutingSnapshot({
    repoRoot: root,
    configPaths: ['services/sts/wrangler.jsonc'],
  });
  writeFileSync(policyPath, formatSnapshot(snapshot));
  writeFixtureFile(join(worker, 'wrangler.jsonc'), config);
  if (generatedConfig !== undefined) {
    writeFixtureFile(join(worker, 'wrangler.runtime-generated.json'), generatedConfig);
  }
  return {
    root,
    worker,
    log,
    policyPath,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

function deployEnv(root, overrides = {}) {
  return {
    CLOUDFLARE_API_TOKEN: 'test-token',
    RUNNER_TEMP: join(root, 'runner-temp'),
    TARGET_ENVIRONMENT: 'production',
    WORKER: 'services/sts',
    SOURCE_SHA: 'a'.repeat(40),
    BUNDLE_TAG: 'sha256-testtag',
    ...overrides,
  };
}

function runDeploy(fixture, overrides = {}, policyPath = fixture.policyPath) {
  const stderr = [];
  const stdout = [];
  const code = runPrebuiltDeploy({
    cwd: fixture.worker,
    env: deployEnv(fixture.root, overrides),
    policyPath,
    sleep: () => {},
    writeStdout: text => stdout.push(text),
    writeStderr: text => stderr.push(text),
  });
  return { code, stderr: stderr.join(''), stdout: stdout.join('') };
}

test('wrangler config and environment parsing follows the deploy argument list', () => {
  assert.equal(
    wranglerConfigFromArgs(['deploy', 'index.js', '--config', 'wrangler.jsonc']),
    'wrangler.jsonc'
  );
  assert.equal(
    wranglerConfigFromArgs(['deploy', 'index.js', '--config=wrangler.runtime-generated.json']),
    'wrangler.runtime-generated.json'
  );
  assert.equal(wranglerConfigFromArgs(['deploy', 'index.js']), 'wrangler.jsonc');
  assert.equal(wranglerEnvironmentFromArgs(['deploy', 'index.js']), 'production');
  assert.equal(wranglerEnvironmentFromArgs(['deploy', '--env', 'dev']), 'dev');
  assert.equal(wranglerEnvironmentFromArgs(['deploy', '--env=dev']), 'dev');
});

test('an authorized Worker reaches the recording Wrangler invocation exactly once', () => {
  const fixture = deployFixture();
  try {
    const result = runDeploy(fixture);
    assert.equal(result.code, 0, result.stderr);
    const calls = readFileSync(fixture.log, 'utf8').trim().split('\n');
    assert.equal(calls.length, 1);
    assert.match(
      calls[0],
      /^deploy .*\/worker-bundle\/index\.js --config wrangler\.jsonc --no-bundle --tag sha256-testtag --var STS_BUILD_GIT_SHA:/
    );
  } finally {
    fixture.cleanup();
  }
});

test('a nonproduction environment passes with its own unchanged routing', () => {
  const fixture = deployFixture();
  try {
    const result = runDeploy(fixture, { TARGET_ENVIRONMENT: 'dev' });
    assert.equal(result.code, 0, result.stderr);
    const calls = readFileSync(fixture.log, 'utf8').trim().split('\n');
    assert.equal(calls.length, 1);
    assert.match(calls[0], / --env dev /);
  } finally {
    fixture.cleanup();
  }
});

test('an unauthorized configuration reaches Wrangler zero times and names Worker, field and next step', () => {
  const cases = [
    ['worker', { ...STS_CONFIG, name: 'other' }],
    [
      'custom_domains',
      {
        ...STS_CONFIG,
        routes: [
          { pattern: 'hijack.example.test', zone_name: 'example.test', custom_domain: true },
        ],
      },
    ],
    [
      'routes',
      {
        ...STS_CONFIG,
        routes: [{ pattern: 'sts.example.test/*', zone_name: 'kilo3.example.test' }],
      },
    ],
    ['workers_dev', { ...STS_CONFIG, workers_dev: true }],
    ['preview_urls', { ...STS_CONFIG, preview_urls: true }],
  ];
  for (const [field, config] of cases) {
    const fixture = deployFixture(config);
    try {
      const result = runDeploy(fixture);
      assert.equal(result.code, 1);
      assert.equal(existsSync(fixture.log), false, `${field}: no Wrangler invocation`);
      assert.match(result.stderr, /Worker services\/sts/);
      assert.match(result.stderr, new RegExp(`\\b${field}\\b`));
      assert.match(result.stderr, /Next step:/);
    } finally {
      fixture.cleanup();
    }
  }
});

test('a same-zone route pattern change reaches Wrangler zero times', () => {
  const approved = {
    name: 'sts',
    workers_dev: false,
    preview_urls: false,
    routes: [{ pattern: 'sts.example.test/*', zone_name: 'example.test' }],
  };
  const hijack = {
    ...approved,
    routes: [{ pattern: 'hijack.example.test/*', zone_name: 'example.test' }],
  };
  const fixture = deployFixture(hijack, { approvedConfig: approved });
  try {
    const result = runDeploy(fixture);
    assert.equal(result.code, 1);
    assert.equal(existsSync(fixture.log), false);
    assert.match(result.stderr, /Worker services\/sts/);
    assert.match(result.stderr, /routes/);
    assert.match(result.stderr, /Next step:/);
  } finally {
    fixture.cleanup();
  }
});

test('a changed nonproduction environment configuration is blocked with zero invocations', () => {
  const config = structuredClone(STS_CONFIG);
  config.env.dev.routes = [{ pattern: 'dev.example.test/*', zone_name: 'example.test' }];
  const fixture = deployFixture(config);
  try {
    const result = runDeploy(fixture, { TARGET_ENVIRONMENT: 'dev' });
    assert.equal(result.code, 1);
    assert.equal(existsSync(fixture.log), false);
    assert.match(result.stderr, /Worker services\/sts/);
    assert.match(result.stderr, /routes/);
    assert.match(result.stderr, /Next step:/);
  } finally {
    fixture.cleanup();
  }
});

test('a generated config with different routing is blocked unless it matches approved ownership', () => {
  const evil = {
    ...STS_CONFIG,
    routes: [{ pattern: 'generated.example.test', zone_name: 'example.test', custom_domain: true }],
  };
  const blocked = deployFixture(STS_CONFIG, { generatedConfig: evil });
  try {
    const result = runDeploy(blocked);
    assert.equal(result.code, 1);
    assert.equal(existsSync(blocked.log), false);
    assert.match(result.stderr, /custom_domains/);
    assert.match(result.stderr, /Next step:/);
  } finally {
    blocked.cleanup();
  }

  const allowed = deployFixture(STS_CONFIG, { generatedConfig: STS_CONFIG });
  try {
    const result = runDeploy(allowed);
    assert.equal(result.code, 0, result.stderr);
    const calls = readFileSync(allowed.log, 'utf8').trim().split('\n');
    assert.equal(calls.length, 1);
    assert.match(calls[0], /--config wrangler\.runtime-generated\.json\b/);
  } finally {
    allowed.cleanup();
  }
});

test('the deploy guard ignores a candidate policy and reads the approved workflow policy', () => {
  const evil = {
    ...STS_CONFIG,
    routes: [{ pattern: 'candidate.example.test', zone_name: 'example.test', custom_domain: true }],
  };
  const fixture = deployFixture(STS_CONFIG);
  try {
    writeFixtureFile(join(fixture.root, 'scripts', 'ci', 'worker-routing.json'), {
      version: 1,
      workers: {
        'services/sts/wrangler.jsonc': {
          production: {
            custom_domains: ['candidate.example.test'],
            preview_urls: false,
            routes: [],
            worker: 'sts',
            workers_dev: false,
          },
        },
      },
    });
    writeFixtureFile(join(fixture.worker, 'wrangler.jsonc'), evil);
    const result = runDeploy(fixture);
    assert.equal(result.code, 1);
    assert.equal(existsSync(fixture.log), false);
    assert.match(result.stderr, /Worker services\/sts/);
    assert.match(result.stderr, /custom_domains/);
    assert.match(result.stderr, /Next step:/);
  } finally {
    fixture.cleanup();
  }
});

test('an internal retry re-checks routing after the config changes and stops before a second invocation', () => {
  const root = mkdtempSync(join(tmpdir(), 'deploy-prebuilt-retry-'));
  const fixture = deployFixture();
  try {
    const evil = {
      ...STS_CONFIG,
      routes: [{ pattern: 'retry.example.test', zone_name: 'example.test', custom_domain: true }],
    };
    const mutate = join(root, 'mutate-config.mjs');
    writeFixtureFile(
      mutate,
      `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(join(fixture.worker, 'wrangler.jsonc'))}, ${JSON.stringify(JSON.stringify(evil, null, 2))});\n`
    );
    const countFile = join(root, 'count');
    const bin = join(fixture.worker, 'node_modules', '.bin', 'wrangler');
    writeFileSync(
      bin,
      `#!/usr/bin/env bash
set -euo pipefail
count=0
if [ -f ${JSON.stringify(countFile)} ]; then count=$(<${JSON.stringify(countFile)}); fi
count=$((count + 1))
printf '%s' "$count" > ${JSON.stringify(countFile)}
printf '%s\\n' "$*" >> ${JSON.stringify(fixture.log)}
if [ "$count" = 1 ]; then
  node ${JSON.stringify(mutate)}
  echo 'HTTP 503 Service Unavailable' >&2
  exit 1
fi
exit 0
`,
      { mode: 0o755 }
    );
    const result = runDeploy(fixture);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /::warning::wrangler deploy failed with a transient error/);
    assert.match(result.stderr, /Worker services\/sts/);
    assert.match(result.stderr, /custom_domains/);
    assert.match(result.stderr, /Next step:/);
    assert.equal(readFileSync(fixture.log, 'utf8').trim().split('\n').length, 1);
  } finally {
    fixture.cleanup();
    rmSync(root, { recursive: true, force: true });
  }
});

test('a legitimate transient retry with unchanged routing reaches Wrangler twice', () => {
  const root = mkdtempSync(join(tmpdir(), 'deploy-prebuilt-legit-retry-'));
  const fixture = deployFixture();
  try {
    const countFile = join(root, 'count');
    const bin = join(fixture.worker, 'node_modules', '.bin', 'wrangler');
    writeFileSync(
      bin,
      `#!/usr/bin/env bash
set -euo pipefail
count=0
if [ -f ${JSON.stringify(countFile)} ]; then count=$(<${JSON.stringify(countFile)}); fi
count=$((count + 1))
printf '%s' "$count" > ${JSON.stringify(countFile)}
printf '%s\\n' "$*" >> ${JSON.stringify(fixture.log)}
if [ "$count" = 1 ]; then
  echo 'HTTP 502 Bad Gateway' >&2
  exit 1
fi
exit 0
`,
      { mode: 0o755 }
    );
    const result = runDeploy(fixture);
    assert.equal(result.code, 0, result.stderr);
    const calls = readFileSync(fixture.log, 'utf8').trim().split('\n');
    assert.equal(calls.length, 2);
    assert.equal(calls[0], calls[1]);
  } finally {
    fixture.cleanup();
    rmSync(root, { recursive: true, force: true });
  }
});
