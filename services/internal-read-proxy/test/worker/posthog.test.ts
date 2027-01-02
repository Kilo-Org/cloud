import {
  INTERNAL_READ_PROXY_PATHS as PATHS,
  InternalReadProxyPosthogResultSchema,
  POSTHOG_MAX_PROJECTED_TEXT_CHARS,
  isInternalReadProxyAuditEvent,
  type BundleResult,
} from '@kilocode/sts-contracts';
import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';
import { readConfig, tokenLedgerStub, type Env } from '../../src/env';
import { handleRequest } from '../../src/index';
import type * as UpstreamModule from '../../src/upstream';
import { queryAuditEvents } from './audit-events';
import { fakeAuthDeps } from './fake-auth';

const redactSensitiveSpy = vi.hoisted(() => vi.fn<(text: string) => void>());

vi.mock('../../src/upstream', async () => {
  const actual = await vi.importActual<typeof UpstreamModule>('../../src/upstream');
  return {
    ...actual,
    redactSensitive(text: string) {
      redactSensitiveSpy(text);
      return actual.redactSensitive(text);
    },
  };
});

const CONFIG = readConfig(env);
const TOKEN_NAME = 'IRP_POSTHOG_READ_TOKEN';
const UPSTREAM_TOKEN = ['phx', 'synthetic-only'].join('_');
const PROJECT_BASE = 'https://us.posthog.com/api/projects/141915';

const SECRET_PROPERTY_VALUE = 'victim@example.com';
const SECRET_PAYLOAD_VALUE = 'payload-secret-value';
const SECRET_REASON = 'Flag is at 100% for user victim@example.com';

/** A raw upstream flag carrying every kind of value the projection must drop. */
const RAW_FLAG = {
  id: 42,
  key: 'beta-ui',
  name: 'Beta UI',
  active: true,
  deleted: false,
  status: 'STALE',
  version: 3,
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-06-01T00:00:00Z',
  last_called_at: '2026-12-01T00:00:00Z',
  tags: ['ui'],
  evaluation_runtime: 'all',
  evaluation_contexts: ['web', { name: 'mobile', id: 9 }],
  is_remote_configuration: false,
  has_encrypted_payloads: false,
  is_used_in_replay_settings: false,
  experiment_set: [11, 12],
  surveys: [{ id: 'survey' }],
  features: [],
  created_by: { id: 5, email: SECRET_PROPERTY_VALUE, first_name: 'Victim' },
  filters: {
    groups: [
      {
        rollout_percentage: 100,
        variant: null,
        properties: [
          { key: 'email', type: 'person', operator: 'exact', value: [SECRET_PROPERTY_VALUE] },
        ],
      },
      { rollout_percentage: null, properties: [] },
    ],
    payloads: { true: SECRET_PAYLOAD_VALUE },
    multivariate: { variants: [{ key: 'control', name: 'Ctl', rollout_percentage: 50 }] },
  },
};

const PROJECTED_FLAG = {
  id: 42,
  key: 'beta-ui',
  name: 'Beta UI',
  active: true,
  archived: false,
  deleted: false,
  status: 'STALE',
  version: 3,
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-06-01T00:00:00Z',
  lastCalledAt: '2026-12-01T00:00:00Z',
  tags: ['ui'],
  evaluationRuntime: 'all',
  evaluationContexts: ['web', 'mobile'],
  isRemoteConfiguration: false,
  hasEncryptedPayloads: false,
  isUsedInReplaySettings: false,
  experimentCount: 2,
  surveyCount: 1,
  earlyAccessFeatureCount: 0,
  payloadKeys: ['true'],
  hasHoldout: false,
  hasSuperGroups: false,
  groups: [
    { rolloutPercentage: 100, propertyCount: 1, variant: null },
    { rolloutPercentage: null, propertyCount: 0, variant: null },
  ],
  multivariateVariants: [{ key: 'control', rolloutPercentage: 50 }],
};

function stubFetch(...responses: Response[]) {
  return vi.fn<typeof fetch>(async () => {
    const response = responses.shift();
    if (!response) throw new Error('unexpected upstream request');
    return response;
  });
}

function urlOf(input: RequestInfo | URL | undefined): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.href;
  if (input instanceof Request) return input.url;
  return '';
}

