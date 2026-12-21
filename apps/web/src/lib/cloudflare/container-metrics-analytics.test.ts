import { describe, expect, it, jest } from '@jest/globals';

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  CLOUDFLARE_ACCOUNT_ID: '',
}));

import {
  ContainerMetricsAnalyticsError,
  queryContainerMetricsAnalytics,
} from './container-metrics-analytics';

const REQUIRED_FIELDS = [
  'dimensions_datetimeMinute',
  'dimensions_applicationId',
  'dimensions_instanceId',
  'dimensions_placementId',
  'dimensions_location',
  'dimensions_region',
  'avg_cpuUtilization',
  'avg_memory',
  'avg_rxBandwidthBps',
  'avg_txBandwidthBps',
  'avg_containerUptime',
  'max_memory',
  'max_diskUsage',
  'max_diskUsagePercentage',
  'quantiles_cpuUtilizationP95',
  'quantiles_memoryP95',
  'sum_cpuTimeSec',
  'sum_rxBytes',
  'sum_txBytes',
];

const input = {
  windows: [
    {
      key: 'interval-1',
      instanceId: 'durable-object-id',
      start: '2026-07-31T08:43:00.000Z',
      end: '2026-07-31T08:51:00.000Z',
    },
  ],
};

function response(body: unknown) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

function settingsBody(availableFields = REQUIRED_FIELDS) {
  return {
    data: {
      viewer: {
        accounts: [
          {
            settings: {
              containersMetricsAdaptiveGroups: {
                enabled: true,
                availableFields,
                maxPageSize: 1_000,
                maxNumberOfFields: 30,
                notOlderThan: 2_678_400,
                maxDuration: 86_400,
              },
            },
          },
        ],
      },
    },
    errors: null,
  };
}

