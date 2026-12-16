import assert from 'node:assert/strict';
import test from 'node:test';
import {
  isTransientWranglerFailure,
  runWranglerDeployWithRetry,
} from './ci/deploy-prebuilt-worker.mjs';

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
