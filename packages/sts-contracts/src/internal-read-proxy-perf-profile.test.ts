import { describe, expect, it } from 'vitest';
import type { AuditEvent } from './audit';
import { OCSF_API_ACTIVITY, OCSF_CLASS } from './audit';
import {
  INTERNAL_READ_PROXY_KNOWN_SERVICES,
  INTERNAL_READ_PROXY_OPERATIONS,
  INTERNAL_READ_PROXY_PATHS,
  INTERNAL_READ_PROXY_SERVICES,
  INTERNAL_READ_PROXY_TOKEN_PATTERN,
  isInternalReadProxyAuditEvent,
  isInternalReadProxyServiceEnabled,
  isInternalReadProxyWorkloadOnlyService,
} from './internal-read-proxy';
import {
  InternalReadProxyCloudflarePprofRequestSchema,
  InternalReadProxyPerfProfileRequestSchema,
  InternalReadProxyPprofFlamegraphSchema,
  InternalReadProxyPprofRequestSchema,
  InternalReadProxyPprofResultSchema,
  InternalReadProxyTraceSpanSchema,
  InternalReadProxyTraceWaterfallRequestSchema,
  InternalReadProxyTraceWaterfallResultSchema,
  PERF_PROFILE_MAX_DURATION_MS,
  PERF_PROFILE_MAX_FRAMES_PER_PROFILE,
  PERF_PROFILE_MAX_LINE,
  PERF_PROFILE_MAX_PROFILES,
  PERF_PROFILE_MAX_SPANS,
  PERF_PROFILE_MAX_TRACE_RECORDS,
  PerfProfileRepoSchema,
  PerfProfileSurfaceIdSchema,
  PerfProfileWindowSchema,
} from './internal-read-proxy-perf-profile';
import { STS_SCOPE_REGISTRY } from './scopes';
import { STS_INTERNAL_READ_PROXY_PERF_PROFILE_READ } from './service-names';

const BODY = {
  repo: 'Kilo-Org/cloud',
  surfaceId: 'perf-profile-cloud',
  window: '7d',
  timeoutMs: 25_000,
} as const;

const FRAME = {
  cumulativeValue: 80,
  file: 'apps/ai-gateway/src/routes/stream.ts',
  line: 42,
  selfValue: 20,
  symbol: 'encodeResponse',
} as const;

const PROFILE = {
  capturedAt: '2026-12-20T00:00:00.000Z',
  frames: [FRAME],
  kind: 'cpu',
  service: 'internal-read-proxy',
  totalValue: 120,
} as const;

const SPAN = {
  count: 1,
  file: 'services/gateway/src/db.ts',
  line: 42,
  name: 'db.query',
  p95Ms: 20,
  parentSpanId: 'parent-1',
  service: 'kilocode-web',
  spanId: 'span-1',
} as const;

