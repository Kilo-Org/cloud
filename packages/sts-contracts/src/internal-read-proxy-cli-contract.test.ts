import { describe, expect, it } from 'vitest';
import internalReadProxyCliContract from './internal-read-proxy-cli';
import {
  INTERNAL_READ_PROXY_DB_DEFAULT_TIMEOUT_MS,
  INTERNAL_READ_PROXY_DB_MAX_ROWS,
  INTERNAL_READ_PROXY_DB_MAX_TIMEOUT_MS,
  INTERNAL_READ_PROXY_DB_MIN_TIMEOUT_MS,
  INTERNAL_READ_PROXY_MAX_REQUEST_BODY_BYTES,
  INTERNAL_READ_PROXY_MAX_RESULT_ROWS,
  INTERNAL_READ_PROXY_PATHS,
  INTERNAL_READ_PROXY_R2_BUCKETS,
  INTERNAL_READ_PROXY_SQL_MAX_BYTES,
  POSTHOG_MAX_OFFSET,
  InternalReadProxyAxiomAplRequestSchema,
  InternalReadProxyAeSqlRequestSchema,
  InternalReadProxyDbQueryRequestSchema,
  InternalReadProxyR2GetRequestSchema,
  InternalReadProxyR2ListRequestSchema,
  PylonCursorSchema,
  PylonIssuesMessagesRequestSchema,
  PylonIssuesSearchRequestSchema,
  SentryCursorSchema,
  SentryIssuesListRequestSchema,
} from './index';
import {
  INTERNAL_READ_PROXY_AXIOM_MAX_COLUMNS,
  INTERNAL_READ_PROXY_AXIOM_MAX_SPAN_MS,
} from './internal-read-proxy-axiom';
import {
  INTERNAL_READ_PROXY_AE_MAX_COLUMNS,
  INTERNAL_READ_PROXY_AE_ALLOWED_DATASETS,
} from './internal-read-proxy-analytics-engine';
import {
  PYLON_MAX_WINDOW_DAYS,
  PYLON_MESSAGES_DEFAULT_LIMIT,
  PYLON_MESSAGES_MAX_LIMIT,
  PYLON_SEARCH_DEFAULT_LIMIT,
  PYLON_SEARCH_MAX_LIMIT,
  PylonTimeFieldSchema,
} from './internal-read-proxy-pylon';
import {
  INTERNAL_READ_PROXY_R2_DEFAULT_GET_LENGTH,
  INTERNAL_READ_PROXY_R2_DEFAULT_LIST_LIMIT,
  INTERNAL_READ_PROXY_R2_MAX_GET_LENGTH,
} from './internal-read-proxy-r2';
import { PosthogFlagIdSchema, PosthogFlagsListRequestSchema } from './internal-read-proxy-posthog';

const { bounds, cursors } = internalReadProxyCliContract;
const DAY_MS = 24 * 60 * 60 * 1000;
const BUCKET = Object.keys(
  INTERNAL_READ_PROXY_R2_BUCKETS
)[0] as keyof typeof INTERNAL_READ_PROXY_R2_BUCKETS;

