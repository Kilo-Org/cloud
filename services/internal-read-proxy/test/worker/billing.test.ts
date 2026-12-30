import {
  AuditEventSchema,
  INTERNAL_READ_PROXY_BILLING_MAX_ROWS,
  INTERNAL_READ_PROXY_MAX_RESULT_ROWS,
  INTERNAL_READ_PROXY_PATHS as PATHS,
  INTERNAL_READ_PROXY_SENTRY_ALLOWED_PROJECT_SLUGS,
  InternalReadProxyBillingVercelChargesResultSchema,
  isInternalReadProxyAuditEvent,
  STS_INTERNAL_READ_PROXY_BILLING_READ,
  STS_INTERNAL_READ_PROXY_SENTRY_READ,
  type BundleResult,
} from '@kilocode/sts-contracts';
import type * as StsContractsModule from '@kilocode/sts-contracts';
import {
  createExecutionContext,
  env,
  runInDurableObject,
  waitOnExecutionContext,
} from 'cloudflare:test';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthDeps } from '../../src/auth';
import { invalidateAxiomIngestBillingCache } from '../../src/billing/axiom';
import { executeAwsCostExplorer } from '../../src/billing/aws';
import { BillingResultCache, BILLING_RESULT_CACHE_TTL_MS } from '../../src/billing/cache';
import { invalidateCloudflareBillingCache } from '../../src/billing/cloudflare';
import { invalidateVercelBillingCache } from '../../src/billing/vercel';
import {
  CF_ACCOUNT_ID,
  auditShardStub,
  readConfig,
  tokenLedgerStub,
  type Env,
} from '../../src/env';
import { handleRequest } from '../../src/index';
import type { RouteExecutionOutput } from '../../src/routes';
import { invalidateSentryProjectIdCache, SentryProjectIdCache } from '../../src/sentry/client';
import type * as UpstreamModule from '../../src/upstream';
import { fakeAuthDeps } from './fake-auth';
import wrangler from '../../wrangler.jsonc?raw';

const mockContractState = vi.hoisted(() => ({ maxBillingRows: 7 }));
const redactionSpyState = vi.hoisted(() => ({ active: false, calls: 0 }));

vi.mock('../../src/upstream', async () => {
  const actual = await vi.importActual<typeof UpstreamModule>('../../src/upstream');
  return {
    ...actual,
    redactSensitive(text: string) {
      if (redactionSpyState.active) redactionSpyState.calls += 1;
      return actual.redactSensitive(text);
    },
  };
});

vi.mock('@kilocode/sts-contracts', async () => {
  const actual = await vi.importActual<typeof StsContractsModule>('@kilocode/sts-contracts');
  return {
    ...actual,
    get INTERNAL_READ_PROXY_BILLING_MAX_ROWS() {
      return mockContractState.maxBillingRows;
    },
  };
});

const CONFIG = readConfig(env);
const STS_BEARER = 'sts-kwf-scanner-jwt';

