// Do not import `jest` from '@jest/globals': the SWC transform hoists these `jest.mock` calls only
// with the global `jest`.
jest.mock('@kilocode/verify', () => ({
  ...jest.requireActual<object>('@kilocode/verify'),
  createVerifier: jest.fn(() => ({
    verify: async () => ({
      ok: false,
      status: 503,
      error: 'temporarily_unavailable',
      reason: 'jwks_unavailable',
      headers: { 'cache-control': 'no-store', 'retry-after': '30' },
      body: { error: 'temporarily_unavailable' },
    }),
  })),
  httpJwksSource: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/handlers/llm-proxy', () => ({
  handleLlmProxyRequest: jest.fn(),
}));
jest.mock('@vercel/functions', () => ({ waitUntil: jest.fn() }));

import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { handleBenchmarkCaseInference } from './benchmark-case-inference';

const originalEnv = process.env;
const REQUEST_URL = 'https://ai-gateway.test/api/v1/internal/benchmark/case-inference';

function request(): Request {
  return new Request(REQUEST_URL, {
    method: 'POST',
    headers: {
      authorization: 'Bearer aaa.bbb.ccc',
      'content-type': 'application/json',
    },
    body: '{}',
  });
}

beforeEach(() => {
  process.env = { ...originalEnv, VERCEL_ENV: 'production' };
});

afterEach(() => {
  process.env = originalEnv;
});

describe('benchmark case inference during a verifier outage', () => {
  it('keeps the refusal retryable and copies the verifier’s Retry-After and Cache-Control', async () => {
    const response = await handleBenchmarkCaseInference(request());

    expect(response.status).toBe(503);
    expect(response.headers.get('x-kilo-benchmark-admission')).toBe('refused');
    expect(response.headers.get('retry-after')).toBe('30');
    expect(response.headers.get('cache-control')).toBe('no-store');
    await expect(response.json()).resolves.toEqual({
      error: {
        code: 'benchmark_payer_refused',
        reason: 'admission_unavailable',
        retryable: true,
      },
    });
  });
});