describe('queryContainerMetricsAnalytics', () => {
  it('reads the environment fallback at request time and rejects a malformed header before dispatch', async () => {
    const env = jest.replaceProperty(process, 'env', {
      ...process.env,
      CLOUDFLARE_ANALYTICS_API_TOKEN: 'fixture\r\ninvalid',
    });
    const fetch = jest
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(new Response(null, { status: 403 }));
    const options = { accountId: 'account-id', fetch };
    try {
      await expect(queryContainerMetricsAnalytics(input, options)).rejects.toMatchObject({
        code: 'network_error',
        message: 'Cloudflare Analytics request failed before receiving a response.',
      });
      expect(fetch).not.toHaveBeenCalled();

      process.env.CLOUDFLARE_ANALYTICS_API_TOKEN = 'fixture-env-token';
      await expect(queryContainerMetricsAnalytics(input, options)).rejects.toMatchObject({
        code: 'http_error',
        message: expect.stringContaining('HTTP 403'),
      });
      expect(new Headers(fetch.mock.calls[0]?.[1]?.headers).get('authorization')).toBe(
        'Bearer fixture-env-token'
      );
    } finally {
      env.restore();
    }
  });

  it('queries workload metrics by Durable Object ID and normalizes minute samples', async () => {
    const requests: Array<{ query: string; variables: Record<string, unknown> }> = [];
    const fetch = jest.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as {
        query: string;
        variables: Record<string, unknown>;
      };
      requests.push(body);
      if (requests.length === 1) return response(settingsBody());
      return response({
        data: {
          viewer: {
            accounts: [
              {
                m0: [
                  {
                    dimensions: {
                      datetimeMinute: '2026-07-31T08:49:00.000Z',
                      applicationId: 'application-id',
                      instanceId: 'durable-object-id',
                      placementId: 'placement-id',
                      location: 'ord02',
                      region: 'WNAM',
                    },
                    avg: {
                      cpuUtilization: 0.72,
                      memory: 4_000,
                      rxBandwidthBps: 10,
                      txBandwidthBps: 20,
                      containerUptime: 300,
                    },
                    max: { memory: 5_000, diskUsage: 6_000, diskUsagePercentage: 12 },
                    quantiles: { cpuUtilizationP95: 0.9, memoryP95: 4_800 },
                    sum: { cpuTimeSec: 30, rxBytes: 100, txBytes: 200 },
                  },
                ],
              },
            ],
          },
        },
        errors: null,
      });
    }) as typeof globalThis.fetch;

    const result = await queryContainerMetricsAnalytics(input, {
      fetch,
      accountId: 'account-id',
      apiToken: 'analytics-token',
      now: () => new Date('2026-08-01T00:00:00.000Z'),
    });

    expect(requests[1]?.query).toContain('containersMetricsAdaptiveGroups');
    expect(requests[1]?.query).toContain('orderBy: [datetimeMinute_ASC]');
    expect(requests[1]?.variables).toEqual({
      accountTag: 'account-id',
      datetimeStart0: input.windows[0]?.start,
      datetimeEnd0: input.windows[0]?.end,
      instanceIds0: ['durable-object-id'],
    });
    expect(result).toEqual({
      partial: false,
      issues: [],
      rows: [
        expect.objectContaining({
          windowKey: 'interval-1',
          timestamp: '2026-07-31T08:49:00.000Z',
          instanceId: 'durable-object-id',
          placementId: 'placement-id',
          max: expect.objectContaining({ memory: 5_000 }),
        }),
      ],
    });
    expect(JSON.stringify(result)).not.toContain('analytics-token');
  });

  it('reports single-window unscoped GraphQL errors as partial without provider text', async () => {
    let requestCount = 0;
    const fetch = jest.fn(async () => {
      requestCount += 1;
      if (requestCount === 1) return response(settingsBody());
      return response({
        data: { viewer: { accounts: [{ m0: [] }] } },
        errors: [{ message: 'Account data is incomplete', path: ['viewer', 'accounts'] }],
      });
    }) as typeof globalThis.fetch;

    await expect(
      queryContainerMetricsAnalytics(input, {
        fetch,
        accountId: 'account-id',
        apiToken: 'analytics-token',
        now: () => new Date('2026-08-01T00:00:00.000Z'),
      })
    ).resolves.toEqual({
      rows: [],
      partial: true,
      issues: ['Cloudflare Analytics metrics query reported a GraphQL error.'],
    });
  });

  it.each([
    [
      'HTTP failure',
      () => new Response('synthetic-metrics-provider-detail', { status: 502 }),
      'http_error',
      'Cloudflare Analytics returned HTTP 502. Verify the token scope and retry.',
    ],
    [
      'unreadable body',
      () => {
        const body = new ReadableStream({
          start(controller) {
            controller.error(new Error('synthetic-metrics-provider-detail'));
          },
        });
        return new Response(body);
      },
      'network_error',
      'Cloudflare Analytics response could not be read.',
    ],
    [
      'invalid JSON',
      () => new Response('synthetic-metrics-provider-detail'),
      'invalid_json',
      'Cloudflare Analytics returned a non-JSON response.',
    ],
    [
      'unavailable settings with a GraphQL error',
      () => response({ data: null, errors: [{ message: 'synthetic-metrics-provider-detail' }] }),
      'dataset_unavailable',
      'Cloudflare Analytics dataset containersMetricsAdaptiveGroups is unavailable.',
    ],
  ] as const)(
    'rejects %s with a fixed diagnostic',
    async (_name, providerResponse, code, message) => {
      const fetch = jest.fn<typeof globalThis.fetch>().mockResolvedValue(providerResponse());
      const error = await queryContainerMetricsAnalytics(input, {
        fetch,
        accountId: 'account-id',
        apiToken: 'analytics-token',
      }).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(ContainerMetricsAnalyticsError);
      expect(error).toMatchObject({ code, message });
      expect(error).not.toHaveProperty('cause');
    }
  );

  it('fails before the workload query when required fields are unavailable', async () => {
    const fetch = jest.fn(async () =>
      response(settingsBody(REQUIRED_FIELDS.slice(1)))
    ) as typeof globalThis.fetch;

    await expect(
      queryContainerMetricsAnalytics(input, {
        fetch,
        accountId: 'account-id',
        apiToken: 'analytics-token',
      })
    ).rejects.toMatchObject({ code: 'fields_unavailable' });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('rejects responses above the metrics response size cap before JSON parsing', async () => {
    const fetch = jest.fn(
      async () => new Response('x'.repeat(2 * 1024 * 1024 + 1))
    ) as typeof globalThis.fetch;

    await expect(
      queryContainerMetricsAnalytics(input, {
        fetch,
        accountId: 'account-id',
        apiToken: 'analytics-token',
      })
    ).rejects.toMatchObject({
      code: 'response_too_large',
      message: 'Cloudflare Analytics response exceeded the safety limit.',
    });
  });

  it('rejects malformed provider timestamps as an invalid response shape', async () => {
    let requestCount = 0;
    const fetch = jest.fn(async () => {
      requestCount += 1;
      if (requestCount === 1) return response(settingsBody());
      return response({
        data: {
          viewer: {
            accounts: [
              {
                m0: [
                  {
                    dimensions: {
                      datetimeMinute: 'not-a-datetime',
                      applicationId: 'application-id',
                      instanceId: 'durable-object-id',
                      placementId: 'placement-id',
                      location: 'ord02',
                      region: 'WNAM',
                    },
                    avg: {
                      cpuUtilization: 0.72,
                      memory: 4_000,
                      rxBandwidthBps: 10,
                      txBandwidthBps: 20,
                      containerUptime: 300,
                    },
                    max: { memory: 5_000, diskUsage: 6_000, diskUsagePercentage: 12 },
                    quantiles: { cpuUtilizationP95: 0.9, memoryP95: 4_800 },
                    sum: { cpuTimeSec: 30, rxBytes: 100, txBytes: 200 },
                  },
                ],
              },
            ],
          },
        },
        errors: null,
      });
    }) as typeof globalThis.fetch;

    await expect(
      queryContainerMetricsAnalytics(input, {
        fetch,
        accountId: 'account-id',
        apiToken: 'analytics-token',
        now: () => new Date('2026-08-01T00:00:00.000Z'),
      })
    ).rejects.toMatchObject({
      code: 'invalid_response_shape',
      message: 'Cloudflare Analytics metrics response had an unexpected shape.',
    });
  });
});