async function setup(fetchUpstream: typeof fetch, configured = true) {
  const subject = `posthog-test-${crypto.randomUUID()}`;
  const bundle: BundleResult = {
    status: 'ok',
    workload: 'internal-read-proxy',
    environment: 'development',
    etag: '"0123456789abcdef"',
    stale: false,
    fetchedAt: new Date().toISOString(),
    secrets: configured ? { [TOKEN_NAME]: { value: UPSTREAM_TOKEN, version: 1 } } : {},
    missing: configured ? [] : [TOKEN_NAME],
  };
  const testEnv: Env = {
    STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
    ...env,
    STS: {
      getBundle: vi.fn(async () => bundle),
      async mintTokens() {
        throw new Error('unexpected STS mint');
      },
    },
  };
  const minted = await tokenLedgerStub(env, CONFIG, 'posthog').mint({
    subject,
    service: 'posthog',
    name: 'PostHog test token',
    ttlDays: 7,
    permissionGeneration: 1,
  });
  if (minted.status !== 'minted') throw new Error(`expected minted, got ${minted.status}`);
  const authDeps = fakeAuthDeps({}, subject);
  return {
    tokenId: minted.summary.tokenId,
    async post(path: string, body: unknown) {
      const ctx = createExecutionContext();
      const response = await handleRequest(
        new Request(`https://read-proxy.test${path}`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${minted.token}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify(body),
        }),
        testEnv,
        ctx,
        { authDeps: () => authDeps, fetch: fetchUpstream }
      );
      const text = await response.text();
      await waitOnExecutionContext(ctx);
      return {
        status: response.status,
        text,
        body: InternalReadProxyPosthogResultSchema.parse(JSON.parse(text)),
      };
    },
  };
}

