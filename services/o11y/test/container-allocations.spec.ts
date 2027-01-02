import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { ACTIVE_EPISODE_TTL_SECONDS } from '../src/alerting/alert-episode';
import {
  evaluateContainerAllocations,
  NATIVE_CONTAINER_APP,
  queryContainerAllocations,
} from '../src/alerting/container-allocations';
import { buildSlackMessage, type AlertPayload } from '../src/alerting/notify';
import { stsBundle } from './sts-bundle-fixture';

const application = {
  id: 'production-id',
  name: 'cloud-agent-next-sandboxcontainers',
  scheduling_policy: 'durable_object',
};

function page(result: unknown[], nextPageToken?: string) {
  return new Response(
    JSON.stringify({ success: true, result, result_info: { next_page_token: nextPageToken } })
  );
}

function instance(id: string, state: string) {
  return { id, status: { state } };
}

function makeEnv(token = 'test-token') {
  const store = new Map<string, string>();
  const get = vi.fn(async (keyOrKeys: string | string[]) => {
    if (Array.isArray(keyOrKeys)) {
      const result = new Map<string, string | null>();
      for (const key of keyOrKeys) result.set(key, store.get(key) ?? null);
      return result;
    }
    return store.get(keyOrKeys) ?? null;
  });
  const put = vi.fn(async (key: string, value: string, _options?: KVNamespacePutOptions) => {
    store.set(key, value);
  });
  const del = vi.fn(async (key: string) => {
    store.delete(key);
  });
  return {
    env: {
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      O11Y_CF_ACCOUNT_ID: 'test-account',
      O11Y_ALERT_STATE: { get, put, delete: del } as unknown as KVNamespace,
      STS: stsBundle({
        O11Y_CF_CONTAINERS_API_TOKEN: token,
        O11Y_SLACK_WEBHOOK_PAGE: 'https://hooks.slack.com/page',
        O11Y_SLACK_WEBHOOK_TICKET: 'https://hooks.slack.com/ticket',
      }),
    },
    store,
    get,
    put,
  };
}

