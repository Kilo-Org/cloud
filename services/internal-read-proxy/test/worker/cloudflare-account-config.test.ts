import { INTERNAL_READ_PROXY_PATHS, type BundleResult } from '@kilocode/sts-contracts';
import { env } from 'cloudflare:test';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { invalidateCloudflareBillingCache } from '../../src/billing/cloudflare';
import { readConfig, type Env } from '../../src/env';
import { connectCloudflarePprof } from '../../src/perf-profile/client';
import { connectR2 } from '../../src/r2/client';
import { findRoute, type RouteExecutor } from '../../src/routes';

const ACCOUNT_A = 'a'.repeat(32);
const ACCOUNT_B = 'b'.repeat(32);
const ACCOUNT_C = 'c'.repeat(32);
const ACCOUNT_D = 'd'.repeat(32);
const ACCOUNT_E = 'e'.repeat(32);
const SECRETS = {
  IRP_CF_BILLING_READ_TOKEN: 'cf-synthetic-billing-token',
  IRP_CF_AE_READ_TOKEN: 'cf-synthetic-ae-token',
  IRP_CF_PPROF_READ_TOKEN: 'cf-synthetic-pprof-token',
  IRP_R2_ACCESS_KEY_ID: 'synthetic-access-id',
  IRP_R2_SECRET_ACCESS_KEY: 'synthetic-signing-secret',
} as const;

function makeEnv(accountId: string): Env {
  const bundle: BundleResult = {
    status: 'ok',
    workload: 'internal-read-proxy',
    environment: 'development',
    etag: '"0123456789abcdef"',
    stale: false,
    fetchedAt: new Date().toISOString(),
    secrets: Object.fromEntries(
      Object.entries(SECRETS).map(([key, value]) => [key, { value, version: 1 }])
    ),
    missing: [],
  };
  return {
    ...env,
    CLOUDFLARE_ACCOUNT_ID: accountId,
    STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
    STS: {
      getBundle: vi.fn(async () => bundle),
      async mintTokens() {
        throw new Error('unexpected STS mint');
      },
    },
  };
}

async function connectRoute(
  path: string,
  body: unknown,
  workerEnv: Env,
  fetchImpl: typeof fetch
): Promise<RouteExecutor> {
  const route = findRoute(path);
  if (route === undefined) throw new Error(`missing route ${path}`);
  const request = route.parse(body);
  if (request === null) throw new Error(`invalid body for ${path}`);
  const connection = await request.connect(workerEnv, { fetch: fetchImpl }, () => undefined, {
    kind: 'workload',
    workload: 'web',
  });
  if ('status' in connection) throw new Error(`route refused: ${JSON.stringify(connection)}`);
  return connection;
}