function parseJsonc(source: string): unknown {
  let out = '';
  let inString = false;
  for (let i = 0; i < source.length; i += 1) {
    const char = source[i]!;
    if (inString) {
      out += char;
      if (char === '\\') {
        out += source[i + 1] ?? '';
        i += 1;
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }
    if (char === '"') {
      inString = true;
      out += char;
      continue;
    }
    if (char === '/' && source[i + 1] === '/') {
      while (i < source.length && source[i] !== '\n') i += 1;
      out += '\n';
      continue;
    }
    if (char === ',') {
      let next = i + 1;
      while (next < source.length && /\s/.test(source[next]!)) next += 1;
      if (source[next] === '}' || source[next] === ']') continue;
    }
    out += char;
  }
  return JSON.parse(out);
}

function requestUrlOf(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

function requestBodyTextOf(init?: RequestInit): string {
  return typeof init?.body === 'string' ? init.body : '{}';
}

function stsVerifier(workload = 'kwf-scanner') {
  const verify = vi.fn(async (_input: string, route: { scope: string }) => {
    const now = Math.floor(Date.now() / 1000);
    return {
      ok: true as const,
      issuerKind: 'sts',
      credential: 'access_token',
      caller: { kind: 'service' as const, workload },
      claims: {
        iss: 'http://localhost:8825',
        aud: 'internal-read-proxy',
        sub: `service:${workload}`,
        client_id: workload,
        jti: crypto.randomUUID(),
        iat: now,
        exp: now + 300,
        env: 'development' as const,
        scope: route.scope,
      },
    };
  });
  return {
    verify,
    warm: vi.fn(),
    checkBrowserSession: vi.fn(async () => ({ ok: true as const })),
    checkUtsTokenRecord: vi.fn(async () => ({ ok: true as const })),
    checkUtsPatRecord: vi.fn(async () => ({ ok: true as const })),
  } as unknown as AuthDeps['verifier'];
}

function makeEnv(secrets: Record<string, string>): Env {
  const bundle: BundleResult = {
    status: 'ok',
    workload: 'internal-read-proxy',
    environment: 'development',
    etag: '"0123456789abcdef"',
    stale: false,
    fetchedAt: new Date().toISOString(),
    secrets: Object.fromEntries(
      Object.entries(secrets).map(([key, value]) => [key, { value, version: 1 }])
    ),
    missing: [],
  };
  return {
    STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
    ...env,
    STS: {
      getBundle: vi.fn(async () => bundle),
      async mintTokens() {
        throw new Error('unexpected STS mint');
      },
    },
  };
}

function trackRedactionCalls(): { count: () => number; stop: () => void } {
  redactionSpyState.calls = 0;
  redactionSpyState.active = true;
  return {
    count: () => redactionSpyState.calls,
    stop: () => {
      redactionSpyState.active = false;
    },
  };
}

// Mirrors workerd's global fetch, which throws when called with any receiver other than
// `undefined` or `globalThis` (e.g. as a method `args.fetchImpl(...)`). The cast is needed
// because a `this`-typed function expression cannot satisfy fetch's overloaded signature.
function receiverCheckedFetch(fetchUpstream: typeof fetch): typeof fetch {
  return function (this: unknown, input: RequestInfo | URL, init?: RequestInit) {
    if (this !== undefined && this !== globalThis) {
      throw new TypeError('Illegal invocation: function called with incorrect `this` reference.');
    }
    return fetchUpstream(input, init);
  } as typeof fetch;
}

async function callRoute(
  path: string,
  body: unknown,
  fetchUpstream: typeof fetch,
  secrets: Record<string, string>,
  workload = 'kwf-scanner'
) {
  const testEnv = makeEnv(secrets);
  const verifier = stsVerifier(workload);
  const authDeps = fakeAuthDeps({ verifier });
  const ctx = createExecutionContext();
  const response = await handleRequest(
    new Request(`https://internal-read-proxy.kiloapps.io${path}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${STS_BEARER}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    }),
    testEnv,
    ctx,
    { authDeps: () => authDeps, fetch: receiverCheckedFetch(fetchUpstream) }
  );
  await waitOnExecutionContext(ctx);
  return { response, json: (await response.json()) as Record<string, unknown>, testEnv, verifier };
}

describe('billing & sentry stats IRP routes for kwf-scanner', () => {
  beforeEach(() => {
    invalidateVercelBillingCache();
    invalidateCloudflareBillingCache();
    invalidateAxiomIngestBillingCache();
    invalidateSentryProjectIdCache();
  });

  it('keeps CF_ACCOUNT_ID in parity with wrangler.jsonc account_id', () => {
    const config = parseJsonc(wrangler) as { account_id?: unknown };
    expect(config.account_id).toBe(CF_ACCOUNT_ID);
  });

  it('aggregates Cloudflare billable usage and rejects invalid date spans', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = requestUrlOf(input);
      expect(url).toBe(
        `https://api.cloudflare.com/client/v4/accounts/${CF_ACCOUNT_ID}/billable-usage?from=2026-11-07&to=2026-12-07`
      );
      return new Response(
        JSON.stringify({
          success: true,
          errors: null,
          result: [
            {
              ServiceName: 'Workers Paid',
              ServiceFamilyName: 'Workers',
              ConsumedQuantity: 1000,
              ConsumedUnit: 'Requests',
              BilledCost: 12.5,
              EffectiveCost: 12.5,
              BillingCurrency: 'USD',
            },
            {
              ServiceName: 'Workers Paid',
              ServiceFamilyName: 'Workers',
              ConsumedQuantity: 500,
              ConsumedUnit: 'Requests',
              BilledCost: 6.25,
              EffectiveCost: 6.25,
              BillingCurrency: 'USD',
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    });
    const { response, json, verifier } = await callRoute(
      PATHS.billingCloudflareUsage,
      { kind: 'billable', startDate: '2026-12-01', endDate: '2026-12-07' },
      fetchMock,
      { IRP_CF_BILLING_READ_TOKEN: 'cf-synthetic-read-token' }
    );
    expect(response.status).toBe(200);
    expect(json.status).toBe('ok');
    expect(json.rowCount).toBe(1);
    expect(json.rows).toEqual([
      {
        resource: 'Workers Paid',
        category: 'Workers',
        unit: 'Requests',
        quantity: 1500,
        billedCost: 18.75,
        effectiveCost: 18.75,
        currency: 'USD',
      },
    ]);
    expect(json.effectiveStartDate).toBe('2026-11-07');
    expect(json.effectiveEndDate).toBe('2026-12-07');
    expect(verifier.verify).toHaveBeenCalledWith(
      `Bearer ${STS_BEARER}`,
      expect.objectContaining({ scope: STS_INTERNAL_READ_PROXY_BILLING_READ.scope }),
      expect.any(Object)
    );

    const invalid = await callRoute(
      PATHS.billingCloudflareUsage,
      { kind: 'billable', startDate: '2026-10-01', endDate: '2026-12-07' },
      fetchMock,
      { IRP_CF_BILLING_READ_TOKEN: 'cf-synthetic-read-token' }
    );
    expect(invalid.response.status).toBe(400);
    expect(invalid.json.status).toBe('invalid_request');
  });

  it('queries Cloudflare GraphQL workers analytics with server-owned template', async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const payload = JSON.parse(requestBodyTextOf(init)) as {
        query?: string;
        variables?: { accountTag?: string };
      };
      expect(payload.query).toContain('workersInvocationsAdaptive');
      expect(payload.query).toContain(`limit: ${INTERNAL_READ_PROXY_BILLING_MAX_ROWS + 1}`);
      expect(payload.variables?.accountTag).toBe(CF_ACCOUNT_ID);
      return new Response(
        JSON.stringify({
          data: {
            viewer: {
              accounts: [
                {
                  rows: [
                    {
                      dimensions: { scriptName: 'bouncer' },
                      sum: { requests: 42000, subrequests: 1200, errors: 5 },
                      quantiles: { cpuTimeP50: 3500, cpuTimeP99: 12000 },
                    },
                  ],
                },
              ],
            },
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    });
    const { response, json } = await callRoute(
      PATHS.billingCloudflareUsage,
      { kind: 'workers', startDate: '2026-12-10', endDate: '2026-12-16' },
      fetchMock,
      { IRP_CF_BILLING_READ_TOKEN: 'cf-synthetic-read-token' }
    );
    expect(response.status).toBe(200);
    expect(json.status).toBe('ok');
    expect(json.truncated).toBe(false);
    expect(json.rows).toEqual([
      {
        resource: 'bouncer',
        category: 'workers_invocations',
        unit: 'requests',
        quantity: 42000,
        secondaryQuantity: 3500,
      },
    ]);
  });

  it('derives Cloudflare GraphQL and Axiom upstream row caps from the contract limit', async () => {
    const upstreamLimit = INTERNAL_READ_PROXY_BILLING_MAX_ROWS + 1;
    const graphqlKinds = [
      'workers',
      'durable_objects',
      'kv',
      'r2',
      'd1',
      'queues',
      'containers',
    ] as const;
    for (const kind of graphqlKinds) {
      const kindFetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        const payload = JSON.parse(requestBodyTextOf(init)) as { query?: string };
        expect(payload.query).toContain(`limit: ${upstreamLimit}`);
        return new Response(
          JSON.stringify({
            data: { viewer: { accounts: [{ rows: [] }] } },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      });
      const result = await callRoute(
        PATHS.billingCloudflareUsage,
        { kind, startDate: '2026-12-10', endDate: '2026-12-11' },
        kindFetch,
        { IRP_CF_BILLING_READ_TOKEN: 'cf-synthetic-read-token' }
      );
      expect(result.response.status).toBe(200);
      expect(result.json).toMatchObject({
        status: 'ok',
        kind,
        rowCount: 0,
        truncated: false,
      });
    }

    const workerRows = Array.from({ length: upstreamLimit }, (_, index) => ({
      dimensions: { scriptName: `script-${index}` },
      sum: { requests: 1, subrequests: 1, errors: 0 },
      quantiles: { cpuTimeP50: 1, cpuTimeP99: 2 },
    }));
    const cloudflareFetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const payload = JSON.parse(requestBodyTextOf(init)) as { query?: string };
      expect(payload.query).toContain(`limit: ${upstreamLimit}`);
      return new Response(
        JSON.stringify({
          data: { viewer: { accounts: [{ rows: workerRows }] } },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    });
    const cloudflare = await callRoute(
      PATHS.billingCloudflareUsage,
      { kind: 'workers', startDate: '2026-12-10', endDate: '2026-12-12' },
      cloudflareFetch,
      { IRP_CF_BILLING_READ_TOKEN: 'cf-synthetic-read-token' }
    );
    expect(cloudflare.response.status).toBe(200);
    expect(cloudflare.json).toMatchObject({
      status: 'ok',
      rowCount: INTERNAL_READ_PROXY_BILLING_MAX_ROWS,
      truncated: true,
    });

    const datasets = Array.from({ length: upstreamLimit }, (_, index) => `dataset-${index}`);
    const axiomFetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const payload = JSON.parse(requestBodyTextOf(init)) as { apl?: string };
      expect(payload.apl).toContain(`top ${upstreamLimit} by totalBytes desc`);
      return new Response(
        JSON.stringify({
          tables: [
            {
              fields: [
                { name: 'dataset', type: 'string' },
                { name: 'totalBytes', type: 'int64' },
                { name: 'hours', type: 'int64' },
              ],
              columns: [datasets, datasets.map(() => 1), datasets.map(() => 1)],
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    });
    const axiom = await callRoute(
      PATHS.billingAxiomIngest,
      { startDate: '2026-12-01', endDate: '2026-12-02' },
      axiomFetch,
      { IRP_AXIOM_AUDIT_READ_TOKEN: ['xaat', 'synthetic-audit-only'].join('-') }
    );
    expect(axiom.response.status).toBe(200);
    expect(axiom.json).toMatchObject({
      status: 'ok',
      rowCount: INTERNAL_READ_PROXY_BILLING_MAX_ROWS,
      truncated: true,
    });
  });

  it('parses and aggregates Vercel FOCUS JSONL charges by project and SKU', async () => {
    const jsonl = [
      JSON.stringify({
        BilledCost: 10,
        EffectiveCost: 8,
        ListCost: 12,
        ConsumedQuantity: 100,
        ConsumedUnit: 'GB-Hours',
        PricingUnit: 'USD',
        ServiceCategory: 'Compute',
        ServiceName: 'Fluid Compute',
        SkuId: 'fluid_gb_hr',
        RegionId: 'iad1',
        ChargeCategory: 'Usage',
        Tags: { ProjectName: 'kilocode-app' },
      }),
      JSON.stringify({
        BilledCost: 5,
        EffectiveCost: 4,
        ListCost: 6,
        ConsumedQuantity: 50,
        ConsumedUnit: 'GB-Hours',
        PricingUnit: 'USD',
        ServiceCategory: 'Compute',
        ServiceName: 'Fluid Compute',
        SkuId: 'fluid_gb_hr',
        RegionId: 'iad1',
        ChargeCategory: 'Usage',
        Tags: { ProjectName: '', ProjectId: 'kilocode-app' },
      }),
    ].join('\n');
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      expect(requestUrlOf(input)).toContain('api.vercel.com/v1/billing/charges');
      return new Response(jsonl, { status: 200 });
    });
    const { response, json } = await callRoute(
      PATHS.billingVercelCharges,
      { startDate: '2026-12-01', endDate: '2026-12-07' },
      fetchMock,
      { IRP_VERCEL_BILLING_TOKEN: 'vercel-synthetic-token' }
    );
    expect(response.status).toBe(200);
    expect(json.status).toBe('ok');
    expect(json.rows).toEqual([
      {
        projectName: 'kilocode-app',
        serviceCategory: 'Compute',
        serviceName: 'Fluid Compute',
        skuId: 'fluid_gb_hr',
        regionId: 'iad1',
        chargeCategory: 'Usage',
        consumedUnit: 'GB-Hours',
        consumedQuantity: 150,
        pricingUnit: 'USD',
        billedCost: 15,
        effectiveCost: 12,
        listCost: 18,
      },
    ]);
  });

  it.each([
    { length: 0, expectedStatus: 'ok', expectedHttpStatus: 200 },
    { length: 1400, expectedStatus: 'response_too_large', expectedHttpStatus: 413 },
  ])(
    'returns complete Vercel charges or refuses at the byte cap ($expectedStatus)',
    async ({ length, expectedStatus, expectedHttpStatus }) => {
      const rowCount = INTERNAL_READ_PROXY_MAX_RESULT_ROWS + 1;
      const label = '\\'.repeat(length);
      const jsonl = Array.from({ length: rowCount }, (_, index) =>
        JSON.stringify({
          EffectiveCost: 1,
          ServiceName: `${label} compute`,
          ChargeCategory: 'Usage',
          SkuId: `sku-${index}`,
          RegionId: label,
        })
      ).join('\n');

      const fetchMock = vi.fn(async () => new Response(jsonl));
      const { response, json, testEnv } = await callRoute(
        PATHS.billingVercelCharges,
        { startDate: '2026-12-01', endDate: '2026-12-01' },
        fetchMock,
        { IRP_VERCEL_BILLING_TOKEN: 'vercel-synthetic-token' }
      );

      const result = InternalReadProxyBillingVercelChargesResultSchema.parse(json);
      expect(response.status).toBe(expectedHttpStatus);
      expect(result.status).toBe(expectedStatus);
      if (expectedStatus === 'ok') {
        expect(result).toMatchObject({ rowCount, truncated: false });
        const events = await runInDurableObject(
          tokenLedgerStub(testEnv, CONFIG, 'billing'),
          (_instance, state) =>
            state.storage.sql
              .exec<{ event: string }>('SELECT event FROM audit_event ORDER BY seq')
              .toArray()
              .map(row => AuditEventSchema.parse(JSON.parse(row.event)))
        );
        const executed = events.findLast(
          event =>
            event.type === 'ai.kilo.internal_read_proxy.query.executed' &&
            event.data.attributes.operation === 'vercel.charges'
        );
        expect(executed?.data.attributes).toMatchObject({
          rowCount: INTERNAL_READ_PROXY_MAX_RESULT_ROWS,
          truncated: false,
        });
      }
    }
  );

  it('signs AWS Cost Explorer requests with SigV4 and returns not_configured when missing', async () => {
    const missing = await callRoute(
      PATHS.billingAwsCost,
      { startDate: '2026-12-01', endDate: '2026-12-07' },
      vi.fn(),
      {}
    );
    expect(missing.response.status).toBe(503);
    expect(missing.json.status).toBe('not_configured');

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(requestUrlOf(input)).toBe('https://ce.us-east-1.amazonaws.com/');
      const headers = new Headers(init?.headers);
      expect(headers.get('x-amz-target')).toBe('AWSInsightsIndexService.GetCostAndUsage');
      expect(headers.get('authorization')).toContain('AWS4-HMAC-SHA256');
      return new Response(
        JSON.stringify({
          NextPageToken: 'page-2-token',
          ResultsByTime: [
            {
              TimePeriod: { Start: '2026-12-01', End: '2026-12-08' },
              Groups: [
                {
                  Keys: ['Amazon Elastic Compute Cloud - Compute', 'BoxUsage:c7g.2xlarge'],
                  Metrics: {
                    UnblendedCost: { Amount: '312.45', Unit: 'USD' },
                    UsageQuantity: { Amount: '720', Unit: 'Hrs' },
                  },
                },
              ],
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    });
    const invalidMonthly = await callRoute(
      PATHS.billingAwsCost,
      {
        startDate: '2026-12-01',
        endDate: '2026-12-07',
        granularity: 'MONTHLY',
      },
      vi.fn(),
      {
        IRP_AWS_COST_ACCESS_KEY_ID: ['SYNTHETIC', 'CE', 'ACCESS', 'KEY'].join('_'),
        IRP_AWS_COST_SECRET_ACCESS_KEY: 'synthetic-aws-secret-access-key-0123456789',
      }
    );
    expect(invalidMonthly.response.status).toBe(400);
    expect(invalidMonthly.json.status).toBe('invalid_request');

    const { response, json } = await callRoute(
      PATHS.billingAwsCost,
      {
        startDate: '2026-12-01',
        endDate: '2026-12-07',
        groupBy: 'service_usage_type',
      },
      fetchMock,
      {
        IRP_AWS_COST_ACCESS_KEY_ID: ['SYNTHETIC', 'CE', 'ACCESS', 'KEY'].join('_'),
        IRP_AWS_COST_SECRET_ACCESS_KEY: 'synthetic-aws-secret-access-key-0123456789',
      }
    );
    expect(response.status).toBe(200);
    expect(json.status).toBe('ok');
    expect(json.truncated).toBe(true);
    expect(json.rows).toEqual([
      {
        periodStart: '2026-12-01',
        periodEnd: '2026-12-08',
        service: 'Amazon Elastic Compute Cloud - Compute',
        dimension: 'BoxUsage:c7g.2xlarge',
        unblendedCost: 312.45,
        currency: 'USD',
        usageQuantity: 720,
      },
    ]);
  });

  it('redacts AWS Cost Explorer fields once per unique value across repeated rows', async () => {
    const groups = Array.from({ length: 12 }, (_, index) => ({
      Keys: [index % 2 === 0 ? 'team-a@example.com' : '10.0.0.4', 'BoxUsage:c7g.2xlarge'],
      Metrics: {
        UnblendedCost: { Amount: String(index + 1), Unit: 'USD' },
        UsageQuantity: { Amount: '1', Unit: 'Hrs' },
      },
    }));
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            ResultsByTime: [
              {
                TimePeriod: { Start: '2031-01-01', End: '2031-01-02' },
                Groups: groups,
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
    );
    const spy = trackRedactionCalls();
    let result: Awaited<ReturnType<typeof callRoute>>;
    try {
      result = await callRoute(
        PATHS.billingAwsCost,
        {
          startDate: '2031-01-01',
          endDate: '2031-01-02',
          groupBy: 'service_usage_type',
        },
        fetchMock,
        {
          IRP_AWS_COST_ACCESS_KEY_ID: ['SYNTHETIC', 'CE', 'ACCESS', 'KEY'].join('_'),
          IRP_AWS_COST_SECRET_ACCESS_KEY: 'synthetic-aws-secret-access-key-0123456789',
        }
      );
    } finally {
      spy.stop();
    }
    expect(result.response.status).toBe(200);
    expect(result.json.status).toBe('ok');
    expect(result.json.rowCount).toBe(7);
    expect(result.json.truncated).toBe(true);
    expect(result.json.rows).toEqual(
      groups
        .map((_group, index) => ({
          periodStart: '2031-01-01',
          periodEnd: '2031-01-02',
          service: index % 2 === 0 ? '[email]' : '[ip]',
          dimension: 'BoxUsage:c7g.2xlarge',
          unblendedCost: index + 1,
          currency: 'USD',
          usageQuantity: 1,
        }))
        .sort((left, right) => right.unblendedCost - left.unblendedCost)
        .slice(0, 7)
    );
    expect(spy.count()).toBe(4);
  });

  it('redacts and aggregates Cloudflare billable rows once per unique value', async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            success: true,
            errors: null,
            result: Array.from({ length: 12 }, (_, index) => ({
              ServiceName: index % 2 === 0 ? 'billing-ops@example.com' : '10.0.0.4',
              ServiceFamilyName: 'Workers',
              ConsumedQuantity: 10,
              ConsumedUnit: 'Requests',
              BilledCost: index + 1,
              EffectiveCost: index + 1,
              BillingCurrency: 'USD',
            })),
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
    );
    const spy = trackRedactionCalls();
    let result: Awaited<ReturnType<typeof callRoute>>;
    try {
      result = await callRoute(
        PATHS.billingCloudflareUsage,
        { kind: 'billable', startDate: '2031-02-01', endDate: '2031-02-07' },
        fetchMock,
        { IRP_CF_BILLING_READ_TOKEN: 'cf-synthetic-read-token' }
      );
    } finally {
      spy.stop();
    }
    expect(result.response.status).toBe(200);
    expect(result.json.rowCount).toBe(2);
    expect(result.json.rows).toEqual([
      {
        resource: '[ip]',
        category: 'Workers',
        unit: 'Requests',
        quantity: 60,
        billedCost: 42,
        effectiveCost: 42,
        currency: 'USD',
      },
      {
        resource: '[email]',
        category: 'Workers',
        unit: 'Requests',
        quantity: 60,
        billedCost: 36,
        effectiveCost: 36,
        currency: 'USD',
      },
    ]);
    expect(spy.count()).toBe(5);
  });

  it('redacts Cloudflare GraphQL fields once per unique value across repeated rows', async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            data: {
              viewer: {
                accounts: [
                  {
                    rows: Array.from({ length: 12 }, (_, index) => ({
                      dimensions: {
                        scriptName: index % 2 === 0 ? 'worker@example.com' : '10.0.0.4',
                      },
                      sum: { requests: 1 },
                    })),
                  },
                ],
              },
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
    );
    const spy = trackRedactionCalls();
    let result: Awaited<ReturnType<typeof callRoute>>;
    try {
      result = await callRoute(
        PATHS.billingCloudflareUsage,
        { kind: 'workers', startDate: '2031-02-08', endDate: '2031-02-09' },
        fetchMock,
        { IRP_CF_BILLING_READ_TOKEN: 'cf-synthetic-read-token' }
      );
    } finally {
      spy.stop();
    }
    expect(result.response.status).toBe(200);
    expect(result.json.status).toBe('ok');
    expect(result.json.rowCount).toBe(7);
    const rows = result.json.rows as Array<{ resource: string; category: string }>;
    expect(rows.every(row => row.category === 'workers_invocations')).toBe(true);
    expect(rows.map(row => row.resource)).toContain('[email]');
    expect(rows.map(row => row.resource)).toContain('[ip]');
    expect(spy.count()).toBe(2);
  });

  it('redacts field values once per unique value and aggregates repeated Vercel rows', async () => {
    const jsonl = Array.from({ length: 12 }, (_, index) =>
      JSON.stringify({
        BilledCost: index + 1,
        EffectiveCost: index + 1,
        ListCost: (index + 1) * 2,
        ConsumedQuantity: 10,
        ConsumedUnit: 'GB-Hours',
        PricingUnit: 'USD',
        ServiceCategory: 'Compute',
        ServiceName: 'Fluid Compute',
        SkuId: 'fluid_gb_hr',
        RegionId: 'iad1',
        ChargeCategory: 'Usage',
        Tags: { ProjectName: index % 2 === 0 ? 'ops@example.com' : '10.0.0.4' },
      })
    ).join('\n');
    const fetchMock = vi.fn(async () => new Response(jsonl, { status: 200 }));
    const spy = trackRedactionCalls();
    let result: Awaited<ReturnType<typeof callRoute>>;
    try {
      result = await callRoute(
        PATHS.billingVercelCharges,
        { startDate: '2031-03-01', endDate: '2031-03-07' },
        fetchMock,
        { IRP_VERCEL_BILLING_TOKEN: 'vercel-synthetic-token' }
      );
    } finally {
      spy.stop();
    }
    expect(result.response.status).toBe(200);
    expect(result.json.status).toBe('ok');
    expect(result.json.rowCount).toBe(2);
    expect(result.json.rows).toEqual([
      {
        projectName: '[ip]',
        serviceCategory: 'Compute',
        serviceName: 'Fluid Compute',
        skuId: 'fluid_gb_hr',
        regionId: 'iad1',
        chargeCategory: 'Usage',
        consumedUnit: 'GB-Hours',
        consumedQuantity: 60,
        pricingUnit: 'USD',
        billedCost: 42,
        effectiveCost: 42,
        listCost: 84,
      },
      {
        projectName: '[email]',
        serviceCategory: 'Compute',
        serviceName: 'Fluid Compute',
        skuId: 'fluid_gb_hr',
        regionId: 'iad1',
        chargeCategory: 'Usage',
        consumedUnit: 'GB-Hours',
        consumedQuantity: 60,
        pricingUnit: 'USD',
        billedCost: 36,
        effectiveCost: 36,
        listCost: 72,
      },
    ]);
    expect(spy.count()).toBe(9);
  });

  it('queries Axiom ingest with server-owned APL using dedicated IRP_AXIOM_AUDIT_READ_TOKEN only', async () => {
    const missingAudit = await callRoute(
      PATHS.billingAxiomIngest,
      { startDate: '2026-12-01', endDate: '2026-12-07' },
      vi.fn(),
      { IRP_AXIOM_QUERY_TOKEN: ['xaat', 'synthetic-only'].join('-') }
    );
    expect(missingAudit.response.status).toBe(503);
    expect(missingAudit.json.status).toBe('not_configured');
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const payload = JSON.parse(requestBodyTextOf(init)) as { apl?: string };
      expect(payload.apl).toContain("['axiom-audit']");
      expect(payload.apl).toContain('usageCalculated');
      expect(payload.apl).toContain(
        `top ${INTERNAL_READ_PROXY_BILLING_MAX_ROWS + 1} by totalBytes desc`
      );
      return new Response(
        JSON.stringify({
          tables: [
            {
              fields: [
                { name: 'dataset', type: 'string' },
                { name: 'totalBytes', type: 'int64' },
                { name: 'hours', type: 'int64' },
              ],
              columns: [
                ['vercel', 'cloudflare-logpush'],
                [5000000000, 3000000000],
                [168, 168],
              ],
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    });
    const { response, json, testEnv } = await callRoute(
      PATHS.billingAxiomIngest,
      { startDate: '2026-12-01', endDate: '2026-12-07' },
      fetchMock,
      { IRP_AXIOM_AUDIT_READ_TOKEN: ['xaat', 'synthetic-audit-only'].join('-') }
    );
    expect(response.status).toBe(200);
    expect(json.status).toBe('ok');
    expect(json.truncated).toBe(false);
    expect(json.rows).toEqual([
      { dataset: 'vercel', totalBytes: 5000000000, hours: 168 },
      { dataset: 'cloudflare-logpush', totalBytes: 3000000000, hours: 168 },
    ]);

    // Verify audit events pass strict audit-relay allowlist validation.
    let axiomIngestAuditCount = 0;
    const sources = [
      tokenLedgerStub(testEnv, CONFIG, 'billing'),
      ...([0, 1, 2, 3] as const).map(shard => auditShardStub(testEnv, CONFIG, shard)),
    ];
    for (const stub of sources) {
      const events = await runInDurableObject(stub, (_instance, state) => {
        const rows = state.storage.sql
          .exec<{ event: string }>('SELECT event FROM audit_event ORDER BY seq')
          .toArray();
        return rows.map(row => AuditEventSchema.parse(JSON.parse(row.event)));
      });
      for (const event of events) {
        expect(isInternalReadProxyAuditEvent(event)).toBe(true);
        if (
          event.data.attributes.service === 'billing' &&
          event.data.attributes.operation === 'axiom.ingest'
        ) {
          axiomIngestAuditCount += 1;
        }
      }
    }
    expect(axiomIngestAuditCount).toBeGreaterThan(0);
  });

  it('resolves allowlisted Sentry projects concurrently, normalizes numeric IDs, skips missing ones, and filters stats_v2', async () => {
    const allowed = INTERNAL_READ_PROXY_SENTRY_ALLOWED_PROJECT_SLUGS;
    let releaseLookups: (() => void) | undefined;
    const allLookupsStarted = new Promise<void>(resolve => {
      releaseLookups = resolve;
    });
    let lookupCount = 0;
    const projectUrls: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = requestUrlOf(input);
      if (url.includes('/projects/')) {
        projectUrls.push(url);
        lookupCount += 1;
        if (lookupCount === allowed.length) releaseLookups?.();
        await allLookupsStarted;
        const slug = allowed.find(candidate => url.endsWith(`/projects/anaconda-nq/${candidate}/`));
        expect(slug).toBeDefined();
        if (slug === 'kilo-app') {
          return new Response(JSON.stringify({ detail: 'not found' }), { status: 404 });
        }
        return new Response(
          JSON.stringify({
            id: slug === 'kilocode-web' ? 101 : 102,
            slug,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      expect(url).toContain('/stats_v2/');
      return new Response(
        JSON.stringify({
          groups: [
            {
              by: { project: 101, category: 'error', outcome: 'accepted' },
              totals: { 'sum(quantity)': 9001 },
            },
            {
              by: { project: 102, category: 'error', outcome: 'accepted' },
              totals: { 'sum(quantity)': 9002 },
            },
            {
              by: { project: 999, category: 'error', outcome: 'accepted' },
              totals: { 'sum(quantity)': 7777 },
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    });
    const { response, json, verifier } = await callRoute(
      PATHS.sentryStatsGet,
      { statsPeriod: '30d', category: 'error' },
      fetchMock,
      { IRP_SENTRY_READ_TOKEN: ['sntrys', 'synthetic-only'].join('_') }
    );
    expect(response.status).toBe(200);
    expect(json.status).toBe('ok');
    expect(projectUrls).toHaveLength(allowed.length);
    expect(projectUrls.map(url => new URL(url).pathname).sort()).toEqual(
      allowed.map(slug => `/api/0/projects/anaconda-nq/${slug}/`).sort()
    );
    for (const url of projectUrls) {
      expect(url).not.toContain('/organizations/');
      expect(new URL(url).search).toBe('');
    }
    const statsUrl = new URL(requestUrlOf(fetchMock.mock.calls.at(-1)![0]));
    expect(statsUrl.pathname).toBe('/api/0/organizations/anaconda-nq/stats_v2/');
    expect(statsUrl.searchParams.getAll('project')).toEqual(['101', '102']);
    expect(json.stats).toEqual([
      { project: 'kilocode-web', category: 'error', outcome: 'accepted', quantity: 9001 },
      { project: 'kilo-cloud-agent', category: 'error', outcome: 'accepted', quantity: 9002 },
    ]);
    expect(verifier.verify).toHaveBeenCalledWith(
      `Bearer ${STS_BEARER}`,
      expect.objectContaining({ scope: STS_INTERNAL_READ_PROXY_SENTRY_READ.scope }),
      expect.any(Object)
    );

    const refusedFetch = vi.fn();
    const refused = await callRoute(
      PATHS.billingVercelCharges,
      { startDate: '2026-12-01', endDate: '2026-12-07' },
      refusedFetch,
      { IRP_VERCEL_BILLING_TOKEN: 'vercel-synthetic-token' },
      'kwf-fixer'
    );
    expect(refused.response.status).toBe(401);
    expect(refused.json.status).toBe('unauthorized');
    const refusedSentry = await callRoute(
      PATHS.sentryStatsGet,
      { statsPeriod: '30d', category: 'error' },
      refusedFetch,
      { IRP_SENTRY_READ_TOKEN: ['sntrys', 'synthetic-only'].join('_') },
      'kwf-fixer'
    );
    expect(refusedSentry.response.status).toBe(401);
    expect(refusedSentry.json.status).toBe('unauthorized');
    expect(refusedFetch).not.toHaveBeenCalled();
  });

  it('returns empty Sentry stats without calling stats_v2 when every allowlisted project is absent', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = requestUrlOf(input);
      expect(url).toContain('/projects/anaconda-nq/');
      expect(url).not.toContain('/stats_v2/');
      return new Response('{}', { status: 404 });
    });
    const { response, json } = await callRoute(
      PATHS.sentryStatsGet,
      { statsPeriod: '30d', category: 'error' },
      fetchMock,
      { IRP_SENTRY_READ_TOKEN: ['sntrys', 'synthetic-only'].join('_') }
    );
    expect(response.status).toBe(200);
    expect(json).toMatchObject({ status: 'ok', rowCount: 0, stats: [] });
    expect(fetchMock).toHaveBeenCalledTimes(
      INTERNAL_READ_PROXY_SENTRY_ALLOWED_PROJECT_SLUGS.length
    );
  });

  it.each([
    {
      name: 'upstream denied',
      slug: 'kilocode-web',
      reply: () => new Response('{}', { status: 401 }),
      expectedHttpStatus: 400,
      expectedStatus: 'query_error',
      expectedCode: 'upstream_denied',
    },
    {
      name: 'upstream server error',
      slug: 'kilo-app',
      reply: () => new Response('{}', { status: 500 }),
      expectedHttpStatus: 503,
      expectedStatus: 'unavailable',
      expectedCode: undefined,
    },
    {
      name: 'malformed project JSON',
      slug: 'kilo-cloud-agent',
      reply: () => new Response('{', { status: 200 }),
      expectedHttpStatus: 503,
      expectedStatus: 'unavailable',
      expectedCode: undefined,
    },
    {
      name: 'invalid project ID',
      slug: 'kilocode-web',
      reply: () =>
        new Response(JSON.stringify({ id: 'abc', slug: 'kilocode-web' }), { status: 200 }),
      expectedHttpStatus: 503,
      expectedStatus: 'unavailable',
      expectedCode: undefined,
    },
    {
      name: 'empty project slug',
      slug: 'kilocode-web',
      reply: () => new Response(JSON.stringify({ id: '101', slug: '' }), { status: 200 }),
      expectedHttpStatus: 503,
      expectedStatus: 'unavailable',
      expectedCode: undefined,
    },
    {
      name: 'out-of-allowlist project slug',
      slug: 'kilo-app',
      reply: () =>
        new Response(JSON.stringify({ id: '555', slug: 'unexpected-project' }), { status: 200 }),
      expectedHttpStatus: 503,
      expectedStatus: 'unavailable',
      expectedCode: undefined,
    },
    {
      name: 'cross-allowlist project slug',
      slug: 'kilo-app',
      reply: () =>
        new Response(JSON.stringify({ id: '101', slug: 'kilocode-web' }), { status: 200 }),
      expectedHttpStatus: 503,
      expectedStatus: 'unavailable',
      expectedCode: undefined,
    },
  ])(
    'fails closed without calling stats_v2 on $name',
    async ({ slug, reply, expectedHttpStatus, expectedStatus, expectedCode }) => {
      let statsCalls = 0;
      const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
        const url = requestUrlOf(input);
        if (url.includes('/stats_v2/')) {
          statsCalls += 1;
          return new Response(JSON.stringify({ groups: [] }), { status: 200 });
        }
        if (url.endsWith(`/projects/anaconda-nq/${slug}/`)) return reply();
        const requestedSlug = url.split('/').at(-2);
        return new Response(JSON.stringify({ id: '101', slug: requestedSlug }), { status: 200 });
      });
      const { response, json } = await callRoute(
        PATHS.sentryStatsGet,
        { statsPeriod: '30d', category: 'error' },
        fetchMock,
        { IRP_SENTRY_READ_TOKEN: ['sntrys', 'synthetic-only'].join('_') }
      );
      expect(response.status).toBe(expectedHttpStatus);
      expect(json.status).toBe(expectedStatus);
      if (expectedCode !== undefined) expect(json.code).toBe(expectedCode);
      expect(statsCalls).toBe(0);
    }
  );

  it('caches allowlisted positive and negative Sentry project IDs across stats requests', async () => {
    const allowed = INTERNAL_READ_PROXY_SENTRY_ALLOWED_PROJECT_SLUGS;
    const projectCalls: string[] = [];
    let statsCalls = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = requestUrlOf(input);
      if (url.includes('/stats_v2/')) {
        statsCalls += 1;
        return new Response(
          JSON.stringify({
            groups: [
              {
                by: { project: 101, category: 'error', outcome: 'accepted' },
                totals: { 'sum(quantity)': 9001 },
              },
              {
                by: { project: 102, category: 'error', outcome: 'accepted' },
                totals: { 'sum(quantity)': 9002 },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      projectCalls.push(url);
      const slug = allowed.find(candidate => url.endsWith(`/projects/anaconda-nq/${candidate}/`));
      if (slug === 'kilo-app') return new Response('{}', { status: 404 });
      return Response.json({
        id: slug === 'kilocode-web' ? '101' : '102',
        slug,
      });
    });
    const secrets = { IRP_SENTRY_READ_TOKEN: ['sntrys', 'synthetic-only'].join('_') };
    const first = await callRoute(
      PATHS.sentryStatsGet,
      { statsPeriod: '30d', category: 'error' },
      fetchMock,
      secrets
    );
    expect(first.response.status).toBe(200);
    expect(projectCalls).toHaveLength(allowed.length);
    expect(statsCalls).toBe(1);

    const second = await callRoute(
      PATHS.sentryStatsGet,
      { statsPeriod: '30d', category: 'error' },
      fetchMock,
      secrets
    );
    expect(second.response.status).toBe(200);
    expect(projectCalls).toHaveLength(allowed.length);
    expect(statsCalls).toBe(2);
    expect(second.json.stats).toEqual([
      { project: 'kilocode-web', category: 'error', outcome: 'accepted', quantity: 9001 },
      { project: 'kilo-cloud-agent', category: 'error', outcome: 'accepted', quantity: 9002 },
    ]);
  });

  it('returns empty stats without any upstream call when every project is negatively cached', async () => {
    const fetchMock = vi.fn(async () => new Response('{}', { status: 404 }));
    const secrets = { IRP_SENTRY_READ_TOKEN: ['sntrys', 'synthetic-only'].join('_') };
    const first = await callRoute(
      PATHS.sentryStatsGet,
      { statsPeriod: '30d', category: 'error' },
      fetchMock,
      secrets
    );
    expect(first.response.status).toBe(200);
    expect(first.json).toMatchObject({ status: 'ok', rowCount: 0, stats: [] });
    expect(fetchMock).toHaveBeenCalledTimes(
      INTERNAL_READ_PROXY_SENTRY_ALLOWED_PROJECT_SLUGS.length
    );

    const second = await callRoute(
      PATHS.sentryStatsGet,
      { statsPeriod: '30d', category: 'error' },
      fetchMock,
      secrets
    );
    expect(second.response.status).toBe(200);
    expect(second.json).toMatchObject({ status: 'ok', rowCount: 0, stats: [] });
    expect(fetchMock).toHaveBeenCalledTimes(
      INTERNAL_READ_PROXY_SENTRY_ALLOWED_PROJECT_SLUGS.length
    );
  });

  it('revalidates a single invalidated slug while keeping other cached project IDs', async () => {
    const projectCalls: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = requestUrlOf(input);
      if (url.includes('/stats_v2/')) return new Response(JSON.stringify({ groups: [] }));
      projectCalls.push(url);
      const slug = url.split('/').at(-2);
      return Response.json({ id: slug === 'kilocode-web' ? '101' : '102', slug });
    });
    const secrets = { IRP_SENTRY_READ_TOKEN: ['sntrys', 'synthetic-only'].join('_') };
    await callRoute(
      PATHS.sentryStatsGet,
      { statsPeriod: '30d', category: 'error' },
      fetchMock,
      secrets
    );
    expect(projectCalls).toHaveLength(3);
    invalidateSentryProjectIdCache('kilocode-web');
    await callRoute(
      PATHS.sentryStatsGet,
      { statsPeriod: '30d', category: 'error' },
      fetchMock,
      secrets
    );
    expect(projectCalls).toHaveLength(4);
    expect(projectCalls.at(-1)).toContain('/projects/anaconda-nq/kilocode-web/');
    invalidateSentryProjectIdCache();
    await callRoute(
      PATHS.sentryStatsGet,
      { statsPeriod: '30d', category: 'error' },
      fetchMock,
      secrets
    );
    expect(projectCalls).toHaveLength(7);
  });

  it('fails closed before stats_v2 without committing cache writes from a failed batch', async () => {
    let failSlug: string | undefined = 'kilo-cloud-agent';
    const projectCalls: string[] = [];
    const statsCalls: { count: number } = { count: 0 };
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = requestUrlOf(input);
      if (url.includes('/stats_v2/')) {
        statsCalls.count += 1;
        return new Response(JSON.stringify({ groups: [] }));
      }
      projectCalls.push(url);
      const slug = url.split('/').at(-2);
      if (slug === failSlug) return new Response('{}', { status: 500 });
      return Response.json({ id: slug === 'kilocode-web' ? '101' : '102', slug });
    });
    const secrets = { IRP_SENTRY_READ_TOKEN: ['sntrys', 'synthetic-only'].join('_') };
    const failed = await callRoute(
      PATHS.sentryStatsGet,
      { statsPeriod: '30d', category: 'error' },
      fetchMock,
      secrets
    );
    expect(failed.response.status).toBe(503);
    expect(failed.json.status).toBe('unavailable');
    expect(projectCalls).toHaveLength(3);
    expect(statsCalls.count).toBe(0);

    failSlug = undefined;
    const recovered = await callRoute(
      PATHS.sentryStatsGet,
      { statsPeriod: '30d', category: 'error' },
      fetchMock,
      secrets
    );
    expect(recovered.response.status).toBe(200);
    expect(projectCalls).toHaveLength(6);
    expect(statsCalls.count).toBe(1);
  });

  it('keeps existing cached project IDs after a failed batch lookup', async () => {
    const projectCalls: string[] = [];
    let failWeb = false;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = requestUrlOf(input);
      if (url.includes('/stats_v2/')) return new Response(JSON.stringify({ groups: [] }));
      projectCalls.push(url);
      if (url.endsWith('/projects/anaconda-nq/kilocode-web/') && failWeb) {
        return new Response('{}', { status: 500 });
      }
      const slug = url.split('/').at(-2);
      return Response.json({ id: slug === 'kilocode-web' ? '101' : '102', slug });
    });
    const secrets = { IRP_SENTRY_READ_TOKEN: ['sntrys', 'synthetic-only'].join('_') };
    await callRoute(
      PATHS.sentryStatsGet,
      { statsPeriod: '30d', category: 'error' },
      fetchMock,
      secrets
    );
    expect(projectCalls).toHaveLength(3);
    invalidateSentryProjectIdCache('kilocode-web');
    failWeb = true;
    const failed = await callRoute(
      PATHS.sentryStatsGet,
      { statsPeriod: '30d', category: 'error' },
      fetchMock,
      secrets
    );
    expect(failed.response.status).toBe(503);
    expect(projectCalls).toHaveLength(4);

    failWeb = false;
    const recovered = await callRoute(
      PATHS.sentryStatsGet,
      { statsPeriod: '30d', category: 'error' },
      fetchMock,
      secrets
    );
    expect(recovered.response.status).toBe(200);
    expect(projectCalls).toHaveLength(5);
    expect(projectCalls.at(-1)).toContain('/projects/anaconda-nq/kilocode-web/');
  });

  it('fails closed on a missing Sentry token even when every project ID is cached', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = requestUrlOf(input);
      if (url.includes('/stats_v2/')) return new Response(JSON.stringify({ groups: [] }));
      const slug = url.split('/').at(-2);
      return Response.json({ id: slug === 'kilocode-web' ? '101' : '102', slug });
    });
    const secrets = { IRP_SENTRY_READ_TOKEN: ['sntrys', 'synthetic-only'].join('_') };
    await callRoute(
      PATHS.sentryStatsGet,
      { statsPeriod: '30d', category: 'error' },
      fetchMock,
      secrets
    );
    const callsAfterWarm = fetchMock.mock.calls.length;
    const missing = await callRoute(
      PATHS.sentryStatsGet,
      { statsPeriod: '30d', category: 'error' },
      fetchMock,
      {}
    );
    expect(missing.response.status).toBe(503);
    expect(missing.json.status).toBe('not_configured');
    expect(fetchMock).toHaveBeenCalledTimes(callsAfterWarm);
  });

  it('bounds Sentry project ID cache entries by LRU order and TTL', async () => {
    const startedAt = Date.now();
    let now = startedAt;
    let calls = 0;
    const fetchImpl = vi.fn<typeof fetch>(async input => {
      calls += 1;
      const slug = requestUrlOf(input).split('/').at(-2) ?? '';
      return Response.json({ id: { a: '1', b: '2', c: '3' }[slug] ?? '9', slug });
    });
    const cache = new SentryProjectIdCache({ maxEntries: 2, now: () => now, ttlMs: 1000 });
    const args = (allowed: string[]) => ({
      allowedProjects: new Set(allowed),
      deadlineMs: now + 10_000,
      fetchImpl,
      outerSignal: new AbortController().signal,
      token: 'synthetic-token',
    });
    await cache.resolve(args(['a']));
    await cache.resolve(args(['b']));
    expect(calls).toBe(2);
    const hit = await cache.resolve(args(['a']));
    expect(hit.ok && hit.idsBySlug.get('a')).toBe('1');
    expect(calls).toBe(2);
    await cache.resolve(args(['c']));
    expect(calls).toBe(3);
    const stillCached = await cache.resolve(args(['a', 'c']));
    expect(stillCached.ok && stillCached.idsBySlug.get('c')).toBe('3');
    expect(calls).toBe(3);
    await cache.resolve(args(['b']));
    expect(calls).toBe(4);
    now = startedAt + 999;
    const hitAtTtlEdge = await cache.resolve(args(['c']));
    expect(hitAtTtlEdge.ok && hitAtTtlEdge.idsBySlug.get('c')).toBe('3');
    expect(calls).toBe(4);
    now = startedAt + 1000;
    const expired = await cache.resolve(args(['c']));
    expect(expired.ok && expired.idsBySlug.get('c')).toBe('3');
    expect(calls).toBe(5);
  });

  it('invalidates only the requested Sentry project ID cache entries', async () => {
    const lookedUp: string[] = [];
    const fetchImpl = vi.fn<typeof fetch>(async input => {
      const url = requestUrlOf(input);
      lookedUp.push(url);
      const slug = url.split('/').at(-2) ?? '';
      return Response.json({ id: slug === 'a' ? '1' : '2', slug });
    });
    const cache = new SentryProjectIdCache();
    const args = (allowed: string[]) => ({
      allowedProjects: new Set(allowed),
      deadlineMs: Date.now() + 10_000,
      fetchImpl,
      outerSignal: new AbortController().signal,
      token: 'synthetic-token',
    });
    await cache.resolve(args(['a', 'b']));
    expect(lookedUp).toHaveLength(2);
    cache.invalidate('a');
    await cache.resolve(args(['a', 'b']));
    expect(lookedUp).toHaveLength(3);
    expect(lookedUp.at(-1)).toContain('/projects/anaconda-nq/a/');
    cache.invalidate();
    await cache.resolve(args(['a', 'b']));
    expect(lookedUp).toHaveLength(5);
  });

  it('shares Sentry project-ID invalidation between stats.get and traces.waterfall', async () => {
    const projectCalls: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = requestUrlOf(input);
      if (url.includes('/stats_v2/')) return new Response(JSON.stringify({ groups: [] }));
      if (url.includes('/organizations/anaconda-nq/events/')) {
        const project = new URL(url).searchParams.get('project');
        if (project === '101') return new Response(null, { status: 404 });
        return Response.json({ data: [] });
      }
      projectCalls.push(url);
      const slug = url.split('/').at(-2);
      return Response.json({
        id: slug === 'kilocode-web' ? '101' : slug === 'kilo-app' ? '102' : '103',
        slug,
      });
    });
    const secrets = { IRP_SENTRY_READ_TOKEN: ['sntrys', 'synthetic-only'].join('_') };
    await callRoute(
      PATHS.sentryStatsGet,
      { statsPeriod: '30d', category: 'error' },
      fetchMock,
      secrets
    );
    expect(projectCalls).toHaveLength(3);
    const waterfall = await callRoute(
      PATHS.tracesWaterfall,
      {
        repo: 'Kilo-Org/cloud',
        surfaceId: 'perf-profile-cloud',
        window: '7d',
        timeoutMs: 25_000,
      },
      fetchMock,
      secrets
    );
    expect(waterfall.response.status).toBe(404);
    expect(projectCalls).toHaveLength(3);
    await callRoute(
      PATHS.sentryStatsGet,
      { statsPeriod: '30d', category: 'error' },
      fetchMock,
      secrets
    );
    expect(projectCalls).toHaveLength(4);
    expect(projectCalls.at(-1)).toContain('/projects/anaconda-nq/kilocode-web/');
  });

  it('rejects malformed, negative, fractional, oversized, or empty project IDs', async () => {
    const invalidReplies = [
      { id: -1, slug: 'kilocode-web' },
      { id: 1.5, slug: 'kilocode-web' },
      { id: '1'.repeat(21), slug: 'kilocode-web' },
      { id: '', slug: 'kilocode-web' },
    ];
    for (const invalid of invalidReplies) {
      let statsCalls = 0;
      const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
        const url = requestUrlOf(input);
        if (url.includes('/stats_v2/')) {
          statsCalls += 1;
          return new Response(JSON.stringify({ groups: [] }), { status: 200 });
        }
        if (url.endsWith('/projects/anaconda-nq/kilocode-web/')) {
          return new Response(JSON.stringify(invalid), { status: 200 });
        }
        return new Response('{}', { status: 404 });
      });
      const { response, json } = await callRoute(
        PATHS.sentryStatsGet,
        { statsPeriod: '30d', category: 'error' },
        fetchMock,
        { IRP_SENTRY_READ_TOKEN: ['sntrys', 'synthetic-only'].join('_') }
      );
      expect(response.status).toBe(503);
      expect(json.status).toBe('unavailable');
      expect(statsCalls).toBe(0);
    }
  });

  it('fails closed on empty Cloudflare accounts, empty Vercel FOCUS objects, and partial Axiom responses', async () => {
    const emptyCf = await callRoute(
      PATHS.billingCloudflareUsage,
      { kind: 'workers', startDate: '2026-12-10', endDate: '2026-12-16' },
      vi.fn(
        async () =>
          new Response(JSON.stringify({ data: { viewer: { accounts: [] } } }), { status: 200 })
      ),
      { IRP_CF_BILLING_READ_TOKEN: 'cf-synthetic-read-token' }
    );
    expect(emptyCf.response.status).toBe(503);
    expect(emptyCf.json.status).toBe('unavailable');

    const badVercel = await callRoute(
      PATHS.billingVercelCharges,
      { startDate: '2026-12-01', endDate: '2026-12-07' },
      vi.fn(async () => new Response('{}\n', { status: 200 })),
      { IRP_VERCEL_BILLING_TOKEN: 'vercel-synthetic-token' }
    );
    expect(badVercel.response.status).toBe(503);
    expect(badVercel.json.status).toBe('unavailable');

    const partialAxiom = await callRoute(
      PATHS.billingAxiomIngest,
      { startDate: '2026-12-01', endDate: '2026-12-07' },
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              status: { isPartial: true, isEstimate: false },
              tables: [
                {
                  name: '0',
                  fields: [
                    { name: 'dataset', type: 'string' },
                    { name: 'totalBytes', type: 'int64' },
                    { name: 'hours', type: 'int64' },
                  ],
                  columns: [['vercel'], [100], [1]],
                },
              ],
            }),
            { status: 200 }
          )
      ),
      { IRP_AXIOM_AUDIT_READ_TOKEN: ['xaat', 'synthetic-audit-only'].join('-') }
    );
    expect(partialAxiom.response.status).toBe(503);
    expect(partialAxiom.json.status).toBe('unavailable');
  });
});