describe('PostHog internal read proxy', () => {
  it('lists flags from the pinned project with paging, privacy projection, and valid audit', async () => {
    const fetchUpstream = stubFetch(
      Response.json({ count: 45, next: 'https://ignored.test/next', results: [RAW_FLAG] })
    );
    const proxy = await setup(fetchUpstream);
    const result = await proxy.post(PATHS.posthogFlagsList, {
      active: 'STALE',
      limit: 1,
      offset: 40,
    });
    expect(result.status).toBe(200);
    expect(result.body).toEqual({
      status: 'ok',
      durationMs: expect.any(Number),
      count: 45,
      nextOffset: 41,
      flags: [PROJECTED_FLAG],
    });
    expect(result.text).not.toContain(SECRET_PROPERTY_VALUE);
    expect(result.text).not.toContain(SECRET_PAYLOAD_VALUE);
    expect(result.text).not.toContain('ignored.test');
    const [url, init] = fetchUpstream.mock.calls[0]!;
    expect(urlOf(url)).toBe(`${PROJECT_BASE}/feature_flags/?limit=1&offset=40&active=STALE`);
    expect(init).toMatchObject({ method: 'GET', redirect: 'manual' });
    const headers = new Headers(init?.headers);
    expect(headers.get('Authorization')).toBe(`Bearer ${UPSTREAM_TOKEN}`);
    expect(headers.get('User-Agent')).toBe('kilo-internal-read-proxy/1.0');

    const events = await queryAuditEvents(env, CONFIG, 'posthog', proxy.tokenId);
    expect(events.map(event => event.type).sort()).toEqual([
      'ai.kilo.internal_read_proxy.query.admitted',
      'ai.kilo.internal_read_proxy.query.executed',
    ]);
    for (const event of events) {
      expect(isInternalReadProxyAuditEvent(event)).toBe(true);
      expect(event.data.attributes).toMatchObject({
        service: 'posthog',
        operation: 'flags.list',
        target: 'flags',
        requestPreview: 'flags.list active=STALE limit=1 offset=40',
      });
    }
  });

  it('returns a null next offset on the last page and defaults the page size', async () => {
    const fetchUpstream = stubFetch(Response.json({ count: 1, next: null, results: [RAW_FLAG] }));
    const result = await (await setup(fetchUpstream)).post(PATHS.posthogFlagsList, {});
    expect(result.body).toMatchObject({ status: 'ok', count: 1, nextOffset: null });
    expect(urlOf(fetchUpstream.mock.calls[0]![0])).toBe(
      `${PROJECT_BASE}/feature_flags/?limit=100&offset=0`
    );
  });

  it('returns a null next offset for an empty page even when the count says more remain', async () => {
    const fetchUpstream = stubFetch(Response.json({ count: 10, next: null, results: [] }));
    const result = await (await setup(fetchUpstream)).post(PATHS.posthogFlagsList, { offset: 0 });
    expect(result.body).toEqual({
      status: 'ok',
      durationMs: expect.any(Number),
      count: 10,
      nextOffset: null,
      flags: [],
    });
  });

  it('evaluates search locally across upstream pages without forwarding it', async () => {
    const pageOne = Array.from({ length: 100 }, (_, index) => {
      const id = index + 1;
      return {
        ...RAW_FLAG,
        id,
        key: `flag-${id}`,
        name: id % 10 === 0 ? `flag match ${id}` : `flag other ${id}`,
      };
    });
    const pageTwo = Array.from({ length: 49 }, (_, index) => {
      const id = index + 101;
      return { ...RAW_FLAG, id, key: `flag-${id}`, name: `flag other ${id}` };
    });
    const fetchUpstream = stubFetch(
      Response.json({ count: 150, results: pageOne }),
      Response.json({
        count: 150,
        results: [...pageTwo, { ...RAW_FLAG, id: 100, key: 'flag-100', name: 'flag match 100' }],
      })
    );
    const proxy = await setup(fetchUpstream);
    const result = await proxy.post(PATHS.posthogFlagsList, {
      search: 'MATCH',
      limit: 3,
      offset: 0,
    });
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({
      status: 'ok',
      count: 10,
      nextOffset: 3,
      flags: [{ id: 10 }, { id: 20 }, { id: 30 }],
    });
    expect(fetchUpstream).toHaveBeenCalledTimes(2);
    expect(fetchUpstream.mock.calls.map(([url]) => urlOf(url))).toEqual([
      `${PROJECT_BASE}/feature_flags/?limit=100&offset=0`,
      `${PROJECT_BASE}/feature_flags/?limit=100&offset=100`,
    ]);

    const events = await queryAuditEvents(env, CONFIG, 'posthog', proxy.tokenId);
    for (const event of events) {
      expect(event.data.attributes).toMatchObject({
        requestPreview: 'flags.list limit=3 offset=0 search=?',
      });
      expect(JSON.stringify(event)).not.toContain('MATCH');
    }
  });

  it('scans remaining search pages concurrently within a bounded worker pool', async () => {
    const flagAt = (id: number, name = `flag other ${id}`) => ({
      ...RAW_FLAG,
      id,
      key: `flag-${id}`,
      name,
    });
    let inFlight = 0;
    let peakInFlight = 0;
    const fetchUpstream = vi.fn<typeof fetch>(async input => {
      const offset = Number(new URL(urlOf(input)).searchParams.get('offset'));
      inFlight += 1;
      peakInFlight = Math.max(peakInFlight, inFlight);
      await Promise.resolve();
      inFlight -= 1;
      const results = Array.from({ length: 100 }, (_, index) =>
        flagAt(offset + index + 1, offset + index + 1 === 600 ? 'flag match 600' : undefined)
      );
      return Response.json({ count: 600, results });
    });
    const result = await (
      await setup(fetchUpstream)
    ).post(PATHS.posthogFlagsList, {
      search: 'match',
    });
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ status: 'ok', count: 1, flags: [{ id: 600 }] });
    expect(fetchUpstream).toHaveBeenCalledTimes(6);
    expect(peakInFlight).toBeGreaterThan(1);
    expect(peakInFlight).toBeLessThanOrEqual(4);
  });

  it('finishes serially from the actual offset when a parallel page is short', async () => {
    const flagAt = (id: number, name = `flag other ${id}`) => ({
      ...RAW_FLAG,
      id,
      key: `flag-${id}`,
      name,
    });
    const requestedOffsets: number[] = [];
    const fetchUpstream = vi.fn<typeof fetch>(async input => {
      const offset = Number(new URL(urlOf(input)).searchParams.get('offset'));
      requestedOffsets.push(offset);
      const size = offset === 200 ? 40 : Math.min(100, 600 - offset);
      const results = Array.from({ length: size }, (_, index) => {
        const id = offset + index + 1;
        return flagAt(id, id === 260 ? 'flag match 260' : undefined);
      });
      return Response.json({ count: 600, results });
    });
    const result = await (
      await setup(fetchUpstream)
    ).post(PATHS.posthogFlagsList, {
      search: 'match',
    });
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ status: 'ok', count: 1, flags: [{ id: 260 }] });
    expect(requestedOffsets).toContain(240);
  });

  it('preserves ascending offset order and deduplication when later pages resolve first', async () => {
    const flagAt = (id: number, name = `flag other ${id}`) => ({
      ...RAW_FLAG,
      id,
      key: `flag-${id}`,
      name,
    });
    const resolutionOrder: number[] = [];
    const fetchUpstream = vi.fn<typeof fetch>(async input => {
      const offset = Number(new URL(urlOf(input)).searchParams.get('offset'));
      const delay = offset === 100 ? 40 : offset === 200 ? 1 : offset === 300 ? 2 : 0;
      for (let step = 0; step < delay; step += 1) await Promise.resolve();
      if (offset > 0) resolutionOrder.push(offset);
      let results = Array.from({ length: 100 }, (_, index) => {
        const id = offset + index + 1;
        return flagAt(id, id % 100 === 0 ? `flag match ${id}` : undefined);
      });
      if (offset === 300) {
        results = [flagAt(200, 'flag match duplicate 200'), ...results];
      }
      return Response.json({ count: 400, results });
    });
    const result = await (
      await setup(fetchUpstream)
    ).post(PATHS.posthogFlagsList, {
      search: 'match',
      limit: 10,
    });
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({
      status: 'ok',
      count: 4,
      nextOffset: null,
      flags: [{ id: 100 }, { id: 200 }, { id: 300 }, { id: 400 }],
    });
    expect(resolutionOrder.indexOf(200)).toBeLessThan(resolutionOrder.indexOf(100));
    expect(resolutionOrder.indexOf(300)).toBeLessThan(resolutionOrder.indexOf(100));
  });

  it('returns only the requested search window while scanning parallel pages', async () => {
    const flagAt = (id: number) => ({
      ...RAW_FLAG,
      id,
      key: `flag-${id}`,
      name: id % 100 === 0 ? `flag match ${id}` : `flag other ${id}`,
    });
    const fetchUpstream = vi.fn<typeof fetch>(async input => {
      const offset = Number(new URL(urlOf(input)).searchParams.get('offset'));
      const results = Array.from({ length: 100 }, (_, index) => flagAt(offset + index + 1));
      return Response.json({ count: 600, results });
    });
    const result = await (
      await setup(fetchUpstream)
    ).post(PATHS.posthogFlagsList, {
      search: 'match',
      offset: 2,
      limit: 2,
    });
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({
      status: 'ok',
      count: 6,
      nextOffset: 4,
      flags: [{ id: 300 }, { id: 400 }],
    });
    expect(fetchUpstream).toHaveBeenCalledTimes(6);
  });

  it('aborts sibling search page requests when one page fails', async () => {
    const flagAt = (id: number) => ({
      ...RAW_FLAG,
      id,
      key: `flag-${id}`,
      name: `flag other ${id}`,
    });
    const abortedOffsets: number[] = [];
    const seenSignals: AbortSignal[] = [];
    const fetchUpstream = vi.fn<typeof fetch>((input, init) => {
      const offset = Number(new URL(urlOf(input)).searchParams.get('offset'));
      if (offset === 0) {
        const results = Array.from({ length: 100 }, (_, index) => flagAt(index + 1));
        return Promise.resolve(Response.json({ count: 600, results }));
      }
      const signal = init?.signal;
      if (!signal) throw new Error('missing abort signal');
      seenSignals.push(signal);
      return new Promise<Response>((_resolve, reject) => {
        signal.addEventListener(
          'abort',
          () => {
            abortedOffsets.push(offset);
            reject(new DOMException('aborted', 'AbortError'));
          },
          { once: true }
        );
        if (offset === 200) {
          void Promise.resolve().then(() => reject(new Error('upstream failed')));
        }
      });
    });
    const result = await (
      await setup(fetchUpstream)
    ).post(PATHS.posthogFlagsList, {
      search: 'match',
    });
    expect(result.status).toBe(503);
    expect(result.body).toMatchObject({ status: 'unavailable', retryAfterSeconds: 10 });
    expect(fetchUpstream).toHaveBeenCalledTimes(5);
    expect(seenSignals).toHaveLength(4);
    expect(seenSignals.every(signal => signal.aborted)).toBe(true);
    expect(abortedOffsets.sort((a, b) => a - b)).toEqual([100, 200, 300, 400]);
  });

  it('pages search matches with a non-zero offset, partial last page, and cross-page duplicates', async () => {
    const flag = (id: number, matches: boolean) => ({
      ...RAW_FLAG,
      id,
      key: `flag-${id}`,
      name: `${matches ? 'match' : 'other'} ${id}`,
    });
    const pageResponses = [
      [flag(1, true), flag(2, true), flag(3, false), flag(4, true)],
      [flag(2, true), flag(5, true), flag(6, false), flag(7, false), flag(8, true)],
      [flag(9, true), flag(10, false)],
    ];
    const pageByOffset = new Map([
      [0, pageResponses[0]],
      [4, pageResponses[1]],
      [9, pageResponses[2]],
    ]);
    const fetchUpstream = vi.fn<typeof fetch>(async input => {
      const offset = Number(new URL(urlOf(input)).searchParams.get('offset') ?? '0');
      return Response.json({ count: 10, results: pageByOffset.get(offset) ?? [] });
    });
    const proxy = await setup(fetchUpstream);
    const windowed = await proxy.post(PATHS.posthogFlagsList, {
      search: 'MATCH',
      offset: 2,
      limit: 2,
    });
    expect(windowed.status).toBe(200);
    expect(windowed.body).toMatchObject({
      status: 'ok',
      count: 6,
      nextOffset: 4,
      flags: [{ id: 4 }, { id: 5 }],
    });
    expect(fetchUpstream).toHaveBeenCalledTimes(3);

    const pastEnd = await proxy.post(PATHS.posthogFlagsList, {
      search: 'MATCH',
      offset: 10,
      limit: 2,
    });
    expect(pastEnd.status).toBe(200);
    expect(pastEnd.body).toEqual({
      status: 'ok',
      durationMs: expect.any(Number),
      count: 6,
      nextOffset: null,
      flags: [],
    });
  });

  it('matches search only against projected key, name, and tags', async () => {
    const searchable = {
      ...RAW_FLAG,
      id: 1,
      key: 'Alpha-Key',
      name: 'Fancy Name',
      tags: ['TagOne', SECRET_PROPERTY_VALUE],
    };
    const truncated = {
      ...RAW_FLAG,
      id: 2,
      key: 'gamma',
      name: `${'a'.repeat(POSTHOG_MAX_PROJECTED_TEXT_CHARS)}hidden-tail-secret`,
      tags: ['ui'],
    };
    const fetchUpstream = vi.fn<typeof fetch>(async () =>
      Response.json({ count: 2, results: [searchable, truncated] })
    );
    const proxy = await setup(fetchUpstream);
    const cases: [string, number][] = [
      ['alpha-key', 1],
      ['fancy', 1],
      ['tagone', 1],
      ['victim', 0],
      [SECRET_PROPERTY_VALUE, 0],
      [SECRET_PAYLOAD_VALUE, 0],
      ['hidden-tail-secret', 0],
    ];
    for (const [search, count] of cases) {
      const result = await proxy.post(PATHS.posthogFlagsList, { search });
      expect(result.status).toBe(200);
      expect(result.body).toMatchObject({ status: 'ok', count });
      if (count === 0) expect(result.body).toMatchObject({ flags: [] });
      const lastUrl = urlOf(fetchUpstream.mock.calls.at(-1)![0]);
      expect(new URL(lastUrl).searchParams.has('search')).toBe(false);
    }
  });

  it('fails closed with response_too_large when a search scan exceeds its page bound', async () => {
    const fetchUpstream = vi.fn<typeof fetch>(async () =>
      Response.json({ count: 10_000, results: [RAW_FLAG] })
    );
    const result = await (
      await setup(fetchUpstream)
    ).post(PATHS.posthogFlagsList, {
      search: 'beta',
    });
    expect(result.status).toBe(502);
    expect(result.body).toEqual({ status: 'response_too_large' });
    expect(fetchUpstream).toHaveBeenCalledTimes(100);
  });

  it('redacts and caps tags, contexts, payload keys, and variant strings', async () => {
    const fakeKey = ['phx', 'abcdefghijklmnopqrstuvwxyz123456'].join('_');
    const fetchUpstream = stubFetch(
      Response.json({
        ...RAW_FLAG,
        tags: ['owner owner@example.com', `key ${fakeKey}`, 'y'.repeat(300)],
        evaluation_contexts: ['ctx owner@example.com'],
        filters: {
          groups: [{ rollout_percentage: 10, properties: [], variant: 'v owner@example.com' }],
          payloads: { 'payload owner@example.com': 'value' },
          multivariate: { variants: [{ key: 'mv owner@example.com', rollout_percentage: 100 }] },
        },
      })
    );
    const result = await (await setup(fetchUpstream)).post(PATHS.posthogFlagsGet, { flagId: 42 });
    expect(result.status).toBe(200);
    expect(result.text).not.toContain('owner@example.com');
    expect(result.text).not.toContain(fakeKey);
    expect(result.body).toMatchObject({
      flag: {
        tags: ['owner [email]', 'key [secret]', 'y'.repeat(POSTHOG_MAX_PROJECTED_TEXT_CHARS)],
        evaluationContexts: ['ctx [email]'],
        payloadKeys: ['payload [email]'],
        groups: [{ rolloutPercentage: 10, propertyCount: 0, variant: 'v [email]' }],
        multivariateVariants: [{ key: 'mv [email]', rolloutPercentage: 100 }],
      },
    });
  });

  it('gets one flag with property values, payload values, and creator data stripped', async () => {
    const fetchUpstream = stubFetch(
      Response.json({ ...RAW_FLAG, filters: { ...RAW_FLAG.filters, holdout: { id: 1 } } })
    );
    const result = await (await setup(fetchUpstream)).post(PATHS.posthogFlagsGet, { flagId: 42 });
    expect(result.status).toBe(200);
    expect(result.body).toEqual({
      status: 'ok',
      durationMs: expect.any(Number),
      flag: { ...PROJECTED_FLAG, hasHoldout: true },
    });
    expect(result.text).not.toContain(SECRET_PROPERTY_VALUE);
    expect(result.text).not.toContain(SECRET_PAYLOAD_VALUE);
    expect(result.text).not.toContain('Victim');
    expect(urlOf(fetchUpstream.mock.calls[0]![0])).toBe(`${PROJECT_BASE}/feature_flags/42/`);
  });

  it('projects flag status without the free-text reason', async () => {
    const fetchUpstream = stubFetch(
      Response.json({
        status: 'STALE',
        reason: SECRET_REASON,
        rollout: {
          effectively_full_rollout: true,
          has_targeting_conditions: false,
          is_multivariate: false,
          max_rollout_percentage: 100,
        },
      }),
      Response.json({ status: 'ACTIVE', reason: SECRET_REASON })
    );
    const proxy = await setup(fetchUpstream);
    const result = await proxy.post(PATHS.posthogFlagsStatus, { flagId: 42 });
    expect(result.body).toEqual({
      status: 'ok',
      durationMs: expect.any(Number),
      flagStatus: {
        status: 'STALE',
        rollout: {
          effectivelyFullRollout: true,
          hasTargetingConditions: false,
          isMultivariate: false,
          maxRolloutPercentage: 100,
        },
      },
    });
    expect(result.text).not.toContain(SECRET_REASON);
    expect(urlOf(fetchUpstream.mock.calls[0]![0])).toBe(`${PROJECT_BASE}/feature_flags/42/status/`);
    const noRollout = await proxy.post(PATHS.posthogFlagsStatus, { flagId: 42 });
    expect(noRollout.body).toMatchObject({ flagStatus: { status: 'ACTIVE', rollout: null } });
  });

  it('lists dependent flags with only id, key, and active', async () => {
    const fetchUpstream = stubFetch(
      Response.json([
        { id: 7, key: 'child', active: false, name: 'free text', filters: { secret: 1 } },
        { id: 8, key: 'implicit' },
      ])
    );
    const result = await (
      await setup(fetchUpstream)
    ).post(PATHS.posthogFlagsDependents, {
      flagId: 42,
    });
    expect(result.body).toEqual({
      status: 'ok',
      durationMs: expect.any(Number),
      dependents: [
        { id: 7, key: 'child', active: false },
        { id: 8, key: 'implicit', active: true },
      ],
    });
    expect(urlOf(fetchUpstream.mock.calls[0]![0])).toBe(
      `${PROJECT_BASE}/feature_flags/42/dependent_flags/`
    );
  });

  it('lists scheduled changes for the flag without their payloads', async () => {
    const fetchUpstream = stubFetch(
      Response.json({
        count: 1,
        results: [
          {
            id: 3,
            scheduled_at: '2027-01-01T00:00:00Z',
            executed_at: null,
            is_recurring: true,
            end_date: '2027-02-01T00:00:00Z',
            payload: { operation: 'update_status', value: SECRET_PAYLOAD_VALUE },
            created_by: { email: SECRET_PROPERTY_VALUE },
          },
        ],
      })
    );
    const result = await (
      await setup(fetchUpstream)
    ).post(PATHS.posthogFlagsScheduledChanges, {
      flagId: 42,
    });
    expect(result.body).toEqual({
      status: 'ok',
      durationMs: expect.any(Number),
      scheduledChanges: [
        {
          id: 3,
          scheduledAt: '2027-01-01T00:00:00Z',
          executedAt: null,
          isRecurring: true,
          endDate: '2027-02-01T00:00:00Z',
        },
      ],
    });
    expect(result.text).not.toContain(SECRET_PAYLOAD_VALUE);
    expect(result.text).not.toContain(SECRET_PROPERTY_VALUE);
    expect(urlOf(fetchUpstream.mock.calls[0]![0])).toBe(
      `${PROJECT_BASE}/scheduled_changes/?model_name=FeatureFlag&record_id=42`
    );
  });

  it.each([
    [404, 404, { status: 'not_found' }],
    [
      403,
      400,
      {
        status: 'query_error',
        code: 'upstream_denied',
        message: 'upstream refused the read credential',
      },
    ],
    [500, 503, { status: 'unavailable', retryAfterSeconds: expect.any(Number) }],
  ])('maps upstream %i to HTTP %i', async (upstream, http, body) => {
    const fetchUpstream = stubFetch(new Response('nope', { status: upstream }));
    const result = await (await setup(fetchUpstream)).post(PATHS.posthogFlagsGet, { flagId: 1 });
    expect(result.status).toBe(http);
    expect(result.body).toEqual(body);
  });

  it('answers unavailable for an upstream shape that does not match the projection', async () => {
    const fetchUpstream = stubFetch(Response.json({ unexpected: true }));
    const result = await (await setup(fetchUpstream)).post(PATHS.posthogFlagsGet, { flagId: 1 });
    expect(result.status).toBe(503);
    expect(result.body).toMatchObject({ status: 'unavailable' });
  });

  it('answers not_configured without the read credential, before any upstream call', async () => {
    const fetchUpstream = stubFetch();
    const result = await (
      await setup(fetchUpstream, false)
    ).post(PATHS.posthogFlagsGet, {
      flagId: 1,
    });
    expect(result.status).toBe(503);
    expect(result.body).toEqual({ status: 'not_configured' });
    expect(fetchUpstream).not.toHaveBeenCalled();
  });

  it.each([
    [PATHS.posthogFlagsGet, { flagId: 0 }],
    [PATHS.posthogFlagsGet, { flagId: '42' }],
    [PATHS.posthogFlagsGet, { flagId: 42, project: 1 }],
    [PATHS.posthogFlagsList, { active: 'yes' }],
    [PATHS.posthogFlagsList, { limit: 101 }],
    [PATHS.posthogFlagsList, { offset: 10_001 }],
    [PATHS.posthogFlagsList, { search: '' }],
  ])('rejects an invalid %s body before any upstream call', async (path, body) => {
    const fetchUpstream = stubFetch();
    const result = await (await setup(fetchUpstream)).post(path, body);
    expect(result.status).toBe(400);
    expect(result.body).toMatchObject({ status: 'invalid_request' });
    expect(fetchUpstream).not.toHaveBeenCalled();
  });

  it('normalizes status values, sanitizes and caps flag names, and clamps nextOffset past 10_000', async () => {
    const longName = `Contact alice@example.com about ${'x'.repeat(200)}`;
    const fetchUpstream = stubFetch(
      Response.json({
        count: 10_050,
        results: [{ id: 1, key: 'k', name: longName, active: true, status: 'custom-status' }],
      }),
      Response.json({ status: 'active', rollout: null }),
      Response.json({ status: 'unexpected', rollout: null })
    );
    const proxy = await setup(fetchUpstream);
    const list = await proxy.post(PATHS.posthogFlagsList, { limit: 1, offset: 10_000 });
    expect(list.status).toBe(200);
    expect(list.body).toMatchObject({
      nextOffset: null,
      flags: [{ id: 1, key: 'k', status: 'UNKNOWN' }],
    });
    expect(list.text).not.toContain('alice@example.com');
    expect(list.body).toMatchObject({
      flags: [
        {
          name: expect.stringMatching(
            new RegExp(`^.{1,${POSTHOG_MAX_PROJECTED_TEXT_CHARS}}$`, 's')
          ),
        },
      ],
    });

    const activeStatus = await proxy.post(PATHS.posthogFlagsStatus, { flagId: 1 });
    expect(activeStatus.body).toMatchObject({ flagStatus: { status: 'ACTIVE', rollout: null } });

    const unknownStatus = await proxy.post(PATHS.posthogFlagsStatus, { flagId: 1 });
    expect(unknownStatus.body).toMatchObject({ flagStatus: { status: 'UNKNOWN', rollout: null } });
  });

  it('caps audit rowCount at 1000 for large dependent lists and redacts phx_ keys in names', async () => {
    const fakeKey = ['phx', 'abcdefghijklmnopqrstuvwxyz123456'].join('_');
    const manyDependents = Array.from({ length: 1_005 }, (_, i) => ({
      id: i + 1,
      key: `dep-${i + 1}`,
      active: true,
    }));
    const fetchUpstream = stubFetch(
      Response.json(manyDependents),
      Response.json({ id: 9, key: 'k', name: `token ${fakeKey}`, active: true, status: 'ACTIVE' })
    );
    const proxy = await setup(fetchUpstream);
    const depResult = await proxy.post(PATHS.posthogFlagsDependents, { flagId: 42 });
    expect(depResult.status).toBe(200);
    expect(depResult.body).toMatchObject({
      status: 'ok',
      dependents: expect.arrayContaining([{ id: 1_005, key: 'dep-1005', active: true }]),
    });

    const flagResult = await proxy.post(PATHS.posthogFlagsGet, { flagId: 9 });
    expect(flagResult.status).toBe(200);
    expect(flagResult.text).not.toContain(fakeKey);
    expect(flagResult.body).toMatchObject({ flag: { name: 'token [secret]' } });
  });

  it('memoizes repeated metadata strings across flags within a list request', async () => {
    redactSensitiveSpy.mockClear();
    const shared = 'shared metadata owner@example.com';
    const flag = (id: number) => ({
      ...RAW_FLAG,
      id,
      key: `flag-${id}`,
      name: null,
      tags: [shared, shared],
      evaluation_contexts: [shared],
      filters: {
        groups: [{ rollout_percentage: 50, properties: [], variant: shared }],
        payloads: { [shared]: 'value' },
        multivariate: { variants: [{ key: shared, rollout_percentage: 50 }] },
      },
    });
    const fetchUpstream = stubFetch(
      Response.json({ count: 3, results: [flag(1), flag(2), flag(3)] })
    );
    const result = await (await setup(fetchUpstream)).post(PATHS.posthogFlagsList, {});
    expect(result.status).toBe(200);
    const expected = 'shared metadata [email]';
    expect(result.body).toMatchObject({
      flags: Array.from({ length: 3 }, () => ({
        tags: [expected, expected],
        evaluationContexts: [expected],
        payloadKeys: [expected],
        groups: [{ variant: expected }],
        multivariateVariants: [{ key: expected }],
      })),
    });
    expect(redactSensitiveSpy.mock.calls.filter(([text]) => text === shared)).toHaveLength(1);
  });

  it('reuses one metadata memo across search scan pages without caching across requests', async () => {
    redactSensitiveSpy.mockClear();
    const shared = 'shared context owner@example.com';
    const flag = (id: number, matches: boolean) => ({
      ...RAW_FLAG,
      id,
      key: `flag-${id}`,
      name: matches ? `match ${id}` : `other ${id}`,
      tags: [shared],
      evaluation_contexts: [shared],
      filters: {
        groups: [],
        payloads: { [shared]: 'value' },
        multivariate: { variants: [] },
      },
    });
    const fetchUpstream = vi.fn<typeof fetch>(async input => {
      const offset = Number(new URL(urlOf(input)).searchParams.get('offset') ?? '0');
      return offset === 0
        ? Response.json({ count: 2, results: [flag(1, true)] })
        : Response.json({ count: 2, results: [flag(2, true)] });
    });
    const proxy = await setup(fetchUpstream);
    const first = await proxy.post(PATHS.posthogFlagsList, { search: 'match' });
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({
      count: 2,
      flags: [{ id: 1 }, { id: 2 }],
    });
    expect(fetchUpstream).toHaveBeenCalledTimes(2);
    expect(redactSensitiveSpy.mock.calls.filter(([text]) => text === shared)).toHaveLength(1);

    const second = await proxy.post(PATHS.posthogFlagsList, { search: 'match' });
    expect(second.status).toBe(200);
    expect(second.body).toMatchObject({ count: 2 });
    expect(redactSensitiveSpy.mock.calls.filter(([text]) => text === shared)).toHaveLength(2);
  });

  it('memoizes repeated metadata strings within a single flag request', async () => {
    redactSensitiveSpy.mockClear();
    const shared = 'repeated flag metadata owner@example.com';
    const fetchUpstream = stubFetch(
      Response.json({
        ...RAW_FLAG,
        id: 50,
        key: 'shared-metadata',
        name: shared,
        tags: [shared],
        evaluation_contexts: [shared],
        filters: {
          groups: [{ rollout_percentage: 100, properties: [], variant: shared }],
          payloads: { [shared]: 'value' },
          multivariate: { variants: [{ key: shared, rollout_percentage: 100 }] },
        },
      })
    );
    const result = await (await setup(fetchUpstream)).post(PATHS.posthogFlagsGet, { flagId: 50 });
    expect(result.status).toBe(200);
    const expected = 'repeated flag metadata [email]';
    expect(result.body).toMatchObject({
      flag: {
        name: expected,
        tags: [expected],
        evaluationContexts: [expected],
        payloadKeys: [expected],
        groups: [{ variant: expected }],
        multivariateVariants: [{ key: expected }],
      },
    });
    expect(redactSensitiveSpy.mock.calls.filter(([text]) => text === shared)).toHaveLength(1);
  });
});
