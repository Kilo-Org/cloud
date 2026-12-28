import assert from 'node:assert/strict';
import { test } from 'node:test';

import { waitForHttp } from './readiness.js';

void test('waitForHttp waits through a service that is still starting', async () => {
  let calls = 0;
  const waits: string[] = [];
  await waitForHttp('http://example.test/health', 'the service', {
    timeoutMs: 2_000,
    intervalMs: 1,
    fetchImpl: async () => {
      calls += 1;
      return { ok: calls >= 3 } as Response;
    },
    onWait: message => waits.push(message),
  });
  assert.equal(calls, 3);
  assert.deepEqual(waits, ['waiting for the service at http://example.test/health...']);
});

void test('waitForHttp reports a readiness timeout instead of an unreachable service', async () => {
  await assert.rejects(
    waitForHttp('http://example.test/health', 'the service', {
      timeoutMs: 25,
      intervalMs: 1,
      fetchImpl: async () => {
        throw new Error('ECONNREFUSED');
      },
    }),
    /the service did not become ready at http:\/\/example\.test\/health within 25ms/
  );
});

void test('waitForHttp accepts any answer when a service has no health route', async () => {
  let calls = 0;
  await waitForHttp('http://example.test/', 'the service', {
    timeoutMs: 1_000,
    intervalMs: 1,
    requireOk: false,
    fetchImpl: async () => {
      calls += 1;
      return { ok: false, status: 404 } as Response;
    },
  });
  assert.equal(calls, 1);
});