describe('internal-read-proxy CLI shared contract', () => {
  it('exports the same route paths as the shared contract', () => {
    expect(INTERNAL_READ_PROXY_PATHS).toEqual(internalReadProxyCliContract.paths);
  });

  it('preserves literal route and numeric contract types', () => {
    const mintPath: '/v1/internal/tokens/mint' = INTERNAL_READ_PROXY_PATHS.tokensMint;
    const maxResultRows: 1000 = INTERNAL_READ_PROXY_MAX_RESULT_ROWS;
    const maxTimeoutMs: 30000 = INTERNAL_READ_PROXY_DB_MAX_TIMEOUT_MS;
    expect(mintPath).toBe(internalReadProxyCliContract.paths.tokensMint);
    expect(maxResultRows).toBe(bounds.maxResultRows);
    expect(maxTimeoutMs).toBe(bounds.db.maxTimeoutMs);
  });

  it('derives DB and shared constants from the shared contract', () => {
    expect(INTERNAL_READ_PROXY_DB_MIN_TIMEOUT_MS).toBe(bounds.db.minTimeoutMs);
    expect(INTERNAL_READ_PROXY_DB_DEFAULT_TIMEOUT_MS).toBe(bounds.db.defaultTimeoutMs);
    expect(INTERNAL_READ_PROXY_DB_MAX_TIMEOUT_MS).toBe(bounds.db.maxTimeoutMs);
    expect(INTERNAL_READ_PROXY_DB_MAX_ROWS).toBe(bounds.db.maxMaxRows);
    expect(INTERNAL_READ_PROXY_MAX_REQUEST_BODY_BYTES).toBe(bounds.db.maxRequestBodyBytes);
    expect(INTERNAL_READ_PROXY_SQL_MAX_BYTES).toBe(bounds.db.maxSqlBytes);
    expect(INTERNAL_READ_PROXY_MAX_RESULT_ROWS).toBe(bounds.maxResultRows);
  });

  it('uses the shared cursor regexes in both Pylon and Sentry schemas', () => {
    expect(PylonCursorSchema.safeParse('page~2.a%3D').success).toBe(true);
    expect(PylonCursorSchema.safeParse('a b').success).toBe(false);
    expect(PylonCursorSchema.safeParse('x'.repeat(1024)).success).toBe(true);
    expect(PylonCursorSchema.safeParse('x'.repeat(1025)).success).toBe(false);
    expect(SentryCursorSchema.safeParse('123:456:1').success).toBe(true);
    expect(SentryCursorSchema.safeParse('123:456:2').success).toBe(false);
    expect(cursors.pylon).toBe('^[A-Za-z0-9+/=_~.%-]{1,1024}$');
    expect(cursors.sentry).toBe('^\\d{1,20}:\\d{1,20}:[01]$');
  });

  it('shares known services, Pylon time fields, PostHog active filters, and token pattern', () => {
    expect(internalReadProxyCliContract.services).toEqual([
      'db',
      'axiom',
      'sentry',
      'r2',
      'analytics-engine',
      'billing',
      'posthog',
      'pylon',
      'perf-profile',
    ]);
    expect(internalReadProxyCliContract.pylonTimeFields).toEqual(['created_at', 'updated_at']);
    expect(internalReadProxyCliContract.posthogActiveValues).toEqual(['true', 'false', 'STALE']);
    expect(PylonTimeFieldSchema.safeParse('created_at').success).toBe(true);
    expect(PylonTimeFieldSchema.safeParse('updated_at').success).toBe(true);
    expect(PylonTimeFieldSchema.safeParse('closed_at').success).toBe(false);
    expect(PosthogFlagsListRequestSchema.safeParse({ active: 'STALE' }).success).toBe(true);
    expect(PosthogFlagsListRequestSchema.safeParse({ active: 'yes' }).success).toBe(false);
    expect(internalReadProxyCliContract.tokenPattern).toBe(
      `^kilo_irp_(${internalReadProxyCliContract.services.join('|')})_[A-Za-z0-9_-]{43}$`
    );
  });

  it('enforces the shared Pylon window and limit bounds', () => {
    expect(PYLON_MAX_WINDOW_DAYS).toBe(bounds.pylon.maxWindowDays);
    expect(PYLON_SEARCH_DEFAULT_LIMIT).toBe(bounds.pylon.searchDefaultLimit);
    expect(PYLON_SEARCH_MAX_LIMIT).toBe(bounds.pylon.searchMaxLimit);
    expect(PYLON_MESSAGES_DEFAULT_LIMIT).toBe(bounds.pylon.messagesDefaultLimit);
    expect(PYLON_MESSAGES_MAX_LIMIT).toBe(bounds.pylon.messagesMaxLimit);

    const start = '2026-11-17T00:00:00Z';
    const end = '2026-12-17T00:00:00Z';
    expect(
      PylonIssuesSearchRequestSchema.safeParse({ startTime: start, endTime: end }).success
    ).toBe(true);
    const maxEnd = new Date(Date.parse(start) + bounds.pylon.maxWindowDays * DAY_MS).toISOString();
    expect(
      PylonIssuesSearchRequestSchema.safeParse({ startTime: start, endTime: maxEnd }).success
    ).toBe(true);
    const overEnd = new Date(
      Date.parse(start) + bounds.pylon.maxWindowDays * DAY_MS + 1_000
    ).toISOString();
    expect(
      PylonIssuesSearchRequestSchema.safeParse({ startTime: start, endTime: overEnd }).success
    ).toBe(false);
    expect(
      PylonIssuesSearchRequestSchema.safeParse({
        startTime: start,
        endTime: end,
        limit: bounds.pylon.searchMaxLimit,
      }).success
    ).toBe(true);
    expect(
      PylonIssuesSearchRequestSchema.safeParse({
        startTime: start,
        endTime: end,
        limit: bounds.pylon.searchMaxLimit + 1,
      }).success
    ).toBe(false);
    expect(
      PylonIssuesMessagesRequestSchema.safeParse({
        issueId: '1',
        limit: bounds.pylon.messagesMaxLimit,
      }).success
    ).toBe(true);
    expect(
      PylonIssuesMessagesRequestSchema.safeParse({
        issueId: '1',
        limit: bounds.pylon.messagesMaxLimit + 1,
      }).success
    ).toBe(false);
  });

  it('enforces the shared Sentry window and limit bounds', () => {
    expect(SentryCursorSchema.safeParse('0:100:0').success).toBe(true);
    const start = '2026-01-01T00:00:00Z';
    const maxEnd = new Date(Date.parse(start) + bounds.sentry.maxWindowDays * DAY_MS).toISOString();
    expect(SentryIssuesListRequestSchema.safeParse({ start, end: maxEnd }).success).toBe(true);
    const overEnd = new Date(
      Date.parse(start) + bounds.sentry.maxWindowDays * DAY_MS + 1_000
    ).toISOString();
    expect(SentryIssuesListRequestSchema.safeParse({ start, end: overEnd }).success).toBe(false);
    expect(SentryIssuesListRequestSchema.safeParse({ limit: bounds.sentry.maxLimit }).success).toBe(
      true
    );
    expect(
      SentryIssuesListRequestSchema.safeParse({ limit: bounds.sentry.maxLimit + 1 }).success
    ).toBe(false);
  });

  it('enforces the shared PostHog flag id and list bounds', () => {
    expect(POSTHOG_MAX_OFFSET).toBe(bounds.posthog.maxOffset);
    expect(PosthogFlagIdSchema.safeParse(bounds.posthog.maxFlagId).success).toBe(true);
    expect(PosthogFlagIdSchema.safeParse(bounds.posthog.maxFlagId + 1).success).toBe(false);
    expect(PosthogFlagIdSchema.safeParse(bounds.posthog.minFlagId - 1).success).toBe(false);
    expect(
      PosthogFlagsListRequestSchema.safeParse({
        search: 'x'.repeat(bounds.posthog.maxSearchChars),
        limit: bounds.posthog.maxLimit,
        offset: bounds.posthog.maxOffset,
      }).success
    ).toBe(true);
    expect(
      PosthogFlagsListRequestSchema.safeParse({
        search: 'x'.repeat(bounds.posthog.maxSearchChars + 1),
      }).success
    ).toBe(false);
    expect(
      PosthogFlagsListRequestSchema.safeParse({ limit: bounds.posthog.maxLimit + 1 }).success
    ).toBe(false);
    expect(
      PosthogFlagsListRequestSchema.safeParse({ offset: bounds.posthog.maxOffset + 1 }).success
    ).toBe(false);
  });

  it('enforces the shared R2, Axiom, Analytics Engine, and DB schema bounds', () => {
    expect(INTERNAL_READ_PROXY_R2_DEFAULT_GET_LENGTH).toBe(bounds.r2.defaultGetLength);
    expect(INTERNAL_READ_PROXY_R2_MAX_GET_LENGTH).toBe(bounds.r2.maxGetLength);
    expect(INTERNAL_READ_PROXY_R2_DEFAULT_LIST_LIMIT).toBe(bounds.r2.defaultListLimit);
    expect(bounds.r2.minListLimit).toBeLessThanOrEqual(bounds.r2.defaultListLimit);
    expect(bounds.r2.defaultListLimit).toBeLessThanOrEqual(bounds.r2.maxListLimit);
    expect(
      InternalReadProxyR2ListRequestSchema.safeParse({
        bucket: BUCKET,
        limit: INTERNAL_READ_PROXY_R2_DEFAULT_LIST_LIMIT,
      }).success
    ).toBe(true);
    expect(INTERNAL_READ_PROXY_AXIOM_MAX_COLUMNS).toBe(bounds.maxResultColumns);
    expect(INTERNAL_READ_PROXY_AE_MAX_COLUMNS).toBe(bounds.maxResultColumns);

    expect(
      InternalReadProxyR2ListRequestSchema.safeParse({
        bucket: BUCKET,
        limit: bounds.r2.maxListLimit,
      }).success
    ).toBe(true);
    expect(
      InternalReadProxyR2ListRequestSchema.safeParse({
        bucket: BUCKET,
        limit: bounds.r2.maxListLimit + 1,
      }).success
    ).toBe(false);
    expect(
      InternalReadProxyR2GetRequestSchema.safeParse({
        bucket: BUCKET,
        key: 'key',
        length: bounds.r2.maxGetLength,
      }).success
    ).toBe(true);
    expect(
      InternalReadProxyR2GetRequestSchema.safeParse({
        bucket: BUCKET,
        key: 'key',
        length: bounds.r2.maxGetLength + 1,
      }).success
    ).toBe(false);

    const start = '2026-01-01T00:00:00Z';
    const maxAxiomEnd = new Date(
      Date.parse(start) + bounds.axiom.maxWindowDays * DAY_MS
    ).toISOString();
    expect(INTERNAL_READ_PROXY_AXIOM_MAX_SPAN_MS).toBe(bounds.axiom.maxWindowDays * DAY_MS);
    expect(
      InternalReadProxyAxiomAplRequestSchema.safeParse({
        apl: 'x',
        startTime: start,
        endTime: maxAxiomEnd,
        maxRows: bounds.maxResultRows,
        timeoutMs: bounds.axiom.maxTimeoutMs,
      }).success
    ).toBe(true);
    expect(
      InternalReadProxyAxiomAplRequestSchema.safeParse({
        apl: 'x',
        startTime: start,
        endTime: new Date(Date.parse(maxAxiomEnd) + 1_000).toISOString(),
      }).success
    ).toBe(false);
    expect(
      InternalReadProxyAxiomAplRequestSchema.safeParse({
        apl: 'x',
        startTime: start,
        endTime: maxAxiomEnd,
        maxRows: bounds.maxResultRows + 1,
      }).success
    ).toBe(false);
    expect(
      InternalReadProxyAxiomAplRequestSchema.safeParse({
        apl: 'x',
        startTime: start,
        endTime: maxAxiomEnd,
        timeoutMs: bounds.axiom.maxTimeoutMs + 1,
      }).success
    ).toBe(false);

    expect(INTERNAL_READ_PROXY_AE_ALLOWED_DATASETS.length).toBeGreaterThan(0);
    expect(
      InternalReadProxyAeSqlRequestSchema.safeParse({
        sql: 'SELECT 1',
        maxRows: bounds.maxResultRows,
        timeoutMs: bounds.analyticsEngine.maxTimeoutMs,
      }).success
    ).toBe(true);
    expect(
      InternalReadProxyAeSqlRequestSchema.safeParse({
        sql: 'SELECT 1',
        maxRows: bounds.maxResultRows + 1,
      }).success
    ).toBe(false);
    expect(
      InternalReadProxyAeSqlRequestSchema.safeParse({
        sql: 'SELECT 1',
        timeoutMs: bounds.analyticsEngine.maxTimeoutMs + 1,
      }).success
    ).toBe(false);

    expect(
      InternalReadProxyDbQueryRequestSchema.safeParse({
        sql: 'SELECT 1',
        maxRows: bounds.db.maxMaxRows,
        timeoutMs: bounds.db.maxTimeoutMs,
      }).success
    ).toBe(true);
    expect(
      InternalReadProxyDbQueryRequestSchema.safeParse({
        sql: 'x'.repeat(bounds.db.maxSqlBytes),
      }).success
    ).toBe(true);
    expect(
      InternalReadProxyDbQueryRequestSchema.safeParse({
        sql: 'x'.repeat(bounds.db.maxSqlBytes + 1),
      }).success
    ).toBe(false);
    // '€' is one UTF-16 code unit but three UTF-8 bytes, so `.max()` alone lets
    // this string through while the UTF-8 refinement rejects it with a clear message.
    const multibyteSql = InternalReadProxyDbQueryRequestSchema.safeParse({
      sql: '€'.repeat(Math.floor(bounds.db.maxSqlBytes / 3) + 1),
    });
    expect(multibyteSql.error?.issues).toContainEqual(
      expect.objectContaining({
        path: ['sql'],
        message: `sql must be at most ${bounds.db.maxSqlBytes} UTF-8 bytes`,
      })
    );
    expect(
      InternalReadProxyDbQueryRequestSchema.safeParse({
        sql: 'SELECT 1',
        timeoutMs: bounds.db.minTimeoutMs - 1,
      }).success
    ).toBe(false);
  });
});
