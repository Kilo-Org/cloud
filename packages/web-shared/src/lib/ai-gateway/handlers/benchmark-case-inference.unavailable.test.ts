// Do not import `jest` from '@jest/globals': the SWC transform hoists these `jest.mock` calls only
// with the global `jest`.
const ADMISSION_HEADER_CONTRACT_DRIFT = 'x-kilo-benchmark-admission-constant-drift';
jest.mock('@kilocode/auto-routing-contracts', () => ({
  ...jest.requireActual<object>('@kilocode/auto-routing-contracts'),
  BENCHMARK_ADMISSION_HEADER: 'x-kilo-benchmark-admission-constant-drift',
}));
const DEFAULT_VERIFY_RESULT = {
  ok: false as const,
  status: 503,
  error: 'temporarily_unavailable',
  reason: 'jwks_unavailable',
  headers: { 'cache-control': 'no-store', 'retry-after': '30' },
  body: { error: 'temporarily_unavailable' },
};
let verifyResult: {
  ok: false;
  status: number;
  error: string;
  reason: string;
  headers: Record<string, string>;
  body: unknown;
} = DEFAULT_VERIFY_RESULT;
jest.mock('@kilocode/verify', () => ({
  ...jest.requireActual<object>('@kilocode/verify'),
  createVerifier: jest.fn(() => ({
    verify: async () => verifyResult,
  })),
  httpJwksSource: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/handlers/llm-proxy', () => ({
  handleLlmProxyRequest: jest.fn(),
}));
jest.mock('@vercel/functions', () => ({ waitUntil: jest.fn() }));

import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { BENCHMARK_ADMISSION_HEADER } from '@kilocode/auto-routing-contracts';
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
  verifyResult = DEFAULT_VERIFY_RESULT;
});

afterEach(() => {
  process.env = originalEnv;
});

describe('benchmark case inference during a verifier outage', () => {
  it('keeps the refusal retryable and copies the verifier’s Retry-After and Cache-Control', async () => {
    const response = await handleBenchmarkCaseInference(request());

    expect(response.status).toBe(503);
    expect(response.headers.get(ADMISSION_HEADER_CONTRACT_DRIFT)).toBe('refused');
    expect(response.headers.get(BENCHMARK_ADMISSION_HEADER)).toBe('refused');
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

  it('stamps a verifier rejection refusal with the shared admission header', async () => {
    verifyResult = {
      ok: false,
      status: 401,
      error: 'invalid_token',
      reason: 'invalid_token',
      headers: {},
      body: {},
    };
    const response = await handleBenchmarkCaseInference(request());

    expect(response.status).toBe(401);
    expect(response.headers.get(ADMISSION_HEADER_CONTRACT_DRIFT)).toBe('refused');
    expect(response.headers.get(BENCHMARK_ADMISSION_HEADER)).toBe('refused');
  });
});