function requestUrlOf(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

describe('Cloudflare account configuration', () => {
  beforeEach(() => {
    invalidateCloudflareBillingCache();
  });

  it('validates CLOUDFLARE_ACCOUNT_ID and invalidates the memoized config when it changes', () => {
    expect(readConfig(makeEnv(ACCOUNT_A)).cloudflareAccountId).toBe(ACCOUNT_A);
    expect(readConfig(makeEnv(ACCOUNT_B)).cloudflareAccountId).toBe(ACCOUNT_B);
    expect(readConfig(makeEnv(ACCOUNT_A)).cloudflareAccountId).toBe(ACCOUNT_A);

    for (const invalid of ['A'.repeat(32), 'g'.repeat(32), 'a'.repeat(31), 'a'.repeat(33)]) {
      expect(() => readConfig(makeEnv(invalid))).toThrow(/CLOUDFLARE_ACCOUNT_ID/);
    }
  });

  it('routes billing requests by account and isolates cached results', async () => {
    const urls: string[] = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = requestUrlOf(input);
      urls.push(url);
      if (url.includes('/billable-usage')) {
        const account = url.split('/accounts/')[1]?.split('/')[0] ?? '';
        return Response.json({
          success: true,
          errors: null,
          result: [
            {
              ServiceName: account === ACCOUNT_A ? 'Account A' : 'Account B',
              ServiceFamilyName: 'Workers',
              ConsumedQuantity: 1,
              ConsumedUnit: 'Requests',
              BilledCost: 1,
              EffectiveCost: 1,
              BillingCurrency: 'USD',
            },
          ],
        });
      }
      const payload = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as {
        variables?: { accountTag?: string };
      };
      return Response.json({
        data: {
          viewer: {
            accounts: [
              {
                rows: [
                  {
                    dimensions: { scriptName: payload.variables?.accountTag ?? '' },
                    sum: { requests: 1, subrequests: 0, errors: 0 },
                    quantiles: { cpuTimeP50: 1, cpuTimeP99: 1 },
                  },
                ],
              },
            ],
          },
        },
      });
    });
    const billableBody = {
      kind: 'billable',
      startDate: '2026-12-01',
      endDate: '2026-12-07',
    } as const;

    const executorA = await connectRoute(
      INTERNAL_READ_PROXY_PATHS.billingCloudflareUsage,
      billableBody,
      makeEnv(ACCOUNT_A),
      fetchImpl
    );
    const outputA = await executorA({ hardDeadlineMs: Date.now() + 5_000 });
    expect(outputA.status).toBe('ok');
    expect(urls.at(-1)).toBe(
      `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT_A}/billable-usage?from=2026-11-07&to=2026-12-07`
    );
    expect(new TextDecoder().decode(outputA.encodedBody)).toContain('Account A');

    const executorB = await connectRoute(
      INTERNAL_READ_PROXY_PATHS.billingCloudflareUsage,
      billableBody,
      makeEnv(ACCOUNT_B),
      fetchImpl
    );
    const outputB = await executorB({ hardDeadlineMs: Date.now() + 5_000 });
    expect(outputB.status).toBe('ok');
    expect(urls.at(-1)).toBe(
      `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT_B}/billable-usage?from=2026-11-07&to=2026-12-07`
    );
    expect(new TextDecoder().decode(outputB.encodedBody)).toContain('Account B');

    const callCount = fetchImpl.mock.calls.length;
    const cachedAExecutor = await connectRoute(
      INTERNAL_READ_PROXY_PATHS.billingCloudflareUsage,
      billableBody,
      makeEnv(ACCOUNT_A),
      fetchImpl
    );
    const cachedA = await cachedAExecutor({ hardDeadlineMs: Date.now() + 5_000 });
    expect(new TextDecoder().decode(cachedA.encodedBody)).toContain('Account A');
    expect(fetchImpl).toHaveBeenCalledTimes(callCount);

    const workersExecutor = await connectRoute(
      INTERNAL_READ_PROXY_PATHS.billingCloudflareUsage,
      { kind: 'workers', startDate: '2026-12-10', endDate: '2026-12-16' },
      makeEnv(ACCOUNT_B),
      fetchImpl
    );
    const workersOutput = await workersExecutor({ hardDeadlineMs: Date.now() + 5_000 });
    expect(workersOutput.status).toBe('ok');
    expect(requestUrlOf(fetchImpl.mock.calls.at(-1)?.[0] as RequestInfo | URL)).toBe(
      'https://api.cloudflare.com/client/v4/graphql'
    );
    const graphqlInit = fetchImpl.mock.calls.at(-1)?.[1];
    const graphqlBody = JSON.parse(
      typeof graphqlInit?.body === 'string' ? graphqlInit.body : '{}'
    ) as {
      variables?: { accountTag?: string };
    };
    expect(graphqlBody.variables?.accountTag).toBe(ACCOUNT_B);
  });

  it('routes Analytics Engine queries to the configured account', async () => {
    const urls: string[] = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      urls.push(requestUrlOf(input));
      return Response.json({
        meta: [{ name: 'blob1', type: 'String' }],
        data: [{ blob1: 'ok' }],
      });
    });
    const executor = await connectRoute(
      INTERNAL_READ_PROXY_PATHS.analyticsEngineSql,
      { sql: 'SELECT blob1 FROM o11y_api_metrics' },
      makeEnv(ACCOUNT_C),
      fetchImpl
    );
    const output = await executor({ hardDeadlineMs: Date.now() + 5_000 });
    expect(output.status).toBe('ok');
    expect(urls).toEqual([
      `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT_C}/analytics_engine/sql`,
    ]);
  });

  it('derives R2 bucket origins from the configured account', async () => {
    const requests: Request[] = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      requests.push(input as Request);
      return new Response(
        '<?xml version="1.0"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><IsTruncated>false</IsTruncated></ListBucketResult>'
      );
    });
    const client = await connectR2(
      makeEnv(ACCOUNT_D),
      fetchImpl,
      'cloud-agent-runtime',
      [{ bucket: 'cloud-agent-runtime', prefixes: [''] }],
      { waitUntil: () => undefined }
    );
    if ('status' in client) throw new Error(`connectR2 refused: ${JSON.stringify(client)}`);
    const result = await client.list({ bucket: 'cloud-agent-runtime' }, Date.now() + 5_000);
    expect(result.status).toBe('ok');
    expect(requests).toHaveLength(1);
    const url = new URL(requests[0]?.url ?? '');
    expect(url.hostname).toBe(`${ACCOUNT_D}.r2.cloudflarestorage.com`);
    expect(url.pathname).toBe('/cloud-agent-runtime');
  });

  it('routes Cloudflare pprof captures to the configured account', async () => {
    const urls: string[] = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      urls.push(requestUrlOf(input));
      return new Response(null, { status: 404 });
    });
    const connection = await connectCloudflarePprof(
      makeEnv(ACCOUNT_E),
      { fetch: fetchImpl },
      () => undefined,
      { repo: 'Kilo-Org/cloud', surfaceId: 'perf-profile-cloud', window: '7d', timeoutMs: 5_000 }
    );
    if (typeof connection === 'function') {
      await connection({ hardDeadlineMs: Date.now() + 5_000 });
    }
    expect(urls.length).toBeGreaterThan(0);
    expect(
      urls.every(url =>
        url.startsWith(
          `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT_E}/workers/workers/`
        )
      )
    ).toBe(true);
  });
});