describe('queryContainerAllocations', () => {
  it('discovers only the exact production app, paginates both lists, and counts unique allocations', async () => {
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        page([{ ...application, id: 'staging-id', name: `${application.name}-staging` }], 'apps/+2')
      )
      .mockResolvedValueOnce(page([application]))
      .mockResolvedValueOnce(
        page([instance('a', 'running'), instance('b', 'provisioning')], 'instances/+2')
      )
      .mockResolvedValueOnce(
        page([instance('a', 'running'), instance('c', 'stopping'), instance('c', 'stopping')])
      );

    await expect(queryContainerAllocations(makeEnv().env, fetchFn)).resolves.toEqual({
      running: 1,
      provisioning: 1,
      stopping: 1,
    });
    const urls = fetchFn.mock.calls.map(
      ([input]) =>
        new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
    );
    expect(urls.map(url => url.pathname)).toEqual([
      '/client/v4/accounts/test-account/containers/applications',
      '/client/v4/accounts/test-account/containers/applications',
      '/client/v4/accounts/test-account/containers/applications/production-id/instances-v2',
      '/client/v4/accounts/test-account/containers/applications/production-id/instances-v2',
    ]);
    expect(urls.map(url => Object.fromEntries(url.searchParams))).toEqual([
      { name: application.name, per_page: '100' },
      { name: application.name, per_page: '100', page_token: 'apps/+2' },
      { state: 'active', per_page: '1000' },
      { state: 'active', per_page: '1000', page_token: 'instances/+2' },
    ]);
    for (const [, init] of fetchFn.mock.calls) {
      expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer test-token');
      expect(init?.signal).toBeInstanceOf(AbortSignal);
    }
  });

  it('returns zero allocations for an application without instances or max_instances fields', async () => {
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(page([application]))
      .mockResolvedValueOnce(page([]));
    await expect(queryContainerAllocations(makeEnv().env, fetchFn)).resolves.toEqual({
      running: 0,
      provisioning: 0,
      stopping: 0,
    });
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it('rejects staging-only discovery instead of querying staging allocations', async () => {
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(page([{ ...application, name: `${application.name}-staging` }]));
    await expect(queryContainerAllocations(makeEnv().env, fetchFn)).rejects.toThrow(
      `Container application not found: ${application.name}`
    );
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('rejects an application not managed by Durable Objects', async () => {
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(page([{ ...application, scheduling_policy: 'default' }]));
    await expect(queryContainerAllocations(makeEnv().env, fetchFn)).rejects.toThrow(
      'not a Durable Object-managed application'
    );
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it.each(['applications', 'instances'])('rejects HTTP errors from %s', async stage => {
    const fetchFn = vi.fn<typeof fetch>();
    if (stage === 'instances') fetchFn.mockResolvedValueOnce(page([application]));
    fetchFn.mockResolvedValueOnce(new Response('unavailable', { status: 503 }));
    await expect(queryContainerAllocations(makeEnv().env, fetchFn)).rejects.toThrow(
      'Container allocations request failed (503)'
    );
  });

  it.each([
    ['applications', { success: false, result: [], result_info: {} }],
    ['instances', { success: false, result: [], result_info: {} }],
    ['applications', { success: true, result: [{ id: 'missing-name' }], result_info: {} }],
    ['instances', { success: true, result: [instance('a', 'unknown')], result_info: {} }],
    ['instances', { success: true, result: [] }],
  ])('rejects unsuccessful or invalid %s data: %j', async (stage, body) => {
    const fetchFn = vi.fn<typeof fetch>();
    if (stage === 'instances') fetchFn.mockResolvedValueOnce(page([application]));
    fetchFn.mockResolvedValueOnce(new Response(JSON.stringify(body)));
    await expect(queryContainerAllocations(makeEnv().env, fetchFn)).rejects.toThrow();
  });

  it.each(['applications', 'instances'])('bounds %s pagination to 50 pages', async stage => {
    const fetchFn = vi.fn<typeof fetch>().mockImplementation(async () => page([], 'more'));
    if (stage === 'instances') fetchFn.mockResolvedValueOnce(page([application]));
    await expect(queryContainerAllocations(makeEnv().env, fetchFn)).rejects.toThrow(
      stage === 'instances' ? 'pagination exceeded 50 pages' : 'Container application not found'
    );
    expect(fetchFn).toHaveBeenCalledTimes(stage === 'instances' ? 51 : 50);
  });

  it('fails before fetching when the API token is missing', async () => {
    const { env } = makeEnv('');
    const fetchFn = vi.fn<typeof fetch>();
    await expect(queryContainerAllocations(env, fetchFn)).rejects.toThrow(
      'O11Y_CF_CONTAINERS_API_TOKEN secret is not configured'
    );
    expect(fetchFn).not.toHaveBeenCalled();
  });
});

describe('evaluateContainerAllocations', () => {
  let log: MockInstance<typeof console.log>;

  const EPISODE_KEY = `o11y:episode:page:container_capacity:cloudflare:${application.name}:containers`;

  type EvaluationEnv = {
    O11Y_CF_ACCOUNT_ID: string;
    O11Y_ALERT_STATE: KVNamespace;
    STS: Env['STS'];
    STS_BROKER_CALLER_HMAC_KEY?: string;
  };

  beforeEach(() => {
    log = vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function evaluateAt(
    env: EvaluationEnv,
    total: number,
    notify: (alert: AlertPayload) => Promise<void>
  ) {
    await evaluateContainerAllocations(
      env,
      async () => ({ running: total, provisioning: 0, stopping: 0 }),
      notify
    );
  }

  it.each([
    [499, null, null, null],
    [500, 'info', 500, 14400],
    [999, 'info', 500, 14400],
    [1000, 'ticket', 1000, 14400],
    [1499, 'ticket', 1000, 14400],
    [1500, 'ticket', 1000, 14400],
    [4999, 'ticket', 1000, 14400],
    [5000, 'page', 5000, 900],
  ] as const)(
    'evaluates %i allocations at the exact severity boundary',
    async (total, severity, threshold, ttl) => {
      const { env, put } = makeEnv();
      const counts = { running: total - 3, provisioning: 2, stopping: 1 };
      const notify = vi.fn(async (_alert: AlertPayload) => {});
      await evaluateContainerAllocations(env, async () => counts, notify);

      expect(log).toHaveBeenCalledTimes(1);
      expect(JSON.parse(String(log.mock.calls[0][0]))).toEqual({
        metric: 'container_allocations',
        application: application.name,
        observedAt: expect.any(String) as string,
        allocatedInstances: total,
        ...counts,
      });
      if (severity === null) {
        expect(notify).not.toHaveBeenCalled();
        expect(put).not.toHaveBeenCalled();
        return;
      }
      expect(notify).toHaveBeenCalledExactlyOnceWith(
        {
          alertType: 'container_capacity',
          severity,
          provider: 'cloudflare',
          model: application.name,
          clientName: 'containers',
          allocatedInstances: total,
          thresholdCount: threshold,
          counts,
        },
        env
      );
      expect(put).toHaveBeenCalledWith(
        `o11y:alert:${severity}:container_capacity:cloudflare:${application.name}:containers`,
        expect.any(String),
        { expirationTtl: ttl }
      );
      if (severity === 'page') {
        expect(put).toHaveBeenCalledTimes(2);
        const episodePut = put.mock.calls.find(([key]) => key === EPISODE_KEY);
        expect(episodePut?.[2]).toEqual({ expirationTtl: ACTIVE_EPISODE_TTL_SECONDS });
        expect(JSON.parse(String(episodePut?.[1]))).toEqual({
          active: true,
          consecutiveBelowCount: 0,
          ttlRefreshedAt: expect.any(Number) as number,
        });
      } else {
        expect(put).toHaveBeenCalledTimes(1);
      }
    }
  );

  it('pages once while the level holds and keeps lower severities cooldown-gated', async () => {
    const { env, store } = makeEnv();
    const notify = vi.fn(async (_alert: AlertPayload) => {});
    for (const total of [500, 500, 1000, 500, 5000, 5000, 1000, 500]) {
      await evaluateAt(env, total, notify);
    }
    expect(notify.mock.calls.map(([alert]) => alert.severity)).toEqual(['info', 'ticket', 'page']);
    expect(
      store.has(`o11y:alert:page:container_capacity:cloudflare:${application.name}:containers`)
    ).toBe(true);
    expect(JSON.parse(store.get(EPISODE_KEY) ?? '')).toEqual({
      active: true,
      consecutiveBelowCount: 2,
      ttlRefreshedAt: expect.any(Number) as number,
    });
  });

  it('closes the episode after three consecutive ticks below the page threshold and pages again on the next crossing', async () => {
    const { env, store, put } = makeEnv();
    const notify = vi.fn(async (_alert: AlertPayload) => {});
    for (const total of [5000, 5000, 5000, 4999, 4999, 4999, 4000, 5000]) {
      await evaluateAt(env, total, notify);
    }

    expect(put).toHaveBeenCalledWith(
      EPISODE_KEY,
      JSON.stringify({ active: false, consecutiveBelowCount: 0 }),
      { expirationTtl: 900 }
    );
    expect(
      store.has(`o11y:alert:page:container_capacity:cloudflare:${application.name}:containers`)
    ).toBe(true);
    expect(notify).toHaveBeenCalledTimes(2);
    expect(notify.mock.calls.map(([alert]) => alert.severity)).toEqual(['page', 'page']);
    expect(JSON.parse(store.get(EPISODE_KEY) ?? '')).toEqual({
      active: true,
      consecutiveBelowCount: 0,
      ttlRefreshedAt: expect.any(Number) as number,
    });
  });

  it('does not fall through while above the page threshold, and a below-threshold reading follows the ticket cooldown', async () => {
    const { env, store } = makeEnv();
    const notify = vi.fn(async (_alert: AlertPayload) => {});

    await evaluateAt(env, 5000, notify);
    store.delete(`o11y:alert:page:container_capacity:cloudflare:${application.name}:containers`);

    // Still page-level: the open episode suppresses a second page and no
    // ticket or info may describe a condition the page already escalated.
    await evaluateAt(env, 5000, notify);
    expect(notify).toHaveBeenCalledTimes(1);

    // Below the page threshold there is no current page breach, so the ticket
    // tier keeps its own cooldown.
    await evaluateAt(env, 1500, notify);
    expect(notify.mock.calls.map(([alert]) => alert.severity)).toEqual(['page', 'ticket']);
  });

  it('seeds an open legacy episode on the first clear, resets on an early recross, and pages only after three clears', async () => {
    const { env, store } = makeEnv();
    const markerKey = `o11y:alert:page:container_capacity:cloudflare:${application.name}:containers`;
    store.set(markerKey, new Date().toISOString());
    const notify = vi.fn(async (_alert: AlertPayload) => {});
    await evaluateAt(env, 1500, notify);
    expect(JSON.parse(store.get(EPISODE_KEY) ?? '')).toEqual({
      active: true,
      consecutiveBelowCount: 1,
      ttlRefreshedAt: expect.any(Number) as number,
    });
    expect(notify).not.toHaveBeenCalled();

    // A recross before three clears resets the streak without paging.
    await evaluateAt(env, 5000, notify);
    expect(JSON.parse(store.get(EPISODE_KEY) ?? '')).toEqual({
      active: true,
      consecutiveBelowCount: 0,
      ttlRefreshedAt: expect.any(Number) as number,
    });
    expect(notify).not.toHaveBeenCalled();

    for (let check = 0; check < 3; check += 1) {
      await evaluateAt(env, 1500, notify);
    }
    expect(store.get(EPISODE_KEY)).toBe(
      JSON.stringify({ active: false, consecutiveBelowCount: 0 })
    );
    expect(store.has(markerKey)).toBe(true);
    expect(notify).not.toHaveBeenCalled();

    await evaluateAt(env, 5000, notify);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0][0]).toMatchObject({ severity: 'page' });
    expect(store.has(markerKey)).toBe(true);
  });

  it('does not close an unresolved page when a check cannot query the API', async () => {
    const { env } = makeEnv();
    const notify = vi.fn(async (_alert: AlertPayload) => {});
    const query = vi.fn(async () => ({ running: 5000, provisioning: 0, stopping: 0 }));
    await evaluateContainerAllocations(env, query, notify);
    query.mockRejectedValue(new Error('Cloudflare unavailable'));
    for (let check = 0; check < 3; check += 1) {
      await expect(evaluateContainerAllocations(env, query, notify)).rejects.toThrow(
        'Cloudflare unavailable'
      );
    }

    query.mockResolvedValue({ running: 5000, provisioning: 0, stopping: 0 });
    await evaluateContainerAllocations(env, query, notify);
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it('does not record an episode or cooldown marker after notification failure and retries', async () => {
    const { env, put } = makeEnv();
    const query = async () => ({ running: 5000, provisioning: 0, stopping: 0 });
    const notify = vi.fn(async (_alert: AlertPayload) => {});
    notify.mockRejectedValueOnce(new Error('Slack unavailable'));
    await expect(evaluateContainerAllocations(env, query, notify)).rejects.toThrow(
      'Slack unavailable'
    );
    expect(put).not.toHaveBeenCalled();
    await evaluateContainerAllocations(env, query, notify);
    expect(notify).toHaveBeenCalledTimes(2);
    expect(put).toHaveBeenCalledTimes(2);
  });

  it('recovers from invalid persisted episode state', async () => {
    const { env, store } = makeEnv();
    store.set(EPISODE_KEY, JSON.stringify({ active: true, consecutiveBelowCount: 9 }));
    const notify = vi.fn(async (_alert: AlertPayload) => {});
    await evaluateAt(env, 5000, notify);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(JSON.parse(store.get(EPISODE_KEY) ?? '')).toEqual({
      active: true,
      consecutiveBelowCount: 0,
      ttlRefreshedAt: expect.any(Number) as number,
    });
  });
});

describe('buildSlackMessage for container allocations', () => {
  it('shows actual allocations, operational threshold, and state breakdown without invented utilization or max', () => {
    const message = buildSlackMessage({
      alertType: 'container_capacity',
      severity: 'page',
      provider: 'cloudflare',
      model: NATIVE_CONTAINER_APP,
      clientName: 'containers',
      allocatedInstances: 5012,
      thresholdCount: 5000,
      counts: { running: 4900, provisioning: 100, stopping: 12 },
    }) as { blocks: { text?: { text: string }; fields?: { text: string }[] }[] };
    const metricText = message.blocks
      .slice(0, 3)
      .flatMap(block => [block.text?.text ?? '', ...(block.fields?.map(field => field.text) ?? [])])
      .join('\n');
    expect(metricText).toContain('PAGE');
    expect(metricText).toContain(application.name);
    expect(metricText).toContain('*Allocated containers:*\n5012');
    expect(metricText).toContain('*Alert threshold:*\n5000 containers');
    expect(metricText).toContain('*Running:*\n4900');
    expect(metricText).toContain('Provisioning: 100');
    expect(metricText).toContain('Stopping: 12');
    expect(metricText).toContain('Threshold is operational, not a Cloudflare limit.');
    expect(metricText).not.toMatch(/utilization|maximum|\bmax\b|%|5012\s*\//i);

    const guidance = message.blocks
      .slice(3)
      .flatMap(block => [block.text?.text ?? '', ...(block.fields?.map(field => field.text) ?? [])])
      .join('\n');
    expect(guidance).toContain('Next step:');
    expect(guidance).toContain(
      'https://github.com/Kilo-Org/on-call/blob/main/runbooks/cloud-agent-container-capacity-alert.md'
    );
  });

  it('keeps ticket allocation messages free of page guidance', () => {
    const message = buildSlackMessage({
      alertType: 'container_capacity',
      severity: 'ticket',
      provider: 'cloudflare',
      model: NATIVE_CONTAINER_APP,
      clientName: 'containers',
      allocatedInstances: 1200,
      thresholdCount: 1000,
      counts: { running: 1200, provisioning: 0, stopping: 0 },
    });
    const text = JSON.stringify(message);
    expect(text).not.toContain('Next step:');
    expect(text).not.toContain('Runbook:');
  });
});