describe('billing result cache', () => {
  beforeEach(() => {
    invalidateVercelBillingCache();
    invalidateCloudflareBillingCache();
    invalidateAxiomIngestBillingCache();
    invalidateSentryProjectIdCache();
  });

  it('reuses successful Vercel, Cloudflare, and Axiom outputs for repeated date windows', async () => {
    const vercelJsonl = JSON.stringify({
      EffectiveCost: 2,
      ServiceName: 'Fluid Compute',
      ChargeCategory: 'Usage',
    });
    const vercelFetch = vi.fn(async () => new Response(vercelJsonl, { status: 200 }));
    const vercelBody = { startDate: '2026-12-01', endDate: '2026-12-07' };
    const vercelSecrets = { IRP_VERCEL_BILLING_TOKEN: 'vercel-synthetic-token' };

    const firstVercel = await callRoute(
      PATHS.billingVercelCharges,
      vercelBody,
      vercelFetch,
      vercelSecrets
    );
    const secondVercel = await callRoute(
      PATHS.billingVercelCharges,
      vercelBody,
      vercelFetch,
      vercelSecrets
    );
    expect(firstVercel.json).toEqual(secondVercel.json);
    expect(vercelFetch).toHaveBeenCalledTimes(1);

    await callRoute(
      PATHS.billingVercelCharges,
      { startDate: '2026-12-02', endDate: '2026-12-07' },
      vercelFetch,
      vercelSecrets
    );
    expect(vercelFetch).toHaveBeenCalledTimes(2);

    const cloudflareFetch = vi.fn(async (input: RequestInfo | URL) => {
      if (requestUrlOf(input).includes('/billable-usage')) {
        return new Response(
          JSON.stringify({
            success: true,
            errors: null,
            result: [
              {
                ServiceName: 'Workers Paid',
                ServiceFamilyName: 'Workers',
                ConsumedQuantity: 10,
                ConsumedUnit: 'Requests',
                BilledCost: 1,
                EffectiveCost: 1,
                BillingCurrency: 'USD',
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response(
        JSON.stringify({
          data: {
            viewer: {
              accounts: [
                {
                  rows: [
                    {
                      dimensions: { scriptName: 'bouncer' },
                      sum: { requests: 5, subrequests: 0, errors: 0 },
                      quantiles: { cpuTimeP50: 1000, cpuTimeP99: 2000 },
                    },
                  ],
                },
              ],
            },
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    });
    const cloudflareSecrets = { IRP_CF_BILLING_READ_TOKEN: 'cf-synthetic-read-token' };
    const workersBody = { kind: 'workers', startDate: '2026-12-10', endDate: '2026-12-16' };
    const billableBody = { kind: 'billable', startDate: '2026-12-01', endDate: '2026-12-07' };

    await callRoute(PATHS.billingCloudflareUsage, workersBody, cloudflareFetch, cloudflareSecrets);
    await callRoute(PATHS.billingCloudflareUsage, workersBody, cloudflareFetch, cloudflareSecrets);
    expect(cloudflareFetch).toHaveBeenCalledTimes(1);

    await callRoute(PATHS.billingCloudflareUsage, billableBody, cloudflareFetch, cloudflareSecrets);
    await callRoute(PATHS.billingCloudflareUsage, billableBody, cloudflareFetch, cloudflareSecrets);
    expect(cloudflareFetch).toHaveBeenCalledTimes(2);

    const axiomFetch = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            tables: [
              {
                fields: [
                  { name: 'dataset', type: 'string' },
                  { name: 'totalBytes', type: 'int64' },
                  { name: 'hours', type: 'int64' },
                ],
                columns: [['vercel'], [100], [24]],
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
    );
    const axiomSecrets = { IRP_AXIOM_AUDIT_READ_TOKEN: ['xaat', 'synthetic-audit-only'].join('-') };
    const axiomBody = { startDate: '2026-12-01', endDate: '2026-12-07' };

    await callRoute(PATHS.billingAxiomIngest, axiomBody, axiomFetch, axiomSecrets);
    await callRoute(PATHS.billingAxiomIngest, axiomBody, axiomFetch, axiomSecrets);
    expect(axiomFetch).toHaveBeenCalledTimes(1);

    await callRoute(
      PATHS.billingAxiomIngest,
      { startDate: '2026-12-02', endDate: '2026-12-07' },
      axiomFetch,
      axiomSecrets
    );
    expect(axiomFetch).toHaveBeenCalledTimes(2);
  });

  it('never caches failed billing outcomes', async () => {
    const vercelFetch = vi.fn(async () => new Response('{}\n', { status: 200 }));
    const vercelBody = { startDate: '2026-12-01', endDate: '2026-12-07' };
    const vercelSecrets = { IRP_VERCEL_BILLING_TOKEN: 'vercel-synthetic-token' };
    const firstVercel = await callRoute(
      PATHS.billingVercelCharges,
      vercelBody,
      vercelFetch,
      vercelSecrets
    );
    const secondVercel = await callRoute(
      PATHS.billingVercelCharges,
      vercelBody,
      vercelFetch,
      vercelSecrets
    );
    expect(firstVercel.json.status).toBe('unavailable');
    expect(secondVercel.json.status).toBe('unavailable');
    expect(vercelFetch).toHaveBeenCalledTimes(2);

    const cloudflareFetch = vi.fn(
      async () =>
        new Response(JSON.stringify({ success: false, errors: [{ message: 'query failed' }] }), {
          status: 200,
        })
    );
    const cloudflareBody = { kind: 'billable', startDate: '2026-12-01', endDate: '2026-12-07' };
    const cloudflareSecrets = { IRP_CF_BILLING_READ_TOKEN: 'cf-synthetic-read-token' };
    const firstCloudflare = await callRoute(
      PATHS.billingCloudflareUsage,
      cloudflareBody,
      cloudflareFetch,
      cloudflareSecrets
    );
    const secondCloudflare = await callRoute(
      PATHS.billingCloudflareUsage,
      cloudflareBody,
      cloudflareFetch,
      cloudflareSecrets
    );
    expect(firstCloudflare.json.status).toBe('query_error');
    expect(secondCloudflare.json.status).toBe('query_error');
    expect(cloudflareFetch).toHaveBeenCalledTimes(2);

    const axiomFetch = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            status: { isPartial: true, isEstimate: false },
            tables: [],
          }),
          { status: 200 }
        )
    );
    const axiomBody = { startDate: '2026-12-01', endDate: '2026-12-07' };
    const axiomSecrets = { IRP_AXIOM_AUDIT_READ_TOKEN: ['xaat', 'synthetic-audit-only'].join('-') };
    const firstAxiom = await callRoute(
      PATHS.billingAxiomIngest,
      axiomBody,
      axiomFetch,
      axiomSecrets
    );
    const secondAxiom = await callRoute(
      PATHS.billingAxiomIngest,
      axiomBody,
      axiomFetch,
      axiomSecrets
    );
    expect(firstAxiom.json.status).toBe('unavailable');
    expect(secondAxiom.json.status).toBe('unavailable');
    expect(axiomFetch).toHaveBeenCalledTimes(2);
  });

  it('caches AWS Cost Explorer outputs for 1 hour', async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            ResultsByTime: [
              {
                TimePeriod: { Start: '2032-03-01', End: '2032-03-02' },
                Groups: [
                  {
                    Keys: ['Amazon Simple Storage Service', 'TimedStorage-ByteHrs'],
                    Metrics: {
                      UnblendedCost: { Amount: '12.5', Unit: 'USD' },
                      UsageQuantity: { Amount: '5', Unit: 'GB-Mo' },
                    },
                  },
                ],
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
    ) as unknown as typeof fetch;
    const secrets = {
      accessKeyId: ['SYNTHETIC', 'CE', 'ACCESS', 'KEY'].join('_'),
      secretAccessKey: 'synthetic-aws-secret-access-key-0123456789',
    };
    const baseTime = Date.parse('2032-03-01T00:00:00.000Z');
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(baseTime);
    const run = (body: {
      startDate: string;
      endDate: string;
      granularity: 'DAILY';
      groupBy: 'service';
    }) =>
      executeAwsCostExplorer({
        fetchImpl: fetchMock,
        accessKeyId: secrets.accessKeyId,
        secretAccessKey: secrets.secretAccessKey,
        body,
        hardDeadlineMs: Date.now() + 60_000,
      });
    try {
      const body = {
        startDate: '2032-03-01',
        endDate: '2032-03-07',
        granularity: 'DAILY' as const,
        groupBy: 'service' as const,
      };
      const first = await run(body);
      const hit = await run(body);
      expect(first.status).toBe('ok');
      expect(hit).toBe(first);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // Still cached past the 5-minute default TTL.
      nowSpy.mockReturnValue(baseTime + 6 * 60 * 1000);
      const afterFiveMinutes = await run(body);
      expect(afterFiveMinutes).toBe(first);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // Distinct cache key misses.
      const distinct = await run({ ...body, startDate: '2032-02-01' });
      expect(distinct.status).toBe('ok');
      expect(fetchMock).toHaveBeenCalledTimes(2);

      // Expires after the 1-hour AWS Cost Explorer TTL.
      nowSpy.mockReturnValue(baseTime + 60 * 60 * 1000 + 1);
      const expired = await run(body);
      expect(expired.status).toBe('ok');
      expect(expired).not.toBe(first);
      expect(fetchMock).toHaveBeenCalledTimes(3);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('supports per-key and full invalidation', async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            EffectiveCost: 2,
            ServiceName: 'Fluid Compute',
            ChargeCategory: 'Usage',
          }),
          { status: 200 }
        )
    );
    const secrets = { IRP_VERCEL_BILLING_TOKEN: 'vercel-synthetic-token' };
    const first = { startDate: '2026-12-01', endDate: '2026-12-07' };
    const second = { startDate: '2026-12-02', endDate: '2026-12-08' };

    await callRoute(PATHS.billingVercelCharges, first, fetchMock, secrets);
    await callRoute(PATHS.billingVercelCharges, second, fetchMock, secrets);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    invalidateVercelBillingCache('2026-12-01:2026-12-07');
    await callRoute(PATHS.billingVercelCharges, first, fetchMock, secrets);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    await callRoute(PATHS.billingVercelCharges, second, fetchMock, secrets);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    await callRoute(PATHS.billingVercelCharges, first, fetchMock, secrets);
    expect(fetchMock).toHaveBeenCalledTimes(3);

    invalidateVercelBillingCache();
    await callRoute(PATHS.billingVercelCharges, first, fetchMock, secrets);
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it('enforces TTL, entry count, byte cap, LRU eviction, and bounded cache size', () => {
    const cache = new BillingResultCache({
      ttlMs: BILLING_RESULT_CACHE_TTL_MS,
      maxEntries: 2,
      maxBytes: 8,
    });
    const output = (byteLength: number): RouteExecutionOutput => ({
      status: 'ok',
      httpStatus: 200,
      retryAfterSeconds: undefined,
      durationMs: 1,
      rowCount: 0,
      truncated: false,
      encodedBody: new Uint8Array(byteLength),
    });

    cache.set('a', output(4), 0);
    cache.set('b', output(4), 0);
    expect(cache.get('a', 1)).toBeDefined();
    cache.set('c', output(3), 2);
    expect(cache.get('b', 2)).toBeUndefined();
    expect(cache.get('a', 2)).toBeDefined();
    expect(cache.get('c', 2)).toBeDefined();

    // Byte cap evicts the least recently used entry before inserting.
    cache.set('d', output(5), 3);
    expect(cache.get('a', 3)).toBeUndefined();
    expect(cache.get('c', 3)).toBeDefined();
    expect(cache.get('d', 3)).toBeDefined();

    // Entries larger than maxBytes are skipped.
    cache.set('too-big', output(9), 3);
    expect(cache.get('too-big', 3)).toBeUndefined();

    // TTL expiry removes entries relative to their insertion time.
    expect(cache.get('d', 3 + BILLING_RESULT_CACHE_TTL_MS + 1)).toBeUndefined();
    expect(cache.get('c', 3 + BILLING_RESULT_CACHE_TTL_MS + 1)).toBeUndefined();
  });
});