describe('perf-profile internal read proxy contracts', () => {
  it('registers the perf-profile service, operation, path, and scope under internal-read-proxy', () => {
    expect(INTERNAL_READ_PROXY_KNOWN_SERVICES).toContain('perf-profile');
    expect(INTERNAL_READ_PROXY_SERVICES).not.toContain('perf-profile');
    expect(isInternalReadProxyServiceEnabled('perf-profile')).toBe(false);
    expect(isInternalReadProxyWorkloadOnlyService('perf-profile')).toBe(true);
    expect(isInternalReadProxyWorkloadOnlyService('sentry')).toBe(false);
    expect(INTERNAL_READ_PROXY_OPERATIONS['perf-profile']).toEqual([
      'cloudflare.pprof',
      'traces.waterfall',
    ]);
    expect(INTERNAL_READ_PROXY_PATHS.cloudflarePprof).toBe('/v1/cloudflare/pprof');
    expect(INTERNAL_READ_PROXY_PATHS.tracesWaterfall).toBe('/v1/traces/waterfall');
    expect(INTERNAL_READ_PROXY_TOKEN_PATTERN.test(`kilo_irp_perf-profile_${'A'.repeat(43)}`)).toBe(
      true
    );
    expect(STS_INTERNAL_READ_PROXY_PERF_PROFILE_READ).toEqual({
      audience: 'internal-read-proxy',
      scope: 'internal-read-proxy:perf-profile.read',
    });
    expect(STS_SCOPE_REGISTRY['internal-read-proxy']?.scopes).toContain(
      'internal-read-proxy:perf-profile.read'
    );
  });

  it('accepts the exact KWF request body and rejects unbounded or unknown fields', () => {
    expect(InternalReadProxyPerfProfileRequestSchema.parse(BODY)).toEqual(BODY);
    expect(InternalReadProxyCloudflarePprofRequestSchema.parse(BODY)).toEqual(BODY);
    expect(InternalReadProxyTraceWaterfallRequestSchema.parse(BODY)).toEqual(BODY);
    expect(
      InternalReadProxyPerfProfileRequestSchema.parse({
        repo: 'Kilo-Org/cloud',
        surfaceId: 'perf-profile-cloud',
        window: '24h',
      })
    ).toEqual({ repo: 'Kilo-Org/cloud', surfaceId: 'perf-profile-cloud', window: '24h' });
    expect(PerfProfileRepoSchema.safeParse('Kilo-Org/evil').success).toBe(false);
    expect(PerfProfileSurfaceIdSchema.safeParse('perf-profile-mobile').success).toBe(false);
    expect(PerfProfileWindowSchema.safeParse('30d').success).toBe(false);
    for (const invalid of [
      { ...BODY, extra: true },
      { ...BODY, timeoutMs: 999 },
      { ...BODY, timeoutMs: 30_001 },
      { ...BODY, timeoutMs: '25000' },
      { ...BODY, repo: '../evil' },
      { ...BODY, surfaceId: '' },
      { ...BODY, window: '1y' },
      { repo: 'Kilo-Org/cloud', surfaceId: 'perf-profile-cloud' },
    ]) {
      expect(InternalReadProxyPerfProfileRequestSchema.safeParse(invalid).success).toBe(false);
    }
  });

  it('accepts Durable Object actor targeting only when namespaceId and actorId are paired', () => {
    const actorId = 'a'.repeat(64);
    const doBody = { ...BODY, actorId, namespaceId: 'Namespace123' };
    expect(InternalReadProxyPprofRequestSchema.parse(doBody)).toEqual(doBody);
    expect(InternalReadProxyCloudflarePprofRequestSchema.parse(doBody)).toEqual(doBody);
    for (const invalid of [
      { ...BODY, namespaceId: 'Namespace123' },
      { ...BODY, actorId },
      { ...BODY, namespaceId: 'bad-id!', actorId },
      { ...BODY, namespaceId: 'a'.repeat(65), actorId },
      { ...BODY, namespaceId: 'Namespace123', actorId: 'a'.repeat(63) },
      { ...BODY, namespaceId: 'Namespace123', actorId: `${'a'.repeat(63)}g` },
    ]) {
      expect(InternalReadProxyPprofRequestSchema.safeParse(invalid).success).toBe(false);
    }
  });

  it('shares span line and duration limits with the exported contract constants', () => {
    expect(PERF_PROFILE_MAX_LINE).toBeLessThan(Number.MAX_SAFE_INTEGER);
    expect(PERF_PROFILE_MAX_DURATION_MS).toBeGreaterThan(0);
    expect(
      InternalReadProxyTraceSpanSchema.safeParse({
        ...SPAN,
        line: PERF_PROFILE_MAX_LINE,
        p95Ms: PERF_PROFILE_MAX_DURATION_MS,
      }).success
    ).toBe(true);
    expect(
      InternalReadProxyTraceSpanSchema.safeParse({
        ...SPAN,
        line: PERF_PROFILE_MAX_LINE + 1,
      }).success
    ).toBe(false);
    expect(
      InternalReadProxyTraceSpanSchema.safeParse({
        ...SPAN,
        p95Ms: PERF_PROFILE_MAX_DURATION_MS + 1,
      }).success
    ).toBe(false);
  });

  it('validates bounded flamegraph and waterfall response shapes', () => {
    expect(InternalReadProxyPprofFlamegraphSchema.safeParse({ profiles: [PROFILE] }).success).toBe(
      true
    );
    expect(
      InternalReadProxyPprofResultSchema.safeParse({
        status: 'ok',
        durationMs: 5,
        rowCount: 1,
        profiles: [PROFILE],
      }).success
    ).toBe(true);
    expect(
      InternalReadProxyTraceWaterfallResultSchema.safeParse({
        status: 'ok',
        durationMs: 5,
        rowCount: 1,
        traces: [{ traceId: 'trace-1', spans: [SPAN] }],
      }).success
    ).toBe(true);
    expect(InternalReadProxyPprofResultSchema.safeParse({ status: 'not_configured' }).success).toBe(
      true
    );
    expect(
      InternalReadProxyTraceWaterfallResultSchema.safeParse({
        status: 'unavailable',
        retryAfterSeconds: 10,
      }).success
    ).toBe(true);
  });

  type ParseableSchema = { safeParse(input: unknown): { success: boolean } };
  const invalidResponses: readonly (readonly [string, ParseableSchema, unknown])[] = [
    [
      'too many profiles',
      InternalReadProxyPprofResultSchema,
      {
        status: 'ok',
        durationMs: 1,
        rowCount: 1,
        profiles: Array.from({ length: PERF_PROFILE_MAX_PROFILES + 1 }, () => PROFILE),
      },
    ],
    [
      'too many frames',
      InternalReadProxyPprofResultSchema,
      {
        status: 'ok',
        durationMs: 1,
        rowCount: 1,
        profiles: [
          {
            ...PROFILE,
            frames: Array.from({ length: PERF_PROFILE_MAX_FRAMES_PER_PROFILE + 1 }, () => FRAME),
          },
        ],
      },
    ],
    [
      'extra unprojected profile field',
      InternalReadProxyPprofResultSchema,
      {
        status: 'ok',
        durationMs: 1,
        rowCount: 1,
        profiles: [{ ...PROFILE, secretLabel: 'raw-upstream-field' }],
      },
    ],
    [
      'negative frame value',
      InternalReadProxyPprofResultSchema,
      {
        status: 'ok',
        durationMs: 1,
        rowCount: 1,
        profiles: [{ ...PROFILE, frames: [{ ...FRAME, selfValue: -1 }] }],
      },
    ],
    [
      'non-positive line',
      InternalReadProxyPprofResultSchema,
      {
        status: 'ok',
        durationMs: 1,
        rowCount: 1,
        profiles: [{ ...PROFILE, frames: [{ ...FRAME, line: 0 }] }],
      },
    ],
    [
      'trace with unprojected span field',
      InternalReadProxyTraceWaterfallResultSchema,
      {
        status: 'ok',
        durationMs: 1,
        rowCount: 1,
        traces: [{ traceId: 'trace-1', spans: [{ ...SPAN, tags: ['raw'] }] }],
      },
    ],
    [
      'trace with too many records',
      InternalReadProxyTraceWaterfallResultSchema,
      {
        status: 'ok',
        durationMs: 1,
        rowCount: 1,
        traces: Array.from({ length: PERF_PROFILE_MAX_TRACE_RECORDS + 1 }, (_unused, index) => ({
          traceId: `trace-${String(index)}`,
          spans: [SPAN],
        })),
      },
    ],
    [
      'trace with too many spans',
      InternalReadProxyTraceWaterfallResultSchema,
      {
        status: 'ok',
        durationMs: 1,
        rowCount: 1,
        traces: [
          {
            traceId: 'trace-1',
            spans: Array.from({ length: PERF_PROFILE_MAX_SPANS + 1 }, (_unused, index) => ({
              ...SPAN,
              spanId: `span-${String(index)}`,
            })),
          },
        ],
      },
    ],
    [
      'trace with zero-count span',
      InternalReadProxyTraceWaterfallResultSchema,
      {
        status: 'ok',
        durationMs: 1,
        rowCount: 1,
        traces: [{ traceId: 'trace-1', spans: [{ ...SPAN, count: 0 }] }],
      },
    ],
  ];
  it.each(invalidResponses)('rejects invalid response shape: %s', (_label, schema, input) => {
    expect(schema.safeParse(input).success).toBe(false);
  });

  it('accepts perf-profile audit events only with its own operations', () => {
    const event = (operation: string): AuditEvent => ({
      specversion: '1.0',
      id: '11111111-1111-4111-8111-111111111111',
      source: 'kilo:internal-read-proxy:production',
      type: 'ai.kilo.internal_read_proxy.query.admitted',
      time: '2026-12-20T00:00:00.000Z',
      datacontenttype: 'application/json',
      data: {
        classUid: OCSF_CLASS.apiActivity,
        activityId: OCSF_API_ACTIVITY.read,
        outcome: 'success',
        actor: { kind: 'workload', id: 'kwf-scanner' },
        attributes: {
          service: 'perf-profile',
          tokenId: '22222222-2222-4222-8222-222222222222',
          operation,
          requestSha256: 'a'.repeat(64),
          requestLength: 80,
          requestPreview:
            'cloudflare.pprof repo=Kilo-Org/cloud surface=perf-profile-cloud window=7d',
          target: 'cloudflare-pprof',
        },
      },
    });
    expect(isInternalReadProxyAuditEvent(event('cloudflare.pprof'))).toBe(true);
    expect(isInternalReadProxyAuditEvent(event('traces.waterfall'))).toBe(true);
    expect(isInternalReadProxyAuditEvent(event('query'))).toBe(false);
    expect(isInternalReadProxyAuditEvent(event('cloudflare.pprof leaked kilo_irp_db_secret'))).toBe(
      false
    );
  });
});
