import { LOCAL_STS_ISSUER } from '@kilocode/sts-contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stsBinding } from './test-support/sts-bundle';
import type { UsageRecordRequest } from '@kilocode/usage-contracts';
import { buildGraderUsage, writeGraderUsage } from './grader-usage';

const createdAt = '2026-01-01T00:00:00.000Z';
const fetchMock = vi.fn<typeof fetch>();

function recorded(usage: UsageRecordRequest): Response {
  return Response.json({
    status: 'recorded',
    result: { usageId: usage.core.id, createdAt, newMicrodollarsUsed: 7 },
  });
}

function headersOfCall(index: number): Headers {
  return new Headers(fetchMock.mock.calls[index]?.[1]?.headers);
}

async function graderUsage(): Promise<UsageRecordRequest> {
  return buildGraderUsage(
    { userId: 'user-1', organizationId: null },
    ['case-a', 1],
    0.002,
    createdAt
  );
}

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('buildGraderUsage', () => {
  const build = (gradedCase: (string | number)[], at: string) =>
    buildGraderUsage({ userId: 'user-1', organizationId: null }, gradedCase, 0.002, at);

  it('derives a UUIDv7 that embeds created_at from the graded case', async () => {
    const { core, metadata } = await build(['case-a', 1], createdAt);
    expect(core.id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
    );
    expect(parseInt(core.id.replaceAll('-', '').slice(0, 12), 16)).toBe(Date.parse(createdAt));
    expect(core.created_at).toBe(createdAt);
    expect(metadata.id).toBe(core.id);
  });

  it('changes the id with the case or the timestamp only', async () => {
    const { core } = await build(['case-a', 1], createdAt);
    expect((await build(['case-a', 1], createdAt)).core.id).toBe(core.id);
    expect((await build(['case-a', 2], createdAt)).core.id).not.toBe(core.id);
    expect((await build(['case-a', 1], '2026-01-01T00:00:00.001Z')).core.id).not.toBe(core.id);
  });
});

describe('writeGraderUsage', () => {
  it('posts with the internal secret outside production and the local stack', async () => {
    const usage = await graderUsage();
    fetchMock.mockResolvedValueOnce(recorded(usage));
    const outcome = await writeGraderUsage(
      {
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        KILO_WEB_API_BASE_URL: 'https://app.kilo.ai',
        STS: stsBinding({ INTERNAL_API_SECRET: 'secret' }),
      },
      usage
    );
    expect(outcome.kind).toBe('recorded');
    expect(fetchMock.mock.calls[0]?.[0]).toBe('https://app.kilo.ai/api/internal/usage/record');
    expect(headersOfCall(0).get('x-internal-api-key')).toBe('secret');
    expect(headersOfCall(0).has('authorization')).toBe(false);
  });

  it('does not send usage when STS refuses the secret and the old binding is usable', async () => {
    const usage = await graderUsage();
    const STS = stsBinding({});
    vi.spyOn(STS, 'getBundle').mockResolvedValue({
      status: 'denied',
      reason: 'environment_mismatch',
    });
    const env = {
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      KILO_WEB_API_BASE_URL: 'https://app.kilo.ai',
      INTERNAL_API_SECRET_PROD: { get: async () => 'legacy-only-fixture' },
      STS,
    };
    await expect(writeGraderUsage(env, usage)).rejects.toMatchObject({ reason: 'denied' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('presents a web:usage.benchmark-grader.record STS token on the local stack, never the secret', async () => {
    const usage = await graderUsage();
    fetchMock.mockResolvedValueOnce(recorded(usage));
    const readBundle = vi.fn();
    const minted: unknown[] = [];
    const outcome = await writeGraderUsage(
      {
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        KILO_WEB_API_BASE_URL: 'https://app.kilo.ai',
        STS_ISSUER: LOCAL_STS_ISSUER,
        STS: {
          getBundle: readBundle,
          async mintTokens(request) {
            minted.push(request);
            return {
              status: 'ok',
              tokens: request.tokens.map(({ audience, scope }) => ({
                status: 'issued',
                audience,
                scope,
                token: 'sts-grader-token',
                jti: 'jti-grader',
                expiresAt: Math.floor(Date.now() / 1000) + 300,
              })),
            };
          },
        },
      },
      usage
    );
    expect(outcome.kind).toBe('recorded');
    expect(headersOfCall(0).get('authorization')).toBe('Bearer sts-grader-token');
    expect(headersOfCall(0).has('x-internal-api-key')).toBe(false);
    expect(readBundle).not.toHaveBeenCalled();
    expect(minted).toEqual([
      {
        tokens: [{ audience: 'web', scope: 'web:usage.benchmark-grader.record' }],
      },
    ]);
  });

  it('mints the grader token in production', async () => {
    const usage = await graderUsage();
    fetchMock.mockResolvedValueOnce(recorded(usage));
    const readBundle = vi.fn();
    const minted: unknown[] = [];
    const outcome = await writeGraderUsage(
      {
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        KILO_WEB_API_BASE_URL: 'https://app.kilo.ai',
        STS_ENVIRONMENT: 'production',
        STS: {
          getBundle: readBundle,
          async mintTokens(request) {
            minted.push(request);
            return {
              status: 'ok',
              tokens: request.tokens.map(({ audience, scope }) => ({
                status: 'issued',
                audience,
                scope,
                token: 'sts-grader-token',
                jti: 'jti-grader',
                expiresAt: Math.floor(Date.now() / 1000) + 300,
              })),
            };
          },
        },
      },
      usage
    );
    expect(outcome.kind).toBe('recorded');
    expect(headersOfCall(0).get('authorization')).toBe('Bearer sts-grader-token');
    expect(headersOfCall(0).has('x-internal-api-key')).toBe(false);
    expect(readBundle).not.toHaveBeenCalled();
    expect(minted).toEqual([
      {
        tokens: [{ audience: 'web', scope: 'web:usage.benchmark-grader.record' }],
      },
    ]);
  });

  it('returns unavailable without a request when production has no STS binding', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const usage = await graderUsage();
    await expect(
      writeGraderUsage(
        {
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          KILO_WEB_API_BASE_URL: 'https://app.kilo.ai',
          STS_ENVIRONMENT: 'production',
        },
        usage
      )
    ).resolves.toEqual({ kind: 'unavailable', reason: 'missing_config' });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
